const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const agentHtml = fs.readFileSync(path.join(__dirname, "browser-mcp-agent.html"), "utf8");
const reportCsv = "id,name\n1,Ada\n2,Grace\n";
const loginCredentials = { username: "ada", password: "fixture-secret" };
const basicCredentials = { username: "agent", password: "basic-secret" };
const slowDelayMs = 800;
const htmlType = "text/html; charset=utf-8";
const jsonType = "application/json";
const corsHeaders = {
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Allow-Methods": "*",
  "Access-Control-Allow-Origin": "*"
};

function send(response, status, type, body, headers = {}) {
  response.writeHead(status, { ...corsHeaders, "Cache-Control": "no-store", "Content-Type": type, ...headers });
  response.end(body);
}

function sendPage(response, title, body, status = 200, headers = {}) {
  send(response, status, htmlType, `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`, headers);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function loginForm(error = "") {
  return `
    <h1>Sign in</h1>
    <form method="post" action="/login">
      <label for="username">Username</label>
      <input id="username" name="username" autocomplete="username">
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password">
      <button type="submit">Sign in</button>
    </form>
    <p id="loginError">${error}</p>`;
}

function historyPage(response, name, other) {
  sendPage(response, `Page ${name}`, `<h1>Page ${name}</h1><a id="otherPage" href="/page-${other.toLowerCase()}">Go to page ${other}</a>`);
}

const routes = {
  "/agent": (_request, response, url) => {
    const otherHost = url.hostname === "localhost" ? "127.0.0.1" : "localhost";
    send(response, 200, htmlType, agentHtml.replaceAll("__CROSS_ORIGIN__", `http://${otherHost}:${url.port}`));
  },

  "/frame": (_request, response, url) => {
    const label = (url.searchParams.get("label") || "Plain").replace(/[^\w ]/g, "");
    sendPage(response, `${label} frame`, `
      <h2>${label} frame</h2>
      <button id="frameButton">${label} frame button</button>
      <input id="frameInput" aria-label="${label} frame input">
      <p id="frameCount">0</p>
      <script>
        let clicks = 0;
        const report = trusted => window.top.postMessage({
          fixtureFrame: ${JSON.stringify(label)},
          clicks,
          value: document.getElementById("frameInput").value,
          trusted
        }, "*");

        document.getElementById("frameButton").addEventListener("click", event => {
          document.getElementById("frameCount").textContent = String(++clicks);
          report(event.isTrusted);
        });
        document.getElementById("frameInput").addEventListener("input", event => report(event.isTrusted));
      </script>`);
  },

  "/nested": (_request, response) => sendPage(
    response,
    "Nested host",
    "<h2>Nested host</h2><iframe id=\"innerFrame\" title=\"Inner frame\" src=\"/frame?label=Nested\" style=\"border:1px solid #9db1c9;height:90px;width:280px\"></iframe>"
  ),

  "/api/echo": async (request, response) => send(response, 200, jsonType, JSON.stringify({
    ok: true,
    method: request.method,
    body: (await readBody(request)).toString("utf8")
  })),

  "/api/data": (_request, response) => send(response, 200, jsonType, JSON.stringify({ real: true })),

  "/api/slow": (_request, response) => {
    setTimeout(() => send(response, 200, jsonType, JSON.stringify({ slow: true })), slowDelayMs);
  },

  "/download/report.csv": (_request, response) => send(response, 200, "text/csv; charset=utf-8", reportCsv, {
    "Content-Disposition": "attachment; filename=\"report.csv\""
  }),

  "/upload": async (request, response) => {
    const body = (await readBody(request)).toString("latin1");
    const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(request.headers["content-type"] || "");
    const files = boundary
      ? body.split(`--${boundary[1] || boundary[2]}`).slice(1, -1).map(part => {
          const headerEnd = part.indexOf("\r\n\r\n");
          return {
            name: /filename="([^"]*)"/.exec(part.slice(0, headerEnd))?.[1] ?? null,
            size: part.length - headerEnd - 6
          };
        })
      : [{ name: null, size: body.length }];

    send(response, 200, jsonType, JSON.stringify({ files }));
  },

  "/login": async (request, response) => {
    if (request.method !== "POST") {
      sendPage(response, "Sign in", loginForm());
      return;
    }

    const form = new URLSearchParams((await readBody(request)).toString("utf8"));
    if (form.get("username") !== loginCredentials.username || form.get("password") !== loginCredentials.password) {
      sendPage(response, "Sign in", loginForm("Invalid credentials"), 401);
      return;
    }

    response.writeHead(302, { "Cache-Control": "no-store", Location: "/welcome", "Set-Cookie": "session=ok; Path=/" });
    response.end();
  },

  "/welcome": (request, response) => {
    const signedIn = /(?:^|;\s*)session=ok(?:;|$)/.test(request.headers.cookie || "");
    sendPage(response, "Welcome", `<h1>Welcome</h1><p id="sessionStatus">${signedIn ? "signed in" : "anonymous"}</p>`);
  },

  "/alert-on-load": (_request, response) => sendPage(response, "Alert on load", `
    <p id="status">before</p>
    <script>
      alert("fixture load alert");
      document.getElementById("status").textContent = "after";
    </script>`),

  "/dialog-loop": (_request, response) => sendPage(response, "Dialog loop", `
    <script>
      while (!prompt("fixture loop prompt")) {
      }
    </script>`),

  "/page-a": (_request, response) => historyPage(response, "A", "B"),

  "/page-b": (_request, response) => historyPage(response, "B", "A"),

  "/errors": (_request, response) => sendPage(response, "Errors fixture", `
    <h1>Errors fixture</h1>
    <img id="missingImage" src="/missing.png" alt="Missing image">
    <script>
      console.error("fixture console error");
      setTimeout(() => {
        throw new Error("fixture uncaught exception");
      }, 0);
      Promise.reject(new Error("fixture unhandled rejection"));
    </script>`),

  "/basic": (request, response) => {
    const { username, password } = basicCredentials;
    const authorized = request.headers.authorization === `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

    send(
      response,
      authorized ? 200 : 401,
      jsonType,
      JSON.stringify(authorized ? { authorized, user: username } : { authorized }),
      authorized ? {} : { "WWW-Authenticate": "Basic realm=\"fixture\"" }
    );
  },

  "/headers": (request, response) => send(response, 200, jsonType, JSON.stringify({ headers: request.headers }))
};

function handleRequest(request, response) {
  const url = new URL(request.url, `http://${request.headers.host}`);
  if (request.method === "OPTIONS") {
    send(response, 204, "text/plain", "");
    return;
  }

  const route = routes[url.pathname];
  if (!route) {
    send(response, 404, "text/plain", "Not found");
    return;
  }

  Promise.resolve(route(request, response, url)).catch(error => send(response, 500, "text/plain", error.stack));
}

async function startFixtureServer(port) {
  const servers = [];

  // Chromium and Node may resolve "localhost" to ::1 before 127.0.0.1, so the second origin needs both loopbacks.
  // IPv6 loopback is optional: machines without it still reach localhost through 127.0.0.1.
  for (const host of ["127.0.0.1", "::1"]) {
    const server = http.createServer(handleRequest);
    const listening = await new Promise((resolve, reject) => {
      server.once("error", host === "::1" ? () => resolve(false) : reject);
      server.listen(port, host, () => resolve(true));
    });

    if (listening) {
      servers.push(server);
    }
  }

  return {
    origin: `http://127.0.0.1:${port}`,
    crossOrigin: `http://localhost:${port}`,
    close: () => Promise.all(servers.map(server => {
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    }))
  };
}

if (require.main === module) {
  startFixtureServer(Number(process.argv[2] || 55351))
    .then(server => process.stdout.write(`Browser MCP agent fixture listening at ${server.origin}/agent\n`));
}

module.exports = { basicCredentials, loginCredentials, reportCsv, slowDelayMs, startFixtureServer };
