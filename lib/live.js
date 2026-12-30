"use strict";

const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const readline = require("readline");
const { spawnSync } = require("child_process");

const {
  LEGACY_COMPAT_OUTPUTS,
  assertTargetDirExists,
  buildDocxAsync,
  createDocxStaging,
  resolveOutputName,
  resolveTargetDir
} = require("./build");
const docxDiff = require("./docx-diff");
const wc = require("./wordcraft");

const DEFAULT_DEBOUNCE_MS = 350;
const DEFAULT_PROBE_TIMEOUT_MS = 400;
const DEFAULT_CLOSE_DOC_TIMEOUT_MS = 5000;
const DEFAULT_WATCH_EXTENSIONS = new Set([
  ".md", ".markdown", ".mdown", ".mkd",
  ".bib", ".yml", ".yaml", ".csl", ".lua",
  ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp"
]);
const IGNORED_WATCH_DIRS = new Set([".git", "tmp", "node_modules", "dist", ".cache"]);
const SUPPORTED_RUN_KEYS = new Set([
  "text", "bold", "italic", "underline", "strike", "smallCaps", "caps", "vertAlign", "style"
]);
const SUPPORTED_UNDERLINES = new Set([
  "none", "single", "words", "double", "thick", "dotted", "dash",
  "dotDash", "dotDotDash", "wave", "doubleWave"
]);
const SUPPORTED_VERT_ALIGNS = new Set(["baseline", "superscript", "subscript"]);
const BOOLEAN_RUN_PROPS = ["bold", "italic", "strike", "smallCaps", "caps"];
const DISCONNECT_ERROR_CODES = new Set([
  "WORDCRAFT_DISCONNECTED",
  "WORDCRAFT_CLOSED",
  "WORDCRAFT_PROCESS_EXITED",
  "WORDCRAFT_EOF",
  "WORDCRAFT_STREAM_ERROR",
  "EPIPE",
  "ECONNRESET"
]);

function makeError(message, code, extra) {
  const err = new Error(message);
  if (code) err.code = code;
  if (extra && typeof extra === "object") {
    Object.assign(err, extra);
  }
  return err;
}

function stripWindowsExtendedPrefix(filePath) {
  if (/^\\\\\?\\UNC\\/i.test(filePath)) {
    return "\\\\" + filePath.slice(8);
  }
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(filePath)) {
    return filePath.slice(4);
  }
  return filePath;
}

function canonicalComparePath(filePath, options = {}) {
  const platform = options.platform || process.platform;
  const raw = platform === "win32" ? stripWindowsExtendedPrefix(String(filePath)) : String(filePath);
  const pathMod = platform === "win32" && process.platform !== "win32" ? path.win32 : path;
  const resolved = pathMod.resolve(raw);
  if (platform !== process.platform) {
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  }
  let cur = resolved;
  const suffix = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    suffix.unshift(path.basename(cur));
    cur = parent;
  }
  let base = cur;
  const realpathFn = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native : fs.realpathSync;
  try {
    base = realpathFn(cur);
  } catch (_) {
    try {
      base = fs.realpathSync(cur);
    } catch (_err) {
      base = cur;
    }
  }
  if (platform === "win32") {
    base = stripWindowsExtendedPrefix(base);
  }
  const full = suffix.length > 0 ? path.join(base, ...suffix) : base;
  return platform === "win32" ? full.toLowerCase() : full;
}

function isPathWithinDir(candidate, dirPath) {
  const rel = path.relative(dirPath, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !rel.startsWith("../") && !path.isAbsolute(rel));
}

function isStagingPath(docPath, stagingDir) {
  if (!docPath || !stagingDir) return false;
  return isPathWithinDir(canonicalComparePath(docPath), canonicalComparePath(stagingDir));
}

function formatLiveUsage() {
  return [
    "Usage: nyerast live [dir] [options]  (experimental)",
    "",
    "Preview your Markdown manuscript live in WordCraft using DOCX-only staging builds.",
    "Reuses one WordCraft instance with one staging document; pre-existing user documents stay open untouched in their own windows.",
    "Markdown is the single source of truth; WordCraft is preview only.",
    "Do not edit in WordCraft. Staging output is not the deliverable; run `nyerast build` for final PDF and DOCX outputs.",
    "",
    "Options:",
    "  --reload-only          Always reload staging revisions instead of applying granular patches",
    "  --page-numbers         Resolve TOC page numbers on rebuilds (slower; skipped by default)",
    "  --debounce <ms>        File-watch debounce delay in milliseconds (default: 350)",
    "  --port <port>          Reuse or launch WordCraft on loopback port 127.0.0.1:<port>",
    "  --connect <host:port>  Attach to an already-running loopback WordCraft control server",
    "  -h, --help             Show this help message"
  ].join("\n");
}

function parseEndpoint(rawValue) {
  const raw = String(rawValue || "").trim();
  if (!raw) {
    throw makeError("Missing endpoint for --connect (expected host:port, e.g. 127.0.0.1:7981).", "INVALID_ENDPOINT");
  }
  let host;
  let portStr;
  if (raw.startsWith("[")) {
    const closeIdx = raw.indexOf("]:");
    if (closeIdx === -1) {
      throw makeError("Invalid --connect endpoint `" + raw + "` (expected [host]:port).", "INVALID_ENDPOINT");
    }
    host = raw.slice(1, closeIdx);
    portStr = raw.slice(closeIdx + 2);
  } else {
    const colonIdx = raw.lastIndexOf(":");
    if (colonIdx <= 0) {
      throw makeError("Invalid --connect endpoint `" + raw + "` (expected host:port, e.g. 127.0.0.1:7981).", "INVALID_ENDPOINT");
    }
    host = raw.slice(0, colonIdx);
    portStr = raw.slice(colonIdx + 1);
  }
  const validHost = wc.validateConnectHost(host, { allowRemoteHost: false });
  const validPort = wc.validatePort(portStr);
  return { host: validHost, port: validPort };
}

function parsePositiveInt(raw, flagName, minVal = 0) {
  const str = raw === undefined || raw === null ? "" : String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw makeError("Invalid value for " + flagName + ": " + String(raw), "INVALID_ARGUMENT");
  }
  const num = Number(str);
  if (!Number.isInteger(num) || num < minVal || num > 2147483647) {
    throw makeError("Invalid value for " + flagName + ": " + String(raw), "INVALID_ARGUMENT");
  }
  return num;
}

function parseLiveCliArgs(argv = []) {
  let targetArg = null;
  let reloadOnly = false;
  let pageNumbers = false;
  let debounceMs = DEFAULT_DEBOUNCE_MS;
  let port = null;
  let connect = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      return { showHelp: true, usage: formatLiveUsage() };
    }
    if (arg === "--reload-only") {
      reloadOnly = true;
      continue;
    }
    if (arg === "--page-numbers") {
      pageNumbers = true;
      continue;
    }
    if (arg === "--debounce") {
      const next = argv[i + 1];
      if (!next || (next.startsWith("-") && !/^-\d/.test(next))) {
        return { error: "Missing milliseconds value for --debounce." };
      }
      try {
        debounceMs = parsePositiveInt(next, "--debounce", 0);
      } catch (err) {
        return { error: err.message };
      }
      i += 1;
      continue;
    }
    if (arg.startsWith("--debounce=")) {
      try {
        debounceMs = parsePositiveInt(arg.slice("--debounce=".length), "--debounce", 0);
      } catch (err) {
        return { error: err.message };
      }
      continue;
    }
    if (arg === "--port") {
      const next = argv[i + 1];
      if (!next || (next.startsWith("-") && !/^-\d/.test(next))) {
        return { error: "Missing port number for --port." };
      }
      try {
        port = wc.validatePort(next);
      } catch (err) {
        return { error: err.message };
      }
      i += 1;
      continue;
    }
    if (arg.startsWith("--port=")) {
      try {
        port = wc.validatePort(arg.slice("--port=".length));
      } catch (err) {
        return { error: err.message };
      }
      continue;
    }
    if (arg === "--connect") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        return { error: "Missing endpoint for --connect." };
      }
      try {
        connect = parseEndpoint(next);
      } catch (err) {
        return { error: err.message };
      }
      i += 1;
      continue;
    }
    if (arg.startsWith("--connect=")) {
      try {
        connect = parseEndpoint(arg.slice("--connect=".length));
      } catch (err) {
        return { error: err.message };
      }
      continue;
    }
    if (arg.startsWith("-")) {
      return { error: "Unknown option for live: " + arg };
    }
    if (targetArg === null) {
      targetArg = arg;
    } else {
      return { error: "Unexpected extra argument for live: " + arg };
    }
  }

  if (connect && port !== null) {
    return { error: "Cannot combine --connect and --port." };
  }

  return {
    showHelp: false,
    targetArg,
    reloadOnly,
    pageNumbers,
    debounceMs,
    port,
    connect
  };
}

function shouldIgnoreLiveWatchPath(filePath) {
  if (!filePath) return true;
  const normalized = String(filePath).replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((seg) => IGNORED_WATCH_DIRS.has(seg))) {
    return true;
  }
  const base = path.basename(normalized);
  if (!base || base.startsWith(".") || base.endsWith("~") || base.startsWith("#")) {
    return true;
  }
  if (/^nyerast-wordcraft-edits-.*\.docx$/i.test(base) || /^\.nyerast-stage-/.test(base)) {
    return true;
  }
  if (
    base === "Document.pdf" ||
    base === "Document.docx" ||
    base === "Document.html" ||
    LEGACY_COMPAT_OUTPUTS.includes(base)
  ) {
    return true;
  }
  if (/\.(pdf|docx|html|tmp|bak|swp|swo|part|crdownload)$/i.test(base)) {
    return true;
  }
  const ext = path.extname(base).toLowerCase();
  if (!ext) {
    return true;
  }
  return !DEFAULT_WATCH_EXTENSIONS.has(ext);
}

function collectLiveWatchDirs(targetDir) {
  const dirs = [targetDir];
  for (const sub of ["chapters", "gambar", "images", "presets", "locales"]) {
    const subPath = path.join(targetDir, sub);
    if (fs.existsSync(subPath)) {
      try {
        if (fs.statSync(subPath).isDirectory()) {
          dirs.push(subPath);
        }
      } catch (_) {
        void 0;
      }
    }
  }
  return dirs;
}

