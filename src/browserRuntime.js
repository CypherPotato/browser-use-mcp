function createBrowserRuntimeScript(commandNames) {
  return `
(() => {
  if (window.__browserMcp) {
    return;
  }

  const elements = new Map();
  let elementCounter = 0;

  const call = async (name, args) => {
    if (!window.__browserMcpHost) {
      throw new Error("Browser MCP host bridge is unavailable.");
    }

    const values = args.map(value => {
      if (value?.nodeType !== 1) {
        return value;
      }

      elements.set(++elementCounter, value);
      return { __browserMcpElement: elementCounter };
    });

    try {
      return await window.__browserMcpHost.call(name, values);
    } catch (error) {
      throw new Error(String(error?.message || error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ""));
    }
  };
  const raiseDialog = (type, message, defaultValue = null) => {
    const error = new Error("A JavaScript dialog is pending.");
    error.__browserMcpDialog = {
      type,
      message: message == null ? "" : String(message),
      defaultValue
    };
    throw error;
  };

  window.alert = message => raiseDialog("alert", message);
  window.confirm = message => raiseDialog("confirm", message);
  window.prompt = (message, defaultValue = "") => raiseDialog("prompt", message, defaultValue == null ? "" : String(defaultValue));

  window.__browserMcp = {
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms))
  };
  for (const name of ${JSON.stringify(commandNames)}) {
    window.__browserMcp[name] = (...args) => call(name, args);
  }

  window.__browserMcpElement = id => elements.get(id);
  window.__browserMcpRun = async action => {
    elements.clear();

    try {
      return await action(window.__browserMcp);
    } catch (error) {
      if (error?.__browserMcpDialog) {
        return {
          type: "__browserMcpRuntimeDialog",
          dialog: error.__browserMcpDialog
        };
      }

      throw error;
    }
  };
})();
`;
}

module.exports = { createBrowserRuntimeScript };
