"use strict";

const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const readline = require("readline");
const { spawnSync, execFile } = require("child_process");

const {
  LEGACY_COMPAT_OUTPUTS,
  assertTargetDirExists,
  buildDocxAsync,
  buildPdfAsync,
  createDocxStaging,
  resolveOutputName,
  resolveTargetDir
} = require("./build");
const docxDiff = require("./docx-diff");
const identity = require("./identity");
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
  "text", "bold", "italic", "underline", "strike", "smallCaps", "caps", "vertAlign", "style",
  "link", "footnote", "endnote", "equation"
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
    "Reuses one WordCraft instance with one staging document; saves patch that same window in place and never open a second window.",
    "Pre-existing user documents stay open untouched in their own windows.",
    "Markdown is the single source of truth; WordCraft is preview only.",
    "Requires WordCraft 0.22.x (loopback control protocol, per-session token; set WORDCRAFT_CONTROL_TOKEN_FILE to attach to a WordCraft you started with --control).",
    "Do not edit in WordCraft. Staging output is not the deliverable; run `nyerast build` for final PDF and DOCX outputs.",
    "",
    "Options:",
    "  --review               Propose each save as native WordCraft tracked changes; accept or reject them in WordCraft (Review tab)",
    "  --agent <name>         Name the agent staging edits are attributed to (default: NYERAST_AGENT, config alias, or a labeled guess)",
    "  --notify               Send a generic OS notification when the session starts and ends (off by default)",
    "  --reload-only          Always reload staging revisions instead of patching (explicit opt-in; briefly opens a second window)",
    "  --page-numbers         Resolve TOC page numbers on rebuilds (slower; skipped by default)",
    "  --debounce <ms>        File-watch debounce delay in milliseconds (default: 350)",
    "  --port <port>          Reuse or launch WordCraft on loopback port 127.0.0.1:<port>",
    "  --connect <host:port>  Attach to an already-running loopback WordCraft control server",
    "  -h, --help             Show this help message"
  ].join("\n");
}

function formatSessionDuration(startedAt, now = Date.now()) {
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes === 0) return rest + "s";
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return minutes + "m " + String(rest).padStart(2, "0") + "s";
  return hours + "h " + String(minutes % 60).padStart(2, "0") + "m";
}

function formatSessionStatus(info = {}) {
  const parts = ["live"];
  if (info.agentDisplay) {
    parts.push(String(info.agentDisplay).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim());
  }
  parts.push((info.patchCount || 0) + " patch" + ((info.patchCount || 0) === 1 ? "" : "es"));
  if (info.startedAt) parts.push(formatSessionDuration(info.startedAt, info.now));
  parts.push(info.held ? "held change waiting" : "in sync");
  if (info.review) parts.push("review mode");
  return parts.join(" · ");
}

function shouldUseAnsi(options = {}) {
  const stream = options.stream;
  const env = options.env || process.env;
  if (!stream || !stream.isTTY) return false;
  if (env.NO_COLOR !== undefined && String(env.NO_COLOR) !== "") return false;
  if (env.TERM === "dumb") return false;
  return true;
}

// TTY: one living status line rewritten in place. Non-TTY (pipes, CI,
// logs): plain lines only, never ANSI or spinner control sequences.
function createStatusReporter(options = {}) {
  const stream = options.stream || null;
  const env = options.env || process.env;
  const ansi = shouldUseAnsi({ stream, env });
  let lastLine = null;
  return {
    ansi,
    clear() {
      if (!stream || !ansi || lastLine === null) return;
      try { stream.write("\r\u001b[K"); } catch (_) { void 0; }
      lastLine = null;
    },
    update(info) {
      const line = formatSessionStatus(info);
      if (!stream || line === lastLine) return line;
      lastLine = line;
      try {
        if (ansi) {
          stream.write("\r\u001b[K\u001b[2m" + line + "\u001b[0m");
        } else {
          stream.write(line + "\n");
        }
      } catch (_) {
        void 0;
      }
      return line;
    },
    finish(info) {
      const line = formatSessionStatus(info);
      if (!stream) return line;
      try {
        if (ansi) stream.write("\r\u001b[K" + line + "\n");
        else if (line !== lastLine) stream.write(line + "\n");
      } catch (_) {
        void 0;
      }
      lastLine = line;
      return line;
    }
  };
}