function createSingleFlightScheduler(options = {}) {
  const debounceMs = options.debounceMs !== undefined ? options.debounceMs : DEFAULT_DEBOUNCE_MS;
  const runFn = options.runFn;
  const onError = typeof options.onError === "function" ? options.onError : () => {};
  let timer = null;
  let inFlight = false;
  let disposed = false;
  let lastTriggerAt = 0;
  let pendingFiles = new Set();
  let currentRunPromise = null;
  const idleWaiters = [];

  const notifyIdle = () => {
    if (inFlight || timer !== null || pendingFiles.size > 0) return;
    while (idleWaiters.length > 0) {
      idleWaiters.shift()();
    }
  };

  const scheduleFlush = (delayMs) => {
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = null;
      if (disposed) {
        pendingFiles.clear();
        notifyIdle();
        return;
      }
      if (inFlight) {
        return;
      }
      const batch = Array.from(pendingFiles);
      pendingFiles = new Set();
      if (batch.length === 0) {
        notifyIdle();
        return;
      }
      executeBatch(batch);
    }, delayMs);
  };

  const executeBatch = (files) => {
    inFlight = true;
    currentRunPromise = Promise.resolve()
      .then(() => runFn(files))
      .catch((err) => {
        onError(err);
      })
      .finally(() => {
        inFlight = false;
        currentRunPromise = null;
        if (!disposed && pendingFiles.size > 0) {
          const remainingMs = Math.max(0, debounceMs - (Date.now() - lastTriggerAt));
          if (remainingMs === 0) {
            const nextFiles = Array.from(pendingFiles);
            pendingFiles = new Set();
            executeBatch(nextFiles);
          } else {
            scheduleFlush(remainingMs);
          }
          return;
        }
        notifyIdle();
      });
    return currentRunPromise;
  };

  const trigger = (changedPath, triggerOpts = {}) => {
    if (disposed) {
      return false;
    }
    if (!triggerOpts.bypassFilter && shouldIgnoreLiveWatchPath(changedPath)) {
      return false;
    }
    const label = String(changedPath);
    lastTriggerAt = Date.now();
    if (inFlight) {
      pendingFiles.add(label);
      return true;
    }
    pendingFiles.add(label);
    scheduleFlush(debounceMs);
    return true;
  };

  const waitIdle = () => {
    if (!inFlight && timer === null && pendingFiles.size === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      idleWaiters.push(resolve);
    });
  };

  const dispose = () => {
    disposed = true;
    pendingFiles.clear();
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    notifyIdle();
    return currentRunPromise || Promise.resolve();
  };

  return {
    trigger,
    isInFlight: () => inFlight,
    hasPending: () => pendingFiles.size > 0 || timer !== null,
    waitIdle,
    dispose
  };
}

function getDefaultStateFile(options = {}) {
  const env = options.env || process.env;
  if (env.XDG_RUNTIME_DIR) {
    return path.join(env.XDG_RUNTIME_DIR, "nyerast", "wordcraft-live.json");
  }
  let userTag = "default";
  try {
    const info = os.userInfo();
    if (info && info.username) {
      userTag = info.username.replace(/[^a-zA-Z0-9_-]/g, "_");
    }
  } catch (_) {
    userTag = "default";
  }
  return path.join(os.tmpdir(), "nyerast-live-" + userTag, "wordcraft-live.json");
}

function readInstanceState(stateFile) {
  if (!stateFile || !fs.existsSync(stateFile)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const host = wc.validateConnectHost(parsed.host || wc.DEFAULT_HOST, { allowRemoteHost: false });
    const port = wc.validatePort(parsed.port);
    const pid = Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
    return {
      host,
      port,
      pid,
      launchedByNyerast: Boolean(parsed.launchedByNyerast),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null
    };
  } catch (_) {
    return null;
  }
}

function writeInstanceState(stateFile, data) {
  if (!stateFile) return;
  let tmpFile = null;
  try {
    const dir = path.dirname(stateFile);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    tmpFile = stateFile + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
    const payload = JSON.stringify({
      host: data.host,
      port: data.port,
      pid: Number.isInteger(data.pid) ? data.pid : null,
      launchedByNyerast: Boolean(data.launchedByNyerast),
      updatedAt: new Date().toISOString()
    }, null, 2);
    fs.writeFileSync(tmpFile, payload, { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(tmpFile, 0o600);
    } catch (_) {
      void 0;
    }
    fs.renameSync(tmpFile, stateFile);
    tmpFile = null;
  } catch (_) {
    if (tmpFile) {
      try {
        fs.unlinkSync(tmpFile);
      } catch (_err) {
        void 0;
      }
    }
  }
}

function clearInstanceState(stateFile, expected) {
  if (!stateFile || !fs.existsSync(stateFile)) return;
  try {
    if (expected) {
      const current = readInstanceState(stateFile);
      if (current && (current.host !== expected.host || current.port !== expected.port)) {
        return;
      }
    }
    fs.unlinkSync(stateFile);
  } catch (_) {
    void 0;
  }
}

function getWordcraftConfigDirs(options = {}) {
  if (Array.isArray(options.wordcraftConfigDirs)) {
    return options.wordcraftConfigDirs;
  }
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const home = options.homeDir || os.homedir();
  if (platform === "darwin") {
    return [
      path.join(home, "Library", "Application Support", "WordCraft"),
      path.join(home, "Library", "Application Support", "wordcraft")
    ];
  }
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return [
      path.join(appData, "WordCraft"),
      path.join(localAppData, "WordCraft")
    ];
  }
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(home, ".config");
  const xdgData = env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return [
    path.join(xdgConfig, "WordCraft"),
    path.join(xdgConfig, "wordcraft"),
    path.join(xdgData, "WordCraft"),
    path.join(xdgData, "wordcraft")
  ];
}

