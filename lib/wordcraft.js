"use strict";

// WordCraft live-preview transport.
//
// Nyerast talks to the WordCraft desktop app directly over its loopback
// control protocol (`wordcraft --control PORT --control-token-file PATH`):
// one JSON object per line over TCP on 127.0.0.1, authenticated with a
// per-session ephemeral token via HMAC challenge-response (the token itself
// is never sent). The older `wordcraft-cli mcp --connect` bridge was removed
// upstream in WordCraft 0.22 (`--connect` is deprecated and ignored there,
// and the MCP route can silently fall back to a headless session), so it is
// no longer used at all: no headless session can masquerade as the GUI
// window this client is attached to.
//
// The wire protocol is verified against WordCraft 0.22.x only. Other
// versions are rejected with a clear message instead of being guessed at,
// and a capability probe (required commands + ui.inspect) runs on every
// connection so an incompatible server fails closed before any document is
// touched.

const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { StringDecoder } = require("string_decoder");

const MIN_WORDCRAFT_VERSION = "0.22.0";
// Exclusive upper bound: the control protocol is only verified on 0.22.x.
const MAX_WORDCRAFT_VERSION_EXCLUSIVE = "0.23.0";
const DEFAULT_HOST = "127.0.0.1";
// HMAC labels for challenge authentication. Verified against WordCraft
// 0.22.0: the suite-shared control server uses the "photocraft-control-v1"
// label for every Craft app, WordCraft included.
const AUTH_LABEL_SERVER = "photocraft-control-v1 server";
const AUTH_LABEL_CLIENT = "photocraft-control-v1 client";
const TOKEN_HEX_RE = /^[0-9a-f]{64}$/;
// Client-contract tool names kept stable for lib/live.js. Each maps to one
// control-protocol command (see TOOL_COMMANDS); `batch` is executed
// client-side as a sequence because the protocol has no batch method.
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
  "list_documents",
  "ui_inspect"
];
const REQUIRED_LIVE_TOOLS = ["open_document", "list_documents", "execute"];
const GRANULAR_PATCH_TOOLS = ["select_text", "type_text", "batch", "inspect_document"];
// Control commands that must exist for a live session. `ui.inspect` is not
// listed by engine.commands, so it is probed separately.
const REQUIRED_COMMANDS = [
  "view.switchWindows",
  "file.open",
  "file.save",
  "file.closeDocument",
  "file.inspect",
  "file.recover",
  "document.text",
  "document.inspect",
  "select.text",
  "text.insert",
  "edit.undoHistory",
  "review.trackChanges",
  "review.acceptAll",
  "review.rejectAll"
];
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000;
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

function isVersionSupported(version, minVersion = MIN_WORDCRAFT_VERSION, maxExclusive = MAX_WORDCRAFT_VERSION_EXCLUSIVE) {
  const parsed = parseSemver(version);
  const minimum = parseSemver(minVersion);
  if (!parsed || !minimum) return false;
  if (compareSemver(parsed, minimum) < 0) return false;
  if (maxExclusive) {
    const maximum = parseSemver(maxExclusive);
    if (maximum && compareSemver(parsed, maximum) >= 0) return false;
  }
  return true;
}

function supportedVersionRangeLabel() {
  return MIN_WORDCRAFT_VERSION + " <= WordCraft < " + MAX_WORDCRAFT_VERSION_EXCLUSIVE;
}

function unsupportedVersionMessage(version) {
  return "WordCraft " + version + " is not supported by `nyerast live` (supported: " +
    supportedVersionRangeLabel() + ", verified against the 0.22 control protocol). " +
    "Install a supported WordCraft release; regular document builds work without WordCraft.";
}

function resolveWordcraftBins(options = {}) {
  const env = options.env || process.env;
  return {
    appBin: options.appBin || env.WORDCRAFT_BIN || "wordcraft"
  };
}

