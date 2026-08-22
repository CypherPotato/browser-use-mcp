const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { after, before, test } = require("node:test");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { removeSentinelContext } = require("../src/sessionRegistry");

const appRoot = path.resolve(__dirname, "..");
const localPort = Number(process.env.BROWSER_MCP_TEST_PORT || 55331);
const mcpPort = Number(process.env.BROWSER_MCP_SENTINEL_PORT || 55332);
const localBaseUrl = `http://127.0.0.1:${localPort}`;
const complexUrl = `${localBaseUrl}/complex`;

let webServer = null;
let electronProcess = null;
let client = null;
let transport = null;
let firstSessionId = null;
let importedSessionId = null;
let secondSessionId = null;

before(async () => {
  webServer = await startTestServer(localPort);
  await removeSentinelContext();
  const host = await startMcpHost(mcpPort, complexUrl);
  electronProcess = host.child;
  ({ client, transport } = await createMcpClient(host.url));
});

after(async () => {
  for (const sessionId of [secondSessionId, importedSessionId, firstSessionId].filter(Boolean)) {
    await callTool("browser_toggle_session", { action: "stop", session_id: sessionId }).catch(() => {});
  }
  await transport?.close().catch(() => {});
  await stopMcpHost(electronProcess);
  webServer?.closeAllConnections?.();
  await new Promise(resolve => webServer?.close(resolve));
});

test("exposes the public MCP browser tools", async () => {
  const result = await client.listTools();
  assert.deepEqual(
    result.tools.map(tool => tool.name).sort(),
    ["browser_get_context", "browser_import_session", "browser_run_actions", "browser_toggle_session"]
  );
});

test("starts a local session and covers snapshot, click, and typing", async () => {
  firstSessionId = await startBrowserSession(complexUrl);

  const snapshot = await runJson(firstSessionId, "return browser.snapshot();");
  assert.match(snapshot.result, /Browser MCP Complex Test/);
  assert.equal(snapshot.postActionSnapshot, undefined);

  const form = await runJson(firstSessionId, `
    const name = document.querySelector("#nameInput");
    let rect = name.getBoundingClientRect();
    await browser.leftClick(rect.left + 8, rect.top + rect.height / 2);
    await browser.type("Ada");
    const notes = document.querySelector("#notesInput");
    rect = notes.getBoundingClientRect();
    await browser.leftClick(rect.left + 8, rect.top + rect.height / 2);
    await browser.type("MCP notes");
    const submit = document.querySelector("#submitButton").getBoundingClientRect();
    await browser.leftClick(submit.left + submit.width / 2, submit.top + submit.height / 2);
    return {
      formResult: document.querySelector("#formResult").textContent
    };
  `);
  assert.equal(form.result.formResult, "Ada|MCP notes");
});

test("imports an extension session into a new agent browser", async () => {
  const imported = await textJson(await callTool("browser_import_session", {
    session: {
      version: 1,
      exportedAt: new Date().toISOString(),
      url: `${localBaseUrl}/session-a`,
      localStorage: { localKey: "local value" },
      sessionStorage: { sessionKey: "session value" },
      jsCookies: "extensionCookie=synced",
      cookies: [{
        domain: "127.0.0.1",
        hostOnly: true,
        httpOnly: false,
        name: "extensionCookie",
        path: "/",
        sameSite: "lax",
        secure: false,
        session: true,
        value: "synced"
      }]
    }
  }));
  assert.equal(imported.action, "imported");
  assert.equal(imported.cookies, 1);
  importedSessionId = imported.session_id;

  const state = await runJson(importedSessionId, `
    return {
      cookie: document.cookie,
      local: localStorage.getItem("localKey"),
      session: sessionStorage.getItem("sessionKey")
    };
  `);
  assert.match(state.result.cookie, /extensionCookie=synced/);
  assert.equal(state.result.local, "local value");
  assert.equal(state.result.session, "session value");

  await callTool("browser_toggle_session", { action: "stop", session_id: importedSessionId });
  importedSessionId = null;
});

test("covers hover, right click, and left/right drag actions", async () => {
  const pointer = await runJson(firstSessionId, `
    let rect = document.querySelector("#hoverBox").getBoundingClientRect();
    await browser.hover(rect.left + rect.width / 2, rect.top + rect.height / 2);
    rect = document.querySelector("#rightBox").getBoundingClientRect();
    await browser.rightClick(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const drag = document.querySelector("#dragTarget").getBoundingClientRect();
    const drop = document.querySelector("#dropZone").getBoundingClientRect();
    await browser.drag(drag.left + drag.width / 2, drag.top + drag.height / 2, drop.left + drop.width / 2, drop.top + drop.height / 2, 180);
    return {
      hover: document.querySelector("#hoverBox").classList.contains("hovered"),
      rightClick: document.querySelector("#rightBox").classList.contains("contexted"),
      drop: document.querySelector("#dropZone").classList.contains("dropped")
    };
  `);
  assert.equal(pointer.result.hover, true);
  assert.equal(pointer.result.rightClick, true);
  assert.equal(pointer.result.drop, true);

  const rightDrag = await runJson(firstSessionId, "return await browser.drag(20, 20, 40, 40, 10, false);");
  assert.equal(rightDrag.result.ok, true);
});