function listControlKeyPorts(options = {}) {
  const dirs = getWordcraftConfigDirs(options);
  const found = [];
  const seen = new Set();
  for (const dir of dirs) {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch (_) {
      continue;
    }
    for (const name of entries) {
      const match = name.match(/^control-key\.(?:local-)?(\d+)$/);
      if (!match) continue;
      const port = Number(match[1]);
      if (!Number.isInteger(port) || port < 1 || port > 65535 || seen.has(port)) continue;
      seen.add(port);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(path.join(dir, name)).mtimeMs || 0;
      } catch (_) {
        mtimeMs = 0;
      }
      found.push({ host: wc.DEFAULT_HOST, port, mtimeMs, source: "control-key" });
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.map(({ host, port, source }) => ({ host, port, source }));
}

function extractControlPortFromArgs(cmdLine) {
  const text = String(cmdLine || "");
  const eqMatch = text.match(/(?:^|\s)--control=(?:"|')?(\d{1,5})(?:"|')?(?:\s|$)/);
  if (eqMatch) {
    const port = Number(eqMatch[1]);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  }
  const spMatch = text.match(/(?:^|\s)--control\s+(?:"|')?(\d{1,5})(?:"|')?(?:\s|$)/);
  if (spMatch) {
    const port = Number(spMatch[1]);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  }
  return null;
}

function extractExecutableBase(cmdLine) {
  const trimmed = String(cmdLine || "").trim();
  if (!trimmed) return "";
  let firstToken;
  if (trimmed.startsWith('"')) {
    const endQuote = trimmed.indexOf('"', 1);
    firstToken = endQuote !== -1 ? trimmed.slice(1, endQuote) : trimmed.slice(1);
  } else if (trimmed.startsWith("'")) {
    const endQuote = trimmed.indexOf("'", 1);
    firstToken = endQuote !== -1 ? trimmed.slice(1, endQuote) : trimmed.slice(1);
  } else {
    const appBundleMatch = trimmed.match(/^\/(?:Applications|Users|Volumes|opt|Library)\/[^-\n]*?\.app\/Contents\/MacOS\/([^\s]+)/i);
    if (appBundleMatch) {
      return appBundleMatch[1].toLowerCase();
    }
    firstToken = trimmed.split(/\s+/)[0];
  }
  const segments = firstToken.split(/[\\/]/);
  return (segments[segments.length - 1] || "").toLowerCase();
}

function isWordcraftAppBaseName(baseName, appBin) {
  const normalized = String(baseName || "").toLowerCase();
  if (!normalized || normalized.includes("wordcraft-cli")) return false;
  if (normalized === "wordcraft" || normalized === "wordcraft.exe") return true;
  if (appBin) {
    const configured = (String(appBin).split(/[\\/]/).pop() || "").toLowerCase();
    if (
      configured &&
      !configured.includes("wordcraft-cli") &&
      (normalized === configured || (!configured.endsWith(".exe") && normalized === configured + ".exe"))
    ) {
      return true;
    }
  }
  return false;
}

function parsePosixProcessList(stdout, appBin, selfPid) {
  const results = [];
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const match = rawLine.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const args = match[2].trim();
    if (!Number.isInteger(pid) || pid === selfPid) continue;
    const base = extractExecutableBase(args);
    if (!isWordcraftAppBaseName(base, appBin)) continue;
    results.push({
      pid,
      args,
      controlPort: extractControlPortFromArgs(args)
    });
  }
  return results;
}

function parseWindowsProcessList(stdout, appBin, selfPid) {
  const results = [];
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const parts = trimmed.split("\t");
    if (parts.length < 2) continue;
    const pid = Number(parts[0]);
    const name = parts[1].trim();
    const args = parts.slice(2).join("\t").trim();
    if (!Number.isInteger(pid) || pid === selfPid) continue;
    if (!isWordcraftAppBaseName(name, appBin)) continue;
    results.push({
      pid,
      args: args || name,
      controlPort: extractControlPortFromArgs(args)
    });
  }
  return results;
}

function buildWindowsProcessFilter(appBin) {
  const names = ["wordcraft.exe", "wordcraft"];
  if (appBin) {
    const base = String(appBin).split(/[\\/]/).pop();
    if (base && /^[A-Za-z0-9._-]+$/.test(base) && !base.toLowerCase().includes("wordcraft-cli")) {
      const lower = base.toLowerCase();
      if (!names.includes(lower)) names.push(lower);
      if (!lower.endsWith(".exe") && !names.includes(lower + ".exe")) {
        names.push(lower + ".exe");
      }
    }
  }
  return names.map((name) => "Name='" + name + "'").join(" OR ");
}

function listRunningWordcraftProcesses(options = {}) {
  if (typeof options.listProcessesFn === "function") {
    return options.listProcessesFn(options) || [];
  }
  const platform = options.platform || process.platform;
  const execFn = options.execFn || spawnSync;
  const appBin = wc.resolveWordcraftBins(options).appBin;
  const selfPid = options.selfPid || process.pid;

  if (platform === "win32") {
    const filter = buildWindowsProcessFilter(appBin);
    const psCmd = "Get-CimInstance Win32_Process -Filter \"" + filter + "\" | ForEach-Object { \"$($_.ProcessId)`t$($_.Name)`t$($_.CommandLine)\" }";
    const psRes = execFn("powershell", ["-NoProfile", "-NonInteractive", "-Command", psCmd], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"]
    });
    if (psRes && !psRes.error && psRes.status === 0) {
      return parseWindowsProcessList(psRes.stdout, appBin, selfPid);
    }
    return [];
  }

  const res = execFn("ps", ["-ww", "-eo", "pid=,args="], {
    encoding: "utf8",
    timeout: 3000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"]
  });
  if (!res || res.error || res.status !== 0) {
    return [];
  }
  return parsePosixProcessList(res.stdout, appBin, selfPid);
}

function probeTcpOnce(host, port, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS) {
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

function collectCandidateEndpoints(options, stateEntry, runningProcs) {
  const candidates = [];
  const seen = new Set();
  const push = (host, port, source) => {
    let validHost;
    let validPort;
    try {
      validHost = wc.validateConnectHost(host || wc.DEFAULT_HOST, { allowRemoteHost: false });
      validPort = wc.validatePort(port);
    } catch (_) {
      return;
    }
    const key = validHost.toLowerCase() + ":" + validPort;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ host: validHost, port: validPort, source });
  };

  if (options.connect) {
    push(options.connect.host, options.connect.port, "connect-flag");
    return candidates;
  }
  if (options.port !== undefined && options.port !== null) {
    push(wc.DEFAULT_HOST, options.port, "port-flag");
  }
  const env = options.env || process.env;
  if (env.WORDCRAFT_CONTROL_PORT) {
    push(wc.DEFAULT_HOST, env.WORDCRAFT_CONTROL_PORT, "env");
  }
  if (stateEntry) {
    push(stateEntry.host, stateEntry.port, "state-file");
  }
  for (const proc of runningProcs || []) {
    if (proc && Number.isInteger(proc.controlPort)) {
      push(wc.DEFAULT_HOST, proc.controlPort, "process-arg");
    }
  }
  for (const entry of listControlKeyPorts(options)) {
    push(entry.host, entry.port, entry.source);
  }
  return candidates;
}

async function acquireWordcraftConnection(options = {}) {
  const minVersion = options.minVersion || wc.MIN_WORDCRAFT_VERSION;
  const connectFn = options.connectWordcraftFn || wc.connectWordcraft;
  const startSessionFn = options.startWordcraftSessionFn || wc.startWordcraftSession;
  const probeFn = options.probeFn || probeTcpOnce;
  const probeTimeoutMs = options.probeTimeoutMs !== undefined ? options.probeTimeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
  const stateFile = options.stateFile !== undefined ? options.stateFile : getDefaultStateFile(options);

  const createCloseBridge = () => {
    let active = false;
    let fired = false;
    let firedErr = null;
    let handler = null;
    return {
      activate: () => {
        active = true;
        if (fired && typeof options.onClose === "function") {
          options.onClose(firedErr);
        }
      },
      onClose: (err) => {
        if (fired) return;
        fired = true;
        firedErr = err || null;
        if (!active) return;
        if (typeof options.onClose === "function") {
          options.onClose(err);
        }
        if (typeof handler === "function") {
          handler(err);
        }
      },
      onClientClose: (fn) => {
        handler = fn;
        if (fired && typeof fn === "function") {
          queueMicrotask(() => {
            if (handler === fn) fn(firedErr);
          });
        }
        return () => {
          if (handler === fn) handler = null;
        };
      }
    };
  };

  if (options.connect) {
    if (!options.skipInstallCheck) {
      wc.assertWordcraftInstalled(Object.assign({}, options, {
        requireApp: false,
        requireCli: true,
        minVersion
      }));
    }
    const bridge = createCloseBridge();
    const conn = await connectFn(Object.assign({}, options, {
      host: options.connect.host,
      port: options.connect.port,
      allowRemoteHost: false,
      skipInstallCheck: true,
      minVersion,
      onClose: bridge.onClose
    }));
    bridge.activate();
    writeInstanceState(stateFile, {
      host: conn.host,
      port: conn.port,
      pid: null,
      launchedByNyerast: false
    });
    return {
      client: conn.client,
      app: null,
      host: conn.host,
      port: conn.port,
      capabilities: conn.capabilities,
      reused: true,
      ownedApp: false,
      stateFile,
      onAppExit: () => () => {},
      onClientClose: bridge.onClientClose,
      closeConnection: () => conn.close()
    };
  }

  if (!options.skipInstallCheck) {
    wc.assertWordcraftInstalled(Object.assign({}, options, {
      requireApp: true,
      requireCli: true,
      minVersion
    }));
  }

  const stateEntry = readInstanceState(stateFile);
  const runningProcs = listRunningWordcraftProcesses(options);
  const candidates = collectCandidateEndpoints(options, stateEntry, runningProcs);

  for (const candidate of candidates) {
    const reachable = await probeFn(candidate.host, candidate.port, probeTimeoutMs);
    if (!reachable) {
      if (candidate.source === "state-file") {
        clearInstanceState(stateFile, candidate);
      }
      continue;
    }
    const bridge = createCloseBridge();
    try {
      const conn = await connectFn(Object.assign({}, options, {
        host: candidate.host,
        port: candidate.port,
        allowRemoteHost: false,
        skipInstallCheck: true,
        minVersion,
        connectTimeoutMs: options.reuseConnectTimeoutMs || 5000,
        onClose: bridge.onClose
      }));
      bridge.activate();
      writeInstanceState(stateFile, {
        host: conn.host,
        port: conn.port,
        pid: stateEntry && stateEntry.port === conn.port ? stateEntry.pid : null,
        launchedByNyerast: false
      });
      return {
        client: conn.client,
        app: null,
        host: conn.host,
        port: conn.port,
        capabilities: conn.capabilities,
        reused: true,
        ownedApp: false,
        stateFile,
        onAppExit: () => () => {},
        onClientClose: bridge.onClientClose,
        closeConnection: () => conn.close()
      };
    } catch (err) {
      if (
        err &&
        (err.code === "WORDCRAFT_UNSUPPORTED_VERSION" || err.code === "WORDCRAFT_CAPABILITY_ERROR")
      ) {
        throw err;
      }
      if (candidate.source === "port-flag") {
        if (err && err.code === "WORDCRAFT_IDENTITY_MISMATCH") {
          throw err;
        }
        throw makeError(
          "Port " + candidate.port + " on " + candidate.host + " is already in use by a process that is not a reachable WordCraft control server" +
            (err && err.message ? " (" + err.message + ")" : "") +
            ". Choose a free `--port` or stop the conflicting process.",
          "WORDCRAFT_PORT_IN_USE",
          { port: candidate.port, cause: err }
        );
      }
      if (candidate.source === "state-file") {
        clearInstanceState(stateFile, candidate);
      }
    }
  }

  if (runningProcs.length > 0) {
    const pidList = runningProcs.map((p) => p.pid).filter(Boolean).join(", ");
    throw makeError(
      "WordCraft is already running" +
        (pidList ? " (PID " + pidList + ")" : "") +
        ", but no reachable control server was found. Nyerast will not launch a second WordCraft instance. " +
        "Close the existing WordCraft instance and re-run `nyerast live`, or start WordCraft with `wordcraft --control <port>` and pass `--port <port>`.",
      "WORDCRAFT_ALREADY_RUNNING",
      { pids: runningProcs.map((p) => p.pid) }
    );
  }

  const launchBridge = createCloseBridge();
  const session = await startSessionFn(Object.assign({}, options, {
    host: wc.DEFAULT_HOST,
    port: options.port || undefined,
    filePath: undefined,
    skipInstallCheck: true,
    registerSignals: false,
    minVersion,
    onClose: launchBridge.onClose
  }));
  launchBridge.activate();

  writeInstanceState(stateFile, {
    host: session.host,
    port: session.port,
    pid: session.app && session.app.pid ? session.app.pid : null,
    launchedByNyerast: true
  });

  return {
    client: session.client,
    app: session.app,
    host: session.host,
    port: session.port,
    capabilities: session.capabilities,
    reused: false,
    ownedApp: true,
    stateFile,
    onAppExit: session.onAppExit,
    onClientClose: launchBridge.onClientClose,
    closeConnection: () => session.client.close(),
    stopApp: () => (session.app ? session.app.stop() : Promise.resolve({ exited: true }))
  };
}

function parseDocumentsList(res) {
  if (!res || res.isError) return null;
  const raw = res.json;
  const list = Array.isArray(raw)
    ? raw
    : raw && Array.isArray(raw.documents)
      ? raw.documents
      : null;
  if (!list) return null;
  return list
    .filter((item) => item && typeof item === "object" && Number.isInteger(item.id))
    .map((item) => ({
      id: item.id,
      title: typeof item.title === "string" ? item.title : "",
      path: typeof item.path === "string" && item.path.length > 0 ? item.path : null,
      dirty: Boolean(item.dirty),
      active: Boolean(item.active)
    }));
}

function parseDocumentText(res) {
  if (!res || res.isError) return null;
  let raw = null;
  if (res.json && typeof res.json.text === "string") {
    raw = res.json.text;
  } else if (typeof res.text === "string") {
    raw = res.text;
  }
  return raw === null ? null : raw.replace(/\r\n/g, "\n");
}

function parseUndoDepth(res) {
  if (!res || res.isError || !res.json || typeof res.json !== "object") return null;
  if (Number.isInteger(res.json.depth)) return res.json.depth;
  if (Array.isArray(res.json.undo)) return res.json.undo.length;
  return null;
}

function recoveryBlockedError(detail) {
  const suffix = detail ? " (" + detail + ")" : "";
  return makeError(
    "WordCraft is blocked by the Recover / Backstage page" + suffix + ". " +
      "Nyerast will never click Restore or Discard on your recovery items. " +
      "Switch to WordCraft, choose \"Continue without restoring\" (or handle your recovered documents yourself), then re-run `nyerast live`.",
    "WORDCRAFT_RECOVERY_BLOCKED"
  );
}

function isRecoveryErrorMessage(message) {
  return /\brecover(?:y|ing)?\b|\bbackstage\b|\bcontinue without restoring\b/i.test(String(message || ""));
}

function detectBackstageOrRecoveryUi(uiJson) {
  if (!uiJson || typeof uiJson !== "object") return null;
  for (const field of ["backstagePage", "page", "view", "screen", "mode"]) {
    if (typeof uiJson[field] === "string" && /\b(recover|recovery)\b/i.test(uiJson[field])) {
      return { kind: "recovery", detail: field + " is `" + uiJson[field] + "`" };
    }
  }
  if (typeof uiJson.tab === "string" && /^(recover|recovery)$/i.test(uiJson.tab.trim())) {
    return { kind: "recovery", detail: "active tab is `" + uiJson.tab.trim() + "`" };
  }
  if (uiJson.dialog) {
    const dialogText = typeof uiJson.dialog === "string" ? uiJson.dialog : JSON.stringify(uiJson.dialog);
    if (/recover|restore|unsaved/i.test(dialogText)) {
      return { kind: "recovery", detail: "recovery dialog is open" };
    }
  }
  if (Array.isArray(uiJson.panes)) {
    const recHit = uiJson.panes.find((pane) => /recover/i.test(typeof pane === "string" ? pane : JSON.stringify(pane || "")));
    if (recHit) {
      return { kind: "recovery", detail: "recovery pane is open" };
    }
  }
  if (uiJson.backstage === true) {
    return { kind: "backstage", detail: "backstage view is open" };
  }
  if (uiJson.backstage && typeof uiJson.backstage === "object" && uiJson.backstage.open !== false) {
    const page = uiJson.backstage.page || uiJson.backstage.name || "";
    const kind = /recover/i.test(String(page)) ? "recovery" : "backstage";
    return { kind, detail: page ? "backstage page `" + page + "` is open" : "backstage view is open" };
  }
  if (typeof uiJson.tab === "string" && /^(file|backstage)$/i.test(uiJson.tab.trim())) {
    return { kind: "backstage", detail: "active tab is `" + uiJson.tab.trim() + "`" };
  }
  for (const field of ["backstagePage", "page", "view", "screen", "mode"]) {
    if (typeof uiJson[field] === "string" && /\bbackstage\b/i.test(uiJson[field])) {
      return { kind: "backstage", detail: field + " is `" + uiJson[field] + "`" };
    }
  }
  if (Array.isArray(uiJson.panes)) {
    const bsHit = uiJson.panes.find((pane) => /backstage/i.test(typeof pane === "string" ? pane : JSON.stringify(pane || "")));
    if (bsHit) {
      return { kind: "backstage", detail: "backstage pane is open" };
    }
  }
  return null;
}

async function assertNotBlockedByRecovery(client, capabilities, currentDocs, options = {}) {
  const availableTools = capabilities && Array.isArray(capabilities.availableTools)
    ? capabilities.availableTools
    : [];
  const canInspectUi = availableTools.includes("ui_inspect");
  const afterOpen = Boolean(options.afterOpen);
  let noVisiblePages = false;
  let backstageDetected = null;

  if (canInspectUi) {
    const uiRes = await client.callTool("ui_inspect", {}, { allowError: true, timeoutMs: 4000 });
    if (!uiRes.isError && uiRes.json) {
      const uiBlock = detectBackstageOrRecoveryUi(uiRes.json);
      if (uiBlock && uiBlock.kind === "recovery") {
        throw recoveryBlockedError(uiBlock.detail);
      }
      if (uiBlock && uiBlock.kind === "backstage") {
        backstageDetected = uiBlock.detail;
      }
      const pages = Array.isArray(uiRes.json.pages)
        ? uiRes.json.pages
        : Array.isArray(uiRes.json.pageRects)
          ? uiRes.json.pageRects
          : null;
      if (pages && pages.length === 0) {
        noVisiblePages = true;
      }
    }
  }

  if (afterOpen) {
    if (backstageDetected) {
      throw recoveryBlockedError(backstageDetected);
    }
    return;
  }

  const noOpenDocs = Array.isArray(currentDocs) && currentDocs.length === 0;
  if (backstageDetected || noVisiblePages || noOpenDocs) {
    const recRes = await client.execute("file.recover", {}, { allowError: true, timeoutMs: 4000 });
    if (
      !recRes.isError &&
      recRes.json &&
      Array.isArray(recRes.json.documents) &&
      recRes.json.documents.length > 0
    ) {
      throw recoveryBlockedError(recRes.json.documents.length + " pending recovery document(s)");
    }
    if (backstageDetected && (recRes.isError || !recRes.json || recRes.json.busy)) {
      throw recoveryBlockedError(backstageDetected);
    }
  }
}

function buildRunCommands(runs) {
  if (!Array.isArray(runs) || runs.length === 0) {
    return { ok: false, reason: "empty-runs" };
  }
  const commands = [];
  for (const run of runs) {
    if (!run || typeof run !== "object") {
      return { ok: false, reason: "invalid-run" };
    }
    if (typeof run.text !== "string" || run.text.length === 0 || /[\r\n]/.test(run.text)) {
      return { ok: false, reason: "unsupported-run-text" };
    }
    for (const key of Object.keys(run)) {
      if (!SUPPORTED_RUN_KEYS.has(key)) {
        return { ok: false, reason: "unsupported-run-property", detail: key };
      }
    }
    const charProps = {};
    for (const prop of BOOLEAN_RUN_PROPS) {
      if (run[prop] !== undefined) {
        if (typeof run[prop] !== "boolean") {
          return { ok: false, reason: "unsupported-run-property", detail: prop };
        }
        charProps[prop] = run[prop];
      }
    }
    if (run.underline !== undefined) {
      if (run.underline === false) {
        charProps.underline = "none";
      } else if (typeof run.underline === "string" && SUPPORTED_UNDERLINES.has(run.underline)) {
        charProps.underline = run.underline;
      } else {
        return { ok: false, reason: "unsupported-underline", detail: String(run.underline) };
      }
    }
    if (run.vertAlign !== undefined) {
      if (typeof run.vertAlign === "string" && SUPPORTED_VERT_ALIGNS.has(run.vertAlign)) {
        charProps.vertAlign = run.vertAlign;
      } else {
        return { ok: false, reason: "unsupported-vert-align", detail: String(run.vertAlign) };
      }
    }
    if (run.style !== undefined && (typeof run.style !== "string" || !run.style.trim())) {
      return { ok: false, reason: "unsupported-char-style", detail: String(run.style) };
    }

    commands.push({ command: "format.resetChar", params: {} });
    if (run.style) {
      commands.push({ command: "format.charStyle", params: { style: run.style } });
    }
    if (Object.keys(charProps).length > 0) {
      commands.push({ command: "format.set", params: { props: charProps } });
    }
    commands.push({ command: "text.insert", params: { text: run.text } });
  }
  commands.push({ command: "format.resetChar", params: {} });
  return { ok: true, commands };
}

function planPatchOperations(patches, options = {}) {
  if (!Array.isArray(patches) || patches.length === 0) {
    return { ok: false, reason: "no-patches", operations: [] };
  }
  const docId = options.docId;
  const prevBlocks = Array.isArray(options.prevBlocks) ? options.prevBlocks : null;
  const operations = [];

  for (const patch of patches) {
    if (!patch || typeof patch !== "object") {
      return { ok: false, reason: "invalid-patch", operations: [] };
    }
    const withDoc = (args) => (docId !== undefined && docId !== null ? Object.assign({}, args, { doc: docId }) : args);

    if (patch.type === "replaceText") {
      if (
        typeof patch.find !== "string" || !patch.find.length || /[\r\n]/.test(patch.find) ||
        typeof patch.replace !== "string" || !patch.replace.length || /[\r\n]/.test(patch.replace)
      ) {
        return { ok: false, reason: "invalid-replace-text", operations: [] };
      }
      operations.push({
        tool: "select_text",
        args: withDoc({ text: patch.find, occurrence: 1 })
      });
      operations.push({
        tool: "type_text",
        args: withDoc({ text: patch.replace })
      });
      continue;
    }

    if (patch.type === "replaceParagraph") {
      if (typeof patch.find !== "string" || !patch.find.length || /[\r\n]/.test(patch.find)) {
        return { ok: false, reason: "invalid-replace-paragraph", operations: [] };
      }
      const runPlan = buildRunCommands(patch.runs);
      if (!runPlan.ok) {
        return { ok: false, reason: runPlan.reason, detail: runPlan.detail, operations: [] };
      }
      const batchCommands = [
        { command: "text.backspace", params: {} },
        { command: "para.style", params: { style: patch.style || "Normal" } },
        ...runPlan.commands
      ];
      operations.push({
        tool: "select_text",
        args: withDoc({ text: patch.find, occurrence: 1 })
      });
      operations.push({
        tool: "batch",
        args: withDoc({ commands: batchCommands })
      });
      continue;
    }

    if (patch.type === "insertParagraph") {
      if (typeof patch.after !== "string" || !patch.after.length || /[\r\n]/.test(patch.after)) {
        return { ok: false, reason: "invalid-insert-paragraph", operations: [] };
      }
      const runPlan = buildRunCommands(patch.runs);
      if (!runPlan.ok) {
        return { ok: false, reason: runPlan.reason, detail: runPlan.detail, operations: [] };
      }
      const batchCommands = [
        { command: "select.collapse", params: { end: true } },
        { command: "text.newParagraph", params: {} },
        { command: "para.style", params: { style: patch.style || "Normal" } },
        ...runPlan.commands
      ];
      operations.push({
        tool: "select_text",
        args: withDoc({ text: patch.after, occurrence: 1 })
      });
      operations.push({
        tool: "batch",
        args: withDoc({ commands: batchCommands })
      });
      continue;
    }

    if (patch.type === "deleteParagraph") {
      if (typeof patch.find !== "string" || !patch.find.length || /[\r\n]/.test(patch.find)) {
        return { ok: false, reason: "invalid-delete-paragraph", operations: [] };
      }
      if (!Number.isInteger(patch.prevIndex) || patch.prevIndex <= 0) {
        return { ok: false, reason: "unsafe-delete-boundary", operations: [] };
      }
      if (prevBlocks) {
        const preceding = prevBlocks[patch.prevIndex - 1];
        const precedingHasBlockingFeature = preceding &&
          Array.isArray(preceding.features) &&
          preceding.features.some((feature) => docxDiff.RELOAD_FEATURES.has(feature));
        if (!preceding || preceding.kind !== "paragraph" || precedingHasBlockingFeature) {
          return { ok: false, reason: "unsafe-delete-boundary", operations: [] };
        }
      }
      operations.push({
        tool: "select_text",
        args: withDoc({ text: patch.find, occurrence: 1 })
      });
      operations.push({
        tool: "batch",
        args: withDoc({
          commands: [
            { command: "text.backspace", params: {} },
            { command: "text.backspace", params: {} }
          ]
        })
      });
      continue;
    }

    return { ok: false, reason: "unknown-patch-type", detail: String(patch.type), operations: [] };
  }

  return { ok: true, operations };
}

async function applyPatchOperations(client, operations) {
  let mutated = false;
  for (const op of operations) {
    if (op.tool === "type_text" || op.tool === "batch") {
      mutated = true;
    }
    let res;
    try {
      res = await client.callTool(op.tool, op.args, { allowError: true });
    } catch (err) {
      if (err && typeof err === "object") err.mutated = mutated;
      throw err;
    }
    if (res.isError) {
      return { ok: false, mutated, reason: "tool-error", detail: op.tool + ": " + (res.text || "failed") };
    }
    if (op.tool === "batch" && res.json) {
      const items = Array.isArray(res.json)
        ? res.json
        : Array.isArray(res.json.results)
          ? res.json.results
          : null;
      if (items) {
        const failedItem = items.find((item) => item && item.ok === false);
        if (failedItem) {
          return {
            ok: false,
            mutated,
            reason: "batch-command-failed",
            detail: (failedItem.command || "batch") + ": " + (failedItem.error || "failed")
          };
        }
      } else if (res.json.ok === false) {
        return {
          ok: false,
          mutated,
          reason: "batch-command-failed",
          detail: res.json.error || "failed"
        };
      }
    }
  }
  return { ok: true, mutated };
}

function isDisconnectError(err) {
  if (!err) return false;
  if (DISCONNECT_ERROR_CODES.has(err.code)) return true;
  return wc.isTransientConnectError(err.message);
}

function isTrackedStagingDoc(doc, ownedDocIds, ownedDocPaths) {
  if (!doc || !ownedDocIds.has(doc.id)) return false;
  const expectedPath = ownedDocPaths.get(doc.id);
  if (!expectedPath || !doc.path) return false;
  return canonicalComparePath(doc.path) === canonicalComparePath(expectedPath);
}

function hasOpenUserDocuments(docs, stagingDir, ownedDocPaths) {
  if (!Array.isArray(docs)) return false;
  const ownedCanonical = new Set(
    Array.from(ownedDocPaths.values()).map((p) => canonicalComparePath(p))
  );
  return docs.some((doc) => {
    if (!doc) return false;
    if (doc.path) {
      const canon = canonicalComparePath(doc.path);
      if (isStagingPath(doc.path, stagingDir) || ownedCanonical.has(canon)) {
        return false;
      }
      return true;
    }
    return Boolean(doc.dirty);
  });
}

function buildRescueCopyPath(targetDir, now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    "-",
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds())
  ].join("");
  const baseName = "nyerast-wordcraft-edits-" + stamp;
  let candidate = path.join(targetDir, baseName + ".docx");
  let suffix = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(targetDir, baseName + "-" + suffix + ".docx");
    suffix += 1;
  }
  return candidate;
}

