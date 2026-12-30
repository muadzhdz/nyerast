"use strict";

const net = require("net");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { StringDecoder } = require("string_decoder");
const PKG_VERSION = require("../package.json").version;

const MIN_WORDCRAFT_VERSION = "0.19.0";
const MCP_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_HOST = "127.0.0.1";
const EXPECTED_SERVER_NAMES = new Set(["wordcraft", "wordcraft-cli", "wordcraft-mcp"]);
const REQUIRED_LIVE_TOOLS = ["open_document", "list_documents", "execute"];
const GRANULAR_PATCH_TOOLS = ["select_text", "type_text", "batch", "inspect_document"];
const DESKTOP_UI_TOOLS = ["screenshot", "click", "key", "ui_inspect"];
const KNOWN_TOOLS = [
  "list_commands",
  "execute",
  "insert_table",
  "batch",
  "new_document",
  "open_document",
  "save_document",
  "type_text",
  "select_text",
  "get_text",
  "inspect_document",
  "render_page",
  "list_documents",
  "parity",
  "screenshot",
  "click",
  "key",
  "ui_inspect"
];
const KNOWN_TOOL_SET = new Set(KNOWN_TOOLS);
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000;
const DEFAULT_TERMINATION_GRACE_MS = 150;
const DEFAULT_POLL_INTERVAL_MS = 150;
const VERSION_PROBE_TIMEOUT_MS = 5000;
const STDERR_LIMIT = 64 * 1024;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function appendTail(current, chunk, limit = STDERR_LIMIT) {
  const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk || "");
  const combined = current + text;
  return combined.length > limit ? combined.slice(-limit) : combined;
}

function makeError(message, code, extra) {
  const err = new Error(message);
  if (code) err.code = code;
  if (extra && typeof extra === "object") {
    Object.assign(err, extra);
  }
  return err;
}

function parseSemver(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  const match = text.match(/\bv?(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] !== undefined ? Number(match[3]) : 0;
  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) {
    return null;
  }
  return {
    major,
    minor,
    patch,
    version: major + "." + minor + "." + patch,
    raw: text
  };
}

function compareSemver(a, b) {
  const pa = typeof a === "object" && a !== null && Number.isInteger(a.major) ? a : parseSemver(a);
  const pb = typeof b === "object" && b !== null && Number.isInteger(b.major) ? b : parseSemver(b);
  if (!pa || !pb) {
    throw new Error("Cannot compare invalid semantic versions: " + String(a) + " vs " + String(b));
  }
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  return 0;
}

function isVersionSupported(version, minVersion = MIN_WORDCRAFT_VERSION) {
  const parsed = parseSemver(version);
  const minimum = parseSemver(minVersion);
  if (!parsed || !minimum) return false;
  return compareSemver(parsed, minimum) >= 0;
}

function resolveWordcraftBins(options = {}) {
  const env = options.env || process.env;
  return {
    appBin: options.appBin || env.WORDCRAFT_BIN || "wordcraft",
    cliBin: options.cliBin || env.WORDCRAFT_CLI_BIN || "wordcraft-cli"
  };
}

function missingWordcraftGuidance(missingBins, options = {}) {
  const bins = Array.from(new Set((missingBins || []).filter(Boolean)));
  const minVersion = options.minVersion || MIN_WORDCRAFT_VERSION;
  const labels = bins.length > 0 ? bins.join(" and ") : "wordcraft and wordcraft-cli";
  return [
    "WordCraft is required for live preview, but " + labels + " could not be found on PATH.",
    "Install WordCraft " + minVersion + "+ (including both `wordcraft` and `wordcraft-cli`) from https://getartcraft.com/apps/wordcraft or https://github.com/storytold/wordcraft.",
    "If installed outside PATH, set WORDCRAFT_BIN and WORDCRAFT_CLI_BIN.",
    "Regular document builds (`nyerast build`, `nyerast pdf`, `nyerast docx`) work without WordCraft."
  ].join("\n");
}

