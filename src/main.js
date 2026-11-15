#!/usr/bin/env node

const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { readAllProcessContexts, readSentinelContext, removeSentinelContext, writeSentinelContext } = require("./sessionRegistry");

const defaultProxyRequestTimeoutMs = 10000;

function startNodeHost() {
  const args = process.argv.slice(2);
  const options = parseArguments(args);

  if (options.help) {
    process.stdout.write(helpText());
    return;
  }

  if (options.mcp) {
    startMcpStdioProxy(options).catch(error => {
      process.stderr.write(`${error.stack || error.message || error}\n`);
      process.exit(1);
    });
    return;
  }

  if (options.mcpHttp) {
    startMcpHttpSentinel(options, { background: false }).catch(error => {
      process.stderr.write(`${error.stack || error.message || error}\n`);
      process.exit(1);
    });
    return;
  }

  if (options.mcpHttpBackground) {
    startMcpHttpSentinel(options, { background: true }).catch(error => {
      process.stderr.write(`${error.stack || error.message || error}\n`);
      process.exit(1);
    });
    return;
  }

  if (options.mcpStdio) {
    startMcpNodeHost(options).catch(error => {
      process.stderr.write(`${error.stack || error.message || error}\n`);
      process.exit(1);
    });
    return;
  }

  startElectronHost([
  ], { env: createElectronEnv(options), inheritStdio: true });
}

function startElectronHost(args, { detached = false, env, inheritStdio }) {
  const electronPath = require("electron");
  const appRoot = path.resolve(__dirname, "..");
  const child = spawn(electronPath, [appRoot, "--", ...args], {
    detached,
    env: createElectronProcessEnv(env || process.env),
    stdio: inheritStdio ? "inherit" : detached ? "ignore" : ["ignore", "ignore", "pipe"],
    windowsHide: detached
  });

  if (!inheritStdio && !detached) {
    child.stderr.on("data", chunk => process.stderr.write(chunk));
  }

  if (detached) {
    child.unref();
  } else {
    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.on(signal, () => {
        if (!child.killed) {
          child.kill(signal);
        }
      });
    }
  }

  if (inheritStdio) {
    child.on("exit", code => process.exit(code ?? 0));
  }
  return child;
}

async function startDetachedElectronHost(options) {
  const electronPath = require("electron");
  const appRoot = path.resolve(__dirname, "..");
  const debugLogPath = process.env.BROWSER_MCP_DEBUG_LOG || path.join(os.tmpdir(), "browser-mcp-electron-debug.log");
  const token = randomUUID();
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  writeDebugLog("detached-host-listen", { appRoot, electronPath, port });
  const connected = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      server.close();
      writeDebugLog("detached-host-timeout", { port });
      reject(new Error("Electron browser host did not connect within 15 seconds."));
    }, 15000);

    server.once("connection", socket => {
      writeDebugLog("detached-host-connection", { port });
      let buffer = "";
      socket.on("data", chunk => {
        buffer += chunk.toString("utf8");
        if (!buffer.includes("\n")) {
          return;
        }

        const lineEnd = buffer.indexOf("\n");
        const line = buffer.slice(0, lineEnd);
        const remaining = buffer.slice(lineEnd + 1);
        let hello = null;
        try {
          hello = JSON.parse(line);
        } catch {
        }

        if (hello?.token !== token) {
          writeDebugLog("detached-host-token-mismatch", { port });
          socket.destroy();
          return;
        }

        clearTimeout(timer);
        server.close();
        writeDebugLog("detached-host-connected", { port });
        resolve(new SocketHostConnection(socket, remaining));
      });
    });
  });

  const envAssignments = [
    ["BROWSER_MCP_CONFIRM_ACTIONS", options.confirmActions],
    ["BROWSER_MCP_DEBUG_LOG", debugLogPath]
  ].map(([key, value]) => `$env:${key}=${toPowerShellString(value)}`).join("; ");
  const hostArguments = [
    appRoot,
    "--",
    "browser-mcp-host",
    "--data-dir",
    options.dataDir,
    "--url",
    options.url,
    "--rpc-port",
    String(port),
    "--rpc-token",
    token,
    "--debug-log",
    debugLogPath
  ];
  const launcherPath = path.join(os.tmpdir(), `browser-mcp-electron-host-${process.pid}-${Date.now()}.cmd`);
  fs.writeFileSync(launcherPath, [
    "@echo off",
    `set "BROWSER_MCP_DEBUG_LOG=${debugLogPath}"`,
    `start "" ${[electronPath, ...hostArguments].map(toBatchArgument).join(" ")}`,
    `del "%~f0" >nul 2>nul`,
    ""
  ].join("\r\n"));
  const launchLog = JSON.stringify({ event: "detached-host-start-process", port });
  const command = `${envAssignments}; Add-Content -Path ${toPowerShellString(debugLogPath)} -Value ${toPowerShellString(`[${new Date().toISOString()}] ${launchLog}`)}; Start-Process -FilePath ${toPowerShellString(launcherPath)} -WorkingDirectory ${toPowerShellString(appRoot)} -WindowStyle Hidden`;

  spawn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", command], {
    env: createElectronProcessEnv(process.env),
    stdio: "ignore",
    windowsHide: true
  });

  return await connected;
}

