"use strict";

const net = require("net");
const { spawn, spawnSync } = require("child_process");
const { StringDecoder } = require("string_decoder");
const PKG_VERSION = require("../package.json").version;

const MIN_WORDCRAFT_VERSION = "0.19.0";
const MCP_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_HOST = "127.0.0.1";
const REQUIRED_LIVE_TOOLS = ["open_document", "list_documents", "execute"];
const GRANULAR_PATCH_TOOLS = ["select_text", "type_text", "batch", "inspect_document"];
const KNOWN_TOOLS = [
  "list_commands",
  "execute",
  "batch",
  "type_text",
  "select_text",
  "inspect_document",
  "render_page",
  "save_document",
  "open_document",
  "list_documents"
];
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000;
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
    timeout,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (!res || res.error) {
    const code = res && res.error ? res.error.code : "ENOENT";
    return {
      bin,
      found: false,
      version: null,
      raw: "",
      errorCode: code || "UNKNOWN",
      errorMessage: res && res.error ? res.error.message : "Failed to start " + bin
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

function buildAppLaunchArgs(options = {}) {
  const port = validatePort(options.port);
  const args = ["--control", String(port)];
  if (Array.isArray(options.extraArgs)) {
    for (const item of options.extraArgs) {
      if (item !== undefined && item !== null) args.push(String(item));
    }
  }
  if (options.filePath) {
    args.push(String(options.filePath));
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
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (isAborted()) {
      throw makeError("WordCraft exited before control server became ready on " + validHost + ":" + validPort + ".", "WORDCRAFT_EXITED_EARLY");
    }
    const remaining = Math.max(50, Math.min(1000, deadline - Date.now()));
    const open = await probeFn(validHost, validPort, remaining);
    if (open) return true;
    if (isAborted()) {
      throw makeError("WordCraft exited before control server became ready on " + validHost + ":" + validPort + ".", "WORDCRAFT_EXITED_EARLY");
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
  const serverInfo = initResult && initResult.serverInfo ? initResult.serverInfo : {};
  const serverName = typeof serverInfo.name === "string" ? serverInfo.name : null;
  const rawVersion = typeof serverInfo.version === "string" ? serverInfo.version : (options.fallbackVersion || null);
  const parsedVersion = parseSemver(rawVersion);
  const serverVersion = parsedVersion ? parsedVersion.version : null;
  const versionSupported = Boolean(serverVersion && isVersionSupported(serverVersion, minVersion));
  const availableTools = Array.from(new Set(normalizeToolsList(toolsResult))).sort();
  const toolSet = new Set(availableTools);
  const missingRequiredTools = requiredTools.filter((name) => !toolSet.has(name));
  const supportsGranularPatch = GRANULAR_PATCH_TOOLS.every((name) => toolSet.has(name));
  const supportsRender = toolSet.has("render_page");
  const supportsSave = toolSet.has("save_document");
  const issues = [];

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
    serverVersion,
    minVersion,
    versionSupported,
    availableTools,
    missingRequiredTools,
    supportsGranularPatch,
    supportsRender,
    supportsSave,
    issues
  };
}

function isTransientConnectError(message) {
  return /not reachable|connection refused|econnrefused|control[- ]?key|no such file|enoent|broken pipe|connection reset|timed out/i.test(String(message || ""));
}

function terminateProcess(child, options = {}) {
  if (!child || typeof child.kill !== "function") {
    return Promise.resolve({ exited: true });
  }
  const hasExited = () => child.exitCode !== null || child.signalCode !== null || child.killed === true && child.exitCode !== null;
  if (child.exitCode !== null || child.signalCode !== null) {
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
      finish({ exited: false, timedOut: true });
    }, Math.max(timeoutMs, killGraceMs + 100));
    if (forceTimer.unref) forceTimer.unref();
  });
}

