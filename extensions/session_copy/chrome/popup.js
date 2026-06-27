const textarea = document.getElementById("sessionJson");
const status = document.getElementById("status");

document.getElementById("exportSession").addEventListener("click", exportSession);
document.getElementById("importSession").addEventListener("click", importSession);

async function exportSession() {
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

  textarea.readOnly = true;
  textarea.value = JSON.stringify({
    version: 1,
    exportedAt: new Date().toISOString(),
    url: pageSession.url,
    localStorage: pageSession.localStorage,
    sessionStorage: pageSession.sessionStorage,
    jsCookies: pageSession.jsCookies,
    cookies
  }, null, 2);
  textarea.select();
  await copyTextareaValue();
  setStatus(`Exported ${cookies.length} cookies and copied to clipboard.`);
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
  setStatus("Session imported.");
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

function setStatus(message) {
  status.textContent = message;
}

window.addEventListener("unhandledrejection", event => setStatus(event.reason?.message || String(event.reason)));
