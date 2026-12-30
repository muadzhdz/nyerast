"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

const diff = require("../lib/docx-diff");
const buildMod = require("../lib/build");
const initMod = require("../lib/init");

let passed = 0;

function check(name, fn) {
  fn();
  passed++;
  console.log("  ✔ " + name);
}

function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8");
    const method = entry.method === undefined ? 8 : entry.method;
    const compressed = method === 8 ? zlib.deflateRawSync(data) : data;
    const crc = entry.crc === undefined ? diff.crc32(data) : entry.crc;
    const size = entry.size === undefined ? data.length : entry.size;
    const flags = entry.flags || 0;
    const name = Buffer.from(entry.name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.compressedSize === undefined ? compressed.length : entry.compressedSize, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(entry.localOffset === undefined ? offset : entry.localOffset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + compressed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const NAMESPACES = [
  "xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"",
  "xmlns:m=\"http://schemas.openxmlformats.org/officeDocument/2006/math\"",
  "xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\""
].join(" ");
const SECT = "<w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/></w:sectPr>";
const STYLES = "<?xml version=\"1.0\"?><w:styles " + NAMESPACES + "><w:style w:styleId=\"Normal\"/></w:styles>";
const CORE = "<?xml version=\"1.0\"?><cp:coreProperties><dcterms:modified>2026-12-30T00:00:00Z</dcterms:modified></cp:coreProperties>";

function esc(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function run(text, rPr) {
  return "<w:r>" + (rPr ? "<w:rPr>" + rPr + "</w:rPr>" : "") + "<w:t xml:space=\"preserve\">" + esc(text) + "</w:t></w:r>";
}

function para(content, style) {
  const runs = Array.isArray(content) ? content.join("") : run(content);
  return "<w:p>" + (style ? "<w:pPr><w:pStyle w:val=\"" + style + "\"/></w:pPr>" : "") + runs + "</w:p>";
}

function documentXml(blocks) {
  return "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><w:document " + NAMESPACES + "><w:body>" +
    blocks.join("") + SECT + "</w:body></w:document>";
}

function docx(blocks, parts = {}) {
  const entries = [
    { name: "[Content_Types].xml", content: parts.contentTypes || "<Types/>" },
    { name: "word/document.xml", content: documentXml(blocks) },
    { name: "word/styles.xml", content: parts.styles || STYLES },
    { name: "docProps/core.xml", content: parts.core || CORE }
  ];
  for (const [name, content] of Object.entries(parts.extra || {})) {
    entries.push({ name, content });
  }
  return makeZip(entries);
}

const TABLE = "<w:tbl><w:tr><w:tc>" + para("Cell A") + "</w:tc></w:tr></w:tbl>";
const BASE = [
  para("Introduction", "Heading1"),
  para("Markdown stays the single source of truth for every chapter."),
  para("Citations are rebuilt by Pandoc on each save."),
  para("WordCraft shows the result live.")
];

function codes(result) {
  return result.reasons.map((reason) => reason.code);
}

function runTests() {
  console.log("Running Nyerast OOXML diff test suite...");

  check("crc32 matches the standard check value", () => {
    assert.strictEqual(diff.crc32(Buffer.from("123456789")), 0xcbf43926);
    assert.strictEqual(diff.crc32(Buffer.alloc(0)), 0);
  });

  check("ZIP reader inflates deflated and stored entries", () => {
    const zip = diff.openZip(makeZip([
      { name: "b.txt", content: "stored text", method: 0 },
      { name: "a.xml", content: "<a>" + "x".repeat(5000) + "</a>" }
    ]));
    assert.deepStrictEqual(zip.names(), ["a.xml", "b.txt"]);
    assert.strictEqual(zip.read("b.txt").toString(), "stored text");
    assert.strictEqual(zip.read("a.xml").length, 5007);
    assert.strictEqual(zip.read("missing.xml"), null);
  });

  check("ZIP reader rejects corrupt, unsupported, and oversized archives", () => {
    assert.throws(() => diff.openZip("not a buffer"), /Expected a Buffer/);
    assert.throws(() => diff.openZip(Buffer.from("PK")), /too small/);
    assert.throws(() => diff.openZip(Buffer.alloc(100)), /end of central directory/);
    const stored = makeZip([{ name: "a.txt", content: "hello", method: 0 }]);
    stored[30 + 5] ^= 0xff;
    assert.throws(() => diff.openZip(stored).read("a.txt"), /checksum mismatch/);
    assert.throws(() => diff.openZip(makeZip([{ name: "a.txt", content: "x", flags: 1 }])).read("a.txt"), /encrypted/);
    assert.throws(() => diff.openZip(makeZip([{ name: "a.txt", content: "x", method: 12 }])).read("a.txt"), /compression method 12/);
    assert.throws(() => diff.openZip(makeZip([{ name: "a.txt", content: "x", size: 0xffffffff }])), /ZIP64/);
    assert.throws(() => diff.openZip(makeZip([{ name: "a", content: "1" }, { name: "a", content: "2" }])), /duplicate/);
    assert.throws(() => diff.openZip(makeZip([{ name: "a.txt", content: "x", localOffset: 9999 }])).read("a.txt"), /local header/);
    assert.throws(() => diff.openZip(makeZip([{ name: "a.txt", content: "x".repeat(1000), size: 10 }])).read("a.txt"), /could not inflate/);
    const truncated = makeZip([{ name: "a.txt", content: "hello", method: 0, compressedSize: 500 }]);
    assert.throws(() => diff.openZip(truncated).read("a.txt"), /truncated/);
  });

  check("ZIP reader handles archive comments and rejects multi-disk archives", () => {
    const baseZip = makeZip([{ name: "a.txt", content: "hello", method: 0 }]);
    const comment = Buffer.from("trailing archive comment PK\x05\x06 noise", "latin1");
    const withComment = Buffer.concat([baseZip, comment]);
    withComment.writeUInt16LE(comment.length, baseZip.length - 2);
    assert.strictEqual(diff.openZip(withComment).read("a.txt").toString(), "hello");

    const multiDisk = Buffer.from(baseZip);
    multiDisk.writeUInt16LE(1, multiDisk.length - 18);
    assert.throws(() => diff.openZip(multiDisk), /multi-disk/);

    const cdOverflowName = Buffer.from(baseZip);
    const cdOffset = cdOverflowName.readUInt32LE(cdOverflowName.length - 6);
    cdOverflowName.writeUInt16LE(4096, cdOffset + 28);
    assert.throws(() => diff.openZip(cdOverflowName), /exceeds central directory bounds/);

    const cdOverflowExtra = Buffer.from(baseZip);
    cdOverflowExtra.writeUInt16LE(500, cdOffset + 30);
    assert.throws(() => diff.openZip(cdOverflowExtra), /exceeds central directory bounds/);

    const cdOverflowComment = Buffer.from(baseZip);
    cdOverflowComment.writeUInt16LE(500, cdOffset + 32);
    assert.throws(() => diff.openZip(cdOverflowComment), /exceeds central directory bounds/);

    const cdSizeMismatch = Buffer.from(baseZip);
    const origDirSize = cdSizeMismatch.readUInt32LE(cdSizeMismatch.length - 10);
    const padded = Buffer.concat([
      cdSizeMismatch.subarray(0, cdSizeMismatch.length - 22),
      Buffer.alloc(4),
      cdSizeMismatch.subarray(cdSizeMismatch.length - 22)
    ]);
    padded.writeUInt32LE(origDirSize + 4, padded.length - 10);
    assert.throws(() => diff.openZip(padded), /central directory size mismatch/);
  });

  check("XML parser decodes entities, CDATA, BOM, and attributes", () => {
    const root = diff.parseXml("\uFEFF<?xml version=\"1.0\"?><!-- c --><a x='1' y=\"&lt;2&gt;\"><b/>t &amp; &#65;&#x42;<![CDATA[<raw>]]></a>");
    const a = root.children[0];
    assert.strictEqual(a.name, "a");
    assert.deepStrictEqual(a.attrs, { x: "1", y: "<2>" });
    assert.strictEqual(a.children[0].name, "b");
    assert.strictEqual(a.children.slice(1).map((n) => n.text).join(""), "t & AB<raw>");
  });

  check("XML parser rejects DTDs and malformed markup", () => {
    assert.throws(() => diff.parseXml("<!DOCTYPE x [<!ENTITY a \"b\">]><x/>"), /DTD/);
    assert.throws(() => diff.parseXml("<a><b></a>"), /unexpected closing tag/);
    assert.throws(() => diff.parseXml("<a>"), /unclosed element/);
    assert.throws(() => diff.parseXml("</a>"), /unexpected closing tag/);
    assert.throws(() => diff.parseXml("<a x=\"1>"), /unterminated tag/);
    assert.throws(() => diff.parseXml("<a><!-- open</a>"), /unterminated comment/);
  });

  check("document parser classifies blocks, runs, features, and text", () => {
    const parsed = diff.parseDocumentXml(documentXml([
      para([run("Bold", "<w:b/><w:bCs/>"), "<w:r><w:tab/></w:r>", run("italic", "<w:i/>"), "<w:r><w:br/></w:r>", run("end")], "BodyText"),
      TABLE,
      "<w:p><m:oMath><m:r><m:t>x</m:t></m:r></m:oMath></w:p>",
      "<w:p><w:hyperlink w:anchor=\"ref-a\">" + run("Link", "<w:rStyle w:val=\"Hyperlink\"/>") + "</w:hyperlink></w:p>",
      "<w:p>" + run("colored", "<w:color w:val=\"FF0000\"/>") + "</w:p>"
    ]));
    const [p0, table, math, link, colored, sect] = parsed.blocks;
    assert.strictEqual(parsed.blocks.length, 6);
    assert.strictEqual(p0.kind, "paragraph");
    assert.strictEqual(p0.style, "BodyText");
    assert.strictEqual(p0.text, "Bold\titalic\nend");
    assert.deepStrictEqual(p0.runs.map((r) => r.format), [{ bold: true }, {}, { italic: true }, {}, {}]);
    assert.ok(p0.runs.every((r) => r.simple));
    assert.strictEqual(table.kind, "table");
    assert.deepStrictEqual(table.features, ["table"]);
    assert.strictEqual(table.text, "Cell A");
    assert.deepStrictEqual(math.features, ["math"]);
    assert.deepStrictEqual(link.features, ["hyperlink"]);
    assert.strictEqual(link.runs[0].inHyperlink, true);
    assert.strictEqual(link.runs[0].format.style, "Hyperlink");
    assert.strictEqual(colored.runs[0].simple, false);
    assert.strictEqual(sect.kind, "section");
    assert.strictEqual(parsed.fullText.split("\n")[0], "Bold\titalic");
  });

  check("document parser rejects documents without a w:document body", () => {
    assert.throws(() => diff.parseDocumentXml("<x/>"), /w:document root/);
    assert.throws(() => diff.parseDocumentXml("<w:document " + NAMESPACES + "/>"), /no w:body/);
    assert.throws(() => diff.loadDocx(makeZip([{ name: "word/styles.xml", content: STYLES }])), /document\.xml is missing/);
  });

  check("fingerprint is stable and ignores volatile data", () => {
    const a = diff.fingerprintDocx(docx(BASE));
    assert.strictEqual(diff.fingerprintDocx(docx(BASE)), a);
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.strictEqual(diff.fingerprintDocx(docx(BASE, { core: CORE.replace("2026", "2027") })), a, "docProps/core.xml must be ignored");
    const rsid = BASE.map((block) => block.replace("<w:p>", "<w:p w:rsidR=\"00AB12CD\">"));
    assert.strictEqual(diff.fingerprintDocx(docx(rsid)), a, "w:rsid attributes must be ignored");
    const withBookmark = (id) => [para("Heading", "Heading1").replace("<w:r>", "<w:bookmarkStart w:id=\"" + id + "\" w:name=\"heading\"/><w:r>")];
    assert.strictEqual(diff.fingerprintDocx(docx(withBookmark(1))), diff.fingerprintDocx(docx(withBookmark(7))), "bookmark ids must be ignored");
    const swapped = [para("A").replace("<w:t xml:space=\"preserve\">", "<w:t xml:space=\"preserve\" w:x=\"1\">")];
    const reordered = [para("A").replace("<w:t xml:space=\"preserve\">", "<w:t w:x=\"1\" xml:space=\"preserve\">")];
    assert.strictEqual(diff.fingerprintDocx(docx(swapped)), diff.fingerprintDocx(docx(reordered)), "attribute order must not matter");
    assert.notStrictEqual(diff.fingerprintDocx(docx(BASE, { styles: STYLES.replace("Normal", "Body") })), a, "styles.xml must count");
    assert.notStrictEqual(diff.fingerprintDocx(docx(BASE.slice(0, 3))), a);
  });

  check("diffSequences produces a minimal edit script", () => {
    const ops = diff.diffSequences(["a", "b", "c", "d"], ["a", "x", "c", "d", "e"]);
    assert.deepStrictEqual(ops.map((op) => op.type), ["equal", "delete", "insert", "equal", "equal", "insert"]);
    assert.deepStrictEqual(diff.diffSequences([], []), []);
    assert.deepStrictEqual(diff.diffSequences(["a"], []).map((op) => op.type), ["delete"]);
  });

  check("identical documents need no action", () => {
    const result = diff.diffDocx(docx(BASE), docx(BASE));
    assert.strictEqual(result.action, "none");
    assert.deepStrictEqual(result.patches, []);
    assert.strictEqual(result.stats.unchanged, 5);
  });

  check("fingerprint guard holds when the viewer is out of sync", () => {
    const prev = docx(BASE);
    const fingerprint = diff.fingerprintDocx(prev);
    assert.strictEqual(diff.diffDocx(prev, prev, { expectedFingerprint: fingerprint }).action, "none");
    const stale = diff.diffDocx(prev, prev, { expectedFingerprint: "0".repeat(64) });
    assert.strictEqual(stale.action, "held");
    assert.deepStrictEqual(codes(stale), ["fingerprint-mismatch"]);
    const edited = BASE.slice();
    edited[3] = para("WordCraft shows the result instantly.");
    assert.deepStrictEqual(codes(diff.diffDocx(prev, docx(edited), { expectedFingerprint: "bad" })), ["fingerprint-mismatch"]);
    assert.throws(() => diff.diffDocx(prev, prev, { expectedFingerprint: 42 }), /expectedFingerprint must be a string/);
  });

  check("single word edit becomes a granular text replacement", () => {
    const next = BASE.slice();
    next[3] = para("WordCraft shows the result instantly.");
    const result = diff.diffDocx(docx(BASE), docx(next));
    assert.strictEqual(result.action, "patch");
    assert.deepStrictEqual(result.patches, [{
      type: "replaceText", prevIndex: 3, nextIndex: 3, runIndex: 0, find: "live.", replace: "instantly.", occurrence: 1
    }]);
    assert.deepStrictEqual(result.stats, { prevBlocks: 5, nextBlocks: 5, unchanged: 4, inserted: 0, deleted: 0, modified: 1 });
  });

  check("repeated replacement text widens to a stable anchor", () => {
    const prev = [para("the cat sat"), para("the cat ran")];
    const next = [para("the dog sat"), para("the cat ran")];
    const result = diff.diffDocx(docx(prev), docx(next));
    assert.strictEqual(result.action, "patch");
    assert.strictEqual(result.patches[0].find, "the cat sat");
    assert.strictEqual(result.patches[0].occurrence, 1);
    assert.strictEqual(result.patches[0].replace, "the dog sat");
  });

  check("plain paragraph insert and delete become granular patches", () => {
    const inserted = BASE.slice(0, 3).concat([para("A brand new paragraph appears.", "BodyText"), BASE[3]]);
    const insertResult = diff.diffDocx(docx(BASE), docx(inserted));
    assert.strictEqual(insertResult.action, "patch");
    assert.deepStrictEqual(insertResult.patches, [{
      type: "insertParagraph",
      nextIndex: 3,
      style: "BodyText",
      paraProps: {},
      runs: [{ text: "A brand new paragraph appears." }],
      after: "Citations are rebuilt by Pandoc on each save.",
      occurrence: 1
    }]);
    const removed = [BASE[0], BASE[1], BASE[3]];
    const deleteResult = diff.diffDocx(docx(BASE), docx(removed));
    assert.strictEqual(deleteResult.action, "patch");
    assert.deepStrictEqual(deleteResult.patches, [{
      type: "deleteParagraph", prevIndex: 2,
      find: "Citations are rebuilt by Pandoc on each save.",
      fullFind: "Citations are rebuilt by Pandoc on each save.", occurrence: 1, isLastBlock: false
    }]);
  });

  check("formatting change replaces the paragraph with formatted runs", () => {
    const next = BASE.slice();
    next[1] = para([run("Markdown stays the "), run("single source of truth", "<w:b/>"), run(" for every chapter.")]);
    const result = diff.diffDocx(docx(BASE), docx(next));
    assert.strictEqual(result.action, "patch");
    assert.strictEqual(result.patches[0].type, "replaceParagraph");
    assert.strictEqual(result.patches[0].find, "Markdown stays the single source of truth for every chapter.");
    assert.deepStrictEqual(result.patches[0].runs, [
      { text: "Markdown stays the " },
      { text: "single source of truth", bold: true },
      { text: " for every chapter." }
    ]);
  });

  check("unchanged complex blocks do not block granular patches", () => {
    const prev = BASE.concat([TABLE, "<w:p><m:oMath><m:r><m:t>E=mc^2</m:t></m:r></m:oMath></w:p>"]);
    const next = prev.slice();
    next[3] = para("WordCraft shows the result instantly.");
    assert.strictEqual(diff.diffDocx(docx(prev), docx(next)).action, "patch");
  });

  check("table cell edits and equation inserts patch in place; image, comment, field, and revision edits are held", () => {
    const tableEdit = diff.diffDocx(docx(BASE.concat([TABLE])), docx(BASE.concat([TABLE.replace("Cell A", "Cell B")])));
    assert.strictEqual(tableEdit.action, "patch");
    assert.strictEqual(tableEdit.patches[0].type, "replaceParagraph");
    assert.strictEqual(tableEdit.patches[0].inTable, true);
    // An existing equation paragraph has no selectable text anchor, so
    // editing it is held; inserting a new equation patches in place.
    const mathEdit = diff.diffDocx(
      docx(BASE.concat(["<w:p><m:oMath><m:r><m:t>x</m:t></m:r></m:oMath></w:p>"])),
      docx(BASE.concat(["<w:p><m:oMath><m:r><m:t>y</m:t></m:r></m:oMath></w:p>"]))
    );
    assert.strictEqual(mathEdit.action, "held");
    assert.ok(codes(mathEdit).includes("math"));
    const mathInsert = diff.diffDocx(
      docx(BASE),
      docx(BASE.concat(["<w:p><m:oMathPara><m:oMath><m:r><m:t>x^2</m:t></m:r></m:oMath></m:oMathPara></w:p>"]))
    );
    assert.strictEqual(mathInsert.action, "patch");
    assert.deepStrictEqual(mathInsert.patches[0].runs, [{ text: "", equation: { linear: "x^2", display: true } }]);
    const heldCases = {
      image: ["<w:p><w:r><w:drawing><wp:inline/></w:drawing></w:r>" + run("Figure 1") + "</w:p>", "<w:p><w:r><w:drawing><wp:inline/></w:drawing></w:r>" + run("Figure 2") + "</w:p>"],
      comment: ["<w:p><w:commentRangeStart w:id=\"0\"/>" + run("noted text") + "<w:commentRangeEnd w:id=\"0\"/></w:p>", "<w:p><w:commentRangeStart w:id=\"0\"/>" + run("noted words") + "<w:commentRangeEnd w:id=\"0\"/></w:p>"],
      field: ["<w:p><w:r><w:fldChar w:fldCharType=\"begin\"/></w:r>" + run("1") + "</w:p>", "<w:p><w:r><w:fldChar w:fldCharType=\"begin\"/></w:r>" + run("2") + "</w:p>"],
      revision: ["<w:p><w:ins w:id=\"1\">" + run("added") + "</w:ins></w:p>", "<w:p><w:ins w:id=\"1\">" + run("added more") + "</w:ins></w:p>"]
    };
    for (const [feature, [before, after]] of Object.entries(heldCases)) {
      const result = diff.diffDocx(docx(BASE.concat([before])), docx(BASE.concat([after])));
      assert.strictEqual(result.action, "held", feature + " must be held, never reloaded by default");
      assert.ok(codes(result).includes(feature), feature + " reason expected, got " + codes(result));
      assert.deepStrictEqual(result.patches, []);
    }
    const insertedTable = diff.diffDocx(docx(BASE), docx(BASE.concat([TABLE])));
    assert.strictEqual(insertedTable.action, "patch");
    assert.strictEqual(insertedTable.patches[0].type, "insertTable");
    assert.deepStrictEqual(insertedTable.patches[0].rows[0].cells[0].runs, [{ text: "Cell A" }]);
  });

  check("style part and section changes are held; heading restyle patches in place", () => {
    const styled = diff.diffDocx(docx(BASE), docx(BASE, { styles: STYLES.replace("Normal", "Body") }));
    assert.strictEqual(styled.action, "held");
    assert.deepStrictEqual(styled.reasons, [{ code: "part-changed", detail: "word/styles.xml" }]);
    const restyled = BASE.slice();
    restyled[0] = para("Introduction", "Heading2");
    const restyleResult = diff.diffDocx(docx(BASE), docx(restyled));
    assert.strictEqual(restyleResult.action, "patch");
    assert.strictEqual(restyleResult.patches[0].type, "replaceParagraph");
    assert.strictEqual(restyleResult.patches[0].style, "Heading2");
    const prevXml = documentXml(BASE);
    const nextXml = prevXml.replace("w:w=\"11906\"", "w:w=\"12240\"");
    const result = diff.diffModels(diff.createDocxModel(prevXml), diff.createDocxModel(nextXml));
    assert.strictEqual(result.action, "held");
    assert.deepStrictEqual(codes(result), ["section"]);
  });

  check("duplicate anchors use occurrence; inserts at the start and linked paragraphs patch in place", () => {
    const dup = [para("Repeated line."), para("Repeated line."), para("Tail.")];
    const dupResult = diff.diffDocx(docx(dup), docx([dup[0], dup[2]]));
    assert.strictEqual(dupResult.action, "patch");
    assert.strictEqual(dupResult.patches[0].type, "deleteParagraph");
    assert.ok(dupResult.patches[0].occurrence >= 1);
    const atStart = diff.diffDocx(docx(BASE), docx([para("New opening line.")].concat(BASE)));
    assert.strictEqual(atStart.action, "patch");
    assert.strictEqual(atStart.patches[0].type, "insertParagraphBefore");
    assert.strictEqual(atStart.patches[0].before, "Introduction");
    const linked = "<w:p><w:hyperlink w:anchor=\"ref-a\">" + run("(Lamport, 1994)") + "</w:hyperlink></w:p>";
    const linkedResult = diff.diffDocx(docx(BASE), docx(BASE.concat([linked])));
    assert.strictEqual(linkedResult.action, "patch");
    assert.deepStrictEqual(linkedResult.patches[0].runs, [{ text: "(Lamport, 1994)", link: { anchor: "ref-a" } }]);
    const empty = diff.diffDocx(docx(BASE), docx(BASE.concat(["<w:p/>"])));
    assert.strictEqual(empty.action, "patch");
    // A patch sequence that would create a duplicate anchor for a later
    // patch fails verification and is held instead of guessing.
    const clash = [para("Alpha one."), para("Beta two.")];
    const clashNext = [para("Alpha one. Beta two."), para("Beta three.")];
    const clashResult = diff.diffDocx(docx(clash), docx(clashNext));
    assert.strictEqual(clashResult.action, "held");
    assert.deepStrictEqual(codes(clashResult), ["verification-mismatch"]);
  });

  check("change limit and unreadable input are held", () => {
    const next = BASE.map((block) => block.replace("</w:t>", " updated</w:t>"));
    const limited = diff.diffDocx(docx(BASE), docx(next), { maxChanges: 1 });
    assert.deepStrictEqual(codes(limited), ["too-many-changes"]);
    assert.strictEqual(limited.stats.modified, 4);
    const broken = diff.diffDocx(docx(BASE), Buffer.from("not a zip at all, just some bytes padding"));
    assert.strictEqual(broken.action, "held");
    assert.strictEqual(broken.reasons[0].code, "unreadable-docx");
    assert.strictEqual(typeof broken.fingerprints.prev, "string");
  });

  check("appending text to a paragraph and mid-word edits produce safe granular patches", () => {
    const appended = BASE.slice();
    appended[3] = para("WordCraft shows the result live. Updates stay fast.");
    const appendResult = diff.diffDocx(docx(BASE), docx(appended));
    assert.strictEqual(appendResult.action, "patch");
    assert.deepStrictEqual(appendResult.patches, [{
      type: "replaceText",
      prevIndex: 3,
      nextIndex: 3,
      runIndex: 0,
      find: "live.",
      replace: "live. Updates stay fast.",
      occurrence: 1
    }]);

    const prevWord = [para("Automated testing catches regressions.")];
    const nextWord = [para("Automated tested catches regressions.")];
    const wordResult = diff.diffDocx(docx(prevWord), docx(nextWord));
    assert.strictEqual(wordResult.action, "patch");
    assert.deepStrictEqual(wordResult.patches, [{
      type: "replaceText",
      prevIndex: 0,
      nextIndex: 0,
      runIndex: 0,
      find: "testing",
      replace: "tested",
      occurrence: 1
    }]);
  });

  check("multi-paragraph comment ranges are held; hyperlink text edits patch in place", () => {
    const spanningPrev = [
      "<w:p><w:commentRangeStart w:id=\"7\"/>" + run("Start of commented section.") + "</w:p>",
      para("Middle paragraph inside open comment range."),
      "<w:p>" + run("End of commented section.") + "<w:commentRangeEnd w:id=\"7\"/></w:p>"
    ];
    const spanningNext = [
      spanningPrev[0],
      para("Middle paragraph modified inside open comment range."),
      spanningPrev[2]
    ];
    const spanResult = diff.diffDocx(docx(spanningPrev), docx(spanningNext));
    assert.strictEqual(spanResult.action, "held");
    assert.ok(codes(spanResult).includes("comment"));

    const linkPrev = ["<w:p><w:hyperlink w:anchor=\"ref-a\">" + run("Old Link Text") + "</w:hyperlink></w:p>"];
    const linkNext = ["<w:p><w:hyperlink w:anchor=\"ref-a\">" + run("New Link Text") + "</w:hyperlink></w:p>"];
    const linkResult = diff.diffDocx(docx(linkPrev), docx(linkNext));
    assert.strictEqual(linkResult.action, "patch");
    assert.deepStrictEqual(linkResult.patches[0].runs, [{ text: "New Link Text", link: { anchor: "ref-a" } }]);
  });

  check("sequential modify plus insert anchors cleanly", () => {
    const next = [
      BASE[0],
      BASE[1],
      para("Citations are rebuilt by Pandoc on every single save."),
      para("A follow-up paragraph anchored on the edited paragraph."),
      BASE[3]
    ];
    const res = diff.diffDocx(docx(BASE), docx(next));
    assert.strictEqual(res.action, "patch");
    assert.strictEqual(res.patches.length, 2);
    assert.strictEqual(res.patches[0].type, "replaceText");
    assert.strictEqual(res.patches[1].type, "insertParagraph");
    assert.strictEqual(res.patches[1].after, "Citations are rebuilt by Pandoc on every single save.");
  });

  check("inserts after complex anchors patch before the next paragraph instead of reloading (B-02)", () => {
    const complexAnchors = [
      "<w:p>" + run("Equation: ") + "<m:oMath><m:r><m:t>E=mc^2</m:t></m:r></m:oMath></w:p>",
      "<w:p>" + run("Supported claim.") + "<w:r><w:footnoteReference w:id=\"1\"/></w:r></w:p>",
      "<w:p><w:r><w:drawing><wp:inline/></w:drawing></w:r>" + run("Figure 1 caption.") + "</w:p>",
      "<w:p>" + run("Page ") + "<w:r><w:fldChar w:fldCharType=\"begin\"/></w:r>" + run("1") + "</w:p>",
      TABLE,
      "<w:p><w:hyperlink w:anchor=\"sec-1\">" + run("Linked anchor.") + "</w:hyperlink></w:p>",
      "<w:p><w:bookmarkStart w:id=\"1\" w:name=\"bm\"/>" + run("Bookmarked heading.") + "<w:bookmarkEnd w:id=\"1\"/></w:p>",
      "<w:p><w:pPr><w:numPr><w:ilvl w:val=\"0\"/><w:numId w:val=\"1\"/></w:numPr></w:pPr>" + run("List item anchor.") + "</w:p>",
      "<w:p><w:pPr><w:jc w:val=\"center\"/></w:pPr>" + run("Centered anchor.") + "</w:p>"
    ];
    for (const anchorXml of complexAnchors) {
      const prevBlocks = [BASE[0], anchorXml, BASE[3]];
      const nextBlocks = [BASE[0], anchorXml, para("Inserted right after complex anchor."), BASE[3]];
      const res = diff.diffDocx(docx(prevBlocks), docx(nextBlocks));
      assert.strictEqual(res.action, "patch", "insert after complex anchor must patch, got " + JSON.stringify(res.reasons));
      assert.strictEqual(res.patches.length, 1);
    }
  });

  check("direct paragraph properties are carried into the patch instead of being dropped (B-03)", () => {
    const pPr = "<w:pPr><w:pStyle w:val=\"BodyText\"/><w:jc w:val=\"center\"/><w:ind w:left=\"720\"/></w:pPr>";
    const prevCentered = [
      BASE[0],
      "<w:p>" + pPr + run("Direct properties must never be dropped silently.") + "</w:p>"
    ];
    const nextCenteredBold = [
      BASE[0],
      "<w:p>" + pPr + run("Direct properties ") + run("must never", "<w:b/>") + run(" be dropped silently.") + "</w:p>"
    ];
    const res = diff.diffDocx(docx(prevCentered), docx(nextCenteredBold));
    assert.strictEqual(res.action, "patch");
    assert.strictEqual(res.patches[0].paraProps.align, "center");
    assert.strictEqual(res.patches[0].paraProps.indentLeftPt, 36);

    const insertedDirect = BASE.concat(["<w:p>" + pPr + run("Inserted centered paragraph.") + "</w:p>"]);
    const resInsert = diff.diffDocx(docx(BASE), docx(insertedDirect));
    assert.strictEqual(resInsert.action, "patch");
    assert.strictEqual(resInsert.patches[0].paraProps.align, "center");
  });

  check("planRunTextPatch expands one token so replace is never empty, falling back to replaceParagraph on whole-run deletion (B-04)", () => {
    const midDelPrev = [para("Markdown stays the unique source of truth.")];
    const midDelNext = [para("Markdown stays the source of truth.")];
    const midRes = diff.diffDocx(docx(midDelPrev), docx(midDelNext));
    assert.strictEqual(midRes.action, "patch");
    assert.strictEqual(midRes.patches[0].type, "replaceText");
    assert.strictEqual(midRes.patches[0].find, "the unique ");
    assert.strictEqual(midRes.patches[0].replace, "the ");
    assert.ok(midRes.patches[0].replace.length > 0);

    const startDelPrev = [para("Alpha beta gamma.")];
    const startDelNext = [para("beta gamma.")];
    const startRes = diff.diffDocx(docx(startDelPrev), docx(startDelNext));
    assert.strictEqual(startRes.action, "patch");
    assert.strictEqual(startRes.patches[0].type, "replaceText");
    assert.strictEqual(startRes.patches[0].find, "Alpha beta");
    assert.strictEqual(startRes.patches[0].replace, "beta");

    const endDelPrev = [para("Alpha beta gamma.")];
    const endDelNext = [para("Alpha beta")];
    const endRes = diff.diffDocx(docx(endDelPrev), docx(endDelNext));
    assert.strictEqual(endRes.action, "patch");
    assert.strictEqual(endRes.patches[0].type, "replaceText");
    assert.strictEqual(endRes.patches[0].find, "beta gamma.");
    assert.strictEqual(endRes.patches[0].replace, "beta");

    const wholeRunPrev = [para([run("Prefix "), run("removable", "<w:b/>"), run(" suffix.")])];
    const wholeRunNext = [para([run("Prefix "), run("", "<w:b/>"), run(" suffix.")])];
    const wholeRunRes = diff.diffDocx(docx(wholeRunPrev), docx(wholeRunNext));
    assert.strictEqual(wholeRunRes.action, "patch");
    assert.strictEqual(wholeRunRes.patches[0].type, "replaceParagraph");
    assert.strictEqual(wholeRunRes.patches[0].find, "Prefix removable suffix.");
    assert.deepStrictEqual(wholeRunRes.patches[0].runs, [
      { text: "Prefix " },
      { text: " suffix." }
    ]);

    const wholeParaPrev = [para("OnlyWord")];
    const wholeParaNext = [para("")];
    const wholeParaRes = diff.diffDocx(docx(wholeParaPrev), docx(wholeParaNext));
    assert.strictEqual(wholeParaRes.action, "patch");
  });


  check("heading text and level changes patch the body heading, not the TOC copy", () => {
    const toc = (label) => "<w:p><w:pPr><w:pStyle w:val=\"TOC2\"/></w:pPr>" +
      "<w:hyperlink w:anchor=\"background\">" + run(label) + "</w:hyperlink>" +
      "<w:r><w:fldChar w:fldCharType=\"begin\"/></w:r>" +
      "<w:r><w:instrText xml:space=\"preserve\"> PAGEREF background </w:instrText></w:r>" +
      "<w:r><w:fldChar w:fldCharType=\"end\"/></w:r>" + run("3") + "</w:p>";
    const bookmark = "<w:p><w:bookmarkStart w:id=\"1\" w:name=\"background\"/><w:bookmarkEnd w:id=\"1\"/></w:p>";
    const prev = [toc("1.1. Background"), bookmark, para("1.1. Background", "Heading2"), para("Body text stays.")];
    const renamed = [toc("1.1. Context"), bookmark, para("1.1. Context", "Heading2"), para("Body text stays.")];
    const renameResult = diff.diffDocx(docx(prev), docx(renamed));
    assert.strictEqual(renameResult.action, "patch", JSON.stringify(renameResult.reasons));
    assert.strictEqual(renameResult.needsFieldUpdate, true);
    assert.strictEqual(renameResult.patches.length, 1);
    assert.strictEqual(renameResult.patches[0].occurrence, 2);
    const leveled = [toc("1.1. Background"), bookmark, para("1.1. Background", "Heading3"), para("Body text stays.")];
    const levelResult = diff.diffDocx(docx(prev), docx(leveled));
    assert.strictEqual(levelResult.action, "patch", JSON.stringify(levelResult.reasons));
    assert.strictEqual(levelResult.patches[0].type, "replaceParagraph");
    assert.strictEqual(levelResult.patches[0].style, "Heading3");
    assert.strictEqual(levelResult.patches[0].occurrence, 2);
  });

  check("new citation and bibliography entry patch in place with italic runs intact", () => {
    const entry = (author, title) => "<w:p><w:pPr><w:pStyle w:val=\"Bibliography\"/></w:pPr>" +
      run(author + ". ") + run(title, "<w:i/>") + run(". Publisher.") + "</w:p>";
    const prev = [
      para("Clocks matter (Lamport, 1978).", "BodyText"),
      para("REFERENCES", "Heading1"),
      entry("Lamport", "Time, Clocks")
    ];
    const next = [
      para("Clocks matter (Lamport, 1978; Knuth, 1984).", "BodyText"),
      para("REFERENCES", "Heading1"),
      entry("Knuth", "The TeXbook"),
      entry("Lamport", "Time, Clocks")
    ];
    const result = diff.diffDocx(docx(prev), docx(next));
    assert.strictEqual(result.action, "patch", JSON.stringify(result.reasons));
    const inserted = result.patches.find((p) => p.type === "insertParagraph" && p.style === "Bibliography");
    assert.ok(inserted, "bibliography insert patch expected");
    assert.deepStrictEqual(inserted.runs, [
      { text: "Knuth. " },
      { text: "The TeXbook", italic: true },
      { text: ". Publisher." }
    ]);
  });

  check("first citation inserts REFERENCES heading and entry in the same window", () => {
    const prev = [para("Clocks matter.", "BodyText")];
    const sectionBreak = "<w:p><w:pPr><w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/></w:sectPr></w:pPr></w:p>";
    const entry = "<w:p><w:pPr><w:pStyle w:val=\"Bibliography\"/></w:pPr>" +
      run("Lamport. ") + run("Time, Clocks", "<w:i/>") + run(". ACM.") + "</w:p>";
    const next = [
      para("Clocks matter (Lamport, 1978).", "BodyText"),
      sectionBreak,
      para("REFERENCES", "Heading1"),
      entry
    ];
    const result = diff.diffDocx(docx(prev), docx(next));
    assert.strictEqual(result.action, "patch", JSON.stringify(result.reasons));
    const heading = result.patches.find((p) => p.style === "Heading1");
    assert.ok(heading, "REFERENCES heading insert expected");
    assert.strictEqual(heading.paraProps.pageBreakBefore, true);
    assert.ok(result.patches.some((p) => p.style === "Bibliography"));
  });

  check("bullet list insert patches with native list properties", () => {
    const numbering = "<?xml version=\"1.0\"?><w:numbering " + NAMESPACES + ">" +
      "<w:abstractNum w:abstractNumId=\"991\"><w:lvl w:ilvl=\"0\"><w:numFmt w:val=\"bullet\"/><w:lvlText w:val=\"\\u2022\"/></w:lvl></w:abstractNum>" +
      "<w:num w:numId=\"1001\"><w:abstractNumId w:val=\"991\"/></w:num></w:numbering>";
    const item = (text) => "<w:p><w:pPr><w:pStyle w:val=\"Compact\"/>" +
      "<w:numPr><w:ilvl w:val=\"0\"/><w:numId w:val=\"1001\"/></w:numPr></w:pPr>" + run(text) + "</w:p>";
    const result = diff.diffDocx(
      docx(BASE),
      docx(BASE.concat([item("First point."), item("Second point.")])),
      {}
    );
    // Without numbering.xml the list kind is unprovable and must be held.
    assert.strictEqual(result.action, "held");
    const withNumbering = diff.diffDocx(
      docx(BASE, { extra: { "word/numbering.xml": numbering } }),
      docx(BASE.concat([item("First point."), item("Second point.")]), { extra: { "word/numbering.xml": numbering } })
    );
    assert.strictEqual(withNumbering.action, "patch", JSON.stringify(withNumbering.reasons));
    assert.strictEqual(withNumbering.patches.length, 2);
    assert.deepStrictEqual(withNumbering.patches[0].paraProps.list, { kind: "bullet", level: 0 });
    assert.strictEqual(withNumbering.patches[1].chained, true);
  });

  check("footnote insert patches as a footnote segment", () => {
    const footnotes = "<?xml version=\"1.0\"?><w:footnotes " + NAMESPACES + ">" +
      "<w:footnote w:id=\"1\"><w:p><w:pPr><w:pStyle w:val=\"FootnoteText\"/></w:pPr>" +
      "<w:r><w:footnoteRef/></w:r>" + run(" A footnote note.") + "</w:p></w:footnote></w:footnotes>";
    const next = BASE.slice();
    next[3] = "<w:p>" + run("WordCraft shows the result live.") +
      "<w:r><w:footnoteReference w:id=\"1\"/></w:r></w:p>";
    const result = diff.diffDocx(
      docx(BASE),
      docx(next, { extra: { "word/footnotes.xml": footnotes } })
    );
    assert.strictEqual(result.action, "patch", JSON.stringify(result.reasons));
    const segments = result.patches[0].runs;
    assert.ok(segments.some((seg) => seg.footnote && seg.footnote.text === "A footnote note."));
  });

  check("diff output is deterministic", () => {
    const next = BASE.slice(0, 2).concat([para("Changed citation sentence."), TABLE, BASE[3]]);
    const first = diff.diffDocx(docx(BASE), docx(next));
    const second = diff.diffDocx(docx(BASE), docx(next));
    assert.deepStrictEqual(first, second);
    assert.strictEqual(first.action, "patch");
  });

  if (buildMod.findMissingTools("docx").length === 0) {
    check("real buildDocx integration: one-word Markdown edit produces granular patch", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nyerast-docx-diff-integ-"));
      try {
        const projDir = path.join(tmpDir, "project");
        initMod.initProject({ targetDir: projDir, preset: "standard", silent: true });
        const chapterFile = path.join(projDir, "chapters", "chapter1-introduction.md");
        const originalMd = fs.readFileSync(chapterFile, "utf8");
        assert.ok(originalMd.includes("academic"), "expected fixture word in chapter1-introduction.md");
        const docx1 = path.join(tmpDir, "rev1.docx");
        const docx2 = path.join(tmpDir, "rev2.docx");
        buildMod.buildDocx(projDir, { outputPath: docx1, skipPageNumbers: true, silent: true });
        fs.writeFileSync(chapterFile, originalMd.replace("academic", "scholarly"), "utf8");
        buildMod.buildDocx(projDir, { outputPath: docx2, skipPageNumbers: true, silent: true });
        const result = diff.diffDocx(fs.readFileSync(docx1), fs.readFileSync(docx2));
        assert.strictEqual(result.action, "patch", "real buildDocx one-word edit must return action patch, got: " + JSON.stringify(result.reasons));
        assert.strictEqual(result.patches.length, 1);
        assert.strictEqual(result.patches[0].type, "replaceText");
        assert.ok(result.patches[0].find.includes("academic"));
        assert.ok(result.patches[0].replace.includes("scholarly"));
        assert.ok(result.patches[0].replace.length > 0);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  } else {
    console.log("  - Skipping real buildDocx integration test (pandoc/python unavailable)");
  }


  check("identical table cell texts anchor to the changed cell, not the first copy", () => {
    const cell = (text) => "<w:tc>" + para(text) + "</w:tc>";
    const table = (a, b, c, d) =>
      "<w:tbl><w:tr>" + cell(a) + cell(b) + "</w:tr><w:tr>" + cell(c) + cell(d) + "</w:tr></w:tbl>";
    const before = [para("Results", "Heading1"), table("0", "N/A", "0", "N/A"), para("After the table.")];
    // Second "0" (row 2, cell 1) changes: occurrence must be 2.
    const secondZero = diff.diffDocx(docx(before), docx([before[0], table("0", "N/A", "42", "N/A"), before[2]]));
    assert.strictEqual(secondZero.action, "patch", JSON.stringify(secondZero.reasons));
    assert.strictEqual(secondZero.patches.length, 1);
    assert.strictEqual(secondZero.patches[0].find, "0");
    assert.strictEqual(secondZero.patches[0].occurrence, 2,
      "patching the second identical cell must not overwrite the first");
    // Second "N/A" changes: occurrence must be 2 as well.
    const secondNa = diff.diffDocx(docx(before), docx([before[0], table("0", "N/A", "0", "done"), before[2]]));
    assert.strictEqual(secondNa.action, "patch", JSON.stringify(secondNa.reasons));
    assert.strictEqual(secondNa.patches[0].occurrence, 2);
    // First cell changes: occurrence stays 1.
    const firstZero = diff.diffDocx(docx(before), docx([before[0], table("7", "N/A", "0", "N/A"), before[2]]));
    assert.strictEqual(firstZero.action, "patch", JSON.stringify(firstZero.reasons));
    assert.strictEqual(firstZero.patches[0].occurrence, 1);
    // Two identical cells change in one save: the second patch's
    // occurrence must account for the first patch already removing a
    // copy, or it would land on the third cell.
    const threeRows = (a, b, c) =>
      "<w:tbl><w:tr>" + cell(a) + "</w:tr><w:tr>" + cell(b) + "</w:tr><w:tr>" + cell(c) + "</w:tr></w:tbl>";
    const both = diff.diffDocx(
      docx([para("Results", "Heading1"), threeRows("0", "0", "0"), para("After.")]),
      docx([para("Results", "Heading1"), threeRows("1", "2", "0"), para("After.")])
    );
    assert.strictEqual(both.action, "patch", JSON.stringify(both.reasons));
    assert.strictEqual(both.patches.length, 2);
    assert.strictEqual(both.patches[0].occurrence, 1);
    assert.strictEqual(both.patches[1].occurrence, 1,
      "after the first 0 becomes 1, the second cell is the first remaining 0");
  });

  console.log("\nAll OOXML diff tests passed! (" + passed + " checks)");
}

try {
  runTests();
} catch (err) {
  console.error("OOXML diff test failed:", err);
  process.exit(1);
}
