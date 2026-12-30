"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const PACKAGE_ROOT = path.join(__dirname, "..");
const LEGACY_COMPAT_OUTPUTS = ["Laporan.pdf", "Laporan.docx", "Laporan.html"];
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const OUTPUT_LIMIT = 256 * 1024;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const DEFAULT_RENAME_ATTEMPTS = 5;
const DEFAULT_RENAME_DELAY_MS = 40;
const PROTECTED_SOURCE_EXTENSIONS = new Set([
  ".md", ".markdown", ".mdown", ".mkd", ".mdx",
  ".yml", ".yaml", ".bib", ".typ", ".lua", ".csl",
  ".tex", ".json", ".toml", ".js", ".cjs", ".mjs",
  ".ts", ".py", ".sh", ".ps1", ".pdf",
  ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp"
]);
const PROTECTED_PROJECT_FILES = new Set([
  "reference.docx", "metadata.yml", "metadata.yaml", "cover.md",
  "references.bib", "template.typ", "docx.lua", "apa.csl",
  "ieee.csl", "logo.jpg", "logo.png"
]);
const PROTECTED_PROJECT_DIRS = new Set([
  "chapters", "presets", "locales", "gambar", "images"
]);

function getPythonCommand() {
  const candidates = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  for (const cmd of candidates) {
    const check = spawnSync(cmd, ["--version"], { stdio: "ignore", windowsHide: true });
    if (!check.error && check.status === 0) {
      return cmd;
    }
  }
  return candidates[0];
}

function getImageMagickCommand() {
  const candidates = process.platform === "win32" ? ["magick"] : ["magick", "convert"];
  for (const cmd of candidates) {
    const check = spawnSync(cmd, ["-version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    if (!check.error && check.status === 0 && /ImageMagick/i.test(check.stdout || "")) {
      return cmd;
    }
  }
  return null;
}

const TOOL_LABELS = { typst: "Typst 0.14+ (0.15+ recommended)", pandoc: "Pandoc 3.7+", python: "Python 3" };

function toolchainGuidance(missing, platform = process.platform) {
  const tools = [...new Set(missing)];
  const names = tools.map((tool) => TOOL_LABELS[tool] || tool).join(", ");
  const lines = ["Missing required tool" + (tools.length > 1 ? "s" : "") + ": " + names + "."];
  const wantsTypst = tools.includes("typst");
  const wantsPandoc = tools.includes("pandoc");
  const wantsPython = tools.includes("python");
  if (platform === "darwin") {
    const pkgs = [wantsTypst && "typst", wantsPandoc && "pandoc", wantsPython && "python"].filter(Boolean);
    if (pkgs.length) lines.push("Install with Homebrew: brew install " + pkgs.join(" "));
  } else if (platform === "win32") {
    if (wantsTypst) lines.push("Install Typst: winget install --id Typst.Typst");
    if (wantsPandoc) lines.push("Install Pandoc: winget install --source winget --exact --id JohnMacFarlane.Pandoc");
    if (wantsPython) lines.push("Install Python 3: https://www.python.org/downloads/");
  } else {
    if (wantsTypst) lines.push("Install Typst 0.14+ from the official releases: https://github.com/typst/typst/releases");
    if (wantsPandoc) lines.push("Install Pandoc 3.7+ from https://pandoc.org/installing.html (distribution packages may be older; check `pandoc --version`).");
    if (wantsPython) lines.push("Install Python 3 with your distribution package manager.");
  }
  lines.push("Or skip local setup: `nyerast build --docker` or `nyerast setup --nix`, then `nyerast doctor` to re-check.");
  return lines.join("\n");
}

function commandAvailable(cmd) {
  const check = spawnSync(cmd, ["--version"], { stdio: "ignore", windowsHide: true });
  return !check.error && check.status === 0;
}

function findMissingTools(format) {
  const required = format === "pdf" ? ["pandoc", "typst"] : format === "docx" ? ["pandoc", "python"] : ["pandoc", "typst", "python"];
  return required.filter((tool) => {
    if (tool === "python") return !commandAvailable(getPythonCommand());
    return !commandAvailable(tool);
  });
}

function assertToolchain(format, options = {}) {
  const missing = Array.isArray(options.missingTools) ? options.missingTools : findMissingTools(format);
  if (missing.length > 0) {
    throw new Error(toolchainGuidance(missing, options.platform || process.platform));
  }
}

function missingToolForCommand(cmd) {
  if (cmd === "typst" || cmd === "pandoc") return cmd;
  if (/^python3?$/.test(String(cmd))) return "python";
  return null;
}

function resolveTargetDir(inputArg, cwd = process.cwd()) {
  if (inputArg) {
    return path.resolve(cwd, inputArg);
  }
  const resolvedCwd = path.resolve(cwd);
  if (fs.existsSync(path.join(resolvedCwd, "metadata.yml")) && fs.existsSync(path.join(resolvedCwd, "chapters"))) {
    return resolvedCwd;
  }
  const defaultTemplate = path.join(PACKAGE_ROOT, "templates/default");
  if (
    resolvedCwd === path.resolve(PACKAGE_ROOT) &&
    fs.existsSync(path.join(defaultTemplate, "metadata.yml")) &&
    fs.existsSync(path.join(defaultTemplate, "chapters"))
  ) {
    return defaultTemplate;
  }
  return resolvedCwd;
}

function stripInlineYamlComment(raw) {
  let inSingle = false;
  let inDouble = false;
  let result = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      result += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      result += ch;
      continue;
    }
    if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      break;
    }
    result += ch;
  }
  return result.trim().replace(/^["']|["']$/g, "").trim();
}

const WINDOWS_RESERVED_NAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9"
]);

function isSafePresetId(presetId) {
  return typeof presetId === "string" && /^[a-zA-Z0-9_-]+$/.test(presetId);
}

function hasYamlKey(keyPattern, filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return false;
  }
  const content = fs.readFileSync(filePath, "utf8").replace(/\r/g, "");
  const matcher = new RegExp("^(?:" + keyPattern + "):\\s*");
  return content.split("\n").some((line) => matcher.test(line));
}

