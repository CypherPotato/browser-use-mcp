const { once } = require("node:events");
const { nodeAt, pageCall } = require("./elements");

const dragInterceptTimeoutMs = 1000;
const minDragSteps = 8;
const buttonMasks = { left: 1, right: 2, middle: 4 };
const autoscrollEscapePx = 40;
const modifierMasks = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
const textlessModifiers = modifierMasks.alt | modifierMasks.control | modifierMasks.meta;
const enterKey = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" };
const escapeKey = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 };
const namedKeys = {
  enter: enterKey,
  return: enterKey,
  tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  escape: escapeKey,
  esc: escapeKey,
  backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  insert: { key: "Insert", code: "Insert", windowsVirtualKeyCode: 45 },
  numpadenter: { ...enterKey, code: "NumpadEnter" },
  space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  pageup: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  end: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  shift: { key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 },
  control: { key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 },
  alt: { key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18 },
  meta: { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 }
};

for (let number = 1; number <= 12; number++) {
  namedKeys[`f${number}`] = { key: `F${number}`, code: `F${number}`, windowsVirtualKeyCode: 111 + number };
}

["Left", "Up", "Right", "Down"].forEach((direction, index) => {
  const key = { key: `Arrow${direction}`, code: `Arrow${direction}`, windowsVirtualKeyCode: 37 + index };
  namedKeys[direction.toLowerCase()] = key;
  namedKeys[`arrow${direction.toLowerCase()}`] = key;
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function pointerFeedback(session, x, y, text) {
  return pageCall(session, null, function (x, y, text) {
    let overlay = document.getElementById("__browserMcpOverlay");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "__browserMcpOverlay";
      overlay.setAttribute("aria-hidden", "true");
      overlay.append(document.createElement("div"), document.createElement("div"));
      Object.assign(overlay.style, { inset: "0", pointerEvents: "none", position: "fixed", zIndex: "2147483647" });
      Object.assign(overlay.firstChild.style, {
        border: "2px solid #0ea5e9",
        borderRadius: "50%",
        boxShadow: "0 0 0 4px rgba(14, 165, 233, 0.22)",
        height: "18px",
        position: "absolute",
        transform: "translate(-50%, -50%)",
        transition: "left 120ms ease, top 120ms ease, opacity 120ms ease",
        width: "18px"
      });
      Object.assign(overlay.lastChild.style, {
        background: "rgba(15, 23, 42, 0.92)",
        borderRadius: "6px",
        color: "white",
        font: "12px/1.3 system-ui, sans-serif",
        padding: "4px 7px",
        position: "absolute",
        transform: "translate(10px, 10px)",
        transition: "opacity 120ms ease"
      });
      document.documentElement.appendChild(overlay);
    }

    for (const part of overlay.children) {
      Object.assign(part.style, { left: `${x}px`, opacity: "1", top: `${y}px` });
    }

    overlay.lastChild.textContent = text;
    clearTimeout(Number(overlay.dataset.timer));
    overlay.dataset.timer = setTimeout(() => {
      for (const part of overlay.children) {
        part.style.opacity = "0";
      }
    }, 800);
  }, x, y, text).catch(() => { });
}

function mouseEvent(session, type, x, y, extra = {}) {
  session.mouse = { x, y };

  return session.send("Input.dispatchMouseEvent", {
    type,
    x: x * session.emulationScale,
    y: y * session.emulationScale,
    modifiers: session.modifiers,
    ...extra
  });
}

async function releaseButton(session, button, x, y, extra) {
  // Workaround: a middle click on a scrollable page starts Chromium's autoscroll, and the next click only ends it
  // and never reaches the page. Moving past the autoscroll radius while the button is down makes the release end
  // it. The page sees the two moves, and the pointer leaves a target narrower than the radius. The
  // MiddleClickAutoscroll feature switches do not turn it off in Electron 39; once one does, disable the feature in
  // main.js and remove these two moves.
  if (button === "middle") {
    const held = { button, buttons: extra.buttons | buttonMasks.middle };

    await mouseEvent(session, "mouseMoved", x + autoscrollEscapePx, y, held);
    await mouseEvent(session, "mouseMoved", x, y, held);
  }

  await mouseEvent(session, "mouseReleased", x, y, { button, ...extra });
}

async function click(session, x, y, { button = "left", clickCount = 1, duration = 0 } = {}) {
  await pointerFeedback(session, x, y, clickCount > 1 ? "double click" : button === "left" ? "click" : `${button} click`);
  await mouseEvent(session, "mouseMoved", x, y);

  for (let count = 1; count <= clickCount; count++) {
    await mouseEvent(session, "mousePressed", x, y, { button, buttons: buttonMasks[button], clickCount: count });
    if (duration > 0) {
      await sleep(duration);
    }

    await releaseButton(session, button, x, y, { buttons: 0, clickCount: count });
  }
}

async function drag(session, from, locateTarget, { button = "left", duration = 500 } = {}) {
  const pressed = { button, buttons: buttonMasks[button] };
  await pointerFeedback(session, from.x, from.y, button === "left" ? "drag" : `${button} drag`);
  await mouseEvent(session, "mouseMoved", from.x, from.y);

  const source = button === "left" ? await nodeAt(session, from.x, from.y) : null;
  const native = Boolean(source) && await pageCall(session, source, function () {
    for (let element = this.nodeType === 1 ? this : this.parentElement; element; element = element.parentElement) {
      if (element.draggable) {
        return true;
      }
    }

    return false;
  });

  let intercepted = null;
  if (native) {
    intercepted = once(session, "Input.dragIntercepted", { signal: AbortSignal.timeout(dragInterceptTimeoutMs) })
      .then(([params]) => params.data, () => null);
    await session.send("Input.setInterceptDrags", { enabled: true });
  }

  let end = from;
  let data = null;
  try {
    await mouseEvent(session, "mousePressed", from.x, from.y, { ...pressed, clickCount: 1 });
    if (native) {
      await mouseEvent(session, "mouseMoved", from.x + 10, from.y, pressed);
    }

    // A draggable source whose page cancels dragstart never starts a native drag, so it is dragged with mouse moves.
    // The target is located only now because scrolling it into view earlier would move the source away from the pointer.
    data = await intercepted;
    const to = await locateTarget();
    if (data) {
      const point = { x: to.x * session.emulationScale, y: to.y * session.emulationScale };

      for (const type of ["dragEnter", "dragOver", "drop"]) {
        await session.send("Input.dispatchDragEvent", { type, ...point, data });
      }

      data = null;
    } else {
      const start = session.mouse;
      const steps = Math.max(minDragSteps, Math.ceil(duration / 25));

      for (let step = 1; step <= steps; step++) {
        const x = start.x + ((to.x - start.x) * step / steps);
        const y = start.y + ((to.y - start.y) * step / steps);
        await mouseEvent(session, "mouseMoved", x, y, pressed);
        await sleep(duration / steps);
      }
    }

    end = to;
  } finally {
    try {
      // A native drag that never reached its drop, because the target was not found, holds every later input.
      if (data) {
        await session.send("Input.dispatchDragEvent", {
          type: "dragCancel",
          x: end.x * session.emulationScale,
          y: end.y * session.emulationScale,
          data
        }).catch(() => { });
      }

      await mouseEvent(session, "mouseReleased", end.x, end.y, { button, buttons: 0, clickCount: 1 });
    } finally {
      if (native) {
        await session.send("Input.setInterceptDrags", { enabled: false });
      }
    }
  }

  await pointerFeedback(session, end.x, end.y, "drop");
}

async function keyEvent(session, released, name, modifiers = 0) {
  if (typeof name !== "string" || !name) {
    throw new Error("A key name is required, such as Enter, Shift, or a.");
  }

  let definition = namedKeys[name.toLowerCase()];
  if (!definition) {
    if ([...name].length !== 1) {
      throw new Error(`Unknown key: ${name}`);
    }

    const upper = name.toUpperCase();
    const code = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(name) ? `Digit${name}` : "";
    definition = { key: name, code, windowsVirtualKeyCode: code ? upper.charCodeAt(0) : 0, text: name };
  }

  const { text, ...key } = definition;
  const mask = modifierMasks[key.key.toLowerCase()] || 0;
  session.modifiers = released ? session.modifiers & ~mask : session.modifiers | mask;

  const active = modifiers | session.modifiers;
  const printable = !released && Boolean(text) && !(active & textlessModifiers);

  await session.send("Input.dispatchKeyEvent", {
    ...key,
    modifiers: active,
    type: released ? "keyUp" : printable ? "keyDown" : "rawKeyDown",
    ...(printable ? { text } : {})
  });
}

async function sendKey(session, name, modifiers = 0) {
  await keyEvent(session, false, name, modifiers);
  await keyEvent(session, true, name, modifiers);
}

async function pressKey(session, chord) {
  const parts = String(chord).split(/\+(?=.)/);
  const name = parts.pop();
  let modifiers = 0;

  for (const part of parts) {
    const mask = modifierMasks[part.toLowerCase()];
    if (!mask) {
      throw new Error(`Unknown modifier: ${part}`);
    }
    modifiers |= mask;
  }

  await sendKey(session, modifiers & modifierMasks.shift && name.length === 1 ? name.toUpperCase() : name, modifiers);
}

async function typeText(session, text) {
  for (const character of String(text).replace(/\r\n?/g, "\n")) {
    if (character.length > 1) {
      await session.send("Input.insertText", { text: character });
    } else {
      await sendKey(session, character === "\n" ? "Enter" : character === "\t" ? "Tab" : character);
    }
  }
}

async function releaseInput(session) {
  for (const name of ["Shift", "Control", "Alt", "Meta"]) {
    if (session.modifiers & modifierMasks[name.toLowerCase()]) {
      await keyEvent(session, true, name);
    }
  }

  for (const button of Object.keys(buttonMasks)) {
    if (session.buttons & buttonMasks[button]) {
      session.buttons &= ~buttonMasks[button];
      await releaseButton(session, button, session.mouse.x, session.mouse.y, { buttons: session.buttons, clickCount: 1 });
    }
  }
}

module.exports = { buttonMasks, click, drag, keyEvent, mouseEvent, pointerFeedback, pressKey, releaseButton, releaseInput, sendKey, sleep, typeText };