function probeBinaryVersion(bin, options = {}) {
  const execFn = options.execFn || spawnSync;
  const timeout = options.timeoutMs || VERSION_PROBE_TIMEOUT_MS;
  const res = execFn(bin, ["--version"], {
    encoding: "utf8",
    env: options.env || process.env,
    timeout,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (!res || res.error) {
    const code = res && res.error && res.error.code ? res.error.code : (!res ? "ENOENT" : "UNKNOWN");
    const isMissing = code === "ENOENT";
    let errorMessage;
    if (code === "ETIMEDOUT") {
      errorMessage = bin + " --version timed out after " + timeout + "ms";
    } else if (code === "EACCES") {
      errorMessage = bin + " is not executable (EACCES): " + res.error.message;
    } else if (res && res.error) {
      errorMessage = res.error.message;
    } else {
      errorMessage = "Failed to start " + bin;
    }
    return {
      bin,
      found: !isMissing,
      version: null,
      raw: "",
      errorCode: code,
      errorMessage
    };
  }
  const output = ((res.stdout || "") + "\n" + (res.stderr || "")).trim();
  const firstLine = output.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || "";
  const parsed = parseSemver(firstLine);
  if (res.status !== 0 && !parsed) {
    return {
      bin,
      found: true,
      version: null,
      raw: firstLine,
      errorCode: "EXIT_" + res.status,
      errorMessage: bin + " --version exited with code " + res.status
    };
  }
  return {
    bin,
    found: true,
    version: parsed ? parsed.version : null,
    raw: firstLine,
    errorCode: null,
    errorMessage: null
  };
}

function checkWordcraftInstallation(options = {}) {
  const minVersion = options.minVersion || MIN_WORDCRAFT_VERSION;
  const requireApp = options.requireApp !== false;
  const requireCli = options.requireCli !== false;
  const { appBin, cliBin } = resolveWordcraftBins(options);
  const app = requireApp ? probeBinaryVersion(appBin, options) : null;
  const cli = requireCli ? probeBinaryVersion(cliBin, options) : null;
  const missing = [];
  const issues = [];
  const warnings = [];

  if (app && !app.found) {
    missing.push(appBin);
    issues.push("Missing WordCraft desktop binary: " + appBin);
  } else if (app && app.errorCode) {
    issues.push("Failed to probe WordCraft desktop binary `" + appBin + "` (" + app.errorCode + "): " + app.errorMessage);
  } else if (app && (!app.version || !isVersionSupported(app.version, minVersion))) {
    issues.push(
      app.version
        ? "WordCraft app version " + app.version + " is below minimum " + minVersion + "."
        : "Could not determine WordCraft app version from `" + appBin + " --version`."
    );
  }

  if (cli && !cli.found) {
    missing.push(cliBin);
    issues.push("Missing WordCraft CLI binary: " + cliBin);
  } else if (cli && cli.errorCode) {
    issues.push("Failed to probe WordCraft CLI binary `" + cliBin + "` (" + cli.errorCode + "): " + cli.errorMessage);
  } else if (cli && (!cli.version || !isVersionSupported(cli.version, minVersion))) {
    issues.push(
      cli.version
        ? "WordCraft CLI version " + cli.version + " is below minimum " + minVersion + "."
        : "Could not determine WordCraft CLI version from `" + cliBin + " --version`."
    );
  }

  if (app && cli && app.version && cli.version && app.version !== cli.version) {
    warnings.push("WordCraft app (" + app.version + ") and CLI (" + cli.version + ") versions differ.");
  }

  return {
    ok: missing.length === 0 && issues.length === 0,
    minVersion,
    app,
    cli,
    missing,
    issues,
    warnings,
    guidance: missing.length > 0 ? missingWordcraftGuidance(missing, { minVersion }) : null
  };
}

function assertWordcraftInstalled(options = {}) {
  const status = checkWordcraftInstallation(options);
  if (status.ok) return status;
  if (status.missing.length > 0) {
    throw makeError(status.guidance, "WORDCRAFT_NOT_FOUND", { status });
  }
  const probeErr = (status.app && status.app.errorCode)
    ? status.app
    : (status.cli && status.cli.errorCode)
      ? status.cli
      : null;
  if (probeErr) {
    const code = probeErr.errorCode === "ETIMEDOUT" ? "ETIMEDOUT" : "WORDCRAFT_PROBE_ERROR";
    throw makeError(status.issues.join(" "), code, { status, causeCode: probeErr.errorCode });
  }
  throw makeError(
    status.issues.join(" ") + " Upgrade WordCraft to " + status.minVersion + "+.",
    "WORDCRAFT_UNSUPPORTED_VERSION",
    { status }
  );
}

function validatePort(port) {
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw makeError("Invalid WordCraft control port: " + String(port) + " (expected integer 1-65535).", "INVALID_PORT");
  }
  return num;
}

function validateConnectHost(host, options = {}) {
  const value = String(host || DEFAULT_HOST).trim();
  if (!value || /[\s/\\@?]/.test(value)) {
    throw makeError("Invalid WordCraft host: " + String(host), "INVALID_HOST");
  }
  if (!options.allowRemoteHost && !LOOPBACK_HOSTS.has(value.toLowerCase())) {
    throw makeError("Refusing non-loopback WordCraft host: " + value + " (use 127.0.0.1).", "NON_LOOPBACK_HOST");
  }
  return value;
}

function validateLaunchHost(host) {
  const validated = validateConnectHost(host || DEFAULT_HOST, { allowRemoteHost: false });
  if (validated.toLowerCase() === "localhost") {
    return DEFAULT_HOST;
  }
  if (validated !== DEFAULT_HOST) {
    throw makeError("WordCraft --control only listens on " + DEFAULT_HOST + "; cannot launch on host " + validated + ".", "INVALID_HOST");
  }
  return validated;
}

function buildAppLaunchArgs(options = {}) {
  const port = validatePort(options.port);
  const args = ["--control", String(port)];
  if (Array.isArray(options.extraArgs)) {
    for (const item of options.extraArgs) {
      if (item !== undefined && item !== null) args.push(String(item));
    }
  }
  if (options.filePath !== undefined && options.filePath !== null && options.filePath !== "") {
    if (typeof options.filePath !== "string") {
      throw makeError("Invalid WordCraft filePath: expected a string.", "INVALID_FILE_PATH");
    }
    const raw = options.filePath.trim();
    if (!raw || /\x00/.test(raw)) {
      throw makeError("Invalid WordCraft filePath: expected a non-empty file path.", "INVALID_FILE_PATH");
    }
    const resolved = path.resolve(options.cwd || process.cwd(), raw);
    args.push(resolved);
  }
  return args;
}

function buildMcpConnectArgs(options = {}) {
  const host = validateConnectHost(options.host || DEFAULT_HOST, options);
  const port = validatePort(options.port);
  const endpoint = host.includes(":") ? "[" + host + "]:" + port : host + ":" + port;
  return ["mcp", "--connect", endpoint];
}

function selectFreePort(options = {}) {
  const host = validateConnectHost(options.host || DEFAULT_HOST, options);
  if (options.port !== undefined && options.port !== null && options.port !== 0) {
    return Promise.resolve(validatePort(options.port));
  }
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", (err) => {
      reject(makeError("Could not reserve a local port on " + host + ": " + err.message, err.code || "PORT_ALLOC_FAILED"));
    });
    server.listen(0, host, () => {
      const addr = server.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      server.close((closeErr) => {
        if (closeErr) return reject(closeErr);
        if (!port) return reject(makeError("Failed to allocate an ephemeral port.", "PORT_ALLOC_FAILED"));
        resolve(port);
      });
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function probeTcpOnce(host, port, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

async function waitForPortListening(host, port, options = {}) {
  const validHost = validateConnectHost(host || DEFAULT_HOST, options);
  const validPort = validatePort(port);
  const timeoutMs = options.timeoutMs || DEFAULT_CONNECT_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs !== undefined ? options.pollIntervalMs : DEFAULT_POLL_INTERVAL_MS;
  const probeFn = options.probeFn || probeTcpOnce;
  const isAborted = typeof options.isAborted === "function" ? options.isAborted : () => false;
  const getAbortDetail = typeof options.getAbortDetail === "function" ? options.getAbortDetail : () => "";
  const deadline = Date.now() + timeoutMs;

  const abortedError = () => {
    const detail = getAbortDetail();
    return makeError(
      "WordCraft exited before control server became ready on " + validHost + ":" + validPort + (detail ? ": " + detail : "."),
      "WORDCRAFT_EXITED_EARLY"
    );
  };

  while (Date.now() < deadline) {
    if (isAborted()) {
      throw abortedError();
    }
    const remaining = Math.max(50, Math.min(1000, deadline - Date.now()));
    const open = await probeFn(validHost, validPort, remaining);
    if (open) return true;
    if (isAborted()) {
      throw abortedError();
    }
    await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())));
  }
  throw makeError("Timed out waiting for WordCraft control server on " + validHost + ":" + validPort + ".", "ETIMEDOUT");
}

