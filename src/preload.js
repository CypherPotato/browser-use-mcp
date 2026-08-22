const { contextBridge, ipcRenderer } = require("electron");

const sessionArg = process.argv.find(arg => arg.startsWith("--browser-mcp-session-id="));
const sessionId = Number(sessionArg?.split("=")[1]);

const browserMcpHost = {
  copyAnnotations: () => ipcRenderer.invoke("browser-mcp:copy-annotations", sessionId),
  dismissDialog: () => ipcRenderer.invoke("browser-mcp:dismiss-dialog", sessionId),
  inspectNetworkRequest: id => ipcRenderer.invoke("browser-mcp:inspect-network-request", sessionId, id),
  networkLogs: options => ipcRenderer.invoke("browser-mcp:network-logs", sessionId, options),
  openDialog: dialog => ipcRenderer.sendSync("browser-mcp:open-dialog", sessionId, dialog),
  screenshot: () => ipcRenderer.invoke("browser-mcp:screenshot", sessionId),
  setColorScheme: scheme => ipcRenderer.invoke("browser-mcp:set-color-scheme-mode", sessionId, scheme),
  setDialog: value => ipcRenderer.invoke("browser-mcp:set-dialog", sessionId, value),
  setEmulation: mode => ipcRenderer.invoke("browser-mcp:set-emulation-mode", sessionId, mode),
  setViewport: (width, height) => ipcRenderer.invoke("browser-mcp:set-viewport", sessionId, width, height)
};

contextBridge.exposeInMainWorld("__browserMcpHost", browserMcpHost);
contextBridge.exposeInIsolatedWorld(1001, "__browserMcpHost", browserMcpHost);
