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
    description: "Opens a new agent browser window and imports a browser-extension session payload into it, including the URL, cookies, localStorage, and sessionStorage.",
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
      "- Inspect first with: return browser.snapshot();",
      "- Use return when you need a specific result; the MCP response also includes postActionSnapshot after actions that are not direct snapshot calls.",
      "- Use viewport CSS pixels from snapshot/getBoundingClientRect for coordinates.",
      "- Prefer locating elements in code, then click their center.",
      "- If an action may wait, set timeout_ms. Timed-out page scripts are recovered by reloading the page when possible.",
      "",
      "Available browser helpers:",
      "- browser.navigate(url): schedules navigation after the script returns; call page actions in a follow-up tool call.",
      "- browser.leftClick(x, y, duration?)",
      "- browser.rightClick(x, y, duration?)",
      "- browser.hover(x, y)",
      "- browser.drag(fromX, fromY, toX, toY, duration?, isLeftClick=true)",
      "- browser.scroll(x, y, delta)",
      "- browser.type(text): requires focus first; click an input or contenteditable before typing.",
      "- browser.sleep(ms)",
      "- browser.snapshot(): visible text, console warning/error indicators, element hints, and viewport coordinates.",
      "- browser.screenshot(): returns an MCP image.",
      "- browser.consoleLogs(): recent console logs, errors, and warnings.",
      "- browser.networkLogs({ filterMethod?, filterPath? }): compact recent request list with IDs, method, path, status, type, duration, size, cache/failure hints, and optional filtering.",
      "- browser.inspectNetworkRequest(id): detailed request/response headers, timing, redirect, post body, and truncated response body for an ID from networkLogs().",
      "- browser.setEmulation(mode): sets responsive emulation to none, tablet, or mobile.",
      "- browser.setViewport(width, height): resizes the emulated viewport in CSS pixels, enabling mobile emulation first when needed.",
      "- browser.setColorScheme(scheme): emulates prefers-color-scheme with default, dark, or light.",
      "- browser.setDialog(value): accepts alert/confirm with true, or prompt with text.",
      "- browser.dismissDialog(): dismisses a pending alert/confirm/prompt.",
      "",
      "Dialogs: if a page opens alert/confirm/prompt, the tool returns pendingDialog and session state becomes user_input. Resolve it with browser.setDialog(...) or browser.dismissDialog().",
      "Returned values should be JSON-serializable values or strings."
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
            "return browser.snapshot();",
            "const el = document.querySelector('button'); const r = el.getBoundingClientRect(); return await browser.leftClick(r.left + r.width / 2, r.top + r.height / 2);",
            "const input = document.querySelector('input[name=email]'); const r = input.getBoundingClientRect(); await browser.leftClick(r.left + 10, r.top + r.height / 2); await browser.type('user@example.com'); return input.value;",
            "return browser.navigate('https://example.com');",
            "return await browser.drag(10, 10, 200, 200, 500, false);",
            "return await browser.screenshot();",
            "return browser.consoleLogs();",
            "return await browser.networkLogs({ filterMethod: 'POST', filterPath: '/api/' });",
            "return await browser.inspectNetworkRequest('net-1');",
            "return await browser.setViewport(390, 844);",
            "return await browser.setColorScheme('dark');",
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
