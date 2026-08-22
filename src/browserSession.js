const fsSync = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { app, BrowserView, BrowserWindow, clipboard, dialog: electronDialog, ipcMain, Menu, nativeImage, Tray } = require("electron");
const { createBrowserRuntimeScript } = require("./browserRuntime");
const { removeProcessContext, writeProcessContext } = require("./sessionRegistry");

const toolbarHeight = 48;
const mobileUserAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const tabletUserAgent = "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const runtimeWorldId = 1001;
const defaultActionTimeoutMs = 8000;
const defaultNavigationTimeoutMs = 15000;
const defaultNetworkCaptureTimeoutMs = 5000;
const postActionSnapshotDelayMs = 500;
const maxNetworkRequestItems = 100;
const maxNetworkHeaderValueLength = 1200;
const maxNetworkPostDataLength = 6000;
const maxNetworkBodyLength = 12000;
const emulationFramePadding = 10;
const emulationStageMargin = 24;
const minEmulationWidth = 280;
const minEmulationHeight = 360;
const maxEmulationWidth = 1600;
const maxEmulationHeight = 2200;
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pageDialogRuntimeScript = `
(() => {
  if (window.__browserMcpPageDialogsInstalled) {
    return;
  }

  window.__browserMcpPageDialogsInstalled = true;
  const openDialog = (type, message, defaultValue = null) => {
    if (!window.__browserMcpHost?.openDialog) {
      throw new Error("Browser MCP host bridge is unavailable.");
    }

    return window.__browserMcpHost.openDialog({
      type,
      message: message == null ? "" : String(message),
      defaultValue
    });
  };

  window.alert = message => {
    openDialog("alert", message);
  };
  window.confirm = message => Boolean(openDialog("confirm", message));
  window.prompt = (message, defaultValue = "") => {
    const result = openDialog("prompt", message, defaultValue == null ? "" : String(defaultValue));
    return result == null ? null : String(result);
  };
})();
`;
const captureRegionScript = `
new Promise(resolve => {
  const overlay = document.createElement("div");
  const selection = document.createElement("div");
  let startX = 0;
  let startY = 0;
  let active = false;

  overlay.style.cssText = [
    "position:fixed",
    "inset:0",
    "z-index:2147483647",
    "cursor:crosshair",
    "background:rgba(0,0,0,0.08)"
  ].join(";");
  selection.style.cssText = [
    "position:fixed",
    "border:2px solid #2563eb",
    "background:rgba(37,99,235,0.18)",
    "display:none",
    "pointer-events:none"
  ].join(";");
  overlay.appendChild(selection);
  document.documentElement.appendChild(overlay);

  const cleanup = value => {
    document.removeEventListener("keydown", onKeyDown, true);
    overlay.removeEventListener("mousedown", onMouseDown, true);
    overlay.removeEventListener("mousemove", onMouseMove, true);
    overlay.removeEventListener("mouseup", onMouseUp, true);
    overlay.remove();
    resolve(value);
  };
  const update = (x, y) => {
    const left = Math.min(startX, x);
    const top = Math.min(startY, y);
    const width = Math.abs(x - startX);
    const height = Math.abs(y - startY);
    selection.style.display = "block";
    selection.style.left = left + "px";
    selection.style.top = top + "px";
    selection.style.width = width + "px";
    selection.style.height = height + "px";
  };
  const onMouseDown = event => {
    event.preventDefault();
    event.stopPropagation();
    active = true;
    startX = event.clientX;
    startY = event.clientY;
    update(startX, startY);
  };
  const onMouseMove = event => {
    if (!active) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    update(event.clientX, event.clientY);
  };
  const onMouseUp = event => {
    if (!active) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    active = false;
    const left = Math.min(startX, event.clientX);
    const top = Math.min(startY, event.clientY);
    cleanup({
      x: left,
      y: top,
      width: Math.abs(event.clientX - startX),
      height: Math.abs(event.clientY - startY)
    });
  };
  const onKeyDown = event => {
    if (event.key === "Escape") {
      event.preventDefault();
      cleanup(null);
    }
  };

  document.addEventListener("keydown", onKeyDown, true);
  overlay.addEventListener("mousedown", onMouseDown, true);
  overlay.addEventListener("mousemove", onMouseMove, true);
  overlay.addEventListener("mouseup", onMouseUp, true);
});
`;
const captureElementScript = `
new Promise(resolve => {
  const highlight = document.createElement("div");
  let current = null;

  highlight.style.cssText = [
    "position:fixed",
    "z-index:2147483647",
    "border:2px solid #2563eb",
    "background:rgba(37,99,235,0.14)",
    "pointer-events:none",
    "display:none"
  ].join(";");
  document.documentElement.appendChild(highlight);

  const cleanup = value => {
    document.removeEventListener("mousemove", onMouseMove, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKeyDown, true);
    highlight.remove();
    resolve(value);
  };
  const draw = element => {
    if (!element || element === document.documentElement || element === document.body) {
      highlight.style.display = "none";
      current = null;
      return;
    }

    current = element;
    const rect = element.getBoundingClientRect();
    highlight.style.display = "block";
    highlight.style.left = rect.left + "px";
    highlight.style.top = rect.top + "px";
    highlight.style.width = rect.width + "px";
    highlight.style.height = rect.height + "px";
  };
  const onMouseMove = event => {
    draw(document.elementFromPoint(event.clientX, event.clientY));
  };
  const onClick = event => {
    event.preventDefault();
    event.stopPropagation();
    if (!current) {
      cleanup(null);
      return;
    }

    const rect = current.getBoundingClientRect();
    cleanup({
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height
    });
  };
  const onKeyDown = event => {
    if (event.key === "Escape") {
      event.preventDefault();
      cleanup(null);
    }
  };

  document.addEventListener("mousemove", onMouseMove, true);
  document.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKeyDown, true);
});
`;
const annotationModeScript = `
(() => {
  if (window.__browserMcpAnnotations?.activate) {
    window.__browserMcpAnnotations.activate();
    return { active: true };
  }

  const style = document.createElement("style");
  const overlay = document.createElement("div");
  const draft = document.createElement("div");
  const panel = document.createElement("div");
  const copyButton = document.createElement("button");
  const doneButton = document.createElement("button");
  const annotations = [];
  let nextNumber = 1;
  let drag = null;
  let editor = null;

  style.textContent = [
    ".browser-mcp-annotation-overlay{background:rgba(15,23,42,0.025);cursor:crosshair;font:13px system-ui,sans-serif;inset:0;position:fixed;z-index:2147483647}",
    ".browser-mcp-annotation-overlay *{box-sizing:border-box}",
    ".browser-mcp-annotation-rect{background:transparent;border:2px solid #f97316;box-shadow:0 0 0 1px rgba(255,255,255,0.9);position:fixed;pointer-events:none}",
    ".browser-mcp-annotation-number{align-items:center;background:#f97316;color:#111827;display:flex;font-size:12px;font-weight:700;height:22px;justify-content:center;left:-2px;min-width:22px;padding:0 6px;position:absolute;top:-2px}",
    ".browser-mcp-annotation-note{background:#fff7ed;border:1px solid #fb923c;border-radius:8px;box-shadow:0 10px 28px rgba(15,23,42,0.2);color:#111827;line-height:1.35;max-width:280px;padding:8px 10px;position:fixed;white-space:pre-wrap;word-break:break-word}",
    ".browser-mcp-annotation-note-number{color:#9a3412;font-weight:700;margin-right:5px}",
    ".browser-mcp-annotation-editor{background:#fff;border:1px solid #f97316;border-radius:8px;box-shadow:0 14px 36px rgba(15,23,42,0.24);color:#111827;font:13px system-ui,sans-serif;line-height:1.35;outline:0;padding:8px;position:fixed;resize:none;z-index:2147483647}",
    ".browser-mcp-annotation-panel{align-items:center;background:rgba(17,24,39,0.92);border:1px solid rgba(255,255,255,0.16);border-radius:999px;bottom:14px;box-shadow:0 12px 32px rgba(15,23,42,0.28);color:#fff;cursor:default;display:flex;gap:8px;left:50%;padding:7px 9px;position:fixed;transform:translateX(-50%)}",
    ".browser-mcp-annotation-panel button{background:#fff;border:0;border-radius:999px;color:#111827;cursor:default;font:13px system-ui,sans-serif;height:30px;padding:0 12px;transition:background 140ms ease,transform 140ms ease}",
    ".browser-mcp-annotation-panel button:hover{background:#ffedd5}",
    ".browser-mcp-annotation-panel button:active{transform:scale(0.98)}",
    ".browser-mcp-annotation-panel button:disabled{cursor:not-allowed;opacity:0.55}",
    ".browser-mcp-annotation-panel button.browser-mcp-annotation-exit{background:rgba(255,255,255,0.16);color:#f3f4f6}",
    ".browser-mcp-annotation-panel button.browser-mcp-annotation-exit:hover{background:rgba(255,255,255,0.24)}",
    ".browser-mcp-annotation-overlay.browser-mcp-annotations-copying{background:transparent;cursor:default}",
    ".browser-mcp-annotation-overlay.browser-mcp-annotations-copying .browser-mcp-annotation-panel,.browser-mcp-annotation-overlay.browser-mcp-annotations-copying .browser-mcp-annotation-editor{display:none!important}"
  ].join("\\n");

  overlay.className = "browser-mcp-annotation-overlay";
  draft.className = "browser-mcp-annotation-rect";
  draft.style.display = "none";
  copyButton.type = "button";
  copyButton.textContent = "Copy annotations";
  doneButton.type = "button";
  doneButton.className = "browser-mcp-annotation-exit";
  doneButton.textContent = "Exit";
  panel.className = "browser-mcp-annotation-panel";
  panel.append(copyButton, doneButton);
  overlay.append(draft, panel);
  (document.head || document.documentElement).appendChild(style);
  document.documentElement.appendChild(overlay);

  const clampValue = (value, min, max) => Math.min(max, Math.max(min, value));
  const stopEvent = event => {
    event.preventDefault();
    event.stopPropagation();
  };
  const getPanelReserve = () => window.innerHeight > 180 ? 66 : 8;
  const normalizeRect = (startX, startY, endX, endY) => ({
    height: Math.abs(endY - startY),
    width: Math.abs(endX - startX),
    x: Math.min(startX, endX),
    y: Math.min(startY, endY)
  });
  const setRectStyle = (element, rect) => {
    element.style.left = rect.x + "px";
    element.style.top = rect.y + "px";
    element.style.width = rect.width + "px";
    element.style.height = rect.height + "px";
  };
  const positionBoxNearRect = (element, rect) => {
    const margin = 8;
    const gap = 8;
    const panelReserve = getPanelReserve();
    const viewportWidth = Math.max(1, window.innerWidth);
    const viewportHeight = Math.max(1, window.innerHeight);
    const boxWidth = Math.min(280, Math.max(120, viewportWidth - (margin * 2)));
    const boxHeight = Math.min(108, Math.max(52, viewportHeight - panelReserve - (margin * 2)));
    let x = rect.x + rect.width + gap;
    let y = rect.y;

    element.style.width = boxWidth + "px";
    element.style.height = boxHeight + "px";
    if (x + boxWidth > viewportWidth - margin) {
      x = rect.x - boxWidth - gap;
    }
    if (x < margin) {
      x = clampValue(rect.x, margin, Math.max(margin, viewportWidth - boxWidth - margin));
    }

    y = clampValue(y, margin, Math.max(margin, viewportHeight - panelReserve - boxHeight - margin));
    element.style.left = x + "px";
    element.style.top = y + "px";
  };
  const positionNote = annotation => {
    if (!annotation.noteElement) {
      return;
    }

    annotation.noteElement.style.left = "0";
    annotation.noteElement.style.top = "0";
    annotation.noteElement.style.maxWidth = Math.min(280, Math.max(120, window.innerWidth - 16)) + "px";
    const margin = 8;
    const gap = 8;
    const panelReserve = getPanelReserve();
    const width = annotation.noteElement.offsetWidth;
    const height = annotation.noteElement.offsetHeight;
    let x = annotation.x + annotation.width + gap;
    if (x + width > window.innerWidth - margin) {
      x = annotation.x - width - gap;
    }
    if (x < margin) {
      x = clampValue(annotation.x, margin, Math.max(margin, window.innerWidth - width - margin));
    }

    const y = clampValue(annotation.y, margin, Math.max(margin, window.innerHeight - panelReserve - height - margin));
    annotation.noteElement.style.left = x + "px";
    annotation.noteElement.style.top = y + "px";
  };
  const renderNote = annotation => {
    if (!annotation.text) {
      annotation.noteElement?.remove();
      annotation.noteElement = null;
      return;
    }

    if (!annotation.noteElement) {
      annotation.noteElement = document.createElement("div");
      annotation.noteElement.className = "browser-mcp-annotation-note";
      overlay.insertBefore(annotation.noteElement, panel);
    }

    annotation.noteElement.textContent = "";
    const number = document.createElement("span");
    number.className = "browser-mcp-annotation-note-number";
    number.textContent = annotation.number + ".";
    annotation.noteElement.append(number, document.createTextNode(" " + annotation.text));
    positionNote(annotation);
  };
  const commitEditor = () => {
    if (!editor) {
      return;
    }

    const current = editor;
    editor = null;
    current.annotation.text = current.textarea.value.trim();
    current.textarea.remove();
    renderNote(current.annotation);
  };
  const openEditor = annotation => {
    commitEditor();
    const textarea = document.createElement("textarea");
    textarea.className = "browser-mcp-annotation-editor";
    textarea.placeholder = "Annotation";
    textarea.spellcheck = true;
    textarea.value = annotation.text;
    editor = { annotation, textarea };
    overlay.appendChild(textarea);
    positionBoxNearRect(textarea, annotation);
    textarea.focus();
    textarea.addEventListener("keydown", event => {
      if (event.key === "Enter" && !event.shiftKey) {
        stopEvent(event);
        commitEditor();
      } else if (event.key === "Escape") {
        stopEvent(event);
        commitEditor();
        window.__browserMcpAnnotations.close();
      }
    }, true);
    textarea.addEventListener("blur", commitEditor);
  };
  const activate = () => {
    overlay.style.display = "block";
  };
  const close = () => {
    commitEditor();
    document.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("resize", onResize);
    window.removeEventListener("mouseup", onMouseUp, true);
    overlay.removeEventListener("mousedown", onMouseDown, true);
    overlay.removeEventListener("mousemove", onMouseMove, true);
    style.remove();
    overlay.remove();
    delete window.__browserMcpAnnotations;
  };

  function onKeyDown(event) {
    if (event.key === "Escape") {
      stopEvent(event);
      close();
    } else if (event.key.toLowerCase() === "c" && event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
      stopEvent(event);
      copyButton.click();
    }
  }
  function onResize() {
    if (editor) {
      positionBoxNearRect(editor.textarea, editor.annotation);
    }
    for (const annotation of annotations) {
      positionNote(annotation);
    }
  }
  function onMouseDown(event) {
    if (event.button !== 0 || event.target.closest(".browser-mcp-annotation-panel,.browser-mcp-annotation-editor")) {
      return;
    }

    stopEvent(event);
    commitEditor();
    drag = { startX: event.clientX, startY: event.clientY };
    setRectStyle(draft, normalizeRect(drag.startX, drag.startY, drag.startX, drag.startY));
    draft.style.display = "block";
  }
  function onMouseMove(event) {
    if (!drag) {
      return;
    }

    stopEvent(event);
    setRectStyle(draft, normalizeRect(drag.startX, drag.startY, event.clientX, event.clientY));
  }
  function onMouseUp(event) {
    if (!drag) {
      return;
    }

    stopEvent(event);
    const rect = normalizeRect(drag.startX, drag.startY, event.clientX, event.clientY);
    drag = null;
    draft.style.display = "none";
    if (rect.width < 4 || rect.height < 4) {
      return;
    }

    const rectElement = document.createElement("div");
    const number = document.createElement("div");
    const annotation = {
      height: rect.height,
      noteElement: null,
      number: nextNumber++,
      rectElement,
      text: "",
      width: rect.width,
      x: rect.x,
      y: rect.y
    };

    rectElement.className = "browser-mcp-annotation-rect";
    number.className = "browser-mcp-annotation-number";
    number.textContent = annotation.number;
    rectElement.appendChild(number);
    setRectStyle(rectElement, annotation);
    overlay.insertBefore(rectElement, panel);
    annotations.push(annotation);
    openEditor(annotation);
  }

  window.__browserMcpAnnotations = { activate, close };
  document.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("resize", onResize);
  window.addEventListener("mouseup", onMouseUp, true);
  overlay.addEventListener("mousedown", onMouseDown, true);
  overlay.addEventListener("mousemove", onMouseMove, true);
  panel.addEventListener("mousedown", stopEvent, true);
  panel.addEventListener("mousemove", event => event.stopPropagation(), true);
  copyButton.addEventListener("click", async event => {
    stopEvent(event);
    commitEditor();
    copyButton.disabled = true;
    overlay.classList.add("browser-mcp-annotations-copying");
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    try {
      await window.__browserMcpHost.copyAnnotations();
    } catch (error) {
      console.error(error);
    } finally {
      overlay.classList.remove("browser-mcp-annotations-copying");
      copyButton.disabled = false;
      close();
    }
  });
  doneButton.addEventListener("click", event => {
    stopEvent(event);
    close();
  });
  return { active: true };
})();
`;