async function startMcpNodeHost(options) {
  const { startMcpServer } = require("./mcpServer");
  const manager = new ElectronHostProxy(
    () => startDetachedElectronHost(options),
    options.url
  );
  await startMcpServer(manager);
}

async function startMcpStdioProxy(options) {
  const sentinel = await ensureMcpHttpSentinel(options);
  let buffer = "";
  let mcpSessionId = null;
  let queue = Promise.resolve();

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", chunk => {
    buffer += chunk;
    while (buffer.includes("\n")) {
      const lineEnd = buffer.indexOf("\n");
      const line = buffer.slice(0, lineEnd).trim();
      buffer = buffer.slice(lineEnd + 1);
      if (line) {
        queue = queue.then(() => proxyStdioMessage(sentinel.url, line, value => {
          mcpSessionId = value || mcpSessionId;
        }, () => mcpSessionId)).catch(error => {
          process.stderr.write(`${error.stack || error.message || error}\n`);
        });
      }
    }
  });

  await new Promise(resolve => process.stdin.on("end", resolve));
}

async function startMcpHttpSentinel(options, { background }) {
  const sentinel = await ensureMcpHttpSentinel(options, { background });
  process.stdout.write(`Browser MCP HTTP sentinel listening at ${sentinel.url}\n`);
  if (!background && sentinel.child) {
    await new Promise(resolve => sentinel.child.on("exit", resolve));
  }
}

async function ensureMcpHttpSentinel(options, { background = true } = {}) {
  const existing = await readSentinelContext();
  const requestedPort = Number(options.sentinelPort || 0);
  const existingPort = existing?.url ? Number(new URL(existing.url).port) : 0;
  if (
    existing &&
    (!requestedPort || requestedPort === existingPort) &&
    await isHttpEndpointAlive(existing.health_url || existing.url.replace(/\/mcp$/, "/health"))
  ) {
    if (options.confirmActions && existing.confirm_actions !== options.confirmActions) {
      throw new Error("A Browser MCP sentinel is already running with a different --confirm-actions list, so this list would not be applied. Stop that sentinel first.");
    }

    return existing;
  }

  const child = startElectronHost([
    "browser-mcp-http-host",
    "--data-dir",
    options.dataDir,
    "--url",
    options.url,
    "--sentinel-port",
    String(options.sentinelPort || 0)
  ], { detached: background, env: createElectronEnv(options), inheritStdio: !background });
  const started = await waitForSentinelContext(child);
  return { ...started, child };
}