function sanitizeOutputName(rawName) {
  const trimmed = String(rawName == null ? "" : rawName).trim();
  if (!trimmed || /[\x00-\x1f\x7f/\\:<>\"|?*&^%]/.test(trimmed) || trimmed.includes("..")) {
    throw new Error("Invalid output_name: must be a safe filename without path separators, '..', shell/Windows-illegal characters, or control characters.");
  }
  const stem = trimmed.replace(/\.(pdf|docx)$/i, "").trim();
  if (
    !stem ||
    stem === "." ||
    stem === ".." ||
    stem.startsWith(".") ||
    stem.startsWith("-") ||
    stem.endsWith(".") ||
    /[\x00-\x1f\x7f/\\:<>\"|?*&^%]/.test(stem) ||
    stem.includes("..") ||
    WINDOWS_RESERVED_NAMES.has(stem.split(".")[0].toLowerCase())
  ) {
    throw new Error("Invalid output_name: stem must not be empty, reserved, start with '.' or '-', or end with '.'.");
  }
  return stem;
}

function resolveOutputName(targetDir) {
  const metaFile = path.join(targetDir, "metadata.yml");
  if (!hasYamlKey("output_name", metaFile)) {
    return "Document";
  }
  return sanitizeOutputName(extractYamlScalar("output_name", metaFile));
}

function resolveBoolSetting(primaryKey, legacyKey, metaFile, presetFile) {
  const parseBool = (val) => ["true", "1", "yes"].includes(String(val).trim().toLowerCase());
  if (hasYamlKey(primaryKey, metaFile)) {
    return parseBool(extractYamlScalar(primaryKey, metaFile));
  }
  if (hasYamlKey(legacyKey, metaFile)) {
    return parseBool(extractYamlScalar(legacyKey, metaFile));
  }
  if (presetFile && hasYamlKey(primaryKey, presetFile)) {
    return parseBool(extractYamlScalar(primaryKey, presetFile));
  }
  if (presetFile && hasYamlKey(legacyKey, presetFile)) {
    return parseBool(extractYamlScalar(legacyKey, presetFile));
  }
  return false;
}

function extractYamlScalar(keyPattern, filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return "";
  }
  const content = fs.readFileSync(filePath, "utf8").replace(/\r/g, "");
  const matcher = new RegExp("^(?:" + keyPattern + "):\\s*(.*)$");
  for (const rawLine of content.split("\n")) {
    const match = rawLine.match(matcher);
    if (match) {
      return stripInlineYamlComment(match[1]);
    }
  }
  return "";
}

function naturalCompare(a, b) {
  const partsA = String(a).split(/(\d+)/);
  const partsB = String(b).split(/(\d+)/);
  const maxLen = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < maxLen; i++) {
    const segA = partsA[i] || "";
    const segB = partsB[i] || "";
    if (segA === segB) continue;
    const numA = /^\d+$/.test(segA);
    const numB = /^\d+$/.test(segB);
    if (numA && numB) {
      const diff = Number(segA) - Number(segB);
      if (diff !== 0) return diff;
    }
    if (segA < segB) return -1;
    if (segA > segB) return 1;
  }
  return 0;
}

function collectInputFiles(sourceDir, docType) {
  const chaptersDir = path.join(sourceDir, "chapters");
  if (!fs.existsSync(chaptersDir)) {
    throw new Error("Directory chapters/ not found in " + sourceDir + ". Create a project first: `nyerast init <dir>`.");
  }
  assertNoSymlinkPath(chaptersDir, "chapters");
  if (!fs.statSync(chaptersDir).isDirectory()) {
    throw new Error("Directory chapters/ not found in " + sourceDir + ". Create a project first: `nyerast init <dir>`.");
  }
  const chapters = fs.readdirSync(chaptersDir)
    .filter((name) => name.endsWith(".md") && name !== "cover.md")
    .sort(naturalCompare)
    .map((name) => path.join(chaptersDir, name));
  if (chapters.length === 0) {
    throw new Error("No markdown chapter files found in chapters/");
  }
  if (docType === "journal") {
    return chapters;
  }
  const coverPath = path.join(sourceDir, "cover.md");
  return fs.existsSync(coverPath) ? [coverPath, ...chapters] : chapters;
}

function getFallbackDirs(targetDir) {
  return [
    targetDir,
    path.join(PACKAGE_ROOT, "templates/default"),
    PACKAGE_ROOT,
    path.join(os.homedir(), ".agents/skills/nyerast/resources"),
    path.join(os.homedir(), ".agents/skills/nyerast")
  ];
}

function assertOutputNotSymlink(filePath) {
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      throw new Error("Refusing to overwrite symbolic link output path: " + filePath);
    }
  } catch (err) {
    if (err && err.code !== "ENOENT") throw err;
  }
}

function assertTargetDirExists(targetDir) {
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    throw new Error("Document directory not found: " + targetDir);
  }
}

function copyWritableFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    const st = fs.lstatSync(dest);
    if (st.isSymbolicLink() || st.isFile()) {
      fs.unlinkSync(dest);
    }
  } catch (err) {
    if (err && err.code !== "ENOENT") throw err;
  }
  fs.copyFileSync(src, dest);
  try {
    fs.chmodSync(dest, 0o644);
  } catch (_) {
    return;
  }
}

function copyWritableTree(srcDir, destDir, rejectSymlinks) {
  if (rejectSymlinks) {
    assertNoSymlinkPath(srcDir, srcDir);
  }
  fs.mkdirSync(destDir, { recursive: true });
  try {
    fs.chmodSync(destDir, 0o755);
  } catch (_) {
    void 0;
  }
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isSymbolicLink()) {
      if (rejectSymlinks) {
        throw new Error("Refusing to stage symbolic link in workspace: " + srcPath);
      }
      const stat = fs.statSync(srcPath);
      if (stat.isDirectory()) {
        copyWritableTree(srcPath, destPath, false);
      } else if (stat.isFile()) {
        copyWritableFile(srcPath, destPath);
      }
      continue;
    }
    if (entry.isDirectory()) {
      copyWritableTree(srcPath, destPath, rejectSymlinks);
    } else if (entry.isFile()) {
      copyWritableFile(srcPath, destPath);
    }
  }
}

function copyAsset(asset, destDir, fallbackDirs, targetDir) {
  const destPath = path.join(destDir, asset);
  const resolvedTarget = targetDir ? path.resolve(targetDir) : null;
  if (asset === "presets" || asset === "locales") {
    let copiedAny = false;
    for (let i = fallbackDirs.length - 1; i >= 0; i--) {
      const base = fallbackDirs[i];
      const src = path.join(base, asset);
      if (!fs.existsSync(src)) continue;
      const isTarget = Boolean(resolvedTarget && path.resolve(base) === resolvedTarget);
      copyWritableTree(src, destPath, isTarget);
      copiedAny = true;
    }
    return copiedAny;
  }

  for (const base of fallbackDirs) {
    const src = path.join(base, asset);
    if (!fs.existsSync(src)) continue;
    const isTarget = Boolean(resolvedTarget && path.resolve(base) === resolvedTarget);
    if (isTarget) {
      assertNoSymlinkPath(src, asset);
    }
    if (fs.statSync(src).isDirectory()) {
      copyWritableTree(src, destPath, isTarget);
    } else {
      copyWritableFile(src, destPath);
    }
    return true;
  }
  return false;
}