function missingWordcraftGuidance(missingBins, options = {}) {
  const bins = Array.from(new Set((missingBins || []).filter(Boolean)));
  const labels = bins.length > 0 ? bins.join(" and ") : "wordcraft";
  return [
    "WordCraft is required for live preview, but " + labels + " could not be found on PATH.",
    "Install WordCraft (" + supportedVersionRangeLabel() + ") from https://getartcraft.com/apps/wordcraft or https://github.com/storytold/wordcraft.",
    "If installed outside PATH, set WORDCRAFT_BIN.",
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
  const maxExclusive = options.maxVersionExclusive !== undefined
    ? options.maxVersionExclusive
    : MAX_WORDCRAFT_VERSION_EXCLUSIVE;
  const { appBin } = resolveWordcraftBins(options);
  const app = probeBinaryVersion(appBin, options);
  const missing = [];
  const issues = [];
  const warnings = [];

  if (!app.found) {
    missing.push(appBin);
    issues.push("Missing WordCraft desktop binary: " + appBin);
  } else if (app.errorCode) {
    issues.push("Failed to probe WordCraft desktop binary `" + appBin + "` (" + app.errorCode + "): " + app.errorMessage);
  } else if (!app.version) {
    issues.push("Could not determine WordCraft app version from `" + appBin + " --version` (supported: " + supportedVersionRangeLabel() + ").");
  } else if (!isVersionSupported(app.version, minVersion, maxExclusive)) {
    issues.push(unsupportedVersionMessage(app.version));
  }

  return {
    ok: missing.length === 0 && issues.length === 0,
    minVersion,
    maxVersionExclusive: maxExclusive,
    app,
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
  if (status.app && status.app.errorCode) {
    const code = status.app.errorCode === "ETIMEDOUT" ? "ETIMEDOUT" : "WORDCRAFT_PROBE_ERROR";
    throw makeError(status.issues.join(" "), code, { status, causeCode: status.app.errorCode });
  }
  throw makeError(status.issues.join(" "), "WORDCRAFT_UNSUPPORTED_VERSION", { status });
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
  // WordCraft --control binds 127.0.0.1 only; "localhost" may resolve to
  // ::1 first on some platforms and miss the listener entirely.
  return value.toLowerCase() === "localhost" ? DEFAULT_HOST : value;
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

function generateControlToken() {
  return crypto.randomBytes(32).toString("hex");
}

function validateControlToken(token) {
  const value = typeof token === "string" ? token.trim().toLowerCase() : "";
  if (!TOKEN_HEX_RE.test(value)) {
    throw makeError(
      "Invalid WordCraft control token (expected 64 hex digits). Start WordCraft with " +
      "`wordcraft --control <port> --control-token-file <path>` and point WORDCRAFT_CONTROL_TOKEN_FILE at that file, " +
      "or let `nyerast live` launch WordCraft itself.",
      "WORDCRAFT_TOKEN_INVALID"
    );
  }
  return value;
}

// Resolve the control token from explicit options or the environment.
// Returns null when no token is available; callers decide whether that is
// fatal (it is for --connect, where there is no other way to authenticate).
function resolveControlToken(options = {}) {
  const env = options.env || process.env;
  if (options.token) return validateControlToken(options.token);
  const tokenFile = options.tokenFile || env.WORDCRAFT_CONTROL_TOKEN_FILE;
  if (tokenFile) {
    let raw;
    try {
      raw = fs.readFileSync(tokenFile, "utf8");
    } catch (err) {
      throw makeError(
        "Could not read WordCraft control token file `" + tokenFile + "`: " + err.message,
        "WORDCRAFT_TOKEN_INVALID"
      );
    }
    return validateControlToken(raw);
  }
  if (env.WORDCRAFT_CONTROL_TOKEN) return validateControlToken(env.WORDCRAFT_CONTROL_TOKEN);
  return null;
}

function buildAppLaunchArgs(options = {}) {
  const port = validatePort(options.port);
  const args = ["--control", String(port)];
  if (options.tokenFile) {
    args.push("--control-token-file", String(options.tokenFile));
  } else if (options.token) {
    // Token on the command line is visible to other local processes; only
    // used when a caller explicitly asks for it. Nyerast itself always
    // passes a private token file.
    args.push("--control-token", validateControlToken(options.token));
  }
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
  const pollIntervalMs = options.pollIntervalMs !== undefined ? options.pollIntervalMs : 150;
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

function authProof(token, label, clientNonce, serverNonce) {
  return crypto
    .createHmac("sha256", token)
    .update(label + "\n" + clientNonce + "\n" + serverNonce, "utf8")
    .digest("hex");
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
  } catch (_) {
    return false;
  }
}

// Capability report from a control-protocol probe. `probe` is
// { commands: [ids from engine.commands], ui: ui.inspect result or null,
//   port }. Identity is established by the authenticated handshake plus the
// command set; there is no serverInfo in this protocol.
function evaluateCapabilities(probe, options = {}) {
  const minVersion = options.minVersion || MIN_WORDCRAFT_VERSION;
  const commandIds = new Set(
    (probe && Array.isArray(probe.commands) ? probe.commands : [])
      .map((entry) => (typeof entry === "string" ? entry : entry && typeof entry.id === "string" ? entry.id : null))
      .filter(Boolean)
  );
  const ui = probe && probe.ui && typeof probe.ui === "object" ? probe.ui : null;
  const missingRequiredCommands = REQUIRED_COMMANDS.filter((id) => !commandIds.has(id));
  const uiInspectOk = Boolean(ui && Array.isArray(ui.documents));
  const agentPort = ui && ui.agentLink && Number.isInteger(ui.agentLink.port) ? ui.agentLink.port : null;
  const portMatches = agentPort === null || !probe || !probe.port || agentPort === probe.port;

  const toolAvailable = {
    list_commands: commandIds.size > 0,
    execute: commandIds.size > 0,
    insert_table: commandIds.has("insert.table"),
    batch: commandIds.size > 0,
    new_document: commandIds.has("file.new"),
    open_document: commandIds.has("file.open"),
    save_document: commandIds.has("file.save"),
    type_text: commandIds.has("text.insert"),
    select_text: commandIds.has("select.text"),
    get_text: commandIds.has("document.text"),
    inspect_document: commandIds.has("document.inspect"),
    list_documents: commandIds.has("view.switchWindows"),
    ui_inspect: uiInspectOk
  };
  const availableTools = KNOWN_TOOLS.filter((name) => toolAvailable[name]);
  const toolSet = new Set(availableTools);
  const requiredTools = Array.isArray(options.requiredTools) ? options.requiredTools : REQUIRED_LIVE_TOOLS;
  const missingRequiredTools = requiredTools.filter((name) => !toolSet.has(name));

  const serverVersion = options.serverVersion ? (parseSemver(options.serverVersion) || {}).version || null : null;
  const versionSupported = serverVersion
    ? isVersionSupported(serverVersion, minVersion, options.maxVersionExclusive)
    : null;

  const issues = [];
  if (commandIds.size === 0) {
    issues.push("WordCraft control server did not report its command list (engine.commands); it may not be WordCraft " + MIN_WORDCRAFT_VERSION + ".");
  }
  if (missingRequiredCommands.length > 0) {
    issues.push("WordCraft control server is missing required command(s): " + missingRequiredCommands.join(", ") +
      ". `nyerast live` supports " + supportedVersionRangeLabel() + ".");
  }
  if (!uiInspectOk) {
    issues.push("WordCraft control server did not answer ui.inspect with a document list; refusing to treat it as the desktop window.");
  }
  if (!portMatches) {
    issues.push("WordCraft ui.inspect reports control port " + agentPort + ", not " + probe.port + "; refusing a mismatched instance.");
  }
  if (missingRequiredTools.length > 0) {
    issues.push("WordCraft control server is missing required capability: " + missingRequiredTools.join(", ") + ".");
  }
  if (serverVersion && !versionSupported) {
    issues.push(unsupportedVersionMessage(serverVersion));
  }

  return {
    ok: issues.length === 0,
    transport: "control",
    serverName: "wordcraft",
    serverIdentityValid: commandIds.size > 0 && uiInspectOk && portMatches,
    serverVersion,
    minVersion,
    maxVersionExclusive: MAX_WORDCRAFT_VERSION_EXCLUSIVE,
    versionSupported,
    availableTools,
    unknownTools: [],
    missingRequiredTools,
    missingRequiredCommands,
    commandCount: commandIds.size,
    supportsGranularPatch: GRANULAR_PATCH_TOOLS.every((name) => toolSet.has(name)),
    supportsRender: false,
    supportsSave: toolSet.has("save_document"),
    supportsNewDocument: toolSet.has("new_document"),
    supportsGetText: toolSet.has("get_text"),
    supportsInsertTable: toolSet.has("insert_table"),
    supportsSetAuthor: commandIds.has("file.setAuthor"),
    supportsUiAutomation: false,
    issues
  };
}

// Run one agent operation under the agent's name, then always restore
// the original author. `file.setAuthor {"name": ...}` sets the session
// user name that new tracked changes and comments are recorded under.
// The restore runs in a finally block, so a failed patch, a disconnect,
// or a thrown error can never leave the agent name active; when the
// restore itself fails (IPC gone), `onRestoreFailed` lets the caller
// persist recovery state for the next connection.
async function withAuthor(client, options, fn) {
  const agentName = options && options.agentName;
  const originalAuthor = options && options.originalAuthor;
  const docId = options ? options.docId : undefined;
  if (!agentName || !originalAuthor || agentName === originalAuthor ||
      (options && options.supportsSetAuthor === false)) {
    return fn();
  }
  // Persist recovery state before the author changes, so a crash in
  // between still leaves a way back to the original author.
  if (options && typeof options.onAuthorSet === "function") {
    options.onAuthorSet();
  }
  let setRes;
  try {
    setRes = await client.execute("file.setAuthor", { name: agentName }, {
      doc: docId,
      allowError: true
    });
  } catch (err) {
    if (options && typeof options.onSetAuthorFailed === "function") {
      options.onSetAuthorFailed(err);
    }
    throw err;
  }
  if (setRes && setRes.isError) {
    // Attribution is best-effort against an alpha protocol: patching
    // must not fail because the author command was refused.
    if (options && typeof options.onSetAuthorFailed === "function") {
      options.onSetAuthorFailed(setRes);
    }
    return fn();
  }
  try {
    return await fn();
  } finally {
    let restored = false;
    try {
      const restoreRes = await client.execute("file.setAuthor", { name: originalAuthor }, {
        doc: docId,
        allowError: true
      });
      restored = !(restoreRes && restoreRes.isError);
    } catch (_) {
      restored = false;
    }
    if (restored) {
      if (options && typeof options.onAuthorRestored === "function") {
        options.onAuthorRestored();
      }
    } else if (options && typeof options.onRestoreFailed === "function") {
      options.onRestoreFailed();
    }
  }
}

function isTransientConnectError(message) {
  return /not reachable|connection refused|actively refused|econnrefused|wsaeconnrefused|\bos error (?:2|61|111|10053|10054|10061)\b|no such file|cannot find the file|enoent|broken pipe|epipe|connection reset|econnreset|forcibly closed|connection aborted|timed out|etimedout/i.test(String(message || ""));
}

// Direct control-protocol client. Preserves the method contract lib/live.js
// already uses (callTool + named helpers returning {isError, text, json}).
//
// Document targeting: the protocol acts on the active document and ignores
// a `doc` parameter, so when a caller names a document this client first
// switches to it (view.switchWindows) and verifies it became active.
// Commands therefore never silently land in whichever document happens to
// be in front.
function createControlClient(options = {}) {
  const host = validateConnectHost(options.host || DEFAULT_HOST, options);
  const port = validatePort(options.port);
  const token = options.token ? validateControlToken(options.token) : null;
  const defaultTimeoutMs = options.timeoutMs || DEFAULT_REQUEST_TIMEOUT_MS;
  const maxLineBytes = options.maxLineBytes || MAX_LINE_BYTES;
  const onClose = typeof options.onClose === "function" ? options.onClose : null;
  const socketFactory = options.socketFactory || ((connectOpts) => net.createConnection(connectOpts));

  let socket = null;
  let nextId = 1;
  let closed = false;
  let closing = false;
  let closePromise = null;
  let authenticated = false;
  let activeDocId = null;
  let capabilities = null;
  let terminalError = null;
  let lineBuffer = "";
  const decoder = new StringDecoder("utf8");
  const pending = new Map();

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
    authenticated = false;
    if (err) {
      rejectAllPending(err);
    } else if (pending.size > 0) {
      rejectAllPending(makeError("WordCraft control connection closed before response arrived.", "WORDCRAFT_CLOSED"));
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
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    if (!Object.prototype.hasOwnProperty.call(msg, "id")) return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(msg.id);
    if (msg.ok === true) {
      entry.resolve(msg.result !== undefined ? msg.result : null);
    } else {
      const message = typeof msg.error === "string" && msg.error ? msg.error : "unknown control error";
      entry.reject(makeError(message, "WORDCRAFT_COMMAND_ERROR", { command: entry.method }));
    }
  };

  const onData = (chunk) => {
    if (closed) return;
    lineBuffer += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
    let newlineIndex = lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = lineBuffer.slice(0, newlineIndex);
      lineBuffer = lineBuffer.slice(newlineIndex + 1);
      if (Buffer.byteLength(line, "utf8") > maxLineBytes) {
        const err = makeError("WordCraft control response line exceeded size limit (" + maxLineBytes + " bytes).", "WORDCRAFT_LINE_TOO_LARGE");
        markClosed(err);
        destroyStreamQuietly(socket);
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
      const err = makeError("WordCraft control response line exceeded size limit (" + maxLineBytes + " bytes).", "WORDCRAFT_LINE_TOO_LARGE");
      markClosed(err);
      destroyStreamQuietly(socket);
    }
  };

  const ensureSocket = () => {
    if (socket) return socket;
    socket = socketFactory({ host, port });
    socket.on("data", onData);
    socket.on("error", (err) => {
      if (closing) return;
      const code = err && err.code ? err.code : "WORDCRAFT_STREAM_ERROR";
      markClosed(makeError("WordCraft control connection failed: " + err.message, code, { causeCode: code }));
    });
    socket.on("close", () => {
      if (closing) {
        markClosed(null);
        return;
      }
      markClosed(makeError("WordCraft control connection closed unexpectedly.", "WORDCRAFT_DISCONNECTED"));
    });
    if (typeof socket.setNoDelay === "function") socket.setNoDelay(true);
    return socket;
  };

  const request = (method, params, reqOpts = {}) => {
    if (closed || closing) {
      return Promise.reject(terminalError || makeError("WordCraft control client is closed.", "WORDCRAFT_CLOSED"));
    }
    const sock = ensureSocket();
    const id = nextId++;
    const timeoutMs = reqOpts.timeoutMs || defaultTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(makeError("WordCraft control request `" + method + "` timed out after " + timeoutMs + "ms.", "ETIMEDOUT"));
      }, timeoutMs);
      pending.set(id, { method, resolve, reject, timer });
      try {
        sock.write(JSON.stringify({ id, method, params: params || {} }) + "\n", "utf8");
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  };

  // Challenge-response authentication: the server proves it holds the token
  // before the client sends anything derived from it, so a process that
  // merely occupies the port learns nothing and is rejected.
  const authenticate = async (reqOpts = {}) => {
    if (authenticated) return { authenticated: true };
    if (!token) {
      throw makeError(
        "No WordCraft control token available for " + host + ":" + port + ". " +
        "Start WordCraft with `wordcraft --control " + port + " --control-token-file <path>` and set " +
        "WORDCRAFT_CONTROL_TOKEN_FILE to that path, or let `nyerast live` launch WordCraft itself.",
        "WORDCRAFT_TOKEN_MISSING"
      );
    }
    const clientNonce = crypto.randomBytes(32).toString("hex");
    let challenge;
    try {
      challenge = await request("auth.challenge", { clientNonce }, reqOpts);
    } catch (err) {
      throw makeError(
        "WordCraft control authentication failed on " + host + ":" + port + ": " + err.message +
        ". The listener may not be WordCraft " + MIN_WORDCRAFT_VERSION + ", or the token does not match this instance.",
        "WORDCRAFT_AUTH_FAILED",
        { cause: err }
      );
    }
    const serverNonce = challenge && typeof challenge.serverNonce === "string" ? challenge.serverNonce.toLowerCase() : "";
    const serverProof = challenge && typeof challenge.serverProof === "string" ? challenge.serverProof.toLowerCase() : "";
    if (!TOKEN_HEX_RE.test(serverNonce) || !timingSafeHexEqual(serverProof, authProof(token, AUTH_LABEL_SERVER, clientNonce, serverNonce))) {
      const err = makeError(
        "WordCraft control server on " + host + ":" + port + " failed identity proof " +
        "(wrong token, a different process on the port, or an unsupported WordCraft version; supported: " +
        supportedVersionRangeLabel() + "). Refusing to send commands.",
        "WORDCRAFT_IDENTITY_MISMATCH"
      );
      markClosed(err);
      destroyStreamQuietly(socket);
      throw err;
    }
    try {
      await request("auth", { proof: authProof(token, AUTH_LABEL_CLIENT, clientNonce, serverNonce) }, reqOpts);
    } catch (err) {
      throw makeError(
        "WordCraft control authentication was rejected on " + host + ":" + port + ": " + err.message,
        "WORDCRAFT_AUTH_FAILED",
        { cause: err }
      );
    }
    authenticated = true;
    return { authenticated: true };
  };

  const noteDocuments = (result) => {
    const docs = result && Array.isArray(result.documents) ? result.documents : null;
    if (docs) {
      const active = docs.find((d) => d && d.active && Number.isInteger(d.id));
      activeDocId = active ? active.id : null;
    }
    return result;
  };

  const command = async (method, params, reqOpts = {}) => {
    if (!authenticated) await authenticate(reqOpts);
    const result = await request(method, params || {}, reqOpts);
    if (method === "view.switchWindows" || method === "ui.inspect") noteDocuments(result);
    // file.open/file.new usually activate the new document, but that is
    // not guaranteed; closing changes focus too. Never guess: the next
    // document-targeted call switches and verifies.
    if (method === "file.open" || method === "file.new" || method === "file.closeDocument") {
      activeDocId = null;
    }
    return result;
  };

  // Run `fn` with `docId` as the active document. The protocol has no
  // per-request document targeting, so switching (and verifying) is the
  // only safe way to honor a caller's document choice.
  // Document-targeted calls are serialized: a switch for one caller must
  // never interleave with another caller's commands. The switch is
  // always performed and verified — a cached active id goes stale the
  // moment the user clicks another window.
  let documentQueue = Promise.resolve();
  const withDocument = (docId, fn, reqOpts = {}) => {
    if (docId === undefined || docId === null) return fn();
    const run = async () => {
      const switched = noteDocuments(await command("view.switchWindows", { id: docId }, reqOpts));
      const docs = switched && Array.isArray(switched.documents) ? switched.documents : [];
      const entry = docs.find((d) => d && d.id === docId);
      if (!entry || !entry.active) {
        throw makeError(
          "WordCraft document " + docId + " could not be made active; refusing to run the command against a different document.",
          "WORDCRAFT_ACTIVATE_FAILED"
        );
      }
      activeDocId = docId;
      return fn();
    };
    const queued = documentQueue.then(run, run);
    documentQueue = queued.then(() => undefined, () => undefined);
    return queued;
  };

  const toolResult = (json) => ({
    isError: false,
    text: JSON.stringify(json === undefined ? null : json),
    json: json === undefined ? null : json,
    content: [{ type: "text", text: JSON.stringify(json === undefined ? null : json) }],
    raw: json
  });

  const toolError = (message) => ({
    isError: true,
    text: message,
    json: null,
    content: [{ type: "text", text: message }],
    raw: null
  });

  const runTool = async (name, args, reqOpts) => {
    const doc = args && args.doc !== undefined ? args.doc : reqOpts.doc;
    switch (name) {
      case "list_documents":
        return toolResult(noteDocuments(await command("view.switchWindows", {}, reqOpts)));
      case "ui_inspect":
        return toolResult(noteDocuments(await command("ui.inspect", {}, reqOpts)));
      case "open_document": {
        const params = { path: String(args.path) };
        if (args.password) params.password = String(args.password);
        return toolResult(await command("file.open", params, reqOpts));
      }
      case "new_document": {
        const params = {};
        if (args.template) params.template = String(args.template);
        return toolResult(await command("file.new", params, reqOpts));
      }
      case "save_document": {
        const params = {};
        if (args.path) params.path = String(args.path);
        if (args.copy) params.copy = true;
        if (args.password) params.password = String(args.password);
        return toolResult(await withDocument(doc, () => command("file.save", params, reqOpts), reqOpts));
      }
      case "execute": {
        const params = args.params && typeof args.params === "object" ? args.params : {};
        return toolResult(await withDocument(doc, () => command(String(args.command), params, reqOpts), reqOpts));
      }
      case "batch": {
        const commands = Array.isArray(args.commands) ? args.commands : [];
        const results = await withDocument(doc, async () => {
          const items = [];
          for (const item of commands) {
            const commandId = item && item.command ? String(item.command) : "";
            try {
              const result = await command(commandId, (item && item.params) || {}, reqOpts);
              items.push({ command: commandId, ok: true, result: result === undefined ? null : result });
            } catch (err) {
              // Only a command-level refusal is a batch item failure.
              // Transport/disconnect/timeout errors must propagate so
              // callers can tell a dead WordCraft from a failed patch.
              if (!err || err.code !== "WORDCRAFT_COMMAND_ERROR") {
                if (err && typeof err === "object") err.mutated = items.some((i) => i.ok);
                throw err;
              }
              items.push({ command: commandId, ok: false, error: err && err.message ? err.message : String(err) });
              if (!args.keepGoing) break;
            }
          }
          return items;
        }, reqOpts);
        const failed = results.find((item) => !item.ok);
        if (failed) {
          const res = toolResult(results);
          res.isError = true;
          res.text = failed.command + ": " + failed.error;
          return res;
        }
        return toolResult(results);
      }
      case "select_text": {
        const params = { text: String(args.text) };
        if (args.occurrence !== undefined) params.occurrence = args.occurrence;
        return toolResult(await withDocument(doc, () => command("select.text", params, reqOpts), reqOpts));
      }
      case "type_text": {
        const params = { text: String(args.text) };
        if (args.paragraphs !== undefined) params.paragraphs = Boolean(args.paragraphs);
        return toolResult(await withDocument(doc, () => command("text.insert", params, reqOpts), reqOpts));
      }
      case "get_text":
        return toolResult(await withDocument(doc, () => command("document.text", {}, reqOpts), reqOpts));
      case "inspect_document": {
        const params = {};
        if (args.text !== undefined) params.text = Boolean(args.text);
        return toolResult(await withDocument(doc, () => command("document.inspect", params, reqOpts), reqOpts));
      }
      case "insert_table": {
        const params = { rows: args.rows, cols: args.cols };
        if (args.style) params.style = String(args.style);
        return toolResult(await withDocument(doc, () => command("insert.table", params, reqOpts), reqOpts));
      }
      case "list_commands": {
        const all = await command("engine.commands", {}, reqOpts);
        const list = Array.isArray(all) ? all : [];
        const query = args.query ? String(args.query).toLowerCase() : null;
        const filtered = query
          ? list.filter((entry) => entry && (
              String(entry.id || "").toLowerCase().includes(query) ||
              String(entry.label || "").toLowerCase().includes(query)))
          : list;
        return toolResult(filtered);
      }
      default:
        return toolError("WordCraft tool `" + name + "` is not available over the control protocol.");
    }
  };

  const callTool = async (name, args = {}, reqOpts = {}) => {
    let res;
    try {
      res = await runTool(name, args || {}, reqOpts);
    } catch (err) {
      if (err && (err.code === "WORDCRAFT_COMMAND_ERROR" || err.code === "WORDCRAFT_ACTIVATE_FAILED")) {
        res = toolError(err.message);
      } else {
        throw err;
      }
    }
    if (res.isError && !reqOpts.allowError) {
      throw makeError(
        "WordCraft tool `" + name + "` failed: " + (res.text || "unknown tool error"),
        "WORDCRAFT_TOOL_ERROR",
        { toolName: name, result: res, toolText: res.text }
      );
    }
    return res;
  };

  const initialize = async (reqOpts = {}) => {
    await authenticate(reqOpts);
    return { transport: "control", host, port };
  };

  const checkCapabilities = async (capOpts = {}) => {
    if (!authenticated) await authenticate(capOpts);
    if (!capabilities || capOpts.refresh) {
      const commands = await command("engine.commands", {}, capOpts).catch(() => null);
      const ui = await command("ui.inspect", {}, capOpts).catch(() => null);
      capabilities = evaluateCapabilities(
        { commands: Array.isArray(commands) ? commands : [], ui, port },
        capOpts
      );
    }
    if (capOpts.strict && !capabilities.ok) {
      const code = !capabilities.serverIdentityValid ? "WORDCRAFT_IDENTITY_MISMATCH" : "WORDCRAFT_CAPABILITY_ERROR";
      throw makeError(capabilities.issues.join(" "), code, { capabilities });
    }
    return capabilities;
  };

  const close = () => {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      rejectAllPending(makeError("WordCraft control client closed.", "WORDCRAFT_CLOSED"));
      if (socket) {
        try {
          socket.end();
        } catch (_) {
          void 0;
        }
        destroyStreamQuietly(socket);
      }
      markClosed(null);
    })();
    return closePromise;
  };

  return {
    host,
    port,
    request,
    command,
    initialize,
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
      if (reqOpts.copy) toolArgs.copy = true;
      if (reqOpts.doc !== undefined) toolArgs.doc = reqOpts.doc;
      return callTool("save_document", toolArgs, reqOpts);
    },
    execute: (commandId, params, reqOpts = {}) => {
      const toolArgs = { command: String(commandId) };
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
    listCommands: (query, reqOpts = {}) => {
      const toolArgs = {};
      if (query) toolArgs.query = String(query);
      return callTool("list_commands", toolArgs, reqOpts);
    },
    getActiveDocId: () => activeDocId,
    isClosed: () => closed,
    close
  };
}

