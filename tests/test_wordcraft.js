"use strict";

const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const wc = require("../lib/wordcraft");

let passed = 0;

async function check(name, fn) {
  await fn();
  passed++;
  console.log("  ✔ " + name);
}

const REQUIRED_COMMAND_IDS = [
  "view.switchWindows", "file.open", "file.save", "file.closeDocument",
  "file.inspect", "file.recover", "document.text", "document.inspect",
  "select.text", "text.insert", "edit.undoHistory", "review.trackChanges",
  "review.acceptAll", "review.rejectAll", "file.new", "insert.table",
  "para.style", "select.paragraph", "caret.paraUp"
];

// In-process fake of the WordCraft 0.22 control server: JSON lines over
// TCP, HMAC challenge auth, command dispatch on the active document.
function createFakeControlServer(options = {}) {
  const token = options.token || "c".repeat(64);
  const docs = (options.docs || [
    { id: 2, title: "Document1", path: null, dirty: false, active: true, text: "Alpha beta." }
  ]).map((d) => Object.assign({}, d));
  const calls = [];
  const omitCommands = new Set(options.omitCommands || []);
  let nextDocId = 10;

  const server = net.createServer((socket) => {
    let buffer = "";
    let authed = false;
    let clientNonce = null;
    let serverNonce = null;
    const reply = (id, ok, payload) => {
      socket.write(JSON.stringify(ok ? { id, ok: true, result: payload } : { id, ok: false, error: payload }) + "\n");
    };
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf("\n");
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        const method = msg.method;
        const params = msg.params || {};
        if (!authed && method === "auth.challenge") {
          clientNonce = params.clientNonce;
          serverNonce = crypto.randomBytes(32).toString("hex");
          const proof = crypto.createHmac("sha256", token)
            .update("photocraft-control-v1 server\n" + clientNonce + "\n" + serverNonce, "utf8")
            .digest("hex");
          reply(msg.id, true, { serverNonce, serverProof: options.badServerProof ? "0".repeat(64) : proof });
          continue;
        }
        if (!authed && method === "auth") {
          const expected = crypto.createHmac("sha256", token)
            .update("photocraft-control-v1 client\n" + clientNonce + "\n" + serverNonce, "utf8")
            .digest("hex");
          if (params.proof === expected) {
            authed = true;
            reply(msg.id, true, { authenticated: true });
          } else {
            reply(msg.id, false, "authentication required");
            socket.end();
          }
          continue;
        }
        if (!authed) {
          reply(msg.id, false, "authentication required");
          socket.end();
          continue;
        }
        calls.push({ method, params: JSON.parse(JSON.stringify(params)) });
        const active = docs.find((d) => d.active) || docs[0];
        switch (method) {
          case "engine.commands":
            reply(msg.id, true, REQUIRED_COMMAND_IDS
              .filter((id) => !omitCommands.has(id))
              .map((id) => ({ id, label: id, enabled: true, params: "{}" })));
            break;
          case "ui.inspect":
            reply(msg.id, true, {
              agentLink: { port: options.reportPort || server.address().port },
              documents: docs.map(({ text, ...rest }) => rest),
              document: active ? active.id : null,
              dirty: active ? active.dirty : false,
              pages: [[0, 0, 100, 100]],
              ui: { backstage: false, backstagePage: "home" }
            });
            break;
          case "view.switchWindows": {
            if (params.id !== undefined) {
              const target = docs.find((d) => d.id === params.id);
              if (!target) { reply(msg.id, false, "unknown document"); break; }
              docs.forEach((d) => { d.active = d.id === target.id; });
            }
            reply(msg.id, true, { documents: docs.map(({ text, ...rest }) => rest) });
            break;
          }
          case "file.open": {
            const id = nextDocId++;
            docs.forEach((d) => { d.active = false; });
            docs.push({ id, title: path.basename(params.path), path: params.path, dirty: false, active: true, text: "" });
            reply(msg.id, true, { id, path: params.path, alreadyOpen: false });
            break;
          }
          case "file.save":
            if (params.path && !params.copy && active) active.path = params.path;
            reply(msg.id, true, { saved: true, path: params.path || (active && active.path), copy: Boolean(params.copy) });
            break;
          case "document.text":
            reply(msg.id, true, { text: active ? active.text : "" });
            break;
          case "select.text":
            if (!active || !active.text.includes(params.text)) {
              reply(msg.id, false, "`" + params.text + "` not found");
            } else {
              reply(msg.id, true, { anchor: { path: [0], off: 0 }, focus: { path: [0], off: params.text.length } });
            }
            break;
          case "text.insert":
            if (active) active.text += params.text;
            reply(msg.id, true, { anchor: { path: [0], off: 0 }, focus: { path: [0], off: 0 } });
            break;
          case "edit.undoHistory":
            reply(msg.id, true, { depth: 1, redo: null, undo: ["Typing"] });
            break;
          default:
            if (omitCommands.has(method) || !REQUIRED_COMMAND_IDS.includes(method)) {
              reply(msg.id, false, "unknown command `" + method + "`");
            } else {
              reply(msg.id, true, { ok: true });
            }
        }
      }
    });
    socket.on("error", () => {});
  });

  return {
    server,
    docs,
    calls,
    token,
    listen: () => new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve(server.address().port));
    }),
    close: () => new Promise((resolve) => server.close(() => resolve()))
  };
}