class BrowserSessionManager {
  constructor({ dataDir, startUrl }) {
    this.dataDir = dataDir;
    this.nextId = 1;
    this.registryTimer = setInterval(() => this.publishContext(), 5000);
    this.sessions = new Map();
    this.startUrl = startUrl;
    this.tray = null;
    this.registerIpcHandlers();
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
      return {
        action: "started",
        process_id: process.pid,
        session_id: session.id,
        title: session.title
      };
    }

    if (action === "import") {
      const payload = args.session;
      if (!payload || typeof payload.url !== "string") {
        throw new Error("Argument session must contain a valid session payload.");
      }

      const session = await this.createSession("about:blank");
      try {
        const imported = await session.importSessionData(payload);
        await this.publishContext();
        this.updateTrayMenu();
        return {
          action: "imported",
          process_id: process.pid,
          session_id: session.id,
          title: session.title,
          ...imported
        };
      } catch (error) {
        session.close();
        throw error;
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

    return await this.getSessionFromArguments(args).runActions(args.code, args.timeout_ms);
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
    ipcMain.handle("browser-mcp:screenshot", async (_event, sessionId) => this.getSession(sessionId).captureScreenshot());
    ipcMain.handle("browser-mcp:copy-annotations", async (_event, sessionId) => this.getSession(sessionId).copyScreenshot("annotations"));
    ipcMain.handle("browser-mcp:export-session", async (_event, sessionId) => this.getSession(sessionId).exportSessionData());
    ipcMain.handle("browser-mcp:import-session", async (_event, sessionId, value) => this.getSession(sessionId).importSessionData(value));
    ipcMain.handle("browser-mcp:network-logs", async (_event, sessionId, options) => this.getSession(sessionId).getNetworkLogs(options));
    ipcMain.handle("browser-mcp:inspect-network-request", async (_event, sessionId, id) => this.getSession(sessionId).inspectNetworkRequest(id));
    ipcMain.handle("browser-mcp:set-dialog", async (_event, sessionId, value) => this.getSession(sessionId).setDialog(value));
    ipcMain.handle("browser-mcp:dismiss-dialog", async (_event, sessionId) => this.getSession(sessionId).dismissDialog());
    ipcMain.handle("browser-mcp:set-emulation-mode", async (_event, sessionId, mode) => this.getSession(sessionId).setEmulation(mode));
    ipcMain.handle("browser-mcp:set-viewport", async (_event, sessionId, width, height) => this.getSession(sessionId).setViewport(width, height));
    ipcMain.handle("browser-mcp:set-color-scheme-mode", async (_event, sessionId, scheme) => this.getSession(sessionId).setColorScheme(scheme));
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
      this.getSession(sessionId).openRuntimeDialog(dialog, runtimeEvent);
    });