function assertNoSymlinkPath(filePath, label) {
  if (fs.lstatSync(filePath).isSymbolicLink()) {
    throw new Error("Refusing to read symbolic link in workspace: " + (label || filePath));
  }
}

function copyTreeRejectSymlinks(srcDir, destDir) {
  copyWritableTree(srcDir, destDir, true);
}

function dimToTwips(rawVal, fallback) {
  if (!rawVal) return fallback;
  const match = String(rawVal).trim().match(/^([0-9]+(?:\.[0-9]+)?)\s*([a-zA-Z]+)$/);
  if (!match) return fallback;
  const num = Number(match[1]);
  if (!Number.isFinite(num)) return fallback;
  const unit = match[2].toLowerCase();
  if (unit === "cm") return Math.floor(num * 566.929133858 + 0.5);
  if (unit === "mm") return Math.floor(num * 56.6929133858 + 0.5);
  if (unit === "in") return Math.floor(num * 1440 + 0.5);
  if (unit === "pt") return Math.floor(num * 20 + 0.5);
  return fallback;
}

function resolveMarginTwips(metaFile, activePresetFile) {
  let defaults = { top: 1134, right: 1417, bottom: 1701, left: 1417 };
  const mPreset = extractYamlScalar("margin_preset", metaFile) || (activePresetFile ? extractYamlScalar("margin_preset", activePresetFile) : "");
  if (mPreset === "skripsi-4433" || mPreset === "4-4-3-3") {
    defaults = { top: 2268, right: 1701, bottom: 1701, left: 2268 };
  }
  const pick = (key, fallback) => {
    const raw = extractYamlScalar(key, metaFile) || (activePresetFile ? extractYamlScalar(key, activePresetFile) : "");
    return dimToTwips(raw, fallback);
  };
  return {
    top: pick("margin_top", defaults.top),
    right: pick("margin_right", defaults.right),
    bottom: pick("margin_bottom", defaults.bottom),
    left: pick("margin_left", defaults.left)
  };
}