function startElectronApp() {
  const { app } = require("electron");
  const { BrowserSessionManager } = require("./browserSession");
  const { startMcpServer } = require("./mcpServer");
  const options = parseArguments(process.argv.slice(2));
  if (options.debugLog) {
    process.env.BROWSER_MCP_DEBUG_LOG = options.debugLog;
  }
  writeDebugLog("electron-app-start", {
    browserMcpHost: options.browserMcpHost,
    browserMcpHttpHost: options.browserMcpHttpHost,
    hasApp: Boolean(app),
    mcp: options.mcp,
    processType: process.type || null,
    rpcPort: options.rpcPort
  });

  if (options.help) {
    process.stdout.write(helpText());
    app.exit(0);
    return;
  }

  fs.mkdirSync(options.dataDir, { recursive: true });
  app.setPath("userData", options.dataDir);
  app.commandLine.appendSwitch("ignore-certificate-errors");
  app.commandLine.appendSwitch("no-sandbox");
  app.commandLine.appendSwitch("disable-gpu-sandbox");
  app.commandLine.appendSwitch("disable-site-isolation-trials");
  // With paint holding, clicks sent in the first half second after a navigation are dropped.
  app.commandLine.appendSwitch("disable-features", "PaintHolding");

  // Electron prints its own security warnings to every page console, where the agent would read them as page issues.
  process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = "true";

  app.whenReady()
    .then(async () => {
      const manager = new BrowserSessionManager({
        confirmActions: options.confirmActions.split(",").map(name => name.trim()).filter(Boolean),
        dataDir: options.dataDir,
        startUrl: options.url
      });
      app.on("before-quit", () => manager.destroy());

      if (options.mcp) {
        await startMcpServer(manager);
        return;
      }

      if (options.browserMcpHttpHost) {
        await startElectronHttpSentinel(manager, options);
        return;
      }

      if (options.browserMcpHost) {
        startElectronHostRpc(manager, options);
        return;
      }

      await manager.createSession(options.url);
    })
    .catch(error => {
      writeDebugLog("electron-app-error", { error: error.stack || error.message || String(error) });
      process.stderr.write(`${error.stack || error.message || error}\n`);
      app.exit(1);
    });

  app.on("window-all-closed", () => {
    if (!options.mcp && !options.browserMcpHost && !options.browserMcpHttpHost) {
      app.quit();
    }
  });
}

async function startElectronHttpSentinel(manager, options) {
  const { app } = require("electron");
  const { startMcpHttpServer } = require("./mcpServer");
  const httpServer = await startMcpHttpServer(manager, { port: options.sentinelPort });
  const healthUrl = `http://${httpServer.host}:${httpServer.port}/health`;
  const publishSentinel = () => writeSentinelContext({
    confirm_actions: options.confirmActions,
    health_url: healthUrl,
    process_id: process.pid,
    url: httpServer.url
  }).catch(error => process.stderr.write(`${error.stack || error.message || error}\n`));
  publishSentinel();
  const sentinelTimer = setInterval(publishSentinel, 5000);
  const keepAliveTimer = setInterval(() => { }, 60 * 60 * 1000);
  app.on("before-quit", () => {
    clearInterval(sentinelTimer);
    clearInterval(keepAliveTimer);
    removeSentinelContext().catch(() => {});
    httpServer.close();
  });
  process.stdout.write(`Browser MCP HTTP sentinel listening at ${httpServer.url}\n`);
}

function parseArguments(args) {
  const options = {
    browserMcpHost: process.env.BROWSER_MCP_HOST === "1",
    browserMcpHttpHost: process.env.BROWSER_MCP_HTTP_HOST === "1",
    confirmActions: process.env.BROWSER_MCP_CONFIRM_ACTIONS || "",
    dataDir: process.env.BROWSER_MCP_DATA_DIR || path.join(os.homedir(), ".browser-mcp"),
    debugLog: process.env.BROWSER_MCP_DEBUG_LOG || null,
    help: false,
    mcp: false,
    mcpHttp: false,
    mcpHttpBackground: false,
    mcpStdio: false,
    rpcPort: process.env.BROWSER_MCP_RPC_PORT || null,
    rpcToken: process.env.BROWSER_MCP_RPC_TOKEN || null,
    sentinelPort: process.env.BROWSER_MCP_SENTINEL_PORT || 55332,
    url: process.env.BROWSER_MCP_URL || "https://www.google.com"
  };

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];

    if (arg === "--") {
      continue;
    }

    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }

    if (arg === "--mcp") {
      options.mcp = true;
      continue;
    }

    if (arg === "--mcp-http") {
      options.mcpHttp = true;
      continue;
    }

    if (arg === "--mcp-http-background") {
      options.mcpHttpBackground = true;
      continue;
    }

    if (arg === "--mcp-stdio") {
      options.mcpStdio = true;
      continue;
    }

    if (arg === "--browser-mcp-host" || arg === "browser-mcp-host") {
      options.browserMcpHost = true;
      continue;
    }

    if (arg === "--browser-mcp-http-host" || arg === "browser-mcp-http-host") {
      options.browserMcpHttpHost = true;
      continue;
    }

    if (arg === "--url" || arg === "-u") {
      options.url = readValue(args, ++index, arg);
      continue;
    }

    if (arg === "--confirm-actions") {
      options.confirmActions = readValue(args, ++index, arg);
      continue;
    }

    if (arg === "--data-dir") {
      options.dataDir = expandHome(readValue(args, ++index, arg));
      continue;
    }

    if (arg === "--debug-log") {
      options.debugLog = readValue(args, ++index, arg);
      continue;
    }

    if (arg === "--rpc-port") {
      options.rpcPort = readValue(args, ++index, arg);
      continue;
    }

    if (arg === "--rpc-token") {
      options.rpcToken = readValue(args, ++index, arg);
      continue;
    }

    if (arg === "--sentinel-port") {
      options.sentinelPort = readValue(args, ++index, arg);
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  options.dataDir = expandHome(options.dataDir);
  return options;
}

