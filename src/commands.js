const fs = require("node:fs/promises");
const path = require("node:path");
const { once } = require("node:events");
const { clipboard } = require("electron");
const {
  backendNodeIdOf,
  contextLostPattern,
  evaluate,
  findByRole,
  nodeAt,
  pageCall,
  pageHandle,
  pointOf,
  quadOf,
  resolveTarget,
  scopeRoot,
  shadowElements,
  snapshotTree
} = require("./elements");
const { buttonMasks, click, drag, keyEvent, mouseEvent, pointerFeedback, pressKey, releaseButton, sendKey, sleep, typeText } = require("./input");
const { outputPath, urlMatches } = require("./network");
const { readPage } = require("./reader");
const { listSecrets, readSecret, removeSecret, renameSecret, writeSecret } = require("./vault");

const maxConsoleLogItems = 50;
const pollIntervalMs = 100;
const actionMarginMs = 500;
const networkIdleMs = 500;
const fileChooserTimeoutMs = 3000;
const optionListDelayMs = 150;
const checkedStateTimeoutMs = 1000;
const scrollStartMs = 200;
const scrollSettleMs = 500;
const loadStates = ["load", "domcontentloaded", "networkidle"];
const fixedInputTypes = ["button", "checkbox", "file", "hidden", "image", "radio", "reset", "submit"];
const loginFieldTimeoutMs = 5000;
const minRedactedPasswordLength = 6;
const millisecondsPerDay = 24 * 60 * 60 * 1000;
const targetStates = ["attached", "detached", "hidden", "visible"];
const positionalStrategies = ["first", "last", "nth"];
const findStrategies = ["role", "text", "label", "placeholder", "alt", "title", "testid", ...positionalStrategies];
const defaultStyleProperties = [
  "display", "visibility", "opacity", "color", "background-color", "font-size", "font-weight", "font-family", "cursor", "position", "z-index"
];
const usernameSelectors = [
  "input[type=email]", "input[name=email]", "input[id=email]", "input[autocomplete=email]", "input[autocomplete=username]",
  "input[name=username]", "input[name*=email i]", "input[name*=user i]", "input[id*=email i]", "input[id*=user i]",
  "input[type=text]", "input:not([type])"
];
const passwordSelectors = ["input[type=password]"];
const submitSelectors = ["button[type=submit]", "input[type=submit]", "button:not([type])"];
const confirmCategories = {
  navigate: ["navigate", "back", "forward", "reload", "pushstate"],
  click: ["click", "dblclick", "leftClick", "rightClick", "check", "uncheck", "select", "drag"],
  fill: ["fill", "type", "press", "keyboard"],
  upload: ["upload"],
  download: ["download"],
  network: ["network", "networkLogs", "inspectNetworkRequest", "set", "setViewport", "setEmulation", "setColorScheme"],
  state: ["state", "auth", "cookies", "storage", "clipboard"]
};

function subcommand(helper, actions, action, args) {
  if (!Object.hasOwn(actions, action)) {
    throw new Error(`Unknown browser.${helper} action '${action}'. Valid actions: ${Object.keys(actions).join(", ")}.`);
  }

  return actions[action](...args);
}

function remainingMs(session) {
  return Math.max(pollIntervalMs, session.deadline - Date.now() - actionMarginMs);
}

function describe(session, objectId) {
  return pageCall(session, objectId, function () { return describeElement(this); });
}

async function resolvePoint(session, args, actionable = false) {
  if (typeof args[0] === "number") {
    const [x, y, ...rest] = args;
    const objectId = await nodeAt(session, x, y);
    if (!objectId) {
      throw new Error(`No element at (${x}, ${y}). Coordinates are viewport CSS pixels, and the point may be outside the viewport.`);
    }

    const target = await pageCall(session, objectId, function () { return describeElement(this.nodeType === 1 ? this : this.parentElement); });

    return { x, y, rest, target };
  }

  return { ...await pointOf(session, args[0], actionable), rest: args.slice(1) };
}

async function pointerAction(session, args, actionable, action) {
  const point = await resolvePoint(session, args, actionable);
  await action(point, ...point.rest);

  return { ok: true, target: point.target, url: session.view.webContents.getURL() };
}

async function historyAction(session, trigger) {
  const kind = await session.settleNavigation(trigger);

  return { ok: true, navigated: kind !== "none", url: session.view.webContents.getURL() };
}

async function setChecked(session, target, wanted) {
  const objectId = await resolveTarget(session, target);
  const isOn = () => pageCall(session, objectId, function () { return isChecked(this); });

  if (await isOn() !== wanted) {
    // A native input hidden behind a styled label cannot receive a real click, so it gets a DOM click instead.
    await commands.click(session, { objectId }).catch(() => pageCall(session, objectId, function () { this.click(); }));

    const deadline = Date.now() + checkedStateTimeoutMs;
    while (await isOn() !== wanted) {
      if (Date.now() >= deadline) {
        throw new Error(`Clicking the element did not change its checked state to ${wanted}.`);
      }

      await sleep(pollIntervalMs);
    }
  }

  return { ok: true, checked: wanted, target: await describe(session, objectId) };
}

