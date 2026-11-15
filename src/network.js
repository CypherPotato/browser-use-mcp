const { isUtf8 } = require("node:buffer");
const fs = require("node:fs/promises");
const path = require("node:path");
const { app } = require("electron");

const maxNetworkRequestItems = 100;
const maxRecordedRequestItems = 2000;
const maxNetworkHeaderValueLength = 1200;
const maxNetworkPostDataLength = 6000;
const maxNetworkBodyLength = 12000;

// The start of an HTML entity, also in text that was escaped more than once.
const entity = "&(?:amp;)*";

// Regular expression sources for the named forms of a secret character: form encoding and HTML entities.
const namedSecretChars = {
  " ": "\\+",
  "\"": `${entity}quot;`,
  "&": `${entity}amp;`,
  "'": `${entity}apos;`,
  "<": `${entity}lt;`,
  ">": `${entity}gt;`,
  "\u00a0": `${entity}nbsp;`
};

const shortJsonEscapes = { "\b": "b", "\t": "t", "\n": "n", "\f": "f", "\r": "r" };

// One backslash, as it reaches the output: plain or as a JSON escape, percent-encoded, or as a numeric entity.
const backslash = `(?:\\\\(?:u005[cC])?|%(?:25)*5[cC]|${entity}#(?:0*92|[xX]0*5[cC]);)`;

// An escaped character gains backslashes each time the text is nested in JSON: a quote has 4095 of them at twelve
// levels. The bound keeps a longer run from overflowing the stack of the regular expression engine.
const maxBackslashRun = 4096;

// A run only starts where no backslash precedes it, which keeps the search linear on text full of backslashes.
const backslashRun = `(?<!${backslash})${backslash}{1,${maxBackslashRun}}`;
const windows1252 = new TextDecoder("windows-1252");

// The characters a windows-1252 page sends as one byte from 0x80 to 0x9f, such as the euro sign.
const windows1252Bytes = new Map(Array.from({ length: 32 }, (_, index) => [windows1252.decode(Uint8Array.of(0x80 + index)), 0x80 + index]));

// The pattern of one secret is a sequence, and the engine overflows its stack on one of about a thousand characters.
const maxSecretLength = 384;

// The search slows down as the pattern grows, and the engine refuses one of about two million characters. The bound
// fits a password and its two Basic values at their longest.
const maxSecretPatternLength = 400000;

// Sessions share cookies and storage, so they also share the passwords typed by browser.auth("login").
const secrets = new Set();
let secretPattern = null;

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

function toHeaderList(headers) {
  return Object.entries(headers || {}).map(([name, value]) => ({ name, value: String(value) }));
}

async function outputPath(file) {
  const target = path.resolve(String(file));
  if (await fs.stat(target).then(() => true, () => false)) {
    throw new Error(`File already exists: ${target}. Existing files are not overwritten; choose another path.`);
  }

  await fs.mkdir(path.dirname(target), { recursive: true });
  return target;
}

