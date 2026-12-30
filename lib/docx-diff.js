"use strict";

const crypto = require("crypto");
const zlib = require("zlib");

const FINGERPRINT_VERSION = "nyerast-docx-v1";
const DOCUMENT_PART = "word/document.xml";
const IGNORED_PARTS = new Set(["docProps/core.xml", "docProps/app.xml", "docProps/custom.xml"]);
const MAX_ZIP_ENTRIES = 10000;
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_DIFF_CELLS = 4000000;
const MAX_REASONS = 50;
const DEFAULT_MAX_CHANGES = 25;

const SIG_END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const SIG_CENTRAL_DIRECTORY = 0x02014b50;
const SIG_LOCAL_HEADER = 0x04034b50;
const ZIP_METHOD_STORED = 0;
const ZIP_METHOD_DEFLATE = 8;
const ZIP_FLAG_ENCRYPTED = 0x1;

const BLOCK_KINDS = {
  "w:p": "paragraph",
  "w:tbl": "table",
  "w:sdt": "contentControl",
  "w:sectPr": "section"
};

const FEATURE_BY_ELEMENT = {
  "w:tbl": "table",
  "m:oMath": "math",
  "m:oMathPara": "math",
  "w:drawing": "image",
  "w:pict": "image",
  "w:object": "image",
  "w:commentRangeStart": "comment",
  "w:commentRangeEnd": "comment",
  "w:commentReference": "comment",
  "w:fldChar": "field",
  "w:fldSimple": "field",
  "w:instrText": "field",
  "w:footnoteReference": "note",
  "w:endnoteReference": "note",
  "w:ins": "revision",
  "w:del": "revision",
  "w:moveFrom": "revision",
  "w:moveTo": "revision",
  "w:rPrChange": "revision",
  "w:pPrChange": "revision",
  "w:sdt": "contentControl",
  "w:sectPr": "section",
  "w:altChunk": "embedded",
  "mc:AlternateContent": "embedded",
  "w:txbxContent": "textbox",
  "w:sym": "symbol",
  "w:hyperlink": "hyperlink",
  "w:bookmarkStart": "bookmark",
  "w:numPr": "numbering"
};

const RELOAD_FEATURES = new Set([
  "table", "math", "image", "comment", "field", "note", "revision",
  "contentControl", "section", "embedded", "textbox", "symbol"
]);
const ANCHOR_FEATURES = new Set(["hyperlink", "bookmark", "numbering"]);

const TEXT_ELEMENTS = new Set(["w:t", "w:delText", "w:instrText", "m:t"]);
const RUN_CONTAINERS = new Set(["w:hyperlink", "w:smartTag", "w:customXml", "w:fldSimple", "w:ins", "w:moveTo"]);
const PLAIN_RUN_CHILDREN = new Set([
  "w:rPr", "w:t", "w:tab", "w:br", "w:cr", "w:noBreakHyphen", "w:softHyphen", "w:lastRenderedPageBreak"
]);
const SIMPLE_RUN_PROPS = {
  "w:b": "bold",
  "w:i": "italic",
  "w:u": "underline",
  "w:strike": "strike",
  "w:smallCaps": "smallCaps",
  "w:caps": "caps",
  "w:vertAlign": "vertAlign",
  "w:rStyle": "style"
};
const IGNORABLE_RUN_PROPS = new Set(["w:bCs", "w:iCs", "w:lang", "w:noProof"]);
const SIMPLE_PARAGRAPH_PROPS = new Set(["w:pStyle"]);
const FALSE_TOGGLES = new Set(["0", "false", "off", "none"]);

let crcTable = null;

