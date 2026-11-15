const fs = require("node:fs/promises");
const path = require("node:path");
const { EventEmitter, once } = require("node:events");
const {
  app,
  BrowserView,
  BrowserWindow,
  clipboard,
  dialog: electronDialog,
  ipcMain,
  Menu,
  nativeImage,
  session: electronSession,
  Tray
} = require("electron");
const { createBrowserRuntimeScript } = require("./browserRuntime");
const { commands, confirmCategories } = require("./commands");
const { contextLostPattern, evaluate, objectGroup } = require("./elements");
const { releaseInput, sleep } = require("./input");
const { maxNetworkPostDataLength, NetworkMonitor, stripQuery } = require("./network");
const { annotationModeScript, captureElementScript, captureRegionScript } = require("./pageScripts");
const { removeProcessContext, writeProcessContext } = require("./sessionRegistry");
const { createSessionManagerHtml, createToolbarHtml, toolbarHeight } = require("./windowTemplates");

const mobileUserAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const tabletUserAgent = "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const runtimeWorldId = 1001;
const runtimeWorldName = "browser-mcp";
const runtimeScript = createBrowserRuntimeScript(Object.keys(commands));
const defaultActionTimeoutMs = 8000;
const defaultNavigationTimeoutMs = 15000;
const worldContextTimeoutMs = 5000;
const navigationGraceMs = 150;
const postActionSnapshotDelayMs = 500;
const postActionSnapshotTimeoutMs = 5000;
const stuckScriptProbeMs = 1000;
const maxImportDialogs = 20;
const maxConsoleEntries = 200;
const emulationFramePadding = 10;
const emulationStageMargin = 24;
const minEmulationWidth = 280;
const minEmulationHeight = 360;
const maxEmulationWidth = 1600;
const maxEmulationHeight = 2200;
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
class BrowserSessionManager {
  constructor({ confirmActions = [], dataDir, startUrl }) {
    const unknown = confirmActions.filter(name => !Object.hasOwn(commands, name) && !Object.hasOwn(confirmCategories, name));
    if (unknown.length) {
      throw new Error(`Unknown --confirm-actions entry: ${unknown.join(", ")}. Use helper names or the categories ${Object.keys(confirmCategories).join(", ")}.`);
    }

    this.confirmActions = new Set(confirmActions
      .flatMap(name => confirmCategories[name] || [name])
      .filter(name => name !== "confirm" && name !== "deny"));
    this.dataDir = dataDir;
    this.nextId = 1;
    this.registryTimer = setInterval(() => this.publishContext(), 5000);
    this.sessions = new Map();
    this.startUrl = startUrl;
    this.tray = null;
    this.registerIpcHandlers();
    electronSession.defaultSession.on("will-download", (_event, item, contents) => {
      const session = [...this.sessions.values()].find(candidate => candidate.view?.webContents === contents);
      if (!session || (!session.downloadPath && session.runningActions === 0)) {
        return;
      }

      session.finishedDownload = null;

      const file = session.downloadPath || path.join(app.getPath("temp"), "browser-mcp-downloads", `${Date.now()}-${item.getFilename()}`);
      item.setSavePath(file);
      item.on("updated", (_updated, state) => {
        if (state === "interrupted") {
          item.cancel();
        }
      });
      item.once("done", (_done, state) => {
        session.finishedDownload = {
          bytes: item.getReceivedBytes(),
          filename: item.getFilename(),
          path: file,
          state,
          url: item.getURL()
        };
        session.emit("download", session.finishedDownload);
      });
    });
    try {
      const icon = nativeImage.createFromBuffer(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAABfSURBVDhPzYzJDcAgEMRoJpVRPkUkygMkvDNcLyzNa9dO6UqeXF43/gYoqNFp8HE0ukvyj43wWa1yFKDcBfhcBco2wAgFJQ8DjCh5GmCEtxBwETe6DT6q0QlQ2JJ3+QCmdIVm32bnqgAAAABJRU5ErkJggg==", "base64"));
      if (process.platform === "darwin") {
        icon.setTemplateImage(true);
      }
      this.tray = new Tray(icon);
      this.tray.setToolTip("Browser MCP");
      this.updateTrayMenu();
    } catch {
    }
    this.publishContext();
  }

  async createSession(startUrl = this.startUrl) {
    const id = this.nextId++;
    const session = new BrowserSession(this, id, startUrl || this.startUrl);
    this.sessions.set(id, session);

    try {
      await session.open();
      await this.publishContext();
      this.updateTrayMenu();
      return session;
    } catch (error) {
      session.close();
      this.sessions.delete(id);
      throw error;
    }
  }

  getSession(id) {
    const numericId = Number(id);
    const session = this.sessions.get(numericId);
    if (!session) {
      throw new Error(`Browser session not found: ${numericId}`);
    }

    return session;
  }

  getSessionFromArguments(args) {
    if (args.session_id !== undefined && args.session_id !== null) {
      return this.getSession(args.session_id);
    }

    if (this.sessions.size === 1) {
      return [...this.sessions.values()][0];
    }

    if (this.sessions.size === 0) {
      throw new Error("No active browser session. Call browser_toggle_session first.");
    }

    throw new Error("Multiple browser sessions are active. Provide session_id.");
  }

  async toggleSession(args) {
    const action = typeof args.action === "string" ? args.action : null;

    if (action === "start" || (!action && this.sessions.size === 0)) {
      const session = await this.createSession(typeof args.start_url === "string" ? args.start_url : this.startUrl);

      // The page writes the title and the dialog text, and it may show a password typed in another session.
      return JSON.parse(session.network.stringify({
        action: "started",
        process_id: process.pid,
        session_id: session.id,
        title: session.title,
        ...(session.pendingDialog ? { pendingDialog: session.getPendingDialogSnapshot() } : {})
      }));
    }

    if (action === "import") {
      const payload = args.session;
      if (!payload || typeof payload.url !== "string") {
        throw new Error("Argument session must contain a valid session payload.");
      }

      const session = await this.createSession("about:blank");
      try {
        // The caller only learns the session ID when this call returns, so it cannot answer a dialog the import
        // waits for.
        const blocked = new Promise((_resolve, reject) => session.once(
          "import-blocked",
          () => reject(new Error("The page kept opening JavaScript dialogs while it loaded, so the session was not imported."))
        ));
        const imported = await Promise.race([session.importSessionData(payload), blocked]);
        await this.publishContext();
        this.updateTrayMenu();
        return JSON.parse(session.network.stringify({
          action: "imported",
          process_id: process.pid,
          session_id: session.id,
          title: session.title,
          ...imported
        }));
      } catch (error) {
        session.close();
        throw error;
      } finally {
        session.removeAllListeners("import-blocked");
      }
    }

    if (action === "stop" || (!action && this.sessions.size > 0)) {
      const session = this.getSessionFromArguments(args);
      const id = session.id;
      session.close();
      await this.publishContext();
      this.updateTrayMenu();
      return {
        action: "stopped",
        process_id: process.pid,
        session_id: id
      };
    }

    throw new Error("Argument action must be start or stop.");
  }

  async runActions(args) {
    if (typeof args.code !== "string") {
      throw new Error("Argument code is required.");
    }

    try {
      return await this.getSessionFromArguments(args).runActions(args.code, args.timeout_ms);
    } finally {
      await this.publishContext();
    }
  }

  terminateSession(args) {
    const session = this.getSessionFromArguments(args);
    const id = session.id;
    session.close();
    this.publishContext();
    this.updateTrayMenu();
    return id;
  }

  unregister(session) {
    this.sessions.delete(session.id);
    this.publishContext();
    this.updateTrayMenu();
  }

  getContext() {
    return {
      process_id: process.pid,
      sessions: [...this.sessions.values()].map(session => session.getContext())
    };
  }

  publishContext() {
    return writeProcessContext(this.getContext()).catch(error => process.stderr.write(`${error.stack || error.message || error}\n`));
  }

  updateTrayMenu() {
    if (!this.tray) {
      return;
    }

    const sessions = [...this.sessions.values()].slice(-10).reverse();
    const template = sessions.map(session => ({
      label: `${session.title || "Document"} - ${session.getState()}`,
      click: () => {
        if (!session.window || session.window.isDestroyed()) {
          return;
        }
        if (session.window.isMinimized()) {
          session.window.restore();
        }
        session.window.show();
        session.window.focus();
      }
    }));

    if (template.length === 0) {
      template.push({ enabled: false, label: "No active sessions" });
    }

    template.push(
      { type: "separator" },
      { label: "New session", click: () => this.createSession(this.startUrl).catch(error => process.stderr.write(`${error.stack || error.message || error}\n`)) },
      { label: "Quit", click: () => app.quit() }
    );

    this.tray.setContextMenu(Menu.buildFromTemplate(template));
  }

  destroy() {
    clearInterval(this.registryTimer);
    if (this.tray) {
      this.tray.destroy();
      this.tray = null;
    }
    removeProcessContext().catch(() => { });
  }

  registerIpcHandlers() {
    ipcMain.handle("browser-mcp:command", (_event, sessionId, name, args) => {
      const session = this.getSession(sessionId);
      if (!Object.hasOwn(commands, name)) {
        throw new Error(`Unknown browser command: ${name}`);
      }

      if (name === "confirm" && session.blockedAction) {
        throw new Error("browser.confirm must run in a later browser_run_actions call than the one that was held.");
      }

      // These helpers perform the action of other helpers, so they are held when one of those is.
      const implied = {
        auth: () => args[0] === "login" ? ["navigate", "fill", "click"] : [],
        download: () => ["click"],
        find: () => [args[args[0] === "nth" ? 3 : 2] ?? "click"],
        mouse: () => ["down", "up"].includes(args[0]) ? ["click"] : [],
        read: () => typeof args[0] === "string" ? ["navigate"] : [],
        state: () => args[0] === "load" ? ["navigate"] : [],
        upload: () => ["click"],
        wait: () => args.some(item => item?.download) ? ["download"] : []
      }[name]?.() ?? [];

      if ([name, ...implied].some(item => this.confirmActions.has(item))) {
        session.pendingConfirmation = { id: `confirm-${++session.confirmationCounter}`, name, args };
        session.blockedAction = {
          confirmationRequired: true,
          confirmationId: session.pendingConfirmation.id,
          action: name,
          message: `browser.${name} needs confirmation and was not executed. Run browser.confirm("${session.pendingConfirmation.id}") to execute it or browser.deny("${session.pendingConfirmation.id}") to discard it.`
        };
        throw new Error(session.blockedAction.message);
      }

      session.lastCommand = Promise.resolve().then(() => commands[name](session, ...args));
      return session.lastCommand;
    });
    ipcMain.handle("browser-mcp:copy-annotations", async (_event, sessionId) => this.getSession(sessionId).copyScreenshot("annotations"));
    ipcMain.handle("browser-mcp:export-session", async (_event, sessionId) => this.getSession(sessionId).exportSessionData());
    ipcMain.handle("browser-mcp:import-session", async (_event, sessionId, value) => this.getSession(sessionId).importSessionData(value));
    ipcMain.on("browser-mcp:open-dialog", (event, sessionId, dialog) => {
      const type = dialog?.type || "alert";
      const runtimeEvent = {
        respond: (accepted, value) => {
          if (type === "prompt") {
            event.returnValue = accepted ? value == null ? "" : String(value) : null;
            return;
          }

          event.returnValue = type === "confirm" ? Boolean(accepted) : undefined;
        }
      };

      // A page can ask for a dialog right after its session was closed, and it stays blocked until it gets an answer.
      const session = this.sessions.get(Number(sessionId));
      if (session) {
        session.openRuntimeDialog(dialog, runtimeEvent);
      } else {
        runtimeEvent.respond(false);
      }
    });

    ipcMain.on("browser-mcp:navigate", (_event, sessionId, url) => {
      this.getSession(sessionId).navigate(url).catch(error => process.stderr.write(`${error.stack || error.message || error}\n`));
    });
    ipcMain.on("browser-mcp:back", (_event, sessionId) => this.getSession(sessionId).goToOffset(-1));
    ipcMain.on("browser-mcp:forward", (_event, sessionId) => this.getSession(sessionId).goToOffset(1));
    ipcMain.on("browser-mcp:reload", (_event, sessionId) => this.getSession(sessionId).reload());
    ipcMain.on("browser-mcp:start-annotation-mode", (_event, sessionId) => {
      const session = this.getSession(sessionId);
      session.waitUntilReady()
        .then(() => session.executeRuntimeScript(annotationModeScript))
        .catch(error => {
          session.showToolbarToast("Annotation mode failed.");
          process.stderr.write(`${error.stack || error.message || error}\n`);
        });
    });
    ipcMain.on("browser-mcp:resize-emulation", (_event, sessionId, width, height) => {
      this.getSession(sessionId).resizeEmulatedContent(width, height).catch(error => process.stderr.write(`${error.stack || error.message || error}\n`));
    });
    ipcMain.on("browser-mcp:show-screenshot-menu", (_event, sessionId, x, y) => {
      const session = this.getSession(sessionId);
      if (!session.window || session.window.isDestroyed()) {
        return;
      }

      Menu.buildFromTemplate([
        { label: "Capture visible", click: () => session.copyScreenshot("visible").catch(error => process.stderr.write(`${error.stack || error.message || error}\n`)) },
        { label: "Capture full page", click: () => session.copyScreenshot("fullPage").catch(error => process.stderr.write(`${error.stack || error.message || error}\n`)) },
        { type: "separator" },
        { label: "Capture region", click: () => session.copyScreenshot("region").catch(error => process.stderr.write(`${error.stack || error.message || error}\n`)) },
        { label: "Capture element", click: () => session.copyScreenshot("element").catch(error => process.stderr.write(`${error.stack || error.message || error}\n`)) }
      ]).popup({
        window: session.window,
        x: Number.isFinite(x) ? x : undefined,
        y: Number.isFinite(y) ? y : undefined
      });
    });
    ipcMain.on("browser-mcp:show-context-menu", (_event, sessionId, x, y) => {
      const session = this.getSession(sessionId);
      if (!session.window || session.window.isDestroyed()) {
        return;
      }

      Menu.buildFromTemplate([
        {
          label: "Emulation",
          submenu: [
            { label: "No emulation", type: "radio", checked: session.emulationMode === "none", click: () => session.setEmulation("none") },
            { label: "Tablet", type: "radio", checked: session.emulationMode === "tablet", click: () => session.setEmulation("tablet") },
            { label: "Mobile", type: "radio", checked: session.emulationMode === "mobile", click: () => session.setEmulation("mobile") }
          ]
        },
        {
          label: "Color palette",
          submenu: [
            { label: "Default", type: "radio", checked: session.colorScheme === "default", click: () => session.setColorScheme("default") },
            { label: "Dark", type: "radio", checked: session.colorScheme === "dark", click: () => session.setColorScheme("dark") },
            { label: "Light", type: "radio", checked: session.colorScheme === "light", click: () => session.setColorScheme("light") }
          ]
        },
        { type: "separator" },
        {
          label: "Manage session",
          click: () => session.showSessionManager("import")
        },
        {
          label: "Open devtools",
          click: () => session.openDevTools()
        },
        {
          label: "Clear data",
          submenu: [
            {
              label: `Only ${session.getCurrentDomainLabel()}`,
              click: () => session.clearCurrentDomainData().catch(error => process.stderr.write(`${error.stack || error.message || error}\n`))
            },
            {
              label: "All sites",
              click: async () => {
                const { response } = await electronDialog.showMessageBox(session.window, {
                  buttons: ["Cancel", "Clear"],
                  cancelId: 0,
                  defaultId: 0,
                  message: "Clear data for all sites in this browser session?",
                  title: "Clear data",
                  type: "warning"
                });
                if (response === 1) {
                  await session.clearAllSitesData();
                }
              }
            }
          ]
        }
      ]).popup({
        window: session.window,
        x: Number.isFinite(x) ? x : undefined,
        y: Number.isFinite(y) ? y : undefined
      });
    });
    ipcMain.on("browser-mcp:set-emulation", (_event, sessionId, mode) => this.getSession(sessionId).setEmulation(mode));
    ipcMain.on("browser-mcp:set-color-scheme", (_event, sessionId, scheme) => this.getSession(sessionId).setColorScheme(scheme));
    ipcMain.on("browser-mcp:clear-storage", (_event, sessionId) => this.getSession(sessionId).clearAllSitesData());
  }
}

class BrowserSession extends EventEmitter {
  constructor(manager, id, startUrl) {
    super();
    this.activeFrame = null;
    this.authorization = null;
    this.blockedAction = null;
    this.buttons = 0;
    this.captureError = null;
    this.closed = false;
    this.colorScheme = "default";
    this.confirmationCounter = 0;
    this.consoleEntries = [];
    this.deadline = 0;
    this.defaultUserAgent = null;
    this.documentSince = 0;
    this.downloadPath = null;
    this.emulationFrame = null;
    this.emulationMode = "none";
    this.emulationScale = 1;
    this.emulationSize = { width: 390, height: 844 };
    this.extraHeaders = {};
    this.finishedDownload = null;
    this.id = id;
    this.lastCommand = null;
    this.loading = null;
    this.mainFrameId = null;
    this.manager = manager;
    this.modifiers = 0;
    this.mouse = { x: 0, y: 0 };
    this.network = new NetworkMonitor(this);
    this.pendingConfirmation = null;
    this.pendingDialog = null;
    this.reducedMotion = false;
    this.refByNode = new Map();
    this.refCounter = 0;
    this.refs = new Map();
    this.runningActions = 0;
    this.ready = false;
    this.startUrl = startUrl;
    this.title = "Document";
    this.view = null;
    this.window = null;
    this.worlds = new Map();
  }