async function connectWordcraft(options = {}) {
  const host = validateConnectHost(options.host || DEFAULT_HOST, options);
  const port = validatePort(options.port);
  const connectTimeoutMs = options.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS;
  const deadline = Date.now() + connectTimeoutMs;
  const token = resolveControlToken(options);

  let serverVersion = options.serverVersion || null;
  if (!options.skipInstallCheck) {
    const status = assertWordcraftInstalled(options);
    serverVersion = serverVersion || (status.app && status.app.version);
  }

  const clientFactory = options.clientFactory || createControlClient;
  const client = clientFactory({
    host,
    port,
    token,
    timeoutMs: options.timeoutMs || DEFAULT_REQUEST_TIMEOUT_MS,
    onClose: options.onClose,
    socketFactory: options.socketFactory
  });

  const remainingTimeout = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw makeError("Timed out connecting to WordCraft control server on " + host + ":" + port + ".", "ETIMEDOUT");
    }
    return remaining;
  };

  try {
    await client.initialize({ timeoutMs: remainingTimeout() });
    const capabilities = await client.checkCapabilities({
      minVersion: options.minVersion,
      maxVersionExclusive: options.maxVersionExclusive,
      requiredTools: options.requiredTools,
      serverVersion,
      strict: true,
      timeoutMs: remainingTimeout()
    });
    // Readiness: the document list must answer, proving this is the live
    // desktop window and not a half-started listener.
    const ready = await client.listDocuments({ allowError: true, timeoutMs: remainingTimeout() });
    if (ready.isError) {
      throw makeError("WordCraft readiness check failed: " + (ready.text || "list_documents failed"), "WORDCRAFT_READY_FAILED");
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

function createTokenFile(token, options = {}) {
  const dir = fs.mkdtempSync(path.join(options.tmpDir || os.tmpdir(), "nyerast-wordcraft-"));
  try {
    fs.chmodSync(dir, 0o700);
  } catch (_) {
    void 0;
  }
  const tokenFile = path.join(dir, "control.token");
  fs.writeFileSync(tokenFile, token, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tokenFile, 0o600);
  } catch (_) {
    void 0;
  }
  return {
    dir,
    tokenFile,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_) {
        void 0;
      }
    }
  };
}