function findTrustedScriptPath(relPath) {
  const trustedBases = [
    PACKAGE_ROOT,
    path.join(PACKAGE_ROOT, ".agents/skills/nyerast")
  ];
  for (const base of trustedBases) {
    const candidate = path.join(base, relPath);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function cleanupTempDir(tmpDir) {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (_) {
    return;
  }
}

function findAssetPath(asset, fallbackDirs) {
  for (const base of fallbackDirs) {
    const candidate = path.join(base, asset);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function flattenPngAlpha(dirPath) {
  const imCmd = getImageMagickCommand();
  if (!imCmd || !fs.existsSync(dirPath)) return;
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && /\.png$/i.test(entry.name)) {
        spawnSync(imCmd, [fullPath, "-alpha", "off", fullPath], {
          stdio: "ignore",
          windowsHide: true
        });
      }
    }
  }
}

function resolveLocaleFile(baseDir, rawLang) {
  const normalized = String(rawLang || "en").trim().toLowerCase().split(/[-_]/)[0] || "en";
  if (/^[a-z]{2,8}$/.test(normalized)) {
    const candidate = path.join(baseDir, "locales", "doc", normalized + ".yml");
    if (fs.existsSync(candidate)) {
      return { lang: normalized, localeFile: candidate };
    }
  }
  const fallback = path.join(baseDir, "locales", "doc", "en.yml");
  if (fs.existsSync(fallback)) {
    return { lang: "en", localeFile: fallback };
  }
  return { lang: "en", localeFile: null };
}

function resolveDocumentSettings(tmpDir) {
  const metaFile = path.join(tmpDir, "metadata.yml");
  const rawPresetName = extractYamlScalar("preset|margin_preset", metaFile);
  const normalizedPreset = rawPresetName ? rawPresetName.replace(/\.ya?ml$/i, "") : "";
  if (normalizedPreset && !isSafePresetId(normalizedPreset)) {
    throw new Error("Invalid preset name in metadata.yml: must contain only letters, digits, hyphens, or underscores.");
  }
  const presetName = normalizedPreset;
  const presetPath = presetName ? path.join(tmpDir, "presets", presetName + ".yml") : null;
  const standardPresetPath = path.join(tmpDir, "presets", "standard.yml");
  const presetArgs = [];
  let activePresetFile = null;
  if (presetPath && fs.existsSync(presetPath)) {
    presetArgs.push("--metadata-file=" + presetPath);
    activePresetFile = presetPath;
  } else if (fs.existsSync(standardPresetPath)) {
    presetArgs.push("--metadata-file=" + standardPresetPath);
    activePresetFile = standardPresetPath;
  }

  let rawLang = extractYamlScalar("lang", metaFile);
  if (!rawLang && activePresetFile) {
    rawLang = extractYamlScalar("lang", activePresetFile);
  }
  const { lang, localeFile } = resolveLocaleFile(tmpDir, rawLang || "en");
  const localeArgs = localeFile ? ["--metadata-file=" + localeFile] : [];

  let docType = extractYamlScalar("doc_type", metaFile);
  if (!docType && activePresetFile) {
    docType = extractYamlScalar("doc_type", activePresetFile);
  }

  let requestedCsl = extractYamlScalar("csl|citation_style", metaFile);
  if (!requestedCsl && activePresetFile) {
    requestedCsl = extractYamlScalar("csl|citation_style", activePresetFile);
  }
  const cslFile = requestedCsl === "ieee" || requestedCsl === "ieee.csl" ? "ieee.csl" : "apa.csl";
  const topLevelDivision = docType === "journal" ? "section" : "chapter";

  let referenceSectionTitle = extractYamlScalar("reference-section-title|reference_section_title", metaFile);
  if (!referenceSectionTitle && activePresetFile) {
    referenceSectionTitle = extractYamlScalar("reference-section-title|reference_section_title", activePresetFile);
  }
  if (!referenceSectionTitle && localeFile) {
    referenceSectionTitle = extractYamlScalar("reference_section_title", localeFile);
  }
  if (!referenceSectionTitle) {
    referenceSectionTitle = lang === "id" ? "DAFTAR PUSTAKA" : "REFERENCES";
  }

  let hasExplicitChapterPrefix = false;
  let chapterPrefixValue = "";
  if (hasYamlKey("heading_chapter_prefix", metaFile)) {
    hasExplicitChapterPrefix = true;
    chapterPrefixValue = extractYamlScalar("heading_chapter_prefix", metaFile);
  } else if (activePresetFile && hasYamlKey("heading_chapter_prefix", activePresetFile)) {
    hasExplicitChapterPrefix = true;
    chapterPrefixValue = extractYamlScalar("heading_chapter_prefix", activePresetFile);
  }

  const showListOfFigures = resolveBoolSetting("list_of_figures", "daftar_gambar", metaFile, activePresetFile);
  const showListOfTables = resolveBoolSetting("list_of_tables", "daftar_tabel", metaFile, activePresetFile);
  const margins = resolveMarginTwips(metaFile, activePresetFile);
  const outputName = resolveOutputName(tmpDir);

  return {
    presetName,
    presetArgs,
    lang,
    localeFile,
    localeArgs,
    docType,
    cslFile,
    topLevelDivision,
    referenceSectionTitle,
    hasExplicitChapterPrefix,
    chapterPrefixValue,
    showListOfFigures,
    showListOfTables,
    margins,
    outputName
  };
}

function prepareWorkspace(targetDir, tmpDir, mode) {
  const fallbackDirs = getFallbackDirs(targetDir);
  const sharedAssets = [
    "cover.md",
    "logo.jpg",
    "metadata.yml",
    "references.bib",
    "apa.csl",
    "ieee.csl",
    "presets",
    "locales"
  ];
  const modeAssets = mode === "pdf"
    ? ["template.typ"]
    : ["reference.docx", "docx.lua"];

  for (const authorFile of ["cover.md", "metadata.yml", "references.bib", "logo.jpg"]) {
    const localAuthorPath = path.join(targetDir, authorFile);
    if (fs.existsSync(localAuthorPath)) {
      assertNoSymlinkPath(localAuthorPath, authorFile);
    }
  }

  for (const asset of [...sharedAssets, ...modeAssets]) {
    copyAsset(asset, tmpDir, fallbackDirs, targetDir);
  }

  const settings = resolveDocumentSettings(tmpDir);
  const sourceInputs = collectInputFiles(targetDir, settings.docType);
  const stagedInputs = [];
  for (const filePath of sourceInputs) {
    assertNoSymlinkPath(filePath, path.basename(filePath));
    const fileName = path.basename(filePath);
    const dest = path.join(tmpDir, fileName);
    if (fileName !== "cover.md" || !fs.existsSync(dest)) {
      fs.copyFileSync(filePath, dest);
    }
    stagedInputs.push(dest);
  }
  if (settings.docType !== "journal") {
    const coverInTmp = path.join(tmpDir, "cover.md");
    if (fs.existsSync(coverInTmp) && !stagedInputs.includes(coverInTmp)) {
      stagedInputs.unshift(coverInTmp);
    }
  }

  for (const imgDirName of ["gambar", "images"]) {
    const imgSrc = path.join(targetDir, imgDirName);
    if (fs.existsSync(imgSrc)) {
      const imgDest = path.join(tmpDir, imgDirName);
      copyTreeRejectSymlinks(imgSrc, imgDest);
      if (mode === "pdf") {
        flattenPngAlpha(imgDest);
      }
    }
  }

  return { settings, stagedInputs, fallbackDirs };
}

function parseExtraCiteprocOpts() {
  const raw = (process.env.CITEPROC_OPTS || "").trim();
  if (!raw) return [];
  return raw.split(/\s+/).filter(Boolean);
}

function buildPdfArgs(stagedInputs, settings, reportPath) {
  const prefixArgs = settings.hasExplicitChapterPrefix
    ? [
        "--metadata=has_explicit_chapter_prefix=true",
        "--metadata=resolved_chapter_prefix=" + settings.chapterPrefixValue
      ]
    : [];
  return [
    ...stagedInputs,
    "--template=template.typ",
    ...settings.localeArgs,
    ...settings.presetArgs,
    "--metadata-file=metadata.yml",
    ...parseExtraCiteprocOpts(),
    "--citeproc",
    "--bibliography=references.bib",
    "--csl=" + settings.cslFile,
    "--metadata=reference-section-title=" + settings.referenceSectionTitle,
    "--metadata=resolved_list_of_figures=" + (settings.showListOfFigures ? "true" : "false"),
    "--metadata=resolved_list_of_tables=" + (settings.showListOfTables ? "true" : "false"),
    ...prefixArgs,
    "--top-level-division=" + settings.topLevelDivision,
    "--pdf-engine=typst",
    "--no-highlight",
    "-o",
    reportPath
  ];
}

function buildDocxArgs(stagedInputs, settings, tmpDocxPath) {
  return [
    ...stagedInputs,
    ...settings.localeArgs,
    ...settings.presetArgs,
    "--metadata-file=metadata.yml",
    "--citeproc",
    "--bibliography=references.bib",
    "--csl=" + settings.cslFile,
    "--metadata=reference-section-title=" + settings.referenceSectionTitle,
    "--metadata=resolved_list_of_figures=" + (settings.showListOfFigures ? "true" : "false"),
    "--metadata=resolved_list_of_tables=" + (settings.showListOfTables ? "true" : "false"),
    "--top-level-division=" + settings.topLevelDivision,
    "--reference-doc=reference.docx",
    "--lua-filter=docx.lua",
    "-o",
    tmpDocxPath
  ];
}

function runCommandSync(cmd, args, options = {}) {
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const res = spawnSync(cmd, args, {
    cwd: options.cwd,
    env: options.env || process.env,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true
  });
  if (res.error) {
    if (res.error.code === "ETIMEDOUT") {
      throw new Error(cmd + " timed out after " + timeoutMs + "ms");
    }
    const missingTool = missingToolForCommand(cmd);
    if (missingTool) throw new Error(toolchainGuidance([missingTool]));
    throw new Error(cmd + " could not start. Check that it is installed and on PATH.");
  }
  if (res.status !== 0) {
    const details = ((res.stderr || "") + "\n" + (res.stdout || "")).trim();
    throw new Error(cmd + " exited with code " + res.status + (details ? ": " + details : ""));
  }
  return { stdout: res.stdout || "", stderr: res.stderr || "" };
}

function appendLimited(current, chunk) {
  const next = current + chunk.toString("utf8");
  return next.length > OUTPUT_LIMIT ? next.slice(-OUTPUT_LIMIT) : next;
}

function runCommandAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let killTimer;
    const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env: options.env || process.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (err) reject(err);
      else resolve(val);
    };

    child.stdout.on("data", (chunk) => { stdout = appendLimited(stdout, chunk); });
    child.stderr.on("data", (chunk) => { stderr = appendLimited(stderr, chunk); });
    child.once("error", () => {
      const missingTool = missingToolForCommand(cmd);
      finish(new Error(missingTool ? toolchainGuidance([missingTool]) : cmd + " could not start. Check that it is installed and on PATH."));
    });
    child.once("close", (code) => {
      if (timedOut) {
        return finish(new Error(cmd + " timed out after " + timeoutMs + "ms"));
      }
      if (code !== 0) {
        const details = (stderr || stdout).trim();
        return finish(new Error(cmd + " exited with code " + code + (details ? ": " + details.slice(-4000) : "")));
      }
      finish(null, { stdout, stderr });
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
      if (killTimer.unref) killTimer.unref();
    }, timeoutMs);
    if (timer.unref) timer.unref();
  });
}

