const { contextBridge, ipcRenderer, webFrame } = require("electron");

const runtimeWorldId = 1001;
const sessionArg = process.argv.find(arg => arg.startsWith("--browser-mcp-session-id="));
const sessionId = Number(sessionArg?.split("=")[1]);

webFrame.setIsolatedWorldInfo(runtimeWorldId, { name: "browser-mcp" });

// The dialog bridge is handed over as a closure, so page scripts cannot call it.
contextBridge.executeInMainWorld({
  func: open => {
    const ask = (type, message, defaultValue = null) => open({
      type,
      message: message == null ? "" : String(message),
      defaultValue
    });

    window.alert = message => {
      ask("alert", message);
    };
    window.confirm = message => Boolean(ask("confirm", message));
    window.prompt = (message, defaultValue = "") => {
      const result = ask("prompt", message, defaultValue == null ? "" : String(defaultValue));
      return result == null ? null : String(result);
    };
  },
  args: [dialog => ipcRenderer.sendSync("browser-mcp:open-dialog", sessionId, dialog)]
});

contextBridge.exposeInIsolatedWorld(runtimeWorldId, "__browserMcpHost", {
  call: (name, args) => ipcRenderer.invoke("browser-mcp:command", sessionId, name, args),
  copyAnnotations: () => ipcRenderer.invoke("browser-mcp:copy-annotations", sessionId)
});