async function promptDirtyBufferChoice(info, options = {}) {
  const input = options.stdin || process.stdin;
  const output = options.stderr || process.stderr;
  if (!input || !input.isTTY || !output || !output.isTTY) {
    return "keep";
  }
  const abortSignal = (info && info.signal) || options.signal || null;
  if (abortSignal && abortSignal.aborted) {
    return "keep";
  }
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, output });
    let settled = false;
    const onAbort = () => finish("keep");
    const finish = (choice) => {
      if (settled) return;
      settled = true;
      if (abortSignal && typeof abortSignal.removeEventListener === "function") {
        abortSignal.removeEventListener("abort", onAbort);
      }
      rl.close();
      resolve(choice);
    };
    if (abortSignal && typeof abortSignal.addEventListener === "function") {
      abortSignal.addEventListener("abort", onAbort, { once: true });
    }
    rl.once("close", () => finish("keep"));
    rl.once("SIGINT", () => finish("keep"));
    rl.question(
      "Choose action: [k] Keep WordCraft edits open & pause sync (default), " +
        "[s] Save copy to " + path.basename(info.rescuePath) + " & reload from Markdown, " +
        "[d] Discard WordCraft edits & reload from Markdown: ",
      (answer) => {
        const normalized = String(answer || "").trim().toLowerCase();
        if (normalized === "s" || normalized === "save" || normalized === "save-copy") {
          finish("save-copy");
        } else if (normalized === "d" || normalized === "discard") {
          finish("discard");
        } else {
          finish("keep");
        }
      }
    );
  });
}