  async open() {
    this.window = new BrowserWindow({
      width: 1280,
      height: 900,
      minWidth: 480,
      minHeight: 360,
      autoHideMenuBar: true,
      title: this.title,
      webPreferences: {
        contextIsolation: false,
        nodeIntegration: true
      }
    });
    this.window.setMenu(null);

    this.view = new BrowserView({
      webPreferences: {
        additionalArguments: [`--browser-mcp-session-id=${this.id}`],
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: true,
        preload: path.join(__dirname, "preload.js"),
        sandbox: false,
        webSecurity: false
      }
    });
    this.defaultUserAgent = this.view.webContents.getUserAgent();

    this.window.setBrowserView(this.view);
    this.resizeView();
    this.window.on("resize", () => {
      this.resizeView();
      this.updateWindowState();
    });
    this.window.on("closed", () => this.close());
    this.window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(createToolbarHtml(this.id, this.startUrl))}`);

    this.configureWebContents();

    const devTools = this.view.webContents.debugger;
    devTools.attach("1.3");
    devTools.on("message", (_event, method, params) => this.handleDebuggerMessage(method, params));
    devTools.on("detach", (_event, reason) => {
      this.captureError = `Debugger detached (${reason}); browser commands are unavailable in this session.`;
      this.network.interception = null;
    });
    // Input sent to a window that is hidden or in the background is throttled or dropped without these two settings.
    this.view.webContents.setBackgroundThrottling(false);

    await Promise.all([
      this.send("Page.enable"),
      this.send("Runtime.enable"),
      this.send("Log.enable"),
      this.send("Network.enable", { maxPostDataSize: maxNetworkPostDataLength }),
      this.send("Emulation.setFocusEmulationEnabled", { enabled: true }),
      this.view.webContents.loadURL("about:blank")
    ]);
    await this.loadUrlWithTimeout(this.startUrl);

    const contents = this.view?.webContents;
    if (!contents || contents.isDestroyed()) {
      throw new Error("Browser session was closed before it became ready.");
    }
    contents.navigationHistory.clear();
    this.ready = true;
    this.title = contents.getTitle() || "Document";
    this.updateWindowState();
  }

  configureWebContents() {
    const contents = this.view.webContents;
    contents.setWindowOpenHandler(({ url }) => {
      this.manager.createSession(url).catch(error => process.stderr.write(`${error.stack || error.message || error}\n`));
      return { action: "deny" };
    });
    contents.on("did-start-loading", () => {
      this.ready = false;
      this.updateWindowState();
    });
    contents.on("did-stop-loading", () => {
      this.ready = true;
      this.updateWindowState();
      this.emit("ready");
    });
    contents.on("did-finish-load", () => {
      this.ready = true;
      this.title = contents.getTitle() || "Document";
      this.updateWindowState();
      this.emit("ready");
    });
    contents.on("did-navigate", () => this.updateWindowState());
    contents.on("did-navigate-in-page", () => this.updateWindowState());
    // Without this a beforeunload handler silently cancels the navigation, since the host shows no leave-page dialog.
    contents.on("will-prevent-unload", event => event.preventDefault());
    // A page that closes itself with window.close() destroys the view, so the session ends with it. Closing the
    // window from inside this event freezes the host, so it waits for the next tick.
    contents.once("destroyed", () => setImmediate(() => this.close()));
    contents.on("page-title-updated", (_event, title) => {
      this.title = title || "Document";
      this.updateWindowState();
    });
    contents.on("page-favicon-updated", (_event, favicons) => this.updateFavicon(favicons));
  }

  send(method, params = {}) {
    const contents = this.view?.webContents;
    if (this.captureError) {
      return Promise.reject(new Error(this.captureError));
    }

    return contents && !contents.isDestroyed()
      ? contents.debugger.sendCommand(method, params)
      : Promise.reject(new Error("Browser session is closed."));
  }

  async worldContext() {
    const signal = AbortSignal.timeout(worldContextTimeoutMs);
    while (!this.worlds.has(this.mainFrameId)) {
      await once(this, "world", { signal }).catch(() => {
        throw new Error("The page is not ready to run browser commands. Wait for it to finish loading and try again.");
      });
    }

    return this.worlds.get(this.mainFrameId);
  }

  handleDebuggerMessage(method, params) {
    this.network.handleEvent(method, params);
    this.emit(method, params);

    // Iframes get a same-named isolated world too, so the worlds are kept per frame and only the main frame's is used.
    if (method === "Runtime.executionContextCreated" && params.context.name === runtimeWorldName) {
      this.worlds.set(params.context.auxData?.frameId, { id: params.context.id, uniqueId: params.context.uniqueId });
      this.emit("world");
      return;
    }

    if (method === "Runtime.executionContextsCleared") {
      this.worlds.clear();
      return;
    }

    if (method === "Runtime.executionContextDestroyed") {
      for (const [frameId, world] of this.worlds) {
        if (world.uniqueId === params.executionContextUniqueId) {
          this.worlds.delete(frameId);
        }
      }
      return;
    }

    if (method === "Page.frameNavigated" && !params.frame.parentId) {
      this.mainFrameId = params.frame.id;
      this.activeFrame = null;
      this.documentSince = Date.now();
      this.refByNode.clear();
      this.refs.clear();
      this.emit("world");
      return;
    }

    if (method === "Runtime.consoleAPICalled") {
      this.recordConsole({
        level: toConsoleLevel(params.type),
        type: "console",
        text: params.args.map(formatRemoteValue).join(" ")
      });
      return;
    }

    if (method === "Runtime.exceptionThrown") {
      const { columnNumber, exception, lineNumber, text, url } = params.exceptionDetails;
      this.recordConsole({
        level: "error",
        type: "exception",
        text: exception ? `${text} ${formatRemoteValue(exception).split("\n")[0]}` : text,
        source: url || null,
        line: lineNumber + 1,
        column: columnNumber + 1,
        stack: exception?.subtype === "error" ? exception.description : null
      });
      return;
    }

    if (method === "Log.entryAdded") {
      this.recordConsole({
        level: toConsoleLevel(params.entry.level),
        type: "browser",
        text: params.entry.text,
        source: params.entry.url || null,
        line: params.entry.lineNumber ?? null
      });
    }
  }

  recordConsole(entry) {
    this.consoleEntries.push({
      timestamp: new Date().toISOString(),
      url: this.view?.webContents.getURL() || null,
      ...entry
    });

    // Uncaught exceptions outlive a noisy console: the oldest entry that is not an exception is dropped first. Once
    // they fill more than half of the buffer, the oldest entry of any kind is dropped instead, so a page that keeps
    // throwing does not hide the rest of its console.
    if (this.consoleEntries.length > maxConsoleEntries) {
      const exceptions = this.consoleEntries.filter(item => item.type === "exception").length;
      const oldest = exceptions > maxConsoleEntries / 2 ? 0 : this.consoleEntries.findIndex(item => item.type !== "exception");

      this.consoleEntries.splice(oldest, 1);
    }
  }

  resizeView() {
    if (!this.window || !this.view) {
      return;
    }

    const bounds = this.window.getContentBounds();
    if (this.emulationMode === "none") {
      this.emulationFrame = null;
      this.emulationScale = 1;
      this.view.setBounds({
        x: 0,
        y: toolbarHeight,
        width: bounds.width,
        height: Math.max(0, bounds.height - toolbarHeight)
      });
      this.view.setAutoResize({ width: true, height: true });
      return;
    }

    const frame = calculateEmulationFrame(bounds, this.emulationSize);
    this.emulationFrame = frame;
    this.emulationScale = frame.scale;
    this.view.setBounds(frame.view);
    this.view.setAutoResize({ width: false, height: false });
    this.applyEmulationMetrics().catch(error => process.stderr.write(`${error.stack || error.message || error}\n`));
  }

  async waitUntilReady(timeoutMs = 15000) {
    const contents = this.view?.webContents;
    if (!contents || contents.isDestroyed()) {
      return;
    }

    // A dialog opened by a page that is still loading holds the load until it is answered, so the wait ends with it.
    if (!contents.isLoading() || this.pendingDialog) {
      this.ready = true;
      return;
    }

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off("ready", onReady);
        this.off("dialog", onReady);
        contents.off("did-stop-loading", onReady);
        contents.off("did-fail-load", onReady);
        reject(new Error(`Browser session did not become ready within ${timeoutMs / 1000} seconds.`));
      }, timeoutMs);
      const onReady = () => {
        clearTimeout(timer);
        this.ready = true;
        this.off("ready", onReady);
        this.off("dialog", onReady);
        contents.off("did-stop-loading", onReady);
        contents.off("did-fail-load", onReady);
        resolve();
      };
      this.once("ready", onReady);
      this.once("dialog", onReady);
      contents.once("did-stop-loading", onReady);
      contents.once("did-fail-load", onReady);
    });
  }

  async loadUrlWithTimeout(url, timeoutMs = defaultNavigationTimeoutMs) {
    const contents = this.view?.webContents;
    if (this.closed || !contents || contents.isDestroyed()) {
      throw new Error("Browser session is closed.");
    }

    this.pendingDialog?.dismiss();
    await this.trackLoading(new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback, value) => {
        if (settled) {
          return;
        }

        settled = true;
        clearTimeout(timer);
        this.off("closed", onClosed);
        this.off("dialog", onDialog);
        callback(value);
      };
      const onClosed = () => finish(reject, new Error("Browser session was closed before navigation finished."));
      // The load only finishes after the dialog is answered, which takes another tool call.
      const onDialog = () => finish(resolve);
      const timer = setTimeout(() => {
        if (!contents.isDestroyed() && contents.isLoading()) {
          contents.stop();
        }
        finish(reject, new Error(`Browser session navigation did not finish within ${timeoutMs} milliseconds.`));
      }, timeoutMs);

      this.once("closed", onClosed);
      this.once("dialog", onDialog);
      contents.loadURL(url).then(
        () => finish(resolve),
        error => {
          if (String(error?.message || error).includes("ERR_ABORTED")) {
            finish(resolve);
            return;
          }

          finish(reject, error);
        }
      );
    }));
  }

  async trackLoading(loading) {
    this.loading = loading;
    try {
      return await loading;
    } finally {
      this.loading = null;
    }
  }

  async runActions(code, timeoutMs = defaultActionTimeoutMs) {
    await this.waitUntilReady();
    this.runningActions++;
    this.blockedAction = null;
    this.deadline = Date.now() + normalizeTimeoutMs(timeoutMs);
    this.updateWindowState();

    // Every result leaves through here, so a password typed by browser.auth("login") is redacted whatever returns it.
    const format = value => formatToolContent(value, this.network);

    try {
      const returnsSnapshotOnly = /^\s*return\s+(?:await\s+)?browser\.snapshot\([^)]*\)\s*;?\s*$/.test(code);
      if (this.pendingDialog) {
        return format(await this.withPostActionSnapshot(this.handlePendingDialogCommand(code)));
      }

      const result = await this.executeScriptUntilDialog(code, normalizeTimeoutMs(timeoutMs));
      if (result?.type === "__browserMcpRuntimeDialog") {
        return format(await this.withPostActionSnapshot(this.openRuntimeDialog(result.dialog)));
      }
      if (result?.timedOut && !result.pendingDialog) {
        const recovery = await this.recoverTimedOutAction();
        return format(await this.withPostActionSnapshot({
          ...result,
          recovered: true,
          message: `${result.message} ${recovery}`
        }));
      }

      if (returnsSnapshotOnly) {
        return format({ result });
      }

      return format(await this.withPostActionSnapshot(result));
    } catch (error) {
      if (error.message === this.blockedAction?.message) {
        return format(await this.withPostActionSnapshot(this.blockedAction));
      }

      if (this.pendingDialog) {
        return format(await this.withPostActionSnapshot({
          ok: false,
          pendingDialog: this.getPendingDialogSnapshot(),
          message: "A JavaScript dialog is pending. Resolve it with browser.setDialog(value) or browser.dismissDialog()."
        }));
      }

      // The debugger reports a page that closed itself before the view is marked as destroyed.
      if (this.closed || !this.view || this.view.webContents.isDestroyed() || error.message === "target closed while handling command") {
        throw new Error("The browser session was closed while the action was running.");
      }

      error.message = this.network.redact(error.message);
      throw error;
    } finally {
      if (--this.runningActions === 0 && !this.pendingDialog) {
        this.send("Runtime.releaseObjectGroup", { objectGroup }).catch(() => { });
      }
      this.updateWindowState();
    }
  }

  async withPostActionSnapshot(result) {
    const postActionSnapshot = await this.capturePostActionSnapshot();
    const lateDialog = result?.pendingDialog ? null : this.getPendingDialogSnapshot();

    return {
      result,
      ...(lateDialog ? { pendingDialog: lateDialog } : {}),
      postActionSnapshot
    };
  }

  async capturePostActionSnapshot() {
    const skipped = { ok: false, message: "Post-action snapshot skipped while a JavaScript dialog is pending." };
    if (!this.pendingDialog) {
      await sleep(postActionSnapshotDelayMs);
    }

    if (this.pendingDialog) {
      return skipped;
    }

    // A dialog opened after the script returned, for example by a timer, blocks the page and the snapshot with it.
    // So does a page that goes back into a synchronous loop after the reload that recovered it.
    const waiting = new AbortController();
    const snapshot = this.waitUntilReady(postActionSnapshotTimeoutMs).then(() => commands.snapshot(this));
    snapshot.catch(() => { });

    try {
      return await Promise.race([
        snapshot,
        once(this, "dialog", { signal: waiting.signal }).then(() => skipped, () => skipped),
        sleep(postActionSnapshotTimeoutMs).then(() => {
          throw new Error(`the page did not respond within ${postActionSnapshotTimeoutMs} milliseconds.`);
        })
      ]);
    } catch (error) {
      return {
        ok: false,
        message: `Post-action snapshot failed: ${error.message || String(error)}`
      };
    } finally {
      waiting.abort();
    }
  }

  handlePendingDialogCommand(code) {
    if (code.includes("browser.dismissDialog")) {
      return this.dismissDialog();
    }

    const parsed = tryGetSetDialogArgument(code);
    if (parsed.found) {
      return this.setDialog(parsed.value);
    }

    return {
      ok: false,
      pendingDialog: this.getPendingDialogSnapshot(),
      message: "A JavaScript dialog is pending. Resolve it with browser.setDialog(value) or browser.dismissDialog() before running page actions."
    };
  }

  openRuntimeDialog(dialog, event = null) {
    if (this.pendingDialog) {
      this.pendingDialog.dismiss();
    }

    const pending = new PendingDialog(dialog, event, () => {
      this.pendingDialog = null;
    });
    this.pendingDialog = pending;
    this.updateWindowState();
    this.emit("dialog");
    return {
      ok: false,
      pendingDialog: this.getPendingDialogSnapshot(),
      message: "A JavaScript dialog is pending. Resolve it with browser.setDialog(value) or browser.dismissDialog() before running page actions."
    };
  }

  async executeScriptUntilDialog(code, timeoutMs) {
    this.lastCommand = null;
    const execution = this.worldContext()
      .then(world => evaluate(this, `${runtimeScript}\nwindow.__browserMcpRun(async browser => {\n${code}\n});`, { uniqueContextId: world.uniqueId, userGesture: true }))
      .catch(error => {
        if (!contextLostPattern.test(error.message)) {
          throw error;
        }

        const navigated = {
          navigated: true,
          message: "The page loaded another document, so the script stopped before returning. Continue in a follow-up tool call."
        };

        return this.lastCommand ? this.lastCommand.catch(() => navigated) : navigated;
      });
    execution.catch(() => { });

    let timeoutTimer = null;
    let removeDialogListener = null;
    const dialog = new Promise(resolve => {
      const onDialog = () => resolve({
        ok: false,
        pendingDialog: this.getPendingDialogSnapshot(),
        message: "A JavaScript dialog is pending. Resolve it with browser.setDialog(value) or browser.dismissDialog()."
      });
      removeDialogListener = () => this.off("dialog", onDialog);
      this.once("dialog", onDialog);
    });
    const timeout = new Promise(resolve => {
      timeoutTimer = setTimeout(() => resolve({
        ok: false,
        pendingDialog: this.getPendingDialogSnapshot(),
        timedOut: true,
        timeoutMs,
        message: this.pendingDialog
          ? "Action timed out while a JavaScript dialog is pending. Resolve it with browser.setDialog(value) or browser.dismissDialog()."
          : `Action timed out after ${timeoutMs} milliseconds.`
      }), timeoutMs);
    });

    try {
      return await Promise.race([execution, dialog, timeout]);
    } finally {
      clearTimeout(timeoutTimer);
      removeDialogListener?.();

      // Keys and buttons left down by one script would change every later click and keystroke in the session.
      if (!this.pendingDialog) {
        releaseInput(this).catch(() => { });
      }
    }
  }

  async recoverTimedOutAction() {
    if (!this.view || this.view.webContents.isDestroyed()) {
      return "The browser session is closed.";
    }

    // A helper that is still loading a document is not a stuck script. Reloading would drop that navigation and
    // bring the previous page back, so the load is left to finish within its own timeout.
    if (this.loading) {
      await this.loading.catch(() => { });
      return "The navigation it started was left to finish.";
    }

    // A page stuck in synchronous script never handles the reload, so that script is terminated first. A page that
    // still answers, or whose process crashed, is only reloaded.
    const crashed = this.view.webContents.isCrashed();
    const stuck = !crashed && await Promise.race([
      this.send("Runtime.evaluate", { expression: "0" }).then(() => false, () => false),
      sleep(stuckScriptProbeMs).then(() => true)
    ]);

    if (stuck) {
      await Promise.race([this.send("Runtime.terminateExecution").catch(() => { }), sleep(stuckScriptProbeMs)]);
    }

    this.ready = false;
    const loaded = new Promise(resolve => {
      const timer = setTimeout(resolve, 5000);
      this.view.webContents.once("did-stop-loading", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.view.webContents.reloadIgnoringCache();
    await loaded;
    this.ready = true;
    this.updateWindowState();

    return crashed ? "The page process had crashed, so the page was reloaded." : "The page was reloaded to stop the timed-out script.";
  }

  executeRuntimeScript(script) {
    const contents = this.view.webContents;
    if (typeof contents.executeJavaScriptInIsolatedWorld === "function") {
      return contents.executeJavaScriptInIsolatedWorld(runtimeWorldId, [{ code: script }], true);
    }

    return contents.executeJavaScript(script, true);
  }

  getPendingDialogSnapshot() {
    return this.pendingDialog ? this.pendingDialog.toSnapshot() : null;
  }

  setDialog(value) {
    if (!this.pendingDialog) {
      throw new Error("No pending JavaScript dialog.");
    }

    const snapshot = this.pendingDialog.toSnapshot();
    this.pendingDialog.set(value);
    this.updateWindowState();
    return { ok: true, dialog: snapshot, action: "set" };
  }

  dismissDialog() {
    if (!this.pendingDialog) {
      throw new Error("No pending JavaScript dialog.");
    }

    const snapshot = this.pendingDialog.toSnapshot();
    this.pendingDialog.dismiss();
    this.updateWindowState();
    return { ok: true, dialog: snapshot, action: "dismiss" };
  }

  async captureScreenshot() {
    await this.waitUntilReady();
    if (!this.window || !this.view || this.window.isDestroyed() || this.view.webContents.isDestroyed()) {
      throw new Error("Screenshot capture failed: browser session is not available.");
    }

    const bounds = this.view.getBounds();
    if (bounds.width <= 0 || bounds.height <= 0) {
      throw new Error(`Screenshot capture failed: BrowserView has no captureable area (${bounds.width}x${bounds.height}).`);
    }

    let data = null;
    const windowState = this.window.isMinimized()
      ? "minimized"
      : this.window.isVisible()
        ? "visible"
        : "hidden";

    try {
      const image = await this.view.webContents.capturePage();
      const size = image?.getSize?.() || { width: 0, height: 0 };
      if (!image || image.isEmpty() || size.width <= 0 || size.height <= 0) {
        throw new Error(`Electron returned an empty image (view ${bounds.width}x${bounds.height}, window ${windowState}).`);
      }

      data = image.toPNG();
    } catch (error) {
      const screenshot = await this.send("Page.captureScreenshot", {
        captureBeyondViewport: false,
        format: "png",
        fromSurface: true
      });
      data = Buffer.from(screenshot.data, "base64");
      if (!data.length) {
        throw new Error(`Screenshot capture failed: ${error.message || String(error)}. DevTools fallback returned empty PNG data.`);
      }
    }

    if (data.length < pngSignature.length || data.subarray(0, pngSignature.length).compare(pngSignature) !== 0) {
      throw new Error(`Screenshot capture failed: Electron returned invalid PNG data (${data.length} bytes).`);
    }

    const dir = path.join(app.getPath("temp"), "browser-mcp-screenshots");
    const file = path.join(dir, `session-${this.id}-${Date.now()}.png`);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file, data);

    return {
      __browserMcpScreenshot: true,
      path: file,
      mimeType: "image/png",
      data: data.toString("base64")
    };
  }

  async copyScreenshot(mode) {
    try {
      this.showToolbarToast(getScreenshotStartMessage(mode));
      await this.waitUntilReady();

      const image = mode === "fullPage"
        ? await this.captureFullPageImage()
        : await this.captureVisibleImage(mode);
      if (image && !image.isEmpty()) {
        clipboard.writeImage(image);
        this.showToolbarToast(mode === "annotations" ? "Annotations copied to clipboard." : "Screenshot copied to clipboard.");
        return { ok: true };
      }

      this.showToolbarToast("Capture canceled.");
      return { ok: false };
    } catch (error) {
      this.showToolbarToast("Capture failed.");
      throw error;
    }
  }

  showToolbarToast(message) {
    if (!this.window || this.window.isDestroyed()) {
      return;
    }

    this.window.webContents.send("browser-mcp:toast", message);
  }

  async captureVisibleImage(mode) {
    if (mode === "visible" || mode === "annotations") {
      return await this.view.webContents.capturePage();
    }

    const rect = mode === "region"
      ? await this.selectCaptureRegion()
      : await this.selectCaptureElement();
    if (!rect) {
      return null;
    }

    await this.executeRuntimeScript(`
      new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    `);
    return await this.view.webContents.capturePage(rect);
  }

  async captureFullPageImage() {
    const { contentSize } = await this.send("Page.getLayoutMetrics");
    const screenshot = await this.send("Page.captureScreenshot", {
      captureBeyondViewport: true,
      format: "png",
      fromSurface: true,
      clip: {
        x: 0,
        y: 0,
        width: Math.max(1, Math.ceil(contentSize.width)),
        height: Math.max(1, Math.ceil(contentSize.height)),
        scale: 1
      }
    });

    return nativeImage.createFromBuffer(Buffer.from(screenshot.data, "base64"));
  }

  async selectCaptureRegion() {
    const rect = await this.executeRuntimeScript(captureRegionScript);
    return normalizeCaptureRect(rect);
  }

  async selectCaptureElement() {
    const rect = await this.executeRuntimeScript(captureElementScript);
    return normalizeCaptureRect(rect);
  }

  async exportSessionData() {
    await this.waitUntilReady();
    const contents = this.view.webContents;
    const url = contents.getURL();
    const [{ localStorage: localItems, sessionStorage: sessionItems, jsCookies }] = await this.executeRuntimeScript(`[
      {
        localStorage: Object.fromEntries(Object.entries(localStorage)),
        sessionStorage: Object.fromEntries(Object.entries(sessionStorage)),
        jsCookies: document.cookie
      }
    ]`);
    const cookies = /^https?:\/\//i.test(url) ? await contents.session.cookies.get({ url }) : [];

    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      url,
      localStorage: localItems,
      sessionStorage: sessionItems,
      jsCookies,
      cookies
    };
  }

  async importSessionData(value) {
    const payload = typeof value === "string" ? JSON.parse(value) : value;
    if (!payload || typeof payload.url !== "string") {
      throw new Error("Invalid session JSON.");
    }

    const cookies = Array.isArray(payload.cookies) ? payload.cookies : [];
    await Promise.all(cookies.map(cookie => this.view.webContents.session.cookies.set(toElectronCookieDetails(cookie, payload.url))));
    await this.navigate(payload.url);

    // A page that opens a dialog while it loads cannot run the storage script until the dialog is answered. The page
    // is reloaded below, so the dialog opens again and the next tool call reports it. A page that opens the dialog
    // again every time it is dismissed keeps its dialog, and the import goes on once that dialog is answered.
    let dismissed = 0;
    const dismiss = () => {
      if (dismissed++ < maxImportDialogs) {
        this.pendingDialog?.dismiss();
      } else {
        this.emit("import-blocked");
      }
    };
    this.on("dialog", dismiss);
    try {
      if (this.pendingDialog) {
        dismiss();
      }

      await this.executeRuntimeScript(`
        localStorage.clear();
        sessionStorage.clear();
        for (const [key, value] of Object.entries(${JSON.stringify(payload.localStorage || {})})) {
          localStorage.setItem(key, value);
        }
        for (const [key, value] of Object.entries(${JSON.stringify(payload.sessionStorage || {})})) {
          sessionStorage.setItem(key, value);
        }
        true;
      `);
    } finally {
      this.off("dialog", dismiss);
    }

    this.reload();

    return { ok: true, cookies: cookies.length, url: payload.url };
  }

  showSessionManager(mode) {
    if (!this.window || this.window.isDestroyed()) {
      return;
    }

    const dialog = new BrowserWindow({
      width: 720,
      height: 560,
      minWidth: 520,
      minHeight: 380,
      modal: true,
      parent: this.window,
      title: "Manage session",
      webPreferences: {
        contextIsolation: false,
        nodeIntegration: true
      }
    });
    dialog.setMenu(null);
    dialog.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(createSessionManagerHtml(this.id, mode))}`);
  }

  openDevTools() {
    if (!this.view || this.view.webContents.isDestroyed()) {
      return;
    }

    this.view.webContents.openDevTools({ mode: "detach", activate: true });
  }

  async navigate(url) {
    const normalizedUrl = normalizeNavigationUrl(url);
    await this.loadUrlWithTimeout(normalizedUrl);
    const contents = this.view?.webContents;
    if (!contents || contents.isDestroyed()) {
      throw new Error("Browser session was closed before navigation finished.");
    }
    this.ready = true;
    this.updateWindowState();
    return { ok: true, url: contents.getURL() || normalizedUrl };
  }

  goToOffset(offset) {
    this.pendingDialog?.dismiss();

    const history = this.view.webContents.navigationHistory;
    if (history.canGoToOffset(offset)) {
      history.goToOffset(offset);
    }
  }

  async settleNavigation(trigger) {
    const contents = this.view.webContents;
    let kind = "none";
    const onStart = event => {
      if (event.isMainFrame) {
        kind = event.isSameDocument ? "same-document" : "document";
      }
    };

    contents.on("did-start-navigation", onStart);
    try {
      await trigger();
      await new Promise(resolve => setTimeout(resolve, navigationGraceMs));
      if (kind === "document") {
        await this.trackLoading(this.waitUntilReady(defaultNavigationTimeoutMs));
      }
    } finally {
      contents.off("did-start-navigation", onStart);
    }

    return kind;
  }

  reload() {
    this.pendingDialog?.dismiss();
    this.view.webContents.reload();
  }

  async setEmulation(mode) {
    const contents = this.view.webContents;
    const normalized = ["none", "tablet", "mobile"].includes(mode) ? mode : "none";

    if (normalized === "none") {
      contents.setUserAgent(this.defaultUserAgent);
      await this.send("Emulation.clearDeviceMetricsOverride");
      await this.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      this.emulationMode = normalized;
      this.resizeView();
      this.updateWindowState();
      return this.getViewportState();
    }

    this.emulationSize = normalized === "mobile"
      ? { width: 390, height: 844 }
      : { width: 820, height: 1180 };
    this.emulationMode = normalized;
    this.resizeView();
    contents.setUserAgent(normalized === "mobile" ? mobileUserAgent : tabletUserAgent);
    await this.applyEmulationMetrics();
    this.updateWindowState();
    return this.getViewportState();
  }

  async resizeEmulatedContent(width, height) {
    if (this.emulationMode === "none") {
      return this.getViewportState();
    }

    this.emulationSize = {
      width: clamp(Math.round(Number(width)), minEmulationWidth, maxEmulationWidth),
      height: clamp(Math.round(Number(height)), minEmulationHeight, maxEmulationHeight)
    };
    this.resizeView();
    await this.applyEmulationMetrics();
    this.updateWindowState();
    return this.getViewportState();
  }

  async setViewport(width, height) {
    if (this.emulationMode === "none") {
      await this.setEmulation("mobile");
    }

    return await this.resizeEmulatedContent(width, height);
  }

  async applyEmulationMetrics() {
    if (!this.view || this.view.webContents.isDestroyed() || this.emulationMode === "none") {
      return;
    }

    await this.send("Emulation.setDeviceMetricsOverride", {
      width: this.emulationSize.width,
      height: this.emulationSize.height,
      deviceScaleFactor: this.emulationMode === "mobile" ? 3 : 2,
      mobile: true,
      scale: this.emulationScale
    });
    await this.send("Emulation.setTouchEmulationEnabled", { enabled: true, configuration: "mobile" });
  }

  async setColorScheme(scheme, reducedMotion = this.reducedMotion) {
    const normalized = ["dark", "light"].includes(scheme) ? scheme : "default";
    await this.send("Emulation.setEmulatedMedia", {
      features: [
        ...(normalized === "default" ? [] : [{ name: "prefers-color-scheme", value: normalized }]),
        ...(reducedMotion ? [{ name: "prefers-reduced-motion", value: "reduce" }] : [])
      ]
    });
    this.colorScheme = normalized;
    this.reducedMotion = Boolean(reducedMotion);
    return this.getViewportState();
  }

  getViewportState() {
    const viewBounds = this.view?.getBounds?.() || null;
    return {
      colorScheme: this.colorScheme,
      emulation: this.emulationMode,
      scale: this.emulationScale,
      viewport: this.emulationMode === "none"
        ? {
            width: viewBounds?.width ?? null,
            height: viewBounds?.height ?? null
          }
        : {
            width: this.emulationSize.width,
            height: this.emulationSize.height
          }
    };
  }

  async clearCurrentDomainData() {
    const origin = this.getCurrentOrigin();
    if (!origin) {
      return;
    }

    await this.view.webContents.session.clearStorageData({ origin });
    await this.view.webContents.session.clearCache();
    this.reload();
  }

  async clearAllSitesData() {
    await this.view.webContents.session.clearStorageData();
    await this.view.webContents.session.clearCache();
    this.reload();
  }

  getCurrentOrigin() {
    try {
      const url = new URL(this.view.webContents.getURL());
      return url.origin === "null" ? null : url.origin;
    } catch {
      return null;
    }
  }

  getCurrentDomainLabel() {
    try {
      return new URL(this.view.webContents.getURL()).hostname || "current domain";
    } catch {
      return "current domain";
    }
  }

  updateWindowState() {
    if (!this.window || !this.view || this.window.isDestroyed()) {
      return;
    }

    const contents = this.view.webContents;
    const state = {
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(),
      id: this.id,
      isLoading: contents.isLoading(),
      pendingDialog: this.getPendingDialogSnapshot(),
      title: contents.getTitle() || this.title,
      url: contents.getURL(),
      emulation: this.emulationMode === "none"
        ? null
        : {
            frame: this.emulationFrame?.frame ?? null,
            scale: this.emulationScale,
            size: this.emulationSize
          }
    };
    this.title = state.title || "Document";
    this.window.setTitle(this.title);
    this.window.webContents.send("browser-mcp:state", state);
    this.manager.publishContext();
    this.manager.updateTrayMenu();
  }

  getContext() {
    const contents = this.view?.webContents;
    const url = contents && !contents.isDestroyed() ? contents.getURL() : this.startUrl;
    return {
      process_id: process.pid,
      session_id: this.id,
      state: this.getState(),
      title: this.network.redact(this.title),
      url: stripQuery(this.network.redact(url))
    };
  }

  getState() {
    if (this.pendingDialog) {
      return "user_input";
    }

    const contents = this.view?.webContents;
    if (this.runningActions > 0 || (contents && !contents.isDestroyed() && contents.isLoading())) {
      return "waiting";
    }

    return "idle";
  }

  async updateFavicon(favicons) {
    if (!this.window || !favicons?.length) {
      return;
    }

    try {
      const response = await fetch(favicons[0]);
      const buffer = Buffer.from(await response.arrayBuffer());
      const icon = nativeImage.createFromBuffer(buffer);
      if (!icon.isEmpty()) {
        this.window.setIcon(icon);
      }
    } catch {
    }
  }

  close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.emit("closed");

    const window = this.window;
    this.manager.unregister(this);
    this.pendingDialog?.dismiss();
    this.pendingDialog = null;
    this.view = null;
    this.window = null;

    if (window && !window.isDestroyed()) {
      window.destroy();
    }
  }
}