test("covers scrolling, sleep, and contenteditable typing", async () => {
  const scrollAndEdit = await runJson(firstSessionId, `
    const scrollBox = document.querySelector("#scrollBox").getBoundingClientRect();
    browser.scroll(scrollBox.left + 20, scrollBox.top + 20, 260);
    await browser.sleep(80);
    document.querySelector("#editable").focus();
    await browser.type("Rich text");
    return {
      scroll: document.querySelector("#scrollBox").scrollTop > 100,
      editableResult: document.querySelector("#editableResult").textContent
    };
  `);
  assert.equal(scrollAndEdit.result.scroll, true);
  assert.equal(scrollAndEdit.result.editableResult, "Rich text");
});

test("covers screenshots, console logs, and network inspection", async () => {
  const screenshot = await callTool("browser_run_actions", {
    session_id: firstSessionId,
    code: "return await browser.screenshot();"
  });
  assert.equal(screenshot.isError, undefined, screenshot.content[0]?.text);
  assert.equal(screenshot.content[1].type, "image");
  assert.equal(screenshot.content[1].mimeType, "image/png");
  assert.ok(Buffer.from(screenshot.content[1].data, "base64").subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])));

  const consoleLogs = await runJson(firstSessionId, `
    console.warn("local warning");
    console.error("local error");
    return browser.consoleLogs();
  `);
  assert.ok(consoleLogs.result.some(entry => entry.level === "warn" && entry.text.includes("local warning")));
  assert.ok(consoleLogs.result.some(entry => entry.level === "error" && entry.text.includes("local error")));

  const network = await runJson(firstSessionId, `
    await browser.networkLogs();
    await fetch("${localBaseUrl}/api/echo", { method: "POST", body: "payload" });
    await browser.sleep(300);
    const logs = await browser.networkLogs({ filterMethod: "POST", filterPath: "/api/echo" });
    const detail = await browser.inspectNetworkRequest(logs.requests[0].id);
    return { logs, detail };
  `);
  assert.equal(network.result.logs.count, 1);
  assert.equal(network.result.detail.ok, true);
  assert.equal(network.result.detail.request.postData, "payload");
  assert.match(network.result.detail.body.text, /"ok":true/);
});

test("covers viewport emulation and color scheme controls", async () => {
  const responsive = await runJson(firstSessionId, `
    const emulation = await browser.setEmulation("mobile");
    const viewport = await browser.setViewport(420, 700);
    const color = await browser.setColorScheme("dark");
    await browser.sleep(100);
    return {
      emulation,
      viewport,
      color,
      innerWidth,
      innerHeight,
      dark: matchMedia("(prefers-color-scheme: dark)").matches,
      light: matchMedia("(prefers-color-scheme: light)").matches
    };
  `);
  assert.equal(responsive.result.emulation.emulation, "mobile");
  assert.equal(responsive.result.viewport.viewport.width, 420);
  assert.equal(responsive.result.viewport.viewport.height, 700);
  assert.equal(responsive.result.color.colorScheme, "dark");
  assert.equal(responsive.result.innerWidth, 420);
  assert.equal(responsive.result.innerHeight, 700);
  assert.equal(responsive.result.dark, true);
  assert.equal(responsive.result.light, false);

  const restored = await runJson(firstSessionId, `
    await browser.setColorScheme("default");
    return await browser.setEmulation("none");
  `);
  assert.equal(restored.result.emulation, "none");
  assert.equal(restored.result.colorScheme, "default");
});

test("covers JavaScript dialog accept, prompt, and dismiss actions", async () => {
  const acceptedAlert = await clickAndResolveDialog(firstSessionId, "#alertButton", "browser.setDialog(true)");
  assert.equal(acceptedAlert.result.action, "set");

  const acceptedPrompt = await runJson(firstSessionId, `
    const rect = document.querySelector("#promptButton").getBoundingClientRect();
    await browser.leftClick(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return "opened";
  `);
  assert.equal(acceptedPrompt.result.pendingDialog.type, "prompt");
  const promptResult = await runJson(firstSessionId, "return await browser.setDialog('typed prompt');");
  assert.equal(promptResult.result.action, "set");

  const dismissedConfirm = await clickAndResolveDialog(firstSessionId, "#confirmButton", "browser.dismissDialog()");
  assert.equal(dismissedConfirm.result.action, "dismiss");
});

test("covers online navigation and timeout recovery", async () => {
  const online = await runJson(firstSessionId, `
    await browser.navigate("https://example.com/");
    return "navigation scheduled";
  `, 20000);
  assert.match(online.postActionSnapshot, /Example Domain/);

  const timeout = await runJson(firstSessionId, "await browser.sleep(1000); return 'late';", 150);
  assert.equal(timeout.result.timedOut, true);
  assert.equal(timeout.result.recovered, true);
});