function extractToolText(result) {
  if (!result || !Array.isArray(result.content)) return "";
  return result.content
    .filter((item) => item && item.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n");
}

function parseToolJson(result) {
  const text = extractToolText(result).trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

function normalizeToolsList(toolsResult) {
  const raw = Array.isArray(toolsResult)
    ? toolsResult
    : toolsResult && Array.isArray(toolsResult.tools)
      ? toolsResult.tools
      : [];
  return raw
    .map((entry) => (typeof entry === "string" ? entry : entry && typeof entry.name === "string" ? entry.name : null))
    .filter(Boolean);
}

function evaluateCapabilities(initResult, toolsResult, options = {}) {
  const minVersion = options.minVersion || MIN_WORDCRAFT_VERSION;
  const requiredTools = Array.isArray(options.requiredTools) ? options.requiredTools : REQUIRED_LIVE_TOOLS;
  const expectedNames = Array.isArray(options.expectedServerNames)
    ? new Set(options.expectedServerNames.map((name) => String(name).trim().toLowerCase()).filter(Boolean))
    : EXPECTED_SERVER_NAMES;
  const serverInfo = initResult && initResult.serverInfo && typeof initResult.serverInfo === "object"
    ? initResult.serverInfo
    : {};
  const serverName = typeof serverInfo.name === "string" && serverInfo.name.trim() ? serverInfo.name.trim() : null;
  const serverIdentityValid = Boolean(serverName && expectedNames.has(serverName.toLowerCase()));
  const rawVersion = typeof serverInfo.version === "string" ? serverInfo.version : (options.fallbackVersion || null);
  const parsedVersion = parseSemver(rawVersion);
  const serverVersion = parsedVersion ? parsedVersion.version : null;
  const versionSupported = Boolean(serverVersion && isVersionSupported(serverVersion, minVersion));
  const availableTools = Array.from(new Set(normalizeToolsList(toolsResult))).sort();
  const toolSet = new Set(availableTools);
  const unknownTools = availableTools.filter((name) => !KNOWN_TOOL_SET.has(name));
  const missingRequiredTools = requiredTools.filter((name) => !toolSet.has(name));
  const supportsGranularPatch = GRANULAR_PATCH_TOOLS.every((name) => toolSet.has(name));
  const supportsRender = toolSet.has("render_page");
  const supportsSave = toolSet.has("save_document");
  const supportsNewDocument = toolSet.has("new_document");
  const supportsGetText = toolSet.has("get_text");
  const supportsInsertTable = toolSet.has("insert_table");
  const supportsUiAutomation = DESKTOP_UI_TOOLS.every((name) => toolSet.has(name));
  const issues = [];

  if (!serverName) {
    issues.push("MCP server did not report serverInfo.name (expected WordCraft).");
  } else if (!serverIdentityValid) {
    issues.push("Unexpected MCP server identity `" + serverName + "` (expected WordCraft).");
  }
  if (!serverVersion) {
    issues.push("WordCraft MCP server did not report a valid version (minimum " + minVersion + ").");
  } else if (!versionSupported) {
    issues.push("WordCraft version " + serverVersion + " is below minimum " + minVersion + ".");
  }
  if (missingRequiredTools.length > 0) {
    issues.push("WordCraft MCP server is missing required tool(s): " + missingRequiredTools.join(", ") + ".");
  }

  return {
    ok: issues.length === 0,
    protocolVersion: initResult && initResult.protocolVersion ? initResult.protocolVersion : null,
    serverName,
    serverIdentityValid,
    serverVersion,
    minVersion,
    versionSupported,
    availableTools,
    unknownTools,
    missingRequiredTools,
    supportsGranularPatch,
    supportsRender,
    supportsSave,
    supportsNewDocument,
    supportsGetText,
    supportsInsertTable,
    supportsUiAutomation,
    issues
  };
}

function isTransientConnectError(message) {
  return /not reachable|connection refused|actively refused|econnrefused|wsaeconnrefused|\bos error (?:2|61|111|10053|10054|10061)\b|control[- ]?key|no such file|cannot find the file|enoent|broken pipe|epipe|connection reset|econnreset|forcibly closed|connection aborted|timed out|etimedout/i.test(String(message || ""));
}

function destroyStreamQuietly(stream) {
  try {
    if (stream && typeof stream.destroy === "function" && !stream.destroyed) {
      stream.destroy();
    }
  } catch (_) {
    void 0;
  }
}

function destroyChildStreams(child) {
  if (!child) return;
  destroyStreamQuietly(child.stdin);
  destroyStreamQuietly(child.stdout);
  destroyStreamQuietly(child.stderr);
}

function terminateProcess(child, options = {}) {
  if (!child || typeof child.kill !== "function") {
    return Promise.resolve({ exited: true });
  }
  const hasExited = () =>
    (child.exitCode !== null && child.exitCode !== undefined) ||
    (child.signalCode !== null && child.signalCode !== undefined);
  if (hasExited()) {
    destroyChildStreams(child);
    return Promise.resolve({ exited: true, code: child.exitCode, signal: child.signalCode });
  }
  const timeoutMs = options.shutdownTimeoutMs !== undefined ? options.shutdownTimeoutMs : DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs !== undefined ? options.killGraceMs : Math.min(2000, Math.max(200, Math.floor(timeoutMs / 2)));
  const platform = options.platform || process.platform;

  return new Promise((resolve) => {
    let settled = false;
    let graceTimer = null;
    let forceTimer = null;

    const finish = (info) => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      if (forceTimer) clearTimeout(forceTimer);
      if (typeof child.removeListener === "function") {
        child.removeListener("close", onExit);
        child.removeListener("exit", onExit);
      }
      destroyChildStreams(child);
      resolve(info);
    };

    const onExit = (code, signal) => finish({ exited: true, code, signal });
    if (typeof child.once === "function") {
      child.once("close", onExit);
      child.once("exit", onExit);
    }

    const safeKill = (signal) => {
      if (hasExited()) return;
      try {
        if (platform === "win32" || !signal) {
          child.kill();
        } else {
          child.kill(signal);
        }
      } catch (err) {
        if (err && err.code === "ESRCH") {
          finish({ exited: true });
        }
      }
    };

    safeKill("SIGTERM");

    graceTimer = setTimeout(() => {
      safeKill("SIGKILL");
    }, killGraceMs);
    if (graceTimer.unref) graceTimer.unref();

    forceTimer = setTimeout(() => {
      safeKill("SIGKILL");
      finish({ exited: false, timedOut: true });
    }, Math.max(timeoutMs, killGraceMs + 100));
    if (forceTimer.unref) forceTimer.unref();
  });
}

function createMcpClient(options = {}) {
  const defaultTimeoutMs = options.timeoutMs || DEFAULT_REQUEST_TIMEOUT_MS;
  const shutdownTimeoutMs = options.shutdownTimeoutMs !== undefined ? options.shutdownTimeoutMs : DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const terminationGraceMs = options.terminationGraceMs !== undefined ? options.terminationGraceMs : DEFAULT_TERMINATION_GRACE_MS;
  const exitDrainMs = options.exitDrainMs !== undefined ? options.exitDrainMs : terminationGraceMs;
  const maxLineBytes = options.maxLineBytes || MAX_LINE_BYTES;
  const onNotification = typeof options.onNotification === "function" ? options.onNotification : null;
  const onClose = typeof options.onClose === "function" ? options.onClose : null;
  const clientInfo = options.clientInfo || { name: "nyerast", version: PKG_VERSION };
  const protocolVersion = options.protocolVersion || MCP_PROTOCOL_VERSION;

  let child = options.child || null;
  let stdin = options.stdin || null;
  let stdout = options.stdout || null;
  let stderr = options.stderr || null;

  if (!stdin || !stdout) {
    if (!options.command) {
      throw new Error("createMcpClient requires either { stdin, stdout } streams or { command }.");
    }
    const spawnFn = options.spawnFn || spawn;
    child = spawnFn(options.command, options.args || [], {
      cwd: options.cwd,
      env: options.env || process.env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    stdin = child.stdin;
    stdout = child.stdout;
    stderr = child.stderr;
  }

  let nextId = 1;
  let closed = false;
  let closing = false;
  let closePromise = null;
  let childStopPromise = null;
  let childEnded = false;
  let stdoutEnded = false;
  let stderrEnded = !stderr || typeof stderr.on !== "function";
  let graceTimer = null;
  let exitDrainTimer = null;
  let exitDrainImmediate = null;
  let pendingStreamFailure = null;
  let pendingExit = null;
  let stderrTail = "";
  let lineBuffer = "";
  let initResult = null;
  let toolsCache = null;
  let terminalError = null;
  const decoder = new StringDecoder("utf8");
  const pending = new Map();

  const clearGraceTimer = () => {
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
  };

  const clearExitDrainTimers = () => {
    if (exitDrainTimer) {
      clearTimeout(exitDrainTimer);
      exitDrainTimer = null;
    }
    if (exitDrainImmediate) {
      clearImmediate(exitDrainImmediate);
      exitDrainImmediate = null;
    }
  };

  const clearTerminationTimers = () => {
    clearGraceTimer();
    clearExitDrainTimers();
  };

  const destroyStreams = () => {
    destroyStreamQuietly(stdout);
    destroyStreamQuietly(stdin);
    destroyStreamQuietly(stderr);
  };

  const stopChild = () => {
    if (!child || childEnded) return Promise.resolve({ exited: true });
    if (!childStopPromise) {
      childStopPromise = terminateProcess(child, { shutdownTimeoutMs });
    }
    return childStopPromise;
  };

  const buildTerminationError = (reason, code) => {
    const suffix = stderrTail.trim() ? " (" + stderrTail.trim().slice(-1000) + ")" : "";
    return makeError(reason + suffix, code || "WORDCRAFT_DISCONNECTED");
  };

  const rejectAllPending = (err) => {
    if (!terminalError) terminalError = err;
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(err);
    }
  };

  const markClosed = (err) => {
    if (closed) return;
    closed = true;
    clearTerminationTimers();
    if (err) {
      rejectAllPending(err);
    } else if (pending.size > 0) {
      rejectAllPending(buildTerminationError("WordCraft MCP connection closed before response arrived", "WORDCRAFT_CLOSED"));
    }
    if (onClose) onClose(err || null);
  };

  const finalizeChildExit = (code, signal) => {
    childEnded = true;
    clearTerminationTimers();
    if (closed) return;
    if (closing) {
      markClosed(null);
      return;
    }
    const finalCode = code !== undefined && code !== null ? code : (pendingExit ? pendingExit.code : code);
    const finalSignal = signal !== undefined && signal !== null ? signal : (pendingExit ? pendingExit.signal : signal);
    const detail = finalSignal ? "signal " + finalSignal : "exit code " + finalCode;
    const err = buildTerminationError("WordCraft MCP process exited unexpectedly (" + detail + ")", "WORDCRAFT_PROCESS_EXITED");
    err.exitCode = finalCode;
    err.exitSignal = finalSignal;
    err.stderr = stderrTail.trim();
    markClosed(err);
    destroyStreams();
  };

  const maybeFlushPendingExit = () => {
    if (!pendingExit || closed || closing) return;
    if (stdoutEnded && stderrEnded && !exitDrainImmediate) {
      exitDrainImmediate = setImmediate(() => {
        exitDrainImmediate = null;
        if (!pendingExit || closed || closing) return;
        finalizeChildExit(pendingExit.code, pendingExit.signal);
      });
    }
  };

  const scheduleExitDrain = (code, signal) => {
    childEnded = true;
    clearGraceTimer();
    if (closed || closing) return;
    if (!pendingExit) {
      pendingExit = { code, signal };
    }
    destroyStreamQuietly(stdin);
    maybeFlushPendingExit();
    if (!exitDrainTimer && !closed && !closing) {
      exitDrainTimer = setTimeout(() => {
        exitDrainTimer = null;
        if (!pendingExit || closed || closing) return;
        finalizeChildExit(pendingExit.code, pendingExit.signal);
      }, exitDrainMs);
    }
  };

  const abortProtocolError = (err) => {
    lineBuffer = "";
    closing = true;
    clearTerminationTimers();
    markClosed(err);
    destroyStreams();
    stopChild().catch(() => {});
  };

  const scheduleStreamTermination = (reason, code) => {
    if (closed || closing || pendingExit) return;
    if (!child) {
      markClosed(buildTerminationError(reason, code));
      return;
    }
    if (!pendingStreamFailure) {
      pendingStreamFailure = { reason, code };
    }
    if (!graceTimer) {
      graceTimer = setTimeout(() => {
        graceTimer = null;
        if (closed || closing || pendingExit) return;
        const failure = pendingStreamFailure || { reason: "WordCraft MCP stream ended unexpectedly", code: "WORDCRAFT_EOF" };
        markClosed(buildTerminationError(failure.reason, failure.code));
        destroyStreams();
        stopChild().catch(() => {});
      }, terminationGraceMs);
    }
  };

  const sendRawSafely = (payload) => {
    if (closed || closing || pendingExit || !stdin || stdin.destroyed) return;
    try {
      stdin.write(JSON.stringify(payload) + "\n", "utf8");
    } catch (_) {
      void 0;
    }
  };

  const handleLine = (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (_) {
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== null && msg.id !== undefined;
    const hasMethod = typeof msg.method === "string" && msg.method.length > 0;
    if (hasMethod && hasId) {
      if (msg.method === "ping") {
        sendRawSafely({ jsonrpc: "2.0", id: msg.id, result: {} });
      } else {
        sendRawSafely({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: "Method not found: " + msg.method }
        });
      }
      return;
    }
    if (hasMethod) {
      if (onNotification) onNotification(msg);
      return;
    }
    if (hasId && msg.method === undefined) {
      const hasError = Object.prototype.hasOwnProperty.call(msg, "error") && msg.error !== undefined && msg.error !== null;
      const hasResult = Object.prototype.hasOwnProperty.call(msg, "result");
      if (!hasError && !hasResult) return;
      const entry = pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      if (hasError) {
        const errMsg = typeof msg.error.message === "string" ? msg.error.message : JSON.stringify(msg.error);
        entry.reject(makeError("WordCraft MCP error (" + entry.method + "): " + errMsg, "WORDCRAFT_RPC_ERROR", { rpcError: msg.error }));
      } else {
        entry.resolve(msg.result);
      }
    }
  };

  const onStdoutData = (chunk) => {
    if (closed) return;
    const decoded = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
    lineBuffer += decoded;
    let newlineIndex = lineBuffer.indexOf("\n");
    if (newlineIndex === -1 && Buffer.byteLength(lineBuffer, "utf8") > maxLineBytes) {
      abortProtocolError(makeError("WordCraft MCP response line exceeded size limit (" + maxLineBytes + " bytes).", "WORDCRAFT_LINE_TOO_LARGE"));
      return;
    }
    while (newlineIndex !== -1) {
      if (closed) {
        lineBuffer = "";
        return;
      }
      const line = lineBuffer.slice(0, newlineIndex);
      lineBuffer = lineBuffer.slice(newlineIndex + 1);
      if (Buffer.byteLength(line, "utf8") > maxLineBytes) {
        abortProtocolError(makeError("WordCraft MCP response line exceeded size limit (" + maxLineBytes + " bytes).", "WORDCRAFT_LINE_TOO_LARGE"));
        return;
      }
      handleLine(line);
      if (closed) {
        lineBuffer = "";
        return;
      }
      newlineIndex = lineBuffer.indexOf("\n");
    }
    if (!closed && Buffer.byteLength(lineBuffer, "utf8") > maxLineBytes) {
      abortProtocolError(makeError("WordCraft MCP response line exceeded size limit (" + maxLineBytes + " bytes).", "WORDCRAFT_LINE_TOO_LARGE"));
    }
  };

  const onStdoutEnd = () => {
    stdoutEnded = true;
    if (closed) {
      lineBuffer = "";
      return;
    }
    const tail = lineBuffer + decoder.end();
    lineBuffer = "";
    if (Buffer.byteLength(tail, "utf8") > maxLineBytes) {
      abortProtocolError(makeError("WordCraft MCP response line exceeded size limit (" + maxLineBytes + " bytes).", "WORDCRAFT_LINE_TOO_LARGE"));
      return;
    }
    if (tail.trim()) handleLine(tail);
    if (closed) return;
    if (pendingExit) {
      maybeFlushPendingExit();
      return;
    }
    if (!closing) {
      scheduleStreamTermination("WordCraft MCP stream ended unexpectedly", "WORDCRAFT_EOF");
    } else if (!child) {
      markClosed(null);
    }
  };

  stdout.on("data", onStdoutData);
  stdout.once("end", onStdoutEnd);
  stdout.on("error", (err) => {
    if (!closing) {
      scheduleStreamTermination("WordCraft MCP stdout error: " + err.message, err.code || "WORDCRAFT_STREAM_ERROR");
    }
  });
  stdin.on("error", (err) => {
    if (!closing) {
      scheduleStreamTermination("WordCraft MCP stdin error: " + err.message, err.code || "WORDCRAFT_STREAM_ERROR");
    }
  });

  if (stderr && typeof stderr.on === "function") {
    stderr.on("data", (chunk) => {
      stderrTail = appendTail(stderrTail, chunk);
    });
    if (typeof stderr.once === "function") {
      stderr.once("end", () => {
        stderrEnded = true;
        maybeFlushPendingExit();
      });
      stderr.once("close", () => {
        stderrEnded = true;
        maybeFlushPendingExit();
      });
    }
    stderr.on("error", () => {});
  }

  if (child && typeof child.once === "function") {
    child.once("error", (err) => {
      childEnded = true;
      clearTerminationTimers();
      if (err && err.code === "ENOENT") {
        const missingName = options.command || "wordcraft-cli";
        markClosed(makeError(missingWordcraftGuidance([missingName]), "WORDCRAFT_NOT_FOUND", { causeCode: "ENOENT" }));
      } else {
        markClosed(makeError(
          "Failed to start WordCraft MCP process: " + (err ? err.message : "unknown error"),
          err && err.code ? err.code : "WORDCRAFT_SPAWN_ERROR",
          { causeCode: err && err.code ? err.code : null }
        ));
      }
      destroyStreams();
    });
    child.once("exit", (code, signal) => {
      scheduleExitDrain(code, signal);
    });
    child.once("close", (code, signal) => {
      finalizeChildExit(code, signal);
    });
  }

  const writeMessage = (payload) => {
    if (closed || closing) {
      throw terminalError || makeError("WordCraft MCP client is closed.", "WORDCRAFT_CLOSED");
    }
    if (pendingStreamFailure || pendingExit) return;
    const line = JSON.stringify(payload) + "\n";
    stdin.write(line, "utf8");
  };

  const request = (method, params, reqOpts = {}) => {
    if (closed || closing) {
      return Promise.reject(terminalError || makeError("WordCraft MCP client is closed.", "WORDCRAFT_CLOSED"));
    }
    const id = nextId++;
    const timeoutMs = reqOpts.timeoutMs || defaultTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(makeError("WordCraft MCP request `" + method + "` timed out after " + timeoutMs + "ms.", "ETIMEDOUT"));
      }, timeoutMs);

      pending.set(id, { method, resolve, reject, timer });
      try {
        const message = { jsonrpc: "2.0", id, method };
        if (params !== undefined) message.params = params;
        writeMessage(message);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  };

  const notify = (method, params) => {
    const message = { jsonrpc: "2.0", method };
    if (params !== undefined) message.params = params;
    writeMessage(message);
  };

  const initialize = async (reqOpts = {}) => {
    const result = await request("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo
    }, reqOpts);
    initResult = result || {};
    notify("notifications/initialized", {});
    return initResult;
  };

  const listTools = async (reqOpts = {}) => {
    const result = await request("tools/list", {}, reqOpts);
    toolsCache = result && Array.isArray(result.tools) ? result.tools : [];
    return toolsCache;
  };

  const checkCapabilities = async (capOpts = {}) => {
    if (!initResult) {
      await initialize(capOpts);
    }
    if (!toolsCache || capOpts.refresh) {
      await listTools(capOpts);
    }
    const report = evaluateCapabilities(initResult, toolsCache, capOpts);
    if (capOpts.strict && !report.ok) {
      const code = !report.serverIdentityValid ? "WORDCRAFT_IDENTITY_MISMATCH" : "WORDCRAFT_CAPABILITY_ERROR";
      throw makeError(report.issues.join(" "), code, { capabilities: report });
    }
    return report;
  };

  const callTool = async (name, args = {}, reqOpts = {}) => {
    const raw = await request("tools/call", {
      name,
      arguments: args || {}
    }, reqOpts);
    const text = extractToolText(raw);
    const isError = Boolean(raw && raw.isError);
    if (isError && !reqOpts.allowError) {
      throw makeError(
        "WordCraft tool `" + name + "` failed: " + (text || "unknown tool error"),
        "WORDCRAFT_TOOL_ERROR",
        { toolName: name, result: raw, toolText: text }
      );
    }
    return {
      isError,
      text,
      json: parseToolJson(raw),
      content: raw && Array.isArray(raw.content) ? raw.content : [],
      raw
    };
  };

  const close = () => {
    if (closePromise) return closePromise;
    closing = true;
    clearTerminationTimers();
    closePromise = (async () => {
      rejectAllPending(makeError("WordCraft MCP client closed.", "WORDCRAFT_CLOSED"));
      try {
        if (stdin && !stdin.destroyed && typeof stdin.end === "function") {
          stdin.end();
        }
      } catch (_) {
        void 0;
      }
      if (child) {
        await stopChild();
      }
      destroyStreams();
      markClosed(null);
    })();
    return closePromise;
  };

  return {
    child,
    request,
    notify,
    initialize,
    listTools,
    checkCapabilities,
    callTool,
    listDocuments: (reqOpts) => callTool("list_documents", {}, reqOpts),
    newDocument: (reqOpts = {}) => {
      const toolArgs = {};
      if (reqOpts.template) toolArgs.template = String(reqOpts.template);
      return callTool("new_document", toolArgs, reqOpts);
    },
    openDocument: (filePath, reqOpts = {}) => {
      const toolArgs = { path: String(filePath) };
      if (reqOpts.password) toolArgs.password = String(reqOpts.password);
      return callTool("open_document", toolArgs, reqOpts);
    },
    saveDocument: (reqOpts = {}) => {
      const toolArgs = {};
      if (reqOpts.path) toolArgs.path = String(reqOpts.path);
      if (reqOpts.doc !== undefined) toolArgs.doc = reqOpts.doc;
      return callTool("save_document", toolArgs, reqOpts);
    },
    execute: (command, params, reqOpts = {}) => {
      const toolArgs = { command: String(command) };
      if (params !== undefined) toolArgs.params = params;
      if (reqOpts.doc !== undefined) toolArgs.doc = reqOpts.doc;
      return callTool("execute", toolArgs, reqOpts);
    },
    batch: (commands, reqOpts = {}) => {
      const toolArgs = { commands };
      if (reqOpts.doc !== undefined) toolArgs.doc = reqOpts.doc;
      if (reqOpts.keepGoing !== undefined) toolArgs.keepGoing = Boolean(reqOpts.keepGoing);
      return callTool("batch", toolArgs, reqOpts);
    },
    selectText: (text, reqOpts = {}) => {
      const toolArgs = { text: String(text) };
      if (reqOpts.occurrence !== undefined) toolArgs.occurrence = reqOpts.occurrence;
      if (reqOpts.doc !== undefined) toolArgs.doc = reqOpts.doc;
      return callTool("select_text", toolArgs, reqOpts);
    },
    typeText: (text, reqOpts = {}) => {
      const toolArgs = { text: String(text) };
      if (reqOpts.paragraphs !== undefined) toolArgs.paragraphs = Boolean(reqOpts.paragraphs);
      if (reqOpts.doc !== undefined) toolArgs.doc = reqOpts.doc;
      return callTool("type_text", toolArgs, reqOpts);
    },
    getText: (reqOpts = {}) => {
      const toolArgs = {};
      if (reqOpts.doc !== undefined) toolArgs.doc = reqOpts.doc;
      return callTool("get_text", toolArgs, reqOpts);
    },
    inspectDocument: (reqOpts = {}) => {
      const toolArgs = {};
      if (reqOpts.doc !== undefined) toolArgs.doc = reqOpts.doc;
      return callTool("inspect_document", toolArgs, reqOpts);
    },
    renderPage: (reqOpts = {}) => {
      const toolArgs = {};
      if (reqOpts.page !== undefined) toolArgs.page = reqOpts.page;
      if (reqOpts.scale !== undefined) toolArgs.scale = reqOpts.scale;
      if (reqOpts.doc !== undefined) toolArgs.doc = reqOpts.doc;
      return callTool("render_page", toolArgs, reqOpts);
    },
    listCommands: (query, reqOpts = {}) => {
      const toolArgs = {};
      if (query) toolArgs.query = String(query);
      return callTool("list_commands", toolArgs, reqOpts);
    },
    getInitResult: () => initResult,
    getStderr: () => stderrTail,
    isClosed: () => closed,
    close
  };
}