function createFakeAppScript(tmpDir) {
  // A stand-in `wordcraft` binary: --version prints a version, otherwise it
  // serves the control protocol on --control PORT with the token file.
  const scriptPath = path.join(tmpDir, "fake-wordcraft-app.js");
  const source = [
    '"use strict";',
    'const crypto = require("crypto");',
    'const fs = require("fs");',
    'const net = require("net");',
    'const args = process.argv.slice(2);',
    'if (args.includes("--version")) { console.log("wordcraft " + (process.env.FAKE_WC_VERSION || "0.22.0") + " (fake)"); process.exit(0); }',
    'if (process.env.FAKE_APP_CRASH === "1") { process.stderr.write("fatal: no display\\n"); process.exit(1); }',
    'const port = Number(args[args.indexOf("--control") + 1]);',
    'const tokenFile = args[args.indexOf("--control-token-file") + 1];',
    'const token = fs.readFileSync(tokenFile, "utf8").trim();',
    'const commands = ' + JSON.stringify(REQUIRED_COMMAND_IDS) + ';',
    'const docs = [{ id: 2, title: "Document1", path: null, dirty: false, active: true }];',
    'const server = net.createServer((socket) => {',
    '  let buffer = ""; let authed = false; let clientNonce = null; let serverNonce = null;',
    '  const reply = (id, ok, payload) => socket.write(JSON.stringify(ok ? { id, ok: true, result: payload } : { id, ok: false, error: payload }) + "\\n");',
    '  socket.on("data", (chunk) => {',
    '    buffer += chunk.toString("utf8");',
    '    let idx = buffer.indexOf("\\n");',
    '    while (idx !== -1) {',
    '      const line = buffer.slice(0, idx); buffer = buffer.slice(idx + 1); idx = buffer.indexOf("\\n");',
    '      if (!line.trim()) continue;',
    '      const msg = JSON.parse(line); const params = msg.params || {};',
    '      if (!authed && msg.method === "auth.challenge") {',
    '        clientNonce = params.clientNonce;',
    '        serverNonce = crypto.randomBytes(32).toString("hex");',
    '        const proof = crypto.createHmac("sha256", token).update("photocraft-control-v1 server\\n" + clientNonce + "\\n" + serverNonce, "utf8").digest("hex");',
    '        reply(msg.id, true, { serverNonce, serverProof: proof }); continue;',
    '      }',
    '      if (!authed && msg.method === "auth") {',
    '        const expected = crypto.createHmac("sha256", token).update("photocraft-control-v1 client\\n" + clientNonce + "\\n" + serverNonce, "utf8").digest("hex");',
    '        if (params.proof === expected) { authed = true; reply(msg.id, true, { authenticated: true }); }',
    '        else { reply(msg.id, false, "authentication required"); socket.end(); }',
    '        continue;',
    '      }',
    '      if (!authed) { reply(msg.id, false, "authentication required"); socket.end(); continue; }',
    '      if (msg.method === "engine.commands") reply(msg.id, true, commands.map((id) => ({ id, label: id, enabled: true, params: "{}" })));',
    '      else if (msg.method === "ui.inspect") reply(msg.id, true, { agentLink: { port }, documents: docs, document: 2, dirty: false, pages: [[0,0,1,1]], ui: { backstage: false } });',
    '      else if (msg.method === "view.switchWindows") reply(msg.id, true, { documents: docs });',
    '      else if (commands.includes(msg.method)) reply(msg.id, true, { ok: true });',
    '      else reply(msg.id, false, "unknown command `" + msg.method + "`");',
    '    }',
    '  });',
    '  socket.on("error", () => {});',
    '});',
    'server.listen(port, "127.0.0.1");',
    'process.on("SIGTERM", () => process.exit(0));'
  ].join("\n");
  fs.writeFileSync(scriptPath, source, "utf8");
  return scriptPath;
}