async function launchWordcraft(options = {}) {
  const host = validateLaunchHost(options.host);
  const { appBin } = resolveWordcraftBins(options);

  let serverVersion = options.serverVersion || null;
  if (!options.skipInstallCheck) {
    const status = assertWordcraftInstalled(options);
    serverVersion = serverVersion || (status.app && status.app.version);
  }

  const port = await selectFreePort({ host, port: options.port, allowRemoteHost: false });
  const token = options.token
    ? validateControlToken(options.token)
    : options.tokenFile
      ? validateControlToken(fs.readFileSync(options.tokenFile, "utf8"))
      : generateControlToken();
  const tokenFileState = options.tokenFile
    ? { dir: null, tokenFile: options.tokenFile, cleanup: () => {} }
    : createTokenFile(token, options);
  const args = buildAppLaunchArgs({
    port,
    tokenFile: tokenFileState.tokenFile,
    filePath: options.filePath,
    cwd: options.cwd,
    extraArgs: options.extraArgs
  });
  const spawnFn = options.spawnFn || spawn;
  let child;
  try {
    child = spawnFn(appBin, args, {
      cwd: options.cwd,
      env: options.env || process.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
  } catch (err) {
    tokenFileState.cleanup();
    throw err;
  }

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
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      let result;
      if (exited) {
        destroyChildStreams(child);
        result = { exited: true, code: exitCode, signal: exitSignal };
      } else {
        result = await terminateProcess(child, {
          shutdownTimeoutMs: stopOpts.shutdownTimeoutMs !== undefined ? stopOpts.shutdownTimeoutMs : options.shutdownTimeoutMs
        });
      }
      tokenFileState.cleanup();
      return result;
    })();
    return stopPromise;
  };

  return {
    child,
    pid: child.pid || null,
    host,
    port,
    token,
    tokenFile: tokenFileState.tokenFile,
    serverVersion,
    args,
    isExited: () => exited,
    exitStatus: () => ({ exited, exitCode, exitSignal, spawnError }),
    getLogs: () => ({ stdout: stdoutTail, stderr: stderrTail }),
    onExit,
    stop
  };
}