function crc32(buffer) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function digest(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function findEndOfCentralDirectory(buffer) {
  const lowest = Math.max(0, buffer.length - 22 - 0xffff);
  for (let i = buffer.length - 22; i >= lowest; i--) {
    if (
      buffer.readUInt32LE(i) === SIG_END_OF_CENTRAL_DIRECTORY &&
      i + 22 + buffer.readUInt16LE(i + 20) === buffer.length
    ) {
      return i;
    }
  }
  throw new Error("Invalid DOCX: ZIP end of central directory not found.");
}

function readCentralDirectory(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    throw new TypeError("Expected a Buffer with DOCX bytes.");
  }
  if (buffer.length < 22) {
    throw new Error("Invalid DOCX: file is too small to be a ZIP archive.");
  }
  const eocd = findEndOfCentralDirectory(buffer);
  const diskNumber = buffer.readUInt16LE(eocd + 4);
  const directoryDisk = buffer.readUInt16LE(eocd + 6);
  const diskCount = buffer.readUInt16LE(eocd + 8);
  const count = buffer.readUInt16LE(eocd + 10);
  const directorySize = buffer.readUInt32LE(eocd + 12);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  if (diskNumber !== 0 || directoryDisk !== 0 || diskCount !== count) {
    throw new Error("Unsupported DOCX: multi-disk ZIP archives are not supported.");
  }
  if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new Error("Unsupported DOCX: ZIP64 archives are not supported.");
  }
  if (count > MAX_ZIP_ENTRIES) {
    throw new Error("Invalid DOCX: too many ZIP entries (" + count + ").");
  }
  const directoryEnd = directoryOffset + directorySize;
  if (directoryEnd > eocd) {
    throw new Error("Invalid DOCX: central directory is out of bounds.");
  }
  const entries = new Map();
  let pos = directoryOffset;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > directoryEnd || buffer.readUInt32LE(pos) !== SIG_CENTRAL_DIRECTORY) {
      throw new Error("Invalid DOCX: corrupt central directory entry.");
    }
    const nameLength = buffer.readUInt16LE(pos + 28);
    const extraLength = buffer.readUInt16LE(pos + 30);
    const commentLength = buffer.readUInt16LE(pos + 32);
    const nextPos = pos + 46 + nameLength + extraLength + commentLength;
    if (nextPos > directoryEnd) {
      throw new Error("Invalid DOCX: central directory entry exceeds central directory bounds.");
    }
    const entry = {
      name: buffer.toString("utf8", pos + 46, pos + 46 + nameLength),
      flags: buffer.readUInt16LE(pos + 8),
      method: buffer.readUInt16LE(pos + 10),
      crc: buffer.readUInt32LE(pos + 16),
      compressedSize: buffer.readUInt32LE(pos + 20),
      size: buffer.readUInt32LE(pos + 24),
      localOffset: buffer.readUInt32LE(pos + 42)
    };
    if (entry.compressedSize === 0xffffffff || entry.size === 0xffffffff || entry.localOffset === 0xffffffff) {
      throw new Error("Unsupported DOCX: ZIP64 archives are not supported.");
    }
    if (entries.has(entry.name)) {
      throw new Error("Invalid DOCX: duplicate ZIP entry " + entry.name + ".");
    }
    entries.set(entry.name, entry);
    pos = nextPos;
  }
  if (pos !== directoryEnd) {
    throw new Error("Invalid DOCX: central directory size mismatch.");
  }
  return entries;
}

function inflateEntry(raw, entry) {
  if (entry.method === ZIP_METHOD_STORED) {
    return raw;
  }
  if (entry.method !== ZIP_METHOD_DEFLATE) {
    throw new Error("Unsupported DOCX: ZIP compression method " + entry.method + " in " + entry.name + ".");
  }
  try {
    return zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.size) });
  } catch (err) {
    throw new Error("Invalid DOCX: could not inflate " + entry.name + " (" + (err.code || err.message) + ").");
  }
}

function openZip(buffer) {
  const entries = readCentralDirectory(buffer);
  let totalBytes = 0;
  const read = (name) => {
    const entry = entries.get(name);
    if (!entry) return null;
    if (entry.flags & ZIP_FLAG_ENCRYPTED) {
      throw new Error("Unsupported DOCX: encrypted ZIP entry " + name + ".");
    }
    if (entry.size > MAX_ENTRY_BYTES) {
      throw new Error("Invalid DOCX: ZIP entry " + name + " is too large.");
    }
    totalBytes += entry.size;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new Error("Invalid DOCX: archive expands beyond the size limit.");
    }
    const header = entry.localOffset;
    if (header + 30 > buffer.length || buffer.readUInt32LE(header) !== SIG_LOCAL_HEADER) {
      throw new Error("Invalid DOCX: corrupt local header for " + name + ".");
    }
    const dataStart = header + 30 + buffer.readUInt16LE(header + 26) + buffer.readUInt16LE(header + 28);
    const dataEnd = dataStart + entry.compressedSize;
    if (dataStart > buffer.length || dataEnd > buffer.length) {
      throw new Error("Invalid DOCX: ZIP entry " + name + " is truncated.");
    }
    const data = inflateEntry(buffer.subarray(dataStart, dataEnd), entry);
    if (data.length !== entry.size || crc32(data) !== entry.crc) {
      throw new Error("Invalid DOCX: checksum mismatch in " + name + ".");
    }
    return data;
  };
  return {
    names: () => [...entries.keys()].sort(),
    has: (name) => entries.has(name),
    read
  };
}