async function awaitDownload(session, file, timeout, trigger) {
  const target = file ? await outputPath(file) : null;
  const finished = !trigger && session.finishedDownload
    ? Promise.resolve([session.finishedDownload])
    : once(session, "download", { signal: AbortSignal.timeout(timeout) });
  finished.catch(() => { });
  session.downloadPath = target;

  try {
    await trigger?.();
    const [download] = await finished.catch(() => {
      throw new Error(`No download finished within ${timeout}ms`);
    });
    if (download.state !== "completed") {
      throw new Error(`Download ${download.state}: ${download.url}`);
    }

    if (target && download.path !== target) {
      await fs.copyFile(download.path, target);
    }

    return { ...download, path: target || download.path };
  } finally {
    session.downloadPath = null;
    session.finishedDownload = null;
  }
}

function applyHeaders(session) {
  return session.send("Network.setExtraHTTPHeaders", {
    headers: { ...session.extraHeaders, ...(session.authorization ? { Authorization: session.authorization } : {}) }
  });
}

function takeConfirmation(session, id) {
  const pending = session.pendingConfirmation;
  if (!pending || pending.id !== id) {
    throw new Error("No pending confirmation");
  }

  session.pendingConfirmation = null;
  return pending;
}

const commands = {
  auth: (session, action, name, options = {}) => {
    const { dataDir } = session.manager;
    const withoutPassword = profile => Object.fromEntries(Object.entries(profile).filter(([key]) => key !== "password"));

    return subcommand("auth", {
      delete: async () => {
        await removeSecret(dataDir, "auth", name);
        return { deleted: name };
      },
      list: async () => ({
        profiles: await Promise.all((await listSecrets(dataDir, "auth")).map(async item => {
          const { url, username } = await readSecret(dataDir, "auth", item.name);
          return { name: item.name, url, username };
        }))
      }),
      login: async () => {
        const profile = await readSecret(dataDir, "auth", name);
        const pick = async (label, custom, defaults) => {
          const deadline = Date.now() + loginFieldTimeoutMs;
          for (;;) {
            const handle = await pageHandle(session, null, function (selectors) {
              for (const selector of selectors) {
                const element = queryAllDeep(document, selector).find(isVisible);
                if (element) {
                  return element;
                }
              }

              return null;
            }, custom ? [custom] : defaults);
            if (handle.subtype === "node") {
              return { objectId: handle.objectId };
            }

            if (Date.now() >= deadline) {
              throw new Error(`Login ${label} was not found on ${profile.url}. Save the profile again with ${label}Selector.`);
            }

            await sleep(pollIntervalMs);
          }
        };

        // A short password is left alone: replacing every occurrence of it would garble unrelated text in results.
        // A page may trim the password before it sends it, and it builds a Basic Authorization value from UTF-8 bytes
        // or, with btoa, from Latin-1 ones, so both values are registered for the password as typed and as trimmed.
        // The host collapses whitespace when it renders text, so that form is registered too. Older secrets are
        // dropped first, so the password goes last.
        const trimmed = profile.password.trim();
        const sent = [...new Set([trimmed, profile.password])].filter(Boolean);
        const forms = [
          trimmed.replace(/\s+/g, " "),
          ...sent.flatMap(password => ["utf8", "latin1"].map(
            encoding => Buffer.from(`${profile.username}:${password}`, encoding).toString("base64")
          )),
          ...sent
        ].filter(Boolean);

        if (profile.password.length >= minRedactedPasswordLength) {
          forms.filter(form => form.length >= minRedactedPasswordLength).forEach(form => session.network.addSecret(form));
        }

        // A form can be refused for its length, or dropped again to make room for the ones registered after it.
        const redacted = forms.every(form => session.network.redact(form) === "[redacted]");

        await session.navigate(profile.url);
        await commands.fill(session, await pick("username", profile.usernameSelector, usernameSelectors), profile.username);
        await commands.fill(session, await pick("password", profile.passwordSelector, passwordSelectors), profile.password);
        const submit = await pick("submit", profile.submitSelector, submitSelectors);
        await session.settleNavigation(() => commands.click(session, submit));

        return {
          ok: true,
          name,
          title: session.view.webContents.getTitle(),
          url: session.view.webContents.getURL(),
          ...(redacted ? {} : { warning: `The password is shorter than ${minRedactedPasswordLength} characters, as typed or once its whitespace is trimmed and collapsed, or it or its Basic Authorization value is too long, so it is not fully redacted from results, recorded requests, and HAR files.` })
        };
      },
      save: async () => {
        const { password, passwordSelector, submitSelector, url, username, usernameSelector } = options;
        if (![url, username, password].every(value => typeof value === "string" && value) || !URL.canParse(url)) {
          throw new Error("browser.auth(\"save\", name, { url, username, password }) requires an absolute URL and the three values as non-empty strings.");
        }

        await writeSecret(dataDir, "auth", name, {
          name,
          url,
          username,
          password,
          usernameSelector,
          passwordSelector,
          submitSelector,
          createdAt: new Date().toISOString()
        });
        return { saved: name };
      },
      show: async () => ({ profile: withoutPassword(await readSecret(dataDir, "auth", name)) })
    }, action, []);
  },
  back: session => historyAction(session, () => session.goToOffset(-1)),
  check: (session, target) => setChecked(session, target, true),
  click: (session, ...args) => pointerAction(session, args, true, (point, options) => click(session, point.x, point.y, {
    button: options?.button,
    clickCount: options?.count,
    duration: options?.duration
  })),
  clipboard: (session, action = "read", text = "") => subcommand("clipboard", {
    copy: () => {
      session.view.webContents.copy();
      return { ok: true };
    },
    paste: () => {
      session.view.webContents.paste();
      return { ok: true };
    },
    read: () => ({ text: clipboard.readText() }),
    write: () => {
      clipboard.writeText(String(text));
      return { ok: true };
    }
  }, action, []),
  confirm: (session, id) => {
    const pending = takeConfirmation(session, id);
    return commands[pending.name](session, ...pending.args);
  },
  consoleLogs: session => session.consoleEntries.slice(-maxConsoleLogItems),
  cookies: (session, action = "get", ...args) => subcommand("cookies", {
    clear: async ({ all } = {}) => {
      if (all) {
        await session.send("Network.clearBrowserCookies");
        return { cleared: "all" };
      }

      const { cookies } = await session.send("Network.getCookies");
      await Promise.all(cookies.map(cookie => session.send("Network.deleteCookies", {
        domain: cookie.domain,
        name: cookie.name,
        path: cookie.path
      })));
      return { cleared: cookies.length };
    },
    get: ({ all, urls } = {}) => all
      ? session.send("Network.getAllCookies")
      : session.send("Network.getCookies", urls ? { urls: [urls].flat() } : {}),
    set: async (name, value, options = {}) => {
      if (typeof name !== "string" || !name || value == null || typeof value === "object") {
        throw new Error("browser.cookies(\"set\", name, value) requires a name and a string, number, or boolean value.");
      }

      const sameSite = options.sameSite && `${options.sameSite[0].toUpperCase()}${options.sameSite.slice(1).toLowerCase()}`;
      const { success } = await session.send("Network.setCookie", {
        url: session.view.webContents.getURL(),
        ...options,
        name,
        value: String(value),
        ...(sameSite ? { sameSite } : {})
      });
      if (!success) {
        throw new Error(`The browser rejected cookie '${name}'. Check url/domain; sameSite "None" also requires secure: true.`);
      }

      return { ok: true, name };
    }
  }, action, args),
  dblclick: (session, ...args) => pointerAction(session, args, true, point => click(session, point.x, point.y, { clickCount: 2 })),
  deny: (session, id) => ({ denied: takeConfirmation(session, id).id }),
  dismissDialog: session => session.dismissDialog(),
  download: async (session, target, file) => {
    const point = await pointOf(session, target, true);
    return awaitDownload(session, file, remainingMs(session), () => click(session, point.x, point.y));
  },
  drag: async (session, ...args) => {
    const from = await resolvePoint(session, args, true);
    const toPoint = typeof from.rest[0] === "number";
    const [duration = 500, isLeftClick = true] = from.rest.slice(toPoint ? 2 : 1);

    // A destination that does not exist fails here, before the button goes down and clicks the source. A destination
    // given as a point is used as it is, so a drag can end outside the viewport.
    if (!toPoint) {
      await resolveTarget(session, from.rest[0]);
    } else if (!Number.isFinite(from.rest[0]) || !Number.isFinite(from.rest[1])) {
      throw new Error(`browser.drag destination (${from.rest[0]}, ${from.rest[1]}) must be two finite numbers, a selector, or a ref.`);
    }

    await drag(session, from, () => toPoint ? { x: from.rest[0], y: from.rest[1] } : resolvePoint(session, from.rest), {
      button: isLeftClick ? "left" : "right",
      duration
    });

    return { ok: true, target: from.target, url: session.view.webContents.getURL() };
  },
  errors: (session, { clear } = {}) => {
    const errors = session.consoleEntries
      .filter(entry => entry.type === "exception")
      .map(({ column, line, source, stack, text, timestamp }) => ({ text, url: source, line, column, stack, timestamp }));
    if (clear) {
      session.consoleEntries = session.consoleEntries.filter(entry => entry.type !== "exception");
    }

    return { errors };
  },
  fill: async (session, target, text) => {
    const objectId = await resolveTarget(session, target);
    const value = String(text ?? "");
    const acceptsTyping = await pageCall(session, objectId, function (text, fixedInputTypes) {
      const typed = this.isContentEditable || ["email", "number", "password", "search", "tel", "text", "textarea", "url"].includes(this.type);
      const editable = this.isContentEditable
        || (["input", "textarea"].includes(this.localName) && !this.readOnly && !fixedInputTypes.includes(this.type));
      if (!editable || this.matches(":disabled")) {
        throw new Error(`Element is not editable: ${this.localName}.`);
      }

      this.focus();
      if (this.isContentEditable) {
        this.ownerDocument.getSelection().selectAllChildren(this);
      } else if (typed) {
        this.select();
      } else {
        this.value = text;
        this.dispatchEvent(new Event("input", { bubbles: true }));
        this.dispatchEvent(new Event("change", { bubbles: true }));
      }

      return typed;
    }, value, fixedInputTypes);
    if (acceptsTyping) {
      await (value ? session.send("Input.insertText", { text: value }) : sendKey(session, "Delete"));
    }

    if (value && !await pageCall(session, objectId, function () { return this.isContentEditable ? this.textContent : this.value; })) {
      throw new Error("The field is empty after fill: the browser rejected the value. Use the format the field expects, such as YYYY-MM-DD for a date input.");
    }

    return { ok: true, target: await describe(session, objectId) };
  },
  find: async (session, strategy, ...rest) => {
    const [value, action = "click", text, options] = strategy === "nth" ? rest.slice(1) : rest;
    if (!findStrategies.includes(strategy)) {
      throw new Error(`Unknown strategy '${strategy}' for find. Valid strategies: ${findStrategies.join(", ")}.`);
    }

    if (!Object.hasOwn(findActions, action)) {
      throw new Error(`Unknown action '${action}' for find. Valid actions: ${Object.keys(findActions).join(", ")}.`);
    }

    let objectId = null;
    if (strategy === "role") {
      objectId = await findByRole(session, value, options || {});
    } else {
      const handle = await pageHandle(session, await scopeRoot(session), function (strategy, value, exact, index) {
        const root = rootOf(this);
        if (["first", "last", "nth"].includes(strategy)) {
          return queryAllDeep(root, value).at(strategy === "first" ? 0 : strategy === "last" ? -1 : index) ?? null;
        }

        const wanted = String(value).replace(/\s+/g, " ").trim().toLowerCase();
        const matches = text => {
          const normalized = String(text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
          return exact ? normalized === wanted : normalized.includes(wanted);
        };
        const byAttribute = name => queryAllDeep(root, `[${name}]`).filter(element => matches(element.getAttribute(name)));
        const candidates = {
          alt: () => byAttribute("alt"),
          label: () => [
            ...queryAllDeep(root, "label")
              .filter(label => matches(label.textContent))
              .map(label => label.control || label.querySelector("input, select, textarea"))
              .filter(Boolean),
            ...byAttribute("aria-label")
          ],
          placeholder: () => byAttribute("placeholder"),
          testid: () => queryAllDeep(root, "[data-testid]").filter(element => element.getAttribute("data-testid") === String(value)),
          text: () => queryAllDeep(root, "*").filter(element => !["script", "style", "noscript"].includes(element.localName)
            && matches(element.textContent)
            && ![...element.children].some(child => matches(child.textContent))),
          title: () => byAttribute("title")
        }[strategy]();

        return candidates.find(isVisible) || candidates[0] || null;
      }, strategy, value, Boolean(options?.exact), Number(rest[0]));
      if (handle.subtype !== "node") {
        throw new Error(positionalStrategies.includes(strategy)
          ? `No element at index ${strategy === "nth" ? rest[0] : strategy} for selector '${value}'`
          : `No element found by ${strategy} '${value}'`);
      }

      objectId = handle.objectId;
    }

    return findActions[action](session, { objectId }, text);
  },
  focus: async (session, target) => {
    const objectId = await resolveTarget(session, target);
    await pageCall(session, objectId, function () { this.focus(); });

    return { ok: true, target: await describe(session, objectId) };
  },
  forward: session => historyAction(session, () => session.goToOffset(1)),
  frame: async (session, target = "main") => {
    if (target === "main") {
      session.activeFrame = null;
      return { ok: true, frame: "main" };
    }

    const objectId = await resolveTarget(session, target);
    if (!await pageCall(session, objectId, function () { return ["iframe", "frame"].includes(this.localName); })) {
      throw new Error("Target is not an iframe element");
    }

    session.activeFrame = await backendNodeIdOf(session, objectId);
    return { ok: true, frame: await describe(session, objectId) };
  },
  get: async (session, what, target, extra) => {
    const contents = session.view.webContents;
    if (what === "url") {
      return contents.getURL();
    }

    if (what === "title") {
      return contents.getTitle();
    }

    if (what === "count") {
      return pageCall(session, await scopeRoot(session), function (selector) { return queryAllDeep(rootOf(this), selector).length; }, target);
    }

    const objectId = await resolveTarget(session, target);
    if (what === "box") {
      const box = await quadOf(session, objectId);
      if (!box) {
        throw new Error("Element has no box: it is not rendered.");
      }

      return box;
    }

    return pageCall(session, objectId, function (what, extra) {
      const readers = {
        attr: () => this.getAttribute(extra),
        html: () => this.innerHTML,
        styles: () => {
          const style = getComputedStyle(this);
          return Object.fromEntries(extra.map(name => [name, style.getPropertyValue(name)]));
        },
        text: () => (this.innerText ?? this.textContent ?? "").trim(),
        value: () => this.value ?? null
      };
      if (!Object.hasOwn(readers, what)) {
        throw new Error(`Unknown browser.get property '${what}'. Valid properties: text, html, value, attr, styles, box, count, url, title.`);
      }

      return readers[what]();
    }, what, what === "styles" ? [extra ?? defaultStyleProperties].flat() : extra);
  },
  highlight: async (session, target) => {
    const objectId = await resolveTarget(session, target);
    await pageCall(session, objectId, function () {
      if ("browserMcpOutline" in this.dataset) {
        return;
      }

      this.dataset.browserMcpOutline = this.style.outline;
      this.style.outline = "2px solid red";
      setTimeout(() => {
        this.style.outline = this.dataset.browserMcpOutline;
        delete this.dataset.browserMcpOutline;
      }, 3000);
    });

    return { ok: true, target: await describe(session, objectId) };
  },
  hover: (session, ...args) => pointerAction(session, args, false, async point => {
    await pointerFeedback(session, point.x, point.y, "hover");
    await mouseEvent(session, "mouseMoved", point.x, point.y);
  }),
  inspect: session => {
    session.openDevTools();
    return { ok: true };
  },
  inspectNetworkRequest: (session, id) => session.network.inspect(id),
  is: async (session, what, target) => pageCall(session, await resolveTarget(session, target), function (what) {
    const states = {
      checked: () => isChecked(this),
      enabled: () => !this.disabled && !this.matches(":disabled"),
      visible: () => isVisible(this)
    };
    if (!Object.hasOwn(states, what)) {
      throw new Error(`Unknown browser.is state '${what}'. Valid states: visible, enabled, checked.`);
    }

    return states[what]();
  }, what),
  keyboard: (session, action, value) => subcommand("keyboard", {
    down: () => keyEvent(session, false, value),
    inserttext: () => session.send("Input.insertText", { text: String(value) }),
    type: () => typeText(session, value),
    up: () => keyEvent(session, true, value)
  }, action, []).then(() => ({ ok: true })),
  leftClick: (session, ...args) => pointerAction(session, args, true, (point, duration = 0) => click(session, point.x, point.y, { duration })),
  mouse: async (session, action, ...args) => {
    const { x, y } = session.mouse;

    await subcommand("mouse", {
      down: (button = "left") => {
        session.buttons |= buttonMasks[button];
        return mouseEvent(session, "mousePressed", x, y, { button, buttons: session.buttons, clickCount: 1 });
      },
      move: (toX, toY) => {
        if (![toX, toY].every(Number.isFinite)) {
          throw new Error("browser.mouse(\"move\", x, y) requires numeric viewport coordinates.");
        }

        return mouseEvent(session, "mouseMoved", toX, toY, {
          button: Object.keys(buttonMasks).find(name => session.buttons & buttonMasks[name]) || "none",
          buttons: session.buttons
        });
      },
      up: (button = "left") => {
        session.buttons &= ~buttonMasks[button];
        return releaseButton(session, button, x, y, { buttons: session.buttons, clickCount: 1 });
      },
      wheel: (deltaY = 100, deltaX = 0) => mouseEvent(session, "mouseWheel", x, y, { deltaX, deltaY })
    }, action, args);

    return { ok: true, ...session.mouse };
  },
  navigate: (session, url) => session.navigate(url),
  network: (session, action, ...args) => subcommand("network", {
    har: (step, file) => subcommand("network har", {
      start: () => session.network.startHar(),
      stop: () => session.network.stopHar(file)
    }, step, []),
    request: id => session.network.inspect(id),
    requests: (options = {}) => {
      const requests = session.network.select(options);
      if (options.clear) {
        session.network.remove(requests.map(item => item.id));
      }

      return { requests };
    },
    route: (url, options) => session.network.route(url, options),
    unroute: url => session.network.unroute(url)
  }, action, args),
  networkLogs: (session, options) => session.network.logs(options),
  press: async (session, chord) => {
    await pressKey(session, chord);
    return { ok: true };
  },
  pushstate: (session, url) => {
    if (typeof url !== "string" || !url) {
      throw new Error("browser.pushstate requires a URL string.");
    }

    const push = function (target) {
      const absolute = new URL(target, location.href).href;
      if (new URL(absolute).origin !== location.origin) {
        throw new Error("browser.pushstate cannot leave the current origin. Use browser.navigate(url) instead.");
      }

      if (absolute !== location.href) {
        if (typeof window.next?.router?.push === "function") {
          window.next.router.push(target);
        } else {
          history.pushState(null, "", absolute);
          dispatchEvent(new PopStateEvent("popstate", { state: null }));
        }
      }

      return { url: location.href };
    };

    return evaluate(session, `(${push})(${JSON.stringify(url)})`);
  },
  read: async (session, ...args) => {
    const [url, options] = typeof args[0] === "string" ? args : [null, args[0]];
    if (url) {
      await session.navigate(url);
    }

    return readPage(session, options);
  },
  reload: async session => {
    const result = await historyAction(session, () => session.reload());
    if (!result.navigated) {
      throw new Error("The page did not reload. It is the result of a form submission, which the browser does not send again without asking. Use browser.navigate(url) instead.");
    }

    return result;
  },
  rightClick: (session, ...args) => pointerAction(session, args, true, (point, duration = 0) => click(session, point.x, point.y, {
    button: "right",
    duration
  })),
  screenshot: session => session.captureScreenshot(),
  scroll: async (session, ...args) => ({
    ...await pointerAction(session, args, false, async (point, delta = 0, deltaX = 0) => {
      await pointerFeedback(session, point.x, point.y, "scroll");

      const settled = pageCall(session, null, function (startMs, settleMs) {
        return new Promise(resolve => {
          const finish = () => {
            clearTimeout(timer);
            removeEventListener("scroll", onScroll, true);
            removeEventListener("scrollend", finish, true);
            resolve();
          };
          const onScroll = () => {
            clearTimeout(timer);
            timer = setTimeout(finish, settleMs);
          };
          let timer = setTimeout(finish, startMs);

          addEventListener("scroll", onScroll, true);
          addEventListener("scrollend", finish, true);
        });
      }, scrollStartMs, scrollSettleMs);

      await Promise.all([settled, mouseEvent(session, "mouseWheel", point.x, point.y, { deltaX, deltaY: delta })]);
    }),
    ...await pageCall(session, null, function () { return { scrollX, scrollY }; })
  }),
  select: async (session, target, ...values) => {
    const objectId = await resolveTarget(session, target);
    const wanted = values.flat().map(String);
    const selected = await pageCall(session, objectId, function (values) {
      if (this.matches(":disabled")) {
        throw new Error("Element is disabled, so its options cannot be selected.");
      }

      if (this.localName !== "select") {
        return null;
      }

      if (!this.multiple && values.length !== 1) {
        throw new Error("browser.select needs exactly one value for a single select.");
      }

      const options = [...this.options];
      const picked = values.map(value => options.find(option => option.value === value) || options.find(option => option.label.trim() === value));
      const missing = values.filter((_value, index) => !picked[index]);
      if (missing.length) {
        throw new Error(`No option matched ${JSON.stringify(missing)}. Available options: ${options.map(option => JSON.stringify(option.value)).join(", ")}`);
      }

      const disabled = picked.filter(option => option.matches(":disabled"));
      if (disabled.length) {
        throw new Error(`Option ${disabled.map(option => JSON.stringify(option.value)).join(", ")} is disabled.`);
      }

      if (this.multiple) {
        for (const option of options) {
          option.selected = picked.includes(option);
        }
      } else {
        picked[0].selected = true;
      }

      this.dispatchEvent(new Event("input", { bubbles: true }));
      this.dispatchEvent(new Event("change", { bubbles: true }));

      return [...this.selectedOptions].map(option => option.value);
    }, wanted);
    if (selected) {
      return { ok: true, selected };
    }

    for (const name of wanted) {
      if (await pageCall(session, objectId, function () { return this.getAttribute("aria-expanded") !== "true"; })) {
        await commands.click(session, { objectId });
        await sleep(optionListDelayMs);
      }

      const option = await pageHandle(session, objectId, function (name) {
        const normalize = text => String(text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
        const lists = (this.getAttribute("aria-controls") || this.getAttribute("aria-owns") || "")
          .split(/\s+/)
          .map(id => id && this.getRootNode().getElementById(id))
          .filter(Boolean);
        const options = (lists.length ? lists : [this, this.getRootNode()])
          .flatMap(list => [...list.querySelectorAll("[role=option]")])
          .filter(isVisible);
        const match = options.find(option => [option.textContent, option.getAttribute("data-value"), option.getAttribute("aria-label")]
          .some(text => normalize(text) === normalize(name)));
        if (!match) {
          const available = [...new Set(options.map(option => JSON.stringify(option.textContent.trim())))].join(", ");
          throw new Error(`No option matched ${JSON.stringify([name])}. Available options: ${available}`);
        }

        return match;
      }, name);
      await commands.click(session, { objectId: option.objectId });
    }

    return { ok: true, selected: wanted };
  },
  session: (session, action = "current") => subcommand("session", {
    current: () => session.getContext(),
    list: () => ({ sessions: session.manager.getContext().sessions })
  }, action, []),
  set: (session, what, ...args) => subcommand("set", {
    credentials: async (username, password = "") => {
      session.authorization = username == null ? null : `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
      await applyHeaders(session);
      return { ok: true, credentials: username == null ? null : username };
    },
    device: (name = "none") => {
      const mode = { desktop: "none", mobile: "mobile", none: "none", tablet: "tablet" }[String(name).toLowerCase()];
      if (!mode) {
        throw new Error(`Unknown device '${name}'. Valid devices: mobile, tablet, desktop.`);
      }

      return session.setEmulation(mode);
    },
    geo: async (latitude, longitude, accuracy = 1) => {
      if (latitude != null && ![latitude, longitude].every(Number.isFinite)) {
        throw new Error("browser.set(\"geo\", latitude, longitude) requires two numbers; call it without arguments to clear the override.");
      }

      await (latitude == null
        ? session.send("Emulation.clearGeolocationOverride")
        : session.send("Emulation.setGeolocationOverride", { accuracy, latitude, longitude }));
      return { ok: true, latitude: latitude ?? null, longitude: longitude ?? null };
    },
    headers: async (headers = {}) => {
      if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
        throw new Error("browser.set(\"headers\", headers) requires an object of header names and values.");
      }

      session.extraHeaders = headers;
      await applyHeaders(session);
      return { ok: true, headers: Object.keys(headers) };
    },
    media: (media = {}) => {
      const { colorScheme = session.colorScheme, reducedMotion = session.reducedMotion } = typeof media === "string" ? { colorScheme: media } : media;
      if (!["dark", "default", "light"].includes(colorScheme)) {
        throw new Error(`Unknown colorScheme '${colorScheme}'. Valid values: dark, light, default.`);
      }

      return session.setColorScheme(colorScheme, reducedMotion);
    },
    offline: async (offline = true) => {
      if (typeof offline !== "boolean") {
        throw new Error("browser.set(\"offline\", value) requires true or false.");
      }

      await session.send("Network.emulateNetworkConditions", {
        downloadThroughput: -1,
        latency: 0,
        offline,
        uploadThroughput: -1
      });
      return { ok: true, offline };
    },
    viewport: (width, height) => session.setViewport(width, height)
  }, what, args),
  setColorScheme: (session, scheme) => session.setColorScheme(scheme),
  setDialog: (session, value) => session.setDialog(value),
  setEmulation: (session, mode) => session.setEmulation(mode),
  setViewport: (session, width, height) => session.setViewport(width, height),
  shadowelements: async (session, target) => ({ elements: await shadowElements(session, target) }),
  snapshot: async (session, options = {}) => {
    const [tree, { cssLayoutViewport: viewport }] = await Promise.all([
      snapshotTree(session, options),
      session.send("Page.getLayoutMetrics")
    ]);
    const contents = session.view.webContents;
    const entries = session.consoleEntries
      .filter(entry => Date.parse(entry.timestamp) >= session.documentSince)
      .slice(-maxConsoleLogItems);
    const issue = entries.findLast(entry => entry.level === "error" || entry.level === "warn");

    return [
      `URL: ${contents.getURL()}`,
      `Title: ${contents.getTitle()}`,
      `Viewport: ${viewport.clientWidth}x${viewport.clientHeight}`,
      `Pending dialog: ${session.pendingDialog ? JSON.stringify(session.getPendingDialogSnapshot()) : "none"}`,
      `Console: recent=${entries.length} errors=${entries.filter(entry => entry.level === "error").length} warnings=${entries.filter(entry => entry.level === "warn").length}`,
      ...(issue ? [`Console latest issue: [${issue.level}] ${session.network.redact(issue.text.replace(/\s+/g, " ")).slice(0, 240)}`] : []),
      "",
      tree
    ].join("\n");
  },
  state: (session, action, ...args) => {
    const { dataDir } = session.manager;

    return subcommand("state", {
      clean: async (days = 30) => {
        if (typeof days !== "number" || !(days >= 0)) {
          throw new Error("browser.state(\"clean\", days) requires a number of days that is zero or more.");
        }

        const cutoff = Date.now() - (days * millisecondsPerDay);
        const stale = (await listSecrets(dataDir, "state")).filter(item => Date.parse(item.modified) < cutoff);
        await Promise.all(stale.map(item => removeSecret(dataDir, "state", item.name)));
        return { removed: stale.map(item => item.name) };
      },
      clear: async name => {
        await removeSecret(dataDir, "state", name);
        return { cleared: name };
      },
      list: async () => ({ states: await listSecrets(dataDir, "state") }),
      load: async name => session.importSessionData(await readSecret(dataDir, "state", name)),
      rename: async (from, to) => {
        await renameSecret(dataDir, "state", from, to);
        return { renamed: to };
      },
      save: async name => {
        const data = await session.exportSessionData();
        await writeSecret(dataDir, "state", name, data);
        return { saved: name, url: data.url, cookies: data.cookies.length };
      },
      show: async name => {
        const data = await readSecret(dataDir, "state", name);
        return {
          name,
          url: data.url,
          exportedAt: data.exportedAt,
          cookies: data.cookies.map(cookie => ({ domain: cookie.domain, name: cookie.name })),
          localStorage: Object.keys(data.localStorage),
          sessionStorage: Object.keys(data.sessionStorage)
        };
      }
    }, action, args);
  },
  storage: (session, kind, action = "get", key = null, value = null) => {
    const name = { local: "localStorage", session: "sessionStorage" }[kind];
    if (!name) {
      throw new Error(`Unknown storage '${kind}'. Use "local" or "session".`);
    }

    return pageCall(session, null, function (name, action, key, value) {
      const storage = window[name];
      const actions = {
        clear: () => {
          storage.clear();
          return { ok: true };
        },
        get: () => key === null ? { data: Object.fromEntries(Object.entries(storage)) } : { key, value: storage.getItem(key) },
        set: () => {
          if (typeof key !== "string" || typeof value === "object") {
            throw new Error("browser.storage(kind, \"set\", key, value) requires a string key and a string, number, or boolean value.");
          }

          storage.setItem(key, String(value));
          return { ok: true, key };
        }
      };
      if (!Object.hasOwn(actions, action)) {
        throw new Error(`Unknown browser.storage action '${action}'. Valid actions: get, set, clear.`);
      }

      return actions[action]();
    }, name, action, key, value);
  },
  type: async (session, text) => {
    const target = await pageCall(session, null, function () {
      let active = document.activeElement;
      while (active?.shadowRoot?.activeElement || active?.contentDocument?.activeElement) {
        active = active.shadowRoot?.activeElement || active.contentDocument.activeElement;
      }

      if (!active) {
        throw new Error("No focused element to type into.");
      }

      if (!["input", "textarea"].includes(active.localName) && !active.isContentEditable) {
        throw new Error(`Focused element is not editable: ${active.localName || "unknown"}.`);
      }

      return describeElement(active);
    });
    await typeText(session, text);

    return { ok: true, target };
  },
  uncheck: (session, target) => setChecked(session, target, false),
  upload: async (session, target, ...files) => {
    const paths = files.flat().map(file => path.resolve(String(file)));
    if (!paths.length) {
      throw new Error("browser.upload requires at least one file path.");
    }

    for (const file of paths) {
      const stats = await fs.stat(file).catch(() => null);
      if (!stats?.isFile()) {
        throw new Error(`File not found: ${file}`);
      }
    }

    const singleFileError = "The file input accepts a single file. Pass one path, or target an <input type=file multiple>.";
    const objectId = await resolveTarget(session, target);
    const input = await pageCall(session, objectId, function () {
      return this.localName === "input" && this.type === "file" ? { multiple: this.multiple } : null;
    });

    if (input) {
      if (!input.multiple && paths.length > 1) {
        throw new Error(singleFileError);
      }

      await session.send("DOM.setFileInputFiles", { files: paths, objectId });
      return { uploaded: paths.length, files: paths };
    }

    await session.send("Page.setInterceptFileChooserDialog", { enabled: true });
    try {
      const opened = once(session, "Page.fileChooserOpened", { signal: AbortSignal.timeout(fileChooserTimeoutMs) });
      opened.catch(() => { });
      await commands.click(session, { objectId });

      const [chooser] = await opened.catch(() => {
        throw new Error("The target did not open a file chooser. Pass the <input type=file> element or the control that opens it.");
      });

      if (chooser.mode !== "selectMultiple" && paths.length > 1) {
        throw new Error(singleFileError);
      }

      await session.send("DOM.setFileInputFiles", { backendNodeId: chooser.backendNodeId, files: paths });
    } finally {
      await session.send("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => { });
    }

    return { uploaded: paths.length, files: paths };
  },
  wait: async (session, arg, options = {}) => {
    if (typeof arg === "number") {
      if (!(arg >= 0)) {
        throw new Error("browser.wait(ms) requires a number of milliseconds that is zero or more.");
      }

      if (arg > remainingMs(session)) {
        throw new Error(`browser.wait(${arg}) is longer than the time left in this action. Raise timeout_ms.`);
      }

      await sleep(arg);
      return { ok: true, waitedMs: arg };
    }

    const isTarget = typeof arg === "string" || Boolean(arg?.__browserMcpElement);
    const settings = (isTarget ? options : arg) || {};
    const limit = remainingMs(session);
    const timeout = Math.min(Number(settings.timeout) || limit, limit);
    const contents = session.view.webContents;
    const startedAt = Date.now();

    if (settings.download) {
      return awaitDownload(session, typeof settings.download === "string" ? settings.download : null, timeout);
    }

    const state = settings.state || "visible";
    const conditions = {
      fn: () => evaluate(session, `Promise.resolve((value => typeof value === "function" ? value() : value)(${settings.fn})).then(Boolean)`),
      load: async () => {
        if (settings.load === "networkidle") {
          return !contents.isLoading()
            && session.network.awaitingResponse.size === 0
            && Date.now() - session.network.lastActivity >= networkIdleMs;
        }

        const readyState = await evaluate(session, "document.readyState");
        return settings.load === "domcontentloaded" ? readyState !== "loading" : readyState === "complete";
      },
      target: async () => {
        const objectId = await resolveTarget(session, arg, true);
        const visible = Boolean(objectId) && await pageCall(session, objectId, function () { return isVisible(this); });
        return { attached: Boolean(objectId), detached: !objectId, hidden: !visible, visible }[state];
      },
      text: () => pageCall(session, null, function (text) {
        return collectRoots(document).some(root => (root.body?.innerText ?? root.textContent).includes(text));
      }, String(settings.text)),
      url: () => urlMatches(String(settings.url), contents.getURL())
    };
    const condition = isTarget ? "target" : Object.keys(conditions).find(name => name in settings);
    if (!condition || !targetStates.includes(state)) {
      throw new Error("browser.wait needs milliseconds, a target with { state: visible|hidden|attached|detached }, or one of { text, url, load, fn, download }.");
    }

    if (condition === "load" && !loadStates.includes(settings.load)) {
      throw new Error(`Unknown load state '${settings.load}'. Valid states: ${loadStates.join(", ")}.`);
    }

    for (;;) {
      const met = await Promise.resolve().then(conditions[condition]).catch(error => {
        if (contextLostPattern.test(error.message)) {
          return false;
        }

        throw error;
      });
      if (met) {
        return { ok: true, waitedMs: Date.now() - startedAt };
      }

      if (Date.now() - startedAt >= timeout) {
        throw new Error(`Wait timed out after ${timeout}ms`);
      }

      await sleep(pollIntervalMs);
    }
  }
};

const findActions = {
  check: commands.check,
  click: commands.click,
  dblclick: commands.dblclick,
  fill: commands.fill,
  focus: commands.focus,
  hover: commands.hover,
  text: (session, target) => commands.get(session, "text", target),
  uncheck: commands.uncheck
};

module.exports = { commands, confirmCategories };