function buildPdf(targetArg, options = {}) {
  assertToolchain("pdf", options);
  const targetDir = resolveTargetDir(targetArg, options.cwd);
  assertTargetDirExists(targetDir);
  const outputName = resolveOutputName(targetDir);
  const outputDir = options.outputDir ? path.resolve(options.outputDir) : targetDir;
  const reportPath = path.join(outputDir, outputName + ".pdf");
  assertOutputNotSymlink(reportPath);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nyerast-pdf-"));
  if (typeof options.onTempDirCreated === "function") {
    options.onTempDirCreated(tmpDir);
  }
  try {
    const { settings, stagedInputs } = prepareWorkspace(targetDir, tmpDir, "pdf");
    fs.mkdirSync(outputDir, { recursive: true });
    assertOutputNotSymlink(reportPath);
    const args = buildPdfArgs(stagedInputs, settings, reportPath);
    const proc = runCommandSync("pandoc", args, { cwd: tmpDir, timeoutMs: options.timeoutMs });
    if (!options.silent) {
      console.log("PDF built successfully: " + reportPath);
    }
    return { outputPath: reportPath, outputName, stdout: proc.stdout, stderr: proc.stderr };
  } finally {
    cleanupTempDir(tmpDir);
  }
}

function assertOutputNotDirectory(filePath) {
  try {
    if (fs.lstatSync(filePath).isDirectory()) {
      throw new Error("Invalid outputPath: must be a file path, not a directory: " + filePath);
    }
  } catch (err) {
    if (err && err.code !== "ENOENT") throw err;
  }
}

function canonicalComparePath(filePath) {
  const resolved = path.resolve(filePath);
  let cur = resolved;
  const suffix = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    suffix.unshift(path.basename(cur));
    cur = parent;
  }
  let base = cur;
  try {
    base = fs.realpathSync(cur);
  } catch (_) {
    base = cur;
  }
  const full = suffix.length > 0 ? path.join(base, ...suffix) : base;
  return process.platform === "win32" ? full.toLowerCase() : full;
}

function isPathWithinDir(candidate, dirPath) {
  const rel = path.relative(dirPath, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function assertSafeDocxOutputPath(resolvedPath, targetDir) {
  const ext = path.extname(resolvedPath).toLowerCase();
  if (PROTECTED_SOURCE_EXTENSIONS.has(ext)) {
    throw new Error("Refusing to overwrite source file (" + ext + "): " + resolvedPath);
  }
  const candidate = canonicalComparePath(resolvedPath);
  const protectedRoots = [targetDir, path.join(PACKAGE_ROOT, "templates/default")].filter(Boolean);
  for (const root of protectedRoots) {
    const canonicalRoot = canonicalComparePath(root);
    if (!isPathWithinDir(candidate, canonicalRoot)) continue;
    const rel = path.relative(canonicalRoot, candidate);
    if (!rel) {
      throw new Error("Invalid outputPath: must be a file path, not a project directory: " + resolvedPath);
    }
    const parts = rel.split(path.sep).filter(Boolean);
    const top = parts[0].toLowerCase();
    if (parts.length === 1 && PROTECTED_PROJECT_FILES.has(top)) {
      throw new Error("Refusing to overwrite project source file: " + resolvedPath);
    }
    if (PROTECTED_PROJECT_DIRS.has(top)) {
      throw new Error("Refusing to write output inside project source directory `" + parts[0] + "/`: " + resolvedPath);
    }
  }
}

function resolveDocxOutputPath(targetDir, outputName, options = {}) {
  const hasOutputPath = options.outputPath !== undefined && options.outputPath !== null;
  const hasOutputDir = options.outputDir !== undefined && options.outputDir !== null;
  if (hasOutputPath && hasOutputDir) {
    throw new Error("Cannot specify both outputPath and outputDir.");
  }
  if (hasOutputPath) {
    if (typeof options.outputPath !== "string") {
      throw new Error("Invalid outputPath: expected a non-empty file path.");
    }
    const raw = options.outputPath.trim();
    if (!raw || /\x00/.test(raw)) {
      throw new Error("Invalid outputPath: expected a non-empty file path.");
    }
    if (/[\\/]+$/.test(raw)) {
      throw new Error("Invalid outputPath: must be a file path, not a directory.");
    }
    const resolved = path.resolve(options.cwd || process.cwd(), raw);
    assertOutputNotSymlink(resolved);
    assertOutputNotDirectory(resolved);
    assertSafeDocxOutputPath(resolved, targetDir);
    return resolved;
  }
  const outputDir = hasOutputDir ? path.resolve(options.cwd || process.cwd(), options.outputDir) : targetDir;
  const reportPath = path.join(outputDir, outputName + ".docx");
  assertOutputNotSymlink(reportPath);
  assertOutputNotDirectory(reportPath);
  assertSafeDocxOutputPath(reportPath, targetDir);
  return reportPath;
}

function sleepSync(ms) {
  if (ms <= 0) return;
  if (typeof SharedArrayBuffer === "function" && typeof Atomics === "object" && typeof Atomics.wait === "function") {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    return;
  }
  const until = Date.now() + ms;
  while (Date.now() < until) {
    void 0;
  }
}

function sleepAsync(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

function commitOutputFile(stagedSrc, destPath, options = {}) {
  const destDir = path.dirname(destPath);
  fs.mkdirSync(destDir, { recursive: true });
  assertOutputNotSymlink(destPath);
  assertOutputNotDirectory(destPath);
  const renameFn = typeof options.renameFn === "function" ? options.renameFn : fs.renameSync;
  const sleepFn = typeof options.sleepFn === "function" ? options.sleepFn : sleepSync;
  const maxAttempts = Number.isInteger(options.maxAttempts) && options.maxAttempts >= 1 ? options.maxAttempts : DEFAULT_RENAME_ATTEMPTS;
  const retryDelayMs = Number.isFinite(options.retryDelayMs) && options.retryDelayMs >= 0 ? options.retryDelayMs : DEFAULT_RENAME_DELAY_MS;
  const tempDest = path.join(
    destDir,
    ".nyerast-stage-" + process.pid + "-" + crypto.randomBytes(6).toString("hex") + ".tmp"
  );
  try {
    fs.copyFileSync(stagedSrc, tempDest);
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      assertOutputNotSymlink(destPath);
      assertOutputNotDirectory(destPath);
      try {
        renameFn(tempDest, destPath);
        return;
      } catch (err) {
        const retryable = Boolean(err && RETRYABLE_RENAME_CODES.has(err.code));
        if (!retryable || attempt === maxAttempts) {
          throw err;
        }
        sleepFn(retryDelayMs * attempt);
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tempDest)) fs.unlinkSync(tempDest);
    } catch (_) {
      void 0;
    }
    throw err;
  }
}

async function commitOutputFileAsync(stagedSrc, destPath, options = {}) {
  const destDir = path.dirname(destPath);
  fs.mkdirSync(destDir, { recursive: true });
  assertOutputNotSymlink(destPath);
  assertOutputNotDirectory(destPath);
  const renameFn = typeof options.renameFn === "function" ? options.renameFn : fs.renameSync;
  const sleepFn = typeof options.sleepFn === "function" ? options.sleepFn : sleepAsync;
  const maxAttempts = Number.isInteger(options.maxAttempts) && options.maxAttempts >= 1 ? options.maxAttempts : DEFAULT_RENAME_ATTEMPTS;
  const retryDelayMs = Number.isFinite(options.retryDelayMs) && options.retryDelayMs >= 0 ? options.retryDelayMs : DEFAULT_RENAME_DELAY_MS;
  const tempDest = path.join(
    destDir,
    ".nyerast-stage-" + process.pid + "-" + crypto.randomBytes(6).toString("hex") + ".tmp"
  );
  try {
    fs.copyFileSync(stagedSrc, tempDest);
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      assertOutputNotSymlink(destPath);
      assertOutputNotDirectory(destPath);
      try {
        await renameFn(tempDest, destPath);
        return;
      } catch (err) {
        const retryable = Boolean(err && RETRYABLE_RENAME_CODES.has(err.code));
        if (!retryable || attempt === maxAttempts) {
          throw err;
        }
        await sleepFn(retryDelayMs * attempt);
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tempDest)) fs.unlinkSync(tempDest);
    } catch (_) {
      void 0;
    }
    throw err;
  }
}

