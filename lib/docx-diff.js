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
// Features that can never be patched in place; the change is held for an
// explicit user decision instead of opening a second window.
const HELD_FEATURES = new Set([
  "comment", "revision", "contentControl", "embedded", "textbox", "symbol"
]);
const ANCHOR_FEATURES = new Set(["hyperlink", "bookmark", "numbering"]);
const MAX_IMAGE_PATCH_BYTES = 8 * 1024 * 1024;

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

function findDescendant(node, name) {
  for (const child of elementChildren(node)) {
    if (child.name === name) return child;
    const found = findDescendant(child, name);
    if (found) return found;
  }
  return null;
}

function mathLinear(node) {
  // Convert the OMML shapes Pandoc emits for ordinary inline/display math to
  // WordCraft linear syntax. Returns null for structures we cannot prove.
  const convert = (cur) => {
    if (cur.name === "m:t") return nodeText(cur);
    if (cur.name === "m:r") {
      return elementChildren(cur).filter((c) => c.name === "m:t").map(nodeText).join("");
    }
    if (cur.name === "m:sSup" || cur.name === "m:sSub") {
      const base = elementChildren(cur).find((c) => c.name === "m:e");
      const script = elementChildren(cur).find((c) => c.name === (cur.name === "m:sSup" ? "m:sup" : "m:sub"));
      if (!base || !script) return null;
      const b = convertChildren(base);
      const s = convertChildren(script);
      if (b === null || s === null || !b || !s) return null;
      const op = cur.name === "m:sSup" ? "^" : "_";
      return (b.length > 1 ? "(" + b + ")" : b) + op + (s.length > 1 ? "(" + s + ")" : s);
    }
    if (cur.name === "m:sSubSup") {
      const base = elementChildren(cur).find((c) => c.name === "m:e");
      const sub = elementChildren(cur).find((c) => c.name === "m:sub");
      const sup = elementChildren(cur).find((c) => c.name === "m:sup");
      if (!base || !sub || !sup) return null;
      const b = convertChildren(base);
      const sb = convertChildren(sub);
      const sp = convertChildren(sup);
      if (b === null || sb === null || sp === null) return null;
      return b + "_(" + sb + ")^(" + sp + ")";
    }
    if (cur.name === "m:f") {
      const num = elementChildren(cur).find((c) => c.name === "m:num");
      const den = elementChildren(cur).find((c) => c.name === "m:den");
      if (!num || !den) return null;
      const n = convertChildren(num);
      const d = convertChildren(den);
      if (n === null || d === null || !n || !d) return null;
      return "(" + n + ")/(" + d + ")";
    }
    if (cur.name === "m:rad") {
      const deg = elementChildren(cur).find((c) => c.name === "m:deg");
      const e = elementChildren(cur).find((c) => c.name === "m:e");
      if (!e) return null;
      const body = convertChildren(e);
      if (body === null || !body) return null;
      const d = deg ? convertChildren(deg) : "";
      if (d === null) return null;
      return d ? "(" + body + ")^(1/(" + d + "))" : "sqrt(" + body + ")";
    }
    if (cur.name === "m:d") {
      const e = elementChildren(cur).find((c) => c.name === "m:e");
      if (!e) return null;
      const body = convertChildren(e);
      return body === null ? null : "(" + body + ")";
    }
    if (cur.name === "m:func") {
      const fName = elementChildren(cur).find((c) => c.name === "m:fName");
      const e = elementChildren(cur).find((c) => c.name === "m:e");
      if (!fName || !e) return null;
      const n = convertChildren(fName);
      const body = convertChildren(e);
      if (n === null || body === null) return null;
      return n + "(" + body + ")";
    }
    if (["m:oMath", "m:oMathPara", "m:e", "m:num", "m:den", "m:sup", "m:sub", "m:deg", "m:fName"].includes(cur.name)) {
      return convertChildren(cur);
    }
    if (cur.name.endsWith("Pr")) return "";
    return null;
  };
  const convertChildren = (cur) => {
    let out = "";
    for (const child of elementChildren(cur)) {
      const piece = convert(child);
      if (piece === null) return null;
      out += piece;
    }
    return out;
  };
  const linear = convert(node);
  return linear && linear.trim() ? linear : null;
}

function analyzeRun(run, hyperlink) {
  const children = elementChildren(run);
  const rPr = children.find((child) => child.name === "w:rPr") || null;
  const { simple: simpleProps, format } = summarizeRunProps(rPr);
  const plainChildren = children.every((child) => PLAIN_RUN_CHILDREN.has(child.name));
  const result = {
    text: inlineText(run),
    propsKey: rPr ? digest(canonicalXml(rPr, false)) : "",
    format,
    simple: simpleProps && plainChildren,
    inHyperlink: Boolean(hyperlink)
  };
  if (hyperlink) result.hyperlink = hyperlink;
  const footnoteRef = children.find((c) => c.name === "w:footnoteReference");
  if (footnoteRef) {
    result.footnoteId = footnoteRef.attrs["w:id"];
    result.simple = false;
  }
  if (children.some((c) => c.name === "w:footnoteRef" || c.name === "w:endnoteRef")) {
    result.noteMark = true;
    result.simple = false;
  }
  const endnoteRef = children.find((c) => c.name === "w:endnoteReference");
  if (endnoteRef) {
    result.endnoteId = endnoteRef.attrs["w:id"];
    result.simple = false;
  }
  const drawing = children.find((c) => c.name === "w:drawing" || c.name === "w:pict" || c.name === "w:object");
  if (drawing) {
    const blip = findDescendant(drawing, "a:blip");
    const extent = findDescendant(drawing, "wp:extent");
    const docPr = findDescendant(drawing, "wp:docPr");
    result.image = {
      embedId: blip ? blip.attrs["r:embed"] || null : null,
      widthPt: extent && extent.attrs.cx ? Number(extent.attrs.cx) / 12700 : null,
      heightPt: extent && extent.attrs.cy ? Number(extent.attrs.cy) / 12700 : null,
      alt: docPr ? docPr.attrs.descr || docPr.attrs.title || "" : ""
    };
    result.simple = false;
  }
  const instr = children.find((c) => c.name === "w:instrText");
  if (instr) {
    result.fieldInstr = nodeText(instr).trim();
    result.simple = false;
  }
  return result;
}