function decodeEntities(text) {
  if (text.indexOf("&") === -1) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g, (match, ref) => {
    if (ref === "lt") return "<";
    if (ref === "gt") return ">";
    if (ref === "amp") return "&";
    if (ref === "quot") return "\"";
    if (ref === "apos") return "'";
    const code = ref[1] === "x" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

function findTagEnd(xml, from) {
  let quote = "";
  for (let i = from; i < xml.length; i++) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  throw new Error("Malformed XML: unterminated tag.");
}

function parseTag(inner) {
  const nameMatch = inner.match(/^\s*([^\s/>]+)/);
  if (!nameMatch) {
    throw new Error("Malformed XML: element without a name.");
  }
  const attrs = {};
  const attrPattern = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const rest = inner.slice(nameMatch[0].length);
  let match;
  while ((match = attrPattern.exec(rest)) !== null) {
    attrs[match[1]] = decodeEntities(match[2] !== undefined ? match[2] : match[3]);
  }
  return { name: nameMatch[1], attrs };
}

function indexOrThrow(xml, token, from, label) {
  const index = xml.indexOf(token, from);
  if (index === -1) {
    throw new Error("Malformed XML: unterminated " + label + ".");
  }
  return index;
}

function parseXml(xml) {
  const raw = String(xml);
  const source = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const root = { name: "#document", attrs: {}, children: [], start: 0, end: source.length };
  const stack = [root];
  let pos = 0;
  const pushText = (from, to, raw) => {
    if (to <= from) return;
    const slice = source.slice(from, to);
    stack[stack.length - 1].children.push({ name: "#text", text: raw ? slice : decodeEntities(slice) });
  };
  while (pos < source.length) {
    const lt = source.indexOf("<", pos);
    if (lt === -1) {
      pushText(pos, source.length, false);
      break;
    }
    pushText(pos, lt, false);
    if (source.startsWith("<!--", lt)) {
      pos = indexOrThrow(source, "-->", lt + 4, "comment") + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", lt)) {
      const end = indexOrThrow(source, "]]>", lt + 9, "CDATA section");
      pushText(lt + 9, end, true);
      pos = end + 3;
      continue;
    }
    if (source.startsWith("<!", lt)) {
      throw new Error("Unsupported XML: DTD declarations are not allowed.");
    }
    if (source.startsWith("<?", lt)) {
      pos = indexOrThrow(source, "?>", lt + 2, "processing instruction") + 2;
      continue;
    }
    const gt = findTagEnd(source, lt + 1);
    if (source[lt + 1] === "/") {
      const name = source.slice(lt + 2, gt).trim();
      if (stack.length === 1 || stack[stack.length - 1].name !== name) {
        throw new Error("Malformed XML: unexpected closing tag </" + name + ">.");
      }
      stack.pop().end = gt + 1;
      pos = gt + 1;
      continue;
    }
    const selfClosing = source[gt - 1] === "/";
    const { name, attrs } = parseTag(source.slice(lt + 1, selfClosing ? gt - 1 : gt));
    const node = { name, attrs, children: [], start: lt, end: gt + 1 };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
    pos = gt + 1;
  }
  if (stack.length !== 1) {
    throw new Error("Malformed XML: unclosed element <" + stack[stack.length - 1].name + ">.");
  }
  return root;
}

function isElement(node) {
  return node.name !== "#text";
}

function elementChildren(node) {
  return node.children.filter(isElement);
}

function escapeXml(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function isVolatileAttr(elementName, attrName, skeleton) {
  if (/^w:rsid/.test(attrName)) return true;
  if ((elementName === "w:bookmarkStart" || elementName === "w:bookmarkEnd") && attrName === "w:id") return true;
  return Boolean(skeleton && attrName === "xml:space");
}

function canonicalXml(node, skeleton) {
  if (!isElement(node)) {
    return escapeXml(node.text);
  }
  const attrs = Object.keys(node.attrs)
    .filter((key) => !isVolatileAttr(node.name, key, skeleton))
    .sort()
    .map((key) => key + "=\"" + escapeXml(node.attrs[key]) + "\"");
  let out = "<" + node.name + (attrs.length ? " " + attrs.join(" ") : "") + ">";
  const textBearing = TEXT_ELEMENTS.has(node.name);
  const hideText = skeleton && node.name === "w:t";
  for (const child of node.children) {
    if (isElement(child)) {
      out += canonicalXml(child, skeleton);
    } else if (!hideText && (textBearing || child.text.trim())) {
      out += escapeXml(child.text);
    }
  }
  return out + "</" + node.name + ">";
}

function collectFeatures(node, found) {
  const feature = FEATURE_BY_ELEMENT[node.name];
  if (feature) found.add(feature);
  for (const child of node.children) {
    if (isElement(child)) collectFeatures(child, found);
  }
  return found;
}

function nodeText(node) {
  return node.children.filter((child) => !isElement(child)).map((child) => child.text).join("");
}

function inlineText(node) {
  if (node.name === "w:t") return nodeText(node);
  if (node.name === "w:tab") return "\t";
  if (node.name === "w:br" || node.name === "w:cr") return "\n";
  if (node.name === "w:noBreakHyphen") return "\u2011";
  if (node.name === "w:softHyphen") return "\u00ad";
  if (node.name === "w:del" || node.name === "w:moveFrom") return "";
  return elementChildren(node).map(inlineText).join("");
}

function extractText(node) {
  if (node.name === "w:p") return inlineText(node);
  return elementChildren(node).map(extractText).filter(Boolean).join("\n");
}

function toggleValue(prop) {
  const value = prop.attrs["w:val"];
  return value === undefined || !FALSE_TOGGLES.has(String(value).toLowerCase());
}

function summarizeRunProps(rPr) {
  const format = {};
  let simple = true;
  if (!rPr) return { simple, format };
  for (const prop of elementChildren(rPr)) {
    const field = SIMPLE_RUN_PROPS[prop.name];
    if (!field) {
      if (!IGNORABLE_RUN_PROPS.has(prop.name)) simple = false;
      continue;
    }
    if (field === "underline") {
      const value = prop.attrs["w:val"] || "single";
      format.underline = value === "none" ? false : value;
    } else if (field === "vertAlign" || field === "style") {
      format[field] = prop.attrs["w:val"] || null;
    } else {
      format[field] = toggleValue(prop);
    }
  }
  return { simple, format };
}

function analyzeRun(run, inHyperlink) {
  const children = elementChildren(run);
  const rPr = children.find((child) => child.name === "w:rPr") || null;
  const { simple: simpleProps, format } = summarizeRunProps(rPr);
  const plainChildren = children.every((child) => PLAIN_RUN_CHILDREN.has(child.name));
  return {
    text: inlineText(run),
    propsKey: rPr ? digest(canonicalXml(rPr, false)) : "",
    format,
    simple: simpleProps && plainChildren,
    inHyperlink
  };
}

function collectRuns(paragraph) {
  const runs = [];
  const visit = (parent, inHyperlink) => {
    for (const child of elementChildren(parent)) {
      if (child.name === "w:r") {
        runs.push(analyzeRun(child, inHyperlink));
      } else if (RUN_CONTAINERS.has(child.name)) {
        visit(child, inHyperlink || child.name === "w:hyperlink");
      }
    }
  };
  visit(paragraph, false);
  return runs;
}

function trackOpenComments(node, openComments) {
  let inside = openComments.size > 0;
  const visit = (cur) => {
    if (cur.name === "w:commentRangeStart") {
      inside = true;
      openComments.add(cur.attrs["w:id"] || "");
    } else if (cur.name === "w:commentRangeEnd") {
      inside = true;
      openComments.delete(cur.attrs["w:id"] || "");
    }
    for (const child of cur.children) {
      if (isElement(child)) visit(child);
    }
  };
  visit(node);
  return inside;
}

function analyzeBlock(node, index, inOpenComment) {
  const kind = BLOCK_KINDS[node.name] || "other";
  const features = collectFeatures(node, new Set());
  if (inOpenComment) features.add("comment");
  const block = {
    index,
    kind,
    element: node.name,
    key: digest(canonicalXml(node, false)),
    features: [...features].sort(),
    text: extractText(node)
  };
  if (kind === "paragraph") {
    const pPr = elementChildren(node).find((child) => child.name === "w:pPr") || null;
    const pStyle = pPr ? elementChildren(pPr).find((child) => child.name === "w:pStyle") : null;
    block.skeleton = digest(canonicalXml(node, true));
    block.propsKey = pPr ? digest(canonicalXml(pPr, false)) : "";
    block.simpleProps = !pPr || elementChildren(pPr).every((child) => SIMPLE_PARAGRAPH_PROPS.has(child.name));
    block.style = pStyle ? pStyle.attrs["w:val"] || null : null;
    block.runs = collectRuns(node);
  }
  return block;
}

function canonicalEnvelope(documentElement) {
  const shallow = Object.assign({}, documentElement, {
    children: documentElement.children.map((child) => (child.name === "w:body" ? Object.assign({}, child, { children: [] }) : child))
  });
  return canonicalXml(shallow, false);
}

function parseDocumentXml(xml) {
  const root = parseXml(xml);
  const documentElement = elementChildren(root)[0];
  if (!documentElement || documentElement.name !== "w:document") {
    throw new Error("Invalid DOCX: word/document.xml must have a w:document root.");
  }
  const body = elementChildren(documentElement).find((child) => child.name === "w:body");
  if (!body) {
    throw new Error("Invalid DOCX: word/document.xml has no w:body.");
  }
  const openComments = new Set();
  const blocks = elementChildren(body).map((node, index) => {
    const inComment = trackOpenComments(node, openComments);
    return analyzeBlock(node, index, inComment);
  });
  return {
    blocks,
    envelopeKey: digest(canonicalEnvelope(documentElement)),
    fullText: blocks.map((block) => block.text).join("\n")
  };
}

function computeFingerprint(document, parts) {
  const partLines = [...parts.keys()].sort().map((name) => name + ":" + parts.get(name));
  return digest([
    FINGERPRINT_VERSION,
    document.envelopeKey,
    document.blocks.map((block) => block.key).join(","),
    partLines.join(",")
  ].join("\n"));
}

function createDocxModel(documentXml, parts) {
  const document = parseDocumentXml(documentXml);
  const partHashes = new Map();
  for (const [name, value] of parts || new Map()) {
    if (name === DOCUMENT_PART || IGNORED_PARTS.has(name)) continue;
    partHashes.set(name, digest(value));
  }
  return { document, parts: partHashes, fingerprint: computeFingerprint(document, partHashes) };
}

function loadDocx(buffer) {
  const zip = openZip(buffer);
  if (!zip.has(DOCUMENT_PART)) {
    throw new Error("Invalid DOCX: " + DOCUMENT_PART + " is missing.");
  }
  const parts = new Map();
  for (const name of zip.names()) {
    if (name === DOCUMENT_PART || IGNORED_PARTS.has(name) || name.endsWith("/")) continue;
    parts.set(name, zip.read(name));
  }
  return createDocxModel(zip.read(DOCUMENT_PART).toString("utf8"), parts);
}

function fingerprintDocx(buffer) {
  return loadDocx(buffer).fingerprint;
}

function diffSequences(prevKeys, nextKeys) {
  let start = 0;
  while (start < prevKeys.length && start < nextKeys.length && prevKeys[start] === nextKeys[start]) start++;
  let prevEnd = prevKeys.length;
  let nextEnd = nextKeys.length;
  while (prevEnd > start && nextEnd > start && prevKeys[prevEnd - 1] === nextKeys[nextEnd - 1]) {
    prevEnd--;
    nextEnd--;
  }
  const rows = prevEnd - start;
  const cols = nextEnd - start;
  if ((rows + 1) * (cols + 1) > MAX_DIFF_CELLS) {
    return null;
  }
  const width = cols + 1;
  const table = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      table[i * width + j] = prevKeys[start + i] === nextKeys[start + j]
        ? table[(i + 1) * width + j + 1] + 1
        : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const ops = [];
  for (let k = 0; k < start; k++) ops.push({ type: "equal", prevIndex: k, nextIndex: k });
  let i = 0;
  let j = 0;
  while (i < rows || j < cols) {
    if (i < rows && j < cols && prevKeys[start + i] === nextKeys[start + j]) {
      ops.push({ type: "equal", prevIndex: start + i, nextIndex: start + j });
      i++;
      j++;
    } else if (i < rows && (j === cols || table[(i + 1) * width + j] >= table[i * width + j + 1])) {
      ops.push({ type: "delete", prevIndex: start + i });
      i++;
    } else {
      ops.push({ type: "insert", nextIndex: start + j });
      j++;
    }
  }
  for (let k = 0; k < prevKeys.length - prevEnd; k++) {
    ops.push({ type: "equal", prevIndex: prevEnd + k, nextIndex: nextEnd + k });
  }
  return ops;
}

function groupChanges(ops) {
  const changes = [];
  let hunk = null;
  const flush = () => {
    if (!hunk) return;
    const pairs = Math.min(hunk.deleted.length, hunk.inserted.length);
    for (let k = 0; k < pairs; k++) {
      changes.push({ type: "modify", prevIndex: hunk.deleted[k], nextIndex: hunk.inserted[k] });
    }
    for (let k = pairs; k < hunk.deleted.length; k++) {
      changes.push({ type: "delete", prevIndex: hunk.deleted[k] });
    }
    for (let k = pairs; k < hunk.inserted.length; k++) {
      changes.push({ type: "insert", nextIndex: hunk.inserted[k] });
    }
    hunk = null;
  };
  for (const op of ops) {
    if (op.type === "equal") {
      flush();
      continue;
    }
    if (!hunk) hunk = { deleted: [], inserted: [] };
    if (op.type === "delete") hunk.deleted.push(op.prevIndex);
    else hunk.inserted.push(op.nextIndex);
  }
  flush();
  return changes;
}

function countOccurrences(haystack, needle, limit) {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  while (count < limit) {
    const found = haystack.indexOf(needle, from);
    if (found === -1) break;
    count++;
    from = found + 1;
  }
  return count;
}

function isSelectableText(text) {
  return typeof text === "string" && text.length > 0 && text.indexOf("\n") === -1;
}

function blockingFeatures(block) {
  return block.features.filter((feature) => RELOAD_FEATURES.has(feature));
}

function isPlainParagraph(block) {
  return block.kind === "paragraph" &&
    block.features.every((feature) => !RELOAD_FEATURES.has(feature) && !ANCHOR_FEATURES.has(feature)) &&
    block.runs.length > 0 &&
    block.runs.every((run) => run.simple && !run.inHyperlink) &&
    runsText(block.runs) === block.text &&
    isSelectableText(block.text);
}

function runSegments(block) {
  return block.runs
    .filter((run) => run.text.length > 0)
    .map((run) => Object.assign({ text: run.text }, run.format));
}

function isUniqueInPrev(text, ctx) {
  return isSelectableText(text) && countOccurrences(ctx.prevText, text, 2) === 1;
}

function commonPrefixLength(a, b) {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

function commonSuffixLength(a, b, prefix) {
  let n = 0;
  while (n < a.length - prefix && n < b.length - prefix && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

function snapTokenBounds(text, left, right) {
  let start = left;
  let end = right;
  if (start > 0 && start < text.length && !/\s/.test(text[start - 1]) && !/\s/.test(text[start])) {
    while (start > 0 && !/\s/.test(text[start - 1])) start--;
  }
  if (end > start && end < text.length && !/\s/.test(text[end - 1]) && !/\s/.test(text[end])) {
    while (end < text.length && !/\s/.test(text[end])) end++;
  }
  return { left: start, right: end };
}

function widenLeft(text, index) {
  let i = index;
  while (i > 0 && /\s/.test(text[i - 1])) i--;
  while (i > 0 && !/\s/.test(text[i - 1])) i--;
  return i;
}

function widenRight(text, index) {
  let i = index;
  while (i < text.length && /\s/.test(text[i])) i++;
  while (i < text.length && !/\s/.test(text[i])) i++;
  return i;
}

function planRunTextPatch(before, after, ctx) {
  if (after.length === 0) return null;
  const prefix = commonPrefixLength(before, after);
  const suffix = commonSuffixLength(before, after, prefix);
  let { left, right } = snapTokenBounds(before, prefix, before.length - suffix);
  for (;;) {
    const find = before.slice(left, right);
    const replace = after.slice(left, after.length - (before.length - right));
    if (replace.length > 0 && isUniqueInPrev(find, ctx)) {
      return { find, replace };
    }
    if (left === 0 && right === before.length) return null;
    if (replace.length === 0) {
      if (left > 0) left = widenLeft(before, left);
      else right = widenRight(before, right);
    } else {
      left = widenLeft(before, left);
      right = widenRight(before, right);
    }
  }
}

function planReplaceParagraph(prevBlock, nextBlock, ctx) {
  if (!prevBlock.simpleProps || !nextBlock.simpleProps) {
    return { reason: { code: "paragraph-properties", prevIndex: prevBlock.index, nextIndex: nextBlock.index } };
  }
  if (!isPlainParagraph(prevBlock) || !isPlainParagraph(nextBlock)) {
    return { reason: { code: "formatted-paragraph", prevIndex: prevBlock.index, nextIndex: nextBlock.index } };
  }
  if (!isUniqueInPrev(prevBlock.text, ctx)) {
    return { reason: { code: "ambiguous-anchor", prevIndex: prevBlock.index, nextIndex: nextBlock.index } };
  }
  return {
    patch: {
      type: "replaceParagraph",
      prevIndex: prevBlock.index,
      nextIndex: nextBlock.index,
      find: prevBlock.text,
      style: nextBlock.style,
      runs: runSegments(nextBlock)
    }
  };
}

function featureReasons(blocks, prevIndex, nextIndex) {
  const features = new Set();
  for (const block of blocks) {
    for (const feature of blockingFeatures(block)) features.add(feature);
  }
  return [...features].sort().map((feature) => ({ code: feature, prevIndex, nextIndex }));
}

function planModify(change, ctx) {
  const prevBlock = ctx.prev.blocks[change.prevIndex];
  const nextBlock = ctx.next.blocks[change.nextIndex];
  const reasons = featureReasons([prevBlock, nextBlock], change.prevIndex, change.nextIndex);
  if (reasons.length) return { reasons };
  if (prevBlock.kind !== "paragraph" || nextBlock.kind !== "paragraph") {
    return { reasons: [{ code: "block-kind", detail: prevBlock.kind + "->" + nextBlock.kind, prevIndex: change.prevIndex, nextIndex: change.nextIndex }] };
  }
  if (prevBlock.propsKey !== nextBlock.propsKey) {
    return { reasons: [{ code: "paragraph-properties", prevIndex: change.prevIndex, nextIndex: change.nextIndex }] };
  }
  if (prevBlock.skeleton === nextBlock.skeleton && prevBlock.runs.length === nextBlock.runs.length) {
    const changedRuns = [];
    prevBlock.runs.forEach((run, runIndex) => {
      if (run.text !== nextBlock.runs[runIndex].text) changedRuns.push(runIndex);
    });
    if (changedRuns.length === 0) {
      return { reasons: [{ code: "unclassified-change", prevIndex: change.prevIndex, nextIndex: change.nextIndex }] };
    }
    if (changedRuns.length === 1) {
      const runIndex = changedRuns[0];
      if (!prevBlock.runs[runIndex].inHyperlink && !nextBlock.runs[runIndex].inHyperlink) {
        const textPatch = planRunTextPatch(prevBlock.runs[runIndex].text, nextBlock.runs[runIndex].text, ctx);
        if (textPatch) {
          return {
            patches: [{
              type: "replaceText",
              prevIndex: change.prevIndex,
              nextIndex: change.nextIndex,
              runIndex,
              find: textPatch.find,
              replace: textPatch.replace
            }]
          };
        }
      }
    }
  }
  const replaced = planReplaceParagraph(prevBlock, nextBlock, ctx);
  return replaced.patch ? { patches: [replaced.patch] } : { reasons: [replaced.reason] };
}

function planDelete(change, ctx) {
  const block = ctx.prev.blocks[change.prevIndex];
  const reasons = featureReasons([block], change.prevIndex, undefined);
  if (reasons.length) return { reasons };
  if (block.kind !== "paragraph" || block.features.includes("numbering")) {
    return { reasons: [{ code: block.kind === "paragraph" ? "numbering" : "block-kind", detail: block.kind, prevIndex: change.prevIndex }] };
  }
  if (!isUniqueInPrev(block.text, ctx)) {
    return { reasons: [{ code: "ambiguous-anchor", prevIndex: change.prevIndex }] };
  }
  return { patches: [{ type: "deleteParagraph", prevIndex: change.prevIndex, find: block.text }] };
}

function planInsert(change, ctx) {
  const block = ctx.next.blocks[change.nextIndex];
  const reasons = featureReasons([block], undefined, change.nextIndex);
  if (reasons.length) return { reasons };
  if (block.kind !== "paragraph") {
    return { reasons: [{ code: "block-kind", detail: block.kind, nextIndex: change.nextIndex }] };
  }
  if (!block.simpleProps) {
    return { reasons: [{ code: "paragraph-properties", nextIndex: change.nextIndex }] };
  }
  if (!isPlainParagraph(block)) {
    return { reasons: [{ code: "formatted-paragraph", detail: block.kind, nextIndex: change.nextIndex }] };
  }
  const anchorIndex = change.nextIndex - 1;
  const anchor = anchorIndex >= 0 ? ctx.next.blocks[anchorIndex] : null;
  if (!anchor) {
    return { reasons: [{ code: "ambiguous-anchor", nextIndex: change.nextIndex }] };
  }
  const anchorFeatures = featureReasons([anchor], undefined, change.nextIndex);
  if (anchorFeatures.length) {
    return { reasons: anchorFeatures };
  }
  if (!isPlainParagraph(anchor) || !anchor.simpleProps) {
    return { reasons: [{ code: "unsafe-anchor", detail: anchor.kind, nextIndex: change.nextIndex }] };
  }
  const expectedInPrev = ctx.unchangedNext.has(anchorIndex) ? 1 : 0;
  if (countOccurrences(ctx.prevText, anchor.text, 2) !== expectedInPrev || countOccurrences(ctx.nextText, anchor.text, 2) !== 1) {
    return { reasons: [{ code: "ambiguous-anchor", nextIndex: change.nextIndex }] };
  }
  return {
    patches: [{
      type: "insertParagraph",
      nextIndex: change.nextIndex,
      after: anchor.text,
      style: block.style,
      runs: runSegments(block)
    }]
  };
}

function partReasons(prev, next) {
  const names = new Set([...prev.parts.keys(), ...next.parts.keys()]);
  return [...names].sort()
    .filter((name) => prev.parts.get(name) !== next.parts.get(name))
    .map((name) => ({ code: "part-changed", detail: name }));
}

function runsText(runs) {
  return runs.map((run) => run.text).join("");
}

function removeParagraphFromText(text, target) {
  const idx = text.indexOf(target);
  if (idx === -1) return text;
  const end = idx + target.length;
  if (end < text.length && text[end] === "\n") {
    return text.slice(0, idx) + text.slice(end + 1);
  }
  if (idx > 0 && text[idx - 1] === "\n") {
    return text.slice(0, idx - 1) + text.slice(end);
  }
  return text.slice(0, idx) + text.slice(end);
}

function verifyPatchSequence(patches, prevText, nextText) {
  const reasons = [];
  let simText = prevText;
  for (const patch of patches) {
    if (patch.type === "replaceText") {
      if (!patch.replace || patch.replace.length === 0) {
        reasons.push({ code: "empty-replacement", prevIndex: patch.prevIndex, nextIndex: patch.nextIndex });
        continue;
      }
      if (countOccurrences(simText, patch.find, 2) !== 1) {
        reasons.push({ code: "ambiguous-anchor", prevIndex: patch.prevIndex, nextIndex: patch.nextIndex });
        continue;
      }
      simText = simText.replace(patch.find, () => patch.replace);
    } else if (patch.type === "replaceParagraph") {
      if (countOccurrences(simText, patch.find, 2) !== 1) {
        reasons.push({ code: "ambiguous-anchor", prevIndex: patch.prevIndex, nextIndex: patch.nextIndex });
        continue;
      }
      const replacement = runsText(patch.runs);
      simText = simText.replace(patch.find, () => replacement);
    } else if (patch.type === "deleteParagraph") {
      if (countOccurrences(simText, patch.find, 2) !== 1) {
        reasons.push({ code: "ambiguous-anchor", prevIndex: patch.prevIndex });
        continue;
      }
      simText = removeParagraphFromText(simText, patch.find);
    } else if (patch.type === "insertParagraph") {
      if (countOccurrences(simText, patch.after, 2) !== 1) {
        reasons.push({ code: "ambiguous-anchor", nextIndex: patch.nextIndex });
        continue;
      }
      const inserted = runsText(patch.runs);
      simText = simText.replace(patch.after, () => patch.after + "\n" + inserted);
    }
  }
  if (reasons.length === 0 && simText !== nextText) {
    reasons.push({ code: "verification-mismatch" });
  }
  return reasons;
}

function summarize(changes, prev, next) {
  const stats = { prevBlocks: prev.document.blocks.length, nextBlocks: next.document.blocks.length, unchanged: 0, inserted: 0, deleted: 0, modified: 0 };
  for (const change of changes) {
    if (change.type === "insert") stats.inserted++;
    else if (change.type === "delete") stats.deleted++;
    else stats.modified++;
  }
  stats.unchanged = stats.prevBlocks - stats.deleted - stats.modified;
  return stats;
}

function finish(result, reasons) {
  const seen = new Set();
  const unique = [];
  for (const reason of reasons) {
    const id = JSON.stringify(reason);
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(reason);
  }
  if (unique.length) {
    return Object.assign(result, { action: "reload", reasons: unique.slice(0, MAX_REASONS), patches: [] });
  }
  return result;
}

function describeChange(change, prev, next) {
  const block = change.type === "insert" ? next.blocks[change.nextIndex] : prev.blocks[change.prevIndex];
  return Object.assign({}, change, { kind: block.kind });
}

function diffModels(prev, next, options = {}) {
  if (options.expectedFingerprint !== undefined && typeof options.expectedFingerprint !== "string") {
    throw new TypeError("expectedFingerprint must be a string.");
  }
  const maxChanges = Number.isInteger(options.maxChanges) && options.maxChanges >= 0 ? options.maxChanges : DEFAULT_MAX_CHANGES;
  const result = {
    action: "none",
    reasons: [],
    fingerprints: { prev: prev.fingerprint, next: next.fingerprint },
    stats: summarize([], prev, next),
    changes: [],
    patches: []
  };
  const reasons = [];
  if (options.expectedFingerprint !== undefined && options.expectedFingerprint !== prev.fingerprint) {
    reasons.push({ code: "fingerprint-mismatch" });
  }
  if (prev.fingerprint === next.fingerprint) {
    return finish(result, reasons);
  }
  reasons.push(...partReasons(prev, next));
  if (prev.document.envelopeKey !== next.document.envelopeKey) {
    reasons.push({ code: "document-envelope" });
  }
  const ops = diffSequences(prev.document.blocks.map((b) => b.key), next.document.blocks.map((b) => b.key));
  if (!ops) {
    reasons.push({ code: "diff-too-large" });
    result.stats.unchanged = 0;
    return finish(result, reasons);
  }
  const changes = groupChanges(ops);
  result.changes = changes.map((change) => describeChange(change, prev.document, next.document));
  result.stats = summarize(changes, prev, next);
  if (changes.length > maxChanges) {
    reasons.push({ code: "too-many-changes", detail: changes.length + ">" + maxChanges });
    return finish(result, reasons);
  }
  const ctx = {
    prev: prev.document,
    next: next.document,
    prevText: prev.document.fullText,
    nextText: next.document.fullText,
    unchangedNext: new Set(ops.filter((op) => op.type === "equal").map((op) => op.nextIndex))
  };
  const patches = [];
  for (const change of changes) {
    const planned = change.type === "modify" ? planModify(change, ctx)
      : change.type === "delete" ? planDelete(change, ctx)
        : planInsert(change, ctx);
    if (planned.reasons) reasons.push(...planned.reasons);
    if (planned.patches) patches.push(...planned.patches);
  }
  if (reasons.length === 0) {
    reasons.push(...verifyPatchSequence(patches, ctx.prevText, ctx.nextText));
  }
  result.action = "patch";
  result.patches = patches;
  return finish(result, reasons);
}

function diffDocx(prevBuffer, nextBuffer, options = {}) {
  let prev;
  let next;
  try {
    prev = loadDocx(prevBuffer);
    next = loadDocx(nextBuffer);
  } catch (err) {
    return {
      action: "reload",
      reasons: [{ code: "unreadable-docx", detail: err.message }],
      fingerprints: { prev: prev ? prev.fingerprint : null, next: null },
      stats: null,
      changes: [],
      patches: []
    };
  }
  return diffModels(prev, next, options);
}

module.exports = {
  FINGERPRINT_VERSION,
  DOCUMENT_PART,
  IGNORED_PARTS,
  RELOAD_FEATURES,
  DEFAULT_MAX_CHANGES,
  crc32,
  openZip,
  parseXml,
  parseDocumentXml,
  createDocxModel,
  loadDocx,
  fingerprintDocx,
  diffSequences,
  diffModels,
  diffDocx
};
