const fs = require("node:fs");
const path = require("node:path");

const toolbarHeight = 48;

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

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function getAssetIconDataUrl(fileName) {
  const svg = fs.readFileSync(path.join(__dirname, "..", "assets", fileName), "utf8");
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

module.exports = { createSessionManagerHtml, createToolbarHtml, toolbarHeight };