async function waitForWordcraftReady(client, options = {}) {
  const timeoutMs = options.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs !== undefined ? options.pollIntervalMs : DEFAULT_POLL_INTERVAL_MS;
  const isAborted = typeof options.isAborted === "function" ? options.isAborted : () => false;
  const getAbortDetail = typeof options.getAbortDetail === "function" ? options.getAbortDetail : () => "";
  const deadline = Date.now() + timeoutMs;
  let lastErrorText = "";

  while (Date.now() < deadline) {
    if (isAborted()) {
      const detail = getAbortDetail();
      throw makeError(
        "WordCraft exited before the control server became ready" + (detail ? ": " + detail : "."),
        "WORDCRAFT_EXITED_EARLY"
      );
    }
    const remaining = Math.max(200, deadline - Date.now());
    const res = await client.callTool("list_documents", {}, {
      allowError: true,
      timeoutMs: Math.min(remaining, options.requestTimeoutMs || 5000)
    });
    if (!res.isError) {
      return res;
    }
    lastErrorText = res.text || "unknown readiness error";
    if (!isTransientConnectError(lastErrorText)) {
      throw makeError("WordCraft readiness check failed: " + lastErrorText, "WORDCRAFT_READY_FAILED");
    }
    if (isAborted()) {
      const detail = getAbortDetail();
      throw makeError(
        "WordCraft exited before the control server became ready" + (detail ? ": " + detail : "."),
        "WORDCRAFT_EXITED_EARLY"
      );
    }
    const waitMs = Math.min(pollIntervalMs, Math.max(10, deadline - Date.now()));
    if (waitMs > 0) await sleep(waitMs);
  }
  throw makeError(
    "Timed out waiting for WordCraft control server" + (lastErrorText ? " (" + lastErrorText + ")" : "."),
    "ETIMEDOUT"
  );
}

