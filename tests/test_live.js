"use strict";

const assert = require("assert");
const EventEmitter = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { spawnSync } = require("child_process");

const live = require("../lib/live");
const diff = require("../lib/docx-diff");
const wc = require("../lib/wordcraft");
const identity = require("../lib/identity");

let passed = 0;

async function check(name, fn) {
  await fn();
  passed++;
  console.log("  ✔ " + name);
}

function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8");
    const compressed = zlib.deflateRawSync(data);
    const crc = diff.crc32(data);
    const name = Buffer.from(entry.name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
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

function esc(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function runXml(text, rPr) {
  return "<w:r>" + (rPr ? "<w:rPr>" + rPr + "</w:rPr>" : "") + "<w:t xml:space=\"preserve\">" + esc(text) + "</w:t></w:r>";
}

function paraXml(content, style) {
  const runs = Array.isArray(content) ? content.join("") : runXml(content);
  return "<w:p>" + (style ? "<w:pPr><w:pStyle w:val=\"" + style + "\"/></w:pPr>" : "") + runs + "</w:p>";
}

function buildDocxBytes(blocks, extraParts = {}) {
  const xml = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><w:document " +
    NAMESPACES + "><w:body>" + blocks.join("") + SECT + "</w:body></w:document>";
  const entries = [
    { name: "[Content_Types].xml", content: "<Types/>" },
    { name: "word/document.xml", content: xml },
    { name: "word/styles.xml", content: extraParts.styles || STYLES }
  ];
  return makeZip(entries);
}

function makeProjectFixture(rootDir, name) {
  const projDir = path.join(rootDir, name);
  fs.mkdirSync(path.join(projDir, "chapters"), { recursive: true });
  fs.writeFileSync(path.join(projDir, "metadata.yml"), 'title: "Live Test"\nauthor:\n  - name: "Ada"\n', "utf8");
  fs.writeFileSync(path.join(projDir, "references.bib"), "@book{knuth1984,\n  title={The TeXbook},\n  year={1984}\n}\n", "utf8");
  fs.writeFileSync(path.join(projDir, "chapters", "ch1.md"), "# Introduction\n\nInitial text.\n", "utf8");
  return projDir;
}

function createFakeWatcherRegistry() {
  const listeners = new Map();
  const watchers = [];
  const watchFn = (dir, cb) => {
    const emitter = new EventEmitter();
    emitter.dir = dir;
    emitter.closed = false;
    emitter.close = () => { emitter.closed = true; };
    listeners.set(dir, cb);
    watchers.push(emitter);
    return emitter;
  };
  const emitChange = (filename, dir) => {
    const targetDir = dir || Array.from(listeners.keys())[0];
    const cb = listeners.get(targetDir);
    if (cb) cb("change", filename);
  };
  return { watchFn, watchers, emitChange };
}

function createFakeWordcraftEnvironment(config = {}) {
  let nextDocId = config.startDocId || 10;
  let closed = false;
  const docs = (config.initialDocs || []).map((d) => Object.assign({
    id: d.id,
    title: d.title || path.basename(d.path || "Document"),
    path: d.path || null,
    dirty: Boolean(d.dirty),
    active: Boolean(d.active),
    text: d.text !== undefined ? d.text : "User document content.",
    undoDepth: d.undoDepth !== undefined ? d.undoDepth : 0,
    undoLabels: [],
    appliedRuns: [],
    tracking: false,
    revisions: 0,
    reviewSnapshot: null,
    selection: null,
    selectionOccurrence: 1
  }));
  const calls = [];
  const onCloseCallbacks = [];
  const onAppExitCallbacks = [];
  let appStopped = false;
  let uiState = config.uiState || { tab: "Home", pages: [{ index: 1 }] };
  let recoveryState = config.recoveryState || { enabled: true, busy: false, documents: [], error: null };
  let failOpen = config.failOpen || null;
  let failBatchOnCommand = config.failBatchOnCommand || null;
  let failSelectText = config.failSelectText || false;
  let openLeavesInactive = Boolean(config.openLeavesInactive);
  let switchWindowFails = Boolean(config.switchWindowFails);
  let saveDocumentFails = Boolean(config.saveDocumentFails);
  let disconnectOnNextList = false;
  let failCloseDocIds = new Set(config.failCloseDocIds || []);
  let failListDocuments = Boolean(config.failListDocuments);
  let sessionAuthor = config.sessionAuthor || "Ada";
  let failSetAuthor = Boolean(config.failSetAuthor);
  let disconnectOnSetAuthorRestore = false;
  let failReviewResolveTimes = config.failReviewResolveTimes || 0;
  let noopReviewResolveTimes = config.noopReviewResolveTimes || 0;
  let disconnectOnReviewResolve = Boolean(config.disconnectOnReviewResolve);
  let timeoutOnReviewResolve = Boolean(config.timeoutOnReviewResolve);
  let failUndoHistory = Boolean(config.failUndoHistory);
  let failFileInspect = Boolean(config.failFileInspect);
  let rejectKeepsTextTimes = config.rejectKeepsTextTimes || 0;

  const okResult = (json) => ({
    isError: false,
    text: JSON.stringify(json),
    json,
    content: [{ type: "text", text: JSON.stringify(json) }]
  });

  const errResult = (message) => ({
    isError: true,
    text: message,
    json: null,
    content: [{ type: "text", text: message }]
  });

  const snapshotDocs = () => docs.map((d) => ({
    id: d.id,
    title: d.title,
    path: d.path,
    dirty: d.dirty,
    active: d.active
  }));

  const findDoc = (docId) => {
    if (docId !== undefined && docId !== null) {
      return docs.find((d) => d.id === docId) || null;
    }
    return docs.find((d) => d.active) || docs[0] || null;
  };

  const replaceNth = (text, find, replace, occurrence) => {
    let idx = -1;
    let from = 0;
    for (let i = 0; i < (occurrence || 1); i++) {
      idx = text.indexOf(find, from);
      if (idx === -1) return text;
      from = idx + 1;
    }
    return text.slice(0, idx) + replace + text.slice(idx + find.length);
  };
  const pushUndo = (target, label) => {
    target.undoDepth += 1;
    target.undoLabels.unshift(label);
  };
  const noteTrackedMutation = (target) => {
    if (target.tracking) {
      target.revisionAuthor = sessionAuthor;
      if (target.revisions === 0) target.reviewSnapshot = target.text;
      target.revisions += 1;
    }
  };

  const capabilities = Object.assign({
    ok: true,
    serverName: "wordcraft",
    serverIdentityValid: true,
    serverVersion: config.version || "0.22.0",
    minVersion: "0.22.0",
    versionSupported: true,
    availableTools: wc.KNOWN_TOOLS.slice(),
    unknownTools: [],
    missingRequiredTools: [],
    supportsGranularPatch: true,
    supportsRender: true,
    supportsSave: true,
    supportsNewDocument: true,
    supportsGetText: true,
    supportsInsertTable: true,
    supportsUiAutomation: true,
    issues: []
  }, config.capabilities || {});

  const callTool = async (name, args = {}, reqOpts = {}) => {
    if (closed) {
      const err = new Error("WordCraft MCP client is closed.");
      err.code = "WORDCRAFT_CLOSED";
      throw err;
    }
    calls.push({ tool: name, args: JSON.parse(JSON.stringify(args || {})) });

    if (name === "list_documents") {
      if (failListDocuments) {
        return errResult("list_documents unavailable");
      }
      if (disconnectOnNextList) {
        closed = true;
        const err = new Error("WordCraft control connection closed unexpectedly");
        err.code = "WORDCRAFT_PROCESS_EXITED";
        throw err;
      }
      return okResult({ documents: snapshotDocs() });
    }

    if (name === "ui_inspect") {
      if (typeof uiState === "function") {
        return okResult(uiState(docs, calls));
      }
      return okResult(uiState);
    }

    if (name === "open_document") {
      if (failOpen) {
        const msg = typeof failOpen === "function" ? failOpen(args.path) : String(failOpen);
        if (msg) {
          if (reqOpts.allowError) return errResult(msg);
          throw new Error(msg);
        }
      }
      const existing = docs.find((d) => d.path && path.resolve(d.path) === path.resolve(args.path));
      if (existing) {
        docs.forEach((d) => { d.active = d.id === existing.id; });
        return okResult({ id: existing.id, path: existing.path, alreadyOpen: true });
      }
      const id = nextDocId++;
      let text = "";
      try {
        if (fs.existsSync(args.path)) {
          text = diff.loadDocx(fs.readFileSync(args.path)).document.fullText;
        }
      } catch (_) {
        text = "";
      }
      if (!openLeavesInactive) {
        docs.forEach((d) => { d.active = false; });
      }
      docs.push({
        id,
        title: path.basename(args.path, ".docx"),
        path: args.path,
        dirty: false,
        active: !openLeavesInactive,
        text,
        undoDepth: 0,
        undoLabels: [],
        appliedRuns: [],
        tracking: false,
        revisions: 0,
        reviewSnapshot: null,
        selection: null,
        selectionOccurrence: 1
      });
      if (config.clearBackstageOnOpen) {
        uiState = { tab: "Home", pages: [{ index: 1 }] };
      }
      return okResult({ id, path: args.path, alreadyOpen: false });
    }

    if (name === "get_text") {
      const target = findDoc(args.doc);
      if (!target) return reqOpts.allowError ? errResult("no document") : Promise.reject(new Error("no document"));
      return okResult({ text: target.text });
    }

    if (name === "select_text") {
      const target = findDoc(args.doc);
      if (!target || failSelectText || !target.text.includes(args.text)) {
        const msg = "`" + args.text + "` not found";
        if (reqOpts.allowError) return errResult(msg);
        throw new Error(msg);
      }
      target.selection = args.text;
      target.selectionOccurrence = args.occurrence || 1;
      return okResult({ selected: args.text });
    }

    if (name === "type_text") {
      const target = findDoc(args.doc);
      if (!target) return errResult("no document");
      noteTrackedMutation(target);
      if (target.selection) {
        target.text = replaceNth(target.text, target.selection, args.text, target.selectionOccurrence);
        target.selection = null;
      } else {
        target.text += args.text;
      }
      target.dirty = true;
      pushUndo(target, "Typing");
      return okResult({ ok: true });
    }

    if (name === "save_document") {
      const target = findDoc(args.doc);
      if (!target || saveDocumentFails) {
        const msg = "save failed";
        if (reqOpts.allowError) return errResult(msg);
        throw new Error(msg);
      }
      if (args.path) {
        fs.writeFileSync(args.path, buildDocxBytes([paraXml(target.text || "Saved")]));
        if (!args.copy) {
          target.path = args.path;
          target.title = path.basename(args.path, ".docx");
          target.dirty = false;
        }
      }
      return okResult({ path: args.path || target.path, saved: true, copy: Boolean(args.copy) });
    }

    if (name === "batch") {
      const target = findDoc(args.doc);
      if (!target) return errResult("no document");
      noteTrackedMutation(target);
      const results = [];
      let currentProps = {};
      let currentCharStyle = null;
      let currentParaStyle = null;
      const insertedRuns = [];
      let isInsertAfter = false;
      let backspaceCount = 0;

      for (const item of args.commands || []) {
        if (failBatchOnCommand && item.command === failBatchOnCommand) {
          results.push({ command: item.command, ok: false, error: "simulated failure on " + item.command });
          return okResult(results);
        }
        if (item.command === "select.collapse" && item.params && item.params.end) {
          isInsertAfter = true;
        } else if (item.command === "para.style") {
          currentParaStyle = item.params && item.params.style;
        } else if (item.command === "format.resetChar") {
          currentProps = {};
          currentCharStyle = null;
        } else if (item.command === "format.charStyle") {
          currentCharStyle = item.params && item.params.style;
        } else if (item.command === "format.set") {
          currentProps = Object.assign({}, currentProps, (item.params && item.params.props) || {});
        } else if (item.command === "text.insert") {
          insertedRuns.push(Object.assign(
            { text: item.params.text },
            currentParaStyle ? { paraStyle: currentParaStyle } : {},
            currentCharStyle ? { charStyle: currentCharStyle } : {},
            currentProps
          ));
        } else if (item.command === "text.backspace") {
          backspaceCount += 1;
        } else if (item.command === "references.footnote" || item.command === "references.endnote") {
          insertedRuns.push({ text: "", footnote: item.params && item.params.text });
        } else if (item.command === "insert.equation") {
          insertedRuns.push({ text: "", equation: item.params && item.params.linear });
        } else if (item.command === "insert.link") {
          insertedRuns.push({ text: (item.params && item.params.text) || "", link: item.params && (item.params.url || item.params.anchor) });
        } else if (item.command === "insert.picture") {
          insertedRuns.push({ text: "", picture: true });
        }
        results.push({ command: item.command, ok: true });
      }

      if (insertedRuns.length > 0) {
        const joined = insertedRuns.map((r) => r.text).join("");
        if (isInsertAfter && target.selection) {
          target.text = replaceNth(target.text, target.selection, target.selection + "\n" + joined, target.selectionOccurrence);
        } else if (target.selection) {
          target.text = replaceNth(target.text, target.selection, joined, target.selectionOccurrence);
        } else {
          target.text += joined;
        }
        target.appliedRuns.push(...insertedRuns);
      } else if (backspaceCount >= 2 && target.selection) {
        const idx = target.text.indexOf(target.selection);
        if (idx !== -1) {
          const end = idx + target.selection.length;
          if (idx > 0 && target.text[idx - 1] === "\n") {
            target.text = target.text.slice(0, idx - 1) + target.text.slice(end);
          } else {
            target.text = target.text.slice(0, idx) + target.text.slice(end);
          }
        }
      }
      target.selection = null;
      target.dirty = true;
      pushUndo(target, "Typing");
      return okResult(results);
    }

    if (name === "execute") {
      const cmd = args.command;
      const params = args.params || {};
      if (cmd === "file.recover") {
        if (params.restore || params.discard) {
          throw new Error("FORBIDDEN: restore or discard must never be called");
        }
        if (recoveryState === null) {
          return errResult("headless session: no recovery");
        }
        return okResult(recoveryState);
      }
      if (cmd === "edit.undoHistory") {
        if (failUndoHistory) return errResult("undo history unavailable (simulated)");
        const target = findDoc(args.doc);
        if (!target) return errResult("no document");
        return okResult({ depth: target.undoDepth, redo: null, undo: target.undoLabels.slice() });
      }
      if (cmd === "view.switchWindows") {
        if (switchWindowFails) {
          return errResult("switch failed");
        }
        const target = docs.find((d) => d.id === params.id);
        if (!target) return errResult("unknown doc id");
        docs.forEach((d) => { d.active = d.id === target.id; });
        return okResult({ documents: snapshotDocs() });
      }
      if (cmd === "file.closeDocument") {
        if (failCloseDocIds.has(params.id)) {
          return errResult("close failed (simulated)");
        }
        const idx = docs.findIndex((d) => d.id === params.id);
        if (idx === -1) return errResult("unknown document");
        const target = docs[idx];
        if (target.dirty && !params.force) {
          const msg = "the document has unsaved changes: save it first, or pass \"force\": true to discard them";
          if (reqOpts.allowError) return errResult(msg);
          throw new Error(msg);
        }
        docs.splice(idx, 1);
        if (docs.length === 0) {
          docs.push({
            id: nextDocId++,
            title: "Document1",
            path: null,
            dirty: false,
            active: true,
            text: "",
            undoDepth: 0,
            undoLabels: [],
            appliedRuns: [],
            tracking: false,
            revisions: 0,
            reviewSnapshot: null,
            selection: null,
            selectionOccurrence: 1
          });
        } else if (!docs.some((d) => d.active)) {
          docs[docs.length - 1].active = true;
        }
        const activeDoc = docs.find((d) => d.active);
        return okResult({
          closed: params.id,
          active: activeDoc ? activeDoc.id : null,
          documents: snapshotDocs()
        });
      }
      if (cmd === "file.setAuthor") {
        if (failSetAuthor) return errResult("setAuthor refused (simulated)");
        if (disconnectOnSetAuthorRestore && params.name === (config.sessionAuthor || "Ada")) {
          closed = true;
          const err = new Error("WordCraft control connection closed unexpectedly");
          err.code = "WORDCRAFT_PROCESS_EXITED";
          throw err;
        }
        sessionAuthor = params.name;
        return okResult({ author: sessionAuthor });
      }
      if (cmd === "review.trackChanges") {
        const target = findDoc(args.doc);
        if (!target) return errResult("no document");
        if (target.tracking !== Boolean(params.value)) pushUndo(target, "Track Changes");
        target.tracking = Boolean(params.value);
        return okResult({ tracking: target.tracking });
      }
      if (cmd === "file.inspect") {
        if (failFileInspect) return errResult("file inspect unavailable (simulated)");
        const target = findDoc(args.doc);
        if (!target) return errResult("no document");
        return okResult({ found: { revisions: target.revisions } });
      }
      if (cmd === "review.acceptAll" || cmd === "review.rejectAll") {
        if (timeoutOnReviewResolve) {
          timeoutOnReviewResolve = false;
          const err = new Error("WordCraft control request `" + cmd + "` timed out after 30000ms.");
          err.code = "ETIMEDOUT";
          throw err;
        }
        if (disconnectOnReviewResolve) {
          closed = true;
          const err = new Error("WordCraft control connection closed unexpectedly");
          err.code = "WORDCRAFT_PROCESS_EXITED";
          throw err;
        }
        if (failReviewResolveTimes > 0) {
          failReviewResolveTimes -= 1;
          return errResult("review resolve refused (simulated)");
        }
        if (noopReviewResolveTimes > 0) {
          // Reports success and adds the undo entry, but the revisions
          // stay: resolution verification must catch this.
          noopReviewResolveTimes -= 1;
          const target = findDoc(args.doc);
          if (target) {
            pushUndo(target, cmd === "review.acceptAll" ? "Accept All Changes" : "Reject All Changes");
          }
          return okResult({ ok: true });
        }
      }
      if (cmd === "review.acceptAll") {
        const target = findDoc(args.doc);
        if (!target) return errResult("no document");
        target.revisions = 0;
        target.reviewSnapshot = null;
        target.reviewStyleSnapshot = null;
        pushUndo(target, "Accept All Changes");
        if (params.stopTracking) target.tracking = false;
        return okResult({ ok: true });
      }
      if (cmd === "review.rejectAll") {
        const target = findDoc(args.doc);
        if (!target) return errResult("no document");
        if (rejectKeepsTextTimes > 0) {
          // Clears revisions and records the undo entry, but the text
          // is not reverted: verification must catch the mismatch.
          rejectKeepsTextTimes -= 1;
        } else if (target.reviewSnapshot !== null) target.text = target.reviewSnapshot;
        if (target.reviewStyleSnapshot) target.styles = target.reviewStyleSnapshot;
        target.revisions = 0;
        target.reviewSnapshot = null;
        target.reviewStyleSnapshot = null;
        pushUndo(target, "Reject All Changes");
        if (params.stopTracking) target.tracking = false;
        return okResult({ ok: true });
      }
      return okResult({ ok: true });
    }

    if (name === "click" || name === "key") {
      throw new Error("FORBIDDEN: UI click/key must never be called");
    }

    return okResult({ ok: true });
  };

  const client = {
    callTool,
    listDocuments: (reqOpts) => callTool("list_documents", {}, reqOpts),
    openDocument: (filePath, reqOpts) => callTool("open_document", { path: filePath }, reqOpts),
    saveDocument: (reqOpts = {}) => callTool("save_document", { path: reqOpts.path, copy: reqOpts.copy, doc: reqOpts.doc }, reqOpts),
    execute: (command, params, reqOpts = {}) => callTool("execute", { command, params, doc: reqOpts.doc }, reqOpts),
    batch: (commands, reqOpts = {}) => callTool("batch", { commands, doc: reqOpts.doc }, reqOpts),
    selectText: (text, reqOpts = {}) => callTool("select_text", { text, occurrence: reqOpts.occurrence, doc: reqOpts.doc }, reqOpts),
    typeText: (text, reqOpts = {}) => callTool("type_text", { text, doc: reqOpts.doc }, reqOpts),
    getText: (reqOpts = {}) => callTool("get_text", { doc: reqOpts.doc }, reqOpts),
    isClosed: () => closed,
    close: async () => { closed = true; }
  };

  const app = {
    pid: config.pid || 42424,
    stop: async () => { appStopped = true; return { exited: true }; }
  };

  const connectWordcraftFn = async (opts = {}) => {
    if (typeof opts.onClose === "function") onCloseCallbacks.push(opts.onClose);
    if (config.connectError) throw config.connectError;
    return {
      client,
      host: opts.host || "127.0.0.1",
      port: opts.port || 7981,
      capabilities,
      close: () => client.close()
    };
  };

  const startWordcraftSessionFn = async (opts = {}) => {
    if (typeof opts.onClose === "function") onCloseCallbacks.push(opts.onClose);
    return {
      client,
      app,
      host: opts.host || "127.0.0.1",
      port: opts.port || 49152,
      capabilities,
      onAppExit: (fn) => {
        onAppExitCallbacks.push(fn);
        return () => {
          const i = onAppExitCallbacks.indexOf(fn);
          if (i !== -1) onAppExitCallbacks.splice(i, 1);
        };
      },
      close: async () => {
        await client.close();
        await app.stop();
      }
    };
  };

  return {
    docs,
    calls,
    client,
    app,
    capabilities,
    connectWordcraftFn,
    startWordcraftSessionFn,
    isAppStopped: () => appStopped,
    simulateUserEdit: (docId, newText) => {
      const target = docs.find((d) => d.id === docId);
      assert.ok(target, "missing doc to edit: " + docId);
      target.dirty = true;
      if (newText !== undefined) target.text = newText;
      target.undoDepth += 1;
      target.undoLabels.unshift("Typing");
    },
    simulateUserClosesDoc: (docId) => {
      const idx = docs.findIndex((d) => d.id === docId);
      if (idx !== -1) docs.splice(idx, 1);
    },
    simulateAppExit: (info = { exitCode: 0, exitSignal: null }) => {
      closed = true;
      for (const fn of onAppExitCallbacks.slice()) fn(info);
    },
    simulateClientDisconnect: (err) => {
      closed = true;
      for (const fn of onCloseCallbacks.slice()) fn(err || new Error("EOF"));
    },
    setDisconnectOnNextList: (val) => { disconnectOnNextList = Boolean(val); },
    setFailBatchOnCommand: (cmd) => { failBatchOnCommand = cmd; },
    setFailSelectText: (val) => { failSelectText = Boolean(val); },
    setFailCloseDocIds: (ids) => { failCloseDocIds = new Set(ids); },
    setFailListDocuments: (val) => { failListDocuments = Boolean(val); },
    getSessionAuthor: () => sessionAuthor,
    setFailSetAuthor: (val) => { failSetAuthor = Boolean(val); },
    setDisconnectOnSetAuthorRestore: (val) => { disconnectOnSetAuthorRestore = Boolean(val); },
    setFailReviewResolveTimes: (n) => { failReviewResolveTimes = n; },
    setNoopReviewResolveTimes: (n) => { noopReviewResolveTimes = n; },
    setDisconnectOnReviewResolve: (val) => { disconnectOnReviewResolve = Boolean(val); },
    setTimeoutOnReviewResolve: (val) => { timeoutOnReviewResolve = Boolean(val); },
    setFailUndoHistory: (val) => { failUndoHistory = Boolean(val); },
    setFailFileInspect: (val) => { failFileInspect = Boolean(val); },
    setRejectKeepsTextTimes: (n) => { rejectKeepsTextTimes = n; },
    simulatePartialReview: (docId, label) => {
      const target = docs.find((d) => d.id === docId);
      assert.ok(target, "missing doc for partial review: " + docId);
      target.revisions = Math.max(0, target.revisions - 1);
      pushUndo(target, label || "Reject");
    },
    simulateUndo: (docId) => {
      const target = docs.find((d) => d.id === docId);
      assert.ok(target, "missing doc for undo: " + docId);
      target.undoDepth = Math.max(0, target.undoDepth - 1);
      target.undoLabels.shift();
      target.revisions = Math.max(0, target.revisions - 1);
    }
  };
}

async function runTests() {
  console.log("Running Nyerast live preview test suite...");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nyerast-live-test-"));

  try {
    await check("CLI arg parsing enforces loopback endpoints, flags, and experimental help", () => {
      const helpParsed = live.parseLiveCliArgs(["--help"]);
      assert.strictEqual(helpParsed.showHelp, true);
      assert.match(helpParsed.usage, /experimental/i);
      assert.match(helpParsed.usage, /source of truth/i);
      assert.match(helpParsed.usage, /preview only/i);
      assert.match(helpParsed.usage, /nyerast build/i);

      const full = live.parseLiveCliArgs([
        "my-thesis", "--reload-only", "--page-numbers", "--debounce", "200", "--port", "7981"
      ]);
      assert.strictEqual(full.error, undefined);
      assert.strictEqual(full.targetArg, "my-thesis");
      assert.strictEqual(full.reloadOnly, true);
      assert.strictEqual(full.pageNumbers, true);
      assert.strictEqual(full.debounceMs, 200);
      assert.strictEqual(full.port, 7981);

      const connected = live.parseLiveCliArgs(["--connect=127.0.0.1:7981"]);
      assert.deepStrictEqual(connected.connect, { host: "127.0.0.1", port: 7981 });
      assert.deepStrictEqual(live.parseLiveCliArgs(["--connect", "[::1]:7981"]).connect, { host: "::1", port: 7981 });

      assert.match(live.parseLiveCliArgs(["--connect", "192.168.1.5:7981"]).error, /non-loopback/i);
      assert.match(live.parseLiveCliArgs(["--connect", "0.0.0.0:7981"]).error, /non-loopback/i);
      assert.match(live.parseLiveCliArgs(["--connect", "127.0.0.1:7981", "--port", "7981"]).error, /Cannot combine/i);
      assert.match(live.parseLiveCliArgs(["--port", "99999"]).error, /Invalid WordCraft control port/i);
      assert.match(live.parseLiveCliArgs(["--debounce", "-5"]).error, /Invalid value/i);
      assert.match(live.parseLiveCliArgs(["--unknown"]).error, /Unknown option/i);
      assert.strictEqual(live.parseLiveCliArgs(["--review"]).review, true);
      assert.match(live.parseLiveCliArgs(["--review", "--reload-only"]).error, /Cannot combine --review and --reload-only/);
      assert.match(helpParsed.usage, /--review/);
      assert.match(helpParsed.usage, /tracked changes/i);
      assert.match(helpParsed.usage, /second window/i);

      const cliHelp = spawnSync(process.execPath, [path.join(__dirname, "../bin/nyerast.js"), "live", "--help"], {
        encoding: "utf8"
      });
      assert.strictEqual(cliHelp.status, 0);
      assert.match(cliHelp.stdout, /experimental/i);
      const cliBad = spawnSync(process.execPath, [path.join(__dirname, "../bin/nyerast.js"), "live", "--bad-flag"], {
        encoding: "utf8"
      });
      assert.strictEqual(cliBad.status, 1);
    });

    await check("watch path filter allows sources and ignores build outputs and editor swap files", () => {
      assert.strictEqual(live.shouldIgnoreLiveWatchPath("chapters/ch1.md"), false);
      assert.strictEqual(live.shouldIgnoreLiveWatchPath("references.bib"), false);
      assert.strictEqual(live.shouldIgnoreLiveWatchPath("metadata.yml"), false);
      assert.strictEqual(live.shouldIgnoreLiveWatchPath("images/fig1.png"), false);
      assert.strictEqual(live.shouldIgnoreLiveWatchPath("Document.docx"), true);
      assert.strictEqual(live.shouldIgnoreLiveWatchPath("Document.pdf"), true);
      assert.strictEqual(live.shouldIgnoreLiveWatchPath("Laporan.docx"), true);
      assert.strictEqual(live.shouldIgnoreLiveWatchPath(".git/index"), true);
      assert.strictEqual(live.shouldIgnoreLiveWatchPath("chapters/ch1.md.swp"), true);
      assert.strictEqual(live.shouldIgnoreLiveWatchPath("chapters/ch1.md~"), true);
      assert.strictEqual(live.shouldIgnoreLiveWatchPath("nyerast-wordcraft-edits-20261230-120000.docx"), true);
    });

    await check("scheduler debounces rapid saves and enforces single-flight coalescing", async () => {
      let active = 0;
      let maxActive = 0;
      const runs = [];
      let releaseFirst = null;
      const firstStarted = new Promise((resolve) => {
        const scheduler = live.createSingleFlightScheduler({
          debounceMs: 25,
          runFn: async (files) => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            runs.push(files.slice().sort());
            if (runs.length === 1) {
              resolve(scheduler);
              await new Promise((r) => { releaseFirst = r; });
            } else {
              await new Promise((r) => setTimeout(r, 15));
            }
            active -= 1;
          }
        });
        scheduler.trigger("chapters/ch1.md");
        scheduler.trigger("chapters/ch2.md");
        scheduler.trigger("chapters/ch1.md");
        scheduler.trigger("Document.docx");
      });

      const scheduler = await firstStarted;
      assert.strictEqual(runs.length, 1);
      assert.deepStrictEqual(runs[0], ["chapters/ch1.md", "chapters/ch2.md"]);

      scheduler.trigger("references.bib");
      scheduler.trigger("chapters/ch3.md");
      scheduler.trigger("references.bib");
      assert.strictEqual(runs.length, 1, "must never run two builds concurrently");

      releaseFirst();
      await scheduler.waitIdle();
      assert.strictEqual(maxActive, 1, "max concurrent builds must stay 1");
      assert.strictEqual(runs.length, 2, "saves during build must coalesce into exactly one follow-up");
      assert.deepStrictEqual(runs[1], ["chapters/ch3.md", "references.bib"]);
      await scheduler.dispose();
    });

    await check("patch-to-tool mapper preserves formatted bibliography runs and holds unsupported formatting", () => {
      const bibPatch = {
        type: "insertParagraph",
        nextIndex: 4,
        after: "References",
        style: "Bibliography",
        runs: [
          { text: "Knuth, D. E. (1984). " },
          { text: "The TeXbook", italic: true },
          { text: ". Addison-Wesley." }
        ]
      };
      const plan = live.planPatchOperations([bibPatch], { docId: 10 });
      assert.strictEqual(plan.ok, true);
      assert.strictEqual(plan.operations.length, 2);
      assert.deepStrictEqual(plan.operations[0], {
        tool: "select_text",
        args: { text: "References", occurrence: 1, doc: 10 }
      });
      assert.strictEqual(plan.operations[1].tool, "batch");
      const cmds = plan.operations[1].args.commands;
      assert.deepStrictEqual(cmds.slice(0, 4), [
        { command: "select.collapse", params: { end: true } },
        { command: "text.newParagraph", params: {} },
        { command: "para.reset", params: {} },
        { command: "para.style", params: { style: "Bibliography" } }
      ]);
      const italicIdx = cmds.findIndex((c) => c.command === "format.set" && c.params.props.italic === true);
      assert.ok(italicIdx !== -1, "bibliography title must emit format.set italic:true");
      assert.deepStrictEqual(cmds[italicIdx + 1], { command: "text.insert", params: { text: "The TeXbook" } });
      assert.deepStrictEqual(cmds[italicIdx + 2], { command: "format.resetChar", params: {} });

      const richPlan = live.planPatchOperations([{
        type: "replaceParagraph",
        prevIndex: 1,
        nextIndex: 1,
        find: "Old paragraph",
        style: "BodyText",
        runs: [
          { text: "Code", style: "VerbatimChar" },
          { text: " bold ", bold: true, underline: "double", strike: true },
          { text: "2", vertAlign: "superscript", smallCaps: true, caps: false }
        ]
      }], { docId: 11 });
      assert.strictEqual(richPlan.ok, true);
      const richCmds = richPlan.operations[1].args.commands;
      assert.ok(richCmds.some((c) => c.command === "format.charStyle" && c.params.style === "VerbatimChar"));
      assert.ok(richCmds.some((c) => c.command === "format.set" && c.params.props.underline === "double" && c.params.props.strike === true));
      assert.ok(richCmds.some((c) => c.command === "format.set" && c.params.props.vertAlign === "superscript" && c.params.props.smallCaps === true));

      assert.strictEqual(
        live.planPatchOperations([{
          type: "replaceParagraph",
          prevIndex: 1,
          nextIndex: 1,
          find: "Old",
          style: null,
          runs: [{ text: "Red", color: "FF0000" }]
        }]).ok,
        false,
        "unsupported run property must be held, not reloaded"
      );
      assert.strictEqual(
        live.planPatchOperations([{
          type: "replaceParagraph",
          prevIndex: 1,
          nextIndex: 1,
          find: "Old",
          style: null,
          runs: [{ text: "Weird", underline: "dottedHeavy" }]
        }]).ok,
        false,
        "unsupported underline variant must be held, not reloaded"
      );
      assert.strictEqual(
        live.planPatchOperations([{
          type: "deleteParagraph",
          prevIndex: 0,
          find: "First block"
        }]).ok,
        true,
        "deleting the first paragraph patches in place"
      );
      assert.strictEqual(live.isReviewablePatch({ type: "insertParagraph", runs: [{ text: "x" }] }), true);
      assert.strictEqual(live.isReviewablePatch({ type: "insertTable", rows: [] }), false);
      assert.strictEqual(
        live.isReviewablePatch({ type: "replaceParagraph", runs: [{ text: "x", footnote: { text: "n" } }] }),
        false,
        "footnote inserts are not tracked by WordCraft, so they cannot be proposed for review"
      );
    });

    await check("live session patches bibliography in the same window, holds on tool failure, and reloads only with --reload-only", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-bib-patch");
      const baseBlocks = [
        paraXml("Introduction", "Heading1"),
        paraXml("Body paragraph stays steady."),
        paraXml("References", "Heading1")
      ];
      const withBibBlocks = baseBlocks.concat([
        paraXml([
          runXml("Knuth, D. E. (1984). "),
          runXml("The TeXbook", "<w:i/>"),
          runXml(". Addison-Wesley.")
        ], "Bibliography")
      ]);
      const withEditedBody = withBibBlocks.slice();
      withEditedBody[1] = paraXml("Body paragraph updated smoothly.");

      let stageBytes = buildDocxBytes(baseBlocks);
      const env = createFakeWordcraftEnvironment();
      const watchReg = createFakeWatcherRegistry();
      let launchCount = 0;

      const session = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-dirty"),
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "state-bib.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watchFn: watchReg.watchFn,
        buildDocxFn: async (_dir, opts) => {
          assert.strictEqual(opts.skipPageNumbers, true, "default live builds must skip page numbers");
          fs.writeFileSync(opts.outputPath, stageBytes);
        },
        startWordcraftSessionFn: async (opts) => {
          launchCount += 1;
          return env.startWordcraftSessionFn(opts);
        },
        log: () => {},
        warn: () => {}
      });

      assert.strictEqual(launchCount, 1);
      const initialDocId = session.getActiveDocId();
      assert.strictEqual(initialDocId, 10);

      stageBytes = buildDocxBytes(withBibBlocks);
      const patchRes = await session.syncOnce(["references.bib"]);
      assert.strictEqual(patchRes.action, "patch");
      assert.strictEqual(session.getActiveDocId(), initialDocId, "granular patch must keep existing staging doc");
      const liveDoc = env.docs.find((d) => d.id === initialDocId);
      const italicRun = liveDoc.appliedRuns.find((r) => r.text === "The TeXbook");
      assert.ok(italicRun && italicRun.italic === true, "bibliography title must keep italic formatting");
      assert.strictEqual(italicRun.paraStyle, "Bibliography");

      env.setFailBatchOnCommand("para.style");
      const brokenPatchBlocks = withBibBlocks.concat([paraXml("Another paragraph.", "BodyText")]);
      stageBytes = buildDocxBytes(brokenPatchBlocks);
      const callsBeforeHold = env.calls.length;
      const heldRes = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(heldRes.action, "held", "batch failure must hold the change, never open a second window");
      assert.strictEqual(session.getActiveDocId(), initialDocId, "held change keeps the same staging window");
      assert.strictEqual(
        env.calls.slice(callsBeforeHold).some((c) => c.tool === "open_document"),
        false,
        "default path must never open a new revision document"
      );

      env.setFailBatchOnCommand(null);
      await session.close();
      assert.strictEqual(env.isAppStopped(), true, "owned WordCraft with no user docs must stop cleanly");

      const reloadEnv = createFakeWordcraftEnvironment();
      stageBytes = buildDocxBytes(baseBlocks);
      const reloadSession = await live.startLiveSession({
        targetArg: projDir,
        reloadOnly: true,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "state-reload-only.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, stageBytes); },
        startWordcraftSessionFn: reloadEnv.startWordcraftSessionFn,
        log: () => {},
        warn: () => {}
      });
      stageBytes = buildDocxBytes(withEditedBody);
      const roRes = await reloadSession.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(roRes.action, "reload", "--reload-only must always reload revisions");
      assert.strictEqual(reloadEnv.calls.some((c) => c.tool === "type_text" || c.tool === "batch"), false);
      await reloadSession.close();
    });

    await check("instance reuse detects running controllable WordCraft and never launches a second instance", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-reuse");
      const stateFile = path.join(tmpDir, "reuse-state.json");
      live.writeInstanceState(stateFile, { host: "127.0.0.1", port: 7981, pid: 9999, token: "a".repeat(64), launchedByNyerast: false });

      const env = createFakeWordcraftEnvironment({
        initialDocs: [{ id: 1, path: "/home/user/thesis-notes.docx", dirty: true, active: true }]
      });
      let launches = 0;
      const session = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-dirty"),
        skipInstallCheck: true,
        stateFile,
        wordcraftConfigDirs: [],
        listProcessesFn: () => [{ pid: 9999, args: "wordcraft --control 7981", controlPort: 7981 }],
        probeFn: async (_host, port) => port === 7981,
        connectWordcraftFn: env.connectWordcraftFn,
        startWordcraftSessionFn: async (opts) => {
          launches += 1;
          return env.startWordcraftSessionFn(opts);
        },
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml("Reused")])); },
        log: () => {},
        warn: () => {}
      });

      assert.strictEqual(launches, 0, "must NEVER launch a second WordCraft instance when reusing");
      assert.strictEqual(session.reused, true);
      assert.strictEqual(session.ownedApp, false);
      assert.strictEqual(session.port, 7981);
      await session.close();
      assert.strictEqual(env.isAppStopped(), false, "must NEVER stop a reused WordCraft instance");
      assert.strictEqual(env.docs.some((d) => d.id === 1), true, "user document must remain untouched");
      assert.strictEqual(env.docs.some((d) => d.id === 10), false, "session staging document must be closed");

      const ckDir = path.join(tmpDir, "wc-config-dir");
      fs.mkdirSync(ckDir, { recursive: true });
      fs.writeFileSync(path.join(ckDir, "control-key.local-8123"), "DO_NOT_READ", "utf8");
      assert.deepStrictEqual(
        live.listControlKeyPorts({ wordcraftConfigDirs: [ckDir] }),
        [{ host: "127.0.0.1", port: 8123, source: "control-key" }]
      );

      const posixParsed = live.parsePosixProcessList(
        "  100 /usr/bin/wordcraft-cli mcp --connect 127.0.0.1:7981\n  200 /usr/bin/wordcraft --control 7981\n  300 wordcraft\n",
        "wordcraft",
        999
      );
      assert.deepStrictEqual(posixParsed, [
        { pid: 200, args: "/usr/bin/wordcraft --control 7981", controlPort: 7981 },
        { pid: 300, args: "wordcraft", controlPort: null }
      ]);

      const winParsed = live.parseWindowsProcessList(
        "400\twordcraft-cli.exe\twordcraft-cli.exe mcp\r\n500\twordcraft.exe\t\"C:\\Program Files\\WordCraft\\wordcraft.exe\" --control=8899\r\n",
        "wordcraft.exe",
        999
      );
      assert.deepStrictEqual(winParsed, [
        { pid: 500, args: "\"C:\\Program Files\\WordCraft\\wordcraft.exe\" --control=8899", controlPort: 8899 }
      ]);

      let orphanLaunches = 0;
      await assert.rejects(
        () => live.acquireWordcraftConnection({
          skipInstallCheck: true,
          stateFile: path.join(tmpDir, "empty-state.json"),
          wordcraftConfigDirs: [],
          listProcessesFn: () => [{ pid: 7777, args: "/usr/bin/wordcraft", controlPort: null }],
          probeFn: async () => false,
          startWordcraftSessionFn: async () => { orphanLaunches += 1; }
        }),
        (err) => err.code === "WORDCRAFT_ALREADY_RUNNING" && /will not launch a second WordCraft instance/i.test(err.message)
      );
      assert.strictEqual(orphanLaunches, 0, "must refuse to spawn a second WordCraft instance when uncontrollable instance is running");
    });

    await check("second live session refuses to open a second staging window", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-second-session");
      const stateFile = path.join(tmpDir, "second-session-state.json");
      live.writeInstanceState(stateFile, { host: "127.0.0.1", port: 7982, pid: 9998, token: "b".repeat(64), launchedByNyerast: false });
      const env = createFakeWordcraftEnvironment({
        initialDocs: [
          { id: 1, path: "/home/user/thesis-notes.docx", dirty: true, active: false },
          { id: 2, path: "/tmp/nyerast-live-AbCdEf/Document-r8.docx", dirty: true, active: true }
        ]
      });
      await assert.rejects(
        () => live.startLiveSession({
          targetArg: projDir,
          stagingRootDir: path.join(tmpDir, "staging-second"),
          skipInstallCheck: true,
          stateFile,
          wordcraftConfigDirs: [],
          listProcessesFn: () => [{ pid: 9998, args: "wordcraft --control 7982", controlPort: 7982 }],
          probeFn: async (_host, port) => port === 7982,
          connectWordcraftFn: env.connectWordcraftFn,
          watch: false,
          buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml("Second")])); },
          log: () => {},
          warn: () => {}
        }),
        (err) => err.code === "LIVE_ALREADY_RUNNING" && /No second window was opened/i.test(err.message)
      );
      assert.strictEqual(env.calls.some((c) => c.tool === "open_document"), false,
        "refused session must not open another staging document");
      assert.strictEqual(env.docs.length, 2, "existing documents stay untouched");
    });

    await check("unsupported WordCraft version and missing WordCraft fail with clear messages", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-version");
      await assert.rejects(
        () => live.startLiveSession({
          targetArg: projDir,
          stateFile: path.join(tmpDir, "ver-state.json"),
          wordcraftConfigDirs: [],
          listProcessesFn: () => [],
          execFn: () => ({ error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) }),
          watch: false,
          buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml("Doc")])); },
          log: () => {},
          warn: () => {}
        }),
        (err) => err.code === "WORDCRAFT_NOT_FOUND" && /wordcraft/i.test(err.message) && /nyerast build/i.test(err.message)
      );

      let oldLaunches = 0;
      const oldErr = Object.assign(new Error("WordCraft 0.21.0 is not supported by `nyerast live`."), {
        code: "WORDCRAFT_CAPABILITY_ERROR"
      });
      await assert.rejects(
        () => live.acquireWordcraftConnection({
          skipInstallCheck: true,
          port: 7985,
          stateFile: path.join(tmpDir, "ver-old-state.json"),
          wordcraftConfigDirs: [],
          listProcessesFn: () => [],
          probeFn: async () => true,
          connectWordcraftFn: async () => { throw oldErr; },
          startWordcraftSessionFn: async () => { oldLaunches += 1; }
        }),
        (err) => err.code === "WORDCRAFT_CAPABILITY_ERROR" && /0\.21\.0/.test(err.message) && /not supported/.test(err.message)
      );
      assert.strictEqual(oldLaunches, 0, "version mismatch on connect must NOT fall through to launching another instance");
    });

    await check("reload sequence verifies new revision active before closing previous staging doc and never touches user docs", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-reload-order");
      const userDocs = [
        { id: 1, path: "/home/user/chapter-draft.docx", dirty: true, active: true },
        { id: 2, path: "/home/user/advisor-comments.docx", dirty: false, active: false }
      ];
      const env = createFakeWordcraftEnvironment({
        initialDocs: userDocs,
        openLeavesInactive: true
      });

      let revText = "Revision one text.";
      const session = await live.startLiveSession({
        targetArg: projDir,
        reloadOnly: true,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "order-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml(revText)])); },
        startWordcraftSessionFn: env.startWordcraftSessionFn,
        log: () => {},
        warn: () => {}
      });

      const firstId = session.getActiveDocId();
      assert.strictEqual(firstId, 10);
      assert.strictEqual(env.docs.find((d) => d.id === firstId).active, true, "view.switchWindows must activate new revision");
      assert.strictEqual(
        env.calls.some((c) => c.tool === "get_text" && c.args.doc === firstId),
        true,
        "initial open must still capture text baseline"
      );
      assert.strictEqual(
        env.calls.some((c) => c.tool === "execute" && c.args.command === "edit.undoHistory" && c.args.doc === firstId),
        true,
        "initial open must still capture undo baseline"
      );

      env.calls.length = 0;
      revText = "Revision two text.";
      const res = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(res.action, "reload");
      const secondId = session.getActiveDocId();
      assert.strictEqual(secondId, 11);

      const openIdx = env.calls.findIndex((c) => c.tool === "open_document");
      const switchIdx = env.calls.findIndex((c) => c.tool === "execute" && c.args.command === "view.switchWindows" && c.args.params.id === secondId);
      const closeIdx = env.calls.findIndex((c) => c.tool === "execute" && c.args.command === "file.closeDocument");
      const newGetTextIdx = env.calls.findIndex((c) => c.tool === "get_text" && c.args.doc === secondId);
      const newUndoIdx = env.calls.findIndex((c) => c.tool === "execute" && c.args.command === "edit.undoHistory" && c.args.doc === secondId);
      assert.ok(openIdx !== -1 && switchIdx > openIdx && closeIdx > switchIdx, "open -> activate/verify -> close previous ordering must hold");
      assert.strictEqual(
        env.calls.slice(switchIdx + 1, closeIdx).some((c) => c.tool === "list_documents"),
        false,
        "must not issue an extra list_documents call between view.switchWindows and file.closeDocument when switch response contains documents"
      );
      assert.strictEqual(
        env.calls.slice(switchIdx + 1, closeIdx).length,
        0,
        "file.closeDocument must immediately follow view.switchWindows when switch response contains documents"
      );
      assert.ok(
        newGetTextIdx > closeIdx && newUndoIdx > closeIdx,
        "baseline capture (get_text and edit.undoHistory) for the new doc must happen after file.closeDocument of the previous doc"
      );
      assert.deepStrictEqual(env.calls[closeIdx].args.params, { id: firstId, force: true });

      const closeCalls = env.calls.filter((c) => c.tool === "execute" && c.args.command === "file.closeDocument");
      assert.strictEqual(closeCalls.every((c) => c.args.params.id !== 1 && c.args.params.id !== 2), true, "user documents must NEVER be closed");

      await session.close();
      assert.strictEqual(env.docs.some((d) => d.id === 1), true);
      assert.strictEqual(env.docs.some((d) => d.id === 2), true);
      assert.strictEqual(env.docs.some((d) => d.id === secondId), false, "staging doc must be closed on exit");
      assert.strictEqual(env.isAppStopped(), false, "owned WordCraft must stay open when user documents are open");
    });

    await check("recovery/backstage page blocks session cleanly without ever clicking Restore or Discard", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-recovery");

      const backstageEnv = createFakeWordcraftEnvironment({
        uiState: { tab: "File", backstagePage: "recover" },
        recoveryState: { enabled: true, busy: false, documents: [{ id: "rec-1", title: "Unsaved" }], error: null }
      });
      await assert.rejects(
        () => live.startLiveSession({
          targetArg: projDir,
          skipInstallCheck: true,
          stateFile: path.join(tmpDir, "rec-state-1.json"),
          wordcraftConfigDirs: [],
          listProcessesFn: () => [],
          probeFn: async () => false,
          watch: false,
          buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml("Doc")])); },
          startWordcraftSessionFn: backstageEnv.startWordcraftSessionFn,
          log: () => {},
          warn: () => {}
        }),
        (err) => err.code === "WORDCRAFT_RECOVERY_BLOCKED" && /Continue without restoring/i.test(err.message)
      );
      assert.strictEqual(backstageEnv.calls.some((c) => c.tool === "click" || c.tool === "key"), false);
      assert.strictEqual(backstageEnv.calls.some((c) => c.tool === "open_document"), false);
      assert.strictEqual(backstageEnv.isAppStopped(), false, "WordCraft stays open so user can click Continue without restoring");

      const emptyPagesEnv = createFakeWordcraftEnvironment({
        uiState: { tab: "Home", pages: [] },
        recoveryState: { enabled: true, busy: false, documents: [{ id: "rec-2" }], error: null }
      });
      await assert.rejects(
        () => live.startLiveSession({
          targetArg: projDir,
          skipInstallCheck: true,
          stateFile: path.join(tmpDir, "rec-state-2.json"),
          wordcraftConfigDirs: [],
          listProcessesFn: () => [],
          probeFn: async () => false,
          watch: false,
          buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml("Doc")])); },
          startWordcraftSessionFn: emptyPagesEnv.startWordcraftSessionFn,
          log: () => {},
          warn: () => {}
        }),
        (err) => err.code === "WORDCRAFT_RECOVERY_BLOCKED" && /Continue without restoring/i.test(err.message)
      );

      const cleanStartEnv = createFakeWordcraftEnvironment({
        uiState: { tab: "File" },
        recoveryState: { enabled: true, busy: false, documents: [], error: null },
        clearBackstageOnOpen: true
      });
      const cleanSession = await live.startLiveSession({
        targetArg: projDir,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "rec-state-3.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml("Doc")])); },
        startWordcraftSessionFn: cleanStartEnv.startWordcraftSessionFn,
        log: () => {},
        warn: () => {}
      });
      assert.strictEqual(cleanSession.getActiveDocId(), 10);
      await cleanSession.close();
    });

    await check("dirty buffer detection warns and supports keep, save-copy, discard, and safe shutdown", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-dirty");
      const env = createFakeWordcraftEnvironment();
      const warnings = [];
      let choice = "keep";
      let text = "Initial paragraph.";

      const session = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-dirty"),
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "dirty-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml(text)])); },
        startWordcraftSessionFn: env.startWordcraftSessionFn,
        onDirtyBuffer: async () => choice,
        log: () => {},
        warn: (m) => warnings.push(m)
      });

      const docId1 = session.getActiveDocId();
      env.simulateUserEdit(docId1, "User typed directly inside WordCraft!");
      text = "Updated from Markdown.";
      const keepRes = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(keepRes.action, "paused-dirty");
      assert.strictEqual(session.isPausedForDirtyBuffer(), true);
      assert.strictEqual(env.docs.some((d) => d.id === docId1), true, "keep must NEVER close user-edited preview");
      assert.ok(warnings.some((w) => /Markdown is the source of truth/i.test(w) && /preview only/i.test(w)));

      env.simulateUserClosesDoc(docId1);
      text = "Fresh Markdown after user closed tab.";
      const resumed = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(resumed.action, "reload");
      assert.strictEqual(session.isPausedForDirtyBuffer(), false);
      const docId2 = session.getActiveDocId();

      text = "Patched by Nyerast.";
      const patched = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(patched.action, "patch");
      assert.strictEqual(env.docs.find((d) => d.id === docId2).dirty, true);

      env.simulateUserEdit(docId2, "User edited AFTER a Nyerast patch!");
      choice = "save-copy";
      text = "Markdown reload after rescue copy.";
      const rescueEvents = [];
      let savedRescuePath = null;
      const origSave = env.client.saveDocument;
      env.client.saveDocument = async (opts) => {
        savedRescuePath = opts.path;
        rescueEvents.push(opts.path);
        return origSave(opts);
      };
      const saveRes = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(saveRes.action, "reload");
      assert.strictEqual(rescueEvents.length, 1);
      assert.ok(savedRescuePath && fs.existsSync(savedRescuePath), "rescue copy must exist on disk");
      assert.strictEqual(env.docs.some((d) => d.id === docId2), false, "old doc closed only after rescue copy verified");

      const docId3 = session.getActiveDocId();
      env.simulateUserEdit(docId3, "User edit to discard explicitly.");
      choice = "discard";
      text = "Markdown reload after explicit discard.";
      const discRes = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(discRes.action, "reload");
      assert.strictEqual(env.docs.some((d) => d.id === docId3), false);

      const docId4 = session.getActiveDocId();
      env.simulateUserEdit(docId4, "User edit right before Ctrl+C");
      const closeRes = await session.close({ reason: "SIGINT" });
      assert.strictEqual(closeRes.preservedUserEdits, true);
      assert.strictEqual(env.docs.some((d) => d.id === docId4), true, "Ctrl+C must NOT silently discard unrescued user edit");
      assert.strictEqual(env.isAppStopped(), false, "WordCraft stays open to protect unrescued user edit");
    });

    await check("signals, startup failure, WordCraft mid-session close, and invalid Markdown clean up safely", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-lifecycle");
      const sigEnv = createFakeWordcraftEnvironment();
      const fakeProcess = new EventEmitter();
      let signalResolve = null;
      const signalPromise = new Promise((resolve) => { signalResolve = resolve; });
      let text = "Signal test initial.";

      const sigSession = await live.startLiveSession({
        targetArg: projDir,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "sig-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        registerSignals: true,
        signalTarget: fakeProcess,
        onSignal: (sig, code) => { signalResolve({ sig, code }); },
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml(text)])); },
        startWordcraftSessionFn: sigEnv.startWordcraftSessionFn,
        log: () => {},
        warn: () => {}
      });

      text = "Signal test patched by Nyerast.";
      await sigSession.syncOnce(["chapters/ch1.md"]);
      const patchedId = sigSession.getActiveDocId();
      assert.strictEqual(sigEnv.docs.find((d) => d.id === patchedId).dirty, true);
      const sigStagingDir = sigSession.staging.dir;

      fakeProcess.emit("SIGINT");
      const signalExit = await signalPromise;
      await sigSession.ended;
      assert.deepStrictEqual(signalExit, { sig: "SIGINT", code: 130 });
      assert.strictEqual(sigEnv.docs.some((d) => d.id === patchedId), false, "Nyerast-patched dirty staging doc must close on SIGINT");
      assert.strictEqual(sigEnv.isAppStopped(), true, "owned WordCraft must stop cleanly on SIGINT");
      assert.strictEqual(fs.existsSync(sigStagingDir), false, "staging dir must be cleaned up");

      const termEnv = createFakeWordcraftEnvironment();
      const fakeTermProcess = new EventEmitter();
      let termResolve = null;
      const termPromise = new Promise((resolve) => { termResolve = resolve; });
      const termSession = await live.startLiveSession({
        targetArg: projDir,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "term-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        registerSignals: true,
        signalTarget: fakeTermProcess,
        onSignal: (sig, code) => { termResolve({ sig, code }); },
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml("Term test")])); },
        startWordcraftSessionFn: termEnv.startWordcraftSessionFn,
        log: () => {},
        warn: () => {}
      });
      const termDocId = termSession.getActiveDocId();
      fakeTermProcess.emit("SIGTERM");
      assert.deepStrictEqual(await termPromise, { sig: "SIGTERM", code: 143 });
      await termSession.ended;
      assert.strictEqual(termEnv.docs.some((d) => d.id === termDocId), false, "staging doc must close on SIGTERM");
      assert.strictEqual(termEnv.isAppStopped(), true, "owned WordCraft must stop cleanly on SIGTERM");

      const startupFailEnv = createFakeWordcraftEnvironment();
      await assert.rejects(
        () => live.startLiveSession({
          targetArg: projDir,
          skipInstallCheck: true,
          stateFile: path.join(tmpDir, "watch-fail-state.json"),
          wordcraftConfigDirs: [],
          listProcessesFn: () => [],
          probeFn: async () => false,
          watchFn: () => { throw new Error("EMFILE: too many open files"); },
          buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml("Watch fail")])); },
          startWordcraftSessionFn: startupFailEnv.startWordcraftSessionFn,
          log: () => {},
          warn: () => {}
        }),
        (err) => err.code === "LIVE_WATCH_FAILED"
      );
      assert.strictEqual(startupFailEnv.docs.some((d) => d.id === 10), false, "startup watch failure must close opened staging doc");
      assert.strictEqual(startupFailEnv.isAppStopped(), true, "startup watch failure must stop owned WordCraft");

      const reusedMidEnv = createFakeWordcraftEnvironment();
      const reusedMidSession = await live.startLiveSession({
        targetArg: projDir,
        connect: { host: "127.0.0.1", port: 7981 },
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "reused-mid-state.json"),
        watch: false,
        connectWordcraftFn: reusedMidEnv.connectWordcraftFn,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml("Reused mid")])); },
        log: () => {},
        warn: () => {}
      });
      reusedMidEnv.simulateClientDisconnect(new Error("WordCraft closed"));
      const reusedMidEnd = await reusedMidSession.ended;
      assert.strictEqual(reusedMidEnd.wordcraftClosed, true, "reused WordCraft disconnect must end session cleanly");

      const midCloseEnv = createFakeWordcraftEnvironment();
      const midWatch = createFakeWatcherRegistry();
      const midSession = await live.startLiveSession({
        targetArg: projDir,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "mid-close-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watchFn: midWatch.watchFn,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml("Mid close")])); },
        startWordcraftSessionFn: midCloseEnv.startWordcraftSessionFn,
        log: () => {},
        warn: () => {}
      });
      const midStagingDir = midSession.staging.dir;
      midCloseEnv.simulateAppExit({ exitCode: 0, exitSignal: null });
      const midEnd = await midSession.ended;
      assert.strictEqual(midEnd.wordcraftClosed, true);
      assert.strictEqual(midWatch.watchers.every((w) => w.closed), true, "watchers must close when WordCraft exits mid-session");
      assert.strictEqual(fs.existsSync(midStagingDir), false, "staging dir must clean up when WordCraft exits mid-session");

      let launchOnBadMd = 0;
      await assert.rejects(
        () => live.startLiveSession({
          targetArg: projDir,
          skipInstallCheck: true,
          stateFile: path.join(tmpDir, "bad-md-state.json"),
          wordcraftConfigDirs: [],
          listProcessesFn: () => [],
          probeFn: async () => false,
          watch: false,
          buildDocxFn: async () => { throw new Error("pandoc exited with code 65: invalid YAML metadata"); },
          startWordcraftSessionFn: async () => { launchOnBadMd += 1; },
          log: () => {},
          warn: () => {}
        }),
        (err) => err.code === "LIVE_BUILD_FAILED" && /invalid YAML metadata/.test(err.message)
      );
      assert.strictEqual(launchOnBadMd, 0, "initial invalid Markdown must fail before launching WordCraft");

      const recoverEnv = createFakeWordcraftEnvironment();
      let failBuild = false;
      let mdText = "Valid initial prose.";
      const recoverSession = await live.startLiveSession({
        targetArg: projDir,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "bad-mid-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => {
          if (failBuild) throw new Error("pandoc exited with code 64: malformed markdown");
          fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml(mdText)]));
        },
        startWordcraftSessionFn: recoverEnv.startWordcraftSessionFn,
        log: () => {},
        warn: () => {}
      });
      const prevDocId = recoverSession.getActiveDocId();
      failBuild = true;
      const errCycle = await recoverSession.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(errCycle.action, "build-error");
      assert.strictEqual(recoverSession.getActiveDocId(), prevDocId, "failed rebuild must keep previous preview active");
      assert.strictEqual(recoverSession.staging.pendingPaths().length, 0, "failed staging file must be discarded");

      failBuild = false;
      mdText = "Fixed valid prose.";
      const okCycle = await recoverSession.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(okCycle.action, "patch");
      await recoverSession.close();
    });

    await check("open -> patch -> patch -> table patch -> shutdown force-closes staging doc with no warning, while genuine user edit is still protected", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-patch-reload-shutdown");
      const userDoc = { id: 2, path: "/home/user/user-doc.docx", dirty: false, active: true, text: "Pre-existing user document." };

      // 1) Clean sequence: open (id 3), patch 1, patch 2, reload (id 4), SIGINT shutdown
      const cleanEnv = createFakeWordcraftEnvironment({
        startDocId: 3,
        initialDocs: [userDoc]
      });
      const cleanWarnings = [];
      const cleanLogs = [];
      let blocks = [
        paraXml("LAPORAN AKADEMIK DAN PENELITIAN", "Heading1"),
        paraXml("Tuliskan latar belakang masalah penelitian di sini.")
      ];

      const cleanSession = await live.startLiveSession({
        targetArg: projDir,
        connect: { host: "127.0.0.1", port: 7987 },
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "seq-clean-state.json"),
        watch: false,
        connectWordcraftFn: cleanEnv.connectWordcraftFn,
        buildDocxFn: async (_dir, opts) => {
          fs.writeFileSync(opts.outputPath, buildDocxBytes(blocks));
        },
        log: (m) => cleanLogs.push(m),
        warn: (m) => cleanWarnings.push(m)
      });

      assert.strictEqual(cleanSession.reused, true);
      assert.strictEqual(cleanSession.getActiveDocId(), 3, "initial staging doc should be id 3 beside user doc id 2");

      // Simulate user window staying active between rounds (as on multi-window desktop)
      cleanEnv.docs.forEach((d) => { d.active = d.id === 2; });

      // Round 1: sentence change -> granular patch on doc 3
      blocks = [
        paraXml("LAPORAN AKADEMIK DAN PENELITIAN", "Heading1"),
        paraXml("Latar belakang masalah ini ditulis ulang secara live.")
      ];
      const r1 = await cleanSession.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(r1.action, "patch");
      assert.strictEqual(cleanSession.getActiveDocId(), 3);
      assert.strictEqual(cleanEnv.docs.find((d) => d.id === 3).dirty, true);
      assert.strictEqual(cleanEnv.docs.find((d) => d.id === 3).undoDepth, 1);

      // Round 2: added paragraph -> granular patch on doc 3
      blocks = blocks.concat([
        paraXml("Paragraf tambahan muncul secara real-time di WordCraft.")
      ]);
      const r2 = await cleanSession.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(r2.action, "patch");
      assert.strictEqual(cleanSession.getActiveDocId(), 3);
      assert.strictEqual(cleanEnv.docs.find((d) => d.id === 3).undoDepth, 2);

      // Round 3: table + citation paragraph patch into the same window
      blocks = blocks.concat([
        "<w:tbl><w:tr><w:tc>" + paraXml("Lamport (1994)") + "</w:tc></w:tr></w:tbl>",
        paraXml("Sistem penulisan dokumen dibahas oleh Lamport (1994).")
      ]);
      const opensBeforeR3 = cleanEnv.calls.filter((c) => c.tool === "open_document").length;
      const r3 = await cleanSession.syncOnce(["chapters/ch1.md", "references.bib"]);
      assert.strictEqual(r3.action, "patch", "table insert must patch in place, never open a second window");
      assert.strictEqual(cleanSession.getActiveDocId(), 3, "same staging window must stay active");
      assert.strictEqual(
        cleanEnv.calls.filter((c) => c.tool === "open_document").length,
        opensBeforeR3,
        "default save path must not open a new revision document"
      );

      // Also verify CRLF line-ending differences in get_text do not cause false positives
      const origGetText = cleanEnv.client.getText;
      cleanEnv.client.getText = async (opts) => {
        const res = await origGetText(opts);
        if (res && res.json && typeof res.json.text === "string") {
          const crlfText = res.json.text.replace(/\n/g, "\r\n");
          return Object.assign({}, res, {
            json: { text: crlfText },
            text: JSON.stringify({ text: crlfText })
          });
        }
        return res;
      };

      // Shutdown on SIGINT: staging doc id 3 must force-close with zero warnings
      const closeRes = await cleanSession.close({ reason: "SIGINT" });
      assert.strictEqual(closeRes.preservedUserEdits, false);
      assert.deepStrictEqual(cleanWarnings, [], "no dirty-buffer warning should be emitted when user never edited staging doc");
      assert.strictEqual(cleanEnv.docs.some((d) => d.id === 3), false, "staging doc id 3 must be closed on SIGINT");
      assert.strictEqual(cleanEnv.docs.some((d) => d.id === 2), true, "pre-existing user doc id 2 must remain open untouched");
      assert.strictEqual(cleanEnv.isAppStopped(), false, "reused WordCraft instance must stay running");
      const forceCloseId3 = cleanEnv.calls.find(
        (c) => c.tool === "execute" && c.args.command === "file.closeDocument" && c.args.params && c.args.params.id === 3 && c.args.params.force === true
      );
      assert.ok(forceCloseId3, "shutdown must call file.closeDocument({ id: 3, force: true })");

      // 2) Same sequence with a genuine direct user edit on reloaded doc id 4 (e.g. stray keystroke 'a')
      const editedEnv = createFakeWordcraftEnvironment({
        startDocId: 3,
        initialDocs: [userDoc]
      });
      const editedWarnings = [];
      let editBlocks = [
        paraXml("LAPORAN AKADEMIK DAN PENELITIAN", "Heading1"),
        paraXml("Tuliskan latar belakang masalah penelitian di sini.")
      ];
      const editedSession = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-seq-edited"),
        connect: { host: "127.0.0.1", port: 7987 },
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "seq-edited-state.json"),
        watch: false,
        connectWordcraftFn: editedEnv.connectWordcraftFn,
        buildDocxFn: async (_dir, opts) => {
          fs.writeFileSync(opts.outputPath, buildDocxBytes(editBlocks));
        },
        log: () => {},
        warn: (m) => editedWarnings.push(m)
      });

      editBlocks = [
        paraXml("LAPORAN AKADEMIK DAN PENELITIAN", "Heading1"),
        paraXml("Latar belakang masalah ini ditulis ulang secara live.")
      ];
      assert.strictEqual((await editedSession.syncOnce(["chapters/ch1.md"])).action, "patch");
      editBlocks = editBlocks.concat([paraXml("Paragraf tambahan baru.")]);
      assert.strictEqual((await editedSession.syncOnce(["chapters/ch1.md"])).action, "patch");
      editBlocks = editBlocks.concat(["<w:tbl><w:tr><w:tc>" + paraXml("Lamport (1994)") + "</w:tc></w:tr></w:tbl>"]);
      assert.strictEqual((await editedSession.syncOnce(["chapters/ch1.md", "references.bib"])).action, "patch");
      assert.strictEqual(editedSession.getActiveDocId(), 3);

      // Simulate genuine stray keystroke 'a' typed directly in WordCraft doc id 3
      const doc3 = editedEnv.docs.find((d) => d.id === 3);
      editedEnv.simulateUserEdit(3, "a" + doc3.text);

      const editedClose = await editedSession.close({ reason: "SIGINT" });
      assert.strictEqual(editedClose.preservedUserEdits, true, "genuine direct edit must be detected");
      assert.strictEqual(editedEnv.docs.some((d) => d.id === 3), true, "edited staging doc id 3 must NEVER be silently discarded");
      assert.strictEqual(editedEnv.docs.some((d) => d.id === 2), true, "user doc id 2 must remain open untouched");
      assert.ok(
        editedWarnings.some((w) =>
          /Left staging document \(id 3\)/.test(w) &&
          /content-modified/.test(w) &&
          /undo-history-changed/.test(w)
        ),
        "shutdown warning must report all triggered dirty-detection signals: " + JSON.stringify(editedWarnings)
      );

      // 3) Partial patch mutation followed by a held change must not false-fire dirty detection on shutdown
      let openShouldFail = false;
      const partialEnv = createFakeWordcraftEnvironment({
        startDocId: 3,
        initialDocs: [userDoc],
        failOpen: () => (openShouldFail ? "simulated open failure" : null)
      });
      const partialWarnings = [];
      let partialBlocks = [
        paraXml("First unchanged heading.", "Heading1"),
        paraXml("Alpha paragraph."),
        paraXml("Beta paragraph.")
      ];
      const partialSession = await live.startLiveSession({
        targetArg: projDir,
        connect: { host: "127.0.0.1", port: 7987 },
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "seq-partial-state.json"),
        watch: false,
        connectWordcraftFn: partialEnv.connectWordcraftFn,
        buildDocxFn: async (_dir, opts) => {
          fs.writeFileSync(opts.outputPath, buildDocxBytes(partialBlocks));
        },
        log: () => {},
        warn: (m) => partialWarnings.push(m)
      });

      // Two patches: first succeeds (mutating doc 3), second fails select_text; change is held
      let selectCalls = 0;
      const rawCallTool = partialEnv.client.callTool;
      partialEnv.client.callTool = async (name, args, reqOpts) => {
        if (name === "select_text") {
          selectCalls += 1;
          if (selectCalls === 2) {
            return { isError: true, text: "simulated second select failure", json: null, content: [] };
          }
        }
        return rawCallTool(name, args, reqOpts);
      };
      openShouldFail = true;
      partialBlocks = [
        paraXml("First unchanged heading.", "Heading1"),
        paraXml("Alpha paragraph updated."),
        paraXml("Beta paragraph updated.")
      ];
      const partialRes = await partialSession.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(partialRes.action, "held", "patch failure holds instead of opening a second window");
      assert.strictEqual(partialEnv.calls.some((c) => c.tool === "open_document" && /Document-r/.test(String(c.args.path || "")) && c.args.path !== partialEnv.docs[1].path), false);
      assert.strictEqual(partialEnv.docs.find((d) => d.id === 3).dirty, true, "first patch mutated doc 3 before failure");

      const partialClose = await partialSession.close({ reason: "SIGINT" });
      assert.strictEqual(partialClose.preservedUserEdits, false, "Nyerast's own aborted patch must not false-trigger user-edit warning");
      assert.ok(partialWarnings.some((w) => /No second window was opened/.test(w)));
      assert.strictEqual(partialWarnings.some((w) => /Left staging document/.test(w)), false);
      assert.strictEqual(partialEnv.docs.some((d) => d.id === 3), false, "doc 3 must close cleanly on shutdown");
    });

    await check("ownership tracking fails closed, rejects untitled IDs, normalizes Windows extended paths, and cleans up failed activation", async () => {
      assert.strictEqual(
        live.canonicalComparePath("\\\\?\\C:\\Users\\runneradmin\\Temp\\Document-r1.docx", { platform: "win32" }),
        live.canonicalComparePath("C:\\Users\\RUNNERADMIN\\Temp\\Document-r1.docx", { platform: "win32" })
      );
      assert.strictEqual(
        live.canonicalComparePath("\\\\?\\UNC\\server\\share\\doc.docx", { platform: "win32" }),
        live.canonicalComparePath("\\\\server\\share\\doc.docx", { platform: "win32" })
      );

      const ownedIds = new Set([10]);
      const ownedPaths = new Map([[10, path.join(tmpDir, "Document-r1.docx")]]);
      assert.strictEqual(
        live.isTrackedStagingDoc({ id: 10, path: null, dirty: true, active: true }, ownedIds, ownedPaths),
        false,
        "untitled doc with recycled id must NEVER match tracked staging doc"
      );

      const closeEnv = createFakeWordcraftEnvironment({
        initialDocs: [{ id: 10, path: path.join(tmpDir, "Document-r1.docx"), dirty: false, active: true }]
      });
      const failListClient = Object.assign({}, closeEnv.client, {
        listDocuments: async () => ({ isError: true, text: "list failed", json: null, content: [] })
      });
      const failCloseRes = await live.closeTrackedStagingDoc(failListClient, 10, {
        ownedDocIds: new Set([10]),
        ownedDocPaths: new Map([[10, path.join(tmpDir, "Document-r1.docx")]]),
        userEditedDocIds: new Set(),
        userEditedReasons: new Map(),
        activeDocId: 10,
        activeStagingPath: path.join(tmpDir, "Document-r1.docx")
      });
      assert.strictEqual(failCloseRes.closed, false);
      assert.strictEqual(failCloseRes.reason, "list-unavailable");
      assert.strictEqual(
        closeEnv.calls.some((c) => c.tool === "execute" && c.args.command === "file.closeDocument"),
        false,
        "must fail closed and never force-close when list_documents is unavailable"
      );

      const projDir = makeProjectFixture(tmpDir, "proj-ownership-hardening");
      const stagingRoot = path.join(tmpDir, "staging-ownership");
      let switchShouldFail = false;
      const actEnv = createFakeWordcraftEnvironment({
        openLeavesInactive: true,
        initialDocs: [{ id: 1, path: "/home/user/owned-by-user.docx", dirty: false, active: true }]
      });
      const rawActExecute = actEnv.client.execute;
      actEnv.client.execute = async (command, params, reqOpts) => {
        if (command === "view.switchWindows" && switchShouldFail) {
          return { isError: false, text: "{}", json: { documents: [] }, content: [] };
        }
        return rawActExecute(command, params, reqOpts);
      };
      let revText = "Activation v1.";
      const actSession = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: stagingRoot,
        reloadOnly: true,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "act-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml(revText)])); },
        startWordcraftSessionFn: actEnv.startWordcraftSessionFn,
        log: () => {},
        warn: () => {}
      });
      const firstId = actSession.getActiveDocId();
      switchShouldFail = true;
      revText = "Activation v2 fails switch.";
      await assert.rejects(
        () => actSession.syncOnce(["chapters/ch1.md"]),
        (err) => err.code === "WORDCRAFT_ACTIVATE_FAILED" && /\(id 11\)/.test(err.message)
      );
      assert.strictEqual(actSession.getActiveDocId(), firstId);
      assert.strictEqual(actEnv.docs.some((d) => d.id === 11), false, "failed newly opened staging revision must be closed so no duplicate window leaks");
      assert.strictEqual(actEnv.docs.some((d) => d.id === 1), true, "user doc must remain untouched");
      await actSession.close();

      const mismatchEnv = createFakeWordcraftEnvironment({
        initialDocs: [{ id: 1, path: "/home/user/owned-by-user.docx", dirty: false, active: true }]
      });
      mismatchEnv.client.openDocument = async () => ({
        isError: false,
        text: JSON.stringify({ id: 1, path: "/home/user/owned-by-user.docx" }),
        json: { id: 1, path: "/home/user/owned-by-user.docx" },
        content: []
      });
      await assert.rejects(
        () => live.startLiveSession({
          targetArg: projDir,
          stagingRootDir: stagingRoot,
          skipInstallCheck: true,
          stateFile: path.join(tmpDir, "mismatch-state.json"),
          wordcraftConfigDirs: [],
          listProcessesFn: () => [],
          probeFn: async () => false,
          watch: false,
          buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml("Mismatch test")])); },
          startWordcraftSessionFn: mismatchEnv.startWordcraftSessionFn,
          log: () => {},
          warn: () => {}
        }),
        (err) => err.code === "WORDCRAFT_OPEN_VERIFY_FAILED"
      );
      assert.strictEqual(mismatchEnv.docs.some((d) => d.id === 1), true, "mismatched user doc must never be adopted or closed");
    });

    await check("shutdown handles mid-close disconnect, protects user docs when ownedDocIds is empty, cancels pending dirty prompt, and exits deterministically on signals", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-shutdown-hardening");
      const stagingRoot = path.join(tmpDir, "staging-shutdown");

      const discEnv = createFakeWordcraftEnvironment();
      const discStateFile = path.join(tmpDir, "disc-close-state.json");
      const discSession = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: stagingRoot,
        skipInstallCheck: true,
        stateFile: discStateFile,
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml("Disconnect on close")])); },
        startWordcraftSessionFn: discEnv.startWordcraftSessionFn,
        log: () => {},
        warn: () => {}
      });
      const discStageDir = discSession.staging.dir;
      discEnv.setDisconnectOnNextList(true);
      const discCloseRes = await discSession.close({ reason: "SIGINT" });
      assert.strictEqual(discCloseRes.reason, "SIGINT");
      await discSession.ended;
      assert.strictEqual(discEnv.isAppStopped(), true, "owned app must still stop when listDocuments throws during close");
      assert.strictEqual(fs.existsSync(discStageDir), false, "staging dir must still clean up when listDocuments throws during close");
      assert.strictEqual(fs.existsSync(discStateFile), false, "state file must be cleared after stopping app");

      let buildStartedResolve = null;
      let releaseBuild = null;
      const buildStarted = new Promise((r) => { buildStartedResolve = r; });
      const midBuildEnv = createFakeWordcraftEnvironment();
      let buildCount = 0;
      const midBuildSession = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: stagingRoot,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "mid-build-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => {
          buildCount += 1;
          if (buildCount === 2) {
            buildStartedResolve();
            await new Promise((r) => { releaseBuild = r; });
          }
          fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml("Build " + buildCount)]));
        },
        startWordcraftSessionFn: midBuildEnv.startWordcraftSessionFn,
        log: () => {},
        warn: () => {}
      });
      midBuildEnv.calls.length = 0;
      const syncPromise = midBuildSession.syncOnce(["chapters/ch1.md"]);
      await buildStarted;
      const closePromise = midBuildSession.close({ reason: "SIGTERM" });
      releaseBuild();
      const syncOut = await syncPromise;
      await closePromise;
      assert.strictEqual(syncOut.action, "closed", "in-flight sync must abort immediately once close() starts");
      assert.strictEqual(midBuildEnv.calls.some((c) => c.tool === "open_document" || c.tool === "type_text" || c.tool === "batch"), false);

      const promptEnv = createFakeWordcraftEnvironment();
      let promptStartedResolve = null;
      const promptStarted = new Promise((r) => { promptStartedResolve = r; });
      let promptAborted = false;
      let promptText = "Initial prompt text.";
      const promptSession = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: stagingRoot,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "prompt-abort-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml(promptText)])); },
        startWordcraftSessionFn: promptEnv.startWordcraftSessionFn,
        onDirtyBuffer: (info) => new Promise((resolve) => {
          promptStartedResolve();
          if (info.signal) {
            info.signal.addEventListener("abort", () => {
              promptAborted = true;
              resolve("keep");
            }, { once: true });
          }
        }),
        log: () => {},
        warn: () => {}
      });
      const promptDocId = promptSession.getActiveDocId();
      promptEnv.simulateUserEdit(promptDocId, "Unsaved user typing.");
      promptText = "Markdown changed while prompt awaits.";
      const promptSync = promptSession.syncOnce(["chapters/ch1.md"]);
      await promptStarted;
      const promptClose = await promptSession.close({ reason: "SIGTERM" });
      const promptSyncRes = await promptSync;
      assert.strictEqual(promptAborted, true, "close() must abort pending dirty-buffer prompt instead of deadlocking");
      assert.strictEqual(promptSyncRes.action, "closed");
      assert.strictEqual(promptClose.preservedUserEdits, true);
      assert.strictEqual(promptEnv.docs.some((d) => d.id === promptDocId), true, "aborted prompt must preserve edited staging doc");
      assert.strictEqual(promptEnv.isAppStopped(), false, "WordCraft stays open to preserve edited doc");

      const emptyOwnedEnv = createFakeWordcraftEnvironment({
        failOpen: () => (emptyOwnedFailOpen ? "open failed after manual close" : null)
      });
      let emptyOwnedFailOpen = false;
      let emptyText = "Before manual close.";
      const emptyOwnedSession = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: stagingRoot,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "empty-owned-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml(emptyText)])); },
        startWordcraftSessionFn: emptyOwnedEnv.startWordcraftSessionFn,
        log: () => {},
        warn: () => {}
      });
      emptyOwnedEnv.docs.push({
        id: 77,
        title: "important-notes",
        path: "/home/user/important-notes.docx",
        dirty: true,
        active: true,
        text: "Important user work",
        undoDepth: 1,
        appliedRuns: []
      });
      emptyOwnedEnv.simulateUserClosesDoc(emptyOwnedSession.getActiveDocId());
      emptyOwnedFailOpen = true;
      emptyText = "Trigger sync after staging closed.";
      await assert.rejects(() => emptyOwnedSession.syncOnce(["chapters/ch1.md"]), /open failed after manual close/);
      assert.deepStrictEqual(emptyOwnedSession.getOwnedDocIds(), []);
      await emptyOwnedSession.close({ reason: "SIGINT" });
      assert.strictEqual(emptyOwnedEnv.isAppStopped(), false, "owned WordCraft must stay open when user doc exists even if ownedDocIds is empty");

      const cliEnv = createFakeWordcraftEnvironment();
      const fakeCliSig = new EventEmitter();
      let cliReadyResolve = null;
      const cliReady = new Promise((r) => { cliReadyResolve = r; });
      const cliRunPromise = live.runLiveCli([projDir], {
        stagingRootDir: stagingRoot,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "cli-sig-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        signalTarget: fakeCliSig,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml("CLI sig")])); },
        startWordcraftSessionFn: cliEnv.startWordcraftSessionFn,
        log: (m) => { if (/Live preview \(experimental\) ready/.test(m)) cliReadyResolve(); },
        warn: () => {}
      });
      await cliReady;
      fakeCliSig.emit("SIGINT");
      const cliExitCode = await cliRunPromise;
      assert.strictEqual(cliExitCode, 130, "runLiveCli must exit 130 on SIGINT");
      assert.strictEqual(cliEnv.isAppStopped(), true);

      const startupSigEnv = createFakeWordcraftEnvironment();
      const fakeStartupSig = new EventEmitter();
      let startupBuildStarted = null;
      let releaseStartupBuild = null;
      const startupBuildReady = new Promise((r) => { startupBuildStarted = r; });
      const startupCliPromise = live.runLiveCli([projDir], {
        stagingRootDir: stagingRoot,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "startup-sig-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        signalTarget: fakeStartupSig,
        buildDocxFn: async (_dir, opts) => {
          startupBuildStarted();
          await new Promise((r) => { releaseStartupBuild = r; });
          fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml("Startup sig")]));
        },
        startWordcraftSessionFn: startupSigEnv.startWordcraftSessionFn,
        log: () => {},
        warn: () => {}
      });
      await startupBuildReady;
      fakeStartupSig.emit("SIGTERM");
      releaseStartupBuild();
      const startupCode = await startupCliPromise;
      assert.strictEqual(startupCode, 143, "runLiveCli interrupted during startup build must exit 143 without launching WordCraft");
      assert.strictEqual(startupSigEnv.calls.length, 0);
    });

    await check("instance reuse, process listing, watcher paths, debounce parsing, and patch guards handle edge cases", async () => {
      assert.match(live.parseLiveCliArgs(["--debounce="]).error, /Invalid value/i);
      assert.match(live.parseLiveCliArgs(["--debounce", "   "]).error, /Invalid value/i);
      assert.match(live.parseLiveCliArgs(["--debounce", "2147483648"]).error, /Invalid value/i);

      assert.strictEqual(live.extractControlPortFromArgs('wordcraft.exe --control="7988"'), 7988);
      assert.strictEqual(live.extractControlPortFromArgs("wordcraft.exe --control '7989'"), 7989);

      let posixCmd = null;
      const posixList = live.listRunningWordcraftProcesses({
        platform: "darwin",
        execFn: (bin, args) => {
          posixCmd = { bin, args };
          return { status: 0, stdout: "  321 /Users/Long Name/WordCraft.app/Contents/MacOS/WordCraft --control 7990\n" };
        }
      });
      assert.deepStrictEqual(posixCmd, { bin: "ps", args: ["-ww", "-eo", "pid=,args="] });
      assert.deepStrictEqual(posixList, [
        { pid: 321, args: "/Users/Long Name/WordCraft.app/Contents/MacOS/WordCraft --control 7990", controlPort: 7990 }
      ]);

      let winCmd = null;
      const winList = live.listRunningWordcraftProcesses({
        platform: "win32",
        appBin: "C:\\Tools\\wordcraft-beta.exe",
        execFn: (bin, args) => {
          winCmd = { bin, args };
          return {
            status: 0,
            stdout: "612\twordcraft-beta.exe\t\"C:\\Tools\\wordcraft-beta.exe\" --control=\"8011\"\r\n"
          };
        }
      });
      assert.strictEqual(winCmd.bin, "powershell");
      assert.match(winCmd.args[3], /-Filter "Name='wordcraft\.exe' OR Name='wordcraft' OR Name='wordcraft-beta\.exe'"/);
      assert.deepStrictEqual(winList, [
        { pid: 612, args: '"C:\\Tools\\wordcraft-beta.exe" --control="8011"', controlPort: 8011 }
      ]);

      let portInUseLaunches = 0;
      await assert.rejects(
        () => live.acquireWordcraftConnection({
          skipInstallCheck: true,
          port: 7991,
          stateFile: path.join(tmpDir, "occupied-port-state.json"),
          wordcraftConfigDirs: [],
          listProcessesFn: () => [],
          probeFn: async () => true,
          connectWordcraftFn: async () => { throw new Error("Timed out connecting"); },
          startWordcraftSessionFn: async () => { portInUseLaunches += 1; }
        }),
        (err) => err.code === "WORDCRAFT_PORT_IN_USE" && /7991/.test(err.message)
      );
      assert.strictEqual(portInUseLaunches, 0, "occupied non-WordCraft --port must fail fast without spawning WordCraft");

      const closeEvents = [];
      const bridgeStateFile = path.join(tmpDir, "bridge-state.json");
      live.writeInstanceState(bridgeStateFile, { host: "127.0.0.1", port: 7992, pid: 101, launchedByNyerast: false });
      const winEnv = createFakeWordcraftEnvironment();
      const acquired = await live.acquireWordcraftConnection({
        skipInstallCheck: true,
        env: Object.assign({}, process.env, { WORDCRAFT_CONTROL_TOKEN: "b".repeat(64) }),
        stateFile: bridgeStateFile,
        wordcraftConfigDirs: [],
        listProcessesFn: () => [{ pid: 202, args: "wordcraft --control 7993", controlPort: 7993 }],
        probeFn: async () => true,
        onClose: (err) => closeEvents.push(err ? err.message : "closed"),
        connectWordcraftFn: async (opts) => {
          if (opts.port === 7992) {
            if (typeof opts.onClose === "function") opts.onClose(new Error("failed-candidate-close"));
            throw new Error("not wordcraft");
          }
          const conn = await winEnv.connectWordcraftFn(opts);
          if (typeof opts.onClose === "function") opts.onClose(new Error("early-winner-disconnect"));
          return conn;
        }
      });
      assert.strictEqual(acquired.port, 7993);
      assert.deepStrictEqual(closeEvents, ["early-winner-disconnect"], "failed candidate close must never leak; winning early close must replay");
      let replayedErr = null;
      await new Promise((resolve) => {
        acquired.onClientClose((err) => {
          replayedErr = err ? err.message : null;
          resolve();
        });
      });
      assert.strictEqual(replayedErr, "early-winner-disconnect");

      assert.strictEqual(
        live.planPatchOperations([{
          type: "deleteParagraph",
          prevIndex: 1,
          find: "After section break"
        }], {
          prevBlocks: [
            { kind: "paragraph", features: ["section"] },
            { kind: "paragraph", features: [] }
          ]
        }).ok,
        true,
        "deleting paragraph after a section break patches in place"
      );

      const wrappedBatchFail = await live.applyPatchOperations({
        callTool: async () => ({
          isError: false,
          text: JSON.stringify({ results: [{ command: "para.style", ok: false, error: "unknown style" }] }),
          json: { results: [{ command: "para.style", ok: false, error: "unknown style" }] }
        })
      }, [{ tool: "batch", args: { commands: [{ command: "para.style", params: { style: "Missing" } }] } }]);
      assert.strictEqual(wrappedBatchFail.ok, false);
      assert.strictEqual(wrappedBatchFail.reason, "batch-command-failed");

      const tmpProjParent = path.join(tmpDir, "tmp", "nested-project");
      fs.mkdirSync(path.join(tmpProjParent, "chapters"), { recursive: true });
      fs.writeFileSync(path.join(tmpProjParent, "metadata.yml"), 'title: "Tmp Path Test"\n', "utf8");
      fs.writeFileSync(path.join(tmpProjParent, "chapters", "ch1.md"), "# Ch1\n\nBody.\n", "utf8");
      const watchReg = createFakeWatcherRegistry();
      const watchEvents = [];
      const watchEnv = createFakeWordcraftEnvironment();
      let watchRev = 1;
      const watchSession = await live.startLiveSession({
        targetArg: tmpProjParent,
        stagingRootDir: path.join(tmpDir, "staging-watch-paths"),
        debounceMs: 15,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "watch-paths-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watchFn: watchReg.watchFn,
        buildDocxFn: async (_dir, opts) => {
          fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml("Watch rev " + watchRev)]));
        },
        startWordcraftSessionFn: watchEnv.startWordcraftSessionFn,
        onEvent: (ev) => { if (ev.changedFiles) watchEvents.push(ev.changedFiles); },
        log: () => {},
        warn: () => {}
      });
      watchRev = 2;
      watchReg.emitChange("ch1.md", path.join(tmpProjParent, "chapters"));
      await watchSession.scheduler.waitIdle();
      assert.deepStrictEqual(watchEvents[0], ["chapters/ch1.md"], "subdir watcher must preserve relative directory prefix");

      watchRev = 3;
      watchReg.emitChange(null, path.join(tmpProjParent, "chapters"));
      await watchSession.scheduler.waitIdle();
      assert.deepStrictEqual(watchEvents[1], ["chapters/*"], "null filename in content subdir must still trigger rebuild");

      watchRev = 4;
      assert.strictEqual(
        watchSession.triggerChange(path.join(tmpProjParent, "chapters", "ch1.md")),
        true,
        "absolute path inside a project located under /tmp must not be ignored"
      );
      await watchSession.scheduler.waitIdle();
      assert.deepStrictEqual(watchEvents[2], ["chapters/ch1.md"]);

      await watchSession.close();
    });

    await check("patch sync opens/closes no windows, explicit reload defers baseline past close with switch fallbacks, and tolerates close or baseline failures", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-reload-window-ux");
      const stagingRoot = path.join(tmpDir, "staging-reload-window-ux");

      // 1) Patch sync makes zero open_document / file.closeDocument calls; direct-active reload closes previous before baseline
      const patchEnv = createFakeWordcraftEnvironment({
        initialDocs: [{ id: 1, path: "/home/user/notes.docx", dirty: false, active: true }]
      });
      let patchBlocks = [paraXml("Intro heading.", "Heading1"), paraXml("Original sentence.")];
      const patchSession = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: stagingRoot,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "ux-patch-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes(patchBlocks)); },
        startWordcraftSessionFn: patchEnv.startWordcraftSessionFn,
        log: () => {},
        warn: () => {}
      });
      const patchDocId = patchSession.getActiveDocId();

      patchEnv.calls.length = 0;
      patchBlocks = [paraXml("Intro heading.", "Heading1"), paraXml("Updated sentence in place.")];
      const patchRes = await patchSession.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(patchRes.action, "patch");
      assert.strictEqual(patchSession.getActiveDocId(), patchDocId);
      assert.strictEqual(patchEnv.calls.some((c) => c.tool === "open_document"), false, "patch sync must make no open_document calls");
      assert.strictEqual(
        patchEnv.calls.some((c) => c.tool === "execute" && c.args.command === "file.closeDocument"),
        false,
        "patch sync must make no file.closeDocument calls"
      );

      patchEnv.calls.length = 0;
      patchBlocks = patchBlocks.concat(["<w:tbl><w:tr><w:tc>" + paraXml("Cell") + "</w:tc></w:tr></w:tbl>"]);
      const tablePatchRes = await patchSession.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(tablePatchRes.action, "patch", "table insert patches in the same window");
      assert.strictEqual(patchSession.getActiveDocId(), patchDocId);
      assert.strictEqual(patchEnv.calls.some((c) => c.tool === "open_document"), false,
        "default save path must never open a second revision window");
      assert.strictEqual(
        patchEnv.calls.some((c) => c.tool === "execute" && c.args.command === "file.closeDocument"),
        false
      );
      await patchSession.close();

      // 2) view.switchWindows fallback when response lacks documents list, and path-less documents snapshot support
      let switchMode = "no-docs";
      const fbEnv = createFakeWordcraftEnvironment({
        openLeavesInactive: true,
        initialDocs: [{ id: 1, path: "/home/user/notes.docx", dirty: false, active: true }]
      });
      const rawFbExecute = fbEnv.client.execute;
      fbEnv.client.execute = async (command, params, reqOpts) => {
        const res = await rawFbExecute(command, params, reqOpts);
        if (command === "view.switchWindows" && !res.isError) {
          if (switchMode === "no-docs") {
            return { isError: false, text: JSON.stringify({ ok: true }), json: { ok: true }, content: [] };
          }
          if (switchMode === "pathless-docs" && res.json && Array.isArray(res.json.documents)) {
            const stripped = res.json.documents.map(({ id, title, dirty, active }) => ({ id, title, dirty, active }));
            return { isError: false, text: JSON.stringify({ documents: stripped }), json: { documents: stripped }, content: [] };
          }
        }
        return res;
      };
      let fbText = "Fallback rev 1.";
      const fbSession = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: stagingRoot,
        reloadOnly: true,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "ux-fallback-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml(fbText)])); },
        startWordcraftSessionFn: fbEnv.startWordcraftSessionFn,
        log: () => {},
        warn: () => {}
      });
      const fbDoc1 = fbSession.getActiveDocId();

      fbEnv.calls.length = 0;
      fbText = "Fallback rev 2.";
      const fbRes1 = await fbSession.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(fbRes1.action, "reload");
      const fbDoc2 = fbSession.getActiveDocId();
      const fbSwitchIdx = fbEnv.calls.findIndex((c) => c.tool === "execute" && c.args.command === "view.switchWindows" && c.args.params.id === fbDoc2);
      const fbCloseIdx = fbEnv.calls.findIndex((c) => c.tool === "execute" && c.args.command === "file.closeDocument");
      const fbTextIdx = fbEnv.calls.findIndex((c) => c.tool === "get_text" && c.args.doc === fbDoc2);
      const fbUndoIdx = fbEnv.calls.findIndex((c) => c.tool === "execute" && c.args.command === "edit.undoHistory" && c.args.doc === fbDoc2);
      assert.ok(fbSwitchIdx !== -1 && fbCloseIdx > fbSwitchIdx && fbTextIdx > fbCloseIdx && fbUndoIdx > fbCloseIdx);
      assert.strictEqual(
        fbEnv.calls.slice(fbSwitchIdx + 1, fbCloseIdx).some((c) => c.tool === "list_documents"),
        true,
        "must fall back to list_documents when view.switchWindows response has no documents list"
      );
      assert.strictEqual(fbEnv.docs.some((d) => d.id === fbDoc1), false);

      switchMode = "pathless-docs";
      fbEnv.calls.length = 0;
      fbText = "Fallback rev 3.";
      const fbRes2 = await fbSession.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(fbRes2.action, "reload");
      const fbDoc3 = fbSession.getActiveDocId();
      const plSwitchIdx = fbEnv.calls.findIndex((c) => c.tool === "execute" && c.args.command === "view.switchWindows" && c.args.params.id === fbDoc3);
      const plCloseIdx = fbEnv.calls.findIndex((c) => c.tool === "execute" && c.args.command === "file.closeDocument");
      assert.ok(plSwitchIdx !== -1 && plCloseIdx === plSwitchIdx + 1, "path-less switch snapshot must verify active and close previous without extra list_documents");
      assert.strictEqual(fbEnv.docs.some((d) => d.id === fbDoc2), false);
      await fbSession.close();

      // 3) Previous-doc close failure still captures new doc baseline; baseline failure after close does not lose active doc
      let failCloseOnce = false;
      let baselineMode = "ok";
      const errEnv = createFakeWordcraftEnvironment();
      const rawErrExecute = errEnv.client.execute;
      errEnv.client.execute = async (command, params, reqOpts) => {
        if (command === "file.closeDocument" && failCloseOnce) {
          failCloseOnce = false;
          return { isError: true, text: "simulated close failure", json: null, content: [] };
        }
        return rawErrExecute(command, params, reqOpts);
      };
      const rawErrGetText = errEnv.client.getText;
      let baselineErrorDocId = null;
      errEnv.client.getText = async (reqOpts) => {
        if (baselineMode === "tool-error" && reqOpts && reqOpts.doc !== baselineErrorDocId) {
          return { isError: true, text: "get_text failed", json: null, content: [] };
        }
        if (baselineMode === "throw") {
          throw new Error("simulated baseline rpc failure");
        }
        return rawErrGetText(reqOpts);
      };

      const dirtySignals = [];
      let errText = "Error tolerance rev 1.";
      const errSession = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: stagingRoot,
        reloadOnly: true,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "ux-tolerance-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml(errText)])); },
        startWordcraftSessionFn: errEnv.startWordcraftSessionFn,
        onDirtyBuffer: async (info) => {
          dirtySignals.push(info.reasons);
          return "discard";
        },
        log: () => {},
        warn: () => {}
      });
      const errDoc1 = errSession.getActiveDocId();

      failCloseOnce = true;
      errText = "Error tolerance rev 2.";
      const closeFailReload = await errSession.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(closeFailReload.action, "reload");
      const errDoc2 = errSession.getActiveDocId();
      assert.notStrictEqual(errDoc2, errDoc1);
      assert.strictEqual(errEnv.docs.some((d) => d.id === errDoc1), true, "simulated failed close leaves previous doc open");

      // Prove baseline was captured from errDoc2 despite failed close of errDoc1 (even with dirty: false)
      const doc2Obj = errEnv.docs.find((d) => d.id === errDoc2);
      doc2Obj.text = "Mutated directly without dirty flag.";
      doc2Obj.undoDepth = 1;
      doc2Obj.dirty = false;
      baselineErrorDocId = errDoc2;
      baselineMode = "tool-error";
      errText = "Error tolerance rev 3.";
      const toolErrReload = await errSession.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(toolErrReload.action, "reload");
      assert.strictEqual(dirtySignals.length, 1, "baseline from errDoc2 must detect direct edit");
      assert.ok(dirtySignals[0].includes("content-modified") && dirtySignals[0].includes("undo-history-changed"));
      const errDoc3 = errSession.getActiveDocId();
      assert.notStrictEqual(errDoc3, errDoc2);
      assert.strictEqual(errEnv.docs.some((d) => d.id === errDoc2), false, "errDoc2 must be closed after explicit discard reload");

      // Baseline capture throwing a non-disconnect error after close must not lose the new active document
      baselineMode = "ok";
      errText = "Error tolerance rev 4.";
      const rawErrGetTextBeforeThrow = errEnv.client.getText;
      errEnv.client.getText = async (reqOpts) => {
        if (reqOpts && reqOpts.doc !== errDoc3) {
          throw new Error("simulated post-close baseline error");
        }
        return rawErrGetTextBeforeThrow(reqOpts);
      };
      const throwBaselineReload = await errSession.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(throwBaselineReload.action, "reload");
      const errDoc4 = errSession.getActiveDocId();
      assert.notStrictEqual(errDoc4, errDoc3);
      assert.strictEqual(errEnv.docs.some((d) => d.id === errDoc3), false, "errDoc3 must still be closed before baseline error");

      errEnv.client.getText = rawErrGetText;
      const errClose = await errSession.close({ reason: "SIGINT" });
      assert.strictEqual(errClose.preservedUserEdits, false);
      assert.strictEqual(errEnv.docs.some((d) => d.id === errDoc4), false, "new active doc must close cleanly on exit");
    });


    await check("review mode proposes native tracked changes; accept and reject resolve in the same window", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-review");
      const env = createFakeWordcraftEnvironment();
      const logs = [];
      let blocks = [paraXml("Introduction", "Heading1"), paraXml("Original sentence here.")];
      let heldChoice = "hold";
      const heldInfos = [];
      const session = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-review"),
        review: true,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "review-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes(blocks)); },
        startWordcraftSessionFn: env.startWordcraftSessionFn,
        onHeldChange: async (info) => { heldInfos.push(info); return heldChoice; },
        log: (m) => logs.push(m),
        warn: () => {}
      });
      const docId = session.getActiveDocId();
      const doc = () => env.docs.find((d) => d.id === docId);
      assert.strictEqual(session.isReview(), true);

      env.calls.length = 0;
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Revised sentence here.")];
      const proposed = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(proposed.action, "review");
      assert.strictEqual(session.hasPendingReview(), true);
      assert.strictEqual(doc().tracking, true, "native WordCraft track changes must be on");
      assert.ok(doc().revisions > 0, "proposal must exist as tracked revisions");
      assert.strictEqual(env.calls.some((c) => c.tool === "open_document"), false,
        "review proposal must not open a second window");
      assert.ok(logs.some((m) => /Review tab/.test(m) && /Accept/.test(m) && /Reject/.test(m)));

      const revisionsBefore = doc().revisions;
      const heldPending = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(heldPending.action, "held", "pending proposal must not be stacked");
      assert.strictEqual(doc().revisions, revisionsBefore);

      await env.client.execute("review.acceptAll", {}, { doc: docId });
      const accepted = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(accepted.action, "none");
      assert.strictEqual(session.hasPendingReview(), false);
      assert.match(doc().text, /Revised sentence here\./);

      blocks = [paraXml("Introduction", "Heading1"), paraXml("Another sentence entirely.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      await env.client.execute("review.rejectAll", {}, { doc: docId });
      const rejected = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(rejected.action, "none");
      assert.strictEqual(rejected.reason, "review-rejected");
      assert.match(doc().text, /Revised sentence here\./, "reject restores the previous preview exactly");
      assert.strictEqual(session.hasPendingReview(), false);

      // Editing the source again re-proposes; accept it, then a table
      // insert cannot be tracked by WordCraft and must be held for a choice.
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Final sentence here.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      await env.client.execute("review.acceptAll", {}, { doc: docId });
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "none");

      blocks = blocks.concat(["<w:tbl><w:tr><w:tc>" + paraXml("Cell") + "</w:tc></w:tr></w:tbl>"]);
      env.calls.length = 0;
      const heldTable = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(heldTable.action, "held", "untrackable table insert must be held in review mode");
      assert.strictEqual(heldInfos[heldInfos.length - 1].allowApply, true);
      assert.strictEqual(env.calls.some((c) => c.tool === "open_document"), false);

      heldChoice = "apply";
      const appliedTable = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(appliedTable.action, "patch", "explicit apply-without-review patches in place");
      assert.strictEqual(session.getActiveDocId(), docId);
      await session.close();
    });

    await check("review accept/reject resolve through the session handle on the same connection", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-review-handle");
      const env = createFakeWordcraftEnvironment();
      let blocks = [paraXml("Introduction", "Heading1"), paraXml("Original sentence here.")];
      const events = [];
      const session = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-review-handle"),
        review: true,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "review-handle-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes(blocks)); },
        startWordcraftSessionFn: env.startWordcraftSessionFn,
        onHeldChange: async () => "hold",
        onEvent: (e) => events.push(e.type),
        log: () => {},
        warn: () => {}
      });
      const docId = session.getActiveDocId();
      const doc = () => env.docs.find((d) => d.id === docId);
      const resolveCalls = () => env.calls.filter((c) =>
        c.tool === "execute" && (c.args.command === "review.acceptAll" || c.args.command === "review.rejectAll"));

      // Nothing pending: refuse without touching WordCraft.
      await assert.rejects(session.acceptReview(), (err) => err.code === "LIVE_NO_PENDING_REVIEW");
      await assert.rejects(session.rejectReview(), (err) => err.code === "LIVE_NO_PENDING_REVIEW");
      assert.strictEqual(resolveCalls().length, 0);

      blocks = [paraXml("Introduction", "Heading1"), paraXml("Revised sentence here.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      env.calls.length = 0;
      const accepted = await session.acceptReview();
      assert.strictEqual(accepted.action, "review-accepted");
      assert.strictEqual(session.hasPendingReview(), false, "accept clears the proposal immediately");
      assert.strictEqual(doc().tracking, false, "accept stops tracking");
      assert.strictEqual(doc().revisions, 0);
      assert.match(doc().text, /Revised sentence here\./);
      assert.strictEqual(resolveCalls().length, 1);
      assert.strictEqual(resolveCalls()[0].args.params.stopTracking, undefined,
        "tracking stops only after the outcome verifies, never assumed from stopTracking");
      assert.strictEqual(env.calls.some((c) => c.tool === "open_document"), false,
        "resolving must not open a second window");
      assert.ok(events.includes("review-accepted"));
      // No extra save needed to reconcile: the same source is in sync.
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "none");

      // Reject through the handle restores the previous preview exactly.
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Another sentence entirely.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      const rejected = await session.rejectReview();
      assert.strictEqual(rejected.action, "review-rejected");
      assert.strictEqual(session.hasPendingReview(), false);
      assert.strictEqual(doc().tracking, false, "reject stops tracking");
      assert.match(doc().text, /Revised sentence here\./);
      // The source still contains the change, so the next save proposes
      // it again; resolving that proposal must work the same way.
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      assert.strictEqual((await session.acceptReview()).action, "review-accepted");
      assert.match(doc().text, /Another sentence entirely\./);

      // Concurrent resolutions serialize: exactly one accept runs.
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Concurrent sentence.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      env.calls.length = 0;
      const first = session.acceptReview();
      const second = session.acceptReview();
      const syncDuring = session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual((await first).action, "review-accepted");
      await assert.rejects(second, (err) => err.code === "LIVE_NO_PENDING_REVIEW");
      assert.strictEqual((await syncDuring).action, "none",
        "a save queued behind the accept reconciles instead of holding");
      assert.strictEqual(resolveCalls().length, 1, "double accept must run Accept All once");

      // Direct edits during the review are never accepted along with
      // the proposal.
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Guarded sentence.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      env.simulateUserEdit(docId, doc().text + " User typed this.");
      env.calls.length = 0;
      await assert.rejects(session.acceptReview(), (err) => err.code === "LIVE_REVIEW_DIRECT_EDIT");
      await assert.rejects(session.rejectReview(), (err) => err.code === "LIVE_REVIEW_DIRECT_EDIT");
      assert.strictEqual(resolveCalls().length, 0, "refused resolution must not call Accept/Reject All");
      assert.strictEqual(session.hasPendingReview(), true, "proposal stays pending for the Review tab");
      await session.close({ forceCloseAll: true });
    });

    await check("review resolution faults keep the proposal pending and retryable", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-review-faults");
      const env = createFakeWordcraftEnvironment();
      let blocks = [paraXml("Introduction", "Heading1"), paraXml("Original sentence here.")];
      const session = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-review-faults"),
        review: true,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "review-faults-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes(blocks)); },
        startWordcraftSessionFn: env.startWordcraftSessionFn,
        onHeldChange: async () => "hold",
        log: () => {},
        warn: () => {}
      });
      const docId = session.getActiveDocId();
      const doc = () => env.docs.find((d) => d.id === docId);

      // Command refusal: proposal and tracking survive, retry succeeds.
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Refused once sentence.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      env.setFailReviewResolveTimes(1);
      await assert.rejects(session.acceptReview(), (err) => err.code === "LIVE_REVIEW_RESOLVE_FAILED");
      assert.strictEqual(session.hasPendingReview(), true);
      assert.strictEqual(doc().tracking, true, "failed accept must not stop tracking");
      assert.ok(doc().revisions > 0);
      assert.strictEqual((await session.acceptReview()).action, "review-accepted");
      assert.strictEqual(session.hasPendingReview(), false);

      // Success report with revisions left behind: verification refuses
      // to clear the proposal, and a retry resolves it for real.
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Unverified sentence.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      env.setNoopReviewResolveTimes(1);
      await assert.rejects(session.rejectReview(), (err) => err.code === "LIVE_REVIEW_VERIFY_FAILED");
      assert.strictEqual(session.hasPendingReview(), true, "unverified resolution stays pending");
      assert.strictEqual((await session.rejectReview()).action, "review-rejected");
      assert.match(doc().text, /Refused once sentence\./);
      assert.strictEqual(session.hasPendingReview(), false);

      // Formatting-only proposals resolve through the handle too, where
      // the undo label is the only signal.
      blocks = [paraXml("Introduction", "Heading2"), paraXml("Refused once sentence.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      doc().revisions = 0;
      assert.strictEqual((await session.rejectReview()).action, "review-rejected",
        "formatting-only Reject through the handle must not read as accept");
      assert.strictEqual(session.hasPendingReview(), false);
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      doc().revisions = 0;
      assert.strictEqual((await session.acceptReview()).action, "review-accepted");
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "none");

      // Disconnect mid-resolution ends the session instead of hanging
      // or stranding it.
      blocks = [paraXml("Introduction", "Heading2"), paraXml("Disconnect sentence.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      env.setDisconnectOnReviewResolve(true);
      await assert.rejects(session.acceptReview());
      const ended = await session.ended;
      assert.strictEqual(session.isClosed(), true);
      assert.ok(ended);
    });

    await check("review resolution refuses partial, unverifiable, and already-resolved proposals", async () => {
      const startSession = async (name, env, getBlocks) => live.startLiveSession({
        targetArg: makeProjectFixture(tmpDir, "proj-" + name),
        stagingRootDir: path.join(tmpDir, "staging-" + name),
        review: true,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, name + "-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes(getBlocks())); },
        startWordcraftSessionFn: env.startWordcraftSessionFn,
        onHeldChange: async () => "hold",
        log: () => {},
        warn: () => {}
      });
      const resolveCalls = (env) => env.calls.filter((c) =>
        c.tool === "execute" && (c.args.command === "review.acceptAll" || c.args.command === "review.rejectAll"));

      const env = createFakeWordcraftEnvironment();
      let blocks = [paraXml("Introduction", "Heading1"), paraXml("Original sentence here.")];
      const session = await startSession("review-guards", env, () => blocks);
      const docId = session.getActiveDocId();
      const doc = () => env.docs.find((d) => d.id === docId);

      // Already resolved in the GUI: refuse, never resolve twice.
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Revised sentence here.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      await env.client.execute("review.acceptAll", {}, { doc: docId });
      env.calls.length = 0;
      await assert.rejects(session.acceptReview(), (err) => err.code === "LIVE_REVIEW_ALREADY_RESOLVED");
      assert.strictEqual(resolveCalls(env).length, 0);
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "none");
      assert.strictEqual(session.hasPendingReview(), false);

      // Partly resolved in the GUI: refuse to finish it into a mixed
      // outcome; finishing in the GUI reconciles on the next save.
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Another sentence entirely.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      env.simulatePartialReview(docId, "Reject");
      doc().revisions = 1;
      env.calls.length = 0;
      await assert.rejects(session.acceptReview(), (err) => err.code === "LIVE_REVIEW_PARTIAL");
      assert.strictEqual(resolveCalls(env).length, 0, "partial refusal must not mutate");
      assert.strictEqual(session.hasPendingReview(), true);
      await env.client.execute("review.rejectAll", {}, { doc: docId });
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).reason, "review-rejected");
      assert.match(doc().text, /Revised sentence here\./);

      // Undo history unavailable: refuse blind resolution, then retry.
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Guarded sentence.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      env.setFailUndoHistory(true);
      env.calls.length = 0;
      await assert.rejects(session.acceptReview(), (err) => err.code === "LIVE_REVIEW_UNVERIFIABLE");
      assert.strictEqual(resolveCalls(env).length, 0);
      env.setFailUndoHistory(false);
      assert.strictEqual((await session.acceptReview()).action, "review-accepted");

      // Request timeout is not a disconnect: session and proposal
      // survive, owned WordCraft is not force-stopped, retry works.
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Timeout sentence.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      env.setTimeoutOnReviewResolve(true);
      await assert.rejects(session.acceptReview(), (err) => err.code === "ETIMEDOUT");
      assert.strictEqual(session.isClosed(), false, "timeout must not end the session");
      assert.strictEqual(env.isAppStopped(), false, "timeout must not stop WordCraft");
      assert.strictEqual(session.hasPendingReview(), true);
      assert.strictEqual((await session.acceptReview()).action, "review-accepted");

      // Revision count unavailable after Accept All: verification
      // fails closed, and the next save reconciles the real outcome.
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Inspect sentence.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      env.setFailFileInspect(true);
      await assert.rejects(session.acceptReview(), (err) => err.code === "LIVE_REVIEW_VERIFY_FAILED");
      assert.strictEqual(session.hasPendingReview(), true);
      env.setFailFileInspect(false);
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "none");
      assert.strictEqual(session.hasPendingReview(), false);
      assert.strictEqual(doc().tracking, false);

      // No-op reject (undo entry only) must not poison a later accept.
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Noop sentence.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      env.setNoopReviewResolveTimes(1);
      await assert.rejects(session.rejectReview(), (err) => err.code === "LIVE_REVIEW_VERIFY_FAILED");
      assert.strictEqual(session.hasPendingReview(), true);
      assert.strictEqual((await session.acceptReview()).action, "review-accepted",
        "opposite-verb retry after a no-op must not read as partial");
      assert.match(doc().text, /Noop sentence\./);
      await session.close();
      assert.strictEqual(env.isAppStopped(), true, "clean close stops the owned instance");

      // Staging document closed by the user: refuse, then reload.
      const envB = createFakeWordcraftEnvironment();
      let blocksB = [paraXml("Introduction", "Heading1"), paraXml("Original sentence here.")];
      const sessionB = await startSession("review-missing", envB, () => blocksB);
      blocksB = [paraXml("Introduction", "Heading1"), paraXml("Missing sentence.")];
      assert.strictEqual((await sessionB.syncOnce(["chapters/ch1.md"])).action, "review");
      envB.simulateUserClosesDoc(sessionB.getActiveDocId());
      await assert.rejects(sessionB.acceptReview(), (err) => err.code === "LIVE_REVIEW_DOC_MISSING");
      assert.strictEqual(sessionB.hasPendingReview(), true);
      assert.strictEqual((await sessionB.syncOnce(["chapters/ch1.md"])).action, "reload");
      assert.strictEqual(sessionB.hasPendingReview(), false);

      // Reject All that clears revisions without reverting text fails
      // verification instead of rewinding lastModel over the preview.
      blocksB = [paraXml("Introduction", "Heading1"), paraXml("Kept sentence.")];
      assert.strictEqual((await sessionB.syncOnce(["chapters/ch1.md"])).action, "review");
      envB.setRejectKeepsTextTimes(1);
      await assert.rejects(sessionB.rejectReview(), (err) => err.code === "LIVE_REVIEW_VERIFY_FAILED");
      assert.strictEqual(sessionB.hasPendingReview(), true);
      assert.strictEqual((await sessionB.syncOnce(["chapters/ch1.md"])).action, "held",
        "un-reverted reject desyncs and is held, never patched over");
      await sessionB.close({ forceCloseAll: true });

      // Undoing proposal steps in WordCraft blocks handle resolution.
      const envC = createFakeWordcraftEnvironment();
      let blocksC = [paraXml("Introduction", "Heading1"), paraXml("Original sentence here.")];
      const sessionC = await startSession("review-undo", envC, () => blocksC);
      blocksC = [paraXml("Introduction", "Heading1"), paraXml("Undone sentence.")];
      assert.strictEqual((await sessionC.syncOnce(["chapters/ch1.md"])).action, "review");
      envC.simulateUndo(sessionC.getActiveDocId());
      envC.calls.length = 0;
      await assert.rejects(sessionC.acceptReview());
      assert.strictEqual(resolveCalls(envC).length, 0, "undone proposal must not be accepted blind");
      assert.strictEqual(sessionC.hasPendingReview(), true);
      await sessionC.close({ forceCloseAll: true });
    });

    await check("held change asks for an explicit choice and only reloads on explicit approval", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-held");
      const env = createFakeWordcraftEnvironment();
      let styles = STYLES;
      let choice = "hold";
      const infos = [];
      const session = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-held"),
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "held-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => {
          fs.writeFileSync(opts.outputPath, buildDocxBytes([paraXml("Held sentence.")], { styles }));
        },
        startWordcraftSessionFn: env.startWordcraftSessionFn,
        onHeldChange: async (info) => { infos.push(info); return choice; },
        log: () => {},
        warn: () => {}
      });
      const docId = session.getActiveDocId();
      styles = STYLES.replace("Normal", "Body");
      env.calls.length = 0;
      const held = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(held.action, "held", "styles.xml change cannot patch and must be held");
      assert.strictEqual(session.getActiveDocId(), docId);
      assert.strictEqual(env.calls.some((c) => c.tool === "open_document"), false,
        "held change must never open a second window by default");
      assert.ok(infos.length >= 1 && /document part change/.test(infos[0].detail));

      choice = "reload";
      const reloaded = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(reloaded.action, "reload", "explicit reload choice may replace the preview");
      assert.notStrictEqual(session.getActiveDocId(), docId);
      await session.close();
    });

    await check("partial patch failure desyncs the preview; reverting the source never reads as no-change", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-desync");
      const env = createFakeWordcraftEnvironment();
      let blocks = [paraXml("Introduction", "Heading1"), paraXml("Original sentence here.")];
      let heldChoice = "hold";
      const session = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-desync"),
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "desync-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes(blocks)); },
        startWordcraftSessionFn: env.startWordcraftSessionFn,
        onHeldChange: async () => heldChoice,
        log: () => {},
        warn: () => {}
      });
      const docId = session.getActiveDocId();
      // Heading level + text change plans a replaceParagraph batch; make it
      // fail after mutation began.
      blocks = [paraXml("Introduction", "Heading2"), paraXml("Original sentence here.")];
      env.setFailBatchOnCommand("para.style");
      const failed = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(failed.action, "held", "failed patch is held");
      env.setFailBatchOnCommand(null);
      // Reverting the source to the previous revision must NOT return
      // action "none" over the half-mutated preview.
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Original sentence here.")];
      const reverted = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(reverted.action, "held",
        "desynced preview must stay held even when the source matches the old model");
      // Explicit reload choice repairs the preview and clears desync.
      heldChoice = "reload";
      const reloaded = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(reloaded.action, "reload");
      assert.notStrictEqual(session.getActiveDocId(), docId);
      const settled = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(settled.action, "none", "desync cleared after reload");
      await session.close();
    });

    await check("restyle anchors use caret position, never occurrence 1 of inserted text; chained table/image plan", () => {
      const before = live.planPatchOperations([{
        type: "insertParagraphBefore",
        before: "Anchor paragraph.",
        occurrence: 1,
        style: "Heading2",
        paraProps: {},
        runs: [{ text: "Same line" }]
      }], { docId: 10 });
      assert.strictEqual(before.ok, true);
      assert.strictEqual(
        before.operations.some((op) => op.tool === "select_text" && op.args.text === "Same line"),
        false,
        "inserted text must never be re-selected at occurrence 1"
      );
      const beforeCommands = before.operations.flatMap((op) => (op.args.commands || []).map((c) => c.command));
      assert.ok(beforeCommands.includes("caret.paraUp"), "restyle must move by caret");

      const multiline = live.planPatchOperations([{
        type: "replaceParagraph",
        find: "Cover title",
        fullFind: "Cover title\nSubtitle",
        occurrence: 1,
        style: "Title",
        paraProps: {},
        runs: [{ text: "Same line\nNew subtitle" }]
      }], { docId: 10 });
      assert.strictEqual(multiline.ok, true);
      assert.strictEqual(
        multiline.operations.some((op) => op.tool === "select_text" && op.args.text === "Same line"),
        false,
        "multiline replacement first line must never be re-selected at occurrence 1"
      );
      const multiCommands = multiline.operations.flatMap((op) => (op.args.commands || []).map((c) => c.command));
      assert.ok(multiCommands.includes("caret.paraUp"));

      const chainedTable = live.planPatchOperations([{
        type: "insertTable",
        after: null,
        chained: true,
        style: null,
        rows: [{ header: false, cells: [{ style: null, runs: [{ text: "Cell" }] }] }]
      }], { docId: 10 });
      assert.strictEqual(chainedTable.ok, true, "chained table insert must plan from the caret");
      assert.strictEqual(chainedTable.operations.some((op) => op.tool === "select_text"), false);

      const chainedImage = live.planPatchOperations([{
        type: "insertImage",
        after: null,
        chained: true,
        style: null,
        image: { dataBase64: "aGVsbG8=", widthPt: 72, alt: "" }
      }], { docId: 10 });
      assert.strictEqual(chainedImage.ok, true, "chained image insert must plan from the caret");
    });

    await check("review formatting-only reject is not read as accept; pending is held with zero revisions", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-review-fmt");
      const env = createFakeWordcraftEnvironment();
      let blocks = [paraXml("Introduction", "Heading1"), paraXml("Body sentence here.")];
      const session = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-review-fmt"),
        review: true,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "review-fmt-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes(blocks)); },
        startWordcraftSessionFn: env.startWordcraftSessionFn,
        onHeldChange: async () => "hold",
        log: () => {},
        warn: () => {}
      });
      const docId = session.getActiveDocId();
      const doc = () => env.docs.find((d) => d.id === docId);
      // Formatting-only change: heading level, identical text.
      blocks = [paraXml("Introduction", "Heading2"), paraXml("Body sentence here.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      // WordCraft 0.22 reports zero revisions for formatting-only proposals.
      doc().revisions = 0;
      const stillPending = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(stillPending.action, "held",
        "formatting-only proposal with zero revisions is still pending, not accepted");
      assert.strictEqual(session.hasPendingReview(), true);
      await env.client.execute("review.rejectAll", {}, { doc: docId });
      const rejected = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(rejected.action, "none");
      assert.strictEqual(rejected.reason, "review-rejected",
        "formatting-only Reject must be read as reject, never accept");
      assert.strictEqual(session.hasPendingReview(), false);
      // Accept path: propose again, accept, then reverting the source must
      // propose the inverse (proving the model advanced on accept).
      blocks = [paraXml("Introduction", "Heading2"), paraXml("Changed body sentence.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      await env.client.execute("review.acceptAll", {}, { doc: docId });
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "none");
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Body sentence here.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review",
        "after accept, reverting the source is a new proposal, not no-change");
      await env.client.execute("review.rejectAll", {}, { doc: docId });
      await session.syncOnce(["chapters/ch1.md"]);
      await session.close();
    });

    await check("review partial resolution and direct edits during review never slip through", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-review-partial");
      const env = createFakeWordcraftEnvironment();
      let blocks = [paraXml("Introduction", "Heading1"), paraXml("Original sentence here.")];
      const dirtyInfos = [];
      const session = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-review-partial"),
        review: true,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "review-partial-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes(blocks)); },
        startWordcraftSessionFn: env.startWordcraftSessionFn,
        onHeldChange: async () => "hold",
        onDirtyBuffer: async (info) => { dirtyInfos.push(info); return "keep"; },
        log: () => {},
        warn: () => {}
      });
      const docId = session.getActiveDocId();
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Revised sentence here.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      // Accept, then direct-edit in WordCraft before the next save.
      await env.client.execute("review.acceptAll", {}, { doc: docId });
      env.simulateUserEdit(docId, "Introduction\nRevised sentence here. USEREDIT");
      const dirty = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(dirty.action, "paused-dirty",
        "direct edit during review must reach the dirty-buffer choice");
      assert.strictEqual(dirtyInfos.length, 1);
      assert.strictEqual(dirtyInfos[0].reason, "direct-edit-during-review");
      await session.close();

      // Partial: both accept and reject entries since the proposal.
      const env2 = createFakeWordcraftEnvironment();
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Original sentence here.")];
      const session2 = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-review-partial2"),
        review: true,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "review-partial2-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes(blocks)); },
        startWordcraftSessionFn: env2.startWordcraftSessionFn,
        onHeldChange: async () => "hold",
        log: () => {},
        warn: () => {}
      });
      const docId2 = session2.getActiveDocId();
      blocks = [paraXml("Introduction", "Heading1"), paraXml("Revised sentence here.")];
      assert.strictEqual((await session2.syncOnce(["chapters/ch1.md"])).action, "review");
      await env2.client.execute("review.acceptAll", {}, { doc: docId2 });
      await env2.client.execute("review.rejectAll", {}, { doc: docId2 });
      const partial = await session2.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(partial.action, "held",
        "partially resolved review desyncs the preview and must be held, not patched");
      await session2.close();
    });

    await check("shutdown fails closed when documents cannot be listed; reload close failure is surfaced and retried", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-shutdown-closed");
      const env = createFakeWordcraftEnvironment({
        initialDocs: [{ id: 1, path: "/home/user/thesis.docx", dirty: true, active: false }]
      });
      const warnings = [];
      let blocks = [paraXml("Shutdown safety.")];
      const session = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-shutdown-closed"),
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "shutdown-closed-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes(blocks)); },
        startWordcraftSessionFn: env.startWordcraftSessionFn,
        log: () => {},
        warn: (m) => warnings.push(m)
      });
      const stageDir = session.staging.dir;
      env.setFailListDocuments(true);
      await session.close({ reason: "SIGINT" });
      assert.strictEqual(env.isAppStopped(), false,
        "owned WordCraft must NOT be stopped when the document list is unavailable");
      assert.strictEqual(fs.existsSync(stageDir), true,
        "staging must be preserved when shutdown state is unknown");
      assert.ok(warnings.some((m) => /left open/.test(m)), "fail-closed shutdown must warn");

      // Reload leak: previous staging doc refuses to close.
      const env2 = createFakeWordcraftEnvironment();
      const warnings2 = [];
      blocks = [paraXml("Revision one.")];
      const session2 = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-reload-leak"),
        reloadOnly: true,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "reload-leak-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes(blocks)); },
        startWordcraftSessionFn: env2.startWordcraftSessionFn,
        log: () => {},
        warn: (m) => warnings2.push(m)
      });
      const firstId = session2.getActiveDocId();
      env2.setFailCloseDocIds([firstId]);
      blocks = [paraXml("Revision two.")];
      assert.strictEqual((await session2.syncOnce(["chapters/ch1.md"])).action, "reload");
      assert.ok(env2.docs.some((d) => d.id === firstId), "failed close leaves the old staging doc open");
      assert.ok(warnings2.some((m) => /could not be closed/.test(m)),
        "leaked staging window must be surfaced, not silent");
      env2.setFailCloseDocIds([]);
      blocks = [paraXml("Revision three.")];
      assert.strictEqual((await session2.syncOnce(["chapters/ch1.md"])).action, "reload");
      assert.strictEqual(env2.docs.some((d) => d.id === firstId), false,
        "leaked staging doc must be retried and closed on a later reload");
      await session2.close();
    });


    await check("session lock refuses a second session and recovers stale locks", async () => {
      const lockFile = path.join(tmpDir, "lock-test", "live-session.lock");
      const first = live.acquireSessionLock({ sessionLockFile: lockFile, pid: 424242, isProcessAliveFn: () => true });
      const held = JSON.parse(fs.readFileSync(lockFile, "utf8"));
      assert.strictEqual(held.pid, 424242);
      assert.ok(typeof held.startedAt === "string" && held.startedAt.length > 0, "lock carries a timestamp");
      assert.throws(
        () => live.acquireSessionLock({ sessionLockFile: lockFile, pid: 424243, isProcessAliveFn: () => true }),
        (err) => err.code === "LIVE_ALREADY_RUNNING" && /No second window was opened/.test(err.message),
        "a live owner refuses the second session cleanly"
      );
      // A lock whose owner is gone is recovered, not a permanent refusal.
      const recovered = live.acquireSessionLock({ sessionLockFile: lockFile, pid: 424244, isProcessAliveFn: () => false });
      assert.strictEqual(JSON.parse(fs.readFileSync(lockFile, "utf8")).pid, 424244);
      // The displaced owner's release must not remove the new lock.
      first.release();
      assert.strictEqual(fs.existsSync(lockFile), true, "stale owner release keeps the recovered lock");
      recovered.release();
      assert.strictEqual(fs.existsSync(lockFile), false, "owner release removes the lock");
      recovered.release();
      // Aged corrupt lock content is treated as stale and recovered.
      fs.writeFileSync(lockFile, "not json", "utf8");
      const aged = new Date(Date.now() - 60000);
      fs.utimesSync(lockFile, aged, aged);
      const afterCorrupt = live.acquireSessionLock({ sessionLockFile: lockFile, pid: 424245, isProcessAliveFn: () => true });
      assert.strictEqual(JSON.parse(fs.readFileSync(lockFile, "utf8")).pid, 424245);
      afterCorrupt.release();

      // Two concurrent sessions: the second is refused before it can open
      // a window, and the first session keeps working untouched.
      const projDir = makeProjectFixture(tmpDir, "proj-lock-concurrent");
      const env = createFakeWordcraftEnvironment();
      let blocks = [paraXml("Lock holder.")];
      const sessionOpts = (stateName) => ({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-lock-concurrent"),
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, stateName),
        sessionLockFile: path.join(tmpDir, "concurrent.lock"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes(blocks)); },
        startWordcraftSessionFn: env.startWordcraftSessionFn,
        log: () => {},
        warn: () => {}
      });
      const session = await live.startLiveSession(sessionOpts("lock-concurrent-state.json"));
      const docsBefore = env.docs.length;
      await assert.rejects(
        () => live.startLiveSession(sessionOpts("lock-concurrent-state2.json")),
        (err) => err.code === "LIVE_ALREADY_RUNNING",
        "second concurrent session must be refused by the lock"
      );
      assert.strictEqual(env.docs.length, docsBefore, "refused session opened no document");
      blocks = [paraXml("Lock holder updated.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "patch",
        "first session still patches after the refusal");
      await session.close();
      assert.strictEqual(fs.existsSync(path.join(tmpDir, "concurrent.lock")), false,
        "close releases the session lock");
    });


    await check("session lock races: fresh unreadable lock is not stolen, previous boot is stale", async () => {
      const lockFile = path.join(tmpDir, "lock-race", "live-session.lock");
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      // A brand-new unreadable lock may be a session still starting:
      // it must be refused after the grace retries, never claimed.
      fs.writeFileSync(lockFile, "", "utf8");
      assert.throws(
        () => live.acquireSessionLock({ sessionLockFile: lockFile, pid: 424250, isProcessAliveFn: () => true }),
        (err) => err.code === "LIVE_ALREADY_RUNNING",
        "fresh unreadable lock is not stolen"
      );
      assert.strictEqual(fs.existsSync(lockFile), true, "fresh lock left in place");
      // The same lock, aged, is stale and recovered.
      const old = new Date(Date.now() - 60000);
      fs.utimesSync(lockFile, old, old);
      const recovered = live.acquireSessionLock({ sessionLockFile: lockFile, pid: 424251, isProcessAliveFn: () => true });
      assert.strictEqual(JSON.parse(fs.readFileSync(lockFile, "utf8")).pid, 424251);
      assert.strictEqual(recovered.verify(), true);
      recovered.release();
      // A lock from before the last boot is stale even if its PID was
      // reused by a live process.
      fs.writeFileSync(lockFile, JSON.stringify({
        pid: 424252,
        startedAt: new Date(Date.now() - 365 * 24 * 3600 * 1000).toISOString(),
        nonce: "oldboot"
      }), "utf8");
      const afterBoot = live.acquireSessionLock({ sessionLockFile: lockFile, pid: 424253, isProcessAliveFn: () => true });
      assert.strictEqual(JSON.parse(fs.readFileSync(lockFile, "utf8")).pid, 424253);
      afterBoot.release();
      assert.strictEqual(live.isProcessAlive(process.pid), true);
      assert.strictEqual(live.isProcessAlive(0), false);
      assert.strictEqual(live.isProcessAlive(-1), false);
    });


    await check("continuous session starts empty, patches micro-stages in one window, resyncs held, builds final open", async () => {
      const projDir = path.join(tmpDir, "proj-continuous-empty");
      fs.mkdirSync(projDir, { recursive: true });
      const env = createFakeWordcraftEnvironment();
      let blocks = [paraXml("Untitled", "Heading1"), paraXml("Start writing here.")];
      const events = [];
      const session = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-continuous"),
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "continuous-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes(blocks)); },
        buildFinalFn: async () => ({ docx: { outputPath: path.join(projDir, "Document.docx") }, pdf: { outputPath: path.join(projDir, "Document.pdf") } }),
        startWordcraftSessionFn: env.startWordcraftSessionFn,
        onHeldChange: async () => "hold",
        onEvent: (e) => events.push(e.type),
        log: () => {},
        warn: () => {}
      });
      assert.ok(session.scaffoldCreated.includes("metadata.yml"), "empty project gets minimal metadata");
      assert.ok(session.scaffoldCreated.includes("chapters/01-start.md"), "empty project gets a starter chapter");
      assert.ok(session.scaffoldCreated.includes("cover.md"), "empty project gets a cover scaffold");
      assert.ok(fs.existsSync(path.join(projDir, "references.bib")));
      const docId = session.getActiveDocId();
      const opensBefore = env.calls.filter((c) => c.tool === "open_document").length;
      // Micro-stages: cover, contents, chapter, bibliography entry.
      const stages = [
        [paraXml("My Thesis", "Heading1"), paraXml("Start writing here.")],
        [paraXml("My Thesis", "Heading1"), paraXml("Contents"), paraXml("Start writing here.")],
        [paraXml("My Thesis", "Heading1"), paraXml("Contents"), paraXml("Chapter one body text.")],
        [paraXml("My Thesis", "Heading1"), paraXml("Contents"), paraXml("Chapter one body text."), paraXml("Knuth, D. E. (1984). The TeXbook.", "Bibliography")]
      ];
      for (const stage of stages) {
        blocks = stage;
        const res = await session.syncOnce(["chapters/01-start.md"]);
        assert.strictEqual(res.action, "patch", "micro-stage patches in place: " + JSON.stringify(res));
        assert.strictEqual(session.getActiveDocId(), docId, "same staging document throughout");
      }
      assert.strictEqual(env.calls.filter((c) => c.tool === "open_document").length, opensBefore,
        "micro-stages opened no new window");
      assert.ok(session.getPatchCount() >= stages.length);
      assert.strictEqual(session.getHeldState(), null);

      blocks = stages[3].concat([paraXml("Appendix note.")]);
      assert.strictEqual((await session.syncOnce(["chapters/01-start.md"])).action, "patch");
      const final = await session.buildFinal();
      assert.ok(final.docx.outputPath.endsWith("Document.docx"));
      assert.strictEqual(session.isClosed(), false, "final build keeps the window open");
      assert.strictEqual(session.getActiveDocId(), docId);
      assert.ok(events.includes("final-build"));
      await session.close();
    });

    await check("held change resyncs after validation and blocks on document drift", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-held-resync");
      const env = createFakeWordcraftEnvironment();
      let blocks = [paraXml("Held Title", "Heading1"), paraXml("Original body.")];
      let styles = STYLES;
      const session = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-held-resync"),
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "held-resync-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => {
          fs.writeFileSync(opts.outputPath, buildDocxBytes(blocks, { styles }));
        },
        startWordcraftSessionFn: env.startWordcraftSessionFn,
        onHeldChange: async () => "hold",
        onDirtyBuffer: async () => "keep",
        log: () => {},
        warn: () => {}
      });
      const docId = session.getActiveDocId();
      // Style-definition change: held, window untouched.
      styles = STYLES.replace('w:styleId="Normal"', 'w:styleId="Normal" w:default="1"');
      blocks = [paraXml("Held Title", "Heading1"), paraXml("Revised body.")];
      const held = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(held.action, "held", "style change is held: " + JSON.stringify(held));
      const heldState = session.getHeldState();
      assert.ok(heldState && heldState.fingerprint && heldState.docHash,
        "held state records fingerprint and document hash");
      assert.strictEqual(session.getActiveDocId(), docId);
      // Fix the source back to a patchable change: validated resync,
      // same window, held cleared.
      styles = STYLES;
      const resynced = await session.syncOnce(["chapters/ch1.md"]);
      assert.strictEqual(resynced.action, "patch", "held resync patches in place: " + JSON.stringify(resynced));
      assert.strictEqual(session.getHeldState(), null, "held state cleared after resync");
      assert.strictEqual(session.getActiveDocId(), docId);
      // Drift: hold again, then edit directly in WordCraft. The next
      // save must not patch over the drifted document.
      styles = STYLES.replace('w:styleId="Normal"', 'w:styleId="Normal" w:default="1"');
      blocks = [paraXml("Held Title", "Heading1"), paraXml("Second revision.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "held");
      env.simulateUserEdit(docId, "Held Title\nRevised body. USEREDIT");
      styles = STYLES;
      const drifted = await session.syncOnce(["chapters/ch1.md"]);
      assert.notStrictEqual(drifted.action, "patch", "drifted document is never patched over");
      assert.strictEqual(env.docs.find((d) => d.id === docId).text.includes("USEREDIT"), true,
        "user edit survives the held resync attempt");
      await session.close();
    });


    await check("scaffold never mutates a non-empty project and watchers follow new directories", async () => {
      const projDir = path.join(tmpDir, "proj-nonempty-no-chapters");
      fs.mkdirSync(projDir, { recursive: true });
      fs.writeFileSync(path.join(projDir, "metadata.yml"), 'title: "Mine"\n', "utf8");
      fs.writeFileSync(path.join(projDir, "manuscript.md"), "# Mine\n", "utf8");
      assert.deepStrictEqual(live.ensureLiveProjectScaffold(projDir), [],
        "non-empty project without chapters is left untouched");
      assert.strictEqual(fs.existsSync(path.join(projDir, "chapters")), false);

      const watchProj = makeProjectFixture(tmpDir, "proj-dynamic-watch");
      const env = createFakeWordcraftEnvironment();
      const watchReg = createFakeWatcherRegistry();
      let blocks = [paraXml("Watch Title", "Heading1"), paraXml("Body.")];
      const session = await live.startLiveSession({
        targetArg: watchProj,
        stagingRootDir: path.join(tmpDir, "staging-dynamic-watch"),
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "dynamic-watch-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watchFn: watchReg.watchFn,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes(blocks)); },
        startWordcraftSessionFn: env.startWordcraftSessionFn,
        log: () => {},
        warn: () => {}
      });
      const watchedBefore = watchReg.watchers.map((w) => w.dir);
      assert.strictEqual(watchedBefore.some((d) => d.endsWith("images")), false);
      fs.mkdirSync(path.join(watchProj, "images"), { recursive: true });
      watchReg.emitChange("images", watchProj);
      assert.strictEqual(
        watchReg.watchers.some((w) => w.dir.endsWith("images")), true,
        "directory created mid-session gets its own watcher"
      );
      await session.close();
      const countAfterClose = watchReg.watchers.length;
      watchReg.emitChange("images", watchProj);
      assert.strictEqual(watchReg.watchers.length, countAfterClose,
        "no watcher is added after close");
    });


    await check("agent identity precedence covers every tier with guessed labels", () => {
      const base = { env: {}, gitUserName: "Ada User", configPath: path.join(tmpDir, "no-config.json") };
      const cases = [
        [{ agentFlag: "Flag Agent", mcpClientName: "MCP Client", env: { NYERAST_AGENT: "Env Agent", CLAUDECODE: "1" }, configAlias: "Alias" }, "Flag Agent", "flag", false],
        [{ mcpClientName: "MCP Client", env: { NYERAST_AGENT: "Env Agent", CLAUDECODE: "1" }, configAlias: "Alias" }, "MCP Client", "mcp-client", false],
        [{ env: { NYERAST_AGENT: "Env Agent", CLAUDECODE: "1" }, configAlias: "Alias" }, "Env Agent", "env", false],
        [{ env: { CLAUDECODE: "1" }, configAlias: "Alias" }, "Alias", "config-alias", false],
        [{ env: { NYERAST_AGENT_ALIAS: "Env Alias", CLAUDECODE: "1" } }, "Env Alias", "config-alias", false],
        [{ env: { CLAUDECODE: "1" } }, "Claude Code", "heuristic", true],
        [{ env: { CODEX_HOME: "/tmp/codex" } }, "Codex", "heuristic", true],
        [{ env: {} }, "Ada User", "user", false]
      ];
      for (const [opts, name, source, guessed] of cases) {
        const resolved = identity.resolveAgentIdentity(Object.assign({}, base, opts));
        assert.strictEqual(resolved.name, name, source + " name");
        assert.strictEqual(resolved.source, source);
        assert.strictEqual(resolved.guessed, guessed, source + " guessed label");
        if (guessed) assert.match(resolved.displayName, /\(guessed\)$/, "heuristic is labeled guessed");
        assert.strictEqual(resolved.userName, "Ada User");
      }
      // Explicit names are sanitized; blank/control-only names fall through.
      assert.strictEqual(
        identity.resolveAgentIdentity(Object.assign({}, base, { agentFlag: "  Sasha\u0007 (Muse) " })).name,
        "Sasha (Muse)"
      );
      assert.strictEqual(
        identity.resolveAgentIdentity(Object.assign({}, base, { agentFlag: "   ", env: { NYERAST_AGENT: "Env Agent" } })).source,
        "env"
      );
      // Config file alias is explicit and beats heuristics.
      const cfg = path.join(tmpDir, "identity-config.json");
      fs.writeFileSync(cfg, JSON.stringify({ agentAlias: "File Alias" }), "utf8");
      assert.strictEqual(
        identity.resolveAgentIdentity({ env: { CLAUDECODE: "1" }, gitUserName: "Ada User", configPath: cfg }).name,
        "File Alias"
      );
      // CLI flag parsing.
      assert.strictEqual(live.parseLiveCliArgs(["--agent", "Sasha"]).agent, "Sasha");
      assert.strictEqual(live.parseLiveCliArgs(["--agent=Sasha"]).agent, "Sasha");
      assert.ok(live.parseLiveCliArgs(["--agent"]).error);
    });

    await check("staging edits are attributed to the agent and the author is restored", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-identity");
      const env = createFakeWordcraftEnvironment({ sessionAuthor: "Ada User" });
      let blocks = [paraXml("Identity Title", "Heading1"), paraXml("First body.")];
      const session = await live.startLiveSession({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-identity"),
        review: true,
        agent: "Sasha",
        originalAuthor: "Ada User",
        env: {},
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, "identity-state.json"),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes(blocks)); },
        startWordcraftSessionFn: env.startWordcraftSessionFn,
        onHeldChange: async () => "hold",
        log: () => {},
        warn: () => {}
      });
      assert.strictEqual(session.getAgentIdentity().name, "Sasha");
      assert.strictEqual(session.getAgentIdentity().source, "flag");
      const docId = session.getActiveDocId();
      blocks = [paraXml("Identity Title", "Heading1"), paraXml("Second body.")];
      assert.strictEqual((await session.syncOnce(["chapters/ch1.md"])).action, "review");
      const doc = env.docs.find((d) => d.id === docId);
      assert.strictEqual(doc.revisionAuthor, "Sasha", "tracked changes carry the agent name");
      assert.strictEqual(env.getSessionAuthor(), "Ada User", "author restored after the operation");
      const setAuthorCalls = env.calls
        .filter((c) => c.tool === "execute" && c.args.command === "file.setAuthor")
        .map((c) => c.args.params.name);
      assert.deepStrictEqual(setAuthorCalls, ["Sasha", "Ada User"]);
      await session.close();
    });

    await check("author recovery survives IPC failure and restores on reconnect", async () => {
      const projDir = makeProjectFixture(tmpDir, "proj-author-recovery");
      const recoveryFile = path.join(tmpDir, "author-recovery-test.json");
      const env = createFakeWordcraftEnvironment({ sessionAuthor: "Ada User" });
      let blocks = [paraXml("Recovery Title", "Heading1"), paraXml("First body.")];
      const sessionOpts = (stateName, envRef) => ({
        targetArg: projDir,
        stagingRootDir: path.join(tmpDir, "staging-author-recovery-" + stateName),
        agent: "Sasha",
        originalAuthor: "Ada User",
        env: {},
        authorRecoveryFile: recoveryFile,
        skipInstallCheck: true,
        stateFile: path.join(tmpDir, stateName),
        wordcraftConfigDirs: [],
        listProcessesFn: () => [],
        probeFn: async () => false,
        watch: false,
        buildDocxFn: async (_dir, opts) => { fs.writeFileSync(opts.outputPath, buildDocxBytes(blocks)); },
        startWordcraftSessionFn: envRef.startWordcraftSessionFn,
        onHeldChange: async () => "hold",
        log: () => {},
        warn: () => {}
      });
      const session = await live.startLiveSession(sessionOpts("recovery-state1.json", env));
      env.setDisconnectOnSetAuthorRestore(true);
      blocks = [paraXml("Recovery Title", "Heading1"), paraXml("Second body.")];
      await session.syncOnce(["chapters/ch1.md"]).catch(() => {});
      assert.strictEqual(fs.existsSync(recoveryFile), true,
        "failed restore persists recovery state instead of leaking silently");
      const recovery = JSON.parse(fs.readFileSync(recoveryFile, "utf8"));
      assert.strictEqual(recovery.originalAuthor, "Ada User");
      await session.close({ wordcraftClosed: true }).catch(() => {});

      // Reconnect (new session, same WordCraft author still "Sasha"):
      // the original author is restored before new edits.
      const env2 = createFakeWordcraftEnvironment({ sessionAuthor: "Sasha" });
      blocks = [paraXml("Recovery Title", "Heading1"), paraXml("Second body.")];
      const session2 = await live.startLiveSession(sessionOpts("recovery-state2.json", env2));
      assert.strictEqual(env2.getSessionAuthor(), "Ada User", "reconnect restores the original author");
      assert.strictEqual(fs.existsSync(recoveryFile), false, "recovery state cleared after restore");
      await session2.close();
    });

    await check("final DOCX metadata is cleaned of the agent name, revisions untouched", () => {
      const core = '<?xml version="1.0"?><cp:coreProperties xmlns:cp="urn:cp" xmlns:dc="urn:dc">' +
        "<dc:creator>Sasha</dc:creator><cp:lastModifiedBy>Sasha</cp:lastModifiedBy>" +
        "<dc:title>Thesis</dc:title></cp:coreProperties>";
      const docXml = '<?xml version="1.0"?><w:document ' + NAMESPACES + '><w:body>' +
        '<w:p><w:ins w:author="Sasha"><w:r><w:t>Inserted</w:t></w:r></w:ins></w:p>' + SECT +
        "</w:body></w:document>";
      const bytes = makeZip([
        { name: "[Content_Types].xml", content: "<Types/>" },
        { name: "docProps/core.xml", content: core },
        { name: "word/document.xml", content: docXml },
        { name: "word/styles.xml", content: STYLES }
      ]);
      const cleaned = identity.cleanDocxMetadata(bytes, { agentNames: ["Sasha"], userName: "Ada User" });
      assert.strictEqual(cleaned.changed, true);
      const zip = diff.openZip(cleaned.buffer);
      const coreOut = zip.read("docProps/core.xml").toString("utf8");
      assert.match(coreOut, /<dc:creator>Ada User<\/dc:creator>/);
      assert.match(coreOut, /<cp:lastModifiedBy>Ada User<\/cp:lastModifiedBy>/);
      assert.match(coreOut, /<dc:title>Thesis<\/dc:title>/);
      assert.match(zip.read("word/document.xml").toString("utf8"), /w:author="Sasha"/,
        "Track Changes attribution is preserved");
      const untouched = identity.cleanDocxMetadata(bytes, { agentNames: ["Nobody"], userName: "Ada User" });
      assert.strictEqual(untouched.changed, false);
    });


    await check("identity hardening: falsy heuristics, entity-encoded metadata, author restore on throw", async () => {
      assert.strictEqual(
        identity.resolveAgentIdentity({ env: { CLAUDECODE: "0", OPENCODE: "false" }, gitUserName: "Ada", configPath: path.join(tmpDir, "none.json") }).source,
        "user",
        "falsy heuristic markers do not attribute"
      );
      const core = '<?xml version="1.0"?><cp:coreProperties xmlns:cp="urn:cp" xmlns:dc="urn:dc">' +
        "<dc:creator>O&apos;Brien &#40;Agent&#41;</dc:creator>" +
        "<cp:lastModifiedBy>Ada</cp:lastModifiedBy></cp:coreProperties>";
      const bytes = makeZip([
        { name: "[Content_Types].xml", content: "<Types/>" },
        { name: "docProps/core.xml", content: core },
        { name: "word/document.xml", content: buildDocxBytes([paraXml("Body text that compresses well. ".repeat(40))]) },
        { name: "word/styles.xml", content: STYLES }
      ]);
      const cleaned = identity.cleanDocxMetadata(bytes, { agentNames: ["O'Brien (Agent)"], userName: "Ada" });
      assert.strictEqual(cleaned.changed, true, "entity-encoded agent names are cleaned");
      const zip = diff.openZip(cleaned.buffer);
      assert.match(zip.read("docProps/core.xml").toString("utf8"), /<dc:creator>Ada<\/dc:creator>/);
      assert.ok(zip.read("word/document.xml").length > 0, "deflated rewrite stays readable");

      // withAuthor restores even when the operation throws, and a
      // refused setAuthor still runs the operation unattributed.
      const authorCalls = [];
      const fakeClient = {
        execute: async (cmd, params) => { authorCalls.push(params.name); return { isError: false }; }
      };
      await assert.rejects(
        () => wc.withAuthor(fakeClient, { agentName: "Sasha", originalAuthor: "Ada" }, async () => { throw new Error("patch boom"); }),
        /patch boom/
      );
      assert.deepStrictEqual(authorCalls, ["Sasha", "Ada"], "author restored after a throwing operation");
      const refusingClient = { execute: async () => ({ isError: true, text: "refused" }) };
      let ran = false;
      await wc.withAuthor(refusingClient, { agentName: "Sasha", originalAuthor: "Ada" }, async () => { ran = true; });
      assert.strictEqual(ran, true, "refused setAuthor does not block patching");
      assert.ok(live.parseLiveCliArgs(["--agent", "-x"]).error);
      assert.ok(live.parseLiveCliArgs(["--agent="]).error);
    });


    await check("session status is TTY-aware and notifications are opt-in and safe", () => {
      const line = live.formatSessionStatus({
        agentDisplay: "Sasha", patchCount: 3, startedAt: 1000, now: 1000 + 125000, held: true, review: true
      });
      assert.match(line, /Sasha/);
      assert.match(line, /3 patches/);
      assert.match(line, /2m 05s/);
      assert.match(line, /held change waiting/);
      assert.match(line, /review mode/);

      const capture = (isTTY) => {
        const chunks = [];
        return { chunks, stream: { isTTY, write: (c) => chunks.push(c) } };
      };
      // Non-TTY: plain lines, zero ANSI.
      let cap = capture(false);
      let reporter = live.createStatusReporter({ stream: cap.stream, env: {} });
      reporter.update({ patchCount: 1, startedAt: Date.now() });
      reporter.finish({ patchCount: 2, startedAt: Date.now() });
      assert.ok(cap.chunks.join("").length > 0);
      assert.strictEqual(cap.chunks.join("").includes("\u001b"), false, "non-TTY output has no ANSI");
      // NO_COLOR and TERM=dumb disable ANSI even on a TTY.
      for (const env of [{ NO_COLOR: "1" }, { TERM: "dumb" }]) {
        cap = capture(true);
        reporter = live.createStatusReporter({ stream: cap.stream, env });
        assert.strictEqual(reporter.ansi, false);
        reporter.update({ patchCount: 1, startedAt: Date.now() });
        assert.strictEqual(cap.chunks.join("").includes("\u001b"), false);
      }
      // Plain TTY gets the living line.
      cap = capture(true);
      reporter = live.createStatusReporter({ stream: cap.stream, env: { TERM: "xterm" } });
      assert.strictEqual(reporter.ansi, true);
      reporter.update({ patchCount: 1, startedAt: Date.now() });
      assert.strictEqual(cap.chunks.join("").includes("\u001b"), true);

      // Notifications: off by default, generic message, shell:false,
      // argument arrays only (nothing interpolated from user input).
      const calls = [];
      const execFileFn = (cmd, args, opts, cb) => { calls.push({ cmd, args, opts }); cb(null); };
      assert.strictEqual(live.notifySessionEvent({ enabled: false, event: "started", env: { DISPLAY: ":0" }, platform: "linux", execFileFn }), false);
      assert.strictEqual(calls.length, 0, "default off means no notifier runs");
      assert.strictEqual(live.notifySessionEvent({ enabled: true, event: "started", env: { DISPLAY: ":0" }, platform: "linux", execFileFn }), true);
      assert.strictEqual(calls[0].cmd, "notify-send");
      assert.deepStrictEqual(calls[0].args, ["Nyerast", "Live preview session started."]);
      assert.strictEqual(calls[0].opts.shell, false);
      // Headless / SSH / CI are skipped silently.
      for (const env of [{}, { SSH_CONNECTION: "x", DISPLAY: ":0" }, { CI: "true", DISPLAY: ":0" }]) {
        assert.strictEqual(live.notifySessionEvent({ enabled: true, event: "ended", env, platform: "linux", execFileFn }), false);
      }
      assert.strictEqual(calls.length, 1);
      // macOS/Windows use fixed generic strings.
      live.notifySessionEvent({ enabled: true, event: "ended", env: {}, platform: "darwin", execFileFn });
      assert.strictEqual(calls[1].cmd, "osascript");
      assert.match(calls[1].args[1], /Live preview session ended\./);
      live.notifySessionEvent({ enabled: true, event: "ended", env: {}, platform: "win32", execFileFn });
      assert.strictEqual(calls[2].cmd, "powershell");
      assert.strictEqual(calls[2].opts.shell, false);
      // A missing notifier fails silently.
      assert.strictEqual(live.notifySessionEvent({
        enabled: true, event: "started", env: { DISPLAY: ":0" }, platform: "linux",
        execFileFn: () => { throw new Error("ENOENT"); }
      }), false);
      // Status line strips control sequences from the agent name, and
      // SSH_CLIENT sessions never notify.
      const injected = live.formatSessionStatus({ agentDisplay: "Evil\u001b[31m\nName", patchCount: 0 });
      assert.strictEqual(injected.includes("\u001b"), false, "status line strips control sequences");
      assert.strictEqual(injected.includes("\n"), false);
      assert.strictEqual(live.notifySessionEvent({
        enabled: true, event: "started", env: { DISPLAY: ":0", SSH_CLIENT: "x" }, platform: "linux", execFileFn
      }), false);
      assert.strictEqual(live.parseLiveCliArgs(["--notify"]).notify, true);
      assert.strictEqual(live.parseLiveCliArgs([]).notify, false);
    });

    console.log("\nAll " + passed + " live preview tests passed!");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error("\nLive preview test suite FAILED:", err && err.stack ? err.stack : err);
  process.exit(1);
});