function createDocxStaging(options = {}) {
  const stem = sanitizeOutputName(options.stem || "Document");
  const baseDir = options.rootDir ? path.resolve(options.rootDir) : os.tmpdir();
  fs.mkdirSync(baseDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(baseDir, options.prefix || "nyerast-live-"));
  const unlinkFn = typeof options.unlinkFn === "function" ? options.unlinkFn : fs.unlinkSync;
  let seq = 0;
  const pending = new Map();
  const committed = [];
  let active = null;

  const allocate = () => {
    seq += 1;
    const filePath = path.join(dir, stem + "-r" + seq + ".docx");
    pending.set(filePath, seq);
    return filePath;
  };

  const findCommittedIndex = (filePath) => committed.findIndex((entry) => entry.path === filePath);

  const commit = (filePath) => {
    if (typeof filePath !== "string" || !filePath) {
      throw new Error("Cannot commit invalid staging path.");
    }
    const rev = pending.get(filePath);
    const existingIdx = findCommittedIndex(filePath);
    if (rev === undefined && existingIdx === -1) {
      throw new Error("Cannot commit untracked staging path: " + filePath);
    }
    let stat;
    try {
      stat = fs.lstatSync(filePath);
    } catch (_) {
      throw new Error("Cannot commit missing staging file: " + filePath);
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error("Cannot commit non-file staging path: " + filePath);
    }
    if (rev !== undefined) {
      pending.delete(filePath);
      committed.push({ path: filePath, rev });
    }
    return filePath;
  };

  const discard = (filePath) => {
    if (typeof filePath !== "string" || !pending.has(filePath)) {
      return false;
    }
    pending.delete(filePath);
    try {
      if (fs.existsSync(filePath)) {
        unlinkFn(filePath);
      }
    } catch (err) {
      if (!err || err.code !== "ENOENT") {
        return false;
      }
    }
    return true;
  };

  const pin = (filePath) => {
    if (filePath === null) {
      active = null;
      return null;
    }
    if (typeof filePath !== "string" || findCommittedIndex(filePath) === -1) {
      throw new Error("Cannot pin uncommitted staging path: " + String(filePath));
    }
    active = filePath;
    return active;
  };

  const unpin = (filePath) => {
    if (filePath === undefined || active === filePath) {
      active = null;
    }
  };

  const currentPath = () => (committed.length > 0 ? committed[committed.length - 1].path : null);
  const activePath = () => active;
  const revision = () => (committed.length > 0 ? committed[committed.length - 1].rev : 0);

  const prune = (keepCount = 2) => {
    const keep = Number.isInteger(keepCount) && keepCount >= 0 ? keepCount : 2;
    const cutoff = Math.max(0, committed.length - keep);
    if (cutoff === 0) return [];
    const candidates = committed.slice(0, cutoff);
    const retained = [];
    const removed = [];
    for (const entry of candidates) {
      if (active !== null && entry.path === active) {
        retained.push(entry);
        continue;
      }
      try {
        if (fs.existsSync(entry.path)) {
          unlinkFn(entry.path);
        }
        removed.push(entry.path);
      } catch (err) {
        if (err && err.code === "ENOENT") {
          removed.push(entry.path);
        } else {
          retained.push(entry);
        }
      }
    }
    const tail = committed.slice(cutoff);
    committed.length = 0;
    committed.push(...retained, ...tail);
    return removed;
  };

  const cleanup = () => {
    pending.clear();
    committed.length = 0;
    active = null;
    cleanupTempDir(dir);
  };

  return {
    dir,
    stem,
    allocate,
    nextPath: allocate,
    commit,
    discard,
    pin,
    unpin,
    activePath,
    currentPath,
    committedPaths: () => committed.map((entry) => entry.path),
    pendingPaths: () => [...pending.keys()],
    revision,
    prune,
    cleanup
  };
}

