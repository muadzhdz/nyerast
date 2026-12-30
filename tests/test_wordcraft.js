"use strict";

const assert = require("assert");
const EventEmitter = require("events");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { PassThrough } = require("stream");
const { spawn } = require("child_process");

const wc = require("../lib/wordcraft");

let passed = 0;

async function check(name, fn) {
  await fn();
  passed++;
  console.log("  ✔ " + name);
}

function createFakeMcpServerScript(tmpDir) {
  const scriptPath = path.join(tmpDir, "fake-wordcraft-mcp.js");
  const source = [
    '"use strict";',
    'const readline = require("readline");',
    'const version = process.env.FAKE_WC_VERSION || "0.19.1";',
    'const failReadyCount = Number(process.env.FAKE_WC_FAIL_READY || "0");',
    'const missingTool = process.env.FAKE_WC_OMIT_TOOL || "";',
    'let readyAttempts = 0;',
    'const allTools = [',
    '  "list_commands", "execute", "batch", "type_text", "select_text",',
    '  "inspect_document", "render_page", "save_document", "open_document", "list_documents"',
    '].filter((name) => name !== missingTool).map((name) => ({ name }));',
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'rl.on("line", (line) => {',
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    '  if (msg.id === undefined) return;',
    '  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");',
    '  if (msg.method === "initialize") {',
    '    return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "wordcraft", version } });',
    '  }',
    '  if (msg.method === "tools/list") {',
    '    return reply({ tools: allTools });',
    '  }',
    '  if (msg.method === "tools/call") {',
    '    const name = msg.params && msg.params.name;',
    '    const args = (msg.params && msg.params.arguments) || {};',
    '    if (name === "list_documents") {',
    '      readyAttempts += 1;',
    '      if (readyAttempts <= failReadyCount) {',
    '        return reply({ isError: true, content: [{ type: "text", text: "WordCraft app at 127.0.0.1:1 is not reachable: Connection refused (os error 111); will retry on each call" }] });',
    '      }',
    '      return reply({ content: [{ type: "text", text: JSON.stringify([{ id: 1, title: "Document.docx", active: true }]) }] });',
    '    }',
    '    if (name === "open_document") {',
    '      return reply({ content: [{ type: "text", text: JSON.stringify({ id: 2, path: args.path, alreadyOpen: false }) }] });',
    '    }',
    '    return reply({ content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name, args }) }] });',
    '  }',
    '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Unknown method" } }) + "\\n");',
    '});',
    'rl.on("close", () => process.exit(0));'
  ].join("\n");
  fs.writeFileSync(scriptPath, source, "utf8");
  return scriptPath;
}

function createFakeAppScript(tmpDir) {
  const scriptPath = path.join(tmpDir, "fake-wordcraft-app.js");
  const source = [
    '"use strict";',
    'if (process.env.FAKE_APP_CRASH === "1") {',
    '  process.stderr.write("fatal: no display available\\n");',
    '  process.exit(1);',
    '}',
    'process.stdout.write("control server listening " + process.argv.slice(2).join(" ") + "\\n");',
    'const timer = setInterval(() => {}, 10000);',
    'const stop = () => { clearInterval(timer); process.exit(0); };',
    'process.on("SIGTERM", stop);',
    'process.on("SIGINT", stop);'
  ].join("\n");
  fs.writeFileSync(scriptPath, source, "utf8");
  return scriptPath;
}