class PendingDialog {
  constructor(details, event, onDone) {
    this.defaultValue = details.defaultPromptText ?? details.defaultValue ?? null;
    this.event = event;
    this.message = details.message || "";
    this.onDone = onDone;
    this.resolved = false;
    this.timer = setTimeout(() => this.dismiss(), 5 * 60 * 1000);
    this.type = details.type || "alert";
  }

  set(value) {
    if (!this.event) {
      this.finish(() => { });
      return;
    }

    this.finish(() => {
      if (this.type === "prompt") {
        this.event.respond(true, value == null ? "" : String(value));
      } else if (this.type === "confirm") {
        this.event.respond(Boolean(value));
      } else {
        this.event.respond(true);
      }
    });
  }

  dismiss() {
    if (!this.event) {
      this.finish(() => { });
      return;
    }

    this.finish(() => this.event.respond(false));
  }

  finish(respond) {
    if (this.resolved) {
      return;
    }

    this.resolved = true;
    clearTimeout(this.timer);
    respond();
    this.onDone();
  }

  toSnapshot() {
    return {
      type: this.type,
      message: this.message,
      defaultValue: this.defaultValue
    };
  }
}

function toConsoleLevel(value) {
  return { assert: "error", debug: "debug", error: "error", info: "info", verbose: "debug", warning: "warn" }[value] || "log";
}

