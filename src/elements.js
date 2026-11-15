const objectGroup = "browser-mcp";
const maxSnapshotLength = 12000;
const maxClickableTextLength = 100;
const maxHintLength = 48;
const interactiveRoles = new Set([
  "button",
  "link",
  "textbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "treeitem",
  "Iframe"
]);
const cellRoles = new Set(["cell", "gridcell", "columnheader", "rowheader"]);
const namedRoles = new Set(["heading", "listitem", "article", "region", "main", "navigation"]);
const concealedReasons = new Set(["ariaHiddenElement", "ariaHiddenSubtree", "inertElement", "inertSubtree", "notRendered", "notVisible"]);
const textOnlyRoles = new Set(["", "generic", "none", "StaticText"]);
const hintAttributes = ["data-testid", "name", "id"];
const contextLostPattern = /Execution context was destroyed|Inspected target navigated or closed|Cannot find context|uniqueContextId not found/;

function collectRoots(root) {
  const roots = [root];

  for (const current of roots) {
    for (const element of current.querySelectorAll("*")) {
      if (element.shadowRoot) {
        roots.push(element.shadowRoot);
      }

      if (element.contentDocument) {
        roots.push(element.contentDocument);
      }
    }
  }

  return roots;
}

function queryAllDeep(root, selector) {
  if (selector.startsWith("xpath=")) {
    const result = (root.ownerDocument || root).evaluate(selector.slice(6), root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    return Array.from({ length: result.snapshotLength }, (_, index) => result.snapshotItem(index));
  }

  return collectRoots(root).flatMap(current => [...current.querySelectorAll(selector)]);
}

function rootOf(scope) {
  return scope.nodeType ? scope : document;
}

function isVisible(element) {
  const box = element.getBoundingClientRect();
  const style = getComputedStyle(element);

  return box.width > 0
    && box.height > 0
    && style.visibility !== "hidden"
    && style.display !== "none"
    && parseFloat(style.opacity) > 0;
}

function isChecked(element) {
  if (element.localName === "input") {
    return element.checked;
  }

  if (element.hasAttribute("aria-checked")) {
    return element.getAttribute("aria-checked") === "true";
  }

  return Boolean((element.control || element.querySelector("input"))?.checked);
}

function describeElement(element) {
  if (!element) {
    return null;
  }

  return {
    tag: element.tagName.toLowerCase(),
    id: element.id || null,
    name: element.getAttribute("name"),
    role: element.getAttribute("role"),
    type: element.getAttribute("type"),
    ariaLabel: element.getAttribute("aria-label"),
    text: (element.innerText || element.textContent || (["button", "reset", "submit"].includes(element.type) ? element.value : "") || "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 160)
  };
}

const pageHelperSource = [collectRoots, queryAllDeep, rootOf, isVisible, isChecked, describeElement].join("\n");

function evaluationError({ exception, text }) {
  return new Error(String(exception?.description || exception?.value || text).split(/\n\s+at /)[0].replace(/^Error: /, ""));
}

async function evaluate(session, expression, options = {}) {
  const response = await session.send("Runtime.evaluate", { awaitPromise: true, expression, returnByValue: true, ...options });
  if (response.exceptionDetails) {
    throw evaluationError(response.exceptionDetails);
  }

  return response.result.value;
}

async function pageInvoke(session, objectId, returnByValue, fn, args) {
  const source = `function (...args) {\n${pageHelperSource}\nreturn (${fn}).apply(this, args);\n}`;
  const response = objectId
    ? await session.send("Runtime.callFunctionOn", {
        arguments: args.map(value => value?.objectId ? { objectId: value.objectId } : { value }),
        awaitPromise: true,
        functionDeclaration: source,
        objectGroup,
        objectId,
        returnByValue
      })
    : await session.send("Runtime.evaluate", {
        awaitPromise: true,
        expression: `(${source}).apply(window, ${JSON.stringify(args)})`,
        uniqueContextId: (await session.worldContext()).uniqueId,
        objectGroup,
        returnByValue
      });

  if (response.exceptionDetails) {
    throw evaluationError(response.exceptionDetails);
  }

  return response.result;
}

async function pageCall(session, objectId, fn, ...args) {
  return (await pageInvoke(session, objectId, true, fn, args)).value;
}

function pageHandle(session, objectId, fn, ...args) {
  return pageInvoke(session, objectId, false, fn, args);
}

async function resolveBackendNode(session, backendNodeId) {
  try {
    const { object } = await session.send("DOM.resolveNode", {
      backendNodeId,
      executionContextId: (await session.worldContext()).id,
      objectGroup
    });
    const live = await pageCall(session, object.objectId, function () {
      return this.isConnected && Boolean((this.ownerDocument || this).defaultView);
    });

    return live ? object.objectId : null;
  } catch {
    return null;
  }
}

async function nodeAt(session, x, y) {
  try {
    const { cssVisualViewport: scroll } = await session.send("Page.getLayoutMetrics");
    const { backendNodeId } = await session.send("DOM.getNodeForLocation", {
      x: Math.round(x + scroll.pageX),
      y: Math.round(y + scroll.pageY)
    });

    return await resolveBackendNode(session, backendNodeId);
  } catch {
    return null;
  }
}

async function scopeRoot(session) {
  if (!session.activeFrame) {
    return null;
  }

  const frame = await resolveBackendNode(session, session.activeFrame);
  const root = frame ? await pageHandle(session, frame, function () { return this.contentDocument; }) : null;
  if (root?.subtype !== "node") {
    session.activeFrame = null;
    throw new Error("Frame not found. The selected frame is gone; the main frame is active again.");
  }

  return root.objectId;
}

async function resolveTarget(session, target, optional = false) {
  const missing = message => {
    if (optional) {
      return null;
    }

    throw new Error(message);
  };

  if (target?.objectId) {
    return target.objectId;
  }

  if (target?.__browserMcpElement) {
    const element = await pageHandle(session, null, function (id) { return window.__browserMcpElement(id); }, target.__browserMcpElement);
    return element.subtype === "node" ? element.objectId : missing("The DOM element passed as target is no longer available");
  }

  if (typeof target !== "string" || !target.trim()) {
    throw new Error("A target is required: a snapshot ref such as @e1, a CSS selector, xpath=<expression>, or a DOM element.");
  }

  const selector = target.trim();
  const ref = /^(?:@|ref=)?(e\d+)$/.exec(selector)?.[1];
  if (ref) {
    const entry = session.refs.get(ref);
    if (!entry) {
      throw new Error(`Unknown ref: ${ref}`);
    }

    return await resolveBackendNode(session, entry.backendNodeId)
      || missing(`Stale ref ${ref} (role=${entry.role} name=${entry.name}): the element is no longer in the page. Run browser.snapshot() again and use a fresh ref.`);
  }

  const root = await scopeRoot(session);
  let handle = null;
  try {
    handle = await pageHandle(session, root, function (query) {
      const scope = rootOf(this);

      return (query.startsWith("xpath=") ? null : scope.querySelector(query)) || queryAllDeep(scope, query)[0] || null;
    }, selector);
  } catch (error) {
    throw contextLostPattern.test(error.message) ? error : new Error(`Invalid selector '${target}': ${error.message}`);
  }

  return handle.subtype === "node" ? handle.objectId : missing(`Selector '${target}' did not match any element`);
}

async function backendNodeIdOf(session, objectId) {
  return (await session.send("DOM.describeNode", { objectId })).node.backendNodeId;
}

async function quadOf(session, objectId) {
  const { quads } = await session.send("DOM.getContentQuads", { objectId }).catch(() => ({ quads: [] }));
  if (!quads.length) {
    return null;
  }

  const xs = quads[0].filter((_value, index) => index % 2 === 0);
  const ys = quads[0].filter((_value, index) => index % 2 === 1);
  const x = Math.min(...xs);
  const y = Math.min(...ys);

  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

async function pointOf(session, target, actionable = false) {
  const objectId = await resolveTarget(session, target);
  const label = typeof target === "string" ? target : "element";
  await session.send("DOM.scrollIntoViewIfNeeded", { objectId }).catch(() => { });

  const box = await quadOf(session, objectId);
  if (!box) {
    throw new Error(`Element '${label}' is not visible, so the input would not reach it`);
  }

  const x = box.x + (box.width / 2);
  const y = box.y + (box.height / 2);
  if (actionable) {
    const hit = await nodeAt(session, x, y);
    const problem = await pageCall(session, objectId, function (hit) {
      if (this.disabled || this.matches(":disabled")) {
        return "is disabled, so the click would not reach it";
      }

      for (let node = hit; node; node = node.parentNode || node.host || node.defaultView?.frameElement) {
        if (node === this) {
          return null;
        }
      }

      const blocker = hit && (hit.nodeType === 1 ? hit : hit.parentElement);

      return blocker
        ? `is covered by <${blocker.localName}${blocker.id ? `#${blocker.id}` : ""}> at its click point, so the input would land on that element instead. `
          + "Dismiss or interact with the covering element first (it is often a dialog, banner, or sticky header)"
        : null;
    }, hit ? { objectId: hit } : null);
    if (problem) {
      throw new Error(`Element '${label}' ${problem}.`);
    }
  }

  return { x, y, target: await pageCall(session, objectId, function () { return describeElement(this); }) };
}

function walk(item, visit) {
  visit(item);
  for (const child of item.children) {
    walk(child, visit);
  }
}

function readElements(snapshot) {
  const { documents, strings } = snapshot;
  const elements = new Map();

  for (const { baseURL, documentURL, layout, nodes } of documents) {
    const styles = new Map(layout.nodeIndex.map((nodeIndex, index) => [nodeIndex, layout.styles[index].map(style => strings[style])]));
    const clickable = new Set(nodes.isClickable?.index);
    const frames = new Map(nodes.contentDocumentIndex?.index.map((nodeIndex, index) => [
      nodeIndex,
      strings[documents[nodes.contentDocumentIndex.value[index]].frameId]
    ]));
    const shadowModes = new Map(nodes.shadowRootType?.index.map((nodeIndex, index) => [nodeIndex, strings[nodes.shadowRootType.value[index]]]));

    nodes.backendNodeId.forEach((backendNodeId, index) => {
      if (nodes.nodeType[index] !== 1) {
        return;
      }

      const attributes = {};
      for (let position = 0; position < nodes.attributes[index].length; position += 2) {
        attributes[strings[nodes.attributes[index][position]]] = strings[nodes.attributes[index][position + 1]];
      }

      const tag = strings[nodes.nodeName[index]].toLowerCase();
      const [cursor, visibility] = styles.get(index) || [];
      const hints = [];
      if (visibility === "visible" && tag !== "html" && tag !== "body") {
        if (cursor === "pointer" && styles.get(nodes.parentIndex[index])?.[0] !== "pointer") {
          hints.push("cursor:pointer");
        }
        if (clickable.has(index) || "onclick" in attributes) {
          hints.push("onclick");
        }
        if ("tabindex" in attributes && attributes.tabindex !== "-1") {
          hints.push("tabindex");
        }
        if ("contenteditable" in attributes && attributes.contenteditable !== "false") {
          hints.push("contenteditable");
        }
      }

      elements.set(backendNodeId, {
        attributes,
        baseUrl: strings[baseURL] || strings[documentURL],
        frameId: frames.get(index) || null,
        hints,
        shadowMode: shadowModes.get(index) || null
      });
    });
  }

  return elements;
}

function toItem(node, elements) {
  const role = node.role?.value || "";
  const element = elements.get(node.backendDOMNodeId);
  const concealed = node.ignored && node.ignoredReasons?.some(reason => concealedReasons.has(reason.name));
  const hints = element && !concealed && !interactiveRoles.has(role) ? element.hints : [];
  const visibleRole = (node.ignored && role !== "RootWebArea") || role === "InlineTextBox" ? "" : role;

  return {
    backendNodeId: node.backendDOMNodeId ?? null,
    children: [],
    element,
    hints,
    name: String(node.name?.value ?? ""),
    properties: Object.fromEntries((node.properties || []).map(property => [property.name, property.value?.value])),
    role: hints.length && (!visibleRole || visibleRole === "none") ? "generic" : visibleRole,
    value: node.value?.value == null ? "" : String(node.value.value)
  };
}

function mergeText(item) {
  const merged = [];
  for (const child of item.children) {
    const previous = merged.at(-1);
    if (child.role === "StaticText" && previous?.role === "StaticText") {
      previous.name += child.name;
      continue;
    }

    merged.push(child);
  }

  const parts = [];
  let plain = true;
  for (const child of merged) {
    walk(child, node => {
      plain &&= textOnlyRoles.has(node.role) && !node.hints.length;
      if (node.role === "StaticText") {
        parts.push(node.name);
      }
    });
  }

  const text = parts.join("").replace(/\s+/g, "");
  const repeated = plain && text && [item.name, item.value].some(label => label.replace(/\s+/g, "") === text);
  item.children = repeated ? [] : merged;
}

async function readAccessibility(session) {
  const snapshot = await session.send("DOMSnapshot.captureSnapshot", { computedStyles: ["cursor", "visibility"] });
  const elements = readElements(snapshot);
  const frameIds = snapshot.documents.map(document => snapshot.strings[document.frameId]);
  const trees = await Promise.all(frameIds.map(frameId => session.send("Accessibility.getFullAXTree", { frameId }).then(
    result => result.nodes,
    () => []
  )));
  const roots = new Map();

  trees.forEach((nodes, index) => {
    if (!nodes.length) {
      return;
    }

    const items = new Map(nodes.map(node => [node.nodeId, toItem(node, elements)]));
    for (const node of nodes) {
      items.get(node.nodeId).children = (node.childIds || []).map(id => items.get(id)).filter(Boolean);
    }

    roots.set(frameIds[index], items.get(nodes.find(node => !node.parentId).nodeId));
  });

  const root = roots.get(frameIds[0]) || { children: [], hints: [], name: "", properties: {}, role: "", value: "" };
  walk(root, item => {
    const frame = roots.get(item.element?.frameId);
    if (frame) {
      item.children = [frame];
    }

    mergeText(item);
  });

  return root;
}

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function assignRefs(session, root) {
  const groups = new Map();
  session.refs.clear();

  walk(root, item => {
    const referenced = interactiveRoles.has(item.role)
      || cellRoles.has(item.role)
      || (namedRoles.has(item.role) && item.name)
      || item.hints.length > 0;
    if (!item.role || !referenced || !item.backendNodeId) {
      return;
    }

    item.label = item.name;
    if (!item.name && item.hints.length) {
      const parts = [];
      walk(item, child => {
        if (child.role === "StaticText") {
          parts.push(child.name);
        }
      });
      item.label = session.network.redact(normalizeText(parts.join(" "))).slice(0, maxClickableTextLength);
    }

    item.ref = session.refByNode.get(item.backendNodeId) || `e${++session.refCounter}`;
    session.refByNode.set(item.backendNodeId, item.ref);
    session.refs.set(item.ref, { backendNodeId: item.backendNodeId, name: item.name, role: item.role });

    const key = `${item.role}\n${item.label}`;
    groups.set(key, [...(groups.get(key) || []), item]);
  });

  for (const items of groups.values()) {
    const ambiguous = items.length > 1 || !items[0].label;
    if (!ambiguous) {
      continue;
    }

    for (const item of items) {
      const attribute = item.role === "Iframe" ? null : hintAttributes.find(name => item.element?.attributes[name]);
      if (attribute) {
        item.hint = `${attribute.replace("data-", "")}:${session.network.redact(item.element.attributes[attribute]).slice(0, maxHintLength)}`;
      }
    }
  }
}

function renderItem(item, indent, lines, options) {
  const transparent = !item.role
    || item.role === "RootWebArea"
    || item.role === "WebArea"
    || (item.role === "generic" && !item.ref && item.children.length <= 1)
    || (item.role === "StaticText" && !normalizeText(item.name))
    || (options.interactive && !item.ref);
  if (transparent) {
    for (const child of item.children) {
      renderItem(child, indent, lines, options);
    }
    return;
  }

  if (Number.isInteger(options.depth) && indent > options.depth) {
    return;
  }

  const { properties } = item;
  const name = normalizeText(options.interactive ? item.label : item.name);
  const attributes = [
    properties.level === undefined ? null : `level=${properties.level}`,
    properties.checked === undefined ? null : `checked=${properties.checked}`,
    properties.expanded === undefined ? null : `expanded=${properties.expanded}`,
    properties.selected ? "selected" : null,
    properties.disabled ? "disabled" : null,
    properties.required ? "required" : null,
    item.ref ? `ref=${item.ref}` : null
  ].filter(Boolean);
  if (options.urls && item.ref && item.role === "link" && item.element?.attributes.href) {
    try {
      attributes.push(`url=${new URL(item.element.attributes.href, item.element.baseUrl).href}`);
    } catch {
    }
  }

  let line = `${"  ".repeat(indent)}- ${item.role}`;
  if (name) {
    line += ` ${JSON.stringify(name)}`;
  }
  if (attributes.length) {
    line += ` [${attributes.join(", ")}]`;
  }
  if (item.hint) {
    line += ` hint=${JSON.stringify(item.hint)}`;
  }
  if (item.hints.length) {
    const kind = item.hints.includes("contenteditable")
      ? "editable"
      : item.hints.some(hint => hint !== "tabindex") ? "clickable" : "focusable";
    line += ` ${kind} [${item.hints.join(", ")}]`;
  }
  if (item.value && item.value !== item.name) {
    line += `: ${normalizeText(item.value)}`;
  }

  lines.push(line);
  for (const child of item.children) {
    renderItem(child, indent + 1, lines, options);
  }
}

function compactLines(lines, interactive) {
  const keep = new Set();
  const ancestors = [];

  lines.forEach((line, index) => {
    const indent = line.length - line.trimStart().length;
    while (ancestors.length && ancestors.at(-1).indent >= indent) {
      ancestors.pop();
    }

    if (line.includes("ref=") || line.includes(": ") || (!interactive && line.includes(" \""))) {
      keep.add(index);
      for (const ancestor of ancestors) {
        keep.add(ancestor.index);
      }
    }

    ancestors.push({ indent, index });
  });

  return lines.filter((_line, index) => keep.has(index));
}

async function readScope(session, target) {
  const root = await readAccessibility(session);
  assignRefs(session, root);

  const scopeNodeId = target
    ? await backendNodeIdOf(session, await resolveTarget(session, target))
    : session.activeFrame;
  if (!scopeNodeId) {
    return root;
  }

  let scope = null;
  walk(root, item => {
    if (!scope && item.backendNodeId === scopeNodeId) {
      scope = item;
    }
  });

  return scope;
}

async function shadowElements(session, target) {
  const scope = await readScope(session, target);
  const found = [];
  if (scope) {
    walk(scope, item => {
      if (item.ref && item.element?.shadowMode) {
        found.push({ ref: item.ref, role: item.role, name: normalizeText(item.label), mode: item.element.shadowMode });
      }
    });
  }

  return found;
}

async function snapshotTree(session, options = {}) {
  const scope = await readScope(session, options.selector);
  const lines = [];
  if (scope) {
    renderItem(scope, 0, lines, options);
  }

  const visible = options.compact ? compactLines(lines, Boolean(options.interactive)) : lines;
  if (!visible.length) {
    return options.interactive ? "(no interactive elements)" : "(empty page)";
  }

  const limit = options.maxLength === undefined ? maxSnapshotLength : Number(options.maxLength);
  const text = visible.join("\n");
  if (!(limit > 0) || text.length <= limit) {
    return text;
  }

  const kept = text.slice(0, text.lastIndexOf("\n", limit)).split("\n");
  return [
    ...kept,
    `[truncated ${visible.length - kept.length} of ${visible.length} lines; narrow with browser.snapshot({ interactive: true, compact: true, selector, depth }) or raise maxLength]`
  ].join("\n");
}

async function findByRole(session, role, { exact = false, name = null } = {}) {
  const wanted = name === null ? null : exact ? String(name) : normalizeText(name).toLowerCase();
  const candidates = [];
  const scope = await readScope(session);
  if (scope) {
    walk(scope, item => {
      if (item.role === role && item.backendNodeId) {
        candidates.push(item);
      }
    });
  }

  const match = candidates.find(item => wanted === null
    || (exact ? item.name === wanted : normalizeText(item.name).toLowerCase().includes(wanted)));
  const objectId = match ? await resolveBackendNode(session, match.backendNodeId) : null;
  if (objectId) {
    return objectId;
  }

  if (candidates.length && wanted !== null) {
    const seen = [...new Set(candidates.map(item => JSON.stringify(item.name)))].slice(0, 5).join(", ");
    throw new Error(`${candidates.length} element(s) have role "${role}", but none match name "${name}". Names seen: ${seen}`);
  }

  throw new Error(`No element found: getByRole('${role}'${name === null ? "" : `, { name: '${name}'${exact ? ", exact: true" : ""} }`})`);
}

module.exports = {
  backendNodeIdOf,
  contextLostPattern,
  evaluate,
  findByRole,
  nodeAt,
  objectGroup,
  pageCall,
  pageHandle,
  pointOf,
  quadOf,
  resolveTarget,
  scopeRoot,
  shadowElements,
  snapshotTree
};