function collectRuns(paragraph) {
  const runs = [];
  const visit = (parent, hyperlink) => {
    for (const child of elementChildren(parent)) {
      if (child.name === "w:r") {
        runs.push(analyzeRun(child, hyperlink));
      } else if (child.name === "m:oMath" || child.name === "m:oMathPara") {
        runs.push({
          text: inlineText(child),
          propsKey: "",
          format: {},
          simple: false,
          inHyperlink: Boolean(hyperlink),
          equation: { linear: mathLinear(child), display: child.name === "m:oMathPara" }
        });
      } else if (RUN_CONTAINERS.has(child.name)) {
        let link = hyperlink;
        if (child.name === "w:hyperlink") {
          link = child.attrs["r:id"]
            ? { relId: child.attrs["r:id"] }
            : { anchor: child.attrs["w:anchor"] || "" };
        }
        if (child.name === "w:fldSimple" && child.attrs["w:instr"]) {
          runs.push({
            text: inlineText(child),
            propsKey: "",
            format: {},
            simple: false,
            inHyperlink: Boolean(hyperlink),
            fieldInstr: String(child.attrs["w:instr"]).trim()
          });
          continue;
        }
        visit(child, link);
      }
    }
  };
  visit(paragraph, null);
  return runs;
}

const SUPPORTED_PARA_PROPS = new Set([
  "w:pStyle", "w:jc", "w:spacing", "w:ind", "w:keepNext", "w:keepLines",
  "w:pageBreakBefore", "w:widowControl", "w:numPr", "w:contextualSpacing",
  "w:outlineLvl", "w:rPr", "w:sectPr", "w:shd", "w:pBdr"
]);

function twipsToPt(value) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.round((num / 20) * 100) / 100 : null;
}

function summarizeParaProps(pPr) {
  const props = {};
  let supported = true;
  let sectionBreak = false;
  if (!pPr) return { props, supported, sectionBreak };
  for (const prop of elementChildren(pPr)) {
    if (!SUPPORTED_PARA_PROPS.has(prop.name)) {
      supported = false;
      continue;
    }
    if (prop.name === "w:sectPr") sectionBreak = true;
    else if (prop.name === "w:jc") props.align = prop.attrs["w:val"] || null;
    else if (prop.name === "w:spacing") {
      if (prop.attrs["w:before"] !== undefined) props.spacingBeforePt = twipsToPt(prop.attrs["w:before"]);
      if (prop.attrs["w:after"] !== undefined) props.spacingAfterPt = twipsToPt(prop.attrs["w:after"]);
      if (prop.attrs["w:line"] !== undefined && (!prop.attrs["w:lineRule"] || prop.attrs["w:lineRule"] === "auto")) {
        props.lineSpacing = Math.round((Number(prop.attrs["w:line"]) / 240) * 1000) / 1000;
      } else if (prop.attrs["w:line"] !== undefined) {
        supported = false;
      }
    } else if (prop.name === "w:ind") {
      if (prop.attrs["w:left"] !== undefined) props.indentLeftPt = twipsToPt(prop.attrs["w:left"]);
      if (prop.attrs["w:right"] !== undefined) props.indentRightPt = twipsToPt(prop.attrs["w:right"]);
      if (prop.attrs["w:firstLine"] !== undefined) props.indentFirstLinePt = twipsToPt(prop.attrs["w:firstLine"]);
      if (prop.attrs["w:hanging"] !== undefined) props.indentFirstLinePt = -twipsToPt(prop.attrs["w:hanging"]);
    } else if (prop.name === "w:keepNext") props.keepNext = toggleValue(prop);
    else if (prop.name === "w:keepLines") props.keepLines = toggleValue(prop);
    else if (prop.name === "w:pageBreakBefore") props.pageBreakBefore = toggleValue(prop);
    else if (prop.name === "w:widowControl") props.widowControl = toggleValue(prop);
    else if (prop.name === "w:contextualSpacing") props.contextualSpacing = toggleValue(prop);
    else if (prop.name === "w:numPr") {
      const ilvl = elementChildren(prop).find((c) => c.name === "w:ilvl");
      const numId = elementChildren(prop).find((c) => c.name === "w:numId");
      props.list = {
        level: ilvl ? Number(ilvl.attrs["w:val"] || 0) : 0,
        numId: numId ? String(numId.attrs["w:val"]) : null
      };
    } else if (prop.name === "w:shd" || prop.name === "w:pBdr") {
      // Shading/borders are visual paragraph decoration we cannot reapply
      // faithfully through the patch commands we use.
      supported = false;
    }
  }
  return { props, supported, sectionBreak };
}

function analyzeParagraphNode(node) {
  const pPr = elementChildren(node).find((child) => child.name === "w:pPr") || null;
  const pStyle = pPr ? elementChildren(pPr).find((child) => child.name === "w:pStyle") : null;
  const { props, supported, sectionBreak } = summarizeParaProps(pPr);
  return {
    style: pStyle ? pStyle.attrs["w:val"] || null : null,
    propsKey: pPr ? digest(canonicalXml(pPr, false)) : "",
    simpleProps: !pPr || elementChildren(pPr).every((child) => SIMPLE_PARAGRAPH_PROPS.has(child.name)),
    paraProps: props,
    paraPropsSupported: supported,
    sectionBreak,
    runs: collectRuns(node),
    text: extractText(node)
  };
}

