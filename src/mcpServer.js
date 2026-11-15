const http = require("node:http");
const { randomUUID } = require("node:crypto");
const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { CallToolRequestSchema, isInitializeRequest, ListToolsRequestSchema } = require("@modelcontextprotocol/sdk/types.js");
const { readAllProcessContexts } = require("./sessionRegistry");

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const tools = [
  {
    name: "browser_toggle_session",
    description: [
      "Starts or stops a real Electron browser session.",
      "Use action=start with start_url to open a page. Use about:blank for an empty page.",
      "Returns process_id, session_id, and title. Use that session_id in browser_run_actions when more than one session exists.",
      "Use action=stop with session_id to close a session. Omitting action toggles only when the local target is unambiguous."
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["start", "stop"],
          description: "Use start to create a browser window or stop to close one."
        },
        session_id: {
          type: "number",
          description: "Session ID returned by browser_toggle_session. Required for stop when multiple sessions are active."
        },
        start_url: {
          type: "string",
          description: "Initial URL for action=start, for example https://example.com or about:blank."
        }
      }
    }
  },
  {
    name: "browser_import_session",
    description: "Opens a new agent browser window and imports a browser-extension session payload into it, including the URL, cookies, localStorage, and sessionStorage. A JavaScript dialog the page opens while it loads is dismissed so the storage can be written; the page is then reloaded, and a dialog it opens again is reported as pendingDialog by the next browser_run_actions call. The import fails if the page keeps opening dialogs.",
    inputSchema: {
      type: "object",
      properties: {
        session: {
          type: "object",
          description: "Session payload exported by the Session Copy browser extension."
        }
      },
      required: ["session"]
    }
  },
  {
    name: "browser_run_actions",
    description: [
      "Runs async JavaScript in the live page. The code is an async function body and receives a browser helper object. The tool waits 500ms after actions and returns a postActionSnapshot of the resulting page state, except when directly returning browser.snapshot().",
      "",
      "Recommended flow:",
      "- Inspect first with: return browser.snapshot(); it lists the accessibility tree with refs such as [ref=e4].",
      "- Act on a target, then read the postActionSnapshot that every non-snapshot call returns.",
      "- Use return when you need a specific result. Returned values must be JSON-serializable.",
      "- Every helper returns a promise: always await it.",
      "- If an action may wait, set timeout_ms. Timed-out page scripts are recovered by reloading the page when possible; a page stuck in a loop has its script terminated first.",
      "",
      "Targets: a snapshot ref (\"@e4\", \"ref=e4\" or \"e4\"), a CSS selector, \"xpath=<expression>\", or a DOM element from the script.",
      "Selectors and refs reach open shadow DOM and iframes, but a selector must match inside a single root (\"#host #inner\" does not cross a shadow boundary). Closed shadow roots are reachable by ref only.",
      "Refs are reassigned by each snapshot and dropped on navigation; a stale ref fails instead of acting on another element.",
      "Pointer helpers also accept viewport CSS pixels (x, y) in place of a target. Input is real browser input: it triggers CSS :hover, focus, and trusted events.",
      "",
      "Navigation: a script stops when the page loads another document. Make the navigating call the last statement and continue in a follow-up tool call; statements after it may not run, and the tool then returns the result of the last helper call, or { navigated: true } when there was none.",
      "",
      "Inspect:",
      "- browser.snapshot({ interactive?, compact?, depth?, selector?, urls?, maxLength? }): page header (URL, title, viewport, pending dialog, console counts) plus the tree.",
      "- browser.get(what, target?, extra?): what is text, html, value, attr (extra = name), styles (extra = property list), box, count (target = selector), url, or title.",
      "- browser.is(state, target): visible, enabled, or checked.",
      "- browser.read(url?, { filter?, outline?, raw?, maxLength? }): page content as Markdown; with a URL it navigates first.",
      "- browser.shadowelements(target?): refs of the elements inside shadow roots, with the root mode.",
      "- browser.screenshot(): returns an MCP image. browser.highlight(target): outlines an element for 3 seconds. browser.inspect(): opens DevTools.",
      "- browser.consoleLogs(): recent console entries, uncaught exceptions, and browser messages. browser.errors({ clear? }): uncaught exceptions only.",
      "",
      "Act:",
      "- browser.click(target, { button?, count?, duration? }), browser.dblclick(target), browser.rightClick(target, duration?), browser.leftClick(target, duration?), browser.hover(target)",
      "- browser.fill(target, text): replaces the value. browser.type(text): types into the focused element. browser.focus(target)",
      "- browser.press(key): for example Enter, Tab, Escape, ArrowDown, Control+a, Shift+Tab.",
      "- browser.keyboard(action, value): type, inserttext, down, or up. browser.mouse(action, ...): move (x, y), down (button?), up (button?), wheel (deltaY, deltaX?).",
      "- browser.select(target, ...values): by value or label; also drives ARIA comboboxes. browser.check(target), browser.uncheck(target)",
      "- browser.drag(from, to, duration?, isLeftClick=true), browser.scroll(target, deltaY, deltaX?)",
      "- browser.find(strategy, value, action?, text?, { name?, exact? }): strategy is role, text, label, placeholder, alt, title, testid, first, last, or nth (\"nth\", index, selector, ...); action is click, dblclick, fill, focus, hover, check, uncheck, or text.",
      "- browser.frame(target | \"main\"): scopes selectors and snapshots to an iframe until it is set back to main or the page navigates.",
      "- browser.upload(target, ...files): target is a file input or the control that opens the chooser. browser.download(target, file?): clicks and waits for the download.",
      "",
      "Wait:",
      "- browser.wait(ms), browser.wait(target, { state?, timeout? }) with state visible, hidden, attached, or detached, or browser.wait({ text | url | load | fn | download, timeout? }). load is load, domcontentloaded, or networkidle; fn is a JavaScript expression evaluated in the page's own world; url accepts * globs.",
      "- browser.sleep(ms)",
      "",
      "Navigate: browser.navigate(url), browser.back(), browser.forward(), browser.reload(), browser.pushstate(url) (same origin)",
      "",
      "Network:",
      "- browser.network(\"route\", url, { body?, status?, headers?, abort?, resourceType? }): mocks (body/status), blocks (abort), or continues the request. headers are response headers for a mock and extra request headers otherwise. url is a substring or a * glob.",
      "- browser.network(\"unroute\", url?), browser.network(\"requests\", { filter?, method?, type?, status?, clear? }), browser.network(\"request\", id), browser.network(\"har\", \"start\" | \"stop\", file?)",
      "- browser.networkLogs({ filterMethod?, filterPath? }), browser.inspectNetworkRequest(id)",
      "",
      "Environment:",
      "- browser.set(what, ...): viewport (width, height), device (mobile, tablet, desktop), geo (latitude, longitude), offline (boolean), headers (object), credentials (username, password), media ({ colorScheme?, reducedMotion? }).",
      "- browser.setEmulation(mode), browser.setViewport(width, height), browser.setColorScheme(scheme)",
      "",
      "State:",
      "- browser.cookies(\"get\", { all?, urls? }), browser.cookies(\"set\", name, value, options?), browser.cookies(\"clear\", { all? })",
      "- browser.storage(\"local\" | \"session\", \"get\" | \"set\" | \"clear\", key?, value?)",
      "- browser.clipboard(\"read\" | \"write\" | \"copy\" | \"paste\", text?): uses the system clipboard.",
      "- browser.state(\"save\" | \"load\" | \"show\" | \"clear\", name), browser.state(\"list\"), browser.state(\"rename\", from, to), browser.state(\"clean\", days?): encrypted cookies and storage.",
      "- browser.auth(\"save\", name, { url, username, password, usernameSelector?, passwordSelector?, submitSelector? }), browser.auth(\"login\" | \"show\" | \"delete\", name), browser.auth(\"list\"): encrypted login profiles; after login a password of 6 to 384 characters is shown as [redacted] in every result, recorded request, and HAR file of every session until the host exits; only the passwords of the most recent logins are kept.",
      "- browser.session(\"current\" | \"list\")",
      "",
      "Dialogs: if a page opens alert/confirm/prompt, the tool returns pendingDialog and session state becomes user_input. Resolve it with browser.setDialog(value) (true, or the prompt text) or browser.dismissDialog(). A dialog opened after the script returned is reported as pendingDialog next to result, and browser_toggle_session returns pendingDialog when the start page opens one while loading.",
      "Confirmation: when the host runs with --confirm-actions, a gated helper is not executed and the tool returns { confirmationRequired, confirmationId }. Run browser.confirm(id) in a follow-up tool call to execute it, or browser.deny(id) to discard it."
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "number",
          description: "Session ID returned by browser_toggle_session. Optional only when exactly one browser session is active."
        },
        code: {
          type: "string",
          description: [
            "Async JavaScript function body executed in the page with a browser helper variable. The MCP response includes result plus a postActionSnapshot captured after 500ms, except for direct browser.snapshot() calls.",
            "Examples:",
            "return browser.snapshot({ interactive: true, compact: true });",
            "await browser.fill('@e3', 'user@example.com'); await browser.press('Enter'); return await browser.get('text', '#result');",
            "await browser.click('button[type=submit]'); await browser.wait({ text: 'Saved' }); return await browser.is('visible', '#toast');",
            "return await browser.find('role', 'button', 'click', undefined, { name: 'Save' });",
            "return browser.navigate('https://example.com');",
            "await browser.network('route', '*/api/user', { body: { name: 'Ada' } }); return await (await fetch('/api/user')).json();",
            "return await browser.upload('input[type=file]', 'C:/files/report.pdf');",
            "return await browser.drag('#card', '#column', 500);",
            "return await browser.screenshot();",
            "return browser.errors();",
            "return await browser.setViewport(390, 844);",
            "return await browser.setDialog(true);"
          ].join("\n")
        },
        timeout_ms: {
          type: "number",
          description: "Maximum time to wait for this action script. Defaults to 8000 ms. Use larger values for slow navigation or intentional waits."
        }
      },
      required: ["code"]
    }
  },
  {
    name: "browser_get_context",
    description: [
      "Lists active Browser MCP sessions with process_id, session_id, title, sanitized URL, and state.",
      "States: idle means ready for actions; waiting means loading or running an action; user_input means a JavaScript dialog is pending and must be resolved with browser_run_actions using browser.setDialog(...) or browser.dismissDialog().",
      "Use this before acting when you are unsure which session exists."
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {}
    }
  }
];