function formatRemoteValue(value) {
  if (value.type === "string") {
    return value.value;
  }

  if (value.subtype === "error" || !value.preview) {
    return value.description ?? String(value.unserializableValue ?? value.value);
  }

  const isArray = value.subtype === "array";
  const body = value.preview.properties.map(property => isArray ? property.value : `${property.name}: ${property.value}`).join(", ");

  return isArray ? `[${body}]` : `{${body}}`;
}

function normalizeNavigationUrl(url) {
  const text = String(url || "").trim();
  if (!text) {
    return "about:blank";
  }

  if (/^javascript:/i.test(text)) {
    throw new Error("browser.navigate does not run javascript: URLs. Put the code in the script itself.");
  }

  if (text === "about:blank" || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)) {
    return text;
  }

  return `https://${text}`;
}

function calculateEmulationFrame(bounds, size) {
  const availableWidth = Math.max(1, bounds.width);
  const availableHeight = Math.max(1, bounds.height - toolbarHeight);
  const maxWidth = Math.max(1, availableWidth - (emulationStageMargin * 2) - (emulationFramePadding * 2));
  const maxHeight = Math.max(1, availableHeight - (emulationStageMargin * 2) - (emulationFramePadding * 2));
  const scale = Math.min(1, maxWidth / size.width, maxHeight / size.height);
  const viewWidth = Math.max(1, Math.floor(size.width * scale));
  const viewHeight = Math.max(1, Math.floor(size.height * scale));
  const frameWidth = viewWidth + (emulationFramePadding * 2);
  const frameHeight = viewHeight + (emulationFramePadding * 2);
  const frameX = Math.max(0, Math.floor((availableWidth - frameWidth) / 2));
  const frameY = toolbarHeight + Math.max(0, Math.floor((availableHeight - frameHeight) / 2));

  return {
    scale,
    frame: {
      x: frameX,
      y: frameY,
      width: frameWidth,
      height: frameHeight
    },
    view: {
      x: frameX + emulationFramePadding,
      y: frameY + emulationFramePadding,
      width: viewWidth,
      height: viewHeight
    }
  };
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) {
    return min;
  }

  return Math.min(max, Math.max(min, value));
}

