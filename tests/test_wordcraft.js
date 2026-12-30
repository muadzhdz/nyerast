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
    'if (process.env.FAKE_WC_EXIT_CODE) {',
    '  const code = Number(process.env.FAKE_WC_EXIT_CODE);',
    '  if (process.env.FAKE_WC_CRASH_STDERR) {',
    '    process.stderr.write(process.env.FAKE_WC_CRASH_STDERR, () => process.exit(code));',
    '    return;',
    '  }',
    '  process.exit(code);',
    '}',
    'if (process.env.FAKE_WC_CRASH_STDERR) {',
    '  process.stderr.write(process.env.FAKE_WC_CRASH_STDERR);',
    '}',
    'const serverName = process.env.FAKE_WC_SERVER_NAME !== undefined ? process.env.FAKE_WC_SERVER_NAME : "wordcraft";',
    'const version = process.env.FAKE_WC_VERSION || "0.19.1";',
    'const failReadyCount = Number(process.env.FAKE_WC_FAIL_READY || "0");',
    'const readyErrText = process.env.FAKE_WC_READY_ERR || "WordCraft app at 127.0.0.1:1 is not reachable: Connection refused (os error 111); will retry on each call";',
    'const missingTool = process.env.FAKE_WC_OMIT_TOOL || "";',
    'const hangInit = process.env.FAKE_WC_HANG_INIT === "1";',
    'let readyAttempts = 0;',
    'const allTools = ' + JSON.stringify(wc.KNOWN_TOOLS) + '.filter((name) => name !== missingTool).map((name) => ({ name }));',
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'rl.on("line", (line) => {',
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    '  if (msg.id === undefined) return;',
    '  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");',
    '  if (msg.method === "initialize") {',
    '    if (hangInit) return;',
    '    const serverInfo = { version };',
    '    if (serverName) serverInfo.name = serverName;',
    '    return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo });',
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
    '        return reply({ isError: true, content: [{ type: "text", text: readyErrText }] });',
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
    'const net = require("net");',
    'if (process.env.FAKE_APP_CRASH === "1") {',
    '  process.stderr.write("fatal: no display available\\n");',
    '  process.exit(1);',
    '}',
    'const args = process.argv.slice(2);',
    'const ctrlIdx = args.indexOf("--control");',
    'const port = ctrlIdx !== -1 ? Number(args[ctrlIdx + 1]) : 0;',
    'const delayMs = Number(process.env.FAKE_APP_DELAY_LISTEN_MS || "0");',
    'const noListen = process.env.FAKE_APP_NO_LISTEN === "1";',
    'const ignoreSigterm = process.env.FAKE_APP_IGNORE_SIGTERM === "1";',
    'let server = null;',
    'const startListen = () => {',
    '  if (noListen || !port) {',
    '    process.stdout.write("app running without listener\\n");',
    '    return;',
    '  }',
    '  server = net.createServer((sock) => sock.end());',
    '  server.listen(port, "127.0.0.1", () => {',
    '    process.stdout.write("control server listening " + args.join(" ") + "\\n");',
    '  });',
    '};',
    'if (delayMs > 0) setTimeout(startListen, delayMs);',
    'else startListen();',
    'const timer = setInterval(() => {}, 10000);',
    'const stop = () => {',
    '  clearInterval(timer);',
    '  if (server) server.close(() => process.exit(0));',
    '  else process.exit(0);',
    '};',
    'if (ignoreSigterm) {',
    '  process.on("SIGTERM", () => {});',
    '} else {',
    '  process.on("SIGTERM", stop);',
    '}',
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

      let forwardedEnv = null;
      const customEnv = { PATH: "/custom/wc/bin", WORDCRAFT_TEST: "1" };
      const envProbe = wc.probeBinaryVersion("wordcraft", {
        env: customEnv,
        execFn: (bin, args, opts) => {
          forwardedEnv = opts.env;
          return { status: 0, stdout: "wordcraft 0.19.1\n", stderr: "" };
        }
      });
      assert.strictEqual(envProbe.found, true);
      assert.strictEqual(forwardedEnv, customEnv, "probeBinaryVersion must forward options.env to exec");

      const timedOutProbe = wc.probeBinaryVersion("wordcraft", {
        timeoutMs: 250,
        execFn: () => ({ error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) })
      });
      assert.strictEqual(timedOutProbe.found, true, "ETIMEDOUT must not be misclassified as missing binary");
      assert.strictEqual(timedOutProbe.errorCode, "ETIMEDOUT");
      assert.match(timedOutProbe.errorMessage, /timed out/i);

      const eaccesProbe = wc.probeBinaryVersion("wordcraft", {
        execFn: () => ({ error: Object.assign(new Error("spawn EACCES"), { code: "EACCES" }) })
      });
      assert.strictEqual(eaccesProbe.found, true, "EACCES must not be misclassified as missing binary");
      assert.strictEqual(eaccesProbe.errorCode, "EACCES");
      assert.match(eaccesProbe.errorMessage, /not executable|EACCES/i);

      const eaccesStatus = wc.checkWordcraftInstallation({
        execFn: (bin) => bin === "wordcraft"
          ? { error: Object.assign(new Error("permission denied"), { code: "EACCES" }) }
          : { status: 0, stdout: "wordcraft-cli 0.19.1\n", stderr: "" }
      });
      assert.strictEqual(eaccesStatus.ok, false);
      assert.deepStrictEqual(eaccesStatus.missing, []);
      assert.throws(
        () => wc.assertWordcraftInstalled({
          execFn: (bin) => bin === "wordcraft"
            ? { error: Object.assign(new Error("permission denied"), { code: "EACCES" }) }
            : { status: 0, stdout: "wordcraft-cli 0.19.1\n", stderr: "" }
        }),
        (err) => err.code === "WORDCRAFT_PROBE_ERROR" && err.causeCode === "EACCES" && !/Upgrade WordCraft/.test(err.message)
      );
      assert.throws(
        () => wc.assertWordcraftInstalled({
          execFn: () => ({ error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) })
        }),
        (err) => err.code === "ETIMEDOUT" && !/could not be found on PATH/.test(err.message)
      );
    });

    await check("port, host, launch args, and connect args enforce loopback safety, absolute filePath, and host consistency (B-10)", async () => {
      assert.strictEqual(wc.validatePort(7981), 7981);
      for (const badPort of [0, -1, 65536, 1.5, "abc", null]) {
        assert.throws(() => wc.validatePort(badPort), (err) => err.code === "INVALID_PORT");
      }
      assert.strictEqual(wc.validateConnectHost("127.0.0.1"), "127.0.0.1");
      assert.strictEqual(wc.validateConnectHost("localhost"), "localhost");
      assert.strictEqual(wc.validateConnectHost("::1"), "::1");
      assert.throws(() => wc.validateConnectHost("0.0.0.0"), (err) => err.code === "NON_LOOPBACK_HOST");
      assert.throws(() => wc.validateConnectHost("192.168.1.10"), (err) => err.code === "NON_LOOPBACK_HOST");
      assert.strictEqual(wc.validateLaunchHost("127.0.0.1"), "127.0.0.1");
      assert.strictEqual(wc.validateLaunchHost("localhost"), "127.0.0.1");
      assert.throws(() => wc.validateLaunchHost("::1"), (err) => err.code === "INVALID_HOST");
      assert.throws(() => wc.validateLaunchHost("192.168.1.10"), (err) => err.code === "NON_LOOPBACK_HOST");
      await assert.rejects(
        () => wc.launchWordcraft({ host: "192.168.1.10", allowRemoteHost: true, skipInstallCheck: true }),
        (err) => err.code === "NON_LOOPBACK_HOST"
      );
      await assert.rejects(
        () => wc.launchWordcraft({ host: "::1", skipInstallCheck: true }),
        (err) => err.code === "INVALID_HOST"
      );
      assert.deepStrictEqual(
        wc.buildAppLaunchArgs({ port: 7981, filePath: "/tmp/doc.docx" }),
        ["--control", "7981", path.resolve("/tmp/doc.docx")]
      );
      const flagInjectedArgs = wc.buildAppLaunchArgs({ port: 7981, filePath: "--sample", cwd: tmpDir });
      assert.strictEqual(flagInjectedArgs[2], path.resolve(tmpDir, "--sample"));
      assert.strictEqual(path.isAbsolute(flagInjectedArgs[2]), true);
      assert.strictEqual(flagInjectedArgs[2].startsWith("-"), false);
      const dashFileArgs = wc.buildAppLaunchArgs({ port: 7981, filePath: "-draft.docx", cwd: tmpDir });
      assert.strictEqual(dashFileArgs[2], path.resolve(tmpDir, "-draft.docx"));
      assert.strictEqual(dashFileArgs[2].startsWith("-"), false);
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

    await check("capability evaluation validates server identity (S-02) and discovers all 18 real tools (S-04)", () => {
      assert.strictEqual(wc.KNOWN_TOOLS.length, 18);
      for (const expectedTool of ["insert_table", "new_document", "get_text", "parity", "screenshot", "click", "key", "ui_inspect"]) {
        assert.ok(wc.KNOWN_TOOLS.includes(expectedTool), "KNOWN_TOOLS must include " + expectedTool);
      }
      const initOk = { protocolVersion: "2025-06-18", serverInfo: { name: "wordcraft", version: "0.19.1" } };
      const full = wc.evaluateCapabilities(initOk, { tools: wc.KNOWN_TOOLS.concat(["future_tool"]).map((name) => ({ name })) });
      assert.strictEqual(full.ok, true);
      assert.strictEqual(full.serverIdentityValid, true);
      assert.strictEqual(full.supportsGranularPatch, true);
      assert.strictEqual(full.supportsRender, true);
      assert.strictEqual(full.supportsSave, true);
      assert.strictEqual(full.supportsNewDocument, true);
      assert.strictEqual(full.supportsGetText, true);
      assert.strictEqual(full.supportsInsertTable, true);
      assert.strictEqual(full.supportsUiAutomation, true);
      assert.deepStrictEqual(full.unknownTools, ["future_tool"]);

      const reloadOnly = wc.evaluateCapabilities(initOk, ["open_document", "list_documents", "execute"]);
      assert.strictEqual(reloadOnly.ok, true);
      assert.strictEqual(reloadOnly.supportsGranularPatch, false);
      assert.strictEqual(reloadOnly.supportsRender, false);
      assert.strictEqual(reloadOnly.supportsUiAutomation, false);
      assert.strictEqual(reloadOnly.supportsGetText, false);

      const missingReq = wc.evaluateCapabilities(initOk, ["list_documents", "execute"]);
      assert.strictEqual(missingReq.ok, false);
      assert.deepStrictEqual(missingReq.missingRequiredTools, ["open_document"]);

      const oldServer = wc.evaluateCapabilities(
        { protocolVersion: "2025-06-18", serverInfo: { name: "wordcraft", version: "0.18.4" } },
        wc.KNOWN_TOOLS
      );
      assert.strictEqual(oldServer.ok, false);
      assert.strictEqual(oldServer.versionSupported, false);
      assert.strictEqual(oldServer.serverIdentityValid, true);

      const wrongIdentity = wc.evaluateCapabilities(
        { protocolVersion: "2025-06-18", serverInfo: { name: "some-other-mcp", version: "1.2.0" } },
        wc.KNOWN_TOOLS
      );
      assert.strictEqual(wrongIdentity.ok, false);
      assert.strictEqual(wrongIdentity.serverIdentityValid, false);

      const missingIdentity = wc.evaluateCapabilities(
        { protocolVersion: "2025-06-18", serverInfo: { version: "0.19.1" } },
        wc.KNOWN_TOOLS
      );
      assert.strictEqual(missingIdentity.ok, false);
      assert.strictEqual(missingIdentity.serverIdentityValid, false);

      assert.strictEqual(wc.isTransientConnectError("No connection could be made because the target machine actively refused it. (os error 10061)"), true);
      assert.strictEqual(wc.isTransientConnectError("WSAECONNREFUSED"), true);
      assert.strictEqual(wc.isTransientConnectError("The system cannot find the file specified. (os error 2)"), true);
      assert.strictEqual(wc.isTransientConnectError("An existing connection was forcibly closed (os error 10054)"), true);
      assert.strictEqual(wc.isTransientConnectError("Permission denied: invalid password"), false);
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

    await check("in-memory MCP client handles server-to-client requests without hijacking pending ids (B-06)", async () => {
      const c2s = new PassThrough();
      const s2c = new PassThrough();
      const receivedFromClient = [];
      let buf = "";
      c2s.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop();
        for (const line of lines) {
          if (line.trim()) receivedFromClient.push(JSON.parse(line));
        }
      });

      const client = wc.createMcpClient({ stdin: c2s, stdout: s2c, timeoutMs: 1000 });
      const pendingInit = client.request("initialize", {});
      await new Promise((r) => setTimeout(r, 10));
      assert.strictEqual(receivedFromClient[0].id, 1);

      s2c.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");
      s2c.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "roots/list" }) + "\n");
      s2c.write(JSON.stringify({ jsonrpc: "2.0", id: 1 }) + "\n");
      s2c.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "", result: { hijacked: true } }) + "\n");
      await new Promise((r) => setTimeout(r, 15));

      const pingReply = receivedFromClient.find((m) => m.id === 1 && m.result && m.method === undefined);
      const unknownReply = receivedFromClient.find((m) => m.id === 1 && m.error && m.error.code === -32601);
      assert.deepStrictEqual(pingReply, { jsonrpc: "2.0", id: 1, result: {} });
      assert.ok(unknownReply && /Method not found: roots\/list/.test(unknownReply.error.message));

      s2c.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { realInit: true } }) + "\n");
      const res = await pendingInit;
      assert.deepStrictEqual(res, { realInit: true });
      await client.close();
    });

    await check("in-memory MCP client rejects pending requests on EOF and oversized lines including post-loop tail (B-07)", async () => {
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
      assert.strictEqual(s2c2.destroyed, true, "stdout must be destroyed on line-too-large");
      assert.strictEqual(c2s2.destroyed, true, "stdin must be destroyed on line-too-large");
      await smallClient.close();

      const floodScript = path.join(tmpDir, "flood-mcp.js");
      fs.writeFileSync(
        floodScript,
        '"use strict";\n' +
        'process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/ready" }) + "\\n" + "z".repeat(256));\n' +
        'setInterval(() => {}, 10000);\n',
        "utf8"
      );
      const notifications = [];
      const floodClient = wc.createMcpClient({
        command: process.execPath,
        args: [floodScript],
        maxLineBytes: 64,
        onNotification: (msg) => notifications.push(msg)
      });
      const req3 = floodClient.request("tools/list", {});
      await assert.rejects(() => req3, (err) => err.code === "WORDCRAFT_LINE_TOO_LARGE");
      assert.strictEqual(notifications.length, 1);
      await floodClient.close();
      assert.ok(floodClient.child.exitCode !== null || floodClient.child.signalCode !== null, "runaway child must be terminated on post-loop line overflow");
    });

    await check("MCP client termination race preserves child.error > child.close > stdout.end with stderr tail and exit code (B-05)", async () => {
      const makeFakeChild = () => {
        const fake = new EventEmitter();
        fake.stdin = new PassThrough();
        fake.stdout = new PassThrough();
        fake.stderr = new PassThrough();
        fake.exitCode = null;
        fake.signalCode = null;
        fake.kill = () => true;
        return fake;
      };

      const enoentChild = makeFakeChild();
      const enoentCloses = [];
      const enoentClient = wc.createMcpClient({
        child: enoentChild,
        stdin: enoentChild.stdin,
        stdout: enoentChild.stdout,
        stderr: enoentChild.stderr,
        command: "wordcraft-cli",
        terminationGraceMs: 200,
        onClose: (err) => enoentCloses.push(err)
      });
      const p1 = enoentClient.request("initialize", {});
      enoentChild.stdout.end();
      enoentChild.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      setTimeout(() => {
        enoentChild.emit("error", Object.assign(new Error("spawn wordcraft-cli ENOENT"), { code: "ENOENT" }));
        enoentChild.emit("close", 1, null);
      }, 15);
      await assert.rejects(
        () => p1,
        (err) => err.code === "WORDCRAFT_NOT_FOUND" && /could not be found on PATH/.test(err.message)
      );
      await enoentClient.close();
      assert.strictEqual(enoentCloses.length, 1, "child.error followed by close must only fire onClose once");

      const crashChild = makeFakeChild();
      const crashClient = wc.createMcpClient({
        child: crashChild,
        stdin: crashChild.stdin,
        stdout: crashChild.stdout,
        stderr: crashChild.stderr,
        terminationGraceMs: 200
      });
      const p2 = crashClient.request("initialize", {});
      crashChild.stdout.end();
      crashChild.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      setTimeout(() => {
        crashChild.stderr.write("fatal: control key mismatch\n");
        crashChild.exitCode = 42;
        crashChild.emit("close", 42, null);
      }, 15);
      await assert.rejects(
        () => p2,
        (err) => err.code === "WORDCRAFT_PROCESS_EXITED" && err.exitCode === 42 && /exit code 42/.test(err.message) && /control key mismatch/.test(err.message)
      );
      await crashClient.close();

      const exitOnlyChild = makeFakeChild();
      const exitOnlyCloses = [];
      const exitOnlyClient = wc.createMcpClient({
        child: exitOnlyChild,
        stdin: exitOnlyChild.stdin,
        stdout: exitOnlyChild.stdout,
        stderr: exitOnlyChild.stderr,
        terminationGraceMs: 60,
        onClose: (err) => exitOnlyCloses.push(err)
      });
      const pExitOnly = exitOnlyClient.request("initialize", {}, { timeoutMs: 2000 });
      exitOnlyChild.stderr.write("boom right before exit\n");
      exitOnlyChild.exitCode = 17;
      exitOnlyChild.emit("exit", 17, null);
      setTimeout(() => {
        exitOnlyChild.stderr.write("trailing stderr line\n");
      }, 10);
      await assert.rejects(
        () => pExitOnly,
        (err) =>
          err.code === "WORDCRAFT_PROCESS_EXITED" &&
          err.exitCode === 17 &&
          /exit code 17/.test(err.message) &&
          /boom right before exit/.test(err.message) &&
          /trailing stderr line/.test(err.message) &&
          /boom right before exit/.test(err.stderr) &&
          /trailing stderr line/.test(err.stderr)
      );
      exitOnlyChild.emit("close", 17, null);
      await exitOnlyClient.close();
      assert.strictEqual(exitOnlyCloses.length, 1, "exit without close followed by late close must not double-fire onClose");

      const exitThenCloseChild = makeFakeChild();
      const exitThenCloseEvents = [];
      const exitThenCloseClient = wc.createMcpClient({
        child: exitThenCloseChild,
        stdin: exitThenCloseChild.stdin,
        stdout: exitThenCloseChild.stdout,
        stderr: exitThenCloseChild.stderr,
        terminationGraceMs: 200,
        onClose: (err) => exitThenCloseEvents.push(err)
      });
      const pExitThenClose = exitThenCloseClient.request("initialize", {}, { timeoutMs: 2000 });
      exitThenCloseChild.stderr.write("stderr before exit\n");
      exitThenCloseChild.exitCode = 23;
      exitThenCloseChild.emit("exit", 23, null);
      setTimeout(() => {
        exitThenCloseChild.stderr.write("stderr before close\n");
        exitThenCloseChild.emit("close", 23, null);
      }, 10);
      await assert.rejects(
        () => pExitThenClose,
        (err) =>
          err.code === "WORDCRAFT_PROCESS_EXITED" &&
          err.exitCode === 23 &&
          /stderr before exit/.test(err.message) &&
          /stderr before close/.test(err.message)
      );
      await new Promise((r) => setTimeout(r, 80));
      await exitThenCloseClient.close();
      assert.strictEqual(exitThenCloseEvents.length, 1, "exit followed by close must not double-fire onClose");

      const signalExitChild = makeFakeChild();
      const signalExitClient = wc.createMcpClient({
        child: signalExitChild,
        stdin: signalExitChild.stdin,
        stdout: signalExitChild.stdout,
        stderr: signalExitChild.stderr,
        terminationGraceMs: 40
      });
      const pSignalExit = signalExitClient.request("initialize", {}, { timeoutMs: 2000 });
      signalExitChild.signalCode = "SIGKILL";
      signalExitChild.emit("exit", null, "SIGKILL");
      await assert.rejects(
        () => pSignalExit,
        (err) => err.code === "WORDCRAFT_PROCESS_EXITED" && err.exitCode === null && err.exitSignal === "SIGKILL" && /signal SIGKILL/.test(err.message)
      );
      await signalExitClient.close();

      const normalCloseChild = makeFakeChild();
      const normalCloseEvents = [];
      normalCloseChild.kill = () => {
        setTimeout(() => {
          normalCloseChild.exitCode = 0;
          normalCloseChild.emit("exit", 0, null);
          setTimeout(() => {
            normalCloseChild.emit("close", 0, null);
          }, 10);
        }, 5);
        return true;
      };
      const normalCloseClient = wc.createMcpClient({
        child: normalCloseChild,
        stdin: normalCloseChild.stdin,
        stdout: normalCloseChild.stdout,
        stderr: normalCloseChild.stderr,
        terminationGraceMs: 80,
        onClose: (err) => normalCloseEvents.push(err)
      });
      await normalCloseClient.close();
      await new Promise((r) => setTimeout(r, 40));
      await normalCloseClient.close();
      assert.strictEqual(normalCloseClient.isClosed(), true);
      assert.deepStrictEqual(normalCloseEvents, [null], "normal close() must resolve cleanly and invoke onClose(null) once");

      const mcpScript = createFakeMcpServerScript(tmpDir);
      const realCrashClient = wc.createMcpClient({
        command: process.execPath,
        args: [mcpScript],
        env: Object.assign({}, process.env, { FAKE_WC_EXIT_CODE: "17", FAKE_WC_CRASH_STDERR: "real child boom\n" }),
        terminationGraceMs: 200
      });
      await assert.rejects(
        () => realCrashClient.initialize({ timeoutMs: 2000 }),
        (err) => err.code === "WORDCRAFT_PROCESS_EXITED" && err.exitCode === 17 && /real child boom/.test(err.message)
      );
      await realCrashClient.close();

      const hangAfterEofScript = path.join(tmpDir, "eof-hang.js");
      fs.writeFileSync(
        hangAfterEofScript,
        '"use strict";\nprocess.stderr.write("closing stdout early\\n");\nsetInterval(() => {}, 10000);\n',
        "utf8"
      );
      const eofHangChild = spawn(process.execPath, [hangAfterEofScript], {
        stdio: ["pipe", "ignore", "pipe"],
        windowsHide: true
      });
      const eofHangStdout = new PassThrough();
      const eofHangClient = wc.createMcpClient({
        child: eofHangChild,
        stdin: eofHangChild.stdin,
        stdout: eofHangStdout,
        stderr: eofHangChild.stderr,
        terminationGraceMs: 80
      });
      eofHangChild.stderr.once("data", () => {
        eofHangStdout.end();
      });
      await assert.rejects(
        () => eofHangClient.initialize({ timeoutMs: 2000 }),
        (err) => err.code === "WORDCRAFT_EOF" && /closing stdout early/.test(err.message)
      );
      await eofHangClient.close();
      assert.ok(eofHangClient.child.exitCode !== null || eofHangClient.child.signalCode !== null, "child hanging after stdout EOF must be terminated");

      if (process.platform !== "win32") {
        const posixHangAfterEofScript = path.join(tmpDir, "eof-hang-posix.js");
        fs.writeFileSync(
          posixHangAfterEofScript,
          '"use strict";\nprocess.stderr.write("closing stdout early\\n");\nprocess.stdout.end();\nsetInterval(() => {}, 10000);\n',
          "utf8"
        );
        const posixEofHangClient = wc.createMcpClient({
          command: process.execPath,
          args: [posixHangAfterEofScript],
          terminationGraceMs: 80
        });
        await assert.rejects(
          () => posixEofHangClient.initialize({ timeoutMs: 2000 }),
          (err) => err.code === "WORDCRAFT_EOF" && /closing stdout early/.test(err.message)
        );
        await posixEofHangClient.close();
        assert.ok(posixEofHangClient.child.exitCode !== null || posixEofHangClient.child.signalCode !== null, "POSIX child hanging after real stdout EOF must be terminated");
      }
    });

    await check("startWordcraftSession waits for TCP listener (B-09), retries Windows 10061, exposes onAppExit, and handles signals cleanly (S-01)", async () => {
      const mcpScript = createFakeMcpServerScript(tmpDir);
      const appScript = createFakeAppScript(tmpDir);
      const spawned = [];
      let appChild = null;
      const customSpawn = (bin, args, opts) => {
        spawned.push({ bin, args });
        if (bin === "fake-wc-app") {
          appChild = spawn(process.execPath, [appScript, ...args], {
            ...opts,
            env: Object.assign({}, opts.env, { FAKE_APP_DELAY_LISTEN_MS: "80" })
          });
          return appChild;
        }
        if (bin === "fake-wc-cli") {
          return spawn(process.execPath, [mcpScript, ...args], {
            ...opts,
            env: Object.assign({}, opts.env, {
              FAKE_WC_VERSION: "0.19.1",
              FAKE_WC_FAIL_READY: "2",
              FAKE_WC_READY_ERR: "No connection could be made because the target machine actively refused it. (os error 10061)"
            })
          });
        }
        throw new Error("Unexpected binary: " + bin);
      };

      const signalTarget = new EventEmitter();
      const signalExits = [];
      const appExits = [];
      const session = await wc.startWordcraftSession({
        appBin: "fake-wc-app",
        cliBin: "fake-wc-cli",
        filePath: "/tmp/staged-r1.docx",
        skipInstallCheck: true,
        spawnFn: customSpawn,
        pollIntervalMs: 15,
        connectTimeoutMs: 5000,
        registerSignals: true,
        signalTarget,
        exitFn: (code, sig) => signalExits.push({ code, sig }),
        onAppExit: (info) => appExits.push(info)
      });

      assert.strictEqual(spawned.length, 2);
      assert.deepStrictEqual(spawned[0].args, ["--control", String(session.port), path.resolve("/tmp/staged-r1.docx")]);
      assert.deepStrictEqual(spawned[1].args, ["mcp", "--connect", "127.0.0.1:" + session.port]);
      assert.strictEqual(session.capabilities.ok, true);
      assert.strictEqual(session.capabilities.serverIdentityValid, true);
      assert.strictEqual(session.capabilities.serverVersion, "0.19.1");
      assert.strictEqual(session.capabilities.availableTools.length, 18);
      assert.strictEqual(signalTarget.listenerCount("SIGINT"), 1);

      const opened = await session.client.openDocument("/tmp/staged-r2.docx");
      assert.strictEqual(opened.json.path, "/tmp/staged-r2.docx");

      signalTarget.emit("SIGINT");
      const signalDeadline = Date.now() + 3000;
      while ((signalExits.length === 0 || appExits.length === 0 || !session.app.isExited()) && Date.now() < signalDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.strictEqual(session.isClosed(), true);
      assert.strictEqual(session.client.isClosed(), true);
      assert.strictEqual(session.app.isExited(), true);
      assert.strictEqual(signalTarget.listenerCount("SIGINT"), 0);
      assert.strictEqual(signalTarget.listenerCount("SIGTERM"), 0);
      assert.deepStrictEqual(signalExits, [{ code: 130, sig: "SIGINT" }]);
      assert.strictEqual(appExits.length, 1);
      assert.strictEqual(appExits[0].unexpected, false);

      let lateAppExit = null;
      let unexpectedChild = null;
      const unexpectedSession = await wc.startWordcraftSession({
        appBin: "fake-wc-app",
        cliBin: "fake-wc-cli",
        skipInstallCheck: true,
        spawnFn: (bin, args, opts) => {
          if (bin === "fake-wc-app") {
            unexpectedChild = spawn(process.execPath, [appScript, ...args], opts);
            return unexpectedChild;
          }
          return spawn(process.execPath, [mcpScript, ...args], opts);
        },
        pollIntervalMs: 15,
        connectTimeoutMs: 5000
      });
      unexpectedSession.onAppExit((info) => { lateAppExit = info; });
      unexpectedChild.kill();
      const waitDeadline = Date.now() + 2000;
      while (!lateAppExit && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(lateAppExit, "onAppExit hook must fire when WordCraft exits unexpectedly");
      assert.strictEqual(lateAppExit.unexpected, true);
      await unexpectedSession.close();
    });

    await check("startWordcraftSession rejects wrong MCP server identity (S-02) and cleans up stubborn processes on timeout (S-01)", async () => {
      const mcpScript = createFakeMcpServerScript(tmpDir);
      const appScript = createFakeAppScript(tmpDir);

      let identityAppChild = null;
      await assert.rejects(
        () => wc.startWordcraftSession({
          appBin: "fake-wc-app",
          cliBin: "fake-wc-cli",
          skipInstallCheck: true,
          spawnFn: (bin, args, opts) => {
            if (bin === "fake-wc-app") {
              identityAppChild = spawn(process.execPath, [appScript, ...args], opts);
              return identityAppChild;
            }
            return spawn(process.execPath, [mcpScript, ...args], {
              ...opts,
              env: Object.assign({}, opts.env, { FAKE_WC_SERVER_NAME: "not-wordcraft", FAKE_WC_VERSION: "1.0.0" })
            });
          },
          pollIntervalMs: 15,
          connectTimeoutMs: 5000
        }),
        (err) => err.code === "WORDCRAFT_IDENTITY_MISMATCH" && /not-wordcraft/.test(err.message)
      );
      assert.ok(identityAppChild && (identityAppChild.exitCode !== null || identityAppChild.signalCode !== null), "app child must be stopped when identity validation fails");

      let stubbornAppChild = null;
      let hungMcpChild = null;
      await assert.rejects(
        () => wc.startWordcraftSession({
          appBin: "fake-wc-app",
          cliBin: "fake-wc-cli",
          skipInstallCheck: true,
          spawnFn: (bin, args, opts) => {
            if (bin === "fake-wc-app") {
              stubbornAppChild = spawn(process.execPath, [appScript, ...args], {
                ...opts,
                env: Object.assign({}, opts.env, { FAKE_APP_IGNORE_SIGTERM: "1" })
              });
              return stubbornAppChild;
            }
            hungMcpChild = spawn(process.execPath, [mcpScript, ...args], {
              ...opts,
              env: Object.assign({}, opts.env, { FAKE_WC_HANG_INIT: "1" })
            });
            return hungMcpChild;
          },
          pollIntervalMs: 15,
          connectTimeoutMs: 600,
          shutdownTimeoutMs: 1500
        }),
        (err) => err.code === "ETIMEDOUT"
      );
      assert.ok(stubbornAppChild && (stubbornAppChild.exitCode !== null || stubbornAppChild.signalCode !== null), "stubborn app child ignoring SIGTERM must be killed on timeout");
      assert.ok(hungMcpChild && (hungMcpChild.exitCode !== null || hungMcpChild.signalCode !== null), "hung MCP child must be killed on timeout");

      let silentAppChild = null;
      await assert.rejects(
        () => wc.startWordcraftSession({
          appBin: "fake-wc-app",
          cliBin: "fake-wc-cli",
          skipInstallCheck: true,
          spawnFn: (bin, args, opts) => {
            if (bin === "fake-wc-app") {
              silentAppChild = spawn(process.execPath, [appScript, ...args], {
                ...opts,
                env: Object.assign({}, opts.env, { FAKE_APP_NO_LISTEN: "1", FAKE_APP_IGNORE_SIGTERM: "1" })
              });
              return silentAppChild;
            }
            throw new Error("MCP CLI should not spawn when port wait times out");
          },
          pollIntervalMs: 15,
          connectTimeoutMs: 180,
          shutdownTimeoutMs: 500
        }),
        (err) => err.code === "ETIMEDOUT"
      );
      assert.ok(silentAppChild && (silentAppChild.exitCode !== null || silentAppChild.signalCode !== null), "app child must be killed when waitForPortListening times out");

      if (process.platform !== "win32") {
        const cliRunner = path.join(tmpDir, "cli-sigint-runner.js");
        fs.writeFileSync(
          cliRunner,
          [
            '"use strict";',
            'const { spawn } = require("child_process");',
            'const wc = require(' + JSON.stringify(path.join(__dirname, "../lib/wordcraft")) + ');',
            'const appScript = ' + JSON.stringify(appScript) + ';',
            'const mcpScript = ' + JSON.stringify(mcpScript) + ';',
            'setInterval(() => {}, 10000);',
            'wc.startWordcraftSession({',
            '  appBin: "fake-wc-app",',
            '  cliBin: "fake-wc-cli",',
            '  skipInstallCheck: true,',
            '  registerSignals: true,',
            '  pollIntervalMs: 15,',
            '  connectTimeoutMs: 5000,',
            '  spawnFn: (bin, args, opts) => spawn(process.execPath, [bin === "fake-wc-app" ? appScript : mcpScript, ...args], opts)',
            '}).then(() => process.stdout.write("READY\\n")).catch((err) => { console.error(err); process.exit(2); });'
          ].join("\n"),
          "utf8"
        );
        const runner = spawn(process.execPath, [cliRunner], { stdio: ["ignore", "pipe", "pipe"] });
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => { runner.kill("SIGKILL"); reject(new Error("CLI runner did not become ready")); }, 5000);
          runner.stdout.on("data", (d) => {
            if (d.toString("utf8").includes("READY")) {
              clearTimeout(t);
              resolve();
            }
          });
          runner.once("exit", (code) => { clearTimeout(t); reject(new Error("CLI runner exited early: " + code)); });
        });
        const exitCode = await new Promise((resolve, reject) => {
          const t = setTimeout(() => { runner.kill("SIGKILL"); reject(new Error("CLI hung after SIGINT")); }, 3000);
          runner.once("exit", (code) => { clearTimeout(t); resolve(code); });
          runner.kill("SIGINT");
        });
        assert.strictEqual(exitCode, 130, "registerSignals must exit CLI cleanly on SIGINT without hanging");
      }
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

    const cliProbe = wc.probeBinaryVersion(wc.resolveWordcraftBins().cliBin);
    if (cliProbe.found && cliProbe.version && wc.isVersionSupported(cliProbe.version)) {
      await check("real headless wordcraft-cli mcp handshake matches capability and 18-tool contract (S-02, S-04)", async () => {
        // WordCraft >= 0.22 requires both automation roots even for a
        // headless handshake; older releases accept the flags too.
        const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "nyerast-wc-handshake-"));
        const liveClient = wc.createMcpClient({
          command: cliProbe.bin,
          args: ["mcp", "--automation-read-root", rootDir, "--automation-write-root", rootDir],
          timeoutMs: 5000
        });
        try {
          const caps = await liveClient.checkCapabilities({ strict: true, timeoutMs: 5000 });
          assert.strictEqual(caps.ok, true);
          assert.strictEqual(caps.serverIdentityValid, true);
          assert.strictEqual(caps.serverName, "wordcraft");
          assert.ok(caps.availableTools.length >= 18, "expected at least 18 tools, got " + caps.availableTools.length);
          for (const toolName of wc.KNOWN_TOOLS) {
            assert.ok(caps.availableTools.includes(toolName), "real wordcraft-cli missing expected tool " + toolName);
          }
        } finally {
          await liveClient.close();
          fs.rmSync(rootDir, { recursive: true, force: true });
        }
      });
    } else {
      console.log("  - Skipping real wordcraft-cli mcp handshake test (wordcraft-cli >= " + wc.MIN_WORDCRAFT_VERSION + " unavailable)");
    }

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