function buildDocx(targetArg, options = {}) {
  assertToolchain("docx", options);
  const targetDir = resolveTargetDir(targetArg, options.cwd);
  assertTargetDirExists(targetDir);
  const outputName = resolveOutputName(targetDir);
  const reportPath = resolveDocxOutputPath(targetDir, outputName, options);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nyerast-docx-"));
  if (typeof options.onTempDirCreated === "function") {
    options.onTempDirCreated(tmpDir);
  }
  try {
    const { settings, stagedInputs } = prepareWorkspace(targetDir, tmpDir, "docx");
    const tmpDocx = path.join(tmpDir, outputName + "-tmp.docx");
    const sectDocx = path.join(tmpDir, outputName + "-sect.docx");
    const finalDocx = path.join(tmpDir, outputName + "-final.docx");
    const pandocProc = runCommandSync("pandoc", buildDocxArgs(stagedInputs, settings, tmpDocx), {
      cwd: tmpDir,
      timeoutMs: options.timeoutMs
    });

    const finalizeScript = findTrustedScriptPath("scripts/finalize-docx.py");
    const pagenumScript = options.skipPageNumbers ? null : findTrustedScriptPath("scripts/docx-pagenum.py");
    if (!finalizeScript || (!options.skipPageNumbers && !pagenumScript)) {
      throw new Error("DOCX post-processing scripts not found");
    }

    const pyCmd = getPythonCommand();
    const pyEnv = Object.assign({}, process.env, { PYTHONUTF8: "1" });
    const marginsArg = "--margins=" + [
      settings.margins.top,
      settings.margins.right,
      settings.margins.bottom,
      settings.margins.left
    ].join(",");
    const finalizeProc = runCommandSync(pyCmd, [finalizeScript, tmpDocx, sectDocx, marginsArg], {
      cwd: tmpDir,
      env: pyEnv,
      timeoutMs: options.timeoutMs
    });
    const pagenumProc = options.skipPageNumbers
      ? { stdout: "", stderr: "" }
      : runCommandSync(pyCmd, [pagenumScript, sectDocx, finalDocx], {
          cwd: tmpDir,
          env: pyEnv,
          timeoutMs: options.timeoutMs
        });

    commitOutputFile(options.skipPageNumbers ? sectDocx : finalDocx, reportPath);

    if (!options.silent) {
      console.log("DOCX built successfully: " + reportPath);
    }
    return {
      outputPath: reportPath,
      outputName,
      stdout: [pandocProc.stdout, finalizeProc.stdout, pagenumProc.stdout].filter(Boolean).join("\n"),
      stderr: [pandocProc.stderr, finalizeProc.stderr, pagenumProc.stderr].filter(Boolean).join("\n")
    };
  } finally {
    cleanupTempDir(tmpDir);
  }
}

async function buildPdfAsync(targetArg, options = {}) {
  assertToolchain("pdf", options);
  const targetDir = resolveTargetDir(targetArg, options.cwd);
  assertTargetDirExists(targetDir);
  const outputName = resolveOutputName(targetDir);
  const outputDir = options.outputDir ? path.resolve(options.outputDir) : targetDir;
  const reportPath = path.join(outputDir, outputName + ".pdf");
  assertOutputNotSymlink(reportPath);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nyerast-pdf-"));
  if (typeof options.onTempDirCreated === "function") {
    options.onTempDirCreated(tmpDir);
  }
  try {
    const { settings, stagedInputs } = prepareWorkspace(targetDir, tmpDir, "pdf");
    fs.mkdirSync(outputDir, { recursive: true });
    assertOutputNotSymlink(reportPath);
    const args = buildPdfArgs(stagedInputs, settings, reportPath);
    const proc = await runCommandAsync("pandoc", args, { cwd: tmpDir, timeoutMs: options.timeoutMs });
    return { outputPath: reportPath, outputName, stdout: proc.stdout, stderr: proc.stderr };
  } finally {
    cleanupTempDir(tmpDir);
  }
}

async function buildDocxAsync(targetArg, options = {}) {
  assertToolchain("docx", options);
  const targetDir = resolveTargetDir(targetArg, options.cwd);
  assertTargetDirExists(targetDir);
  const outputName = resolveOutputName(targetDir);
  const reportPath = resolveDocxOutputPath(targetDir, outputName, options);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nyerast-docx-"));
  if (typeof options.onTempDirCreated === "function") {
    options.onTempDirCreated(tmpDir);
  }
  try {
    const { settings, stagedInputs } = prepareWorkspace(targetDir, tmpDir, "docx");
    const tmpDocx = path.join(tmpDir, outputName + "-tmp.docx");
    const sectDocx = path.join(tmpDir, outputName + "-sect.docx");
    const finalDocx = path.join(tmpDir, outputName + "-final.docx");
    const pandocProc = await runCommandAsync("pandoc", buildDocxArgs(stagedInputs, settings, tmpDocx), {
      cwd: tmpDir,
      timeoutMs: options.timeoutMs
    });

    const finalizeScript = findTrustedScriptPath("scripts/finalize-docx.py");
    const pagenumScript = options.skipPageNumbers ? null : findTrustedScriptPath("scripts/docx-pagenum.py");
    if (!finalizeScript || (!options.skipPageNumbers && !pagenumScript)) {
      throw new Error("DOCX post-processing scripts not found");
    }

    const pyCmd = getPythonCommand();
    const pyEnv = Object.assign({}, process.env, { PYTHONUTF8: "1" });
    const marginsArg = "--margins=" + [
      settings.margins.top,
      settings.margins.right,
      settings.margins.bottom,
      settings.margins.left
    ].join(",");
    const finalizeProc = await runCommandAsync(pyCmd, [finalizeScript, tmpDocx, sectDocx, marginsArg], {
      cwd: tmpDir,
      env: pyEnv,
      timeoutMs: options.timeoutMs
    });
    const pagenumProc = options.skipPageNumbers
      ? { stdout: "", stderr: "" }
      : await runCommandAsync(pyCmd, [pagenumScript, sectDocx, finalDocx], {
          cwd: tmpDir,
          env: pyEnv,
          timeoutMs: options.timeoutMs
        });

    await commitOutputFileAsync(options.skipPageNumbers ? sectDocx : finalDocx, reportPath);

    return {
      outputPath: reportPath,
      outputName,
      stdout: [pandocProc.stdout, finalizeProc.stdout, pagenumProc.stdout].filter(Boolean).join("\n"),
      stderr: [pandocProc.stderr, finalizeProc.stderr, pagenumProc.stderr].filter(Boolean).join("\n")
    };
  } finally {
    cleanupTempDir(tmpDir);
  }
}

