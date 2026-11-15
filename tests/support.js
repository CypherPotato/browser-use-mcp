const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");

const { removeSentinelContext } = require("../src/sessionRegistry");

const appRoot = path.resolve(__dirname, "..");

function createToolClient(client) {
  const callTool = (name, args) => client.callTool({ name, arguments: args });

  const textJson = result => {
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.equal(result.content[0].type, "text");
    return JSON.parse(result.content[0].text);
  };

  const runJson = async (sessionId, code, timeoutMs = 8000) => textJson(await callTool("browser_run_actions", {
    session_id: sessionId,
    code,
    timeout_ms: timeoutMs
  }));

  const startBrowserSession = async url => {
    const result = textJson(await callTool("browser_toggle_session", {
      action: "start",
      start_url: url
    }));
    assert.equal(result.action, "started");
    return result.session_id;
  };

  return { callTool, runJson, startBrowserSession, textJson };
}

async function createMcpClient(url) {
  const client = new Client({ name: "browser-mcp-actions-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url));
  await client.connect(transport);
  return { client, transport };
}

function startMcpHost(port, startUrl, extraArgs = []) {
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
    String(port),
    ...extraArgs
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
        finish(resolve)({ child, dataDir, url: match[1] });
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

module.exports = { createMcpClient, createToolClient, removeSentinelContext, startMcpHost, stopMcpHost };