async function startMcpServer(manager) {
  const server = createMcpServer(manager);
  await server.connect(new StdioServerTransport());
}

async function startMcpHttpServer(manager, options = {}) {
  const transports = new Map();
  const host = "127.0.0.1";
  const server = http.createServer(async (request, response) => {
    try {
      writeCorsHeaders(request, response);
      if (request.url === "/health" && request.method === "GET") {
        writeJson(response, 200, {
          ok: true,
          process_id: process.pid,
          sessions: manager.getContext().sessions.length
        });
        return;
      }

      if (request.url !== "/mcp") {
        writeJson(response, 404, { error: "Not found" });
        return;
      }

      await handleMcpHttpRequest(manager, transports, request, response);
    } catch (error) {
      if (!response.headersSent) {
        writeJson(response, 500, {
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: error.message || String(error)
          },
          id: null
        });
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(Number(options.port || 0), host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const port = address.port;
  const url = `http://${host}:${port}/mcp`;
  server.on("close", async () => {
    for (const transport of transports.values()) {
      await transport.close().catch(() => {});
    }
    transports.clear();
  });

  return {
    close: () => new Promise(resolve => server.close(resolve)),
    host,
    port,
    server,
    url
  };
}

function createMcpServer(manager) {
  const server = new Server(
    { name: "browsermcp", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

  server.setRequestHandler(CallToolRequestSchema, async request => {
    try {
      return await callTool(manager, request.params.name, request.params.arguments || {});
    } catch (error) {
      return {
        content: [{ type: "text", text: error.message || String(error) }],
        isError: true
      };
    }
  });

  return server;
}

async function handleMcpHttpRequest(manager, transports, request, response) {
  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  if (!["GET", "POST", "DELETE"].includes(request.method)) {
    writeJson(response, 405, { error: "Method not allowed" });
    return;
  }

  const sessionId = request.headers["mcp-session-id"];
  let transport = sessionId ? transports.get(sessionId) : null;

  if (request.method === "POST" && !transport) {
    const body = await readJsonBody(request);
    if (!isInitializeRequest(body)) {
      writeJson(response, 400, {
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Bad Request: No valid MCP session ID provided."
        },
        id: null
      });
      return;
    }

    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: initializedSessionId => {
        transports.set(initializedSessionId, transport);
      }
    });
    transport.onclose = () => {
      if (transport.sessionId) {
        transports.delete(transport.sessionId);
      }
    };
    await createMcpServer(manager).connect(transport);
    await transport.handleRequest(request, response, body);
    return;
  }

  if (!transport) {
    writeJson(response, 400, { error: "Invalid or missing MCP session ID." });
    return;
  }

  await transport.handleRequest(
    request,
    response,
    request.method === "POST" ? await readJsonBody(request) : undefined
  );
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", chunk => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      if (!body.trim()) {
        resolve(undefined);
        return;
      }

      try {
        resolve(JSON.parse(body));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function writeCorsHeaders(request, response) {
  const origin = request.headers.origin;
  if (origin === "http://127.0.0.1" || origin?.startsWith("chrome-extension://")) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Vary", "Origin");
  }
  response.setHeader("Access-Control-Allow-Headers", "Content-Type, Mcp-Session-Id, MCP-Protocol-Version");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  response.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
}

function writeJson(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(value));
}

async function callTool(manager, name, args) {
  if (name === "browser_toggle_session") {
    return textResult(JSON.stringify(await manager.toggleSession(args), null, 2));
  }

  if (name === "browser_get_context") {
    const contexts = await readAllProcessContexts();
    return textResult(JSON.stringify({
      sessions: contexts.flatMap(context => context.sessions || [])
    }, null, 2));
  }

  if (name === "browser_import_session") {
    return textResult(JSON.stringify(await manager.toggleSession({
      action: "import",
      session: args.session
    }), null, 2));
  }

  if (name === "browser_create_session") {
    const startUrl = typeof args.start_url === "string" ? args.start_url : manager.startUrl;
    return textResult(JSON.stringify(await manager.toggleSession({ action: "start", start_url: startUrl }), null, 2));
  }

  if (name === "browser_terminate_session") {
    const id = await manager.terminateSession(args);
    return textResult(`Session ID ${id} terminated.`);
  }

  if (name === "browser_run_actions") {
    if (typeof args.code !== "string") {
      throw new Error("Argument code is required.");
    }

    return contentResult(await manager.runActions(args));
  }

  throw new Error(`Unknown tool: ${name}`);
}

function textResult(text) {
  return { content: [{ type: "text", text }] };
}

function contentResult(result) {
  const content = [{ type: "text", text: result.text }];

  for (const image of result.images) {
    const data = typeof image.data === "string" ? image.data.trim() : "";
    const mimeType = typeof image.mimeType === "string" ? image.mimeType : "";
    if (!data) {
      throw new Error("Screenshot capture failed: empty image data was produced.");
    }

    if (!mimeType.startsWith("image/")) {
      throw new Error(`Screenshot capture failed: invalid image MIME type "${mimeType || "empty"}".`);
    }

    const bytes = Buffer.from(data, "base64");
    if (bytes.length === 0 || (mimeType === "image/png" && (
      bytes.length < pngSignature.length || bytes.subarray(0, pngSignature.length).compare(pngSignature) !== 0
    ))) {
      throw new Error(`Screenshot capture failed: invalid ${mimeType} data (${bytes.length} bytes).`);
    }

    content.push({
      type: "image",
      data,
      mimeType
    });
  }

  return { content };
}

module.exports = { startMcpHttpServer, startMcpServer };