async function runTests() {
  console.log("Running Nyerast WordCraft MCP client test suite...");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nyerast-wordcraft-test-"));

  try {
    await check("semver parsing, comparison, and version floor checks", () => {
      assert.deepStrictEqual(wc.parseSemver("wordcraft 0.19.1 (5d658dc0)"), {
        major: 0, minor: 19, patch: 1, version: "0.19.1", raw: "wordcraft 0.19.1 (5d658dc0)"
      });
      assert.strictEqual(wc.parseSemver("wordcraft-cli 0.19.1").version, "0.19.1");
      assert.strictEqual(wc.parseSemver("v1.2").version, "1.2.0");
      assert.strictEqual(wc.parseSemver("no version here"), null);
      assert.strictEqual(wc.parseSemver(null), null);
      assert.strictEqual(wc.compareSemver("0.19.0", "0.19.1"), -1);
      assert.strictEqual(wc.compareSemver("0.19.1", "0.19.1"), 0);
      assert.strictEqual(wc.compareSemver("1.0.0", "0.99.9"), 1);
      assert.throws(() => wc.compareSemver("bad", "0.19.0"), /invalid semantic versions/i);
      assert.strictEqual(wc.isVersionSupported("0.19.0"), true);
      assert.strictEqual(wc.isVersionSupported("0.19.1"), true);
      assert.strictEqual(wc.isVersionSupported("0.20.0"), true);
      assert.strictEqual(wc.isVersionSupported("0.18.9"), false);
      assert.strictEqual(wc.isVersionSupported(null), false);
    });

    await check("binary resolution and missing WordCraft guidance are human-readable", () => {
      assert.deepStrictEqual(wc.resolveWordcraftBins({ env: {} }), {
        appBin: "wordcraft",
        cliBin: "wordcraft-cli"
      });
      assert.deepStrictEqual(
        wc.resolveWordcraftBins({ env: { WORDCRAFT_BIN: "/opt/wc", WORDCRAFT_CLI_BIN: "/opt/wc-cli" } }),
        { appBin: "/opt/wc", cliBin: "/opt/wc-cli" }
      );
      const msg = wc.missingWordcraftGuidance(["wordcraft", "wordcraft-cli"]);
      assert.match(msg, /wordcraft and wordcraft-cli/);
      assert.match(msg, /0\.19\.0\+/);
      assert.match(msg, /WORDCRAFT_BIN/);
      assert.match(msg, /nyerast build/);
      assert.strictEqual(/ENOENT|spawnSync/.test(msg), false);
    });

    await check("installation probing handles installed, missing, outdated, and mismatched binaries", () => {
      const okExec = (bin) => ({
        status: 0,
        stdout: bin === "wordcraft" ? "wordcraft 0.19.1 (5d658dc0)\n" : "wordcraft-cli 0.19.1\n",
        stderr: ""
      });
      const okStatus = wc.checkWordcraftInstallation({ execFn: okExec });
      assert.strictEqual(okStatus.ok, true);
      assert.strictEqual(okStatus.app.version, "0.19.1");
      assert.strictEqual(okStatus.cli.version, "0.19.1");
      assert.deepStrictEqual(okStatus.warnings, []);
      assert.doesNotThrow(() => wc.assertWordcraftInstalled({ execFn: okExec }));

      const missingExec = (bin) => {
        if (bin === "wordcraft") {
          const err = new Error("spawn wordcraft ENOENT");
          err.code = "ENOENT";
          return { error: err };
        }
        return { status: 0, stdout: "wordcraft-cli 0.19.1\n", stderr: "" };
      };
      const missStatus = wc.checkWordcraftInstallation({ execFn: missingExec });
      assert.strictEqual(missStatus.ok, false);
      assert.deepStrictEqual(missStatus.missing, ["wordcraft"]);
      assert.throws(
        () => wc.assertWordcraftInstalled({ execFn: missingExec }),
        (err) => err.code === "WORDCRAFT_NOT_FOUND" && /could not be found on PATH/.test(err.message)
      );
      assert.strictEqual(wc.checkWordcraftInstallation({ execFn: missingExec, requireApp: false }).ok, true);

      const oldExec = (bin) => ({ status: 0, stdout: bin + " 0.18.0\n", stderr: "" });
      assert.throws(
        () => wc.assertWordcraftInstalled({ execFn: oldExec }),
        (err) => err.code === "WORDCRAFT_UNSUPPORTED_VERSION" && /below minimum 0\.19\.0/.test(err.message)
      );

      const mismatchExec = (bin) => ({
        status: 0,
        stdout: bin === "wordcraft" ? "wordcraft 0.19.1\n" : "wordcraft-cli 0.19.2\n",
        stderr: ""
      });
      const mismatchStatus = wc.checkWordcraftInstallation({ execFn: mismatchExec });
      assert.strictEqual(mismatchStatus.ok, true);
      assert.strictEqual(mismatchStatus.warnings.length, 1);
    });

    await check("port, host, launch args, and connect args enforce loopback safety", () => {
      assert.strictEqual(wc.validatePort(7981), 7981);
      for (const badPort of [0, -1, 65536, 1.5, "abc", null]) {
        assert.throws(() => wc.validatePort(badPort), (err) => err.code === "INVALID_PORT");
      }
      assert.strictEqual(wc.validateConnectHost("127.0.0.1"), "127.0.0.1");
      assert.strictEqual(wc.validateConnectHost("localhost"), "localhost");
      assert.strictEqual(wc.validateConnectHost("::1"), "::1");
      assert.throws(() => wc.validateConnectHost("0.0.0.0"), (err) => err.code === "NON_LOOPBACK_HOST");
      assert.throws(() => wc.validateConnectHost("192.168.1.10"), (err) => err.code === "NON_LOOPBACK_HOST");
      assert.deepStrictEqual(wc.buildAppLaunchArgs({ port: 7981, filePath: "/tmp/doc.docx" }), ["--control", "7981", "/tmp/doc.docx"]);
      assert.deepStrictEqual(wc.buildMcpConnectArgs({ host: "127.0.0.1", port: 7981 }), ["mcp", "--connect", "127.0.0.1:7981"]);
      assert.deepStrictEqual(wc.buildMcpConnectArgs({ host: "::1", port: 7981 }), ["mcp", "--connect", "[::1]:7981"]);
    });

    await check("selectFreePort allocates an ephemeral loopback port and waitForPortListening detects listeners", async () => {
      const port = await wc.selectFreePort();
      assert.ok(Number.isInteger(port) && port >= 1 && port <= 65535);
      assert.strictEqual(await wc.selectFreePort({ port: 43210 }), 43210);

      const server = net.createServer();
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const listenPort = server.address().port;
      try {
        assert.strictEqual(await wc.waitForPortListening("127.0.0.1", listenPort, { timeoutMs: 2000 }), true);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }

      await assert.rejects(
        () => wc.waitForPortListening("127.0.0.1", port, {
          timeoutMs: 2000,
          pollIntervalMs: 10,
          probeFn: async () => false,
          isAborted: () => true
        }),
        (err) => err.code === "WORDCRAFT_EXITED_EARLY"
      );

      await assert.rejects(
        () => wc.waitForPortListening("127.0.0.1", port, {
          timeoutMs: 80,
          pollIntervalMs: 15,
          probeFn: async () => false
        }),
        (err) => err.code === "ETIMEDOUT"
      );
    });

    await check("capability evaluation distinguishes full, reload-only, outdated, and incomplete servers", () => {
      const initOk = { protocolVersion: "2025-06-18", serverInfo: { name: "wordcraft", version: "0.19.1" } };
      const full = wc.evaluateCapabilities(initOk, { tools: wc.KNOWN_TOOLS.map((name) => ({ name })) });
      assert.strictEqual(full.ok, true);
      assert.strictEqual(full.supportsGranularPatch, true);
      assert.strictEqual(full.supportsRender, true);
      assert.strictEqual(full.supportsSave, true);

      const reloadOnly = wc.evaluateCapabilities(initOk, ["open_document", "list_documents", "execute"]);
      assert.strictEqual(reloadOnly.ok, true);
      assert.strictEqual(reloadOnly.supportsGranularPatch, false);
      assert.strictEqual(reloadOnly.supportsRender, false);

      const missingReq = wc.evaluateCapabilities(initOk, ["list_documents", "execute"]);
      assert.strictEqual(missingReq.ok, false);
      assert.deepStrictEqual(missingReq.missingRequiredTools, ["open_document"]);

      const oldServer = wc.evaluateCapabilities(
        { protocolVersion: "2025-06-18", serverInfo: { name: "wordcraft", version: "0.18.4" } },
        wc.KNOWN_TOOLS
      );
      assert.strictEqual(oldServer.ok, false);
      assert.strictEqual(oldServer.versionSupported, false);
    });

    await check("in-memory MCP client handles framing, split UTF-8 chunks, notifications, errors, timeouts, and close", async () => {
      const clientToServer = new PassThrough();
      const serverToClient = new PassThrough();
      const serverStderr = new PassThrough();
      const notifications = [];
      const sent = [];

      const client = wc.createMcpClient({
        stdin: clientToServer,
        stdout: serverToClient,
        stderr: serverStderr,
        timeoutMs: 1000,
        onNotification: (msg) => notifications.push(msg)
      });

      let inbound = "";
      clientToServer.on("data", (chunk) => {
        inbound += chunk.toString("utf8");
        const lines = inbound.split("\n");
        inbound = lines.pop();
        for (const raw of lines) {
          if (!raw.trim()) continue;
          const msg = JSON.parse(raw);
          sent.push(msg);
          if (msg.method === "initialize") {
            const payload = Buffer.from(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: "2025-06-18",
                  serverInfo: { name: "wordcraft", version: "0.19.1" }
                }
              }) + "\r\n",
              "utf8"
            );
            serverToClient.write(payload.subarray(0, 17));
            serverToClient.write(payload.subarray(17));
          } else if (msg.method === "tools/list") {
            serverToClient.write("not-json-banner-line\n");
            serverToClient.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { step: 1 } }) + "\n");
            serverToClient.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { tools: wc.KNOWN_TOOLS.map((name) => ({ name })) }
            }) + "\n");
          } else if (msg.method === "tools/call") {
            const toolName = msg.params.name;
            if (toolName === "inspect_document") {
              const utf8Line = Buffer.from(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { content: [{ type: "text", text: JSON.stringify({ title: "Bab I — Pengantar — Café — 日本語" }) }] }
              }) + "\n", "utf8");
              const splitAt = utf8Line.indexOf(Buffer.from("日本語")) + 2;
              serverToClient.write(utf8Line.subarray(0, splitAt));
              serverToClient.write(utf8Line.subarray(splitAt));
            } else if (toolName === "select_text") {
              serverToClient.write(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { isError: true, content: [{ type: "text", text: "Text not found" }] }
              }) + "\n");
            } else if (toolName === "execute") {
              serverToClient.write(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: "Unknown command" }
              }) + "\n");
            } else if (toolName === "render_page") {
              return;
            } else {
              serverToClient.write(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { content: [{ type: "text", text: JSON.stringify({ ok: true, name: toolName, args: msg.params.arguments }) }] }
              }) + "\n");
            }
          }
        }
      });

      const init = await client.initialize();
      assert.strictEqual(init.serverInfo.version, "0.19.1");
      assert.ok(sent.some((m) => m.method === "notifications/initialized" && m.id === undefined));

      const caps = await client.checkCapabilities({ strict: true });
      assert.strictEqual(caps.ok, true);
      assert.strictEqual(notifications.length, 1);
      assert.strictEqual(notifications[0].method, "notifications/progress");

      const inspected = await client.inspectDocument();
      assert.strictEqual(inspected.json.title, "Bab I — Pengantar — Café — 日本語");

      const typed = await client.typeText("Hello", { paragraphs: true, doc: 2 });
      assert.deepStrictEqual(typed.json.args, { text: "Hello", paragraphs: true, doc: 2 });

      await assert.rejects(
        () => client.selectText("missing"),
        (err) => err.code === "WORDCRAFT_TOOL_ERROR" && /Text not found/.test(err.message)
      );
      const allowedErr = await client.selectText("missing", { allowError: true });
      assert.strictEqual(allowedErr.isError, true);
      assert.strictEqual(allowedErr.text, "Text not found");

      await assert.rejects(
        () => client.execute("bad.cmd"),
        (err) => err.code === "WORDCRAFT_RPC_ERROR" && /Unknown command/.test(err.message)
      );

      await assert.rejects(
        () => client.renderPage({ timeoutMs: 50 }),
        (err) => err.code === "ETIMEDOUT"
      );

      serverStderr.write("bridge diagnostic line\n");
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(client.getStderr().includes("bridge diagnostic line"));

      await client.close();
      await client.close();
      assert.strictEqual(client.isClosed(), true);
      await assert.rejects(() => client.listDocuments(), (err) => err.code === "WORDCRAFT_CLOSED");
    });

    await check("in-memory MCP client rejects pending requests on EOF and oversized lines", async () => {
      const c2s = new PassThrough();
      const s2c = new PassThrough();
      const errStream = new PassThrough();
      const client = wc.createMcpClient({ stdin: c2s, stdout: s2c, stderr: errStream });
      errStream.write("fatal backend error\n");
      const req = client.request("tools/list", {});
      s2c.end();
      await assert.rejects(() => req, (err) => err.code === "WORDCRAFT_EOF" && /fatal backend error/.test(err.message));

      const c2s2 = new PassThrough();
      const s2c2 = new PassThrough();
      const smallClient = wc.createMcpClient({ stdin: c2s2, stdout: s2c2, maxLineBytes: 64 });
      const req2 = smallClient.request("tools/list", {});
      s2c2.write("x".repeat(200));
      await assert.rejects(() => req2, (err) => err.code === "WORDCRAFT_LINE_TOO_LARGE");
      await smallClient.close();
    });

    await check("startWordcraftSession launches app, retries readiness until connected, and cleans up both processes", async () => {
      const mcpScript = createFakeMcpServerScript(tmpDir);
      const appScript = createFakeAppScript(tmpDir);
      const spawned = [];
      const customSpawn = (bin, args, opts) => {
        spawned.push({ bin, args });
        if (bin === "fake-wc-app") {
          return spawn(process.execPath, [appScript, ...args], opts);
        }
        if (bin === "fake-wc-cli") {
          return spawn(process.execPath, [mcpScript, ...args], {
            ...opts,
            env: Object.assign({}, opts.env, { FAKE_WC_VERSION: "0.19.1", FAKE_WC_FAIL_READY: "2" })
          });
        }
        throw new Error("Unexpected binary: " + bin);
      };

      const signalTarget = new EventEmitter();
      const session = await wc.startWordcraftSession({
        appBin: "fake-wc-app",
        cliBin: "fake-wc-cli",
        filePath: "/tmp/staged-r1.docx",
        skipInstallCheck: true,
        spawnFn: customSpawn,
        pollIntervalMs: 15,
        connectTimeoutMs: 5000,
        registerSignals: true,
        signalTarget
      });

      assert.strictEqual(spawned.length, 2);
      assert.deepStrictEqual(spawned[0].args, ["--control", String(session.port), "/tmp/staged-r1.docx"]);
      assert.deepStrictEqual(spawned[1].args, ["mcp", "--connect", "127.0.0.1:" + session.port]);
      assert.strictEqual(session.capabilities.ok, true);
      assert.strictEqual(session.capabilities.serverVersion, "0.19.1");
      assert.strictEqual(signalTarget.listenerCount("SIGINT"), 1);

      const opened = await session.client.openDocument("/tmp/staged-r2.docx");
      assert.strictEqual(opened.json.path, "/tmp/staged-r2.docx");

      await session.close();
      assert.strictEqual(session.isClosed(), true);
      assert.strictEqual(session.client.isClosed(), true);
      assert.strictEqual(session.app.isExited(), true);
      assert.strictEqual(signalTarget.listenerCount("SIGINT"), 0);
      assert.strictEqual(signalTarget.listenerCount("SIGTERM"), 0);
    });

    await check("startWordcraftSession fails fast when app crashes and rolls back on capability failure", async () => {
      const mcpScript = createFakeMcpServerScript(tmpDir);
      const appScript = createFakeAppScript(tmpDir);

      const crashSpawn = (bin, args, opts) => {
        if (bin === "fake-wc-app") {
          return spawn(process.execPath, [appScript, ...args], {
            ...opts,
            env: Object.assign({}, opts.env, { FAKE_APP_CRASH: "1" })
          });
        }
        return spawn(process.execPath, [mcpScript, ...args], {
          ...opts,
          env: Object.assign({}, opts.env, { FAKE_WC_VERSION: "0.19.1", FAKE_WC_FAIL_READY: "99" })
        });
      };

      const startMs = Date.now();
      await assert.rejects(
        () => wc.startWordcraftSession({
          appBin: "fake-wc-app",
          cliBin: "fake-wc-cli",
          skipInstallCheck: true,
          spawnFn: crashSpawn,
          pollIntervalMs: 15,
          connectTimeoutMs: 5000
        }),
        (err) => err.code === "WORDCRAFT_EXITED_EARLY" && /no display available/.test(err.message)
      );
      assert.ok(Date.now() - startMs < 3000, "crashed app must abort readiness loop quickly");

      let launchedAppChild = null;
      const oldServerSpawn = (bin, args, opts) => {
        if (bin === "fake-wc-app") {
          launchedAppChild = spawn(process.execPath, [appScript, ...args], opts);
          return launchedAppChild;
        }
        return spawn(process.execPath, [mcpScript, ...args], {
          ...opts,
          env: Object.assign({}, opts.env, { FAKE_WC_VERSION: "0.17.0" })
        });
      };

      await assert.rejects(
        () => wc.startWordcraftSession({
          appBin: "fake-wc-app",
          cliBin: "fake-wc-cli",
          skipInstallCheck: true,
          spawnFn: oldServerSpawn,
          pollIntervalMs: 15,
          connectTimeoutMs: 5000
        }),
        (err) => err.code === "WORDCRAFT_CAPABILITY_ERROR" && /0\.17\.0/.test(err.message)
      );
      assert.ok(launchedAppChild && (launchedAppChild.exitCode !== null || launchedAppChild.signalCode !== null), "app child must be stopped when capability check fails");
    });

    await check("missing CLI binary during connect produces human-readable error", async () => {
      await assert.rejects(
        () => wc.connectWordcraft({
          cliBin: "nyerast-nonexistent-wordcraft-cli-bin",
          port: 7981
        }),
        (err) => err.code === "WORDCRAFT_NOT_FOUND" && /could not be found on PATH/.test(err.message)
      );

      const client = wc.createMcpClient({
        command: "nyerast-nonexistent-wordcraft-cli-bin",
        args: ["mcp"]
      });
      await assert.rejects(
        () => client.initialize({ timeoutMs: 2000 }),
        (err) => err.code === "WORDCRAFT_NOT_FOUND" && /could not be found on PATH/.test(err.message)
      );
      await client.close();
    });

    console.log("\nAll WordCraft MCP client tests passed! (" + passed + " checks)");
    completed = true;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

let completed = false;
process.on("exit", (code) => {
  if (code === 0 && !completed) {
    console.error("WordCraft client test exited prematurely before completing all checks!");
    process.exitCode = 1;
  }
});

runTests().catch((err) => {
  console.error("WordCraft client test failed:", err);
  process.exit(1);
});