async function connectWordcraft(options = {}) {
  const host = validateConnectHost(options.host || DEFAULT_HOST, options);
  const port = validatePort(options.port);
  const { cliBin } = resolveWordcraftBins(options);
  const minVersion = options.minVersion || MIN_WORDCRAFT_VERSION;
  const connectTimeoutMs = options.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS;
  const deadline = Date.now() + connectTimeoutMs;

  if (!options.skipInstallCheck) {
    assertWordcraftInstalled(Object.assign({}, options, { requireApp: false, requireCli: true, minVersion }));
  }

  const args = buildMcpConnectArgs({ host, port, allowRemoteHost: options.allowRemoteHost });
  const clientFactory = options.clientFactory || createMcpClient;
  const client = clientFactory({
    command: cliBin,
    args,
    cwd: options.cwd,
    env: options.env,
    spawnFn: options.spawnFn,
    timeoutMs: options.timeoutMs || DEFAULT_REQUEST_TIMEOUT_MS,
    shutdownTimeoutMs: options.shutdownTimeoutMs,
    terminationGraceMs: options.terminationGraceMs,
    onNotification: options.onNotification,
    onClose: options.onClose
  });

  const remainingTimeout = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw makeError("Timed out connecting to WordCraft MCP server on " + host + ":" + port + ".", "ETIMEDOUT");
    }
    return remaining;
  };

  try {
    await client.initialize({ timeoutMs: remainingTimeout() });
    const capabilities = await client.checkCapabilities({
      minVersion,
      requiredTools: options.requiredTools,
      expectedServerNames: options.expectedServerNames,
      strict: true,
      timeoutMs: remainingTimeout()
    });
    if (options.waitForReady !== false) {
      await waitForWordcraftReady(client, Object.assign({}, options, { connectTimeoutMs: remainingTimeout() }));
    }
    return {
      client,
      host,
      port,
      capabilities,
      close: () => client.close()
    };
  } catch (err) {
    await client.close();
    throw err;
  }
}