    ipcMain.on("browser-mcp:navigate", (_event, sessionId, url) => {
      this.getSession(sessionId).navigate(url).catch(error => process.stderr.write(`${error.stack || error.message || error}\n`));
    });
    ipcMain.on("browser-mcp:back", (_event, sessionId) => this.getSession(sessionId).goBack());
    ipcMain.on("browser-mcp:forward", (_event, sessionId) => this.getSession(sessionId).goForward());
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
    this.closed = false;
    this.colorScheme = "default";
    this.defaultUserAgent = null;
    this.emulationFrame = null;
    this.emulationMode = "none";
    this.emulationScale = 1;
    this.emulationSize = { width: 390, height: 844 };
    this.id = id;
    this.manager = manager;
    this.networkCaptureError = null;
    this.networkCounter = 0;
    this.networkRequestIdsByCdpId = new Map();
    this.networkRequests = new Map();
    this.networkRequestOrder = [];
    this.onDebuggerDetach = null;
    this.onDebuggerMessage = null;
    this.pendingDialog = null;
    this.runningActions = 0;
    this.ready = false;
    this.startUrl = startUrl;
    this.title = "Document";
    this.view = null;
    this.window = null;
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
    await this.ensureNetworkCapture().catch(error => {
      this.networkCaptureError = error.message || String(error);
    });
    await this.loadUrlWithTimeout(this.startUrl);
    const contents = this.view?.webContents;
    if (!contents || contents.isDestroyed()) {
      throw new Error("Browser session was closed before it became ready.");
    }
    this.ready = true;
    this.title = contents.getTitle() || "Document";
    this.updateWindowState();
    await this.injectRuntime();
  }

  configureWebContents() {
    const contents = this.view.webContents;
    contents.setWindowOpenHandler(({ url }) => {
      this.manager.createSession(url).catch(error => process.stderr.write(`${error.stack || error.message || error}\n`));
      return { action: "deny" };
    });
    contents.on("dom-ready", () => this.injectRuntime().catch(() => { }));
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
      this.injectRuntime().catch(() => { });
    });
    contents.on("did-navigate", () => this.updateWindowState());
    contents.on("did-navigate-in-page", () => this.updateWindowState());
    contents.on("page-title-updated", (_event, title) => {
      this.title = title || "Document";
      this.updateWindowState();
    });
    contents.on("page-favicon-updated", (_event, favicons) => this.updateFavicon(favicons));
    contents.on("javascript-dialog-opening", (event, details) => this.handleDialog(event, details));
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

    if (!contents.isLoading()) {
      this.ready = true;
      return;
    }

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off("ready", onReady);
        contents.off("did-stop-loading", onReady);
        contents.off("did-fail-load", onReady);
        reject(new Error("Browser session did not become ready within 15 seconds."));
      }, timeoutMs);
      const onReady = () => {
        clearTimeout(timer);
        this.ready = true;
        this.off("ready", onReady);
        contents.off("did-stop-loading", onReady);
        contents.off("did-fail-load", onReady);
        resolve();
      };
      this.once("ready", onReady);
      contents.once("did-stop-loading", onReady);
      contents.once("did-fail-load", onReady);
    });
  }

  async loadUrlWithTimeout(url, timeoutMs = defaultNavigationTimeoutMs) {
    const contents = this.view?.webContents;
    if (this.closed || !contents || contents.isDestroyed()) {
      throw new Error("Browser session is closed.");
    }

    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback, value) => {
        if (settled) {
          return;
        }

        settled = true;
        clearTimeout(timer);
        this.off("closed", onClosed);
        callback(value);
      };
      const onClosed = () => finish(reject, new Error("Browser session was closed before navigation finished."));
      const timer = setTimeout(() => {
        if (!contents.isDestroyed() && contents.isLoading()) {
          contents.stop();
        }
        finish(reject, new Error(`Browser session navigation did not finish within ${timeoutMs} milliseconds.`));
      }, timeoutMs);

      this.once("closed", onClosed);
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
    });
  }

  async injectRuntime() {
    if (!this.view || this.view.webContents.isDestroyed()) {
      return;
    }

    await this.view.webContents.executeJavaScript(pageDialogRuntimeScript, true);
    await this.executeRuntimeScript(createBrowserRuntimeScript(JSON.stringify(this.getPendingDialogSnapshot())));
  }

  async runActions(code, timeoutMs = defaultActionTimeoutMs) {
    await this.waitUntilReady();
    this.runningActions++;
    this.updateWindowState();

    try {
      const returnsSnapshotOnly = /^\s*return\s+(?:await\s+)?browser\.snapshot\(\)\s*;?\s*$/.test(code);
      if (this.pendingDialog) {
        return formatToolContent(await this.withPostActionSnapshot(this.handlePendingDialogCommand(code)));
      }

      const script = `
${createBrowserRuntimeScript(JSON.stringify(this.getPendingDialogSnapshot()))}
window.__browserMcpRun(${JSON.stringify(code)});
`;

      const result = await this.executeScriptUntilDialog(script, normalizeTimeoutMs(timeoutMs));
      if (result?.type === "__browserMcpRuntimeDialog") {
        return formatToolContent(await this.withPostActionSnapshot(this.openRuntimeDialog(result.dialog)));
      }
      if (result?.type === "__browserMcpRuntimeNavigation") {
        return formatToolContent(await this.withPostActionSnapshot(await this.completeRuntimeNavigation(result)));
      }
      if (result?.timedOut && !result.pendingDialog) {
        await this.recoverTimedOutAction();
        return formatToolContent(await this.withPostActionSnapshot({
          ...result,
          recovered: true,
          message: `${result.message} The page was reloaded to stop the timed-out script.`
        }));
      }

      if (returnsSnapshotOnly) {
        return formatToolContent({ result });
      }

      return formatToolContent(await this.withPostActionSnapshot(result));
    } catch (error) {
      if (this.pendingDialog) {
        return formatToolContent(await this.withPostActionSnapshot({
          ok: false,
          pendingDialog: this.getPendingDialogSnapshot(),
          message: "A JavaScript dialog is pending. Resolve it with browser.setDialog(value) or browser.dismissDialog()."
        }));
      }

      throw error;
    } finally {
      this.runningActions--;
      this.updateWindowState();
    }
  }

  async withPostActionSnapshot(result) {
    if (result?.pendingDialog) {
      return {
        result,
        postActionSnapshot: {
          ok: false,
          message: "Post-action snapshot skipped while a JavaScript dialog is pending."
        }
      };
    }

    return {
      result,
      postActionSnapshot: await this.capturePostActionSnapshot()
    };
  }

  async capturePostActionSnapshot() {
    await new Promise(resolve => setTimeout(resolve, postActionSnapshotDelayMs));
    try {
      await this.waitUntilReady(5000);
      await this.injectRuntime();
      return await this.executeRuntimeScript(`
${createBrowserRuntimeScript(JSON.stringify(this.getPendingDialogSnapshot()))}
window.__browserMcp.snapshot();
`);
    } catch (error) {
      return {
        ok: false,
        message: `Post-action snapshot failed: ${error.message || String(error)}`
      };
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

  handleDialog(event, details) {
    event.preventDefault();

    if (this.pendingDialog) {
      this.pendingDialog.dismiss();
    }

    const pending = new PendingDialog(details, event, () => {
      if (this.pendingDialog === pending) {
        this.pendingDialog = null;
      }
    });
    this.pendingDialog = pending;
    this.updateWindowState();
    this.emit("dialog");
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

  async completeRuntimeNavigation(navigation) {
    const loaded = await this.navigate(navigation.url);
    const result = navigation.result;
    if (result && typeof result === "object" && result.ok === true && result.url === navigation.url) {
      return loaded;
    }

    return result ?? loaded;
  }

  async executeScriptUntilDialog(script, timeoutMs) {
    const execution = this.executeRuntimeScript(script);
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
    }
  }

  async recoverTimedOutAction() {
    if (!this.view || this.view.webContents.isDestroyed()) {
      return;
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
    await this.injectRuntime();
    this.updateWindowState();
  }

  executeRuntimeScript(script) {
    const contents = this.view.webContents;
    if (typeof contents.executeJavaScriptInIsolatedWorld === "function") {
      return contents.executeJavaScriptInIsolatedWorld(runtimeWorldId, [{ code: script }], true);
    }

    return contents.executeJavaScript(script, true);
  }

  async ensureNetworkCapture() {
    const contents = this.view?.webContents;
    if (this.closed || !contents || contents.isDestroyed()) {
      throw new Error("Network capture failed: browser session is not available.");
    }

    await this.ensureDebugger();
    if (this.closed || contents.isDestroyed()) {
      throw new Error("Network capture failed: browser session is not available.");
    }

    const devTools = contents.debugger;
    if (!this.onDebuggerMessage) {
      this.onDebuggerMessage = (_event, method, params) => this.handleNetworkEvent(method, params);
      devTools.on("message", this.onDebuggerMessage);
    }
    if (!this.onDebuggerDetach) {
      this.onDebuggerDetach = () => {
        if (this.onDebuggerMessage) {
          devTools.off("message", this.onDebuggerMessage);
        }
        this.networkCaptureError = "Debugger detached; network capture is paused until the next navigation or networkLogs() call.";
        this.onDebuggerMessage = null;
      };
      devTools.on("detach", this.onDebuggerDetach);
    }

    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback, value) => {
        if (settled) {
          return;
        }

        settled = true;
        clearTimeout(timer);
        this.off("closed", onClosed);
        callback(value);
      };
      const onClosed = () => finish(reject, new Error("Network capture failed: browser session was closed."));
      const timer = setTimeout(
        () => finish(reject, new Error(`Network capture did not start within ${defaultNetworkCaptureTimeoutMs} milliseconds.`)),
        defaultNetworkCaptureTimeoutMs
      );

      this.once("closed", onClosed);
      devTools.sendCommand("Network.enable", {
        maxPostDataSize: maxNetworkPostDataLength
      }).then(
        () => finish(resolve),
        error => finish(reject, error)
      );
    });
    this.networkCaptureError = null;
  }

  handleNetworkEvent(method, params) {
    if (!method?.startsWith("Network.")) {
      return;
    }

    if (method === "Network.requestWillBeSent") {
      const previousId = this.networkRequestIdsByCdpId.get(params.requestId);
      if (previousId && params.redirectResponse) {
        this.updateNetworkResponse(previousId, params.redirectResponse);
        this.updateNetworkFinished(previousId, params.timestamp);
      }

      const id = `net-${++this.networkCounter}`;
      const url = params.request?.url || params.documentURL || "";
      const record = {
        id,
        cdpRequestId: params.requestId,
        frameId: params.frameId || null,
        loaderId: params.loaderId || null,
        documentURL: params.documentURL || null,
        request: {
          method: params.request?.method || "GET",
          url,
          path: toNetworkPath(url),
          headers: compactHeaders(params.request?.headers || {}),
          postData: truncateText(params.request?.postData, maxNetworkPostDataLength),
          hasPostData: Boolean(params.request?.hasPostData)
        },
        response: null,
        type: params.type || null,
        initiator: simplifyInitiator(params.initiator),
        redirectFrom: previousId || null,
        timestamp: params.timestamp || null,
        wallTime: params.wallTime || null,
        finishedTimestamp: null,
        encodedDataLength: null,
        failed: null
      };
      this.networkRequests.set(id, record);
      this.networkRequestOrder.push(id);
      this.networkRequestIdsByCdpId.set(params.requestId, id);
      this.trimNetworkRequests();
      return;
    }

    const id = this.networkRequestIdsByCdpId.get(params.requestId);
    if (!id) {
      return;
    }

    if (method === "Network.responseReceived") {
      this.updateNetworkResponse(id, params.response, params.type);
      return;
    }

    if (method === "Network.responseReceivedExtraInfo") {
      const record = this.networkRequests.get(id);
      if (record) {
        record.responseExtraInfo = {
          statusCode: params.statusCode ?? null,
          headers: compactHeaders(params.headers || {})
        };
      }
      return;
    }

    if (method === "Network.loadingFinished") {
      this.updateNetworkFinished(id, params.timestamp, params.encodedDataLength);
      return;
    }

    if (method === "Network.loadingFailed") {
      const record = this.networkRequests.get(id);
      if (record) {
        record.finishedTimestamp = params.timestamp || record.finishedTimestamp;
        record.failed = {
          canceled: Boolean(params.canceled),
          errorText: params.errorText || "Network request failed",
          blockedReason: params.blockedReason || null,
          corsErrorStatus: params.corsErrorStatus || null
        };
      }
    }
  }

  updateNetworkResponse(id, response, type = null) {
    const record = this.networkRequests.get(id);
    if (!record) {
      return;
    }

    record.type = type || record.type;
    record.response = {
      url: response.url || record.request.url,
      status: response.status ?? null,
      statusText: response.statusText || "",
      headers: compactHeaders(response.headers || {}),
      mimeType: response.mimeType || null,
      protocol: response.protocol || null,
      remoteIPAddress: response.remoteIPAddress || null,
      remotePort: response.remotePort ?? null,
      fromDiskCache: Boolean(response.fromDiskCache),
      fromPrefetchCache: Boolean(response.fromPrefetchCache),
      fromServiceWorker: Boolean(response.fromServiceWorker),
      encodedDataLength: response.encodedDataLength ?? null,
      timing: simplifyTiming(response.timing)
    };
  }

  updateNetworkFinished(id, timestamp, encodedDataLength = null) {
    const record = this.networkRequests.get(id);
    if (!record) {
      return;
    }

    record.finishedTimestamp = timestamp || record.finishedTimestamp;
    if (Number.isFinite(encodedDataLength)) {
      record.encodedDataLength = encodedDataLength;
    }
  }

  trimNetworkRequests() {
    while (this.networkRequestOrder.length > maxNetworkRequestItems) {
      const id = this.networkRequestOrder.shift();
      const record = this.networkRequests.get(id);
      this.networkRequests.delete(id);
      if (record) {
        this.networkRequestIdsByCdpId.delete(record.cdpRequestId);
      }
    }
  }

  async getNetworkLogs(options = {}) {
    await this.ensureNetworkCapture().catch(error => {
      this.networkCaptureError = error.message || String(error);
    });

    const filterMethod = typeof options?.filterMethod === "string" ? options.filterMethod.trim().toUpperCase() : "";
    const filterPath = typeof options?.filterPath === "string" ? options.filterPath.trim().toLowerCase() : "";
    const requests = this.networkRequestOrder
      .map(id => this.networkRequests.get(id))
      .filter(Boolean)
      .filter(record => !filterMethod || record.request.method.toUpperCase() === filterMethod)
      .filter(record => !filterPath || record.request.path.toLowerCase().includes(filterPath) || record.request.url.toLowerCase().includes(filterPath))
      .map(record => this.toNetworkLogSummary(record));

    return {
      ok: !this.networkCaptureError,
      captureError: this.networkCaptureError,
      count: requests.length,
      totalBuffered: this.networkRequestOrder.length,
      truncatedToLast: maxNetworkRequestItems,
      filters: {
        method: filterMethod || null,
        path: filterPath || null
      },
      requests
    };
  }

  async inspectNetworkRequest(id) {
    await this.ensureNetworkCapture().catch(error => {
      this.networkCaptureError = error.message || String(error);
    });

    const record = this.networkRequests.get(String(id));
    if (!record) {
      return {
        ok: false,
        id,
        message: `Network request not found in the last ${maxNetworkRequestItems} captured requests.`
      };
    }

    const body = await this.getNetworkResponseBody(record);
    return {
      ok: true,
      ...this.toNetworkLogSummary(record),
      request: record.request,
      response: record.response,
      responseExtraInfo: record.responseExtraInfo || null,
      initiator: record.initiator,
      redirectFrom: record.redirectFrom,
      documentURL: record.documentURL,
      frameId: record.frameId,
      loaderId: record.loaderId,
      timestamps: {
        monotonicStart: record.timestamp,
        monotonicEnd: record.finishedTimestamp,
        wallTime: record.wallTime
      },
      body
    };
  }

  async getNetworkResponseBody(record) {
    if (!record.response || record.failed) {
      return null;
    }

    try {
      const result = await this.view.webContents.debugger.sendCommand("Network.getResponseBody", {
        requestId: record.cdpRequestId
      });
      const body = typeof result.body === "string" ? result.body : "";
      return {
        base64Encoded: Boolean(result.base64Encoded),
        length: body.length,
        truncated: body.length > maxNetworkBodyLength,
        text: result.base64Encoded ? null : body.slice(0, maxNetworkBodyLength),
        base64Preview: result.base64Encoded ? body.slice(0, maxNetworkBodyLength) : null
      };
    } catch (error) {
      return {
        unavailable: true,
        message: error.message || String(error)
      };
    }
  }

  toNetworkLogSummary(record) {
    const durationMs = Number.isFinite(record.timestamp) && Number.isFinite(record.finishedTimestamp)
      ? Math.max(0, Math.round((record.finishedTimestamp - record.timestamp) * 1000))
      : null;
    const status = record.response?.status ?? record.responseExtraInfo?.statusCode ?? null;
    return {
      id: record.id,
      method: record.request.method,
      path: record.request.path,
      status,
      ok: status == null ? null : status >= 200 && status < 400,
      type: record.type,
      mimeType: record.response?.mimeType ?? null,
      durationMs,
      sizeBytes: record.encodedDataLength ?? record.response?.encodedDataLength ?? null,
      fromCache: Boolean(record.response?.fromDiskCache || record.response?.fromPrefetchCache || record.response?.fromServiceWorker),
      failed: record.failed,
      url: stripQuery(record.request.url)
    };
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
      await this.ensureDebugger();
      await this.view.webContents.debugger.sendCommand("Page.enable");
      const screenshot = await this.view.webContents.debugger.sendCommand("Page.captureScreenshot", {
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
    await this.ensureDebugger();
    await this.view.webContents.debugger.sendCommand("Page.enable");
    const { contentSize } = await this.view.webContents.debugger.sendCommand("Page.getLayoutMetrics");
    const screenshot = await this.view.webContents.debugger.sendCommand("Page.captureScreenshot", {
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
    await this.ensureNetworkCapture().catch(error => {
      this.networkCaptureError = error.message || String(error);
    });
    await this.loadUrlWithTimeout(normalizedUrl);
    const contents = this.view?.webContents;
    if (!contents || contents.isDestroyed()) {
      throw new Error("Browser session was closed before navigation finished.");
    }
    this.ready = true;
    this.updateWindowState();
    await this.injectRuntime();
    return { ok: true, url: contents.getURL() || normalizedUrl };
  }

  goBack() {
    if (this.view.webContents.canGoBack()) {
      this.view.webContents.goBack();
    }
  }

  goForward() {
    if (this.view.webContents.canGoForward()) {
      this.view.webContents.goForward();
    }
  }

  reload() {
    this.view.webContents.reload();
  }

  async setEmulation(mode) {
    const contents = this.view.webContents;
    const normalized = ["none", "tablet", "mobile"].includes(mode) ? mode : "none";
    await this.ensureDebugger();

    if (normalized === "none") {
      contents.setUserAgent(this.defaultUserAgent);
      await contents.debugger.sendCommand("Emulation.clearDeviceMetricsOverride");
      await contents.debugger.sendCommand("Emulation.setTouchEmulationEnabled", { enabled: false });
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

    await this.ensureDebugger();
    await this.view.webContents.debugger.sendCommand("Emulation.setDeviceMetricsOverride", {
      width: this.emulationSize.width,
      height: this.emulationSize.height,
      deviceScaleFactor: this.emulationMode === "mobile" ? 3 : 2,
      mobile: true,
      scale: this.emulationScale
    });
    await this.view.webContents.debugger.sendCommand("Emulation.setTouchEmulationEnabled", { enabled: true, configuration: "mobile" });
  }

  async setColorScheme(scheme) {
    const normalized = ["dark", "light"].includes(scheme) ? scheme : "default";
    await this.ensureDebugger();
    await this.view.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", {
      features: normalized === "default" ? [] : [{ name: "prefers-color-scheme", value: normalized }]
    });
    this.colorScheme = normalized;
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

  async ensureDebugger() {
    const { debugger: devTools } = this.view.webContents;
    if (!devTools.isAttached()) {
      devTools.attach("1.3");
    }
  }

  updateWindowState() {
    if (!this.window || !this.view || this.window.isDestroyed()) {
      return;
    }

    const contents = this.view.webContents;
    const state = {
      canGoBack: contents.canGoBack(),
      canGoForward: contents.canGoForward(),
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
      title: this.title,
      url: stripQuery(url)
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

    if (this.onDebuggerMessage && this.view && !this.view.webContents.isDestroyed()) {
      this.view.webContents.debugger.off("message", this.onDebuggerMessage);
      this.onDebuggerMessage = null;
    }
    if (this.onDebuggerDetach && this.view && !this.view.webContents.isDestroyed()) {
      this.view.webContents.debugger.off("detach", this.onDebuggerDetach);
      this.onDebuggerDetach = null;
    }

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

function createToolbarHtml(sessionId, startUrl) {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    * { box-sizing: border-box; }
    :root {
      color-scheme: light dark;
      --bar-bg: #f7f7f8;
      --bar-border: #dfdfe3;
      --control-bg: rgba(20, 20, 24, 0.06);
      --control-hover: rgba(20, 20, 24, 0.1);
      --control-active: rgba(20, 20, 24, 0.14);
      --dialog-bg: #fff4ce;
      --dialog-border: #e6b450;
      --dialog-text: #6f4b00;
      --muted: #76767d;
      --spinner: #52525b;
      --text: #18181b;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bar-bg: #171717;
        --bar-border: #2c2c2c;
        --control-bg: rgba(255, 255, 255, 0.08);
        --control-hover: rgba(255, 255, 255, 0.13);
        --control-active: rgba(255, 255, 255, 0.18);
        --dialog-bg: #332a17;
        --dialog-border: #7c5c1f;
        --dialog-text: #f8dfa2;
        --muted: #a1a1aa;
        --spinner: #d4d4d8;
        --text: #f4f4f5;
      }
    }
    body {
      background: var(--bar-bg);
      color: var(--text);
      font: 13px system-ui, sans-serif;
      margin: 0;
      overflow: hidden;
    }
    .emulation-stage {
      background: #101114;
      display: none;
      inset: ${toolbarHeight}px 0 0 0;
      position: fixed;
    }
    body.emulating .emulation-stage {
      display: block;
    }
    .emulation-frame {
      border: 1px solid rgba(255, 255, 255, 0.26);
      border-radius: 12px;
      box-shadow: 0 22px 60px rgba(0, 0, 0, 0.38);
      display: none;
      position: absolute;
    }
    body.emulating .emulation-frame {
      display: block;
    }
    .resize-handle {
      background: rgba(255, 255, 255, 0.16);
      border: 1px solid rgba(255, 255, 255, 0.35);
      border-radius: 100%;
      bottom: -8px;
      cursor: nwse-resize;
      height: 18px;
      position: absolute;
      right: -8px;
      width: 18px;
    }
    .resize-handle:hover {
      background: rgba(255, 255, 255, 0.28);
    }
    .bar {
      align-items: center;
      background: var(--bar-bg);
      border-bottom: 1px solid var(--bar-border);
      display: flex;
      gap: 4px;
      height: ${toolbarHeight}px;
      padding: 6px 10px;
      position: relative;
      z-index: 2;
      width: 100vw;
    }
    button {
      align-items: center;
      background: transparent;
      border: 0;
      border-radius: 100%;
      color: var(--text);
      cursor: default;
      display: inline-flex;
      flex: 0 0 auto;
      font: inherit;
      height: 32px;
      justify-content: center;
      padding: 0;
      width: 32px;
    }
    button:hover {
      background: var(--control-hover);
    }
    button:active {
      background: var(--control-active);
    }
    button:disabled {
      cursor: not-allowed;
      color: var(--muted);
      opacity: 0.45;
    }
    button:disabled:hover {
      background: transparent;
    }
    .icon {
      filter: var(--icon-filter, none);
      height: 18px;
      width: 18px;
    }
    @media (prefers-color-scheme: dark) {
      .icon {
        --icon-filter: invert(1);
      }
    }
    .address-wrap {
      align-items: center;
      background: var(--control-bg);
      border-radius: 99px;
      display: flex;
      flex: 1;
      height: 34px;
      margin: 0 5px;
      min-width: 80px;
      padding: 0 12px;
      position: relative;
    }
    .address-wrap:focus-within {
      background: var(--control-hover);
    }
    input {
      background: transparent;
      border: 0;
      color: var(--text);
      flex: 1;
      font: inherit;
      height: 100%;
      min-width: 0;
      outline: none;
      padding: 0 8px 0 0;
    }
    .spinner {
      border: 2px solid transparent;
      border-radius: 100%;
      border-top-color: var(--spinner);
      display: none;
      height: 16px;
      width: 16px;
    }
    .bar.loading .spinner {
      animation: spin 760ms linear infinite;
      display: block;
    }
    @keyframes spin {
      to { transform: rotate(360deg); }
    }
    .dialog {
      background: var(--dialog-bg);
      border: 1px solid var(--dialog-border);
      border-radius: 99px;
      color: var(--dialog-text);
      display: none;
      max-width: 320px;
      overflow: hidden;
      padding: 5px 10px;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .dialog.visible { display: block; }
    .toast {
      background: rgba(24, 24, 27, 0.92);
      border-radius: 99px;
      color: #ffffff;
      opacity: 0;
      padding: 7px 12px;
      pointer-events: none;
      position: fixed;
      right: 12px;
      top: 56px;
      transform: translateY(-6px);
      transition: opacity 140ms ease, transform 140ms ease;
      z-index: 4;
    }
    .toast.visible {
      opacity: 1;
      transform: translateY(0);
    }
  </style>
</head>
<body>
  <div id="emulationStage" class="emulation-stage">
    <div id="emulationFrame" class="emulation-frame">
      <div id="resizeHandle" class="resize-handle" title="Resize emulated viewport" aria-label="Resize emulated viewport"></div>
    </div>
  </div>
  <div id="bar" class="bar">
    <button id="back" title="Back" aria-label="Back">
      <img class="icon" src="${getAssetIconDataUrl("arrow-left-line.svg")}" alt="">
    </button>
    <button id="forward" title="Forward" aria-label="Forward">
      <img class="icon" src="${getAssetIconDataUrl("arrow-right-line.svg")}" alt="">
    </button>
    <button id="reload" title="Reload" aria-label="Reload">
      <img class="icon" src="${getAssetIconDataUrl("reset-right-line.svg")}" alt="">
    </button>
    <div class="address-wrap">
      <input id="address" value="${escapeHtml(startUrl)}" spellcheck="false">
      <div class="spinner" aria-hidden="true"></div>
    </div>
    <div id="dialog" class="dialog"></div>
    <button id="annotateButton" title="Anotate" aria-label="Anotate">
      <img class="icon" src="${getAssetIconDataUrl("edit-circle-line.svg")}" alt="">
    </button>
    <button id="screenshotButton" title="Screenshot" aria-label="Screenshot">
      <img class="icon" src="${getAssetIconDataUrl("camera-4-line.svg")}" alt="">
    </button>
    <button id="contextButton" title="Page menu" aria-label="Page menu">
      <img class="icon" src="${getAssetIconDataUrl("more-2-line.svg")}" alt="">
    </button>
  </div>
  <div id="toast" class="toast" role="status"></div>
  <script>
    const { ipcRenderer } = require("electron");
    const sessionId = ${sessionId};
    const address = document.getElementById("address");
    const bar = document.getElementById("bar");
    const back = document.getElementById("back");
    const emulationFrame = document.getElementById("emulationFrame");
    const forward = document.getElementById("forward");
    const dialog = document.getElementById("dialog");
    const resizeHandle = document.getElementById("resizeHandle");
    const toast = document.getElementById("toast");
    let currentEmulation = null;
    let resizeStart = null;
    let toastTimer = null;

    document.getElementById("contextButton").addEventListener("click", event => {
      const rect = event.currentTarget.getBoundingClientRect();
      ipcRenderer.send("browser-mcp:show-context-menu", sessionId, Math.round(rect.left), Math.round(rect.bottom));
    });
    document.getElementById("screenshotButton").addEventListener("click", event => {
      const rect = event.currentTarget.getBoundingClientRect();
      ipcRenderer.send("browser-mcp:show-screenshot-menu", sessionId, Math.round(rect.left), Math.round(rect.bottom));
    });
    document.getElementById("reload").addEventListener("click", () => ipcRenderer.send("browser-mcp:reload", sessionId));
    back.addEventListener("click", () => ipcRenderer.send("browser-mcp:back", sessionId));
    forward.addEventListener("click", () => ipcRenderer.send("browser-mcp:forward", sessionId));
    address.addEventListener("keydown", event => {
      if (event.key === "Enter") {
        ipcRenderer.send("browser-mcp:navigate", sessionId, normalizeUrl(address.value));
      }
    });
    ipcRenderer.on("browser-mcp:state", (_event, state) => {
      if (state.id !== sessionId) {
        return;
      }

      address.value = state.url || "";
      back.disabled = !state.canGoBack;
      forward.disabled = !state.canGoForward;
      bar.classList.toggle("loading", Boolean(state.isLoading));
      currentEmulation = state.emulation || null;
      document.body.classList.toggle("emulating", Boolean(currentEmulation?.frame));
      if (currentEmulation?.frame) {
        emulationFrame.style.left = currentEmulation.frame.x + "px";
        emulationFrame.style.top = (currentEmulation.frame.y - ${toolbarHeight}) + "px";
        emulationFrame.style.width = currentEmulation.frame.width + "px";
        emulationFrame.style.height = currentEmulation.frame.height + "px";
      }
      if (state.pendingDialog) {
        dialog.textContent = state.pendingDialog.type + ": " + state.pendingDialog.message;
        dialog.classList.add("visible");
      } else {
        dialog.classList.remove("visible");
      }
    });
    ipcRenderer.on("browser-mcp:toast", (_event, message) => showToast(message));
    document.getElementById("annotateButton").addEventListener("click", () => {
      ipcRenderer.send("browser-mcp:start-annotation-mode", sessionId);
    });
    resizeHandle.addEventListener("mousedown", event => {
      if (!currentEmulation) {
        return;
      }

      event.preventDefault();
      resizeStart = {
        height: currentEmulation.size.height,
        scale: currentEmulation.scale || 1,
        screenX: event.screenX,
        screenY: event.screenY,
        width: currentEmulation.size.width
      };
      document.addEventListener("mousemove", resizeEmulation);
      document.addEventListener("mouseup", stopResizeEmulation, { once: true });
    });
    function resizeEmulation(event) {
      if (!resizeStart) {
        return;
      }

      ipcRenderer.send(
        "browser-mcp:resize-emulation",
        sessionId,
        resizeStart.width + ((event.screenX - resizeStart.screenX) / resizeStart.scale),
        resizeStart.height + ((event.screenY - resizeStart.screenY) / resizeStart.scale)
      );
    }
    function stopResizeEmulation() {
      resizeStart = null;
      document.removeEventListener("mousemove", resizeEmulation);
    }
    function showToast(message) {
      clearTimeout(toastTimer);
      toast.textContent = message;
      toast.classList.add("visible");
      toastTimer = setTimeout(() => {
        toast.classList.remove("visible");
      }, 1800);
    }
    function normalizeUrl(value) {
      const text = value.trim();
      if (!text || text === "about:blank" || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)) {
        return text || "about:blank";
      }

      return "https://" + text;
    }
  </script>
</body>
</html>`;
}

function normalizeNavigationUrl(url) {
  const text = String(url || "").trim();
  if (!text) {
    return "about:blank";
  }

  if (text === "about:blank" || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)) {
    return text;
  }

  return `https://${text}`;
}

function stripQuery(value) {
  const text = String(value || "");
  if (!text || text === "about:blank") {
    return text || "about:blank";
  }

  try {
    const url = new URL(text);
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return text.split("?")[0].split("#")[0];
  }
}

function toNetworkPath(value) {
  const text = String(value || "");
  try {
    const url = new URL(text);
    return `${url.pathname || "/"}${url.search || ""}`;
  } catch {
    return text || "";
  }
}

function truncateText(value, maxLength) {
  if (value === undefined || value === null) {
    return null;
  }

  const text = String(value);
  if (text.length <= maxLength) {
    return text;
  }

  return `${text.slice(0, maxLength)}... [truncated ${text.length - maxLength} chars]`;
}

function compactHeaders(headers) {
  return Object.fromEntries(Object.entries(headers || {}).map(([key, value]) => [
    key,
    truncateText(Array.isArray(value) ? value.join("; ") : value, maxNetworkHeaderValueLength)
  ]));
}

function simplifyInitiator(initiator) {
  if (!initiator) {
    return null;
  }

  return {
    type: initiator.type || null,
    url: initiator.url || null,
    lineNumber: initiator.lineNumber ?? null,
    columnNumber: initiator.columnNumber ?? null,
    stack: initiator.stack?.callFrames?.slice(0, 5).map(frame => ({
      functionName: frame.functionName || "",
      url: frame.url || "",
      lineNumber: frame.lineNumber ?? null,
      columnNumber: frame.columnNumber ?? null
    })) || null
  };
}

function simplifyTiming(timing) {
  if (!timing) {
    return null;
  }

  return {
    requestTime: timing.requestTime ?? null,
    proxyStart: timing.proxyStart ?? null,
    proxyEnd: timing.proxyEnd ?? null,
    dnsStart: timing.dnsStart ?? null,
    dnsEnd: timing.dnsEnd ?? null,
    connectStart: timing.connectStart ?? null,
    connectEnd: timing.connectEnd ?? null,
    sslStart: timing.sslStart ?? null,
    sslEnd: timing.sslEnd ?? null,
    sendStart: timing.sendStart ?? null,
    sendEnd: timing.sendEnd ?? null,
    receiveHeadersEnd: timing.receiveHeadersEnd ?? null
  };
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

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function getAssetIconDataUrl(fileName) {
  const svg = fsSync.readFileSync(path.join(__dirname, "..", "assets", fileName), "utf8");
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function createSessionManagerHtml(sessionId, mode) {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    * { box-sizing: border-box; }
    :root {
      color-scheme: light dark;
      --bar-bg: #f7f7f8;
      --bar-border: #dfdfe3;
      --control-bg: rgba(20, 20, 24, 0.06);
      --control-hover: rgba(20, 20, 24, 0.1);
      --control-active: rgba(20, 20, 24, 0.14);
      --muted: #76767d;
      --text: #18181b;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bar-bg: #171717;
        --bar-border: #2c2c2c;
        --control-bg: rgba(255, 255, 255, 0.08);
        --control-hover: rgba(255, 255, 255, 0.13);
        --control-active: rgba(255, 255, 255, 0.18);
        --muted: #a1a1aa;
        --text: #f4f4f5;
      }
    }
    body {
      background: var(--bar-bg);
      color: var(--text);
      font: 13px system-ui, sans-serif;
      margin: 0;
    }
    main {
      display: grid;
      gap: 12px;
      grid-template-rows: auto 1fr auto;
      height: 100vh;
      padding: 18px;
    }
    .header {
      align-items: start;
      display: flex;
      gap: 16px;
      justify-content: space-between;
    }
    h1 {
      font-size: 16px;
      line-height: 1.3;
      margin: 0;
    }
    .subtitle {
      color: var(--muted);
      margin-top: 3px;
    }
    .actions {
      display: flex;
      gap: 8px;
    }
    button {
      background: var(--control-bg);
      border: 0;
      border-radius: 99px;
      color: var(--text);
      cursor: default;
      font: inherit;
      height: 34px;
      min-width: 86px;
      padding: 0 12px;
    }
    button:hover { background: var(--control-hover); }
    button:active { background: var(--control-active); }
    button:disabled {
      color: var(--muted);
      opacity: 0.45;
    }
    .editor {
      background: var(--control-bg);
      border: 1px solid var(--bar-border);
      border-radius: 12px;
      display: grid;
      grid-template-rows: auto 1fr;
      min-height: 0;
      overflow: hidden;
    }
    .editor-title {
      align-items: center;
      border-bottom: 1px solid var(--bar-border);
      color: var(--muted);
      display: flex;
      font-size: 12px;
      height: 36px;
      padding: 0 12px;
    }
    textarea {
      background: transparent;
      border: 0;
      color: var(--text);
      font: 12px ui-monospace, SFMono-Regular, Consolas, monospace;
      min-height: 0;
      outline: none;
      padding: 14px;
      resize: none;
      width: 100%;
    }
    #status {
      align-items: center;
      color: var(--muted);
      display: flex;
      min-height: 22px;
    }
  </style>
</head>
<body>
  <main>
    <div class="header">
      <div>
        <h1>Manage session</h1>
        <div class="subtitle">Export or paste a session JSON for this browser tab.</div>
      </div>
      <div class="actions">
        <button id="exportSession" type="button">Export</button>
        <button id="importSession" type="button">Import</button>
      </div>
    </div>
    <section class="editor">
      <div class="editor-title">Session JSON</div>
      <textarea id="sessionJson" spellcheck="false" placeholder="Paste session JSON here"></textarea>
    </section>
    <div id="status" role="status"></div>
  </main>
  <script>
    const { clipboard, ipcRenderer } = require("electron");
    const sessionId = ${sessionId};
    const initialMode = ${JSON.stringify(mode)};
    const textarea = document.getElementById("sessionJson");
    const status = document.getElementById("status");

    document.getElementById("exportSession").addEventListener("click", exportSession);
    document.getElementById("importSession").addEventListener("click", importSession);

    if (initialMode === "export") {
      exportSession();
    } else {
      textarea.readOnly = false;
      textarea.focus();
    }

    async function exportSession() {
      const payload = await ipcRenderer.invoke("browser-mcp:export-session", sessionId);
      textarea.readOnly = true;
      textarea.value = JSON.stringify(payload, null, 2);
      textarea.select();
      clipboard.writeText(textarea.value);
      status.textContent = "Session exported and copied to clipboard.";
    }

    async function importSession() {
      textarea.readOnly = false;
      const result = await ipcRenderer.invoke("browser-mcp:import-session", sessionId, textarea.value);
      status.textContent = "Session imported: " + result.cookies + " cookies.";
    }

    window.addEventListener("unhandledrejection", event => {
      status.textContent = event.reason?.message || String(event.reason);
    });
  </script>
</body>
</html>`;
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

function formatToolContent(value) {
  const images = [];
  const cleaned = collectScreenshots(value, images);
  const text = valueToText(cleaned, images);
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

function valueToText(value, images) {
  if (typeof value === "string") {
    return value;
  }

  if (value === undefined) {
    return images.length ? "Screenshot captured." : "";
  }

  return JSON.stringify(value, null, 2);
}

module.exports = { BrowserSessionManager };