function getScreenshotStartMessage(mode) {
  return {
    annotations: "Copying annotations...",
    element: "Click an element to capture.",
    fullPage: "Capturing full page...",
    region: "Drag to select a region.",
    visible: "Capturing visible area..."
  }[mode] || "Capturing...";
}

function normalizeCaptureRect(rect) {
  if (!rect) {
    return null;
  }

  const x = Math.max(0, Math.floor(Number(rect.x)));
  const y = Math.max(0, Math.floor(Number(rect.y)));
  const width = Math.floor(Number(rect.width));
  const height = Math.floor(Number(rect.height));
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height) || width < 2 || height < 2) {
    return null;
  }

  return { x, y, width, height };
}

function toElectronCookieDetails(cookie, fallbackUrl) {
  const details = {
    url: cookieToUrl(cookie, fallbackUrl),
    name: cookie.name,
    value: cookie.value,
    path: cookie.path || "/",
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly)
  };

  if (cookie.domain && !cookie.hostOnly) {
    details.domain = cookie.domain;
  }
  if (!cookie.session && Number.isFinite(cookie.expirationDate)) {
    details.expirationDate = cookie.expirationDate;
  }
  if (cookie.sameSite && cookie.sameSite !== "unspecified") {
    details.sameSite = cookie.sameSite;
  }

  return details;
}