async function runTests() {
  console.log("Running Nyerast WordCraft control-protocol test suite...");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nyerast-wordcraft-test-"));

  try {
    await check("semver parsing and strict supported range (0.22.x only)", () => {
      assert.strictEqual(wc.parseSemver("wordcraft 0.22.0 (e059dd7e)").version, "0.22.0");
      assert.strictEqual(wc.parseSemver("v0.22").version, "0.22.0");
      assert.strictEqual(wc.parseSemver("not a version"), null);
      assert.strictEqual(wc.isVersionSupported("0.22.0"), true);
      assert.strictEqual(wc.isVersionSupported("0.22.9"), true);
      assert.strictEqual(wc.isVersionSupported("0.21.9"), false, "older protocol is rejected, not guessed");
      assert.strictEqual(wc.isVersionSupported("0.19.1"), false);
      assert.strictEqual(wc.isVersionSupported("0.23.0"), false, "unverified newer protocol is rejected");
      assert.strictEqual(wc.isVersionSupported("1.0.0"), false);
      assert.strictEqual(wc.isVersionSupported(null), false);
      assert.match(wc.unsupportedVersionMessage("0.21.0"), /0\.21\.0.*not supported/);
    });

    await check("installation probing: missing, unsupported, and supported app binary (no CLI needed)", () => {
      const missing = wc.checkWordcraftInstallation({
        execFn: () => ({ error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) })
      });
      assert.strictEqual(missing.ok, false);
      assert.match(missing.guidance, /WORDCRAFT_BIN/);
      assert.doesNotMatch(missing.guidance, /wordcraft-cli/, "the MCP bridge binary is no longer required");

      const old = wc.checkWordcraftInstallation({
        execFn: () => ({ status: 0, stdout: "wordcraft 0.21.0\n", stderr: "" })
      });
      assert.strictEqual(old.ok, false);
      assert.match(old.issues.join(" "), /not supported/);

      const newer = wc.checkWordcraftInstallation({
        execFn: () => ({ status: 0, stdout: "wordcraft 0.23.0\n", stderr: "" })
      });
      assert.strictEqual(newer.ok, false, "unverified future version fails closed");

      const ok = wc.checkWordcraftInstallation({
        execFn: () => ({ status: 0, stdout: "wordcraft 0.22.0 (e059dd7e)\n", stderr: "" })
      });
      assert.strictEqual(ok.ok, true);
      assert.strictEqual(ok.app.version, "0.22.0");

      assert.throws(
        () => wc.assertWordcraftInstalled({ execFn: () => ({ status: 0, stdout: "wordcraft 0.19.1\n", stderr: "" }) }),
        (err) => err.code === "WORDCRAFT_UNSUPPORTED_VERSION"
      );
    });

    await check("launch args carry loopback control port and private token file, never a token value", () => {
      const args = wc.buildAppLaunchArgs({ port: 47611, tokenFile: "/tmp/private/control.token" });
      assert.deepStrictEqual(args, ["--control", "47611", "--control-token-file", "/tmp/private/control.token"]);
      assert.throws(() => wc.buildAppLaunchArgs({ port: 0 }), /Invalid WordCraft control port/);
      assert.throws(() => wc.validateConnectHost("192.168.1.5"), /non-loopback/);
      assert.strictEqual(wc.validateLaunchHost("localhost"), "127.0.0.1");
      assert.throws(() => wc.validateLaunchHost("::1"), /only listens on 127\.0\.0\.1/);
      assert.match(wc.generateControlToken(), /^[0-9a-f]{64}$/);
      assert.throws(() => wc.validateControlToken("short"), /64 hex/);
      assert.strictEqual(wc.resolveControlToken({ env: {} }), null);
      assert.strictEqual(
        wc.resolveControlToken({ env: { WORDCRAFT_CONTROL_TOKEN: "d".repeat(64) } }),
        "d".repeat(64)
      );
    });

    await check("capability evaluation fails closed on missing commands, bad ui.inspect, port mismatch", () => {
      const full = wc.evaluateCapabilities({
        commands: REQUIRED_COMMAND_IDS.map((id) => ({ id })),
        ui: { documents: [], agentLink: { port: 47611 } },
        port: 47611
      }, { serverVersion: "0.22.0" });
      assert.strictEqual(full.ok, true);
      assert.strictEqual(full.supportsGranularPatch, true);
      assert.strictEqual(full.supportsUiAutomation, false);
      assert.ok(full.availableTools.includes("ui_inspect"));

      const missing = wc.evaluateCapabilities({
        commands: [{ id: "file.open" }],
        ui: { documents: [] },
        port: 47611
      });
      assert.strictEqual(missing.ok, false);
      assert.ok(missing.missingRequiredCommands.includes("review.trackChanges"));

      const noUi = wc.evaluateCapabilities({
        commands: REQUIRED_COMMAND_IDS.map((id) => ({ id })),
        ui: null,
        port: 47611
      });
      assert.strictEqual(noUi.ok, false, "a listener without ui.inspect is not trusted as the desktop window");

      const wrongPort = wc.evaluateCapabilities({
        commands: REQUIRED_COMMAND_IDS.map((id) => ({ id })),
        ui: { documents: [], agentLink: { port: 9999 } },
        port: 47611
      });
      assert.strictEqual(wrongPort.ok, false);
      assert.strictEqual(wrongPort.serverIdentityValid, false);
    });

    await check("control client authenticates by challenge, maps tools, switches documents, batches in order", async () => {
      const fake = createFakeControlServer({
        docs: [
          { id: 2, title: "A", path: "/tmp/a.docx", dirty: false, active: true, text: "Alpha beta." },
          { id: 3, title: "B", path: "/tmp/b.docx", dirty: false, active: false, text: "Gamma delta." }
        ]
      });
      const port = await fake.listen();
      try {
        const conn = await wc.connectWordcraft({
          host: "127.0.0.1", port, token: fake.token, skipInstallCheck: true, serverVersion: "0.22.0"
        });
        assert.strictEqual(conn.capabilities.ok, true);
        const listed = await conn.client.listDocuments();
        assert.strictEqual(listed.json.documents.length, 2);
        const textB = await conn.client.getText({ doc: 3 });
        assert.strictEqual(textB.json.text, "Gamma delta.");
        assert.ok(fake.calls.some((c) => c.method === "view.switchWindows" && c.params.id === 3));
        const textA = await conn.client.getText({ doc: 2 });
        assert.strictEqual(textA.json.text, "Alpha beta.");
        const batch = await conn.client.batch([
          { command: "select.text", params: { text: "Alpha" } },
          { command: "para.style", params: { style: "Heading 1" } }
        ], { doc: 2 });
        assert.strictEqual(batch.isError, false);
        assert.deepStrictEqual(batch.json.map((r) => r.ok), [true, true]);
        const failedBatch = await conn.client.batch([
          { command: "select.text", params: { text: "missing words" } },
          { command: "para.style", params: { style: "Heading 1" } }
        ], { doc: 2, allowError: true });
        assert.strictEqual(failedBatch.isError, true);
        assert.strictEqual(failedBatch.json.length, 1, "batch stops at the first failure");
        const saved = await conn.client.saveDocument({ doc: 2, path: "/tmp/rescue.docx", copy: true });
        assert.strictEqual(saved.json.copy, true);
        assert.strictEqual(fake.docs.find((d) => d.id === 2).path, "/tmp/a.docx");
        const unknown = await conn.client.callTool("screenshot", {}, { allowError: true });
        assert.strictEqual(unknown.isError, true);
        await conn.close();
        assert.strictEqual(conn.client.isClosed(), true);
      } finally {
        await fake.close();
      }
    });

    await check("wrong token and impostor listener are rejected before any command runs", async () => {
      const fake = createFakeControlServer();
      const port = await fake.listen();
      try {
        await assert.rejects(
          () => wc.connectWordcraft({
            host: "127.0.0.1", port, token: "e".repeat(64), skipInstallCheck: true
          }),
          (err) => err.code === "WORDCRAFT_IDENTITY_MISMATCH",
          "server proof mismatch must fail closed"
        );
        assert.strictEqual(fake.calls.length, 0, "no command may run before identity is proven");
        await assert.rejects(
          () => wc.connectWordcraft({ host: "127.0.0.1", port, skipInstallCheck: true, env: {} }),
          (err) => err.code === "WORDCRAFT_TOKEN_MISSING" && /WORDCRAFT_CONTROL_TOKEN_FILE/.test(err.message)
        );
      } finally {
        await fake.close();
      }

      const impostor = createFakeControlServer({ badServerProof: true });
      const impostorPort = await impostor.listen();
      try {
        await assert.rejects(
          () => wc.connectWordcraft({
            host: "127.0.0.1", port: impostorPort, token: impostor.token, skipInstallCheck: true
          }),
          (err) => err.code === "WORDCRAFT_IDENTITY_MISMATCH"
        );
      } finally {
        await impostor.close();
      }
    });

    await check("startWordcraftSession launches with ephemeral token file, connects, cleans up", async () => {
      const appScript = createFakeAppScript(tmpDir);
      const spawnFn = (bin, args, opts) => spawn(process.execPath, [appScript, ...args], opts);
      const session = await wc.startWordcraftSession({
        appBin: "wordcraft",
        spawnFn,
        execFn: () => ({ status: 0, stdout: "wordcraft 0.22.0 (fake)\n", stderr: "" }),
        connectTimeoutMs: 10000
      });
      assert.strictEqual(session.capabilities.ok, true);
      assert.strictEqual(session.capabilities.serverVersion, "0.22.0");
      assert.match(session.token, /^[0-9a-f]{64}$/);
      const tokenFile = session.app.tokenFile;
      assert.strictEqual(fs.existsSync(tokenFile), true);
      if (process.platform !== "win32") {
        assert.strictEqual(fs.statSync(tokenFile).mode & 0o777, 0o600, "token file must be owner-only");
      }
      assert.ok(!session.app.args.join(" ").includes(session.token),
        "token value must never appear on the command line");
      const listed = await session.client.listDocuments();
      assert.strictEqual(listed.json.documents.length, 1);
      await session.close();
      assert.strictEqual(fs.existsSync(tokenFile), false, "token file is removed on close");
    });

    await check("session fails fast and rolls back when the app crashes or version is unsupported", async () => {
      const appScript = createFakeAppScript(tmpDir);
      const spawnFn = (bin, args, opts) => spawn(process.execPath, [appScript, ...args], Object.assign({}, opts, {
        env: Object.assign({}, process.env, { FAKE_APP_CRASH: "1" })
      }));
      await assert.rejects(
        () => wc.startWordcraftSession({
          appBin: "wordcraft",
          spawnFn,
          execFn: () => ({ status: 0, stdout: "wordcraft 0.22.0 (fake)\n", stderr: "" }),
          connectTimeoutMs: 8000
        }),
        (err) => err.code === "WORDCRAFT_EXITED_EARLY" && /no display/.test(err.message)
      );
      await assert.rejects(
        () => wc.startWordcraftSession({
          appBin: "wordcraft",
          execFn: () => ({ status: 0, stdout: "wordcraft 0.21.0\n", stderr: "" })
        }),
        (err) => err.code === "WORDCRAFT_UNSUPPORTED_VERSION"
      );
    });

    await check("selectFreePort and waitForPortListening enforce loopback", async () => {
      const port = await wc.selectFreePort({});
      assert.ok(Number.isInteger(port) && port > 0);
      const fake = createFakeControlServer();
      const listenPort = await fake.listen();
      try {
        assert.strictEqual(await wc.waitForPortListening("127.0.0.1", listenPort, { timeoutMs: 2000 }), true);
      } finally {
        await fake.close();
      }
      await assert.rejects(
        () => wc.waitForPortListening("127.0.0.1", port, { timeoutMs: 300, pollIntervalMs: 50 }),
        (err) => err.code === "ETIMEDOUT"
      );
    });

    await check("real WordCraft binary, when installed, is in the supported range", () => {
      const status = wc.checkWordcraftInstallation({});
      if (!status.app.found) {
        console.log("    (wordcraft not installed here; skipping real-binary check)");
        return;
      }
      assert.strictEqual(status.ok, true,
        "installed WordCraft " + status.app.version + " must be supported: " + status.issues.join(" "));
    });

    console.log("\nAll WordCraft control-protocol tests passed! (" + passed + " checks)");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error("\nWordCraft test suite FAILED:", err && err.stack ? err.stack : err);
  process.exit(1);
});
