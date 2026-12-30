"use strict";

// Agent identity for live staging edits.
//
// Identity is honest by construction: an explicit name is trusted, a
// heuristic guess is labeled as guessed, and the fallback is the user
// themself. The resolved name is used only to attribute staging edits
// (WordCraft Track Changes author); final document metadata is cleaned
// separately so the deliverable never carries the agent's name unless
// the user put it there.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const zlib = require("zlib");
const { crc32, openZip } = require("./docx-diff");

const MAX_NAME_CHARS = 80;

// Environment markers left by known agent hosts. Presence only ever
// produces a labeled guess; an explicit name always wins.
const HEURISTIC_MARKERS = [
  { keys: ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE"], name: "Claude Code" },
  { keys: ["CODEX_HOME", "CODEX_SANDBOX", "OPENAI_CODEX"], name: "Codex" },
  { keys: ["CURSOR_TRACE_ID", "CURSOR_SESSION_ID"], name: "Cursor" },
  { keys: ["OPENCODE", "OPENCODE_SESSION_ID"], name: "OpenCode" },
  { keys: ["ANTIGRAVITY_AGENT", "ANTIGRAVITY_SESSION_ID"], name: "Antigravity" },
  { keys: ["GEMINI_CLI", "GEMINI_SESSION_ID"], name: "Gemini CLI" },
  { keys: ["COPILOT_AGENT", "GITHUB_COPILOT"], name: "GitHub Copilot" },
  { keys: ["AIDER_MODEL", "AIDER_SESSION"], name: "Aider" },
  { keys: ["KIRO_SESSION_ID", "KIRO_AGENT"], name: "Kiro" },
  { keys: ["GROK_AGENT", "GROK_SESSION_ID"], name: "Grok" }
];

function sanitizeName(raw) {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME_CHARS)
    .trim();
  return cleaned || null;
}

function readConfigAlias(options = {}) {
  const env = options.env || process.env;
  const fromEnv = sanitizeName(env.NYERAST_AGENT_ALIAS);
  if (fromEnv) return fromEnv;
  const configPath = options.configPath || env.NYERAST_CONFIG || null;
  const configHome = env.XDG_CONFIG_HOME ||
    (process.platform === "win32" && env.APPDATA ? env.APPDATA : path.join(os.homedir(), ".config"));
  const candidates = configPath
    ? [configPath]
    : [
        path.join(configHome, "nyerast", "config.json"),
        path.join(os.homedir(), ".nyerast.json")
      ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).size > 65536) continue;
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
      const alias = sanitizeName(parsed && (parsed.agentAlias || parsed.agent_alias));
      if (alias) return alias;
    } catch (_) {
      void 0;
    }
  }
  return null;
}

function guessFromEnvironment(env) {
  for (const marker of HEURISTIC_MARKERS) {
    if (marker.keys.some((key) => {
      if (env[key] === undefined) return false;
      const value = String(env[key]).trim().toLowerCase();
      return value !== "" && value !== "0" && value !== "false" && value !== "no" && value !== "off";
    })) {
      return marker.name;
    }
  }
  return null;
}

function resolveUserName(options = {}) {
  const explicit = sanitizeName(options.userName);
  if (explicit) return explicit;
  if (typeof options.gitUserNameFn === "function") {
    const fromFn = sanitizeName(options.gitUserNameFn());
    if (fromFn) return fromFn;
  } else if (options.gitUserName !== undefined) {
    const given = sanitizeName(options.gitUserName);
    if (given) return given;
  } else {
    try {
      const res = spawnSync("git", ["config", "--get", "user.name"], {
        cwd: options.cwd || undefined,
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"]
      });
      if (res && !res.error && res.status === 0) {
        const fromGit = sanitizeName(res.stdout);
        if (fromGit) return fromGit;
      }
    } catch (_) {
      void 0;
    }
  }
  if (options.osUsername !== undefined) {
    const given = sanitizeName(options.osUsername);
    if (given) return given;
  }
  try {
    const info = os.userInfo();
    const fromOs = sanitizeName(info && info.username);
    if (fromOs) return fromOs;
  } catch (_) {
    void 0;
  }
  return "Author";
}