function cookieToUrl(cookie, fallbackUrl) {
  const fallback = new URL(fallbackUrl);
  const protocol = cookie.secure ? "https:" : fallback.protocol;
  const host = String(cookie.domain || fallback.hostname).replace(/^\./, "");
  return `${protocol}//${host}${cookie.path || "/"}`;
}

function tryGetSetDialogArgument(code) {
  const marker = "browser.setDialog(";
  const markerIndex = code.indexOf(marker);
  if (markerIndex < 0) {
    return { found: false, value: null };
  }

  let depth = 1;
  let escaped = false;
  let inString = false;
  let quote = "";
  const startIndex = markerIndex + marker.length;

  for (let index = startIndex; index < code.length; index++) {
    const character = code[index];

    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (character === "\\\\") {
        escaped = true;
        continue;
      }
      if (character === quote) {
        inString = false;
      }
      continue;
    }

    if (character === '"' || character === "'") {
      inString = true;
      quote = character;
      continue;
    }

    if (character === "(") {
      depth++;
      continue;
    }

    if (character !== ")") {
      continue;
    }

    depth--;
    if (depth === 0) {
      return {
        found: true,
        value: parseDialogArgument(code.slice(startIndex, index).trim())
      };
    }
  }

  return { found: false, value: null };
}