function createElectronEnv(options) {
  return createElectronProcessEnv({
    ...process.env,
    BROWSER_MCP_CONFIRM_ACTIONS: options.confirmActions,
    BROWSER_MCP_DATA_DIR: options.dataDir,
    BROWSER_MCP_URL: options.url
  });
}

function createElectronProcessEnv(source) {
  const env = { ...source };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function startElectronHostRpc(manager, options) {
  const { app } = require("electron");
  const rpcPort = options.rpcPort || process.env.BROWSER_MCP_RPC_PORT;
  const rpcToken = options.rpcToken || process.env.BROWSER_MCP_RPC_TOKEN;

  writeDebugLog("electron-host-rpc-start", {
    argv: process.argv,
    hasPort: Boolean(rpcPort)
  });

  if (!rpcPort || !rpcToken) {
    if (!process.send) {
      throw new Error("Electron host must be started with an IPC channel or RPC port.");
    }

    startElectronIpcHost(manager);
    return;
  }

  const keepAlive = setInterval(() => { }, 60 * 60 * 1000);
  const socket = net.createConnection({
    host: "127.0.0.1",
    port: Number(rpcPort)
  });
  let buffer = "";

  socket.on("connect", () => {
    writeDebugLog("electron-host-rpc-connect", { port: rpcPort });
    socket.write(`${JSON.stringify({ token: rpcToken })}\n`);
  });
  socket.on("data", chunk => {
    buffer += chunk.toString("utf8");
    while (buffer.includes("\n")) {
      const lineEnd = buffer.indexOf("\n");
      const line = buffer.slice(0, lineEnd);
      buffer = buffer.slice(lineEnd + 1);
      if (line.trim()) {
        handleHostMessage(manager, message => socket.write(`${JSON.stringify(message)}\n`), JSON.parse(line));
      }
    }
  });
  socket.on("close", () => {
    writeDebugLog("electron-host-rpc-close", {});
    clearInterval(keepAlive);
    app.quit();
  });
  socket.on("error", error => {
    writeDebugLog("electron-host-rpc-error", { error: error.message });
  });
}

function startElectronIpcHost(manager) {
  const { app } = require("electron");
  const keepAlive = setInterval(() => { }, 60 * 60 * 1000);
  process.on("disconnect", () => {
    clearInterval(keepAlive);
    app.quit();
  });
  process.on("message", async message => {
    handleHostMessage(manager, response => process.send(response), message);
  });
}

async function handleHostMessage(manager, send, message) {
  if (!message || typeof message.id !== "number") {
    return;
  }

  try {
    send({
      id: message.id,
      result: await callBrowserHost(manager, message.method, message.args || {})
    });
  } catch (error) {
    send({
      id: message.id,
      error: error.message || String(error)
    });
  }
}

async function callBrowserHost(manager, method, args) {
  if (method === "toggleSession") {
    return await manager.toggleSession(args);
  }

  if (method === "createSession") {
    return await manager.toggleSession({ action: "start", start_url: args.startUrl });
  }

  if (method === "terminateSession") {
    return await manager.terminateSession(args);
  }

  if (method === "runActions") {
    return await manager.runActions(args);
  }

  if (method === "getContext") {
    return manager.getContext();
  }

  throw new Error(`Unknown browser host method: ${method}`);
}

class ElectronHostProxy {
  constructor(createChild, startUrl) {
    this.child = null;
    this.createChild = createChild;
    this.nextId = 1;
    this.pending = new Map();
    this.startUrl = startUrl;
  }

  createSession(startUrl) {
    return this.request("createSession", { startUrl });
  }

  toggleSession(args) {
    return this.request("toggleSession", args);
  }

  terminateSession(args) {
    return this.request("terminateSession", args);
  }

  runActions(args) {
    return this.request("runActions", args);
  }

  async getContext() {
    const contexts = await readAllProcessContexts();
    return {
      sessions: contexts.flatMap(context => context.sessions || [])
    };
  }

  async request(method, args) {
    await this.ensureChild();
    if (!this.child?.connected) {
      return Promise.reject(new Error("Electron browser host is not connected."));
    }

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timeoutMs = method === "runActions" ? normalizeProxyTimeoutMs(args.timeout_ms) + 8000 : defaultProxyRequestTimeoutMs;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} did not respond within ${timeoutMs} milliseconds.`));
      }, timeoutMs);
      this.child.send({ id, method, args }, error => {
        if (error) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(error);
        }
      });
      this.pending.set(id, {
        reject: error => {
          clearTimeout(timer);
          reject(error);
        },
        resolve: value => {
          clearTimeout(timer);
          resolve(value);
        }
      });
    });
  }

  async ensureChild() {
    if (this.child?.connected) {
      return;
    }

    this.child = await this.createChild();
    this.child.on("message", message => this.handleMessage(message));
    this.child.on("exit", (_code, signal) => {
      this.child = null;
      this.rejectAll(`Electron browser host exited${signal ? ` by ${signal}` : ""}.`);
    });
  }

  handleMessage(message) {
    if (!message || typeof message.id !== "number") {
      return;
    }

    const pending = this.pending.get(message.id);
    if (!pending) {
      return;
    }

    this.pending.delete(message.id);
    if (message.error) {
      pending.reject(new Error(message.error));
      return;
    }

    pending.resolve(message.result);
  }

  rejectAll(message) {
    for (const pending of this.pending.values()) {
      pending.reject(new Error(message));
    }
    this.pending.clear();
  }
}

class SocketHostConnection extends EventEmitter {
  constructor(socket, initialBuffer) {
    super();
    this.buffer = initialBuffer || "";
    this.connected = true;
    this.socket = socket;

    socket.on("data", chunk => this.handleData(chunk));
    socket.on("close", () => {
      this.connected = false;
      this.emit("exit", null, null);
    });
    socket.on("error", error => {
      this.connected = false;
      this.emit("exit", null, error.message);
    });
    this.processBuffer();
  }

  send(message, callback) {
    this.socket.write(`${JSON.stringify(message)}\n`, callback);
  }

  handleData(chunk) {
    this.buffer += chunk.toString("utf8");
    this.processBuffer();
  }

  processBuffer() {
    while (this.buffer.includes("\n")) {
      const lineEnd = this.buffer.indexOf("\n");
      const line = this.buffer.slice(0, lineEnd);
      this.buffer = this.buffer.slice(lineEnd + 1);
      if (line.trim()) {
        this.emit("message", JSON.parse(line));
      }
    }
  }
}

function readValue(args, index, name) {
  const value = args[index];
  if (!value || value.startsWith("--")) {
    throw new Error(`Missing value for ${name}.`);
  }

  return value;
}

async function isHttpEndpointAlive(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch {
    return false;
  }
}

async function proxyStdioMessage(url, line, setSessionId, getSessionId) {
  let message = null;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }

  const headers = {
    "Accept": "application/json, text/event-stream",
    "Content-Type": "application/json"
  };
  const sessionId = getSessionId();
  if (sessionId) {
    headers["Mcp-Session-Id"] = sessionId;
  }

  let response = null;
  try {
    response = await fetch(url, {
      body: JSON.stringify(message),
      headers,
      method: "POST"
    });
  } catch (error) {
    writeJsonRpcError(message.id, error.message || String(error));
    return;
  }

  const responseSessionId = response.headers.get("mcp-session-id");
  if (responseSessionId) {
    setSessionId(responseSessionId);
  }

  const text = await response.text();
  if (!text.trim()) {
    return;
  }

  const json = parseMcpHttpResponse(text, response.headers.get("content-type") || "");
  if (json) {
    process.stdout.write(`${JSON.stringify(json)}\n`);
    return;
  }

  if (message.id !== undefined && message.id !== null) {
    writeJsonRpcError(message.id, `Unexpected MCP HTTP response: ${text.slice(0, 300)}`);
  }
}

function parseMcpHttpResponse(text, contentType) {
  if (contentType.includes("text/event-stream")) {
    const data = [];
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        data.push(line.slice(5).trimStart());
      }
    }

    if (!data.length) {
      return null;
    }

    return JSON.parse(data.join("\n"));
  }

  return JSON.parse(text);
}

function writeJsonRpcError(id, message) {
  if (id === undefined || id === null) {
    return;
  }

  process.stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id,
    error: {
      code: -32603,
      message
    }
  })}\n`);
}