async function captureDocumentBaseline(client, docId, capabilities) {
  let text = null;
  let undoDepth = null;
  if (!capabilities || capabilities.supportsGetText !== false) {
    const textRes = await client.getText({ doc: docId, allowError: true });
    if (!textRes.isError) {
      text = parseDocumentText(textRes);
    }
  }
  const undoRes = await client.execute("edit.undoHistory", {}, { doc: docId, allowError: true });
  undoDepth = parseUndoDepth(undoRes);
  return { text, undoDepth };
}

async function detectDirectUserEdits(client, docEntry, state) {
  if (!docEntry) return { edited: false, reason: null, reasons: [] };
  const reasons = [];
  if (!state.patchedSinceOpen && docEntry.dirty) {
    reasons.push("document-marked-dirty");
  }
  let baseline = null;
  try {
    baseline = await captureDocumentBaseline(client, docEntry.id, state.capabilities);
  } catch (err) {
    if (reasons.length === 0) throw err;
  }
  if (baseline) {
    if (state.lastSyncedText !== null && baseline.text !== null && baseline.text !== state.lastSyncedText) {
      reasons.push("content-modified");
    }
    if (state.lastUndoDepth !== null && baseline.undoDepth !== null && baseline.undoDepth !== state.lastUndoDepth) {
      reasons.push("undo-history-changed");
    }
  }
  if (reasons.length > 0) {
    return { edited: true, reason: reasons[0], reasons };
  }
  return { edited: false, reason: null, reasons: [] };
}

async function openAndActivateStagingDoc(client, revPath, state, options = {}) {
  const openRes = await client.openDocument(revPath, { allowError: true });
  if (openRes.isError) {
    if (isRecoveryErrorMessage(openRes.text)) {
      throw recoveryBlockedError(openRes.text);
    }
    throw makeError("WordCraft could not open staging revision: " + (openRes.text || revPath), "WORDCRAFT_OPEN_FAILED");
  }

  const listRes = await client.listDocuments();
  let docs = parseDocumentsList(listRes);
  if (!docs) {
    throw makeError("WordCraft list_documents returned an unexpected response.", "WORDCRAFT_LIST_FAILED");
  }

  const targetCanon = canonicalComparePath(revPath);
  const reportedId = openRes.json && Number.isInteger(openRes.json.id) ? openRes.json.id : null;
  let docEntry = reportedId !== null
    ? docs.find((d) => d.id === reportedId && d.path && canonicalComparePath(d.path) === targetCanon) || null
    : null;
  if (!docEntry) {
    docEntry = docs.find((d) => d.path && canonicalComparePath(d.path) === targetCanon) || null;
  }
  if (!docEntry) {
    throw makeError("Opened staging revision could not be verified in list_documents: " + revPath, "WORDCRAFT_OPEN_VERIFY_FAILED");
  }

  const openedDocId = docEntry.id;
  const newlyOwned = !state.ownedDocIds.has(openedDocId);
  state.ownedDocIds.add(openedDocId);
  state.ownedDocPaths.set(openedDocId, revPath);

  if (!docEntry.active) {
    try {
      const switchRes = await client.execute("view.switchWindows", { id: openedDocId });
      const switchedDocs = parseDocumentsList(switchRes);
      if (switchedDocs) {
        const rawList = Array.isArray(switchRes.json) ? switchRes.json : switchRes.json.documents;
        const rawById = new Map();
        for (const item of rawList) {
          if (item && typeof item === "object" && Number.isInteger(item.id)) {
            rawById.set(item.id, item);
          }
        }
        const listedById = new Map(docs.map((d) => [d.id, d]));
        docs = switchedDocs.map((entry) => {
          const rawItem = rawById.get(entry.id);
          if (entry.path === null && rawItem && !Object.prototype.hasOwnProperty.call(rawItem, "path")) {
            const listed = listedById.get(entry.id);
            if (listed && listed.path) {
              return Object.assign({}, entry, { path: listed.path });
            }
          }
          return entry;
        });
      } else {
        const verifyRes = await client.listDocuments();
        docs = parseDocumentsList(verifyRes) || [];
      }
      docEntry = docs.find((d) => d.id === openedDocId) || null;
      if (!docEntry || !docEntry.active || !docEntry.path || canonicalComparePath(docEntry.path) !== targetCanon) {
        throw makeError("Staging revision could not be activated in WordCraft (id " + openedDocId + ").", "WORDCRAFT_ACTIVATE_FAILED");
      }
    } catch (err) {
      if (newlyOwned && openedDocId !== state.activeDocId) {
        await closeTrackedStagingDoc(client, openedDocId, state, { allowUserEdited: true }).catch(() => {});
      }
      throw err;
    }
  }

  state.staging.pin(revPath);
  state.activeDocId = openedDocId;
  state.activeStagingPath = revPath;
  state.patchedSinceOpen = false;
  state.lastSyncedText = null;
  state.lastUndoDepth = null;

  if (options.captureBaseline !== false) {
    const baseline = await captureDocumentBaseline(client, openedDocId, state.capabilities);
    state.lastSyncedText = baseline.text;
    state.lastUndoDepth = baseline.undoDepth;
  }

  return { docId: openedDocId, documents: docs };
}