function parseDialogArgument(argument) {
  if (!argument || argument === "undefined" || argument === "null") {
    return null;
  }

  if (argument === "true" || argument === "false") {
    return argument === "true";
  }

  if (argument.length >= 2 && argument[0] === "'" && argument.at(-1) === "'") {
    return argument.slice(1, -1).replaceAll("\\'", "'").replaceAll("\\\\", "\\");
  }

  try {
    return JSON.parse(argument);
  } catch {
    return argument;
  }
}

function normalizeTimeoutMs(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    return defaultActionTimeoutMs;
  }

  return Math.min(Math.max(Math.round(number), 100), 5 * 60 * 1000);
}

function formatToolContent(value, network) {
  const images = [];
  const cleaned = collectScreenshots(value, images);
  const text = valueToText(cleaned, images, network);
  return { text, images };
}

function collectScreenshots(value, images) {
  if (!value || typeof value !== "object") {
    return value;
  }

  if (value.__browserMcpScreenshot) {
    images.push({ data: value.data, mimeType: value.mimeType });
    return { path: value.path, mimeType: value.mimeType };
  }

  if (Array.isArray(value)) {
    return value.map(item => collectScreenshots(item, images));
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, collectScreenshots(item, images)])
  );
}

function valueToText(value, images, network) {
  if (typeof value === "string") {
    return network.redact(value);
  }

  if (value === undefined) {
    return images.length ? "Screenshot captured." : "";
  }

  return network.stringify(value);
}

module.exports = { BrowserSessionManager };