test("requires explicit session selection and isolates multiple sessions", async () => {
  await runJson(firstSessionId, `await browser.navigate("${localBaseUrl}/session-a"); return "ok";`);
  secondSessionId = await startBrowserSession(`${localBaseUrl}/session-b`);

  const ambiguous = await callTool("browser_run_actions", { code: "return location.href;" });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0].text, /Multiple browser sessions are active/);

  const first = await runJson(firstSessionId, "return document.body.dataset.sessionName;");
  const second = await runJson(secondSessionId, "return document.body.dataset.sessionName;");
  assert.equal(first.result, "A");
  assert.equal(second.result, "B");

  const context = await textJson(await callTool("browser_get_context", {}));
  const ids = context.sessions
    .filter(session => session.url === `${localBaseUrl}/session-a` || session.url === `${localBaseUrl}/session-b`)
    .map(session => session.session_id)
    .sort((a, b) => a - b);
  assert.deepEqual(ids, [firstSessionId, secondSessionId].sort((a, b) => a - b));
});

async function clickAndResolveDialog(sessionId, selector, resolverCode) {
  const opened = await runJson(sessionId, `
    const target = document.querySelector("${selector}");
    target.scrollIntoView({ block: "center", inline: "center" });
    await browser.sleep(50);
    const rect = target.getBoundingClientRect();
    await browser.leftClick(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return "opened";
  `);
  assert.ok(opened.result.pendingDialog);
  return await runJson(sessionId, `return await ${resolverCode};`);
}

async function startBrowserSession(url) {
  const result = await textJson(await callTool("browser_toggle_session", {
    action: "start",
    start_url: url
  }));
  assert.equal(result.action, "started");
  return result.session_id;
}

async function runJson(sessionId, code, timeoutMs = 8000) {
  return await textJson(await callTool("browser_run_actions", {
    session_id: sessionId,
    code,
    timeout_ms: timeoutMs
  }));
}

async function callTool(name, args) {
  return await client.callTool({ name, arguments: args });
}

async function textJson(result) {
  assert.equal(result.content[0].type, "text");
  return JSON.parse(result.content[0].text);
}

async function createMcpClient(url) {
  const nextClient = new Client({ name: "browser-mcp-actions-test", version: "1.0.0" });
  const nextTransport = new StreamableHTTPClientTransport(new URL(url));
  await nextClient.connect(nextTransport);
  return { client: nextClient, transport: nextTransport };
}

function startTestServer(port) {
  const complexHtml = fs.readFileSync(path.join(__dirname, "browser-mcp-complex.html"), "utf8");
  const server = http.createServer((request, response) => {
    if (request.url === "/complex") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(complexHtml);
      return;
    }

    if (request.url === "/session-a" || request.url === "/session-b") {
      const name = request.url.endsWith("a") ? "A" : "B";
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><title>Session ${name}</title><body data-session-name="${name}"><h1>Session ${name}</h1></body>`);
      return;
    }

    if (request.url === "/api/echo") {
      let body = "";
      request.on("data", chunk => {
        body += chunk.toString("utf8");
      });
      request.on("end", () => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ ok: true, method: request.method, body }));
      });
      return;
    }

    response.writeHead(404, { "Content-Type": "text/plain" });
    response.end("Not found");
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

function startMcpHost(port, startUrl) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-mcp-actions-test-"));
  const env = {
    ...process.env,
    BROWSER_MCP_SENTINEL_PORT: String(port)
  };
  delete env.ELECTRON_RUN_AS_NODE;

  const child = spawn(process.execPath, [
    path.join(appRoot, "src", "main.js"),
    "--mcp-http",
    "--data-dir",
    dataDir,
    "--url",
    startUrl,
    "--sentinel-port",
    String(port)
  ], {
    cwd: appRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });

  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Browser MCP HTTP host did not start on port ${port}. Output:\n${output}`));
    }, 20000);
    const finish = callback => value => {
      clearTimeout(timer);
      child.off("exit", onExit);
      callback(value);
    };
    const onData = chunk => {
      output += chunk.toString("utf8");
      const matches = [...output.matchAll(/Browser MCP HTTP sentinel listening at (http:\/\/127\.0\.0\.1:\d+\/mcp)/g)];
      const match = matches.at(-1);
      if (match?.[1] === `http://127.0.0.1:${port}/mcp`) {
        finish(resolve)({ child, url: match[1] });
      }
    };
    const onExit = code => {
      finish(reject)(new Error(`Browser MCP HTTP host exited before startup with code ${code}. Output:\n${output}`));
    };

    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", onExit);
  });
}

function stopMcpHost(child) {
  if (!child || child.exitCode !== null) {
    return Promise.resolve();
  }

  return new Promise(resolve => {
    const timer = setTimeout(resolve, 5000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill();
  });
}