async function launchWordcraft(options = {}) {
  const host = validateLaunchHost(options.host);
  const minVersion = options.minVersion || MIN_WORDCRAFT_VERSION;
  const { appBin } = resolveWordcraftBins(options);

  if (!options.skipInstallCheck) {
    assertWordcraftInstalled(Object.assign({}, options, { requireApp: true, requireCli: false, minVersion }));
  }

  const port = await selectFreePort({ host, port: options.port, allowRemoteHost: false });
  const args = buildAppLaunchArgs({
    port,
    filePath: options.filePath,
    cwd: options.cwd,
    extraArgs: options.extraArgs
  });
  const spawnFn = options.spawnFn || spawn;
  const child = spawnFn(appBin, args, {
    cwd: options.cwd,
    env: options.env || process.env,
    stdio: ["ignore", "pipe", "pipe"]
  });

  let exited = false;
  let exitCode = null;
  let exitSignal = null;
  let spawnError = null;
  let stdoutTail = "";
  let stderrTail = "";
  let stopPromise = null;
  let exitNotified = false;
  const exitListeners = new Set();
  if (typeof options.onExit === "function") {
    exitListeners.add(options.onExit);
  }

  const buildExitInfo = () => ({
    exitCode,
    exitSignal,
    spawnError,
    logs: { stdout: stdoutTail, stderr: stderrTail }
  });

  const notifyExit = () => {
    if (exitNotified) return;
    exitNotified = true;
    const info = buildExitInfo();
    for (const listener of Array.from(exitListeners)) {
      try {
        listener(info);
      } catch (_) {
        void 0;
      }
    }
  };

  if (child.stdout && typeof child.stdout.on === "function") {
    child.stdout.on("data", (chunk) => { stdoutTail = appendTail(stdoutTail, chunk); });
    child.stdout.on("error", () => {});
  }
  if (child.stderr && typeof child.stderr.on === "function") {
    child.stderr.on("data", (chunk) => { stderrTail = appendTail(stderrTail, chunk); });
    child.stderr.on("error", () => {});
  }
  if (typeof child.once === "function") {
    child.once("error", (err) => {
      spawnError = err;
      exited = true;
      notifyExit();
    });
    child.once("close", (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      notifyExit();
    });
  }

  const onExit = (listener) => {
    if (typeof listener !== "function") {
      throw new TypeError("onExit listener must be a function.");
    }
    exitListeners.add(listener);
    if (exitNotified) {
      queueMicrotask(() => {
        if (exitListeners.has(listener)) {
          try {
            listener(buildExitInfo());
          } catch (_) {
            void 0;
          }
        }
      });
    }
    return () => {
      exitListeners.delete(listener);
    };
  };

  const stop = (stopOpts = {}) => {
    if (exited) {
      destroyChildStreams(child);
      return Promise.resolve({ exited: true, code: exitCode, signal: exitSignal });
    }
    if (stopPromise) return stopPromise;
    stopPromise = terminateProcess(child, {
      shutdownTimeoutMs: stopOpts.shutdownTimeoutMs !== undefined ? stopOpts.shutdownTimeoutMs : options.shutdownTimeoutMs
    });
    return stopPromise;
  };

  return {
    child,
    pid: child.pid || null,
    host,
    port,
    args,
    isExited: () => exited,
    exitStatus: () => ({ exited, exitCode, exitSignal, spawnError }),
    getLogs: () => ({ stdout: stdoutTail, stderr: stderrTail }),
    onExit,
    stop
  };
}