// Precedence: --agent / MCP client name > NYERAST_AGENT > explicit config
// alias > environment heuristic (labeled guessed) > the user themself.
function resolveAgentIdentity(options = {}) {
  const env = options.env || process.env;
  const userName = resolveUserName(options);
  const tiers = [
    { name: sanitizeName(options.agentFlag), source: "flag" },
    { name: sanitizeName(options.mcpClientName), source: "mcp-client" },
    { name: sanitizeName(env.NYERAST_AGENT), source: "env" },
    { name: sanitizeName(options.configAlias) || readConfigAlias(options), source: "config-alias" }
  ];
  for (const tier of tiers) {
    if (tier.name) {
      return {
        name: tier.name,
        displayName: tier.name,
        source: tier.source,
        guessed: false,
        isAgent: tier.name !== userName,
        userName
      };
    }
  }
  const guessed = guessFromEnvironment(env);
  if (guessed) {
    return {
      name: guessed,
      displayName: guessed + " (guessed)",
      source: "heuristic",
      guessed: true,
      isAgent: guessed !== userName,
      userName
    };
  }
  return {
    name: userName,
    displayName: userName,
    source: "user",
    guessed: false,
    isAgent: false,
    userName
  };
}

function escapeXmlText(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Rewrite a DOCX zip with one entry replaced. Stored entries only; the
// package stays valid OOXML and no dependency is needed.
function rewriteZipEntry(buffer, entryName, replacement) {
  const zip = openZip(buffer);
  if (zip.names().length > 65535) return null;
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const name of zip.names()) {
    const data = name === entryName ? replacement : zip.read(name);
    const compressed = zlib.deflateRawSync(data);
    const stored = compressed.length < data.length ? compressed : data;
    const method = stored === compressed ? 8 : 0;
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, stored);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + stored.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length / 2, 8);
  end.writeUInt16LE(centrals.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

// Final metadata contract: creator/lastModifiedBy in docProps/core.xml
// never carry the agent's name. Track Changes authors in
// word/document.xml are a separate contract and are left untouched, so
// review attribution survives while the deliverable metadata is clean.
function cleanDocxMetadata(buffer, options = {}) {
  const agentNames = (options.agentNames || [])
    .map((name) => sanitizeName(name))
    .filter(Boolean);
  if (agentNames.length === 0) return { buffer, changed: false };
  const replacementName = sanitizeName(options.userName) || "";
  let zip;
  try {
    zip = openZip(buffer);
  } catch (_) {
    return { buffer, changed: false };
  }
  if (!zip.has("docProps/core.xml")) return { buffer, changed: false };
  let core = zip.read("docProps/core.xml").toString("utf8");
  let changed = false;
  for (const tag of ["dc:creator", "cp:lastModifiedBy"]) {
    const pattern = new RegExp("(<" + tag + "(?:\\s[^>]*)?>)([\\s\\S]*?)(</" + tag + ">)", "g");
    core = core.replace(pattern, (match, open, value, close) => {
      const decoded = value
        .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&apos;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&")
        .trim();
      if (!agentNames.includes(decoded)) return match;
      changed = true;
      return open + escapeXmlText(replacementName) + close;
    });
  }
  if (!changed) return { buffer, changed: false };
  const rewritten = rewriteZipEntry(buffer, "docProps/core.xml", Buffer.from(core, "utf8"));
  if (!rewritten) return { buffer, changed: false };
  return { buffer: rewritten, changed: true };
}


module.exports = {
  MAX_NAME_CHARS,
  HEURISTIC_MARKERS,
  sanitizeName,
  readConfigAlias,
  guessFromEnvironment,
  resolveUserName,
  resolveAgentIdentity,
  cleanDocxMetadata
};