// Optional OS notification for session start/end only. Opt-in, generic
// message (safe for screen-sharing), argument arrays with shell:false
// and no interpolated input, fail-silent everywhere: headless, SSH, and
// CI environments are skipped, and a missing notifier is not an error.
function notifySessionEvent(options = {}) {
  if (!options.enabled) return false;
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  if (env.CI || env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return false;
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  const message = options.event === "ended"
    ? "Live preview session ended."
    : "Live preview session started.";
  let command;
  let args;
  if (platform === "darwin") {
    command = "osascript";
    args = ["-e", 'display notification "' + message + '" with title "Nyerast"'];
  } else if (platform === "win32") {
    command = "powershell";
    args = [
      "-NoProfile", "-NonInteractive", "-Command",
      "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null; " +
      "$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); " +
      "$xml.GetElementsByTagName('text').Item(0).AppendChild($xml.CreateTextNode('Nyerast')) > $null; " +
      "$xml.GetElementsByTagName('text').Item(1).AppendChild($xml.CreateTextNode('" + message + "')) > $null; " +
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($xml))"
    ];
  } else {
    command = "notify-send";
    args = ["Nyerast", message];
  }
  const execFileFn = options.execFileFn || execFile;
  try {
    const child = execFileFn(command, args, { shell: false, windowsHide: true, timeout: 5000 }, () => {});
    if (child && typeof child.unref === "function") child.unref();
    return true;
  } catch (_) {
    return false;
  }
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
  let review = false;
  let pageNumbers = false;
  let debounceMs = DEFAULT_DEBOUNCE_MS;
  let port = null;
  let connect = null;
  let agent = null;
  let notify = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      return { showHelp: true, usage: formatLiveUsage() };
    }
    if (arg === "--reload-only") {
      reloadOnly = true;
      continue;
    }
    if (arg === "--review") {
      review = true;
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
    if (arg === "--notify") {
      notify = true;
      continue;
    }
    if (arg === "--agent") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        return { error: "Missing name for --agent." };
      }
      agent = identity.sanitizeName(next);
      if (!agent) return { error: "Invalid name for --agent." };
      i += 1;
      continue;
    }
    if (arg.startsWith("--agent=")) {
      agent = identity.sanitizeName(arg.slice("--agent=".length));
      if (!agent) return { error: "Invalid name for --agent." };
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
  if (review && reloadOnly) {
    return { error: "Cannot combine --review and --reload-only." };
  }

  return {
    showHelp: false,
    targetArg,
    reloadOnly,
    review,
    pageNumbers,
    debounceMs,
    port,
    connect,
    agent,
    notify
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

// Continuous authoring can start before any content exists. When the
// target has no project markers, create only the minimal missing scaffold
// (never overwriting anything) so the first staging build succeeds and
// the agent can write cover, chapters, tables, and bibliography into the
// same session, stage by stage.
function ensureLiveProjectScaffold(targetDir) {
  const created = [];
  const writeIfMissing = (relPath, content) => {
    const filePath = path.join(targetDir, relPath);
    try {
      fs.writeFileSync(filePath, content, { encoding: "utf8", flag: "wx" });
      created.push(relPath.replace(/\\/g, "/"));
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
    }
  };
  const chaptersDir = path.join(targetDir, "chapters");
  let chapterFiles = [];
  try {
    chapterFiles = fs.readdirSync(chaptersDir).filter((name) => name.endsWith(".md"));
  } catch (_) {
    chapterFiles = [];
  }
  const hasMetadata = fs.existsSync(path.join(targetDir, "metadata.yml")) ||
    fs.existsSync(path.join(targetDir, "metadata.yaml"));
  // Only a genuinely empty directory is scaffolded. A project that has
  // metadata or other files but no chapters is left untouched; the
  // initial build then fails with the usual `nyerast init` guidance
  // instead of dummy text being injected into someone's manuscript.
  let visibleEntries = [];
  try {
    visibleEntries = fs.readdirSync(targetDir).filter((name) => !name.startsWith("."));
  } catch (_) {
    visibleEntries = [];
  }
  const isEmptyProject = !hasMetadata && chapterFiles.length === 0 &&
    visibleEntries.every((name) => name === "references.bib" || name === "logo.jpg");
  if (isEmptyProject) {
    // Template-shaped scaffold: cover and metadata structure exist from
    // the first staging build, so filling them in is a text patch in
    // the same window instead of a section change that must be held.
    writeIfMissing("metadata.yml", [
      'title: "Untitled"',
      'subtitle: ""',
      'lang: "en"',
      "author:",
      '  - name: ""',
      'institution: ""',
      'year: ""',
      ""
    ].join("\n"));
    writeIfMissing("references.bib", "");
    writeIfMissing("cover.md", "# Untitled\n\nAuthor name\n");
    fs.mkdirSync(chaptersDir, { recursive: true });
    writeIfMissing(path.join("chapters", "01-start.md"), "# Introduction\n\nStart writing here.\n");
  }
  return created;
}

function hashDocumentText(text) {
  if (text === null || text === undefined) return null;
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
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
  if (process.platform !== "win32") {
    // The state file holds a live control token; keep it under the
    // user's home, not a predictable shared-temp path.
    return path.join(os.homedir(), ".cache", "nyerast", "wordcraft-live.json");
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
      token: typeof parsed.token === "string" && /^[0-9a-f]{64}$/.test(parsed.token) ? parsed.token : null,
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
    if (process.platform !== "win32" && typeof process.getuid === "function") {
      const dirStat = fs.lstatSync(dir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || dirStat.uid !== process.getuid()) {
        return;
      }
      try {
        fs.chmodSync(dir, 0o700);
      } catch (_) {
        void 0;
      }
    }
    tmpFile = stateFile + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
    const payload = JSON.stringify({
      host: data.host,
      port: data.port,
      pid: Number.isInteger(data.pid) ? data.pid : null,
      // The state file is mode 0600 in a private runtime directory; storing
      // the ephemeral control token lets a later `nyerast live` reattach to
      // the instance this one launched. It is useless once that instance
      // exits (a fresh token is generated per launch).
      token: typeof data.token === "string" && /^[0-9a-f]{64}$/.test(data.token) ? data.token : null,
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

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    // ESRCH: no such process. EPERM: the PID exists but belongs to
    // another user, so it cannot be this user's live session (the lock
    // lives in a per-user directory); a reused PID must not refuse
    // sessions forever.
    return false;
  }
}

function getDefaultSessionLockFile(options = {}) {
  if (options.sessionLockFile) return options.sessionLockFile;
  const stateFile = options.stateFile !== undefined ? options.stateFile : getDefaultStateFile(options);
  return path.join(path.dirname(stateFile), "live-session.lock");
}

function readSessionLock(lockFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockFile, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return {
      pid: Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : null,
      nonce: typeof parsed.nonce === "string" ? parsed.nonce : null
    };
  } catch (_) {
    return null;
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (_) {
    const until = Date.now() + ms;
    while (Date.now() < until) { void 0; }
  }
}

// One live session per user, on every platform. The lock content is
// written to a temp file first and published with an atomic hard link,
// so a contender can never observe a partial lock and steal it. A lock
// whose owner is gone (crash, SIGKILL, previous boot) is claimed by an
// atomic rename and verified against what was read before removal; if
// the claimed file turns out to be a different, live lock, it is
// restored and this session refuses instead. A live owner always
// refuses the second session cleanly, before any build or window.
function acquireSessionLock(options = {}) {
  const lockFile = getDefaultSessionLockFile(options);
  const pid = Number.isInteger(options.pid) ? options.pid : process.pid;
  const aliveFn = typeof options.isProcessAliveFn === "function" ? options.isProcessAliveFn : isProcessAlive;
  const now = typeof options.nowFn === "function" ? options.nowFn() : new Date();
  const startedAt = (now instanceof Date ? now : new Date(now)).toISOString();
  const nonce = crypto.randomBytes(8).toString("hex");
  const payload = JSON.stringify({ pid, startedAt, nonce }, null, 2) + "\n";
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const refuse = (existing) => makeError(
    "Another `nyerast live` session is already running" +
      (existing && existing.pid ? " (pid " + existing.pid +
        (existing.startedAt ? ", started " + existing.startedAt : "") + ")" : "") +
      ". Stop that session first (Ctrl+C in its terminal), then re-run nyerast live. No second window was opened.",
    "LIVE_ALREADY_RUNNING",
    { lockPid: existing ? existing.pid : null }
  );
  for (let attempt = 0; attempt < 6; attempt++) {
    const tmpFile = lockFile + ".tmp." + pid + "." + crypto.randomBytes(4).toString("hex");
    try {
      fs.writeFileSync(tmpFile, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
      fs.linkSync(tmpFile, lockFile);
    } catch (err) {
      try { fs.unlinkSync(tmpFile); } catch (_) { void 0; }
      if (!err || err.code !== "EEXIST") throw err;
      let existing = readSessionLock(lockFile);
      if (!existing || !existing.pid) {
        // Unreadable lock: only treat it as stale once it is clearly
        // not a session in the middle of starting.
        let ageMs = Infinity;
        try { ageMs = Date.now() - fs.statSync(lockFile).mtimeMs; } catch (_) { void 0; }
        if (ageMs < 2000) {
          sleepSync(120);
          continue;
        }
      }
      const startedMs = existing && existing.startedAt ? Date.parse(existing.startedAt) : NaN;
      const fromPreviousBoot = Number.isFinite(startedMs) &&
        Date.now() - startedMs > os.uptime() * 1000 + 60000;
      if (existing && existing.pid && !fromPreviousBoot && aliveFn(existing.pid)) {
        throw refuse(existing);
      }
      const claimPath = lockFile + ".stale." + pid + "." + crypto.randomBytes(4).toString("hex");
      try {
        fs.renameSync(lockFile, claimPath);
      } catch (_) {
        continue;
      }
      const claimed = readSessionLock(claimPath);
      const sameLock = existing && claimed &&
        claimed.pid === existing.pid && claimed.nonce === existing.nonce;
      if (!sameLock && claimed && claimed.pid && aliveFn(claimed.pid)) {
        // We claimed a different, live lock in a race: put it back and
        // refuse. linkSync fails if a third lock already replaced it,
        // in which case that owner wins and we still refuse.
        try {
          fs.linkSync(claimPath, lockFile);
        } catch (_) {
          void 0;
        }
        try { fs.unlinkSync(claimPath); } catch (_) { void 0; }
        throw refuse(claimed);
      }
      try { fs.unlinkSync(claimPath); } catch (_) { void 0; }
      continue;
    }
    try { fs.unlinkSync(tmpFile); } catch (_) { void 0; }
    // Verify the published lock is still ours before claiming ownership.
    const published = readSessionLock(lockFile);
    if (!published || published.nonce !== nonce) {
      throw refuse(published);
    }
    let released = false;
    return {
      lockFile,
      pid,
      startedAt,
      nonce,
      verify() {
        const current = readSessionLock(lockFile);
        return Boolean(current && current.nonce === nonce);
      },
      release() {
        if (released) return;
        released = true;
        try {
          const current = readSessionLock(lockFile);
          if (current && current.nonce === nonce) {
            fs.unlinkSync(lockFile);
          }
        } catch (_) {
          void 0;
        }
      }
    };
  }
  throw refuse(readSessionLock(lockFile));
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
  const push = (host, port, source, token) => {
    let validHost;
    let validPort;
    try {
      validHost = wc.validateConnectHost(host || wc.DEFAULT_HOST, { allowRemoteHost: false });
      validPort = wc.validatePort(port);
    } catch (_) {
      return;
    }
    const key = validHost.toLowerCase() + ":" + validPort;
    if (seen.has(key)) {
      // Same endpoint from a later source may carry the token the first
      // source lacked (e.g. --port matching the state-file instance).
      const existing = candidates.find((c) => c.host.toLowerCase() + ":" + c.port === key);
      if (existing && !existing.token && token) existing.token = token;
      return;
    }
    seen.add(key);
    candidates.push({ host: validHost, port: validPort, source, token: token || null });
  };

  const env = options.env || process.env;
  let envToken = null;
  try {
    envToken = wc.resolveControlToken(options);
  } catch (_) {
    envToken = null;
  }
  if (options.connect) {
    push(options.connect.host, options.connect.port, "connect-flag", envToken);
    return candidates;
  }
  if (options.port !== undefined && options.port !== null) {
    push(wc.DEFAULT_HOST, options.port, "port-flag", envToken);
  }
  if (env.WORDCRAFT_CONTROL_PORT) {
    push(wc.DEFAULT_HOST, env.WORDCRAFT_CONTROL_PORT, "env", envToken);
  }
  if (stateEntry) {
    push(stateEntry.host, stateEntry.port, "state-file", stateEntry.token || envToken);
  }
  for (const proc of runningProcs || []) {
    if (proc && Number.isInteger(proc.controlPort)) {
      // A control port seen in a process list carries no token; it is only
      // usable when the user also supplied one via the environment.
      push(wc.DEFAULT_HOST, proc.controlPort, "process-arg", envToken);
    }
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
    let connectServerVersion = options.serverVersion || null;
    if (!options.skipInstallCheck) {
      const status = wc.assertWordcraftInstalled(Object.assign({}, options, { minVersion }));
      connectServerVersion = connectServerVersion || (status.app && status.app.version);
    }
    const bridge = createCloseBridge();
    const conn = await connectFn(Object.assign({}, options, {
      host: options.connect.host,
      port: options.connect.port,
      allowRemoteHost: false,
      skipInstallCheck: true,
      minVersion,
      serverVersion: connectServerVersion,
      onClose: bridge.onClose
    }));
    bridge.activate();
    writeInstanceState(stateFile, {
      host: conn.host,
      port: conn.port,
      pid: null,
      token: options.token || null,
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

  let installedVersion = options.serverVersion || null;
  if (!options.skipInstallCheck) {
    const status = wc.assertWordcraftInstalled(Object.assign({}, options, { minVersion }));
    installedVersion = installedVersion || (status.app && status.app.version);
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
    if (!candidate.token && candidate.source !== "port-flag") {
      // Without the instance's ephemeral token there is no way to
      // authenticate, and guessing would risk attaching to the wrong
      // process. The already-running check below explains the options.
      continue;
    }
    const bridge = createCloseBridge();
    try {
      const conn = await connectFn(Object.assign({}, options, {
        host: candidate.host,
        port: candidate.port,
        token: candidate.token || undefined,
        tokenFile: undefined,
        allowRemoteHost: false,
        skipInstallCheck: true,
        minVersion,
        serverVersion: installedVersion,
        connectTimeoutMs: options.reuseConnectTimeoutMs || 5000,
        onClose: bridge.onClose
      }));
      bridge.activate();
      writeInstanceState(stateFile, {
        host: conn.host,
        port: conn.port,
        pid: stateEntry && stateEntry.port === conn.port ? stateEntry.pid : null,
        token: candidate.token,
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
        "Close the existing WordCraft instance and re-run `nyerast live`, or start WordCraft with " +
        "`wordcraft --control <port> --control-token-file <path>`, set WORDCRAFT_CONTROL_TOKEN_FILE to that path, " +
        "and pass `--port <port>` (the token proves the listener is your WordCraft window).",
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
    serverVersion: installedVersion,
    onClose: launchBridge.onClose
  }));
  launchBridge.activate();

  writeInstanceState(stateFile, {
    host: session.host,
    port: session.port,
    pid: session.app && session.app.pid ? session.app.pid : null,
    token: session.token || null,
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
  // ui.inspect nests these under `ui` (ui.backstage, ui.backstagePage).
  if (uiJson.ui && typeof uiJson.ui === "object") {
    const nested = detectBackstageOrRecoveryUi(uiJson.ui);
    if (nested) return nested;
  }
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
        // WordCraft 0.22 can report backstagePage "recover" transiently
        // at startup with no recovery documents behind it (verified on a
        // real launch). Confirm with file.recover before blocking; only
        // pending recovery documents (or an unverifiable state) block.
        const recRes = await client.execute("file.recover", {}, { allowError: true, timeoutMs: 4000 });
        const pendingDocs = !recRes.isError && recRes.json && Array.isArray(recRes.json.documents)
          ? recRes.json.documents.length
          : null;
        if (pendingDocs === null || pendingDocs > 0 || recRes.json.busy) {
          throw recoveryBlockedError(
            pendingDocs > 0 ? pendingDocs + " pending recovery document(s)" : uiBlock.detail
          );
        }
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
    for (const key of Object.keys(run)) {
      if (!SUPPORTED_RUN_KEYS.has(key)) {
        return { ok: false, reason: "unsupported-run-property", detail: key };
      }
    }
    if (run.footnote || run.endnote) {
      const note = run.footnote || run.endnote;
      if (!note || typeof note.text !== "string" || !note.text) {
        return { ok: false, reason: "invalid-note" };
      }
      commands.push({
        command: run.footnote ? "references.footnote" : "references.endnote",
        params: { text: note.text }
      });
      continue;
    }
    if (run.equation) {
      if (!run.equation || typeof run.equation.linear !== "string" || !run.equation.linear) {
        return { ok: false, reason: "invalid-equation" };
      }
      commands.push({
        command: "insert.equation",
        params: { linear: run.equation.linear, display: Boolean(run.equation.display), edit: false }
      });
      continue;
    }
    if (typeof run.text !== "string" || /[\r]/.test(run.text)) {
      return { ok: false, reason: "unsupported-run-text" };
    }
    if (run.text.length === 0) continue;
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
    if (run.link !== undefined) {
      const link = run.link;
      if (!link || (typeof link.url !== "string" && typeof link.anchor !== "string")) {
        return { ok: false, reason: "invalid-link" };
      }
    }

    commands.push({ command: "format.resetChar", params: {} });
    if (run.style) {
      commands.push({ command: "format.charStyle", params: { style: run.style } });
    }
    if (Object.keys(charProps).length > 0) {
      commands.push({ command: "format.set", params: { props: charProps } });
    }
    // Split line breaks and tabs into their own commands so a multiline
    // cover/heading paragraph keeps its breaks inside one paragraph.
    const pieces = run.text.split(/(\n|\t)/);
    for (const piece of pieces) {
      if (piece === "\n") {
        commands.push({ command: "text.lineBreak", params: {} });
      } else if (piece === "\t") {
        commands.push({ command: "text.tab", params: {} });
      } else if (piece.length > 0) {
        if (run.link) {
          const params = run.link.url !== undefined
            ? { url: run.link.url, text: piece }
            : { bookmark: run.link.anchor, text: piece };
          commands.push({ command: "insert.link", params });
        } else {
          commands.push({ command: "text.insert", params: { text: piece } });
        }
      }
    }
  }
  commands.push({ command: "format.resetChar", params: {} });
  return { ok: true, commands };
}

function buildParaPropCommands(paraProps) {
  const commands = [];
  if (!paraProps || typeof paraProps !== "object") return { ok: true, commands };
  if (paraProps.align) {
    const alignMap = { left: "left", center: "center", right: "right", both: "justify", distribute: "distribute" };
    const value = alignMap[paraProps.align];
    if (!value) return { ok: false, reason: "unsupported-align", detail: String(paraProps.align) };
    commands.push({ command: "para.align", params: { value } });
  }
  const spacing = {};
  if (typeof paraProps.spacingBeforePt === "number") spacing.before = paraProps.spacingBeforePt;
  if (typeof paraProps.spacingAfterPt === "number") spacing.after = paraProps.spacingAfterPt;
  if (Object.keys(spacing).length) {
    commands.push({ command: "para.spacing", params: spacing });
  }
  if (typeof paraProps.lineSpacing === "number" && paraProps.lineSpacing > 0) {
    commands.push({ command: "para.lineSpacing", params: { value: paraProps.lineSpacing } });
  }
  const indents = {};
  if (typeof paraProps.indentLeftPt === "number") indents.left = paraProps.indentLeftPt;
  if (typeof paraProps.indentRightPt === "number") indents.right = paraProps.indentRightPt;
  if (typeof paraProps.indentFirstLinePt === "number") indents.firstLine = paraProps.indentFirstLinePt;
  if (Object.keys(indents).length) {
    commands.push({ command: "para.indents", params: indents });
  }
  if (paraProps.keepNext !== undefined) {
    commands.push({ command: "para.keepNext", params: { value: Boolean(paraProps.keepNext) } });
  }
  if (paraProps.keepLines !== undefined) {
    commands.push({ command: "para.keepLines", params: { value: Boolean(paraProps.keepLines) } });
  }
  if (paraProps.pageBreakBefore !== undefined) {
    commands.push({ command: "para.pageBreakBefore", params: { value: Boolean(paraProps.pageBreakBefore) } });
  }
  if (paraProps.widowControl !== undefined) {
    commands.push({ command: "para.widowControl", params: { value: Boolean(paraProps.widowControl) } });
  }
  if (paraProps.list) {
    const list = paraProps.list;
    if (list.kind === "bullet") {
      commands.push({ command: "para.bullets", params: {} });
    } else {
      commands.push({ command: "para.numbering", params: { kind: list.kind } });
    }
    if (Number.isInteger(list.level) && list.level > 0) {
      commands.push({ command: "para.listLevel", params: { level: list.level } });
    }
  }
  return { ok: true, commands };
}

function isReviewablePatch(patch) {
  // WordCraft 0.22 tracked changes cover text, paragraph insert/delete,
  // style/formatting and list changes exactly (accept = new, reject = old,
  // verified headlessly). Inserted tables, pictures, footnotes, equations,
  // fields and hyperlink targets are NOT tracked: rejecting does not remove
  // them, so they must never be proposed as tracked changes.
  if (!patch || typeof patch !== "object") return false;
  if (patch.type === "insertTable" || patch.type === "insertImage") return false;
  const runs = patch.runs || [];
  if (runs.some((run) => run.footnote || run.endnote || run.equation || run.link)) return false;
  if (patch.caption && (patch.caption.runs || []).some((run) => run.link)) return false;
  // A multiline paragraph replace merges with the next paragraph on
  // tracked accept in WordCraft 0.22, so it cannot be proposed.
  if (typeof patch.fullFind === "string" && patch.fullFind.includes("\n")) return false;
  return ["replaceText", "replaceParagraph", "insertParagraph", "insertParagraphBefore", "deleteParagraph"].includes(patch.type);
}

function planPatchOperations(patches, options = {}) {
  if (!Array.isArray(patches) || patches.length === 0) {
    return { ok: false, reason: "no-patches", operations: [] };
  }
  const docId = options.docId;
  const operations = [];

  for (let patchIndex = 0; patchIndex < patches.length; patchIndex++) {
    const patch = patches[patchIndex];
    if (!patch || typeof patch !== "object") {
      return { ok: false, reason: "invalid-patch", operations: [] };
    }
    const withDoc = (args) => (docId !== undefined && docId !== null ? Object.assign({}, args, { doc: docId }) : args);
    const occurrence = Number.isInteger(patch.occurrence) && patch.occurrence > 0 ? patch.occurrence : 1;

    if (patch.type === "replaceText") {
      if (
        typeof patch.find !== "string" || !patch.find.length || /[\r\n]/.test(patch.find) ||
        typeof patch.replace !== "string" || !patch.replace.length || /[\r\n]/.test(patch.replace)
      ) {
        return { ok: false, reason: "invalid-replace-text", operations: [] };
      }
      operations.push({ tool: "select_text", args: withDoc({ text: patch.find, occurrence }) });
      operations.push({ tool: "type_text", args: withDoc({ text: patch.replace }) });
      continue;
    }

    if (patch.type === "replaceParagraph") {
      if (typeof patch.find !== "string" || !patch.find.length || /[\r\n]/.test(patch.find)) {
        return { ok: false, reason: "invalid-replace-paragraph", operations: [] };
      }
      const runPlan = buildRunCommands(patch.runs);
      if (!runPlan.ok) return { ok: false, reason: runPlan.reason, detail: runPlan.detail, operations: [] };
      const propPlan = buildParaPropCommands(patch.paraProps);
      if (!propPlan.ok) return { ok: false, reason: propPlan.reason, detail: propPlan.detail, operations: [] };
      const multiline = typeof patch.fullFind === "string" && patch.fullFind.includes("\n");
      operations.push({ tool: "select_text", args: withDoc({ text: patch.find, occurrence }) });
      if (!multiline) {
        // Delete only the selected text, not the paragraph mark:
        // select.paragraph + backspace merges the next paragraph into
        // this one in WordCraft 0.22 (verified headlessly).
        operations.push({
          tool: "batch",
          args: withDoc({
            commands: [
              { command: "text.backspace", params: {} },
              { command: "para.reset", params: {} },
              { command: "para.style", params: { style: patch.style || "Normal" } },
              ...propPlan.commands,
              ...runPlan.commands
            ]
          })
        });
        continue;
      }
      // Multiline paragraph (cover title): delete the whole paragraph,
      // type the replacement, split it from the following paragraph,
      // then restyle the replacement.
      operations.push({
        tool: "batch",
        args: withDoc({
          commands: [
            { command: "select.paragraph", params: {} },
            { command: "text.backspace", params: {} },
            { command: "para.reset", params: {} },
            { command: "para.style", params: { style: patch.style || "Normal" } },
            ...propPlan.commands,
            ...runPlan.commands,
            { command: "text.newParagraph", params: {} }
          ]
        })
      });
      // Restyle the replacement paragraph by caret position, never by
      // re-selecting its first line: that text may already exist earlier
      // in the document, and occurrence 1 would restyle the wrong
      // paragraph. The batch above leaves the caret at the start of the
      // following paragraph, so paraUp lands in the replacement.
      operations.push({
        tool: "batch",
        args: withDoc({
          commands: [
            { command: "caret.paraUp", params: {} },
            { command: "select.paragraph", params: {} },
            { command: "para.reset", params: {} },
            { command: "para.style", params: { style: patch.style || "Normal" } },
            ...propPlan.commands,
            { command: "select.collapse", params: { end: true } }
          ]
        })
      });
      continue;
    }

    if (patch.type === "insertParagraph" || patch.type === "insertParagraphBefore") {
      const runPlan = buildRunCommands(patch.runs && patch.runs.length ? patch.runs : [{ text: "" }]);
      if (!runPlan.ok) return { ok: false, reason: runPlan.reason, detail: runPlan.detail, operations: [] };
      const propPlan = buildParaPropCommands(patch.paraProps);
      if (!propPlan.ok) return { ok: false, reason: propPlan.reason, detail: propPlan.detail, operations: [] };
      if (patch.type === "insertParagraphBefore") {
        if (typeof patch.before !== "string" || !patch.before.length || /[\r\n]/.test(patch.before)) {
          return { ok: false, reason: "invalid-insert-paragraph", operations: [] };
        }
        // Type at the anchor start, split, then style the inserted
        // paragraph (selected by its own text) without touching the anchor.
        operations.push({ tool: "select_text", args: withDoc({ text: patch.before, occurrence }) });
        operations.push({
          tool: "batch",
          args: withDoc({
            commands: [
              { command: "select.collapse", params: { end: false } },
              ...runPlan.commands,
              { command: "text.newParagraph", params: {} }
            ]
          })
        });
        // Restyle the inserted paragraph by caret position (see the
        // multiline replace above): re-selecting its text at occurrence 1
        // would restyle an earlier identical paragraph instead.
        operations.push({
          tool: "batch",
          args: withDoc({
            commands: [
              { command: "caret.paraUp", params: {} },
              { command: "select.paragraph", params: {} },
              { command: "para.reset", params: {} },
              { command: "para.style", params: { style: patch.style || "Normal" } },
              ...propPlan.commands,
              { command: "select.collapse", params: { end: true } }
            ]
          })
        });
        continue;
      }
      const batchCommands = [];
      const chainedAfterTable = patch.chained && patchIndex > 0 && patches[patchIndex - 1].type === "insertTable";
      if (chainedAfterTable) {
        // The table patch leaves the caret in a fresh empty paragraph
        // after the table, so no extra paragraph break is needed.
        batchCommands.push(
          { command: "para.reset", params: {} },
          { command: "para.style", params: { style: patch.style || "Normal" } },
          ...propPlan.commands,
          ...runPlan.commands
        );
        operations.push({ tool: "batch", args: withDoc({ commands: batchCommands }) });
        continue;
      }
      if (!patch.chained) {
        if (typeof patch.after !== "string" || !patch.after.length || /[\r\n]/.test(patch.after)) {
          return { ok: false, reason: "invalid-insert-paragraph", operations: [] };
        }
        operations.push({ tool: "select_text", args: withDoc({ text: patch.after, occurrence }) });
        batchCommands.push({ command: "select.collapse", params: { end: true } });
      }
      batchCommands.push(
        { command: "text.newParagraph", params: {} },
        { command: "para.reset", params: {} },
        { command: "para.style", params: { style: patch.style || "Normal" } },
        ...propPlan.commands,
        ...runPlan.commands
      );
      operations.push({ tool: "batch", args: withDoc({ commands: batchCommands }) });
      continue;
    }

    if (patch.type === "deleteParagraph") {
      if (typeof patch.find !== "string" || !patch.find.length || /[\r\n]/.test(patch.find)) {
        return { ok: false, reason: "invalid-delete-paragraph", operations: [] };
      }
      operations.push({ tool: "select_text", args: withDoc({ text: patch.find, occurrence }) });
      // One backspace after select.paragraph deletes the paragraph
      // cleanly; a second merges the neighbours (WordCraft 0.22,
      // verified headlessly). The last block needs text + mark removal
      // instead, or an empty paragraph remains.
      operations.push({
        tool: "batch",
        args: withDoc({
          commands: patch.isLastBlock
            ? [
                { command: "text.backspace", params: {} },
                { command: "text.backspace", params: {} }
              ]
            : [
                { command: "select.paragraph", params: {} },
                { command: "text.backspace", params: {} }
              ]
        })
      });
      continue;
    }

    if (patch.type === "insertTable") {
      if (!Array.isArray(patch.rows) || patch.rows.length === 0 || !patch.rows[0].cells.length) {
        return { ok: false, reason: "invalid-insert-table", operations: [] };
      }
      if (!patch.chained && (typeof patch.after !== "string" || !patch.after.length || /[\r\n]/.test(patch.after))) {
        return { ok: false, reason: "invalid-insert-table", operations: [] };
      }
      const cols = patch.rows[0].cells.length;
      const batchCommands = [
        { command: "select.collapse", params: { end: true } },
        { command: "text.newParagraph", params: {} },
        { command: "insert.table", params: patch.style ? { rows: patch.rows.length, cols, style: patch.style } : { rows: patch.rows.length, cols } }
      ];
      patch.rows.forEach((row, rowIndex) => {
        row.cells.forEach((cell, colIndex) => {
          if (cell.style) {
            batchCommands.push({ command: "para.style", params: { style: cell.style } });
          }
          const cellPlan = buildRunCommands(cell.runs && cell.runs.length ? cell.runs : [{ text: "" }]);
          if (!cellPlan.ok) {
            batchCommands.push({ command: "__invalid__", params: { reason: cellPlan.reason } });
          } else {
            batchCommands.push(...cellPlan.commands);
          }
          const isLast = rowIndex === patch.rows.length - 1 && colIndex === row.cells.length - 1;
          if (!isLast) batchCommands.push({ command: "text.tab", params: {} });
        });
      });
      if (patch.rows[0].header) {
        batchCommands.push({ command: "table.look", params: { headerRow: true } });
      }
      // Leave the caret outside the table. selectTable + caret.right
      // stays in the last cell in WordCraft 0.22; caret.down reaches
      // the paragraph after the table (verified headlessly). When a
      // chained insert follows, open a fresh paragraph for it.
      const nextPatch = patches[patchIndex + 1];
      if (nextPatch && nextPatch.type === "insertParagraph" && nextPatch.chained) {
        batchCommands.push(
          { command: "caret.down", params: {} },
          { command: "select.collapse", params: { end: false } },
          { command: "text.newParagraph", params: {} },
          { command: "caret.paraUp", params: {} }
        );
      } else {
        batchCommands.push(
          { command: "caret.down", params: {} },
          { command: "select.collapse", params: { end: false } }
        );
      }
      if (batchCommands.some((cmd) => cmd.command === "__invalid__")) {
        return { ok: false, reason: "invalid-table-cell", operations: [] };
      }
      if (!patch.chained) {
        operations.push({ tool: "select_text", args: withDoc({ text: patch.after, occurrence }) });
      }
      operations.push({ tool: "batch", args: withDoc({ commands: batchCommands }) });
      continue;
    }

    if (patch.type === "insertImage") {
      if (!patch.image || typeof patch.image.dataBase64 !== "string" || !patch.image.dataBase64) {
        return { ok: false, reason: "invalid-insert-image", operations: [] };
      }
      if (!patch.chained && (typeof patch.after !== "string" || !patch.after.length || /[\r\n]/.test(patch.after))) {
        return { ok: false, reason: "invalid-insert-image", operations: [] };
      }
      const pictureParams = { data: patch.image.dataBase64, alt: patch.image.alt || "" };
      if (typeof patch.image.widthPt === "number" && patch.image.widthPt > 0) {
        // WordCraft insert.picture width is in pixels at 96dpi
        // (verified headlessly: width 96 renders 72pt wide).
        pictureParams.width = Math.round(patch.image.widthPt * 96 / 72);
      }
      const batchCommands = [
        { command: "select.collapse", params: { end: true } },
        { command: "text.newParagraph", params: {} },
        { command: "para.reset", params: {} },
        { command: "para.style", params: { style: patch.style || "Normal" } },
        { command: "insert.picture", params: pictureParams }
      ];
      if (patch.caption) {
        const captionPlan = buildRunCommands(patch.caption.runs);
        if (!captionPlan.ok) return { ok: false, reason: captionPlan.reason, detail: captionPlan.detail, operations: [] };
        const captionProps = buildParaPropCommands(patch.caption.paraProps);
        if (!captionProps.ok) return { ok: false, reason: captionProps.reason, detail: captionProps.detail, operations: [] };
        batchCommands.push(
          { command: "text.newParagraph", params: {} },
          { command: "para.reset", params: {} },
          { command: "para.style", params: { style: patch.caption.style || "Normal" } },
          ...captionProps.commands,
          ...captionPlan.commands
        );
      }
      if (!patch.chained) {
        operations.push({ tool: "select_text", args: withDoc({ text: patch.after, occurrence }) });
      }
      operations.push({ tool: "batch", args: withDoc({ commands: batchCommands }) });
      continue;
    }

    return { ok: false, reason: "unknown-patch-type", detail: String(patch.type), operations: [] };
  }

  return { ok: true, operations };
}

async function applyPatchOperations(client, operations) {
  let mutated = false;
  for (const op of operations) {
    let res;
    try {
      res = await client.callTool(op.tool, op.args, { allowError: true });
    } catch (err) {
      // A transport error after commands were sent is ambiguous: count
      // it as mutated unless the client proves nothing ran.
      const opMutated = err && err.mutated !== undefined
        ? Boolean(err.mutated)
        : op.tool === "type_text" || op.tool === "batch";
      if (err && typeof err === "object") err.mutated = mutated || opMutated;
      throw err;
    }
    if (op.tool === "type_text" && !res.isError) mutated = true;
    if (op.tool === "batch" && Array.isArray(res.json) && res.json.some((item) => item && item.ok)) {
      mutated = true;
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
  // A per-request timeout is not a disconnect: the socket may still be
  // open and the command may still land. Treating it as WordCraft
  // exiting would force-stop an owned instance over user documents.
  if (err.code === "ETIMEDOUT") return false;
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

function describeHeldReasons(reasons) {
  const labels = {
    "table": "table change",
    "table-structure": "table structure change",
    "table-cell": "table cell change",
    "image": "image change",
    "math": "equation change",
    "field": "field change",
    "note": "footnote change",
    "comment": "comment change",
    "revision": "tracked revision in the staging document",
    "section": "section change",
    "paragraph-properties": "paragraph formatting change",
    "formatted-paragraph": "formatted paragraph change",
    "ambiguous-anchor": "ambiguous patch anchor",
    "numbering": "list numbering change",
    "part-changed": "document part change",
    "document-envelope": "document structure change",
    "fingerprint-mismatch": "preview out of sync",
    "too-many-changes": "too many changes at once",
    "diff-too-large": "change too large to patch",
    "unreadable-docx": "unreadable staging document",
    "verification-mismatch": "patch verification mismatch",
    "block-kind": "structural block change",
    "contentControl": "content control change",
    "embedded": "embedded object change",
    "textbox": "text box change",
    "symbol": "symbol change"
  };
  const parts = [];
  for (const reason of reasons || []) {
    const label = labels[reason.code] || reason.code;
    parts.push(reason.detail ? label + " (" + reason.detail + ")" : label);
  }
  return [...new Set(parts)].join(", ") || "unsupported change";
}

async function promptHeldChoice(info, options = {}) {
  const input = options.stdin || process.stdin;
  const output = options.stderr || process.stderr;
  if (!input || !input.isTTY || !output || !output.isTTY) {
    return "hold";
  }
  const abortSignal = (info && info.signal) || options.signal || null;
  if (abortSignal && abortSignal.aborted) return "hold";
  const allowApply = Boolean(info && info.allowApply);
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, output });
    let settled = false;
    const onAbort = () => finish("hold");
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
    rl.once("close", () => finish("hold"));
    rl.once("SIGINT", () => finish("hold"));
    const choices = allowApply
      ? "[h] Hold this change (default), [a] Apply it without review, [r] Reload preview now (briefly opens a second window): "
      : "[h] Hold this change (default), [r] Reload preview now (briefly opens a second window): ";
    rl.question("Choose action: " + choices, (answer) => {
      const normalized = String(answer || "").trim().toLowerCase();
      if (normalized === "r" || normalized === "reload") finish("reload");
      else if (allowApply && (normalized === "a" || normalized === "apply")) finish("apply");
      else finish("hold");
    });
  });
}

function parseRevisionCount(res) {
  if (!res || res.isError || !res.json || typeof res.json !== "object") return null;
  if (res.json.found && Number.isInteger(res.json.found.revisions)) return res.json.found.revisions;
  if (Number.isInteger(res.json.revisions)) return res.json.revisions;
  return null;
}

function isReviewablePatchList(patches) {
  return Array.isArray(patches) && patches.length > 0 && patches.every(isReviewablePatch);
}

async function captureDocumentBaseline(client, docId, capabilities) {
  let text = null;
  let undoDepth = null;
  let undoLabels = null;
  if (!capabilities || capabilities.supportsGetText !== false) {
    const textRes = await client.getText({ doc: docId, allowError: true });
    if (!textRes.isError) {
      text = parseDocumentText(textRes);
    }
  }
  const undoRes = await client.execute("edit.undoHistory", {}, { doc: docId, allowError: true });
  undoDepth = parseUndoDepth(undoRes);
  if (!undoRes.isError && undoRes.json && Array.isArray(undoRes.json.undo)) {
    undoLabels = undoRes.json.undo.filter((label) => typeof label === "string");
  }
  return { text, undoDepth, undoLabels };
}

// Classify what happened to a pending review proposal from the undo
// history entries added since it was proposed. This is the only reliable
// signal for formatting-only proposals: WordCraft 0.22 reports zero
// revisions for them (file.inspect) both while pending and after
// resolution, and their document text never changes, so text comparison
// alone reads a Reject as an Accept. Undo labels ("Accept", "Accept All
// Changes", "Reject", "Reject All Changes") distinguish the outcomes, and
// any other new entry is a direct user edit made during the review.
function classifyReviewResolution(pending, baselineNow, revisionCount) {
  const textNow = baselineNow ? baselineNow.text : null;
  const formattingOnly = Boolean(pending.formattingOnly);
  let newLabels = null;
  let diverged = Boolean(
    baselineNow &&
    Number.isInteger(pending.undoDepth) && Number.isInteger(baselineNow.undoDepth) &&
    baselineNow.undoDepth < pending.undoDepth
  );
  if (
    pending.undoLabels && baselineNow && baselineNow.undoLabels &&
    Number.isInteger(pending.undoDepth) && Number.isInteger(baselineNow.undoDepth) &&
    baselineNow.undoDepth >= pending.undoDepth &&
    baselineNow.undoLabels.length >= baselineNow.undoDepth - pending.undoDepth
  ) {
    const delta = baselineNow.undoDepth - pending.undoDepth;
    // The entries below the new ones must still be the proposal's own
    // history; otherwise the user undid and re-edited, and the delta
    // alone would mask a direct edit.
    const tail = baselineNow.undoLabels.slice(delta, delta + pending.undoLabels.length);
    if (tail.length === pending.undoLabels.length &&
        tail.every((label, index) => label === pending.undoLabels[index])) {
      newLabels = baselineNow.undoLabels.slice(0, delta);
    } else {
      diverged = true;
    }
  }
  if (newLabels === null) {
    // No usable undo history: fall back to revision count + text, and
    // never guess on a formatting-only proposal.
    if (revisionCount !== null && revisionCount > 0) {
      return {
        outcome: "pending",
        unverifiable: true,
        directEdit: diverged || (!formattingOnly && textNow !== null &&
          pending.nextDocText !== null && textNow !== pending.nextDocText)
      };
    }
    if (formattingOnly) return { outcome: "pending", unverifiable: true, directEdit: diverged };
    if (textNow !== null && textNow === pending.prevDocText && textNow !== pending.nextDocText) {
      return { outcome: "rejected", directEdit: diverged };
    }
    if (textNow !== null && textNow === pending.nextDocText) return { outcome: "accepted", directEdit: diverged };
    return { outcome: "partial", directEdit: diverged };
  }
  const acceptLabels = newLabels.filter((label) => /^accept\b/i.test(label));
  const rejectLabels = newLabels.filter((label) => /^reject\b/i.test(label));
  const otherLabels = newLabels.filter(
    (label) => !/^accept\b/i.test(label) && !/^reject\b/i.test(label) && !/^track changes$/i.test(label)
  );
  const directEdit = otherLabels.length > 0;
  if (revisionCount !== null && revisionCount > 0) {
    return { outcome: "pending", directEdit, newLabels };
  }
  if (acceptLabels.length === 0 && rejectLabels.length === 0) {
    // Nothing was accepted or rejected. A formatting-only proposal is
    // still pending (its revisions are invisible to file.inspect); a text
    // proposal with zero revisions and no resolution entry was undone or
    // otherwise removed, which the text comparison settles.
    if (formattingOnly) return { outcome: "pending", directEdit, newLabels };
    if (textNow !== null && textNow === pending.prevDocText && textNow !== pending.nextDocText) {
      return { outcome: "rejected", directEdit, newLabels };
    }
    if (textNow !== null && textNow === pending.nextDocText && !directEdit) {
      return { outcome: "pending", directEdit, newLabels };
    }
    return { outcome: "partial", directEdit, newLabels };
  }
  if (acceptLabels.length > 0 && rejectLabels.length > 0) {
    return { outcome: "partial", directEdit, newLabels };
  }
  const resolutionLabels = acceptLabels.length > 0 ? acceptLabels : rejectLabels;
  const resolvedAll = resolutionLabels.some((label) => /\ball\b/i.test(label));
  if (!resolvedAll && revisionCount === null && (pending.proposalCount || 1) > 1) {
    // A single Accept/Reject with no revision count to confirm zero
    // remaining cannot settle a multi-change proposal.
    return { outcome: "pending", unverifiable: true, directEdit, newLabels };
  }
  if (!resolvedAll && formattingOnly && (pending.proposalCount || 1) > resolutionLabels.length) {
    // Formatting revisions are invisible to file.inspect, so a lone
    // Accept/Reject on a multi-change formatting proposal is partial.
    return { outcome: "partial", directEdit, newLabels };
  }
  const outcome = acceptLabels.length > 0 ? "accepted" : "rejected";
  if (!formattingOnly) {
    // Labels alone do not settle a text proposal: the revision count
    // must confirm zero remaining and the document text must match the
    // claimed outcome, or lastModel would rewind/advance over a
    // preview that does not match it.
    if (revisionCount === null) {
      return { outcome: "pending", unverifiable: true, directEdit, newLabels };
    }
    const expectedText = outcome === "accepted" ? pending.nextDocText : pending.prevDocText;
    if (textNow !== null && expectedText !== null && textNow !== expectedText) {
      return { outcome: "partial", directEdit, newLabels };
    }
  }
  return { outcome, directEdit, newLabels };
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
    const pending = state.pendingReview;
    let isReviewResolution = false;
    if (pending) {
      // Text equality alone would let a direct formatting edit (or an
      // edit back to the same text) slip past during a pending review.
      const classification = classifyReviewResolution(pending, baseline, null);
      if (classification.directEdit || classification.unverifiable) {
        reasons.push("direct-edit-during-review");
      }
      isReviewResolution = baseline.text !== null &&
        (baseline.text === pending.prevDocText || baseline.text === pending.nextDocText);
    }
    if (!isReviewResolution) {
      if (state.lastSyncedText !== null && baseline.text !== null && baseline.text !== state.lastSyncedText) {
        reasons.push("content-modified");
      }
      if (state.lastUndoDepth !== null && baseline.undoDepth !== null && baseline.undoDepth !== state.lastUndoDepth) {
        reasons.push("undo-history-changed");
      }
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
  state.lastSyncedHash = null;
  state.lastUndoDepth = null;

  if (options.captureBaseline !== false) {
    const baseline = await captureDocumentBaseline(client, openedDocId, state.capabilities);
    state.lastSyncedText = baseline.text;
    state.lastSyncedHash = hashDocumentText(baseline.text);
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
  const review = Boolean(options.review);
  const skipPageNumbers = options.pageNumbers ? false : (options.skipPageNumbers !== false);
  const debounceMs = options.debounceMs !== undefined ? options.debounceMs : DEFAULT_DEBOUNCE_MS;
  const buildDocxFn = options.buildDocxFn || buildDocxAsync;
  const watchFn = options.watchFn || fs.watch;
  const statusReporter = createStatusReporter({
    stream: options.statusStream || null,
    env: options.env || process.env
  });
  const rawLog = typeof options.log === "function" ? options.log : (msg) => console.log(msg);
  const rawWarn = typeof options.warn === "function" ? options.warn : (msg) => console.error(msg);
  // The living status line has no trailing newline on a TTY; clear it
  // before any log line so the two never concatenate.
  const log = (msg) => { statusReporter.clear(); rawLog(msg); };
  const warn = (msg) => { statusReporter.clear(); rawWarn(msg); };
  const onEvent = typeof options.onEvent === "function" ? options.onEvent : () => {};
  const notifyEnabled = Boolean(options.notify);
  const reportStatus = (finish) => {
    const info = {
      agentDisplay: agentIdentity.isAgent ? agentIdentity.displayName : null,
      patchCount: state.patchCount,
      startedAt: state.startedAt,
      held: Boolean(state.held),
      review
    };
    if (finish) statusReporter.finish(info);
    else statusReporter.update(info);
    if (typeof options.onStatus === "function") options.onStatus(info);
  };
  const onDirtyBuffer = typeof options.onDirtyBuffer === "function"
    ? options.onDirtyBuffer
    : (info) => promptDirtyBufferChoice(info, options);
  const onHeldChange = typeof options.onHeldChange === "function"
    ? options.onHeldChange
    : (info) => promptHeldChoice(info, options);

  const agentIdentity = identity.resolveAgentIdentity({
    agentFlag: options.agent,
    mcpClientName: options.mcpClientName,
    env: options.env || process.env,
    configAlias: options.agentAlias,
    configPath: options.identityConfigPath,
    userName: options.originalAuthor,
    cwd: targetDir,
    gitUserName: options.gitUserName,
    osUsername: options.osUsername
  });
  let originalAuthor = agentIdentity.userName;
  const authorRecoveryFile = options.authorRecoveryFile ||
    path.join(path.dirname(getDefaultStateFile(options)), "author-recovery.json");
  const writeAuthorRecovery = () => {
    try {
      fs.mkdirSync(path.dirname(authorRecoveryFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(authorRecoveryFile, JSON.stringify({
        originalAuthor,
        agentName: agentIdentity.name,
        pid: process.pid,
        startedAt: new Date().toISOString()
      }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    } catch (_) {
      void 0;
    }
  };
  const clearAuthorRecovery = () => {
    try { fs.unlinkSync(authorRecoveryFile); } catch (_) { void 0; }
  };
  const readAuthorRecovery = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(authorRecoveryFile, "utf8"));
      if (parsed && typeof parsed.originalAuthor === "string" && parsed.originalAuthor) {
        return parsed;
      }
    } catch (_) {
      void 0;
    }
    return null;
  };

  const sessionLock = options.sessionLock === false ? null : acquireSessionLock(options);
  const releaseSessionLock = () => {
    if (sessionLock) sessionLock.release();
  };

  let scaffoldCreated = [];
  try {
    scaffoldCreated = options.scaffold === false ? [] : ensureLiveProjectScaffold(targetDir);
  } catch (err) {
    releaseSessionLock();
    throw err;
  }
  if (scaffoldCreated.length > 0) {
    log("Started from an empty project; created minimal scaffold: " + scaffoldCreated.join(", ") + ".");
  }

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
    let signalCount = 0;
    const onSignal = (signal) => {
      signalCount += 1;
      if (signalCount > 1) {
        // Second signal forces exit, even when the first was left to the
        // caller (exitOnSignal false) or startup is still hung.
        clearSignals();
        const exitCode = signalExitCode(signal);
        if (typeof options.exitFn === "function") options.exitFn(exitCode, signal);
        else if (typeof options.onSignal === "function") options.onSignal(signal, exitCode);
        else if (signalTarget === process) process.exit(exitCode);
        return;
      }
      if (activeClose) {
        activeClose({ reason: signal }).catch(() => {}).then(() => finishSignal(signal));
      } else {
        startupSignal = signal;
      }
    };
    const onSigInt = () => onSignal("SIGINT");
    const onSigTerm = () => onSignal("SIGTERM");
    signalTarget.on("SIGINT", onSigInt);
    signalTarget.on("SIGTERM", onSigTerm);
    if (process.platform !== "win32") signalTarget.on("SIGHUP", onSigTerm);
    detachSignals = () => {
      signalTarget.removeListener("SIGINT", onSigInt);
      signalTarget.removeListener("SIGTERM", onSigTerm);
      if (process.platform !== "win32") signalTarget.removeListener("SIGHUP", onSigTerm);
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
      releaseSessionLock();
      throw interruptedError(startupSignal);
    }
    staging.commit(initialRevPath);
    initialModel = docxDiff.loadDocx(fs.readFileSync(initialRevPath));
  } catch (err) {
    if (err && err.code === "LIVE_INTERRUPTED") throw err;
    staging.discard(initialRevPath);
    staging.cleanup();
    clearSignals();
    releaseSessionLock();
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
    releaseSessionLock();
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
    releaseSessionLock();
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
    previewDesynced: false,
    leakedStagingDocIds: new Set(),
    review,
    pendingReview: null,
    held: null,
    docVersion: 0,
    lastSyncedHash: null,
    patchCount: 0,
    startedAt: Date.now(),
    closed: false
  };

  let closed = false;
  let closePromise = null;
  let watchers = [];
  let scheduler = null;
  // Saves and review resolutions share one queue: an accept/reject must
  // never interleave with a patch (or another resolution) on the single
  // control connection this session owns.
  let operationQueue = Promise.resolve();
  const enqueueOperation = (fn) => {
    const run = operationQueue.then(fn, fn);
    operationQueue = run.then(() => undefined, () => undefined);
    return run;
  };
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
      await operationQueue;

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
                  // Unverifiable is not "unedited": preserve the document.
                  state.userEditedDocIds.add(docId);
                  state.userEditedReasons.set(docId, "edit-check-failed");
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

      // Fail closed: when the document list could not be read from a live
      // client, we cannot prove WordCraft holds no user documents or
      // unsaved edits, so an owned instance is left running instead of
      // being stopped blind. (Decided before closing the connection,
      // which would make the client look dead either way.)
      const shutdownUnknown = Boolean(
        connection && connection.ownedApp && clientAlive && remainingDocs === null &&
        !connection.client.isClosed()
      );
      const stagingListUnavailable = Boolean(
        clientAlive && state.ownedDocIds.size > 0 && remainingDocs === null &&
        connection && connection.client && !connection.client.isClosed()
      );

      if (connection) {
        try {
          await connection.closeConnection();
        } catch (_) {
          void 0;
        }
      }
      if (shutdownUnknown) {
        warn(
          "Warning: could not list WordCraft documents during shutdown, so WordCraft was left open " +
          "rather than risk closing a document with unsaved edits. Close it yourself when ready."
        );
      } else if (stagingListUnavailable) {
        warn(
          "Warning: could not list WordCraft documents during shutdown; the staging preview was " +
          "left open and its files were preserved rather than deleted under a running WordCraft."
        );
      }
      const keepWordcraftAlive =
        closeOpts.keepWordcraftAlive ||
        shutdownUnknown ||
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

      if (state.userEditedDocIds.size === 0 && !shutdownUnknown && !stagingListUnavailable) {
        staging.cleanup();
      }

      reportStatus(true);
      notifySessionEvent({ enabled: notifyEnabled, event: "ended", env: options.env || process.env, platform: options.platform, execFileFn: options.notifyExecFileFn });
      releaseSessionLock();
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
    // Zero-second-window guard: a staging document from another live
    // session (for example a restart started before the previous session
    // exited) is already open in this instance. Opening ours would put
    // two staging windows on screen, so refuse and leave it untouched.
    const foreignStaging = (initialDocs || []).filter((d) =>
      d.path && /(^|[/\\])nyerast-live-[^/\\]+[/\\][^/\\]+-r\d+\.docx$/i.test(d.path));
    if (foreignStaging.length > 0) {
      throw makeError(
        "Another nyerast live staging preview is already open in WordCraft (" +
          foreignStaging.map((d) => d.path).join(", ") +
          "). Stop the other live session (Ctrl+C in its terminal) or close that staging window, then re-run nyerast live. No second window was opened.",
        "LIVE_ALREADY_RUNNING"
      );
    }
    await assertNotBlockedByRecovery(connection.client, connection.capabilities, initialDocs);
    if (sessionLock && !sessionLock.verify()) {
      throw makeError(
        "Another `nyerast live` session took over the session lock. No second window was opened.",
        "LIVE_ALREADY_RUNNING"
      );
    }
    const opened = await openAndActivateStagingDoc(connection.client, initialRevPath, state);
    await assertNotBlockedByRecovery(connection.client, connection.capabilities, opened.documents, { afterOpen: true });
    // Crash/SIGKILL/IPC recovery: a previous session may have died with
    // the agent name still set as the WordCraft session author. Restore
    // the original author before any new edit is attributed.
    const recovery = readAuthorRecovery();
    if (recovery) {
      try {
        const restoreRes = await connection.client.execute(
          "file.setAuthor",
          { name: recovery.originalAuthor },
          { doc: state.activeDocId, allowError: true }
        );
        if (!restoreRes.isError) {
          clearAuthorRecovery();
          log("Restored WordCraft author to " + recovery.originalAuthor + " after an interrupted live session.");
          onEvent({ type: "author-recovered", originalAuthor: recovery.originalAuthor });
        } else {
          warn("Warning: could not restore the WordCraft author from an interrupted live session (" +
            (restoreRes.text || "setAuthor refused") + "). Check the author name in WordCraft settings.");
        }
      } catch (err) {
        warn("Warning: could not restore the WordCraft author from an interrupted live session (" +
          (err && err.message ? err.message : String(err)) + "). Check the author name in WordCraft settings.");
      }
    }
    // Prefer WordCraft's own configured author over git/OS fallbacks, so
    // restoring after an agent operation never clobbers the user's
    // chosen name with a login name.
    if (!options.originalAuthor) {
      try {
        const inspectRes = await connection.client.execute(
          "file.inspect", {}, { doc: state.activeDocId, allowError: true }
        );
        const info = inspectRes && inspectRes.json && typeof inspectRes.json === "object" ? inspectRes.json : {};
        const found = info.author || info.userName || (info.user && info.user.name) ||
          (info.found && (info.found.author || info.found.userName));
        const cleaned = identity.sanitizeName(found);
        if (cleaned) originalAuthor = cleaned;
      } catch (_) {
        void 0;
      }
    }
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
      handleWordcraftClosedMidSession(err && err.message ? err.message : "control connection closed");
    });
  }

  const recordBaseline = (baseline) => {
    if (!baseline) return;
    state.lastSyncedText = baseline.text;
    state.lastSyncedHash = hashDocumentText(baseline.text);
    state.lastUndoDepth = baseline.undoDepth;
  };

  // Reconcile a resolved proposal with session state. Shared by the
  // save-driven path (the user accepted/rejected in the Review tab) and
  // acceptReview/rejectReview (the same native commands over this
  // session's own control connection). Returns true when direct edits
  // were made during the review and still need the dirty-buffer choice;
  // the baseline is deliberately not recaptured over them first.
  const applyReviewResolution = async (resolution, pending, activeEntry) => {
    state.pendingReview = null;
    await connection.client.execute(
      "review.trackChanges",
      { value: false },
      { doc: activeEntry.id, allowError: true }
    ).catch(() => {});
    if (resolution.outcome === "rejected") {
      state.lastModel = pending.prevModel;
      log("Tracked changes were rejected in WordCraft; preview restored to the previous revision. The Markdown source still contains the change, so the next save will propose it again unless you edit the source.");
      onEvent({ type: "review-rejected", docId: activeEntry.id });
    } else if (resolution.outcome === "accepted") {
      log("Tracked changes were accepted in WordCraft.");
      onEvent({ type: "review-accepted", docId: activeEntry.id });
      if (pending.needsFieldUpdate) {
        await connection.client.execute(
          "references.updateFields",
          { all: true },
          { doc: activeEntry.id, allowError: true }
        ).catch(() => {});
      }
    } else {
      // Partly accepted/rejected: the preview matches neither model, so
      // no later patch may anchor against it. Mark desynced; the
      // held-change choice offers an explicit reload.
      state.previewDesynced = true;
      warn("Tracked changes were partly accepted/rejected in WordCraft, so the preview no longer matches either revision. It will not be patched in place; choose reload to replace it from Markdown, or hold and edit the source.");
      onEvent({ type: "review-partial", docId: activeEntry.id });
    }
    state.patchedSinceOpen = true;
    if (resolution.directEdit) {
      return true;
    }
    // Recapture after toggling track changes / updating fields: those
    // commands can add undo steps, and a stale baseline would flag the
    // resolution itself as a direct user edit on the next save
    // (verified on WordCraft 0.22). If recapture fails, fall back to
    // the verified outcome text with unknown undo depth instead of
    // leaving the pre-resolution baseline in place.
    let baselineNow = null;
    try {
      baselineNow = await captureDocumentBaseline(connection.client, activeEntry.id, state.capabilities);
    } catch (err) {
      if (isDisconnectError(err)) throw err;
    }
    if (baselineNow && baselineNow.text !== null && baselineNow.undoDepth !== null) {
      recordBaseline(baselineNow);
    } else {
      recordBaseline({
        text: resolution.outcome === "accepted"
          ? pending.nextDocText
          : resolution.outcome === "rejected"
            ? pending.prevDocText
            : baselineNow ? baselineNow.text : null,
        undoDepth: null,
        undoLabels: null
      });
    }
    return false;
  };

  // Resolve the pending proposal with WordCraft's native Accept All /
  // Reject All over this session's own control connection. The control
  // server serves one live session; resolving from a second connection
  // fights that session for the server and can strand the proposal, so
  // embedded drivers (agents) resolve through here instead of clicking
  // the Review tab or opening another connection. The result is
  // verified before the proposal is cleared: any refusal, direct edit,
  // or unverifiable outcome leaves it pending for the Review tab.
  const resolveReview = (outcome) => enqueueOperation(async () => {
    const verb = outcome === "accepted" ? "accept" : "reject";
    const command = outcome === "accepted" ? "review.acceptAll" : "review.rejectAll";
    if (closed || connection.client.isClosed()) {
      if (!closed) {
        handleWordcraftClosedMidSession("control client closed");
      }
      throw makeError(
        "Live session is closed; the review proposal can no longer be resolved.",
        "LIVE_CLOSED"
      );
    }
    const pending = state.pendingReview;
    if (!pending) {
      throw makeError(
        "No tracked-change proposal is pending; nothing to " + verb + ".",
        "LIVE_NO_PENDING_REVIEW"
      );
    }
    const readProposalState = async (docId) => {
      const baseline = await captureDocumentBaseline(connection.client, docId, state.capabilities);
      const inspectRes = await connection.client.execute(
        "file.inspect",
        {},
        { doc: docId, allowError: true }
      );
      return { baseline, revisionCount: parseRevisionCount(inspectRes) };
    };
    let activeEntry;
    let before;
    try {
      const docs = parseDocumentsList(await connection.client.listDocuments()) || [];
      activeEntry = docs.find((d) => d.id === state.activeDocId) || null;
      if (!activeEntry || !isTrackedStagingDoc(activeEntry, state.ownedDocIds, state.ownedDocPaths)) {
        throw makeError(
          "The staging document holding the pending proposal is no longer open; save again to reload the preview from Markdown.",
          "LIVE_REVIEW_DOC_MISSING"
        );
      }
      const stateBefore = await readProposalState(activeEntry.id);
      before = classifyReviewResolution(pending, stateBefore.baseline, stateBefore.revisionCount);
    } catch (err) {
      if (isDisconnectError(err)) {
        handleWordcraftClosedMidSession(err.message);
      }
      throw err;
    }
    if (before.outcome !== "pending") {
      throw makeError(
        "The pending proposal was already " + before.outcome +
          " in WordCraft; save again so Nyerast can reconcile the preview.",
        "LIVE_REVIEW_ALREADY_RESOLVED",
        { outcome: before.outcome }
      );
    }
    if (Array.isArray(before.newLabels) &&
        before.newLabels.some((label) => /^(accept|reject)\b/i.test(label))) {
      throw makeError(
        "The pending proposal was already partly resolved in WordCraft; refusing to " + verb +
          " the rest into a mixed outcome. Finish resolving it in the Review tab, then save again.",
        "LIVE_REVIEW_PARTIAL"
      );
    }
    if (before.unverifiable) {
      throw makeError(
        "The pending proposal could not be verified before resolving it; refusing to " + verb +
          " blind. Resolve the tracked changes in the Review tab, then save again.",
        "LIVE_REVIEW_UNVERIFIABLE"
      );
    }
    if (before.directEdit) {
      throw makeError(
        "Direct edits were made in WordCraft during the review; refusing to " + verb +
          " them together with the proposal. Resolve the tracked changes in the Review tab, then save again.",
        "LIVE_REVIEW_DIRECT_EDIT"
      );
    }
    if (closed || connection.client.isClosed()) {
      if (!closed) {
        handleWordcraftClosedMidSession("control client closed");
      }
      throw makeError(
        "Live session is closed; the review proposal can no longer be resolved.",
        "LIVE_CLOSED"
      );
    }
    let res;
    try {
      // Tracking is stopped by applyReviewResolution only after the
      // outcome verifies, so a failed resolution never leaves the
      // proposal pending with Track Changes off.
      res = await connection.client.execute(
        command,
        {},
        { doc: activeEntry.id, allowError: true }
      );
    } catch (err) {
      if (isDisconnectError(err)) {
        handleWordcraftClosedMidSession(err.message);
      }
      throw err;
    }
    if (res.isError) {
      throw makeError(
        "WordCraft refused " + command + ": " + (res.text || "unknown error") +
          ". The proposal is still pending; retry or resolve it in the Review tab.",
        "LIVE_REVIEW_RESOLVE_FAILED"
      );
    }
    let after;
    let stateAfter;
    try {
      stateAfter = await readProposalState(activeEntry.id);
      after = classifyReviewResolution(pending, stateAfter.baseline, stateAfter.revisionCount);
    } catch (err) {
      if (isDisconnectError(err)) {
        handleWordcraftClosedMidSession(err.message);
      }
      throw err;
    }
    if (after.outcome !== outcome || after.directEdit) {
      if (after.outcome === "pending" && !after.directEdit &&
          stateAfter.revisionCount !== null && stateAfter.revisionCount > 0 &&
          Array.isArray(after.newLabels) && after.newLabels.length > 0 &&
          after.newLabels.every((label) => new RegExp("^" + verb + "\\b", "i").test(label)) &&
          stateAfter.baseline && Number.isInteger(stateAfter.baseline.undoDepth) &&
          Array.isArray(stateAfter.baseline.undoLabels)) {
        // Confirmed no-op: WordCraft recorded the resolution in undo
        // history but left the revisions. Advance the checkpoint past
        // that entry so a later opposite-verb resolution is not
        // misclassified as partial.
        pending.undoDepth = stateAfter.baseline.undoDepth;
        pending.undoLabels = stateAfter.baseline.undoLabels;
      }
      warn(
        "Warning: " + command + " reported success but the proposal could not be verified as " +
        outcome + " (state: " + after.outcome + "). It stays pending; save again to reconcile " +
        "or resolve it in the Review tab."
      );
      onEvent({ type: "review-resolve-unverified", docId: activeEntry.id, outcome: after.outcome });
      throw makeError(
        "Could not verify that the proposal was " + outcome +
          "; it stays pending. Save again to reconcile or resolve it in the Review tab.",
        "LIVE_REVIEW_VERIFY_FAILED",
        { outcome: after.outcome }
      );
    }
    try {
      await applyReviewResolution(after, pending, activeEntry);
    } catch (err) {
      if (isDisconnectError(err)) {
        handleWordcraftClosedMidSession(err.message);
      }
      throw err;
    }
    if (!closed) reportStatus();
    return { action: "review-" + outcome, docId: activeEntry.id, patchCount: pending.proposalCount };
  });

  const reloadToRevision = async (nextRevPath, nextModel) => {
    // Retry closing staging documents a previous reload failed to close,
    // so leaked windows cannot accumulate across reloads.
    for (const leakedId of Array.from(state.leakedStagingDocIds)) {
      if (leakedId === state.activeDocId || state.userEditedDocIds.has(leakedId)) continue;
      try {
        const retry = await closeTrackedStagingDoc(connection.client, leakedId, state, {});
        if (retry.closed || retry.reason === "already-closed") {
          state.leakedStagingDocIds.delete(leakedId);
        }
      } catch (_) {
        void 0;
      }
    }
    const prevDocId = state.activeDocId;
    const { docId: newDocId, documents } = await openAndActivateStagingDoc(
      connection.client,
      nextRevPath,
      state,
      { captureBaseline: false }
    );
    state.lastModel = nextModel;
    state.previewDesynced = false;
    state.held = null;
    state.docVersion += 1;
    if (prevDocId !== null && prevDocId !== newDocId && state.ownedDocIds.has(prevDocId) && !state.userEditedDocIds.has(prevDocId)) {
      try {
        const closeInfo = await closeTrackedStagingDoc(connection.client, prevDocId, state, { docs: documents });
        if (!closeInfo.closed && closeInfo.reason !== "already-closed") {
          // A second staging window is still open. Surface it and keep
          // retrying on later reloads and at shutdown instead of leaking
          // it silently.
          state.leakedStagingDocIds.add(prevDocId);
          warn(
            "Warning: the previous staging document (id " + prevDocId + ") could not be closed (" +
            closeInfo.reason + (closeInfo.error ? ": " + closeInfo.error : "") +
            "), so two staging windows are open. Nyerast will retry closing it; you can also close it yourself in WordCraft."
          );
          onEvent({ type: "staging-close-failed", docId: prevDocId, reason: closeInfo.reason });
        }
      } catch (err) {
        if (isDisconnectError(err)) {
          staging.prune(2);
          throw err;
        }
        state.leakedStagingDocIds.add(prevDocId);
        warn("Warning: the previous staging document (id " + prevDocId + ") could not be closed (" + err.message + "), so two staging windows are open. Nyerast will retry closing it.");
        onEvent({ type: "staging-close-failed", docId: prevDocId, reason: "close-error" });
      }
    }
    if (!closed) {
      try {
        const baseline = await captureDocumentBaseline(connection.client, newDocId, state.capabilities);
        recordBaseline(baseline);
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

  const syncOnceInner = async (changedFiles = []) => {
    if (closed) return { action: "closed" };
    if (connection.client.isClosed()) {
      handleWordcraftClosedMidSession("control client closed");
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
    let suppressReproposal = false;
    let reviewDirectEdit = false;
    if (state.activeDocId !== null) {
      const activeEntry = docs.find((d) => d.id === state.activeDocId) || null;
      if (!activeEntry) {
        state.ownedDocIds.delete(state.activeDocId);
        state.ownedDocPaths.delete(state.activeDocId);
        state.activeDocId = null;
        state.activeStagingPath = null;
        forceReload = true;
      } else {
        if (state.pendingReview) {
          const pending = state.pendingReview;
          let baselineNow = null;
          let revisionCount = null;
          try {
            baselineNow = await captureDocumentBaseline(connection.client, activeEntry.id, state.capabilities);
            const inspectRes = await connection.client.execute(
              "file.inspect",
              {},
              { doc: activeEntry.id, allowError: true }
            );
            revisionCount = parseRevisionCount(inspectRes);
          } catch (err) {
            if (isDisconnectError(err)) {
              staging.prune(2);
              handleWordcraftClosedMidSession(err.message);
              return { action: "closed" };
            }
            throw err;
          }
          if (closed) {
            staging.prune(2);
            return { action: "closed" };
          }
          const resolution = classifyReviewResolution(pending, baselineNow, revisionCount);
          if (resolution.outcome === "pending") {
            staging.prune(2);
            warn(
              "Tracked changes from the previous save are still pending in WordCraft. " +
              "Accept or reject them in WordCraft (Review tab > Accept / Reject, or Accept All / Reject All), then save again. " +
              "This save was held; no second window was opened." +
              (resolution.directEdit
                ? " Direct edits made during the review were left untouched; resolve the tracked changes first."
                : "")
            );
            onEvent({ type: "held", reasons: [{ code: "review-pending" }], changedFiles });
            return { action: "held", reasons: [{ code: "review-pending" }] };
          }
          if (resolution.outcome === "rejected" &&
              nextModel.fingerprint === pending.pendingModel.fingerprint) {
            suppressReproposal = true;
          }
          // Direct edits during the review must go through the same
          // dirty-buffer choice as any other direct edit.
          try {
            reviewDirectEdit = await applyReviewResolution(resolution, pending, activeEntry);
          } catch (err) {
            staging.prune(2);
            if (closed) return { action: "closed" };
            if (isDisconnectError(err)) {
              handleWordcraftClosedMidSession(err.message);
              return { action: "closed" };
            }
            throw err;
          }
        }
        let dirtyCheck;
        try {
          dirtyCheck = reviewDirectEdit
            ? { edited: true, reason: "direct-edit-during-review", reasons: ["direct-edit-during-review"] }
            : await detectDirectUserEdits(connection.client, activeEntry, state);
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
                copy: true,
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
            // file.save with copy:true writes the rescue file without
            // retargeting the open document, so ownership tracking still
            // points at the staging path and the window closes cleanly.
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

    if (suppressReproposal && !forceReload && !reloadOnly && !state.previewDesynced) {
      staging.prune(2);
      onEvent({ type: "unchanged", changedFiles });
      return { action: "none", reason: "review-rejected" };
    }
    if (!state.previewDesynced && !forceReload && !reloadOnly && nextModel.fingerprint === state.lastModel.fingerprint) {
      state.held = null;
      staging.prune(2);
      onEvent({ type: "unchanged", changedFiles });
      return { action: "none" };
    }

    const doReload = async (reasonLabel) => {
      const newDocId = await reloadToRevision(nextRevPath, nextModel);
      state.pendingReview = null;
      log("Reloaded preview revision (" + path.basename(nextRevPath) + (reasonLabel ? ", " + reasonLabel : "") + ").");
      onEvent({ type: "reload", docId: newDocId, stagingPath: nextRevPath, changedFiles });
      reportStatus();
      return { action: "reload", docId: newDocId, stagingPath: nextRevPath };
    };

    const askHeld = async (info) => {
      const promptController = typeof AbortController === "function" ? new AbortController() : null;
      activePromptAbort = promptController;
      try {
        return await Promise.resolve(onHeldChange(Object.assign({}, info, {
          signal: promptController ? promptController.signal : undefined
        })));
      } finally {
        if (activePromptAbort === promptController) activePromptAbort = null;
      }
    };

    const holdChange = async (reasons, info = {}) => {
      state.held = {
        reasons,
        fingerprint: nextModel.fingerprint,
        prevFingerprint: state.lastModel.fingerprint,
        docVersion: state.docVersion,
        docHash: state.lastSyncedHash,
        undoDepth: state.lastUndoDepth,
        heldAt: new Date().toISOString()
      };
      const detail = describeHeldReasons(reasons);
      warn(
        "Held preview change (" + detail + "). The preview window was left untouched; no second window was opened.\n" +
        "Edit the Markdown source and save again, or choose reload to replace the preview revision."
      );
      onEvent({ type: "held", reasons, changedFiles });
      reportStatus();
      const choice = await askHeld(Object.assign({ reasons, detail }, info));
      if (closed) {
        staging.prune(2);
        return { action: "closed" };
      }
      if (choice === "reload") {
        return doReload("explicit reload choice");
      }
      staging.prune(2);
      log("Holding change; preview still shows the previous revision. Save again after editing the source to retry.");
      return { action: "held", reasons };
    };

    if (state.previewDesynced && !forceReload && !reloadOnly && state.activeDocId !== null) {
      return holdChange([{
        code: "fingerprint-mismatch",
        detail: "preview is out of sync (a patch failed partway or tracked changes were partly resolved); reload to replace it from Markdown"
      }]);
    }
    if (state.activeDocId === null) {
      // No staging window exists (the user closed it), so opening the new
      // revision cannot create a second window.
      forceReload = true;
    }
    if (reloadOnly || forceReload) {
      if (closed) {
        staging.prune(2);
        return { action: "closed" };
      }
      try {
        return await doReload(reloadOnly ? "--reload-only" : "explicit choice");
      } catch (err) {
        if (closed) return { action: "closed" };
        if (isDisconnectError(err)) {
          handleWordcraftClosedMidSession(err.message);
          return { action: "closed" };
        }
        throw err;
      }
    }

    if (state.activeDocId === null || !(state.capabilities && state.capabilities.supportsGranularPatch)) {
      return holdChange([{ code: "fingerprint-mismatch", detail: "granular patch unavailable" }]);
    }

    // Held resync validation: a held change is retried in this same
    // window only when the open document still matches the version and
    // text hash it had when the change was held. A user edit or undo in
    // between (hash or undo-depth drift) blocks the patch instead of
    // anchoring against a document we no longer understand.
    let heldResync = false;
    if (state.held) {
      let baselineNow = null;
      try {
        baselineNow = await captureDocumentBaseline(connection.client, state.activeDocId, state.capabilities);
      } catch (err) {
        if (isDisconnectError(err)) {
          staging.prune(2);
          handleWordcraftClosedMidSession(err.message);
          return { action: "closed" };
        }
        throw err;
      }
      const hashNow = baselineNow ? hashDocumentText(baselineNow.text) : null;
      const unverifiable = state.held.docHash === null || hashNow === null;
      const hashDrift = unverifiable || hashNow !== state.held.docHash;
      const undoDrift = Number.isInteger(state.held.undoDepth) && baselineNow &&
        Number.isInteger(baselineNow.undoDepth) && baselineNow.undoDepth !== state.held.undoDepth;
      if (hashDrift || undoDrift) {
        state.previewDesynced = true;
        return holdChange([{
          code: "fingerprint-mismatch",
          detail: "the preview changed in WordCraft while a change was held (edit or undo); reload to replace it from Markdown, or hold and edit the source"
        }]);
      }
      heldResync = true;
    }

    const diffResult = docxDiff.diffModels(state.lastModel, nextModel, {
      expectedFingerprint: state.lastModel.fingerprint
    });
    if (diffResult.action === "none") {
      state.held = null;
      state.lastModel = nextModel;
      staging.prune(2);
      onEvent({ type: "unchanged", changedFiles });
      return { action: "none" };
    }
    if (diffResult.action === "held") {
      return holdChange(diffResult.reasons);
    }

    const plan = planPatchOperations(diffResult.patches, { docId: state.activeDocId });
    if (!plan.ok) {
      return holdChange([{ code: plan.reason, detail: plan.detail }]);
    }

    let useReview = review;
    if (useReview && diffResult.patches.length > 0 && !isReviewablePatchList(diffResult.patches)) {
      const detail = "this change cannot be proposed as WordCraft tracked changes (WordCraft does not track inserted tables, pictures, footnotes, equations, or links, so Reject would not remove them)";
      warn("Held review change: " + detail + ". No second window was opened.");
      onEvent({ type: "held", reasons: [{ code: "unreviewable" }], changedFiles });
      const choice = await askHeld({ reasons: [{ code: "unreviewable" }], detail, allowApply: true });
      if (closed) {
        staging.prune(2);
        return { action: "closed" };
      }
      if (choice === "reload") return doReload("explicit reload choice");
      if (choice !== "apply") {
        staging.prune(2);
        log("Holding change; preview still shows the previous revision.");
        return { action: "held", reasons: [{ code: "unreviewable" }] };
      }
      useReview = false;
      log("Applying change without review, as chosen.");
    }

    const prevModel = state.lastModel;
    const prevDocText = state.lastSyncedText;
    let patchMutatedDoc = false;
    const applyAgentPatch = async () => {
      const trackRes = await connection.client.execute(
        "review.trackChanges",
        { value: useReview },
        { doc: state.activeDocId, allowError: true }
      );
      if (trackRes.isError && useReview) {
        return { heldRevision: trackRes.text || "failed" };
      }
      if (diffResult.patches.length > 0) {
        const applied = await applyPatchOperations(connection.client, plan.operations);
        patchMutatedDoc = Boolean(applied.mutated);
        if (!applied.ok) {
          throw makeError(
            "Patch failed (" + applied.reason + (applied.detail ? ": " + applied.detail : "") + ")",
            "LIVE_PATCH_FAILED",
            { mutated: patchMutatedDoc }
          );
        }
      }
      return null;
    };
    try {
      const patchOutcome = await wc.withAuthor(connection.client, {
        docId: state.activeDocId,
        agentName: agentIdentity.isAgent ? agentIdentity.displayName : null,
        originalAuthor,
        supportsSetAuthor: !state.capabilities || state.capabilities.supportsSetAuthor !== false,
        onAuthorSet: writeAuthorRecovery,
        onSetAuthorFailed: clearAuthorRecovery,
        onAuthorRestored: clearAuthorRecovery,
        onRestoreFailed: () => {
          writeAuthorRecovery();
          warn("Warning: could not restore the WordCraft author after a staging edit; it will be restored on the next live session.");
        }
      }, applyAgentPatch);
      if (patchOutcome && patchOutcome.heldRevision) {
        return holdChange([{ code: "revision", detail: "WordCraft track changes unavailable: " + patchOutcome.heldRevision }]);
      }
    } catch (err) {
      patchMutatedDoc = Boolean(err && err.mutated) || patchMutatedDoc;
      if (isDisconnectError(err)) {
        staging.prune(2);
        handleWordcraftClosedMidSession(err.message);
        return { action: "closed" };
      }
      if (useReview && state.activeDocId !== null) {
        // Never leave Track Changes on after a failed proposal, and
        // recapture the baseline so the toggle's undo entries are not
        // later misread as a direct user edit.
        try {
          await connection.client.execute(
            "review.trackChanges",
            { value: false },
            { doc: state.activeDocId, allowError: true }
          );
        } catch (_) {
          void 0;
        }
      }
      if (state.activeDocId !== null) {
        // The preview is half-mutated while lastModel still describes the
        // previous revision. Mark desynced so no later save patches
        // against stale anchors, and reverting the source to the previous
        // revision cannot read as "no change" over a damaged preview.
        if (patchMutatedDoc) {
          state.previewDesynced = true;
          state.patchedSinceOpen = true;
        }
        try {
          const baseline = await captureDocumentBaseline(connection.client, state.activeDocId, state.capabilities);
          recordBaseline(baseline);
        } catch (_) {
          void 0;
        }
      }
      warn("Patching the preview in place failed: " + err.message + ". No second window was opened.");
      return holdChange([{ code: "verification-mismatch", detail: err.message }]);
    }

    state.patchedSinceOpen = true;
    state.lastModel = nextModel;
    state.docVersion += 1;
    state.patchCount += diffResult.patches.length;
    if (heldResync && state.held) {
      state.held = null;
      log("Held change resynced in the same window after hash/version validation.");
      onEvent({ type: "held-resynced", docId: state.activeDocId, changedFiles });
    }
    if (diffResult.needsFieldUpdate && !useReview) {
      const fieldRes = await connection.client.execute(
        "references.updateFields",
        { all: true },
        { doc: state.activeDocId, allowError: true }
      );
      if (fieldRes.isError) {
        warn("Preview patched, but updating TOC/fields failed: " + (fieldRes.text || "unknown error"));
      }
    }
    const baseline = await captureDocumentBaseline(connection.client, state.activeDocId, state.capabilities);
    recordBaseline(baseline);
    staging.prune(2);
    if (useReview && diffResult.patches.length > 0) {
      state.pendingReview = {
        prevModel,
        pendingModel: nextModel,
        prevDocText,
        nextDocText: baseline.text,
        formattingOnly: prevDocText !== null && baseline.text !== null && prevDocText === baseline.text,
        proposalCount: diffResult.patches.length,
        undoDepth: baseline.undoDepth,
        undoLabels: baseline.undoLabels,
        needsFieldUpdate: Boolean(diffResult.needsFieldUpdate)
      };
      log(
        "Proposed " + diffResult.patches.length + " tracked change" + (diffResult.patches.length === 1 ? "" : "s") +
        " in WordCraft. Accept or reject them in WordCraft: Review tab > Accept / Reject (or Accept All / Reject All), then save again."
      );
      onEvent({ type: "review", docId: state.activeDocId, patchCount: diffResult.patches.length, changedFiles });
      reportStatus();
      return { action: "review", docId: state.activeDocId, patchCount: diffResult.patches.length };
    }
    log("Patched preview in the same window (" + diffResult.patches.length + " change" + (diffResult.patches.length === 1 ? "" : "s") + ").");
    onEvent({ type: "patch", docId: state.activeDocId, patchCount: diffResult.patches.length, changedFiles });
    reportStatus();
    return { action: "patch", docId: state.activeDocId, patchCount: diffResult.patches.length };
  };

  const syncOnce = (changedFiles = []) => enqueueOperation(() => syncOnceInner(changedFiles));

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

  const watchedDirs = new Set();
  const addWatchers = () => {
    if (options.watch === false || closed) return;
    for (const dir of collectLiveWatchDirs(targetDir)) {
      if (watchedDirs.has(dir)) continue;
      watchedDirs.add(dir);
      const relDir = path.relative(targetDir, dir).replace(/\\/g, "/");
      try {
        const watcher = watchFn(dir, (_eventType, filename) => {
          if (closed) return;
          // A watched subdirectory deleted and recreated mid-session
          // needs a fresh watcher on the new inode.
          if (!relDir && filename && ["chapters", "gambar", "images", "presets", "locales"].includes(String(filename))) {
            const subPath = path.join(targetDir, String(filename));
            if (watchedDirs.has(subPath) && !fs.existsSync(subPath)) {
              watchedDirs.delete(subPath);
            }
          }
          // Directories created mid-session (chapters/, images/) get
          // their own watcher as soon as they appear.
          addWatchers();
          if (filename) {
            const nameStr = Buffer.isBuffer(filename) ? filename.toString("utf8") : String(filename);
            const relFile = relDir ? relDir + "/" + nameStr : nameStr;
            if (!relDir && ["chapters", "gambar", "images", "presets", "locales"].includes(nameStr)) {
              scheduler.trigger(relFile + "/*", { bypassFilter: true });
            } else {
              scheduler.trigger(relFile);
            }
          } else if (relDir) {
            scheduler.trigger(relDir + "/*", { bypassFilter: true });
          }
        });
        if (watcher && typeof watcher.on === "function") {
          watcher.on("error", (err) => {
            watchedDirs.delete(dir);
            warn("Watch error on " + dir + ": " + err.message);
          });
        }
        if (watcher) watchers.push(watcher);
      } catch (err) {
        watchedDirs.delete(dir);
        warn("Watch error on " + dir + ": " + err.message);
      }
    }
  };
  if (options.watch !== false) {
    addWatchers();
    if (collectLiveWatchDirs(targetDir).length > 0 && watchers.length === 0) {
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
  if (agentIdentity.isAgent) {
    log("Staging edits are attributed to " + agentIdentity.displayName + "; final metadata stays clean.");
  }
  reportStatus();
  notifySessionEvent({ enabled: notifyEnabled, event: "started", env: options.env || process.env, platform: options.platform, execFileFn: options.notifyExecFileFn });
  if (review) {
    log("Review mode: each save is proposed as native WordCraft tracked changes. Accept or reject them in WordCraft (Review tab), then save again.");
  } else if (!reloadOnly) {
    log("Saves patch the same WordCraft window in place. Tip: `nyerast live --review` proposes each save as WordCraft tracked changes you can accept or reject.");
  }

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
    isReview: () => review,
    getAgentIdentity: () => Object.assign({}, agentIdentity),
    getHeldState: () => (state.held ? Object.assign({}, state.held) : null),
    getDocVersion: () => state.docVersion,
    getPatchCount: () => state.patchCount,
    getStartedAt: () => state.startedAt,
    scaffoldCreated: scaffoldCreated.slice(),
    // Final deliverables are built from Markdown while the preview
    // window stays open; closing remains the user's decision.
    buildFinal: async (buildOpts = {}) => {
      if (closed) throw makeError("Live session is closed.", "LIVE_CLOSED");
      if (state.finalBuildInFlight) throw makeError("A final build is already running.", "LIVE_BUILD_IN_FLIGHT");
      state.finalBuildInFlight = true;
      try {
      const finalFn = options.buildFinalFn || (async () => {
        const docx = await buildDocxAsync(targetDir, {
          cwd: targetDir,
          skipPageNumbers: false,
          silent: true,
          timeoutMs: options.buildTimeoutMs
        });
        const pdf = buildOpts.docxOnly ? null : await buildPdfAsync(targetDir, {
          cwd: targetDir,
          timeoutMs: options.buildTimeoutMs
        });
        return { docx, pdf };
      });
      const result = await finalFn(targetDir, buildOpts);
      // Final metadata never carries the agent name; Track Changes
      // attribution in the staging preview is a separate contract.
      try {
        const docxPath = result && result.docx && result.docx.outputPath;
        if (docxPath && agentIdentity.isAgent && fs.existsSync(docxPath)) {
          const cleaned = identity.cleanDocxMetadata(fs.readFileSync(docxPath), {
            agentNames: [agentIdentity.name, agentIdentity.displayName],
            userName: originalAuthor
          });
          if (cleaned.changed) {
            const tmpPath = docxPath + ".nyerast-tmp-" + process.pid;
            fs.writeFileSync(tmpPath, cleaned.buffer);
            fs.renameSync(tmpPath, docxPath);
          }
        }
      } catch (err) {
        warn("Warning: could not clean agent name from final DOCX metadata: " +
          (err && err.message ? err.message : String(err)));
      }
      if (!closed) {
        log("Final build finished; the preview window stays open. Press Ctrl+C when you are done.");
        onEvent({ type: "final-build", result });
      reportStatus();
      }
      return result;
      } finally {
        state.finalBuildInFlight = false;
      }
    },
    hasPendingReview: () => Boolean(state.pendingReview),
    // Native Accept All / Reject All over this session's own control
    // connection; never a second connection or a custom approval UI.
    acceptReview: () => resolveReview("accepted"),
    rejectReview: () => resolveReview("rejected"),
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
      review: parsed.review,
      pageNumbers: parsed.pageNumbers,
      debounceMs: parsed.debounceMs,
      port: parsed.port,
      connect: parsed.connect,
      agent: parsed.agent,
      notify: parsed.notify,
      statusStream: options.statusStream || process.stderr,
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
  formatSessionDuration,
  formatSessionStatus,
  shouldUseAnsi,
  createStatusReporter,
  notifySessionEvent,
  parseEndpoint,
  parseLiveCliArgs,
  shouldIgnoreLiveWatchPath,
  collectLiveWatchDirs,
  ensureLiveProjectScaffold,
  hashDocumentText,
  createSingleFlightScheduler,
  getDefaultStateFile,
  readInstanceState,
  writeInstanceState,
  clearInstanceState,
  isProcessAlive,
  getDefaultSessionLockFile,
  readSessionLock,
  acquireSessionLock,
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
  buildParaPropCommands,
  isReviewablePatch,
  isReviewablePatchList,
  describeHeldReasons,
  promptHeldChoice,
  parseRevisionCount,
  planPatchOperations,
  applyPatchOperations,
  isTrackedStagingDoc,
  stripWindowsExtendedPrefix,
  canonicalComparePath,
  closeTrackedStagingDoc,
  hasOpenUserDocuments,
  buildRescueCopyPath,
  detectDirectUserEdits,
  classifyReviewResolution,
  captureDocumentBaseline,
  startLiveSession,
  runLiveCli
};