async function waitForSentinelContext(child) {
  const startedAt = Date.now();
  let exitCode = null;
  child.once("exit", code => {
    exitCode = code ?? 0;
  });

  while (Date.now() - startedAt < 15000) {
    if (exitCode !== null) {
      throw new Error(`Browser MCP HTTP sentinel exited before publishing its URL. Exit code: ${exitCode}.`);
    }

    const context = await readSentinelContext();
    if (context && await isHttpEndpointAlive(context.health_url || context.url.replace(/\/mcp$/, "/health"))) {
      return context;
    }

    await new Promise(resolve => setTimeout(resolve, 200));
  }

  throw new Error("Browser MCP HTTP sentinel did not publish its URL within 15 seconds.");
}

function normalizeProxyTimeoutMs(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    return 8000;
  }

  return Math.min(Math.max(Math.round(number), 100), 5 * 60 * 1000);
}

function expandHome(value) {
  if (value === "~") {
    return os.homedir();
  }

  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }

  return path.resolve(value);
}

function toPowerShellString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function toBatchArgument(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function writeDebugLog(event, details) {
  const debugLogIndex = process.argv.indexOf("--debug-log");
  const logPath = process.env.BROWSER_MCP_DEBUG_LOG
    || (debugLogIndex >= 0 ? process.argv[debugLogIndex + 1] : null)
    || path.join(os.tmpdir(), "browser-mcp-electron-debug.log");
  const payload = JSON.stringify({ event, pid: process.pid, ...(details || {}) });
  fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${payload}\n`);
}

function helpText() {
  return [
    "browser-mcp-electron",
    "",
    "Usage:",
    "  browser-mcp-electron [--mcp] [--url <url>] [--data-dir <path>]",
    "  browser-mcp-electron --mcp-http [--url <url>] [--data-dir <path>]",
    "  browser-mcp-electron --mcp-http-background [--url <url>] [--data-dir <path>]",
    "  browser-mcp-electron --mcp-stdio [--url <url>] [--data-dir <path>]",
    "",
    "Options:",
    "  --mcp              Start/reuse the local HTTP sentinel and proxy MCP over stdin/stdout.",
    "  --mcp-http         Start or reuse only the local HTTP MCP sentinel and keep this process alive.",
    "  --mcp-http-background",
    "                     Start or reuse the local HTTP MCP sentinel, then return after it is healthy.",
    "  --mcp-stdio        Start the legacy MCP server over stdin/stdout.",
    "  --url, -u <url>    Initial browser URL. Defaults to https://www.google.com.",
    "  --data-dir <path>  Profile/session directory. Defaults to ~/.browser-mcp.",
    "  --sentinel-port    Port for the HTTP sentinel. Defaults to 55332; use 0 for a random port.",
    "  --confirm-actions <list>",
    "                     Comma-separated browser helpers that must be confirmed before they run. Accepts helper",
    "                     names (click, fill, upload, ...) or the categories navigate, click, fill, upload,",
    "                     download, network, state. A gated helper returns a confirmationId; run",
    "                     browser.confirm(id) to execute it or browser.deny(id) to discard it.",
    "                     Defaults to BROWSER_MCP_CONFIRM_ACTIONS, or no confirmation.",
    "  --help, -h         Show this help.",
    ""
  ].join("\n");
}

if (process.env.BROWSER_MCP_DEBUG_LOG || process.argv.includes("--debug-log")) {
  writeDebugLog("entrypoint", { argv: process.argv, isElectron: Boolean(process.versions.electron), processType: process.type || null });
}

const isBrowserMcpHostProcess = Boolean(process.versions.electron)
  && (process.argv.includes("browser-mcp-host")
    || process.argv.includes("--browser-mcp-host")
    || process.argv.includes("browser-mcp-http-host")
    || process.argv.includes("--browser-mcp-http-host"));

if (isElectronMainProcess() || isBrowserMcpHostProcess) {
  startElectronApp();
} else if (!process.versions.electron) {
  startNodeHost();
}

function isElectronMainProcess() {
  if (!process.versions.electron) {
    return false;
  }

  if (process.type && process.type !== "browser") {
    return false;
  }

  try {
    return typeof require("electron").app?.whenReady === "function";
  } catch {
    return false;
  }
}