function createMcpClient(options = {}) {
  const defaultTimeoutMs = options.timeoutMs || DEFAULT_REQUEST_TIMEOUT_MS;
  const shutdownTimeoutMs = options.shutdownTimeoutMs !== undefined ? options.shutdownTimeoutMs : DEFAULT_SHUTDOWN_TIMEOUT_MS;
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
  let stderrTail = "";
  let lineBuffer = "";
  let initResult = null;
  let toolsCache = null;
  let terminalError = null;
  const decoder = new StringDecoder("utf8");
  const pending = new Map();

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
    if (err) {
      rejectAllPending(err);
    } else if (pending.size > 0) {
      rejectAllPending(buildTerminationError("WordCraft MCP connection closed before response arrived", "WORDCRAFT_CLOSED"));
    }
    if (onClose) onClose(err || null);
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
    if (!msg || typeof msg !== "object") return;
    if (Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== null && msg.id !== undefined) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      if (msg.error) {
        const errMsg = typeof msg.error.message === "string" ? msg.error.message : JSON.stringify(msg.error);
        entry.reject(makeError("WordCraft MCP error (" + entry.method + "): " + errMsg, "WORDCRAFT_RPC_ERROR", { rpcError: msg.error }));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (msg.method && onNotification) {
      onNotification(msg);
    }
  };

  const onStdoutData = (chunk) => {
    const decoded = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
    lineBuffer += decoded;
    if (Buffer.byteLength(lineBuffer, "utf8") > maxLineBytes && !lineBuffer.includes("\n")) {
      lineBuffer = "";
      markClosed(makeError("WordCraft MCP response line exceeded size limit (" + maxLineBytes + " bytes).", "WORDCRAFT_LINE_TOO_LARGE"));
      return;
    }
    let newlineIndex = lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = lineBuffer.slice(0, newlineIndex);
      lineBuffer = lineBuffer.slice(newlineIndex + 1);
      if (Buffer.byteLength(line, "utf8") > maxLineBytes) {
        markClosed(makeError("WordCraft MCP response line exceeded size limit (" + maxLineBytes + " bytes).", "WORDCRAFT_LINE_TOO_LARGE"));
        return;
      }
      handleLine(line);
      newlineIndex = lineBuffer.indexOf("\n");
    }
  };

  const onStdoutEnd = () => {
    const tail = lineBuffer + decoder.end();
    lineBuffer = "";
    if (tail.trim()) handleLine(tail);
    if (!closing) {
      markClosed(buildTerminationError("WordCraft MCP stream ended unexpectedly", "WORDCRAFT_EOF"));
    } else {
      markClosed(null);
    }
  };

  stdout.on("data", onStdoutData);
  stdout.once("end", onStdoutEnd);
  stdout.on("error", (err) => {
    markClosed(makeError("WordCraft MCP stdout error: " + err.message, err.code || "WORDCRAFT_STREAM_ERROR"));
  });
  stdin.on("error", (err) => {
    if (!closing) {
      markClosed(makeError("WordCraft MCP stdin error: " + err.message, err.code || "WORDCRAFT_STREAM_ERROR"));
    }
  });

  if (stderr && typeof stderr.on === "function") {
    stderr.on("data", (chunk) => {
      stderrTail = appendTail(stderrTail, chunk);
    });
  }

  if (child && typeof child.once === "function") {
    child.once("error", (err) => {
      if (err && err.code === "ENOENT") {
        const missingName = options.command || "wordcraft-cli";
        markClosed(makeError(missingWordcraftGuidance([missingName]), "WORDCRAFT_NOT_FOUND"));
      } else {
        markClosed(makeError("Failed to start WordCraft MCP process: " + (err ? err.message : "unknown error"), err && err.code ? err.code : "WORDCRAFT_SPAWN_ERROR"));
      }
    });
    child.once("close", (code, signal) => {
      if (closing) {
        markClosed(null);
      } else {
        const detail = signal ? "signal " + signal : "exit code " + code;
        markClosed(buildTerminationError("WordCraft MCP process exited unexpectedly (" + detail + ")", "WORDCRAFT_PROCESS_EXITED"));
      }
    });
  }

  const writeMessage = (payload) => {
    if (closed || closing) {
      throw terminalError || makeError("WordCraft MCP client is closed.", "WORDCRAFT_CLOSED");
    }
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
      throw makeError(report.issues.join(" "), "WORDCRAFT_CAPABILITY_ERROR", { capabilities: report });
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
        await terminateProcess(child, { shutdownTimeoutMs });
      }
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
    onNotification: options.onNotification,
    onClose: options.onClose
  });

  try {
    await client.initialize({ timeoutMs: options.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS });
    const capabilities = await client.checkCapabilities({
      minVersion,
      requiredTools: options.requiredTools,
      strict: true,
      timeoutMs: options.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS
    });
    if (options.waitForReady !== false) {
      await waitForWordcraftReady(client, options);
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
  const host = validateConnectHost(options.host || DEFAULT_HOST, options);
  const minVersion = options.minVersion || MIN_WORDCRAFT_VERSION;
  const { appBin } = resolveWordcraftBins(options);

  if (!options.skipInstallCheck) {
    assertWordcraftInstalled(Object.assign({}, options, { requireApp: true, requireCli: false, minVersion }));
  }

  const port = await selectFreePort({ host, port: options.port, allowRemoteHost: options.allowRemoteHost });
  const args = buildAppLaunchArgs({ port, filePath: options.filePath, extraArgs: options.extraArgs });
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

  if (child.stdout && typeof child.stdout.on === "function") {
    child.stdout.on("data", (chunk) => { stdoutTail = appendTail(stdoutTail, chunk); });
  }
  if (child.stderr && typeof child.stderr.on === "function") {
    child.stderr.on("data", (chunk) => { stderrTail = appendTail(stderrTail, chunk); });
  }
  if (typeof child.once === "function") {
    child.once("error", (err) => {
      spawnError = err;
      exited = true;
    });
    child.once("close", (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
    });
  }

  const stop = (stopOpts = {}) => {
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
    stop
  };
}

async function startWordcraftSession(options = {}) {
  const minVersion = options.minVersion || MIN_WORDCRAFT_VERSION;
  if (!options.skipInstallCheck) {
    assertWordcraftInstalled(Object.assign({}, options, { requireApp: true, requireCli: true, minVersion }));
  }

  const app = await launchWordcraft(Object.assign({}, options, { skipInstallCheck: true }));
  let conn = null;
  let closed = false;
  let closePromise = null;
  let detachSignals = null;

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
      if (conn) {
        await conn.close();
      }
      await app.stop();
    })();
    return closePromise;
  };

  try {
    conn = await connectWordcraft(Object.assign({}, options, {
      skipInstallCheck: true,
      host: app.host,
      port: app.port,
      isAborted: () => app.isExited(),
      getAbortDetail
    }));
  } catch (err) {
    await close();
    throw err;
  }

  if (options.registerSignals) {
    const signalTarget = options.signalTarget || process;
    const onSignal = () => {
      close().catch(() => {});
    };
    signalTarget.once("SIGINT", onSignal);
    signalTarget.once("SIGTERM", onSignal);
    detachSignals = () => {
      signalTarget.removeListener("SIGINT", onSignal);
      signalTarget.removeListener("SIGTERM", onSignal);
    };
  }

  return {
    client: conn.client,
    app,
    host: app.host,
    port: app.port,
    capabilities: conn.capabilities,
    isClosed: () => closed,
    close
  };
}

module.exports = {
  MIN_WORDCRAFT_VERSION,
  MCP_PROTOCOL_VERSION,
  DEFAULT_HOST,
  REQUIRED_LIVE_TOOLS,
  GRANULAR_PATCH_TOOLS,
  KNOWN_TOOLS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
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