function buildAll(targetArg, options = {}) {
  const pdf = buildPdf(targetArg, options);
  const docx = buildDocx(targetArg, options);
  return { pdf, docx };
}

function formatBuildUsage(command) {
  if (command === "pdf") {
    return "Usage: nyerast pdf [dir] [--docker]";
  }
  if (command === "docx") {
    return "Usage: nyerast docx [dir] [--output <path>] [--skip-page-numbers] [--docker]";
  }
  return "Usage: nyerast build [dir] [--docx-only] [--output <path>] [--skip-page-numbers] [--docker]";
}

function parseBuildCliArgs(command, argv = []) {
  const baseFormat = command === "pdf" ? "pdf" : command === "docx" ? "docx" : "all";
  let format = baseFormat;
  let docker = false;
  let skipPageNumbers = false;
  let outputPath = null;
  let targetArg = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      return { showHelp: true, usage: formatBuildUsage(command) };
    }
    if (arg === "--docker") {
      docker = true;
      continue;
    }
    if (arg === "--docx-only") {
      if (baseFormat === "pdf") {
        return { error: "--docx-only cannot be used with `nyerast pdf`." };
      }
      format = "docx";
      continue;
    }
    if (arg === "--skip-page-numbers") {
      if (baseFormat === "pdf") {
        return { error: "--skip-page-numbers cannot be used with `nyerast pdf`." };
      }
      skipPageNumbers = true;
      continue;
    }
    if (arg === "-o" || arg === "--output") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        return { error: "Missing file path for " + arg + "." };
      }
      outputPath = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--output=")) {
      const val = arg.slice("--output=".length);
      if (!val) {
        return { error: "Missing file path for --output." };
      }
      outputPath = val;
      continue;
    }
    if (arg.startsWith("-")) {
      return { error: "Unknown option for " + command + ": " + arg };
    }
    if (targetArg === null) {
      targetArg = arg;
    } else {
      return { error: "Unexpected extra argument for " + command + ": " + arg };
    }
  }

  if (outputPath !== null && format !== "docx") {
    return { error: "--output requires DOCX-only mode (`nyerast docx` or `nyerast build --docx-only`)." };
  }
  if (skipPageNumbers && format !== "docx") {
    return { error: "--skip-page-numbers requires DOCX-only mode (`nyerast docx` or `nyerast build --docx-only`)." };
  }
  if (docker && (outputPath !== null || skipPageNumbers)) {
    return { error: "--output and --skip-page-numbers cannot be combined with --docker." };
  }

  return { showHelp: false, format, targetArg, outputPath, docker, skipPageNumbers };
}

function buildDockerArgs(cwd, format, options = {}) {
  const cmd = format === "pdf" ? "nyerast pdf" : format === "docx" ? "nyerast docx" : "nyerast build";
  const platform = options.platform || process.platform;
  const uid = options.uid !== undefined ? options.uid : (typeof process.getuid === "function" ? process.getuid() : null);
  const gid = options.gid !== undefined ? options.gid : (typeof process.getgid === "function" ? process.getgid() : null);
  const args = ["run", "--rm", "-e", "HOME=/tmp"];
  if (platform === "linux" && Number.isInteger(uid) && Number.isInteger(gid)) {
    args.push("--user", uid + ":" + gid);
  }
  args.push("-v", cwd + ":/workspace", "ghcr.io/muadzhdz/nyerast", "sh", "-c", cmd);
  return args;
}

function runBuildCli(format, argv = [], options = {}) {
  const command = format === "all" ? "build" : format;
  const parsed = parseBuildCliArgs(command, argv);
  if (parsed.showHelp) {
    console.log(parsed.usage);
    return 0;
  }
  if (parsed.error) {
    console.error(parsed.error);
    return 1;
  }
  if (parsed.docker) {
    const cwd = path.resolve(parsed.targetArg || options.cwd || process.cwd());
    console.log("Building in Docker (ghcr.io/muadzhdz/nyerast)...");
    const proc = spawnSync("docker", buildDockerArgs(cwd, parsed.format), { stdio: "inherit" });
    if (proc.error) {
      console.error("Docker could not start. Is Docker installed and running? Install Docker: https://docs.docker.com/get-docker/");
      return 1;
    }
    return Number.isInteger(proc.status) ? proc.status : 1;
  }
  const buildOpts = Object.assign({}, options);
  if (parsed.outputPath !== null) {
    buildOpts.outputPath = parsed.outputPath;
  }
  if (parsed.skipPageNumbers) {
    buildOpts.skipPageNumbers = true;
  }
  try {
    if (parsed.format === "pdf") {
      buildPdf(parsed.targetArg, buildOpts);
    } else if (parsed.format === "docx") {
      buildDocx(parsed.targetArg, buildOpts);
    } else {
      buildAll(parsed.targetArg, buildOpts);
    }
    return 0;
  } catch (err) {
    console.error("Build error: " + err.message);
    return 1;
  }
}

module.exports = {
  PACKAGE_ROOT,
  LEGACY_COMPAT_OUTPUTS,
  OUTPUT_LIMIT,
  appendLimited,
  isSafePresetId,
  assertTargetDirExists,
  dimToTwips,
  findTrustedScriptPath,
  getPythonCommand,
  resolveTargetDir,
  resolveDocxOutputPath,
  commitOutputFile,
  commitOutputFileAsync,
  createDocxStaging,
  hasYamlKey,
  sanitizeOutputName,
  resolveOutputName,
  resolveBoolSetting,
  resolveLocaleFile,
  resolveDocumentSettings,
  extractYamlScalar,
  naturalCompare,
  collectInputFiles,
  prepareWorkspace,
  buildPdf,
  buildDocx,
  buildAll,
  buildPdfAsync,
  buildDocxAsync,
  runCommandSync,
  parseBuildCliArgs,
  runBuildCli,
  buildDockerArgs,
  toolchainGuidance,
  findMissingTools,
  assertToolchain
};
