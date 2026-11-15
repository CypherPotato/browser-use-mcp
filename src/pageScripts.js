const captureRegionScript = `
new Promise(resolve => {
  const overlay = document.createElement("div");
  const selection = document.createElement("div");
  let startX = 0;
  let startY = 0;
  let active = false;

  overlay.style.cssText = [
    "position:fixed",
    "inset:0",
    "z-index:2147483647",
    "cursor:crosshair",
    "background:rgba(0,0,0,0.08)"
  ].join(";");
  selection.style.cssText = [
    "position:fixed",
    "border:2px solid #2563eb",
    "background:rgba(37,99,235,0.18)",
    "display:none",
    "pointer-events:none"
  ].join(";");
  overlay.appendChild(selection);
  document.documentElement.appendChild(overlay);

  const cleanup = value => {
    document.removeEventListener("keydown", onKeyDown, true);
    overlay.removeEventListener("mousedown", onMouseDown, true);
    overlay.removeEventListener("mousemove", onMouseMove, true);
    overlay.removeEventListener("mouseup", onMouseUp, true);
    overlay.remove();
    resolve(value);
  };
  const update = (x, y) => {
    const left = Math.min(startX, x);
    const top = Math.min(startY, y);
    const width = Math.abs(x - startX);
    const height = Math.abs(y - startY);
    selection.style.display = "block";
    selection.style.left = left + "px";
    selection.style.top = top + "px";
    selection.style.width = width + "px";
    selection.style.height = height + "px";
  };
  const onMouseDown = event => {
    event.preventDefault();
    event.stopPropagation();
    active = true;
    startX = event.clientX;
    startY = event.clientY;
    update(startX, startY);
  };
  const onMouseMove = event => {
    if (!active) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    update(event.clientX, event.clientY);
  };
  const onMouseUp = event => {
    if (!active) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    active = false;
    const left = Math.min(startX, event.clientX);
    const top = Math.min(startY, event.clientY);
    cleanup({
      x: left,
      y: top,
      width: Math.abs(event.clientX - startX),
      height: Math.abs(event.clientY - startY)
    });
  };
  const onKeyDown = event => {
    if (event.key === "Escape") {
      event.preventDefault();
      cleanup(null);
    }
  };

  document.addEventListener("keydown", onKeyDown, true);
  overlay.addEventListener("mousedown", onMouseDown, true);
  overlay.addEventListener("mousemove", onMouseMove, true);
  overlay.addEventListener("mouseup", onMouseUp, true);
});
`;
const captureElementScript = `
new Promise(resolve => {
  const highlight = document.createElement("div");
  let current = null;

  highlight.style.cssText = [
    "position:fixed",
    "z-index:2147483647",
    "border:2px solid #2563eb",
    "background:rgba(37,99,235,0.14)",
    "pointer-events:none",
    "display:none"
  ].join(";");
  document.documentElement.appendChild(highlight);

  const cleanup = value => {
    document.removeEventListener("mousemove", onMouseMove, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKeyDown, true);
    highlight.remove();
    resolve(value);
  };
  const draw = element => {
    if (!element || element === document.documentElement || element === document.body) {
      highlight.style.display = "none";
      current = null;
      return;
    }

    current = element;
    const rect = element.getBoundingClientRect();
    highlight.style.display = "block";
    highlight.style.left = rect.left + "px";
    highlight.style.top = rect.top + "px";
    highlight.style.width = rect.width + "px";
    highlight.style.height = rect.height + "px";
  };
  const onMouseMove = event => {
    draw(document.elementFromPoint(event.clientX, event.clientY));
  };
  const onClick = event => {
    event.preventDefault();
    event.stopPropagation();
    if (!current) {
      cleanup(null);
      return;
    }

    const rect = current.getBoundingClientRect();
    cleanup({
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height
    });
  };
  const onKeyDown = event => {
    if (event.key === "Escape") {
      event.preventDefault();
      cleanup(null);
    }
  };

  document.addEventListener("mousemove", onMouseMove, true);
  document.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKeyDown, true);
});
`;
const annotationModeScript = `
(() => {
  if (window.__browserMcpAnnotations?.activate) {
    window.__browserMcpAnnotations.activate();
    return { active: true };
  }

  const style = document.createElement("style");
  const overlay = document.createElement("div");
  const draft = document.createElement("div");
  const panel = document.createElement("div");
  const copyButton = document.createElement("button");
  const doneButton = document.createElement("button");
  const annotations = [];
  let nextNumber = 1;
  let drag = null;
  let editor = null;

  style.textContent = [
    ".browser-mcp-annotation-overlay{background:rgba(15,23,42,0.025);cursor:crosshair;font:13px system-ui,sans-serif;inset:0;position:fixed;z-index:2147483647}",
    ".browser-mcp-annotation-overlay *{box-sizing:border-box}",
    ".browser-mcp-annotation-rect{background:transparent;border:2px solid #f97316;box-shadow:0 0 0 1px rgba(255,255,255,0.9);position:fixed;pointer-events:none}",
    ".browser-mcp-annotation-number{align-items:center;background:#f97316;color:#111827;display:flex;font-size:12px;font-weight:700;height:22px;justify-content:center;left:-2px;min-width:22px;padding:0 6px;position:absolute;top:-2px}",
    ".browser-mcp-annotation-note{background:#fff7ed;border:1px solid #fb923c;border-radius:8px;box-shadow:0 10px 28px rgba(15,23,42,0.2);color:#111827;line-height:1.35;max-width:280px;padding:8px 10px;position:fixed;white-space:pre-wrap;word-break:break-word}",
    ".browser-mcp-annotation-note-number{color:#9a3412;font-weight:700;margin-right:5px}",
    ".browser-mcp-annotation-editor{background:#fff;border:1px solid #f97316;border-radius:8px;box-shadow:0 14px 36px rgba(15,23,42,0.24);color:#111827;font:13px system-ui,sans-serif;line-height:1.35;outline:0;padding:8px;position:fixed;resize:none;z-index:2147483647}",
    ".browser-mcp-annotation-panel{align-items:center;background:rgba(17,24,39,0.92);border:1px solid rgba(255,255,255,0.16);border-radius:999px;bottom:14px;box-shadow:0 12px 32px rgba(15,23,42,0.28);color:#fff;cursor:default;display:flex;gap:8px;left:50%;padding:7px 9px;position:fixed;transform:translateX(-50%)}",
    ".browser-mcp-annotation-panel button{background:#fff;border:0;border-radius:999px;color:#111827;cursor:default;font:13px system-ui,sans-serif;height:30px;padding:0 12px;transition:background 140ms ease,transform 140ms ease}",
    ".browser-mcp-annotation-panel button:hover{background:#ffedd5}",
    ".browser-mcp-annotation-panel button:active{transform:scale(0.98)}",
    ".browser-mcp-annotation-panel button:disabled{cursor:not-allowed;opacity:0.55}",
    ".browser-mcp-annotation-panel button.browser-mcp-annotation-exit{background:rgba(255,255,255,0.16);color:#f3f4f6}",
    ".browser-mcp-annotation-panel button.browser-mcp-annotation-exit:hover{background:rgba(255,255,255,0.24)}",
    ".browser-mcp-annotation-overlay.browser-mcp-annotations-copying{background:transparent;cursor:default}",
    ".browser-mcp-annotation-overlay.browser-mcp-annotations-copying .browser-mcp-annotation-panel,.browser-mcp-annotation-overlay.browser-mcp-annotations-copying .browser-mcp-annotation-editor{display:none!important}"
  ].join("\\n");

  overlay.className = "browser-mcp-annotation-overlay";
  draft.className = "browser-mcp-annotation-rect";
  draft.style.display = "none";
  copyButton.type = "button";
  copyButton.textContent = "Copy annotations";
  doneButton.type = "button";
  doneButton.className = "browser-mcp-annotation-exit";
  doneButton.textContent = "Exit";
  panel.className = "browser-mcp-annotation-panel";
  panel.append(copyButton, doneButton);
  overlay.append(draft, panel);
  (document.head || document.documentElement).appendChild(style);
  document.documentElement.appendChild(overlay);

  const clampValue = (value, min, max) => Math.min(max, Math.max(min, value));
  const stopEvent = event => {
    event.preventDefault();
    event.stopPropagation();
  };
  const getPanelReserve = () => window.innerHeight > 180 ? 66 : 8;
  const normalizeRect = (startX, startY, endX, endY) => ({
    height: Math.abs(endY - startY),
    width: Math.abs(endX - startX),
    x: Math.min(startX, endX),
    y: Math.min(startY, endY)
  });
  const setRectStyle = (element, rect) => {
    element.style.left = rect.x + "px";
    element.style.top = rect.y + "px";
    element.style.width = rect.width + "px";
    element.style.height = rect.height + "px";
  };
  const positionBoxNearRect = (element, rect) => {
    const margin = 8;
    const gap = 8;
    const panelReserve = getPanelReserve();
    const viewportWidth = Math.max(1, window.innerWidth);
    const viewportHeight = Math.max(1, window.innerHeight);
    const boxWidth = Math.min(280, Math.max(120, viewportWidth - (margin * 2)));
    const boxHeight = Math.min(108, Math.max(52, viewportHeight - panelReserve - (margin * 2)));
    let x = rect.x + rect.width + gap;
    let y = rect.y;

    element.style.width = boxWidth + "px";
    element.style.height = boxHeight + "px";
    if (x + boxWidth > viewportWidth - margin) {
      x = rect.x - boxWidth - gap;
    }
    if (x < margin) {
      x = clampValue(rect.x, margin, Math.max(margin, viewportWidth - boxWidth - margin));
    }

    y = clampValue(y, margin, Math.max(margin, viewportHeight - panelReserve - boxHeight - margin));
    element.style.left = x + "px";
    element.style.top = y + "px";
  };
  const positionNote = annotation => {
    if (!annotation.noteElement) {
      return;
    }

    annotation.noteElement.style.left = "0";
    annotation.noteElement.style.top = "0";
    annotation.noteElement.style.maxWidth = Math.min(280, Math.max(120, window.innerWidth - 16)) + "px";
    const margin = 8;
    const gap = 8;
    const panelReserve = getPanelReserve();
    const width = annotation.noteElement.offsetWidth;
    const height = annotation.noteElement.offsetHeight;
    let x = annotation.x + annotation.width + gap;
    if (x + width > window.innerWidth - margin) {
      x = annotation.x - width - gap;
    }
    if (x < margin) {
      x = clampValue(annotation.x, margin, Math.max(margin, window.innerWidth - width - margin));
    }

    const y = clampValue(annotation.y, margin, Math.max(margin, window.innerHeight - panelReserve - height - margin));
    annotation.noteElement.style.left = x + "px";
    annotation.noteElement.style.top = y + "px";
  };
  const renderNote = annotation => {
    if (!annotation.text) {
      annotation.noteElement?.remove();
      annotation.noteElement = null;
      return;
    }

    if (!annotation.noteElement) {
      annotation.noteElement = document.createElement("div");
      annotation.noteElement.className = "browser-mcp-annotation-note";
      overlay.insertBefore(annotation.noteElement, panel);
    }

    annotation.noteElement.textContent = "";
    const number = document.createElement("span");
    number.className = "browser-mcp-annotation-note-number";
    number.textContent = annotation.number + ".";
    annotation.noteElement.append(number, document.createTextNode(" " + annotation.text));
    positionNote(annotation);
  };
  const commitEditor = () => {
    if (!editor) {
      return;
    }

    const current = editor;
    editor = null;
    current.annotation.text = current.textarea.value.trim();
    current.textarea.remove();
    renderNote(current.annotation);
  };
  const openEditor = annotation => {
    commitEditor();
    const textarea = document.createElement("textarea");
    textarea.className = "browser-mcp-annotation-editor";
    textarea.placeholder = "Annotation";
    textarea.spellcheck = true;
    textarea.value = annotation.text;
    editor = { annotation, textarea };
    overlay.appendChild(textarea);
    positionBoxNearRect(textarea, annotation);
    textarea.focus();
    textarea.addEventListener("keydown", event => {
      if (event.key === "Enter" && !event.shiftKey) {
        stopEvent(event);
        commitEditor();
      } else if (event.key === "Escape") {
        stopEvent(event);
        commitEditor();
        window.__browserMcpAnnotations.close();
      }
    }, true);
    textarea.addEventListener("blur", commitEditor);
  };
  const activate = () => {
    overlay.style.display = "block";
  };
  const close = () => {
    commitEditor();
    document.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("resize", onResize);
    window.removeEventListener("mouseup", onMouseUp, true);
    overlay.removeEventListener("mousedown", onMouseDown, true);
    overlay.removeEventListener("mousemove", onMouseMove, true);
    style.remove();
    overlay.remove();
    delete window.__browserMcpAnnotations;
  };

  function onKeyDown(event) {
    if (event.key === "Escape") {
      stopEvent(event);
      close();
    } else if (event.key.toLowerCase() === "c" && event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
      stopEvent(event);
      copyButton.click();
    }
  }
  function onResize() {
    if (editor) {
      positionBoxNearRect(editor.textarea, editor.annotation);
    }
    for (const annotation of annotations) {
      positionNote(annotation);
    }
  }
  function onMouseDown(event) {
    if (event.button !== 0 || event.target.closest(".browser-mcp-annotation-panel,.browser-mcp-annotation-editor")) {
      return;
    }

    stopEvent(event);
    commitEditor();
    drag = { startX: event.clientX, startY: event.clientY };
    setRectStyle(draft, normalizeRect(drag.startX, drag.startY, drag.startX, drag.startY));
    draft.style.display = "block";
  }
  function onMouseMove(event) {
    if (!drag) {
      return;
    }

    stopEvent(event);
    setRectStyle(draft, normalizeRect(drag.startX, drag.startY, event.clientX, event.clientY));
  }
  function onMouseUp(event) {
    if (!drag) {
      return;
    }

    stopEvent(event);
    const rect = normalizeRect(drag.startX, drag.startY, event.clientX, event.clientY);
    drag = null;
    draft.style.display = "none";
    if (rect.width < 4 || rect.height < 4) {
      return;
    }

    const rectElement = document.createElement("div");
    const number = document.createElement("div");
    const annotation = {
      height: rect.height,
      noteElement: null,
      number: nextNumber++,
      rectElement,
      text: "",
      width: rect.width,
      x: rect.x,
      y: rect.y
    };

    rectElement.className = "browser-mcp-annotation-rect";
    number.className = "browser-mcp-annotation-number";
    number.textContent = annotation.number;
    rectElement.appendChild(number);
    setRectStyle(rectElement, annotation);
    overlay.insertBefore(rectElement, panel);
    annotations.push(annotation);
    openEditor(annotation);
  }

  window.__browserMcpAnnotations = { activate, close };
  document.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("resize", onResize);
  window.addEventListener("mouseup", onMouseUp, true);
  overlay.addEventListener("mousedown", onMouseDown, true);
  overlay.addEventListener("mousemove", onMouseMove, true);
  panel.addEventListener("mousedown", stopEvent, true);
  panel.addEventListener("mousemove", event => event.stopPropagation(), true);
  copyButton.addEventListener("click", async event => {
    stopEvent(event);
    commitEditor();
    copyButton.disabled = true;
    overlay.classList.add("browser-mcp-annotations-copying");
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    try {
      await window.__browserMcpHost.copyAnnotations();
    } catch (error) {
      console.error(error);
    } finally {
      overlay.classList.remove("browser-mcp-annotations-copying");
      copyButton.disabled = false;
      close();
    }
  });
  doneButton.addEventListener("click", event => {
    stopEvent(event);
    close();
  });
  return { active: true };
})();
`;

module.exports = { annotationModeScript, captureElementScript, captureRegionScript };