async function startWordcraftSession(options = {}) {
  const minVersion = options.minVersion || MIN_WORDCRAFT_VERSION;
  const connectTimeoutMs = options.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS;
  const deadline = Date.now() + connectTimeoutMs;
  if (!options.skipInstallCheck) {
    assertWordcraftInstalled(Object.assign({}, options, { requireApp: true, requireCli: true, minVersion }));
  }

  const app = await launchWordcraft(Object.assign({}, options, { skipInstallCheck: true, onExit: undefined }));
  let conn = null;
  let closed = false;
  let closePromise = null;
  let detachSignals = null;
  let sessionReady = false;
  let appExitDelivered = false;
  let appExitSnapshot = null;
  const appExitListeners = new Set();
  if (typeof options.onAppExit === "function") {
    appExitListeners.add(options.onAppExit);
  }

  const deliverAppExit = (info) => {
    appExitSnapshot = Object.assign({}, info, { unexpected: !closed });
    if (!sessionReady || appExitDelivered) return;
    appExitDelivered = true;
    for (const listener of Array.from(appExitListeners)) {
      try {
        listener(appExitSnapshot);
      } catch (_) {
        void 0;
      }
    }
  };

  app.onExit(deliverAppExit);

  const onAppExit = (listener) => {
    if (typeof listener !== "function") {
      throw new TypeError("onAppExit listener must be a function.");
    }
    appExitListeners.add(listener);
    if (appExitDelivered && appExitSnapshot) {
      queueMicrotask(() => {
        if (appExitListeners.has(listener)) {
          try {
            listener(appExitSnapshot);
          } catch (_) {
            void 0;
          }
        }
      });
    }
    return () => {
      appExitListeners.delete(listener);
    };
  };

  const getAbortDetail = () => {
    const status = app.exitStatus();
    if (status.spawnError) {
      if (status.spawnError.code === "ENOENT") {
        return missingWordcraftGuidance([resolveWordcraftBins(options).appBin], { minVersion });
      }
      return status.spawnError.message;
    }
    const logs = app.getLogs();
    const tail = (logs.stderr || logs.stdout || "").trim().slice(-600);
    const reason = status.exitSignal ? "signal " + status.exitSignal : "exit code " + status.exitCode;
    return tail ? reason + " (" + tail + ")" : reason;
  };

  const close = () => {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = (async () => {
      if (detachSignals) {
        detachSignals();
        detachSignals = null;
      }
      try {
        if (conn) {
          await conn.close();
        }
      } finally {
        await app.stop();
      }
    })();
    return closePromise;
  };

  try {
    if (options.waitForPort !== false && options.waitForReady !== false) {
      const portBudget = deadline - Date.now();
      if (portBudget <= 0) {
        throw makeError("Timed out waiting for WordCraft control server on " + app.host + ":" + app.port + ".", "ETIMEDOUT");
      }
      await waitForPortListening(app.host, app.port, {
        timeoutMs: portBudget,
        pollIntervalMs: options.pollIntervalMs,
        probeFn: options.probeFn,
        isAborted: () => app.isExited(),
        getAbortDetail
      });
    }
    const connectBudget = deadline - Date.now();
    if (connectBudget <= 0) {
      throw makeError("Timed out connecting to WordCraft control server on " + app.host + ":" + app.port + ".", "ETIMEDOUT");
    }
    conn = await connectWordcraft(Object.assign({}, options, {
      skipInstallCheck: true,
      host: app.host,
      port: app.port,
      allowRemoteHost: false,
      connectTimeoutMs: connectBudget,
      isAborted: () => app.isExited(),
      getAbortDetail
    }));
  } catch (err) {
    await close();
    throw err;
  }

  sessionReady = true;
  if (appExitSnapshot && !appExitDelivered) {
    queueMicrotask(() => {
      if (!appExitDelivered && appExitSnapshot) {
        deliverAppExit(appExitSnapshot);
      }
    });
  }

  if (options.registerSignals) {
    const signalTarget = options.signalTarget || process;
    const onSignal = (signal) => {
      if (detachSignals) {
        detachSignals();
        detachSignals = null;
      }
      const exitCode = signal === "SIGINT" ? 130 : 143;
      const cleanup = close().catch(() => {});
      if (typeof options.onSignal === "function") {
        cleanup.then(() => options.onSignal(signal, exitCode));
        return;
      }
      if (typeof options.exitFn === "function") {
        cleanup.then(() => options.exitFn(exitCode, signal));
        return;
      }
      if (signalTarget === process && options.exitOnSignal !== false) {
        cleanup.then(() => process.exit(exitCode));
      }
    };
    const onSigInt = () => onSignal("SIGINT");
    const onSigTerm = () => onSignal("SIGTERM");
    signalTarget.once("SIGINT", onSigInt);
    signalTarget.once("SIGTERM", onSigTerm);
    detachSignals = () => {
      signalTarget.removeListener("SIGINT", onSigInt);
      signalTarget.removeListener("SIGTERM", onSigTerm);
    };
  }

  return {
    client: conn.client,
    app,
    host: app.host,
    port: app.port,
    capabilities: conn.capabilities,
    onAppExit,
    isClosed: () => closed,
    close
  };
}

module.exports = {
  MIN_WORDCRAFT_VERSION,
  MCP_PROTOCOL_VERSION,
  DEFAULT_HOST,
  EXPECTED_SERVER_NAMES,
  REQUIRED_LIVE_TOOLS,
  GRANULAR_PATCH_TOOLS,
  DESKTOP_UI_TOOLS,
  KNOWN_TOOLS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  DEFAULT_TERMINATION_GRACE_MS,
  parseSemver,
  compareSemver,
  isVersionSupported,
  resolveWordcraftBins,
  missingWordcraftGuidance,
  probeBinaryVersion,
  checkWordcraftInstallation,
  assertWordcraftInstalled,
  validatePort,
  validateConnectHost,
  validateLaunchHost,
  buildAppLaunchArgs,
  buildMcpConnectArgs,
  selectFreePort,
  waitForPortListening,
  extractToolText,
  parseToolJson,
  evaluateCapabilities,
  isTransientConnectError,
  terminateProcess,
  createMcpClient,
  waitForWordcraftReady,
  connectWordcraft,
  launchWordcraft,
  startWordcraftSession
};