async function startWordcraftSession(options = {}) {
  const connectTimeoutMs = options.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS;
  const deadline = Date.now() + connectTimeoutMs;
  let serverVersion = options.serverVersion || null;
  if (!options.skipInstallCheck) {
    const status = assertWordcraftInstalled(options);
    serverVersion = serverVersion || (status.app && status.app.version);
  }

  const app = await launchWordcraft(Object.assign({}, options, {
    skipInstallCheck: true,
    serverVersion,
    onExit: undefined
  }));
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
        return missingWordcraftGuidance([resolveWordcraftBins(options).appBin]);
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
    if (options.waitForPort !== false) {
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
      token: app.token,
      tokenFile: undefined,
      serverVersion: app.serverVersion || options.serverVersion,
      allowRemoteHost: false,
      connectTimeoutMs: connectBudget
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
    let signalCount = 0;
    const onSignal = (signal) => {
      signalCount += 1;
      const exitCode = signal === "SIGINT" ? 130 : 143;
      if (signalCount > 1) {
        // Second signal: the user is forcing quit; stop waiting on cleanup.
        if (typeof options.exitFn === "function") options.exitFn(exitCode, signal);
        else if (signalTarget === process && options.exitOnSignal !== false) process.exit(exitCode);
        return;
      }
      // Keep listening during cleanup so a second signal can force
      // exit; detach only once cleanup has finished.
      const cleanup = close().catch(() => {}).then(() => {
        if (detachSignals) {
          detachSignals();
          detachSignals = null;
        }
      });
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
    signalTarget.on("SIGINT", onSigInt);
    signalTarget.on("SIGTERM", onSigTerm);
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
    token: app.token,
    capabilities: conn.capabilities,
    onAppExit,
    isClosed: () => closed,
    close
  };
}

module.exports = {
  MIN_WORDCRAFT_VERSION,
  MAX_WORDCRAFT_VERSION_EXCLUSIVE,
  DEFAULT_HOST,
  KNOWN_TOOLS,
  REQUIRED_LIVE_TOOLS,
  GRANULAR_PATCH_TOOLS,
  REQUIRED_COMMANDS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  parseSemver,
  compareSemver,
  isVersionSupported,
  supportedVersionRangeLabel,
  unsupportedVersionMessage,
  resolveWordcraftBins,
  missingWordcraftGuidance,
  probeBinaryVersion,
  checkWordcraftInstallation,
  assertWordcraftInstalled,
  validatePort,
  validateConnectHost,
  validateLaunchHost,
  generateControlToken,
  validateControlToken,
  resolveControlToken,
  buildAppLaunchArgs,
  selectFreePort,
  waitForPortListening,
  evaluateCapabilities,
  withAuthor,
  isTransientConnectError,
  terminateProcess,
  createControlClient,
  connectWordcraft,
  launchWordcraft,
  startWordcraftSession
};