async function closeTrackedStagingDoc(client, docId, state, options = {}) {
  if (!state.ownedDocIds.has(docId)) {
    return { closed: false, reason: "not-owned", documents: options.docs || null };
  }
  if (!options.allowUserEdited && state.userEditedDocIds.has(docId)) {
    return { closed: false, reason: "user-edited", documents: options.docs || null };
  }

  let docs = options.docs || null;
  if (!docs) {
    const listRes = await client.listDocuments({ allowError: true, timeoutMs: options.timeoutMs || DEFAULT_CLOSE_DOC_TIMEOUT_MS });
    docs = parseDocumentsList(listRes);
  }
  if (!docs) {
    return { closed: false, reason: "list-unavailable", documents: null };
  }
  const entry = docs.find((d) => d.id === docId);
  if (!entry) {
    state.ownedDocIds.delete(docId);
    state.ownedDocPaths.delete(docId);
    state.userEditedDocIds.delete(docId);
    if (state.userEditedReasons) state.userEditedReasons.delete(docId);
    return { closed: false, reason: "already-closed", documents: docs };
  }
  if (!isTrackedStagingDoc(entry, state.ownedDocIds, state.ownedDocPaths)) {
    state.ownedDocIds.delete(docId);
    state.ownedDocPaths.delete(docId);
    return { closed: false, reason: "path-mismatch", documents: docs };
  }

  const closeRes = await client.execute(
    "file.closeDocument",
    { id: docId, force: true },
    { allowError: true, timeoutMs: options.timeoutMs || DEFAULT_CLOSE_DOC_TIMEOUT_MS }
  );
  const alreadyGone = Boolean(closeRes && closeRes.isError && /no open document|unknown document/i.test(closeRes.text || ""));
  if (!closeRes.isError || alreadyGone) {
    state.ownedDocIds.delete(docId);
    state.ownedDocPaths.delete(docId);
    state.userEditedDocIds.delete(docId);
    if (state.userEditedReasons) state.userEditedReasons.delete(docId);
    if (state.activeDocId === docId) {
      state.activeDocId = null;
      state.activeStagingPath = null;
    }
  }
  const updatedDocs = closeRes && !closeRes.isError ? parseDocumentsList(closeRes) : null;
  return {
    closed: !closeRes.isError,
    reason: closeRes.isError ? (alreadyGone ? "already-closed" : "close-error") : "closed",
    error: closeRes.isError ? closeRes.text : null,
    documents: updatedDocs
  };
}

