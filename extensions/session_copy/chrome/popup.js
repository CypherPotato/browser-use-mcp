const browserMcpEndpoint = "http://127.0.0.1:55332/mcp";
const mcpProtocolVersion = "2025-06-18";
const textarea = document.getElementById("sessionJson");
const status = document.getElementById("status");
const buttons = [...document.querySelectorAll("button")];
const exportButton = document.getElementById("exportSession");
const importButton = document.getElementById("importSession");
const openAgentButton = document.getElementById("openAgentBrowser");

exportButton.addEventListener("click", () => runAction(exportButton, "Exporting...", exportSession));
importButton.addEventListener("click", () => runAction(importButton, "Importing...", importSession));
openAgentButton.addEventListener("click", () => runAction(openAgentButton, "Opening...", openInAgentBrowser));

async function exportSession() {
  const payload = await captureCurrentSession();
  textarea.readOnly = true;
  textarea.value = JSON.stringify(payload, null, 2);
  textarea.select();
  await copyTextareaValue();
  setStatus(`Exported ${payload.cookies.length} cookies and copied to clipboard.`, "success");
}

async function captureCurrentSession() {
  const tab = await getActiveTab();
  const [{ result: pageSession }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => ({
      localStorage: Object.fromEntries(Object.entries(localStorage)),
      sessionStorage: Object.fromEntries(Object.entries(sessionStorage)),
      jsCookies: document.cookie,
      url: location.href
    })
  });
  const cookies = await chrome.cookies.getAll({ url: tab.url });

  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    url: pageSession.url,
    localStorage: pageSession.localStorage,
    sessionStorage: pageSession.sessionStorage,
    jsCookies: pageSession.jsCookies,
    cookies
  };
}

async function importSession() {
  textarea.readOnly = false;
  const payload = JSON.parse(textarea.value);
  if (!payload || typeof payload.url !== "string") {
    throw new Error("Invalid session JSON.");
  }

  await Promise.all((Array.isArray(payload.cookies) ? payload.cookies : []).map(cookie => chrome.cookies.set(toCookieSetDetails(cookie, payload.url))));
  const tab = await getActiveTab();
  const tabLoaded = waitForTabComplete(tab.id);
  await chrome.tabs.update(tab.id, { url: payload.url });
  await tabLoaded;
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    args: [payload.localStorage || {}, payload.sessionStorage || {}],
    func: (localItems, sessionItems) => {
      localStorage.clear();
      sessionStorage.clear();
      for (const [key, value] of Object.entries(localItems)) {
        localStorage.setItem(key, value);
      }
      for (const [key, value] of Object.entries(sessionItems)) {
        sessionStorage.setItem(key, value);
      }
    }
  });
  await chrome.tabs.reload(tab.id);
  setStatus("Session imported.", "success");
}

async function openInAgentBrowser() {
  const payload = await captureCurrentSession();
  textarea.readOnly = true;
  textarea.value = JSON.stringify(payload, null, 2);
  const initialized = await sendMcpRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: mcpProtocolVersion,
      capabilities: {},
      clientInfo: { name: "session-copy-extension", version: "0.2.0" }
    }
  });
  const mcpSessionId = initialized.sessionId;
  if (!mcpSessionId) {
    throw new Error("Browser MCP did not create a client session.");
  }

  try {
    await sendMcpRequest({
      jsonrpc: "2.0",
      method: "notifications/initialized"
    }, mcpSessionId);
    const response = await sendMcpRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "browser_import_session",
        arguments: { session: payload }
      }
    }, mcpSessionId);
    const result = response.body?.result;
    const text = result?.content?.find(item => item.type === "text")?.text;
    if (result?.isError) {
      throw new Error(text || "Browser MCP could not import the session.");
    }
    const imported = JSON.parse(text || "null");
    if (!imported?.session_id) {
      throw new Error("Browser MCP returned an invalid import result.");
    }
    setStatus(`Opened in agent browser as session ${imported.session_id}.`, "success");
  } finally {
    await fetch(browserMcpEndpoint, {
      method: "DELETE",
      headers: {
        "MCP-Protocol-Version": mcpProtocolVersion,
        "Mcp-Session-Id": mcpSessionId
      }
    }).catch(() => {});
  }
}

async function sendMcpRequest(message, sessionId = null) {
  const headers = {
    "Accept": "application/json, text/event-stream",
    "Content-Type": "application/json",
    "MCP-Protocol-Version": mcpProtocolVersion
  };
  if (sessionId) {
    headers["Mcp-Session-Id"] = sessionId;
  }

  let response;
  try {
    response = await fetch(browserMcpEndpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(message)
    });
  } catch {
    throw new Error("Browser MCP is not running on 127.0.0.1:55332.");
  }

  const text = await response.text();
  let body = null;
  if (text.trim()) {
    if ((response.headers.get("content-type") || "").includes("text/event-stream")) {
      const data = text.split(/\r?\n/)
        .filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trimStart())
        .join("\n");
      body = data ? JSON.parse(data) : null;
    } else {
      body = JSON.parse(text);
    }
  }

  if (!response.ok || body?.error) {
    throw new Error(body?.error?.message || `Browser MCP responded with HTTP ${response.status}.`);
  }

  return {
    body,
    sessionId: response.headers.get("mcp-session-id") || sessionId
  };
}

async function runAction(button, pendingLabel, action) {
  const label = button.textContent;
  buttons.forEach(item => { item.disabled = true; });
  button.textContent = pendingLabel;
  setStatus("");
  try {
    await action();
  } catch (error) {
    setStatus(error?.message || String(error), "error");
  } finally {
    button.textContent = label;
    buttons.forEach(item => { item.disabled = false; });
  }
}

async function copyTextareaValue() {
  if (!textarea.value) {
    return;
  }

  textarea.select();
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(textarea.value);
  } else {
    document.execCommand("copy");
  }
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url || !/^https?:\/\//i.test(tab.url)) {
    throw new Error("Open an HTTP or HTTPS page first.");
  }

  return tab;
}

function waitForTabComplete(tabId) {
  return new Promise(resolve => {
    const listener = (updatedTabId, info) => {
      if (updatedTabId === tabId && info.status === "complete") {
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

function toCookieSetDetails(cookie, fallbackUrl) {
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

function setStatus(message, state = "") {
  status.textContent = message;
  status.dataset.state = state;
}