function analyzeTableNode(node) {
  const tblPr = elementChildren(node).find((c) => c.name === "w:tblPr") || null;
  const tblStyle = tblPr ? elementChildren(tblPr).find((c) => c.name === "w:tblStyle") : null;
  const rows = elementChildren(node).filter((c) => c.name === "w:tr").map((tr) => {
    const trPr = elementChildren(tr).find((c) => c.name === "w:trPr") || null;
    const header = Boolean(trPr && elementChildren(trPr).some((c) => c.name === "w:tblHeader" && toggleValue(c)));
    const cells = elementChildren(tr).filter((c) => c.name === "w:tc").map((tc) => {
      const tcPr = elementChildren(tc).find((c) => c.name === "w:tcPr") || null;
      const gridSpan = tcPr ? elementChildren(tcPr).find((c) => c.name === "w:gridSpan") : null;
      const vMerge = tcPr ? elementChildren(tcPr).find((c) => c.name === "w:vMerge") : null;
      return {
        gridSpan: gridSpan ? Number(gridSpan.attrs["w:val"] || 1) : 1,
        vMerge: Boolean(vMerge),
        paras: elementChildren(tc).filter((c) => c.name === "w:p").map(analyzeParagraphNode),
        nestedTables: elementChildren(tc).some((c) => c.name === "w:tbl")
      };
    });
    return { header, cells };
  });
  return {
    tableStyle: tblStyle ? tblStyle.attrs["w:val"] || null : null,
    rows
  };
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
  if (node.name === "w:bookmarkStart" || node.name === "w:bookmarkEnd") {
    block.bookmarkOnly = true;
  }
  if (kind === "paragraph") {
    Object.assign(block, analyzeParagraphNode(node));
    block.skeleton = digest(canonicalXml(node, true));
    block.toc = /^TOC\d*$/.test(block.style || "") ||
      block.runs.some((run) => run.fieldInstr && /^(TOC|PAGEREF)\b/.test(run.fieldInstr));
  }
  if (kind === "table") {
    Object.assign(block, analyzeTableNode(node));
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
  let offset = 0;
  for (const block of blocks) {
    block.offset = offset;
    offset += block.text.length + 1;
  }
  return {
    blocks,
    envelopeKey: digest(canonicalEnvelope(documentElement)),
    fullText: blocks.map((block) => block.text).join("\n")
  };
}

function parseRelationships(xmlText) {
  const rels = new Map();
  if (!xmlText) return rels;
  try {
    const root = parseXml(xmlText);
    const walk = (node) => {
      if (node.name === "Relationship" && node.attrs.Id) {
        rels.set(node.attrs.Id, {
          target: node.attrs.Target || "",
          type: node.attrs.Type || "",
          external: node.attrs.TargetMode === "External"
        });
      }
      for (const child of node.children || []) {
        if (isElement(child)) walk(child);
      }
    };
    walk(root);
  } catch (_) {
    void 0;
  }
  return rels;
}

function parseNotes(xmlText, elementName) {
  const notes = new Map();
  if (!xmlText) return notes;
  try {
    const root = parseXml(xmlText);
    const container = elementChildren(root)[0];
    if (!container) return notes;
    for (const note of elementChildren(container)) {
      if (note.name !== elementName) continue;
      const type = note.attrs["w:type"];
      if (type === "separator" || type === "continuationSeparator" || type === "continuationNotice") continue;
      const paras = elementChildren(note).filter((c) => c.name === "w:p").map(analyzeParagraphNode);
      notes.set(String(note.attrs["w:id"]), { paras });
    }
  } catch (_) {
    void 0;
  }
  return notes;
}

function parseNumbering(xmlText) {
  const numToAbstract = new Map();
  const abstracts = new Map();
  if (!xmlText) return { numToAbstract, abstracts };
  try {
    const root = parseXml(xmlText);
    const container = elementChildren(root)[0];
    if (!container) return { numToAbstract, abstracts };
    for (const child of elementChildren(container)) {
      if (child.name === "w:abstractNum") {
        const levels = new Map();
        for (const lvl of elementChildren(child).filter((c) => c.name === "w:lvl")) {
          const fmt = elementChildren(lvl).find((c) => c.name === "w:numFmt");
          const text = elementChildren(lvl).find((c) => c.name === "w:lvlText");
          levels.set(Number(lvl.attrs["w:ilvl"] || 0), {
            format: fmt ? fmt.attrs["w:val"] || null : null,
            text: text ? text.attrs["w:val"] || "" : ""
          });
        }
        abstracts.set(String(child.attrs["w:abstractNumId"]), levels);
      } else if (child.name === "w:num") {
        const abs = elementChildren(child).find((c) => c.name === "w:abstractNumId");
        if (abs) numToAbstract.set(String(child.attrs["w:numId"]), String(abs.attrs["w:val"]));
      }
    }
  } catch (_) {
    void 0;
  }
  return { numToAbstract, abstracts };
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
  const partData = new Map();
  for (const [name, value] of parts || new Map()) {
    if (name === DOCUMENT_PART || IGNORED_PARTS.has(name)) continue;
    partHashes.set(name, digest(value));
    partData.set(name, value);
  }
  const text = (name) => (partData.has(name) ? partData.get(name).toString("utf8") : null);
  return {
    document,
    parts: partHashes,
    partData,
    rels: parseRelationships(text("word/_rels/document.xml.rels")),
    footnotes: parseNotes(text("word/footnotes.xml"), "w:footnote"),
    endnotes: parseNotes(text("word/endnotes.xml"), "w:endnote"),
    numbering: parseNumbering(text("word/numbering.xml")),
    fingerprint: computeFingerprint(document, partHashes)
  };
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

function heldFeatures(block) {
  return block.features.filter((feature) => HELD_FEATURES.has(feature));
}

function runsText(runs) {
  return runs.map((run) => run.text).join("");
}

function occurrenceAt(fullText, needle, position) {
  if (!needle) return 1;
  let count = 0;
  let from = 0;
  for (;;) {
    const found = fullText.indexOf(needle, from);
    if (found === -1 || found > position) break;
    count++;
    if (found === position) return count;
    from = found + 1;
  }
  return Math.max(count, 1);
}

function resolveLink(run, model) {
  if (!run.hyperlink) return null;
  if (run.hyperlink.anchor !== undefined) return { anchor: run.hyperlink.anchor };
  const rel = model && model.rels ? model.rels.get(run.hyperlink.relId) : null;
  if (rel && rel.external) return { url: rel.target };
  if (rel) return { url: rel.target };
  return null;
}

function noteText(note) {
  if (!note || note.paras.length !== 1) return null;
  const para = note.paras[0];
  const segments = [];
  for (const run of para.runs) {
    if (run.footnoteId !== undefined || run.endnoteId !== undefined || run.noteMark) continue;
    if (run.image || run.equation || run.fieldInstr) return null;
    if (!run.simple && !run.hyperlink) return null;
    segments.push(run);
  }
  const text = segments.map((run) => run.text).join("").replace(/^\s+/, "");
  return text || null;
}

// Convert analyzed runs into patch segments live.js can type. Returns null
// when a run carries something we cannot reproduce faithfully.
function runSegments(block, model) {
  const segments = [];
  for (const run of block.runs) {
    if (run.footnoteId !== undefined || run.endnoteId !== undefined) {
      const notes = run.footnoteId !== undefined ? model.footnotes : model.endnotes;
      const text = noteText(notes ? notes.get(String(run.footnoteId ?? run.endnoteId)) : null);
      if (text === null) return null;
      segments.push({
        text: "",
        [run.footnoteId !== undefined ? "footnote" : "endnote"]: { text }
      });
      continue;
    }
    if (run.equation) {
      if (!run.equation.linear) return null;
      segments.push({ text: run.text, equation: { linear: run.equation.linear, display: run.equation.display } });
      continue;
    }
    if (run.image) return null;
    if (run.fieldInstr) return null;
    if (!run.simple && !run.hyperlink) return null;
    if (run.text.length === 0) continue;
    const segment = Object.assign({ text: run.text }, run.format);
    if (segment.style === "Hyperlink" && run.hyperlink) delete segment.style;
    if (run.hyperlink) {
      const link = resolveLink(run, model);
      if (!link) return null;
      segment.link = link;
    }
    segments.push(segment);
  }
  return segments;
}

function isPatchableParagraph(block, model) {
  if (block.kind !== "paragraph" || block.toc) return false;
  if (heldFeatures(block).length) return false;
  if (block.features.includes("field") || block.features.includes("section")) return false;
  if (!block.paraPropsSupported) return false;
  return runSegments(block, model) !== null;
}

function isAnchorParagraph(block) {
  return block && block.kind === "paragraph" && !block.toc &&
    isSelectableText(block.text) &&
    !block.features.some((f) => ["field", "note", "math", "image", "comment", "revision", "section", "contentControl", "textbox", "embedded", "symbol"].includes(f));
}

function listKind(block, model) {
  const list = block.paraProps && block.paraProps.list;
  if (!list) return null;
  let format = null;
  if (model && model.numbering && list.numId !== null) {
    const abstractId = model.numbering.numToAbstract.get(String(list.numId));
    const levels = abstractId !== undefined ? model.numbering.abstracts.get(String(abstractId)) : null;
    const level = levels ? levels.get(list.level) : null;
    if (level) format = level.format;
  }
  if (format === "bullet") return "bullet";
  if (format === "decimal") return "numbered";
  if (format === "upperLetter") return "upperLetter";
  if (format === "lowerLetter") return "lowerLetter";
  if (format === "upperRoman") return "upperRoman";
  if (format === "lowerRoman") return "lowerRoman";
  // Pandoc lists without a resolvable numbering definition: the Compact
  // style alone does not say bullet vs number, so this is not provable.
  return null;
}

function paraPatchProps(block, model) {
  const props = Object.assign({}, block.paraProps);
  if (props.list) {
    const kind = listKind(block, model);
    if (!kind) return null;
    props.list = { kind, level: props.list.level };
  }
  return props;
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

function planRunTextPatch(before, after) {
  if (after.length === 0) return null;
  const prefix = commonPrefixLength(before, after);
  const suffix = commonSuffixLength(before, after, prefix);
  let { left, right } = snapTokenBounds(before, prefix, before.length - suffix);
  for (;;) {
    const find = before.slice(left, right);
    const replace = after.slice(left, after.length - (before.length - right));
    if (find.length > 0 && replace.length > 0 && !/[\r\n]/.test(find) && !/[\r\n]/.test(replace)) {
      return { find, replace, offset: left };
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

function featureReasons(blocks, prevIndex, nextIndex) {
  const features = new Set();
  for (const block of blocks) {
    for (const feature of heldFeatures(block)) features.add(feature);
  }
  return [...features].sort().map((feature) => ({ code: feature, prevIndex, nextIndex }));
}

function isIgnorableBlock(block) {
  return Boolean(block.bookmarkOnly) || (block.kind === "other" && block.text === "" && block.features.length === 0);
}

function isSectionBreakBlock(block) {
  return block.kind === "section" || (block.kind === "paragraph" && block.sectionBreak && block.text.trim() === "");
}

function planReplaceParagraph(prevBlock, nextBlock, ctx) {
  if (!isPatchableParagraph(prevBlock, ctx.prevModel) || !isPatchableParagraph(nextBlock, ctx.nextModel)) {
    const feature = [...heldFeatures(prevBlock), ...heldFeatures(nextBlock)][0];
    if (feature) return { reasons: [{ code: feature, prevIndex: prevBlock.index, nextIndex: nextBlock.index }] };
    if (!prevBlock.paraPropsSupported || !nextBlock.paraPropsSupported) {
      return { reasons: [{ code: "paragraph-properties", prevIndex: prevBlock.index, nextIndex: nextBlock.index }] };
    }
    return { reasons: [{ code: "formatted-paragraph", prevIndex: prevBlock.index, nextIndex: nextBlock.index }] };
  }
  if (!isSelectableText(prevBlock.text) && prevBlock.text.length === 0) {
    return { reasons: [{ code: "ambiguous-anchor", prevIndex: prevBlock.index, nextIndex: nextBlock.index }] };
  }
  const paraProps = paraPatchProps(nextBlock, ctx.nextModel);
  if (paraProps === null) {
    return { reasons: [{ code: "numbering", prevIndex: prevBlock.index, nextIndex: nextBlock.index }] };
  }
  // Multiline paragraph (cover title, chapter heading): select by the
  // first line, live.js replaces the whole paragraph from there.
  const find = prevBlock.text.split("\n")[0];
  if (!find) {
    return { reasons: [{ code: "ambiguous-anchor", prevIndex: prevBlock.index, nextIndex: nextBlock.index }] };
  }
  const segments = runSegments(nextBlock, ctx.nextModel);
  return {
    patches: [{
      type: "replaceParagraph",
      prevIndex: prevBlock.index,
      nextIndex: nextBlock.index,
      find,
      fullFind: prevBlock.text,
      occurrence: occurrenceAt(ctx.prevText, find, prevBlock.offset),
      style: nextBlock.style,
      paraProps,
      runs: segments.length ? segments : [{ text: "" }]
    }]
  };
}

function planModify(change, ctx) {
  const prevBlock = ctx.prev.blocks[change.prevIndex];
  const nextBlock = ctx.next.blocks[change.nextIndex];
  if (isIgnorableBlock(prevBlock) && isIgnorableBlock(nextBlock)) return { patches: [], ignored: true };
  if (prevBlock.toc || nextBlock.toc) return { patches: [], ignored: true, needsFieldUpdate: true };
  if (isSectionBreakBlock(prevBlock) && isSectionBreakBlock(nextBlock)) {
    return { reasons: [{ code: "section", prevIndex: change.prevIndex, nextIndex: change.nextIndex }] };
  }
  const reasons = featureReasons([prevBlock, nextBlock], change.prevIndex, change.nextIndex);
  if (reasons.length) return { reasons };
  if (prevBlock.kind === "table" && nextBlock.kind === "table") {
    return planModifyTable(prevBlock, nextBlock, ctx);
  }
  if (prevBlock.kind !== "paragraph" || nextBlock.kind !== "paragraph") {
    return { reasons: [{ code: "block-kind", detail: prevBlock.kind + "->" + nextBlock.kind, prevIndex: change.prevIndex, nextIndex: change.nextIndex }] };
  }
  if (prevBlock.features.includes("image") || nextBlock.features.includes("image")) {
    return { reasons: [{ code: "image", prevIndex: change.prevIndex, nextIndex: change.nextIndex }] };
  }
  if (prevBlock.features.includes("math") || nextBlock.features.includes("math")) {
    // A display equation whose linear form is provable can be replaced as a
    // paragraph; anything else is held.
    const prevSeg = runSegments(prevBlock, ctx.prevModel);
    const nextSeg = runSegments(nextBlock, ctx.nextModel);
    if (prevSeg && nextSeg && prevBlock.text && nextBlock.text) {
      return planReplaceParagraph(prevBlock, nextBlock, ctx);
    }
    return { reasons: [{ code: "math", prevIndex: change.prevIndex, nextIndex: change.nextIndex }] };
  }
  if (prevBlock.features.includes("field") || nextBlock.features.includes("field")) {
    return { reasons: [{ code: "field", prevIndex: change.prevIndex, nextIndex: change.nextIndex }] };
  }
  // Fast path: same skeleton, one plain run changed.
  if (prevBlock.propsKey === nextBlock.propsKey &&
      prevBlock.skeleton === nextBlock.skeleton &&
      prevBlock.runs.length === nextBlock.runs.length) {
    const changedRuns = [];
    prevBlock.runs.forEach((run, runIndex) => {
      if (run.text !== nextBlock.runs[runIndex].text) changedRuns.push(runIndex);
    });
    if (changedRuns.length === 1) {
      const runIndex = changedRuns[0];
      const prevRun = prevBlock.runs[runIndex];
      const nextRun = nextBlock.runs[runIndex];
      if (!prevRun.inHyperlink && !nextRun.inHyperlink && prevRun.simple && nextRun.simple) {
        const textPatch = planRunTextPatch(prevRun.text, nextRun.text);
        if (textPatch) {
          let runOffset = 0;
          for (let i = 0; i < runIndex; i++) runOffset += prevBlock.runs[i].text.length;
          // A short find that repeats in the document breaks occurrence
          // counting once an earlier patch in the same save removes one
          // copy. Widen to the whole run so the anchor stays stable.
          let find = textPatch.find;
          let replace = textPatch.replace;
          let findOffset = textPatch.offset;
          const repeats = ctx.prevText.split(find).length - 1;
          if (repeats > 1 && prevRun.text !== find && !/[\r\n]/.test(prevRun.text)) {
            find = prevRun.text;
            replace = nextRun.text;
            findOffset = 0;
          }
          return {
            patches: [{
              type: "replaceText",
              prevIndex: change.prevIndex,
              nextIndex: change.nextIndex,
              runIndex,
              find,
              replace,
              occurrence: occurrenceAt(ctx.prevText, find, prevBlock.offset + runOffset + findOffset)
            }]
          };
        }
      }
    }
    if (changedRuns.length === 0 && prevBlock.key !== nextBlock.key) {
      // Only non-text XML changed (bookmark ids are already ignored in the
      // key); treat a pure formatting-identical change as a paragraph
      // replace so style/props land, unless nothing visible changed.
      if (prevBlock.text === nextBlock.text && prevBlock.style === nextBlock.style &&
          JSON.stringify(prevBlock.paraProps) === JSON.stringify(nextBlock.paraProps)) {
        return { patches: [], ignored: true };
      }
    }
  }
  return planReplaceParagraph(prevBlock, nextBlock, ctx);
}

function tableShape(block) {
  return block.rows.map((row) => row.cells.length).join(",");
}

function planModifyTable(prevBlock, nextBlock, ctx) {
  if (tableShape(prevBlock) !== tableShape(nextBlock) || prevBlock.rows.length !== nextBlock.rows.length) {
    return { reasons: [{ code: "table-structure", prevIndex: prevBlock.index, nextIndex: nextBlock.index }] };
  }
  const patches = [];
  // Offset of every cell paragraph inside the table block text, mirroring
  // extractText: non-empty paragraph texts joined with "\n" in document
  // order. Without this, two cells with identical text (e.g. "0", "N/A")
  // anchor to the first cell and the patch overwrites the wrong one.
  const paraOffsets = new Map();
  {
    let cursor = 0;
    let first = true;
    for (let r = 0; r < prevBlock.rows.length; r++) {
      for (let c = 0; c < prevBlock.rows[r].cells.length; c++) {
        const cell = prevBlock.rows[r].cells[c];
        for (let p = 0; p < cell.paras.length; p++) {
          const text = cell.paras[p].text;
          if (!text) continue;
          if (!first) cursor += 1;
          first = false;
          paraOffsets.set(r + ":" + c + ":" + p, cursor);
          cursor += text.length;
        }
      }
    }
  }
  // Occurrences are computed against a working copy that already has
  // earlier cell patches applied: editing two identical cells in one
  // save shifts later occurrences, and planning against the static
  // previous text would target the wrong cell.
  let workingText = ctx.prevText;
  let workingShift = 0;
  for (let r = 0; r < prevBlock.rows.length; r++) {
    for (let c = 0; c < prevBlock.rows[r].cells.length; c++) {
      const prevCell = prevBlock.rows[r].cells[c];
      const nextCell = nextBlock.rows[r].cells[c];
      if (prevCell.nestedTables || nextCell.nestedTables || prevCell.gridSpan !== nextCell.gridSpan ||
          prevCell.vMerge !== nextCell.vMerge || prevCell.paras.length !== nextCell.paras.length) {
        return { reasons: [{ code: "table-structure", prevIndex: prevBlock.index, nextIndex: nextBlock.index }] };
      }
      for (let p = 0; p < prevCell.paras.length; p++) {
        const prevPara = prevCell.paras[p];
        const nextPara = nextCell.paras[p];
        if (prevPara.text === nextPara.text && prevPara.style === nextPara.style &&
            JSON.stringify(prevPara.runs) === JSON.stringify(nextPara.runs)) continue;
        const fakePrev = Object.assign({ kind: "paragraph", index: prevBlock.index, features: [], toc: false, offset: prevBlock.offset }, prevPara);
        const fakeNext = Object.assign({ kind: "paragraph", index: nextBlock.index, features: [], toc: false, offset: nextBlock.offset }, nextPara);
        if (!isSelectableText(prevPara.text) || !isPatchableParagraph(fakeNext, ctx.nextModel)) {
          return { reasons: [{ code: "table-cell", prevIndex: prevBlock.index, nextIndex: nextBlock.index }] };
        }
        const cellRuns = runSegments(fakeNext, ctx.nextModel);
        const cellOccurrence = occurrenceAt(
          workingText,
          prevPara.text,
          prevBlock.offset + workingShift + (paraOffsets.get(r + ":" + c + ":" + p) || 0)
        );
        patches.push({
          type: "replaceParagraph",
          prevIndex: prevBlock.index,
          nextIndex: nextBlock.index,
          find: prevPara.text,
          fullFind: prevPara.text,
          occurrence: cellOccurrence,
          style: nextPara.style,
          paraProps: paraPatchProps(fakeNext, ctx.nextModel) || {},
          runs: cellRuns,
          inTable: true
        });
        const simulated = replaceNth(workingText, prevPara.text, runsText(cellRuns), cellOccurrence);
        if (simulated !== null) {
          workingShift += simulated.length - workingText.length;
          workingText = simulated;
        }
        void fakePrev;
      }
    }
  }
  if (patches.length === 0) {
    return { reasons: [{ code: "table", prevIndex: prevBlock.index, nextIndex: nextBlock.index }] };
  }
  return { patches };
}

function planDelete(change, ctx) {
  const block = ctx.prev.blocks[change.prevIndex];
  if (isIgnorableBlock(block)) return { patches: [], ignored: true };
  if (block.toc) return { patches: [], ignored: true, needsFieldUpdate: true };
  if (isSectionBreakBlock(block)) return { patches: [], ignored: true, sectionRemoved: true };
  const reasons = featureReasons([block], change.prevIndex, undefined);
  if (reasons.length) return { reasons };
  if (block.kind === "table") {
    return { reasons: [{ code: "table", prevIndex: change.prevIndex }] };
  }
  if (block.kind !== "paragraph") {
    return { reasons: [{ code: "block-kind", detail: block.kind, prevIndex: change.prevIndex }] };
  }
  if (block.features.includes("image")) return { reasons: [{ code: "image", prevIndex: change.prevIndex }] };
  if (block.features.includes("math")) return { reasons: [{ code: "math", prevIndex: change.prevIndex }] };
  if (block.features.includes("field")) return { reasons: [{ code: "field", prevIndex: change.prevIndex }] };
  const find = block.text.split("\n")[0];
  if (!find) return { reasons: [{ code: "ambiguous-anchor", prevIndex: change.prevIndex }] };
  const laterBlocks = ctx.prev.blocks.slice(change.prevIndex + 1)
    .filter((b) => !isIgnorableBlock(b) && !isSectionBreakBlock(b) && b.kind !== "section");
  return {
    patches: [{
      type: "deleteParagraph",
      prevIndex: change.prevIndex,
      find,
      fullFind: block.text,
      occurrence: occurrenceAt(ctx.prevText, find, block.offset),
      isLastBlock: laterBlocks.length === 0
    }]
  };
}

function findInsertAnchor(change, ctx) {
  // Walk backwards in the next document past ignorable/TOC/section blocks
  // to a paragraph that already exists in the preview (unchanged, modified,
  // or inserted earlier in this same patch sequence).
  for (let i = change.nextIndex - 1; i >= 0; i--) {
    const candidate = ctx.next.blocks[i];
    if (isIgnorableBlock(candidate) || candidate.toc || isSectionBreakBlock(candidate)) continue;
    if (ctx.insertedNext.has(i)) {
      return { anchorBlock: candidate, anchorIndex: i, chained: true };
    }
    if (isAnchorParagraph(candidate)) {
      // The anchor text must exist in the previous document at a known
      // occurrence, unless the anchor paragraph itself is being modified
      // in this sequence (its new text will exist by patch time).
      const modified = ctx.changes.some((c) => c.type === "modify" && c.nextIndex === i);
      if (modified) return { anchorBlock: candidate, anchorIndex: i, chained: false, anchorIsNewText: true };
      const prevIdx = ctx.unchangedNextToPrev.get(i);
      if (prevIdx !== undefined) {
        const prevBlock = ctx.prev.blocks[prevIdx];
        return { anchorBlock: candidate, anchorIndex: i, chained: false, occurrence: occurrenceAt(ctx.prevText, candidate.text, prevBlock.offset) };
      }
      continue;
    }
    if (candidate.kind === "table" && ctx.insertedNext.has(i)) {
      return { anchorBlock: candidate, anchorIndex: i, chained: true };
    }
    // A complex block we cannot anchor on: keep walking to an earlier
    // paragraph only if everything between is ignorable, which the loop
    // already guarantees; a real complex block stops the search.
    return null;
  }
  return null;
}

function findInsertBeforeAnchor(change, ctx) {
  for (let i = change.nextIndex + 1; i < ctx.next.blocks.length; i++) {
    const candidate = ctx.next.blocks[i];
    if (isIgnorableBlock(candidate) || candidate.toc || isSectionBreakBlock(candidate)) continue;
    if (ctx.insertedNext.has(i)) continue;
    if (!isAnchorParagraph(candidate)) return null;
    const prevIdx = ctx.unchangedNextToPrev.get(i);
    if (prevIdx === undefined) return null;
    const prevBlock = ctx.prev.blocks[prevIdx];
    return { anchorBlock: candidate, anchorIndex: i, occurrence: occurrenceAt(ctx.prevText, candidate.text, prevBlock.offset) };
  }
  return null;
}

function imagePatchData(block, model) {
  const imageRun = block.runs.find((run) => run.image);
  if (!imageRun || !imageRun.image.embedId) return null;
  const rel = model.rels ? model.rels.get(imageRun.image.embedId) : null;
  if (!rel || rel.external) return null;
  const partName = rel.target.startsWith("/")
    ? rel.target.slice(1)
    : "word/" + rel.target.replace(/^\.\//, "");
  const data = model.partData ? model.partData.get(partName) : null;
  if (!data || data.length === 0 || data.length > MAX_IMAGE_PATCH_BYTES) return null;
  return {
    dataBase64: data.toString("base64"),
    widthPt: imageRun.image.widthPt ? Math.round(imageRun.image.widthPt * 100) / 100 : null,
    alt: imageRun.image.alt || ""
  };
}

function planInsert(change, ctx) {
  const block = ctx.next.blocks[change.nextIndex];
  if (isIgnorableBlock(block)) return { patches: [], ignored: true };
  if (block.toc) return { patches: [], ignored: true, needsFieldUpdate: true };
  if (isSectionBreakBlock(block)) return { patches: [], ignored: true, sectionInserted: true };
  const reasons = featureReasons([block], undefined, change.nextIndex);
  if (reasons.length) return { reasons };

  const anchor = findInsertAnchor(change, ctx);
  const beforeAnchor = anchor ? null : findInsertBeforeAnchor(change, ctx);
  if (!anchor && !beforeAnchor) {
    return { reasons: [{ code: "ambiguous-anchor", nextIndex: change.nextIndex }] };
  }
  const anchorFields = anchor
    ? (anchor.chained
        ? { after: null, chained: true }
        : { after: anchor.anchorBlock.text, occurrence: anchor.occurrence || 1 })
    : { before: beforeAnchor.anchorBlock.text, occurrence: beforeAnchor.occurrence || 1 };

  if (block.kind === "table") {
    if (beforeAnchor) return { reasons: [{ code: "table", nextIndex: change.nextIndex }] };
    const rows = [];
    for (const row of block.rows) {
      const cells = [];
      for (const cell of row.cells) {
        if (cell.nestedTables || cell.gridSpan !== 1 || cell.vMerge || cell.paras.length !== 1) {
          return { reasons: [{ code: "table-structure", nextIndex: change.nextIndex }] };
        }
        const para = cell.paras[0];
        const fake = Object.assign({ kind: "paragraph", features: [], toc: false }, para);
        const segments = runSegments(fake, ctx.nextModel);
        if (segments === null) return { reasons: [{ code: "table-cell", nextIndex: change.nextIndex }] };
        cells.push({ style: para.style, runs: segments });
      }
      rows.push({ header: row.header, cells });
    }
    if (rows.length === 0 || rows[0].cells.length === 0) {
      return { reasons: [{ code: "table-structure", nextIndex: change.nextIndex }] };
    }
    return {
      patches: [Object.assign({
        type: "insertTable",
        nextIndex: change.nextIndex,
        style: block.tableStyle,
        rows
      }, anchorFields)]
    };
  }

  if (block.kind !== "paragraph") {
    return { reasons: [{ code: "block-kind", detail: block.kind, nextIndex: change.nextIndex }] };
  }
  if (block.features.includes("field")) {
    return { reasons: [{ code: "field", nextIndex: change.nextIndex }] };
  }
  if (block.features.includes("image")) {
    if (beforeAnchor) return { reasons: [{ code: "image", nextIndex: change.nextIndex }] };
    const image = imagePatchData(block, ctx.nextModel);
    if (!image) return { reasons: [{ code: "image", nextIndex: change.nextIndex }] };
    const patch = Object.assign({
      type: "insertImage",
      nextIndex: change.nextIndex,
      style: block.style,
      image
    }, anchorFields);
    // Consume a following caption paragraph into the same patch so the
    // caret chain stays deterministic.
    const captionChange = ctx.changes.find((c) => c.type === "insert" && c.nextIndex === change.nextIndex + 1);
    if (captionChange) {
      const caption = ctx.next.blocks[captionChange.nextIndex];
      if (caption.kind === "paragraph" && /caption/i.test(caption.style || "") && isPatchableParagraph(caption, ctx.nextModel)) {
        patch.caption = {
          style: caption.style,
          paraProps: paraPatchProps(caption, ctx.nextModel) || {},
          runs: runSegments(caption, ctx.nextModel)
        };
        ctx.consumedNext.add(captionChange.nextIndex);
      }
    }
    return { patches: [patch] };
  }
  if (!block.paraPropsSupported) {
    return { reasons: [{ code: "paragraph-properties", nextIndex: change.nextIndex }] };
  }
  const segments = runSegments(block, ctx.nextModel);
  if (segments === null) {
    const feature = block.features.includes("math") ? "math" : "formatted-paragraph";
    return { reasons: [{ code: feature, nextIndex: change.nextIndex }] };
  }
  const paraProps = paraPatchProps(block, ctx.nextModel);
  if (paraProps === null) {
    return { reasons: [{ code: "numbering", nextIndex: change.nextIndex }] };
  }
  if (segments.length === 0 && block.text === "") {
    // Empty inserted paragraph: still patchable as a blank paragraph.
    segments.push({ text: "" });
  }
  const type = beforeAnchor ? "insertParagraphBefore" : "insertParagraph";
  return {
    patches: [Object.assign({
      type,
      nextIndex: change.nextIndex,
      style: block.style,
      paraProps,
      runs: segments
    }, anchorFields)]
  };
}

function partReasons(prev, next, patches) {
  const names = new Set([...prev.parts.keys(), ...next.parts.keys()]);
  const changed = [...names].sort().filter((name) => prev.parts.get(name) !== next.parts.get(name));
  const covered = new Set();
  const hasList = patches.some((p) => p.paraProps && p.paraProps.list);
  const hasFootnote = patches.some((p) => (p.runs || []).some((r) => r.footnote || r.endnote));
  const hasImage = patches.some((p) => p.type === "insertImage");
  const hasLink = patches.some((p) => (p.runs || []).some((r) => r.link));
  const hasTable = patches.some((p) => p.type === "insertTable");
  for (const name of changed) {
    if (name === "word/numbering.xml" && (hasList || hasTable)) covered.add(name);
    if ((name === "word/footnotes.xml" || name === "word/endnotes.xml" ||
         name === "word/_rels/footnotes.xml.rels" || name === "word/_rels/endnotes.xml.rels") && hasFootnote) covered.add(name);
    if ((name.startsWith("word/media/") || name === "[Content_Types].xml") && hasImage) covered.add(name);
    if (name === "word/_rels/document.xml.rels" && (hasImage || hasLink || hasFootnote)) covered.add(name);
    if (name === "word/_rels/footnotes.xml.rels" && hasLink) covered.add(name);
  }
  return changed.filter((name) => !covered.has(name)).map((name) => ({ code: "part-changed", detail: name }));
}

function removeParagraphFromText(text, target, occurrence) {
  let idx = -1;
  let from = 0;
  for (let i = 0; i < (occurrence || 1); i++) {
    idx = text.indexOf(target, from);
    if (idx === -1) return text;
    from = idx + 1;
  }
  const end = idx + target.length;
  if (end < text.length && text[end] === "\n") return text.slice(0, idx) + text.slice(end + 1);
  if (idx > 0 && text[idx - 1] === "\n") return text.slice(0, idx - 1) + text.slice(end);
  return text.slice(0, idx) + text.slice(end);
}

function replaceNth(text, find, replace, occurrence) {
  let idx = -1;
  let from = 0;
  for (let i = 0; i < (occurrence || 1); i++) {
    idx = text.indexOf(find, from);
    if (idx === -1) return null;
    from = idx + 1;
  }
  return text.slice(0, idx) + replace + text.slice(idx + find.length);
}

function verifyPatchSequence(patches, prevText, nextText, ctx) {
  // Simulate the text-level effect. TOC lines, section breaks, table cell
  // separators and object paragraphs (image/equation) do not map 1:1 onto
  // model fullText, so verification is exact only when every change was a
  // plain text paragraph change; otherwise it checks each patch anchor
  // exists at apply time.
  const reasons = [];
  let simText = prevText;
  let exact = true;
  for (const patch of patches) {
    if (patch.type === "replaceText") {
      const replaced = replaceNth(simText, patch.find, patch.replace, patch.occurrence);
      if (replaced === null) reasons.push({ code: "ambiguous-anchor", prevIndex: patch.prevIndex, nextIndex: patch.nextIndex });
      else simText = replaced;
    } else if (patch.type === "replaceParagraph") {
      const replacement = runsText(patch.runs);
      const replaced = replaceNth(simText, patch.fullFind || patch.find, replacement, patch.occurrence);
      if (replaced === null) {
        reasons.push({ code: "ambiguous-anchor", prevIndex: patch.prevIndex, nextIndex: patch.nextIndex });
      } else simText = replaced;
      if ((patch.runs || []).some((r) => r.footnote || r.endnote || r.equation || r.link)) exact = false;
    } else if (patch.type === "deleteParagraph") {
      simText = removeParagraphFromText(simText, patch.fullFind || patch.find, patch.occurrence);
    } else if (patch.type === "insertParagraph") {
      const inserted = runsText(patch.runs);
      if (patch.chained || patch.after === null) {
        exact = false;
      } else {
        const replaced = replaceNth(simText, patch.after, patch.after + "\n" + inserted, patch.occurrence);
        if (replaced === null) reasons.push({ code: "ambiguous-anchor", nextIndex: patch.nextIndex });
        else simText = replaced;
      }
      if ((patch.runs || []).some((r) => r.footnote || r.endnote || r.equation || r.link)) exact = false;
    } else if (patch.type === "insertParagraphBefore") {
      const inserted = runsText(patch.runs);
      const replaced = replaceNth(simText, patch.before, inserted + "\n" + patch.before, patch.occurrence);
      if (replaced === null) reasons.push({ code: "ambiguous-anchor", nextIndex: patch.nextIndex });
      else simText = replaced;
    } else {
      exact = false;
    }
  }
  if (ctx && (ctx.ignoredToc || ctx.sectionChanged || ctx.ignoredAny)) exact = false;
  if (exact && reasons.length === 0 && simText !== nextText) {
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
    return Object.assign(result, { action: "held", reasons: unique.slice(0, MAX_REASONS), patches: [] });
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
    patches: [],
    needsFieldUpdate: false
  };
  const reasons = [];
  if (options.expectedFingerprint !== undefined && options.expectedFingerprint !== prev.fingerprint) {
    reasons.push({ code: "fingerprint-mismatch" });
  }
  if (prev.fingerprint === next.fingerprint) {
    return finish(result, reasons);
  }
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
  const unchangedNextToPrev = new Map();
  const unchangedNext = new Set();
  for (const op of ops) {
    if (op.type === "equal") {
      unchangedNext.add(op.nextIndex);
      unchangedNextToPrev.set(op.nextIndex, op.prevIndex);
    }
  }
  const ctx = {
    prev: prev.document,
    next: next.document,
    prevModel: prev,
    nextModel: next,
    prevText: prev.document.fullText,
    nextText: next.document.fullText,
    unchangedNext,
    unchangedNextToPrev,
    changes,
    insertedNext: new Set(),
    consumedNext: new Set(),
    ignoredToc: false,
    ignoredAny: false,
    sectionChanged: false
  };
  const patches = [];
  let sectionInsertedAt = null;
  for (const change of changes) {
    if (change.type === "insert" && ctx.consumedNext.has(change.nextIndex)) continue;
    const planned = change.type === "modify" ? planModify(change, ctx)
      : change.type === "delete" ? planDelete(change, ctx)
        : planInsert(change, ctx);
    if (planned.ignored) ctx.ignoredAny = true;
    if (planned.needsFieldUpdate) {
      result.needsFieldUpdate = true;
      ctx.ignoredToc = true;
    }
    if (planned.sectionInserted) {
      ctx.sectionChanged = true;
      sectionInsertedAt = patches.length;
    }
    if (planned.sectionRemoved) ctx.sectionChanged = true;
    if (planned.reasons) reasons.push(...planned.reasons);
    if (planned.patches && planned.patches.length) {
      // A section break inserted before this patch (first bibliography)
      // becomes a page break before the inserted heading in the preview.
      if (sectionInsertedAt !== null && patches.length === sectionInsertedAt) {
        const first = planned.patches[0];
        if (first.type === "insertParagraph" || first.type === "insertParagraphBefore") {
          first.paraProps = Object.assign({}, first.paraProps, { pageBreakBefore: true });
        }
        sectionInsertedAt = null;
      }
      patches.push(...planned.patches);
      if (change.type === "insert") ctx.insertedNext.add(change.nextIndex);
    }
  }
  if (sectionInsertedAt !== null && patches.length === 0) {
    reasons.push({ code: "section" });
  }
  if (reasons.length === 0) {
    reasons.push(...partReasons(prev, next, patches));
  }
  if (reasons.length === 0 && patches.length === 0 && !result.needsFieldUpdate) {
    // Only ignorable blocks changed (bookmarks). The preview already
    // matches; report no action but let live advance its model.
    result.action = "none";
    result.patches = [];
    return finish(result, reasons);
  }
  if (reasons.length === 0) {
    reasons.push(...verifyPatchSequence(patches, ctx.prevText, ctx.nextText, ctx));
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
      action: "held",
      reasons: [{ code: "unreadable-docx", detail: err.message }],
      fingerprints: { prev: prev ? prev.fingerprint : null, next: null },
      stats: null,
      changes: [],
      patches: [],
      needsFieldUpdate: false
    };
  }
  return diffModels(prev, next, options);
}

module.exports = {
  FINGERPRINT_VERSION,
  DOCUMENT_PART,
  IGNORED_PARTS,
  RELOAD_FEATURES,
  HELD_FEATURES,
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