function urlMatches(pattern, url) {
  if (!pattern.includes("*")) {
    return url.includes(pattern);
  }

  const source = pattern.split(/\*+/).map(part => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${source}$`).test(url);
}

class NetworkMonitor {
  constructor(session) {
    this.counter = 0;
    this.harStart = null;
    this.awaitingResponse = new Set();
    this.idsByCdpId = new Map();
    this.interception = null;
    this.lastActivity = Date.now();
    this.order = [];
    this.requests = new Map();
    this.routes = [];
    this.session = session;
  }

  // browser.auth("login") registers what it types, so tool results, recorded requests, and HAR files do not hand the
  // password back by accident. Every character matches percent-encoded (as UTF-8, Latin-1, or Windows-1252, any
  // number of times), as an HTML entity, as a JSON escape, as UTF-8 read as Latin-1 or Windows-1252, or as itself,
  // in any mix. A script can still read the field and transform the value, so this is not a security boundary.
  // Returns false for a secret that is too long to be searched for.
  addSecret(secret) {
    if (secret.length > maxSecretLength) {
      return false;
    }

    const anyCase = hex => hex.replace(/[a-f]/g, digit => `[${digit}${digit.toUpperCase()}]`);
    const literal = text => text.replace(/[.*+?^${}()|[\]]/g, "\\$&");
    const percent = hex => `%(?:25)*${anyCase(hex)}`;

    // A literal %5c in the secret counts as a backslash, because a run of backslashes cannot start right after one.
    const source = [...secret.matchAll(/((?:\\|%5[cC])*)([^\\]?)/gu)].map(([, slashes, char], index) => {
      // The backslashes in front of a secret are matched by the pattern that joins every secret.
      const run = index ? backslashRun : `(?<=${backslash})`;
      if (!char) {
        return slashes && run;
      }

      const code = char.codePointAt(0);
      const bytes = Buffer.from(char);
      const legacyByte = code >= 0xa0 && code <= 0xff ? code : windows1252Bytes.get(char);

      // The character itself comes last, so a percent sign or an ampersand at the end of the secret does not match
      // only the first character of its own encoded form. A form in a legacy encoding sends a character it cannot
      // encode as a decimal entity and then percent-encodes the punctuation of that entity.
      const plain = [
        [...bytes].map(byte => percent(byte.toString(16).padStart(2, "0"))).join(""),
        legacyByte && percent(legacyByte.toString(16)),
        namedSecretChars[char],
        `(?:${entity}|${percent("26")})(?:#|${percent("23")})0*${code}(?:;|${percent("3b")})`,
        `${entity}#[xX]0*${anyCase(code.toString(16))};`,
        code > 0x7f && `${literal(bytes.toString("latin1"))}|${literal(windows1252.decode(bytes))}`,
        literal(char)
      ].filter(Boolean).join("|");
      const escaped = [
        shortJsonEscapes[char],
        char.split("").map(unit => `u${anyCase(unit.charCodeAt(0).toString(16).padStart(4, "0"))}`).join(backslashRun)
      ].filter(Boolean).join("|");

      // JSON escapes a quote and may escape a slash, and browser.read escapes a pipe inside a table cell.
      const before = slashes ? run : index && "\"/|".includes(char) ? `(?:${run})?` : "";

      return `(?:${run}(?:${escaped})|${before}(?:${plain}))`;
    }).join("");

    secrets.delete(source);
    secrets.add(source);

    // The oldest secrets leave first once the pattern is too long.
    let length = 0;
    for (const item of [...secrets].reverse()) {
      length += item.length;
      if (length > maxSecretPatternLength) {
        secrets.delete(item);
      }
    }

    // The longest pattern goes first, so a secret that starts with another one is not cut short. The backslashes in
    // front of a match are taken with it, all at once: a secret that follows one may be the rest of an escape such
    // as \t, and what remains must still be valid JSON. The lookahead with a backreference keeps the engine from
    // retrying shorter runs, so text full of backslashes is searched in linear time. A run longer than the bound is
    // left in place and the secret is searched for right after it.
    const sources = [...secrets].sort((a, b) => b.length - a.length);
    const start = `(?:(?<!${backslash})(?=(${backslash}{0,${maxBackslashRun}}))\\1|(?<=${backslash})(?!${backslash}))`;
    secretPattern = new RegExp(`${start}(?:${sources.join("|")})`, "g");

    return true;
  }

  redact(text) {
    if (!secretPattern || typeof text !== "string") {
      return text;
    }

    try {
      return text.replace(secretPattern, "[redacted]");
    } catch {
      // The engine quotes the whole pattern in its error, and the pattern spells out every secret.
      throw new Error("The text could not be searched for the passwords typed by browser.auth(\"login\"), so it was withheld.");
    }
  }

  // Strings are redacted one by one, before they are serialized, so the output is always valid JSON. Object keys are
  // left alone: replacing them could merge two entries into one.
  stringify(value) {
    return JSON.stringify(value, (_key, item) => this.redact(item), 2);
  }

  compactHeaders(headers) {
    return Object.fromEntries(Object.entries(headers || {}).map(([key, value]) => [
      key,
      truncateText(this.redact(Array.isArray(value) ? value.join("; ") : value), maxNetworkHeaderValueLength)
    ]));
  }

  handleEvent(method, params) {
    if (method === "Fetch.requestPaused") {
      this.handlePausedRequest(params)
        .catch(() => this.session.send("Fetch.continueRequest", { requestId: params.requestId }))
        .catch(() => { });
      return;
    }

    if (!method.startsWith("Network.")) {
      return;
    }

    this.lastActivity = Date.now();

    if (method === "Network.requestWillBeSent") {
      const previousId = this.idsByCdpId.get(params.requestId);
      if (previousId && params.redirectResponse) {
        this.updateResponse(previousId, params.redirectResponse);
        this.requests.get(previousId).finishedTimestamp = params.timestamp;
      }

      // The debugger drops the bytes of a body that is not UTF-8, such as a form sent by a page in a legacy encoding,
      // so that body is read from its raw bytes.
      const bytes = Buffer.concat((params.request?.postDataEntries || []).map(entry => Buffer.from(entry.bytes || "", "base64")));
      const postData = isUtf8(bytes) ? params.request?.postData : windows1252.decode(bytes);

      const id = `net-${++this.counter}`;
      const url = this.redact(params.request?.url || params.documentURL || "");
      let requestPath = url;
      try {
        const parsed = new URL(url);
        requestPath = `${parsed.pathname || "/"}${parsed.search || ""}`;
      } catch {
      }

      this.requests.set(id, {
        id,
        index: this.counter,
        cdpRequestId: params.requestId,
        frameId: params.frameId || null,
        loaderId: params.loaderId || null,
        documentURL: params.documentURL || null,
        request: {
          method: params.request?.method || "GET",
          url,
          path: requestPath,
          headers: this.compactHeaders(params.request?.headers || {}),
          postData: truncateText(this.redact(postData), maxNetworkPostDataLength),
          hasPostData: Boolean(params.request?.hasPostData)
        },
        response: null,
        type: params.type || null,
        initiator: params.initiator
          ? {
              type: params.initiator.type || null,
              url: params.initiator.url || null,
              lineNumber: params.initiator.lineNumber ?? null,
              columnNumber: params.initiator.columnNumber ?? null,
              stack: params.initiator.stack?.callFrames?.slice(0, 5).map(frame => ({
                functionName: frame.functionName || "",
                url: frame.url || "",
                lineNumber: frame.lineNumber ?? null,
                columnNumber: frame.columnNumber ?? null
              })) || null
            }
          : null,
        redirectFrom: previousId || null,
        timestamp: params.timestamp || null,
        wallTime: params.wallTime || null,
        finishedTimestamp: null,
        encodedDataLength: null,
        failed: null
      });
      this.order.push(id);
      this.idsByCdpId.set(params.requestId, id);
      this.awaitingResponse.add(params.requestId);

      const limit = this.harStart === null ? maxNetworkRequestItems : maxRecordedRequestItems;
      this.remove(this.order.slice(0, Math.max(0, this.order.length - limit)));
      return;
    }

    // A fetch whose body the page never reads does not emit loadingFinished, so a request stops counting for
    // networkidle once its response headers arrive; a body still streaming keeps lastActivity fresh instead.
    if (["Network.responseReceived", "Network.loadingFinished", "Network.loadingFailed"].includes(method)) {
      this.awaitingResponse.delete(params.requestId);
    }

    const record = this.requests.get(this.idsByCdpId.get(params.requestId));
    if (!record) {
      return;
    }

    if (method === "Network.responseReceived") {
      this.updateResponse(record.id, params.response, params.type);
      return;
    }

    if (method === "Network.responseReceivedExtraInfo") {
      record.responseExtraInfo = {
        statusCode: params.statusCode ?? null,
        headers: this.compactHeaders(params.headers || {})
      };
      return;
    }

    if (method === "Network.loadingFinished") {
      record.finishedTimestamp = params.timestamp || record.finishedTimestamp;
      if (Number.isFinite(params.encodedDataLength)) {
        record.encodedDataLength = params.encodedDataLength;
      }
      return;
    }

    if (method === "Network.loadingFailed") {
      record.finishedTimestamp = params.timestamp || record.finishedTimestamp;
      record.failed = {
        canceled: Boolean(params.canceled),
        errorText: params.errorText || "Network request failed",
        blockedReason: params.blockedReason || null,
        corsErrorStatus: params.corsErrorStatus || null
      };
    }
  }

  updateResponse(id, response, type = null) {
    const record = this.requests.get(id);
    const timing = response.timing;

    record.type = type || record.type;
    record.response = {
      url: response.url || record.request.url,
      status: response.status ?? null,
      statusText: response.statusText || "",
      headers: this.compactHeaders(response.headers || {}),
      mimeType: response.mimeType || null,
      protocol: response.protocol || null,
      remoteIPAddress: response.remoteIPAddress || null,
      remotePort: response.remotePort ?? null,
      fromDiskCache: Boolean(response.fromDiskCache),
      fromPrefetchCache: Boolean(response.fromPrefetchCache),
      fromServiceWorker: Boolean(response.fromServiceWorker),
      encodedDataLength: response.encodedDataLength ?? null,
      timing: timing
        ? {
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
          }
        : null
    };
  }

  summarize(record) {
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

  select({ filter, method, status, type } = {}) {
    const text = filter ? String(filter).toLowerCase() : "";
    const verb = method ? String(method).trim().toUpperCase() : "";
    const types = type ? [type].flat().join(",").toLowerCase().split(",").map(item => item.trim()) : null;
    const range = /^(\d+)-(\d+)$/.exec(String(status ?? ""));

    return this.order
      .map(id => this.summarize(this.requests.get(id)))
      .filter(item => !text || this.requests.get(item.id).request.url.toLowerCase().includes(text))
      .filter(item => !verb || item.method.toUpperCase() === verb)
      .filter(item => !types || types.includes(String(item.type).toLowerCase()))
      .filter(item => status == null
        || (range
          ? item.status >= Number(range[1]) && item.status <= Number(range[2])
          : /^\dxx$/i.test(String(status)) ? Math.floor(item.status / 100) === Number(String(status)[0]) : item.status === Number(status)));
  }

  logs(options = {}) {
    const method = typeof options?.filterMethod === "string" ? options.filterMethod.trim().toUpperCase() : "";
    const filter = typeof options?.filterPath === "string" ? options.filterPath.trim().toLowerCase() : "";
    const requests = this.select({ filter, method });

    return {
      ok: !this.session.captureError,
      captureError: this.session.captureError,
      count: requests.length,
      totalBuffered: this.order.length,
      truncatedToLast: maxNetworkRequestItems,
      filters: {
        method: method || null,
        path: filter || null
      },
      requests
    };
  }

  remove(ids) {
    for (const id of ids) {
      const record = this.requests.get(id);
      this.requests.delete(id);
      if (this.idsByCdpId.get(record.cdpRequestId) === id) {
        this.idsByCdpId.delete(record.cdpRequestId);
      }
    }

    this.order = this.order.filter(id => this.requests.has(id));
  }

  async readBody(record) {
    if (!record.response || record.failed) {
      return null;
    }

    try {
      const result = await this.session.send("Network.getResponseBody", { requestId: record.cdpRequestId });
      return { base64Encoded: Boolean(result.base64Encoded), body: typeof result.body === "string" ? result.body : "" };
    } catch (error) {
      return { unavailable: true, message: error.message || String(error) };
    }
  }

  async inspect(id) {
    const record = this.requests.get(String(id));
    if (!record) {
      return {
        ok: false,
        id,
        message: `Network request not found in the last ${maxNetworkRequestItems} captured requests.`
      };
    }

    const content = await this.readBody(record);
    return {
      ok: true,
      ...this.summarize(record),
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
      body: !content || content.unavailable
        ? content
        : {
            base64Encoded: content.base64Encoded,
            length: content.body.length,
            truncated: content.body.length > maxNetworkBodyLength,
            text: content.base64Encoded ? null : this.redact(content.body).slice(0, maxNetworkBodyLength),
            base64Preview: content.base64Encoded ? content.body.slice(0, maxNetworkBodyLength) : null
          }
    };
  }

  async route(url, settings) {
    const options = settings || {};
    if (typeof url !== "string" || !url) {
      throw new Error("network route requires a URL pattern: a substring, or a glob with *.");
    }

    if (options.status !== undefined && !(Number.isInteger(options.status) && options.status >= 100 && options.status <= 599)) {
      throw new Error("network route status must be an integer from 100 to 599.");
    }

    if (options.headers !== undefined && (!options.headers || typeof options.headers !== "object" || Array.isArray(options.headers))) {
      throw new Error("network route headers must be an object of header names and values.");
    }

    const badHeader = Object.entries(options.headers || {})
      .find(([name, value]) => !/^[\w!#$%&'*+.^`|~-]+$/.test(name) || /[\r\n]/.test(String(value)));

    if (badHeader) {
      throw new Error(`network route header '${badHeader[0]}' is not a valid HTTP header name or value.`);
    }

    const mock = options.body !== undefined || options.status !== undefined;
    this.unroute(url);
    this.routes.unshift({
      ...options,
      mock,
      resourceTypes: options.resourceType ? [options.resourceType].flat().join(",").toLowerCase().split(",").map(item => item.trim()) : null,
      url
    });

    // Workaround: in Electron 39, a Fetch.enable sent while requests are paused aborts them, and Fetch.disable
    // followed by Fetch.enable leaves them pending forever. So interception is enabled once, with "*", on the
    // first route and stays on for the session; matching happens in handlePausedRequest. The correct solution is
    // to enable only the routed patterns and disable on the last unroute, once Electron handles those switches.
    this.interception ??= this.session.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    await this.interception;

    return { routed: url, action: options.abort ? "abort" : mock ? "mock" : "continue" };
  }

  unroute(url) {
    this.routes = url === undefined ? [] : this.routes.filter(route => route.url !== url);

    return { unrouted: url ?? "all" };
  }

  async handlePausedRequest({ request, requestId, resourceType }) {
    const route = this.routes.find(item => urlMatches(item.url, request.url)
      && (!item.resourceTypes || item.resourceTypes.includes(String(resourceType).toLowerCase())));

    // Workaround: answering Fetch.requestPaused with fulfillRequest/failRequest in the same tick (or a microtask)
    // crashes the Electron 39 main process for cross-origin requests with a body. Yielding to the event loop
    // avoids it. Remove once Electron no longer segfaults when the reply is sent from inside the debugger event.
    await new Promise(resolve => setImmediate(resolve));

    if (route?.abort) {
      await this.session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => { });
      return;
    }

    if (!route?.mock) {
      await this.session.send("Fetch.continueRequest", {
        requestId,
        ...(route?.headers ? { headers: toHeaderList({ ...request.headers, ...route.headers }) } : {})
      });
      return;
    }

    const body = typeof route.body === "string" ? route.body : route.body === undefined ? "" : JSON.stringify(route.body);
    const origin = request.headers.Origin || request.headers.origin;
    let contentType = "text/plain; charset=utf-8";
    try {
      JSON.parse(body);
      contentType = "application/json";
    } catch {
    }

    await this.session.send("Fetch.fulfillRequest", {
      requestId,
      responseCode: route.status || 200,
      responseHeaders: toHeaderList({
        "Content-Type": contentType,
        ...(origin ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Credentials": "true" } : {}),
        ...route.headers
      }),
      body: Buffer.from(body).toString("base64")
    }).catch(error => {
      this.session.recordConsole({
        level: "error",
        type: "browser",
        text: `browser.network route "${route.url}" could not mock ${request.url}: ${error.message}`
      });

      // A mock that cannot be served must not fall through to the real server.
      return this.session.send("Fetch.failRequest", { requestId, errorReason: "Failed" }).catch(() => { });
    });
  }

  startHar() {
    this.harStart = this.counter;
    return { started: true };
  }

  async stopHar(file) {
    if (this.harStart === null) {
      throw new Error("HAR recording is not active. Call browser.network(\"har\", \"start\") first.");
    }

    const target = file ? await outputPath(file) : path.join(app.getPath("temp"), "browser-mcp-har", `har-${Date.now()}.har`);
    const records = this.order.map(id => this.requests.get(id)).filter(record => record.index > this.harStart);
    const entries = [];
    for (const record of records) {
      const content = await this.readBody(record);
      const summary = this.summarize(record);
      let queryString = [];
      try {
        queryString = [...new URL(record.request.url).searchParams].map(([name, value]) => ({ name, value }));
      } catch {
      }

      entries.push({
        startedDateTime: new Date((record.wallTime || 0) * 1000).toISOString(),
        time: summary.durationMs ?? 0,
        request: {
          method: record.request.method,
          url: record.request.url,
          httpVersion: record.response?.protocol || "",
          headers: toHeaderList(record.request.headers),
          queryString,
          cookies: [],
          headersSize: -1,
          bodySize: -1,
          ...(record.request.postData ? { postData: { mimeType: record.request.headers["Content-Type"] || "", text: record.request.postData } } : {})
        },
        response: {
          status: summary.status ?? 0,
          statusText: record.failed?.errorText || record.response?.statusText || "",
          httpVersion: record.response?.protocol || "",
          headers: toHeaderList(record.response?.headers),
          cookies: [],
          content: {
            size: content?.body?.length ?? 0,
            mimeType: summary.mimeType || "",
            ...(content?.body ? { text: content.body } : {}),
            ...(content?.base64Encoded ? { encoding: "base64" } : {})
          },
          redirectURL: "",
          headersSize: -1,
          bodySize: summary.sizeBytes ?? -1
        },
        cache: {},
        timings: { send: 0, wait: summary.durationMs ?? 0, receive: 0 }
      });
    }

    await fs.mkdir(path.dirname(target), { recursive: true });
    const har = { log: { version: "1.2", creator: { name: "browser-mcp", version: app.getVersion() }, entries } };
    await fs.writeFile(target, this.stringify(har));
    this.harStart = null;

    return { path: target, requestCount: entries.length };
  }
}

module.exports = { maxNetworkPostDataLength, NetworkMonitor, outputPath, stripQuery, urlMatches };