async function startLiveSession(options = {}) {
  const targetDir = resolveTargetDir(options.targetArg, options.cwd);
  assertTargetDirExists(targetDir);
  const outputName = resolveOutputName(targetDir);
  const reloadOnly = Boolean(options.reloadOnly);
  const skipPageNumbers = options.pageNumbers ? false : (options.skipPageNumbers !== false);
  const debounceMs = options.debounceMs !== undefined ? options.debounceMs : DEFAULT_DEBOUNCE_MS;
  const buildDocxFn = options.buildDocxFn || buildDocxAsync;
  const watchFn = options.watchFn || fs.watch;
  const log = typeof options.log === "function" ? options.log : (msg) => console.log(msg);
  const warn = typeof options.warn === "function" ? options.warn : (msg) => console.error(msg);
  const onEvent = typeof options.onEvent === "function" ? options.onEvent : () => {};
  const onDirtyBuffer = typeof options.onDirtyBuffer === "function"
    ? options.onDirtyBuffer
    : (info) => promptDirtyBufferChoice(info, options);

  const staging = createDocxStaging({
    stem: outputName,
    rootDir: options.stagingRootDir
  });

  let startupSignal = null;
  let activeClose = null;
  let detachSignals = null;
  const signalExitCode = (sig) => (sig === "SIGINT" ? 130 : 143);
  const finishSignal = (sig) => {
    const exitCode = signalExitCode(sig);
    if (typeof options.onSignal === "function") {
      options.onSignal(sig, exitCode);
    } else if (typeof options.exitFn === "function") {
      options.exitFn(exitCode, sig);
    } else if ((options.signalTarget || process) === process && options.exitOnSignal !== false) {
      process.exit(exitCode);
    }
  };
  const clearSignals = () => {
    if (detachSignals) {
      detachSignals();
      detachSignals = null;
    }
  };
  const interruptedError = (sig) => makeError(
    "Live preview interrupted by " + sig + ".",
    "LIVE_INTERRUPTED",
    { signal: sig, exitCode: signalExitCode(sig) }
  );

  if (options.registerSignals) {
    const signalTarget = options.signalTarget || process;
    const onSignal = (signal) => {
      if (activeClose) {
        activeClose({ reason: signal }).catch(() => {}).then(() => finishSignal(signal));
      } else {
        startupSignal = signal;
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

  const initialRevPath = staging.allocate();
  let initialModel;
  try {
    await Promise.resolve(buildDocxFn(targetDir, {
      cwd: targetDir,
      outputPath: initialRevPath,
      skipPageNumbers,
      silent: true,
      timeoutMs: options.buildTimeoutMs
    }));
    if (startupSignal) {
      staging.discard(initialRevPath);
      staging.cleanup();
      clearSignals();
      throw interruptedError(startupSignal);
    }
    staging.commit(initialRevPath);
    initialModel = docxDiff.loadDocx(fs.readFileSync(initialRevPath));
  } catch (err) {
    if (err && err.code === "LIVE_INTERRUPTED") throw err;
    staging.discard(initialRevPath);
    staging.cleanup();
    clearSignals();
    throw makeError("Initial DOCX staging build failed: " + (err && err.message ? err.message : String(err)), "LIVE_BUILD_FAILED", { cause: err });
  }

  let connection;
  try {
    connection = await acquireWordcraftConnection(Object.assign({}, options, {
      cwd: targetDir
    }));
  } catch (err) {
    staging.cleanup();
    clearSignals();
    throw err;
  }

  if (startupSignal) {
    const sig = startupSignal;
    try {
      await connection.closeConnection();
    } catch (_) {
      void 0;
    }
    if (connection.ownedApp && typeof connection.stopApp === "function") {
      try {
        await connection.stopApp();
      } catch (_) {
        void 0;
      }
      clearInstanceState(connection.stateFile, { host: connection.host, port: connection.port });
    }
    staging.cleanup();
    clearSignals();
    throw interruptedError(sig);
  }

  const state = {
    targetDir,
    outputName,
    staging,
    capabilities: connection.capabilities,
    ownedDocIds: new Set(),
    ownedDocPaths: new Map(),
    userEditedDocIds: new Set(),
    userEditedReasons: new Map(),
    activeDocId: null,
    activeStagingPath: null,
    lastModel: initialModel,
    lastSyncedText: null,
    lastUndoDepth: null,
    patchedSinceOpen: false,
    pausedForDirtyBuffer: false,
    closed: false
  };

  let closed = false;
  let closePromise = null;
  let watchers = [];
  let scheduler = null;
  let activePromptAbort = null;
  let detachAppExit = null;
  let detachClientClose = null;
  let endResolve = null;
  const endedPromise = new Promise((resolve) => {
    endResolve = resolve;
  });

  const close = (closeOpts = {}) => {
    if (closePromise) return closePromise;
    closed = true;
    state.closed = true;
    closePromise = (async () => {
      clearSignals();
      if (detachAppExit) {
        detachAppExit();
        detachAppExit = null;
      }
      if (detachClientClose) {
        detachClientClose();
        detachClientClose = null;
      }
      if (activePromptAbort) {
        try {
          activePromptAbort.abort();
        } catch (_) {
          void 0;
        }
        activePromptAbort = null;
      }
      for (const watcher of watchers) {
        try {
          if (watcher && typeof watcher.close === "function") watcher.close();
        } catch (_) {
          void 0;
        }
      }
      watchers = [];
      if (scheduler) {
        await scheduler.dispose();
      }

      let remainingDocs = null;
      const clientAlive = connection && connection.client && !connection.client.isClosed() && !closeOpts.wordcraftClosed;

      if (clientAlive && (state.ownedDocIds.size > 0 || connection.ownedApp)) {
        try {
          const listRes = await connection.client.listDocuments({
            allowError: true,
            timeoutMs: DEFAULT_CLOSE_DOC_TIMEOUT_MS
          });
          remainingDocs = parseDocumentsList(listRes);
        } catch (_) {
          remainingDocs = null;
        }
        if (remainingDocs) {
          for (const docId of Array.from(state.ownedDocIds)) {
            if (!closeOpts.forceCloseAll && docId === state.activeDocId && !state.userEditedDocIds.has(docId)) {
              const activeEntry = remainingDocs.find((d) => d.id === docId) || null;
              if (activeEntry) {
                try {
                  const editCheck = await detectDirectUserEdits(connection.client, activeEntry, state);
                  if (editCheck.edited) {
                    state.userEditedDocIds.add(docId);
                    const editDetail = Array.isArray(editCheck.reasons) && editCheck.reasons.length > 0
                      ? editCheck.reasons.join(", ")
                      : editCheck.reason;
                    if (editDetail) state.userEditedReasons.set(docId, editDetail);
                  }
                } catch (_) {
                  void 0;
                }
              }
            }
            if (state.userEditedDocIds.has(docId)) {
              const editReason = state.userEditedReasons.get(docId);
              warn(
                "Warning: Left staging document (id " + docId + ") open in WordCraft because it contains unsaved direct edits" +
                  (editReason ? " (" + editReason + ")" : "") +
                  ". Markdown is the source of truth; copy your edits into Markdown or save them from WordCraft."
              );
              continue;
            }
            try {
              const closedInfo = await closeTrackedStagingDoc(connection.client, docId, state, {
                docs: remainingDocs,
                timeoutMs: DEFAULT_CLOSE_DOC_TIMEOUT_MS
              });
              if (closedInfo.documents) {
                remainingDocs = closedInfo.documents;
              }
            } catch (_) {
              void 0;
            }
          }
        }
      }

      if (connection) {
        try {
          await connection.closeConnection();
        } catch (_) {
          void 0;
        }
      }

      const keepWordcraftAlive =
        closeOpts.keepWordcraftAlive ||
        state.userEditedDocIds.size > 0 ||
        hasOpenUserDocuments(remainingDocs, staging.dir, state.ownedDocPaths);

      if (connection && connection.ownedApp) {
        if (keepWordcraftAlive && !closeOpts.wordcraftClosed) {
          log("Closed Nyerast staging preview. Kept WordCraft open because another document or user edit is open.");
        } else {
          try {
            await connection.stopApp();
          } catch (_) {
            void 0;
          }
          clearInstanceState(connection.stateFile, { host: connection.host, port: connection.port });
        }
      } else if (connection && closeOpts.wordcraftClosed) {
        clearInstanceState(connection.stateFile, { host: connection.host, port: connection.port });
      }

      if (state.userEditedDocIds.size === 0) {
        staging.cleanup();
      }

      const result = {
        reason: closeOpts.reason || "closed",
        wordcraftClosed: Boolean(closeOpts.wordcraftClosed),
        preservedUserEdits: state.userEditedDocIds.size > 0
      };
      onEvent({ type: "closed", reason: result.reason });
      if (endResolve) endResolve(result);
      return result;
    })();
    return closePromise;
  };

  try {
    const initialDocsRes = await connection.client.listDocuments({ allowError: true });
    const initialDocs = parseDocumentsList(initialDocsRes);
    await assertNotBlockedByRecovery(connection.client, connection.capabilities, initialDocs);
    const opened = await openAndActivateStagingDoc(connection.client, initialRevPath, state);
    await assertNotBlockedByRecovery(connection.client, connection.capabilities, opened.documents, { afterOpen: true });
  } catch (err) {
    const keepForRecovery = Boolean(err && err.code === "WORDCRAFT_RECOVERY_BLOCKED");
    await close({
      reason: keepForRecovery ? "recovery-blocked" : "startup-error",
      keepWordcraftAlive: keepForRecovery,
      forceCloseAll: true
    });
    throw err;
  }

  const handleWordcraftClosedMidSession = (reasonDetail) => {
    if (closed) return;
    warn("WordCraft closed (" + (reasonDetail || "connection ended") + "). Ending `nyerast live` session.");
    onEvent({ type: "wordcraft-closed", detail: reasonDetail || "" });
    close({ reason: "wordcraft-closed", wordcraftClosed: true }).catch(() => {});
  };

  detachAppExit = connection.onAppExit((info) => {
    if (closed) return;
    const detail = info && info.exitSignal
      ? "signal " + info.exitSignal
      : "exit code " + (info ? info.exitCode : "unknown");
    handleWordcraftClosedMidSession(detail);
  });

  if (typeof connection.onClientClose === "function") {
    detachClientClose = connection.onClientClose((err) => {
      if (closed) return;
      handleWordcraftClosedMidSession(err && err.message ? err.message : "MCP connection closed");
    });
  }

  const reloadToRevision = async (nextRevPath, nextModel) => {
    const prevDocId = state.activeDocId;
    const { docId: newDocId, documents } = await openAndActivateStagingDoc(
      connection.client,
      nextRevPath,
      state,
      { captureBaseline: false }
    );
    state.lastModel = nextModel;
    if (prevDocId !== null && prevDocId !== newDocId && state.ownedDocIds.has(prevDocId) && !state.userEditedDocIds.has(prevDocId)) {
      try {
        await closeTrackedStagingDoc(connection.client, prevDocId, state, { docs: documents });
      } catch (err) {
        if (isDisconnectError(err)) {
          staging.prune(2);
          throw err;
        }
      }
    }
    if (!closed) {
      try {
        const baseline = await captureDocumentBaseline(connection.client, newDocId, state.capabilities);
        state.lastSyncedText = baseline.text;
        state.lastUndoDepth = baseline.undoDepth;
      } catch (err) {
        if (isDisconnectError(err)) {
          staging.prune(2);
          throw err;
        }
      }
    }
    staging.prune(2);
    return newDocId;
  };

  const syncOnce = async (changedFiles = []) => {
    if (closed) return { action: "closed" };
    if (connection.client.isClosed()) {
      handleWordcraftClosedMidSession("MCP client closed");
      return { action: "closed" };
    }

    const nextRevPath = staging.allocate();
    let nextModel;
    try {
      await Promise.resolve(buildDocxFn(targetDir, {
        cwd: targetDir,
        outputPath: nextRevPath,
        skipPageNumbers,
        silent: true,
        timeoutMs: options.buildTimeoutMs
      }));
      if (closed) {
        staging.discard(nextRevPath);
        return { action: "closed" };
      }
      staging.commit(nextRevPath);
      nextModel = docxDiff.loadDocx(fs.readFileSync(nextRevPath));
    } catch (err) {
      staging.discard(nextRevPath);
      if (closed) return { action: "closed" };
      const msg = err && err.message ? err.message : String(err);
      warn("Rebuild failed (keeping previous preview): " + msg);
      onEvent({ type: "build-error", error: err, changedFiles });
      return { action: "build-error", error: err };
    }

    if (nextModel.fingerprint === state.lastModel.fingerprint) {
      staging.prune(2);
      onEvent({ type: "unchanged", changedFiles });
      return { action: "none" };
    }

    let docs;
    try {
      const listRes = await connection.client.listDocuments();
      docs = parseDocumentsList(listRes) || [];
    } catch (err) {
      staging.prune(2);
      if (closed) return { action: "closed" };
      if (isDisconnectError(err)) {
        handleWordcraftClosedMidSession(err.message);
        return { action: "closed" };
      }
      throw err;
    }

    if (closed) {
      staging.prune(2);
      return { action: "closed" };
    }

    if (state.pausedForDirtyBuffer) {
      const stillOpen = Array.from(state.userEditedDocIds).some((id) => docs.some((d) => d.id === id));
      if (stillOpen) {
        staging.prune(2);
        warn("Live sync is paused because direct WordCraft edits are preserved in your open preview document.");
        onEvent({ type: "paused-dirty", changedFiles });
        return { action: "paused-dirty" };
      }
      state.pausedForDirtyBuffer = false;
      for (const id of Array.from(state.userEditedDocIds)) {
        state.userEditedDocIds.delete(id);
        state.userEditedReasons.delete(id);
        state.ownedDocIds.delete(id);
        state.ownedDocPaths.delete(id);
      }
      if (state.activeDocId !== null && !docs.some((d) => d.id === state.activeDocId)) {
        state.activeDocId = null;
        state.activeStagingPath = null;
      }
    }

    let forceReload = false;
    if (state.activeDocId !== null) {
      const activeEntry = docs.find((d) => d.id === state.activeDocId) || null;
      if (!activeEntry) {
        state.ownedDocIds.delete(state.activeDocId);
        state.ownedDocPaths.delete(state.activeDocId);
        state.activeDocId = null;
        state.activeStagingPath = null;
        forceReload = true;
      } else {
        let dirtyCheck;
        try {
          dirtyCheck = await detectDirectUserEdits(connection.client, activeEntry, state);
        } catch (err) {
          staging.prune(2);
          if (closed) return { action: "closed" };
          if (isDisconnectError(err)) {
            handleWordcraftClosedMidSession(err.message);
            return { action: "closed" };
          }
          throw err;
        }
        if (closed) {
          staging.prune(2);
          return { action: "closed" };
        }
        if (dirtyCheck.edited) {
          const dirtyDetail = Array.isArray(dirtyCheck.reasons) && dirtyCheck.reasons.length > 0
            ? dirtyCheck.reasons.join(", ")
            : dirtyCheck.reason;
          state.userEditedDocIds.add(activeEntry.id);
          if (dirtyDetail) state.userEditedReasons.set(activeEntry.id, dirtyDetail);
          const rescuePath = buildRescueCopyPath(targetDir);
          warn(
            "Warning: Direct edits detected in WordCraft on the preview document (" + dirtyDetail + ").\n" +
              "Markdown is the source of truth; WordCraft is preview only. Edit your Markdown/BibTeX sources instead.\n" +
              "Nyerast will not silently discard your WordCraft edits."
          );
          const promptController = typeof AbortController === "function" ? new AbortController() : null;
          activePromptAbort = promptController;
          let choice;
          try {
            choice = await Promise.resolve(onDirtyBuffer({
              docId: activeEntry.id,
              stagingPath: state.activeStagingPath,
              targetDir,
              reason: dirtyCheck.reason,
              reasons: dirtyCheck.reasons,
              rescuePath,
              signal: promptController ? promptController.signal : undefined
            }));
          } finally {
            if (activePromptAbort === promptController) activePromptAbort = null;
          }
          if (closed) {
            staging.prune(2);
            return { action: "closed" };
          }
          if (choice === "save-copy") {
            let saveRes;
            try {
              saveRes = await connection.client.saveDocument({
                doc: activeEntry.id,
                path: rescuePath,
                allowError: true
              });
            } catch (err) {
              staging.prune(2);
              if (closed) return { action: "closed" };
              if (isDisconnectError(err)) {
                handleWordcraftClosedMidSession(err.message);
                return { action: "closed" };
              }
              saveRes = { isError: true, text: err && err.message ? err.message : String(err) };
            }
            if (closed) {
              staging.prune(2);
              return { action: "closed" };
            }
            if (saveRes.isError || !fs.existsSync(rescuePath)) {
              state.pausedForDirtyBuffer = true;
              staging.prune(2);
              warn("Could not save rescue copy; keeping your WordCraft edits open and pausing live sync.");
              onEvent({ type: "paused-dirty", reason: "save-copy-failed", docId: activeEntry.id });
              return { action: "paused-dirty", reason: "save-copy-failed" };
            }
            state.ownedDocPaths.set(activeEntry.id, rescuePath);
            state.userEditedDocIds.delete(activeEntry.id);
            state.userEditedReasons.delete(activeEntry.id);
            log("Saved a copy of your WordCraft edits to: " + rescuePath);
            onEvent({ type: "dirty-saved-copy", docId: activeEntry.id, rescuePath });
            forceReload = true;
          } else if (choice === "discard") {
            state.userEditedDocIds.delete(activeEntry.id);
            state.userEditedReasons.delete(activeEntry.id);
            log("Discarding WordCraft preview edits as requested and reloading from Markdown.");
            onEvent({ type: "dirty-discarded", docId: activeEntry.id });
            forceReload = true;
          } else {
            state.pausedForDirtyBuffer = true;
            staging.prune(2);
            warn(
              "Live sync paused. Your edited WordCraft buffer (id " + activeEntry.id + ") was left open and untouched. " +
                "Copy your changes into Markdown or save from WordCraft, then close that document to resume or restart `nyerast live`."
            );
            onEvent({ type: "paused-dirty", reason: dirtyCheck.reason, docId: activeEntry.id });
            return { action: "paused-dirty", reason: dirtyCheck.reason };
          }
        }
      }
    }

    const canPatch =
      !reloadOnly &&
      !forceReload &&
      state.activeDocId !== null &&
      Boolean(state.capabilities && state.capabilities.supportsGranularPatch);

    if (canPatch) {
      const diffResult = docxDiff.diffModels(state.lastModel, nextModel, {
        expectedFingerprint: state.lastModel.fingerprint
      });
      if (diffResult.action === "none") {
        staging.prune(2);
        return { action: "none" };
      }
      if (diffResult.action === "patch") {
        const plan = planPatchOperations(diffResult.patches, {
          docId: state.activeDocId,
          prevBlocks: state.lastModel.document.blocks
        });
        if (plan.ok) {
          let patchMutatedDoc = false;
          try {
            const applied = await applyPatchOperations(connection.client, plan.operations);
            patchMutatedDoc = Boolean(applied.mutated);
            if (applied.ok) {
              state.patchedSinceOpen = true;
              state.lastModel = nextModel;
              const baseline = await captureDocumentBaseline(connection.client, state.activeDocId, state.capabilities);
              state.lastSyncedText = baseline.text;
              state.lastUndoDepth = baseline.undoDepth;
              staging.prune(2);
              log("Patched preview (" + diffResult.patches.length + " change" + (diffResult.patches.length === 1 ? "" : "s") + ").");
              onEvent({ type: "patch", docId: state.activeDocId, patchCount: diffResult.patches.length, changedFiles });
              return { action: "patch", docId: state.activeDocId, patchCount: diffResult.patches.length };
            }
            log("Granular patch fallback to reload (" + applied.reason + (applied.detail ? ": " + applied.detail : "") + ").");
          } catch (err) {
            patchMutatedDoc = Boolean(err && err.mutated);
            if (isDisconnectError(err)) {
              staging.prune(2);
              handleWordcraftClosedMidSession(err.message);
              return { action: "closed" };
            }
            log("Granular patch failed (" + err.message + "); falling back to revision reload.");
          }
          if (patchMutatedDoc && state.activeDocId !== null) {
            state.patchedSinceOpen = true;
            state.lastSyncedText = null;
            state.lastUndoDepth = null;
            try {
              const baseline = await captureDocumentBaseline(connection.client, state.activeDocId, state.capabilities);
              state.lastSyncedText = baseline.text;
              state.lastUndoDepth = baseline.undoDepth;
            } catch (_) {
              void 0;
            }
          }
        } else {
          log("Reloading preview (patch fallback: " + plan.reason + (plan.detail ? " " + plan.detail : "") + ").");
        }
      }
    }

    if (closed) {
      staging.prune(2);
      return { action: "closed" };
    }

    try {
      const newDocId = await reloadToRevision(nextRevPath, nextModel);
      log("Reloaded preview revision (" + path.basename(nextRevPath) + ").");
      onEvent({ type: "reload", docId: newDocId, stagingPath: nextRevPath, changedFiles });
      return { action: "reload", docId: newDocId, stagingPath: nextRevPath };
    } catch (err) {
      if (closed) return { action: "closed" };
      if (isDisconnectError(err)) {
        handleWordcraftClosedMidSession(err.message);
        return { action: "closed" };
      }
      throw err;
    }
  };

  scheduler = createSingleFlightScheduler({
    debounceMs,
    runFn: (files) => syncOnce(files),
    onError: (err) => {
      if (isDisconnectError(err)) {
        handleWordcraftClosedMidSession(err.message);
        return;
      }
      warn("Live preview sync error: " + (err && err.message ? err.message : String(err)));
      onEvent({ type: "error", error: err });
    }
  });

  const normalizeTriggerPath = (filePath) => {
    if (!filePath) return "";
    const text = String(filePath);
    if (path.isAbsolute(text)) {
      const canonTarget = canonicalComparePath(targetDir);
      const canonFile = canonicalComparePath(text);
      if (isPathWithinDir(canonFile, canonTarget)) {
        return path.relative(canonTarget, canonFile).replace(/\\/g, "/");
      }
    }
    return text.replace(/\\/g, "/");
  };

  if (options.watch !== false) {
    const watchDirs = collectLiveWatchDirs(targetDir);
    for (const dir of watchDirs) {
      const relDir = path.relative(targetDir, dir).replace(/\\/g, "/");
      try {
        const watcher = watchFn(dir, (_eventType, filename) => {
          if (filename) {
            const nameStr = Buffer.isBuffer(filename) ? filename.toString("utf8") : String(filename);
            const relFile = relDir ? relDir + "/" + nameStr : nameStr;
            scheduler.trigger(relFile);
          } else if (relDir) {
            scheduler.trigger(relDir + "/*", { bypassFilter: true });
          }
        });
        if (watcher && typeof watcher.on === "function") {
          watcher.on("error", (err) => {
            warn("Watch error on " + dir + ": " + err.message);
          });
        }
        if (watcher) watchers.push(watcher);
      } catch (err) {
        warn("Watch error on " + dir + ": " + err.message);
      }
    }
    if (watchDirs.length > 0 && watchers.length === 0) {
      await close({ reason: "watch-error" });
      throw makeError("Could not watch any directory in " + targetDir, "LIVE_WATCH_FAILED");
    }
  }

  if (startupSignal) {
    const sig = startupSignal;
    await close({ reason: sig, forceCloseAll: true });
    throw interruptedError(sig);
  }
  activeClose = close;

  log(
    "Live preview (experimental) ready in WordCraft " +
      (connection.capabilities && connection.capabilities.serverVersion ? connection.capabilities.serverVersion : "") +
      " (" + (connection.reused ? "reused running instance" : "launched single instance") + " on " +
      connection.host + ":" + connection.port + ")."
  );
  log("Markdown is the source of truth; WordCraft is preview only. Run `nyerast build` for final PDF and DOCX outputs. (Ctrl+C to stop)");

  return {
    targetDir,
    outputName,
    host: connection.host,
    port: connection.port,
    reused: connection.reused,
    ownedApp: connection.ownedApp,
    capabilities: connection.capabilities,
    staging,
    scheduler,
    syncOnce,
    triggerChange: (file) => scheduler.trigger(normalizeTriggerPath(file)),
    getOwnedDocIds: () => Array.from(state.ownedDocIds),
    getActiveDocId: () => state.activeDocId,
    getUserEditedDocIds: () => Array.from(state.userEditedDocIds),
    isPausedForDirtyBuffer: () => state.pausedForDirtyBuffer,
    isClosed: () => closed,
    ended: endedPromise,
    close
  };
}

async function runLiveCli(argv = [], options = {}) {
  const parsed = parseLiveCliArgs(argv);
  if (parsed.showHelp) {
    console.log(parsed.usage);
    return 0;
  }
  if (parsed.error) {
    console.error("Error: " + parsed.error);
    console.error(formatLiveUsage());
    return 1;
  }

  try {
    const session = await startLiveSession(Object.assign({}, options, {
      targetArg: parsed.targetArg,
      reloadOnly: parsed.reloadOnly,
      pageNumbers: parsed.pageNumbers,
      debounceMs: parsed.debounceMs,
      port: parsed.port,
      connect: parsed.connect,
      registerSignals: options.registerSignals !== false,
      exitOnSignal: options.exitOnSignal !== undefined ? options.exitOnSignal : false
    }));
    const endResult = await session.ended;
    if (endResult && endResult.reason === "SIGINT") return 130;
    if (endResult && endResult.reason === "SIGTERM") return 143;
    return endResult && endResult.wordcraftClosed ? 1 : 0;
  } catch (err) {
    if (err && err.code === "LIVE_INTERRUPTED" && Number.isInteger(err.exitCode)) {
      return err.exitCode;
    }
    console.error("Live preview error: " + (err && err.message ? err.message : String(err)));
    return 1;
  }
}

module.exports = {
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  SUPPORTED_RUN_KEYS,
  SUPPORTED_UNDERLINES,
  SUPPORTED_VERT_ALIGNS,
  formatLiveUsage,
  parseEndpoint,
  parseLiveCliArgs,
  shouldIgnoreLiveWatchPath,
  collectLiveWatchDirs,
  createSingleFlightScheduler,
  getDefaultStateFile,
  readInstanceState,
  writeInstanceState,
  clearInstanceState,
  getWordcraftConfigDirs,
  listControlKeyPorts,
  extractControlPortFromArgs,
  extractExecutableBase,
  isWordcraftAppBaseName,
  parsePosixProcessList,
  parseWindowsProcessList,
  listRunningWordcraftProcesses,
  probeTcpOnce,
  collectCandidateEndpoints,
  acquireWordcraftConnection,
  parseDocumentsList,
  parseDocumentText,
  parseUndoDepth,
  detectBackstageOrRecoveryUi,
  assertNotBlockedByRecovery,
  buildRunCommands,
  planPatchOperations,
  applyPatchOperations,
  isTrackedStagingDoc,
  stripWindowsExtendedPrefix,
  canonicalComparePath,
  closeTrackedStagingDoc,
  hasOpenUserDocuments,
  buildRescueCopyPath,
  detectDirectUserEdits,
  startLiveSession,
  runLiveCli
};
