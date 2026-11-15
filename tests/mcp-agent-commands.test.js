const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { basicCredentials, loginCredentials, reportCsv, startFixtureServer } = require("./fixture-server");
const { createMcpClient, createToolClient, removeSentinelContext, startMcpHost, stopMcpHost } = require("./support");

const localPort = Number(process.env.BROWSER_MCP_AGENT_TEST_PORT || 55351);
const mcpPort = Number(process.env.BROWSER_MCP_SENTINEL_PORT || 55352);
const confirmPort = Number(process.env.BROWSER_MCP_CONFIRM_SENTINEL_PORT || 55353);
const origin = `http://127.0.0.1:${localPort}`;
const crossOrigin = `http://localhost:${localPort}`;
const agentUrl = `${origin}/agent`;
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-mcp-agent-files-"));
const snapshotLinePattern = /^ *- [A-Za-z]+(?: "(?:[^"\\]|\\.)*")?(?: \[[^\]]+\])?(?: hint="(?:[^"\\]|\\.)*")?(?: (?:clickable|focusable|editable) \[[^\]]+\])?(?:: .*)?$/;
const pageHelpers = String.raw`
  const readState = () => {
    document.dispatchEvent(new Event("agent-state"));
    return JSON.parse(document.querySelector("#agentState").textContent);
  };
  const refOf = (snapshot, label) => new RegExp(label + " \\[[^\\]]*ref=(e\\d+)").exec(snapshot)[1];
`;

let fixture = null;
let host = null;
let client = null;
let transport = null;
let callTool = null;
let runJson = null;
let startBrowserSession = null;
let agentSessionId = null;
const strayFiles = [];

before(async () => {
  fixture = await startFixtureServer(localPort);
  await connectHost(mcpPort);
});

after(async () => {
  await disconnectHost();
  await fixture?.close();

  for (const file of [tempDir, ...strayFiles]) {
    fs.rmSync(file, { force: true, recursive: true });
  }
});

test("takes snapshots with refs and resolves refs across calls", async () => {
  await open("/agent");

  const pointer = await snapshot({ selector: "#pointerSection" });
  assert.match(pointer, /^URL: http:\/\/127\.0\.0\.1:\d+\/agent$/m);
  assert.match(pointer, /^Title: Browser MCP Agent Fixture$/m);
  assert.match(pointer, /^Viewport: \d+x\d+$/m);
  assert.match(pointer, /^Pending dialog: none$/m);
  assert.match(pointer, /^Console: recent=\d+ errors=\d+ warnings=\d+$/m);
  assert.match(pointer, /- heading "Pointer" \[level=2, ref=e\d+\]/);
  assert.match(pointer, /- button "Click target" \[ref=e\d+\]/);
  assert.doesNotMatch(pointer, /Text inputs/);

  const pointerLines = treeLines(pointer);
  assert.ok(pointerLines.length > 3, pointer);
  for (const line of pointerLines) {
    assert.match(line, snapshotLinePattern);
  }

  const choices = treeLines(await snapshot({ interactive: true, selector: "#checksSection" }));
  assert.ok(choices.every(line => /ref=e\d+/.test(line)), choices.join("\n"));
  assert.ok(choices.some(line => /- checkbox "Native checkbox" \[checked=false, ref=e\d+\]/.test(line)), choices.join("\n"));
  assert.ok(choices.some(line => /- radio "Pro plan" \[checked=false, ref=e\d+\]/.test(line)), choices.join("\n"));
  assert.ok(choices.some(line => /- switch "Notifications" \[checked=false, ref=e\d+\]/.test(line)), choices.join("\n"));

  const full = treeLines(await snapshot({ selector: "#selectsSection" }));
  const compact = treeLines(await snapshot({ compact: true, selector: "#selectsSection" }));
  assert.ok(compact.length <= full.length);
  assert.ok(compact.every(line => full.includes(line)), compact.join("\n"));
  assert.deepEqual(compact.filter(line => line.includes("ref=")), full.filter(line => line.includes("ref=")));

  const shallow = treeLines(await snapshot({ depth: 0, selector: "#selectsSection" }));
  assert.ok(shallow.every(line => line.startsWith("- ")), shallow.join("\n"));
  assert.ok(full.some(line => line.startsWith("  ")), full.join("\n"));

  assert.ok((await snapshot({ selector: "#downloadsSection", urls: true })).includes(`url=${origin}/download/report.csv`));
  assert.doesNotMatch(await snapshot({ selector: "#downloadsSection" }), /url=/);

  assert.ok((await snapshot({ interactive: true, selector: "#emptyBox" })).endsWith("(no interactive elements)"));
  assert.ok((await snapshot({ selector: "#emptyBox" })).endsWith("(empty page)"));

  const plain = await snapshot({ interactive: true, selector: "#plainSection" });
  assert.match(plain, /"Plain clickable" \[ref=e\d+\] clickable \[cursor:pointer/);
  assert.match(plain, /"Focusable block" \[ref=e\d+\] focusable \[tabindex\]/);

  const ref = refOf(pointer, "button \"Click target\"");
  assert.equal(refOf(await snapshot({ selector: "#pointerSection" }), "button \"Click target\""), ref);

  const clicked = await run(`
    await browser.click("@${ref}");
    await browser.click("ref=${ref}");
    await browser.click("${ref}");
    return readState().click;
  `);
  assert.equal(clicked.clicks, 3);
  assert.equal(clicked.trusted, true);

  await expectError("await browser.click(\"@e99999\");", "Unknown ref: e99999");

  const replaced = await run(`
    const ref = refOf(await browser.snapshot({ selector: "#duplicatesSection" }), 'button "Recreate me"');
    await browser.click("@" + ref);
    const second = await browser.click("@" + ref).then(() => "clicked the replacement", error => error.message);
    return { second, clicks: readState().staleClicks };
  `);
  assert.match(replaced.second, /^Stale ref e\d+ \(role=button name=Recreate me\): the element is no longer in the page\. Run browser\.snapshot\(\) again and use a fresh ref\.$/);
  assert.equal(replaced.clicks, 1);

  await expectError(`
    const ref = refOf(await browser.snapshot({ selector: "#duplicatesSection" }), 'button "Duplicate action"');
    document.querySelector("#duplicateOne").remove();
    await browser.click("@" + ref);
  `, /Stale ref e\d+ \(role=button name=Duplicate action\)/);
  assert.equal(await run("return readState().duplicate;"), "");

  await expectError(`
    const ref = refOf(await browser.snapshot({ selector: "#duplicatesSection" }), 'heading "Duplicates and stale nodes"');
    document.querySelector("#duplicatesSection h2").remove();
    await browser.click("@" + ref);
  `, /Stale ref e\d+ \(role=heading name=Duplicates and stale nodes\)/);
});

test("clicks with trusted input, real CSS hover, and actionability checks", async () => {
  await open("/agent");

  const clicks = await run(`
    const single = await browser.click("#clickButton");
    await browser.dblclick("#clickButton");
    return { single, state: readState().click, trustedText: document.querySelector("#trusted").textContent };
  `);
  assert.equal(clicks.single.ok, true);
  assert.equal(clicks.single.target.id, "clickButton");
  assert.equal(clicks.single.url, agentUrl);
  assert.equal(clicks.state.clicks, 3);
  assert.equal(clicks.state.dblclicks, 1);
  assert.equal(clicks.state.detail, 2);
  assert.equal(clicks.state.trusted, true);
  assert.equal(clicks.trustedText, "true");

  const variants = await run(`
    const box = await browser.get("box", "#clickButton");
    await browser.click(box.x + box.width / 2, box.y + box.height / 2);
    await browser.click("#clickButton", { button: "right" });
    await browser.click("#clickButton", { count: 2 });
    await browser.click("#clickButton", { duration: 200 });
    const holdMs = readState().click.holdMs;
    await browser.click(document.querySelector("#clickButton"));
    await browser.click("xpath=//button[@id='clickButton']");
    await browser.click("#plainClickable");
    const state = readState();
    return { click: state.click, holdMs, plainClicks: state.plainClicks };
  `);
  assert.equal(variants.click.clicks, 9);
  assert.equal(variants.click.dblclicks, 2);
  assert.equal(variants.click.contextMenus, 1);
  assert.ok(variants.holdMs >= 150, `holdMs=${variants.holdMs}`);
  assert.equal(variants.plainClicks, 1);

  const hover = await run(`
    await browser.mouse("move", 2, 2);
    const before = readState().cssHover;
    await browser.hover("#cssHover");
    const during = {
      state: readState().cssHover,
      revealed: await browser.is("visible", "#hoverReveal"),
      styles: await browser.get("styles", "#cssHover", ["background-color"])
    };
    await browser.mouse("move", 2, 2);
    return { before, during, after: readState().cssHover };
  `);
  assert.equal(hover.before, false);
  assert.equal(hover.during.state, true);
  assert.equal(hover.during.revealed, true);
  assert.equal(hover.during.styles["background-color"], "rgb(213, 242, 227)");
  assert.equal(hover.after, false);

  await expectError("await browser.click(\"#coveredButton\");", /#coveredButton.*covered/s);
  assert.deepEqual(
    await run("const { covered, overlayClicks } = readState(); return { covered, overlayClicks };"),
    { covered: 0, overlayClicks: 0 }
  );

  const uncovered = await run(`
    await browser.click("#removeOverlayButton");
    await browser.click("#coveredButton");
    return readState().covered;
  `);
  assert.equal(uncovered, 1);

  const afterMiddle = await run(`
    const before = readState().click.clicks;
    await browser.click("#clickButton", { button: "middle" });
    await browser.click("#clickButton");
    return { clicks: readState().click.clicks - before, scrollable: document.documentElement.scrollHeight > innerHeight };
  `);
  assert.deepEqual(afterMiddle, { clicks: 1, scrollable: true });

  const afterMouseMiddle = await run(`
    const before = readState().click.clicks;
    const box = await browser.get("box", "#clickButton");
    await browser.mouse("move", box.x + box.width / 2, box.y + box.height / 2);
    await browser.mouse("down", "middle");
    await browser.mouse("up", "middle");
    await browser.click("#clickButton");
    return readState().click.clicks - before;
  `);
  assert.equal(afterMouseMiddle, 1);

  await expectError("await browser.click(\"#doesNotExist\");", "Selector '#doesNotExist' did not match any element");
  await expectError("await browser.click(\"div[\");", "Invalid selector 'div[': ");
});

test("fills fields and sends real keyboard input", async () => {
  await open("/agent");

  const filled = await run(`
    await browser.fill("#textInput", "First value");
    const fillResult = await browser.fill("#textInput", "Ada Lovelace");
    await browser.fill("#numberInput", "42");
    await browser.fill("#emailInput", "ada@example.com");
    await browser.fill("#notesArea", "Notes with several words");
    await browser.fill("#richText", "Rich content");
    await browser.fill("#controlledInput", "trusted value");
    const state = readState();
    return { fillResult, inputs: state.inputs, controlled: state.controlled, trusted: state.inputTrusted };
  `);
  assert.equal(filled.fillResult.ok, true);
  assert.equal(filled.inputs.text, "Ada Lovelace");
  assert.equal(filled.inputs.number, "42");
  assert.equal(filled.inputs.email, "ada@example.com");
  assert.equal(filled.inputs.notes, "Notes with several words");
  assert.equal(filled.inputs.rich, "Rich content");
  assert.equal(filled.inputs.controlled, "trusted value");
  assert.equal(filled.controlled, "trusted value");
  for (const id of ["textInput", "numberInput", "emailInput", "notesArea", "richText", "controlledInput"]) {
    assert.equal(filled.trusted[id], true, id);
  }

  await expectError("await browser.fill(\"#readonlyInput\", \"nope\");", "Element is not editable: input.");
  await expectError("await browser.fill(\"#disabledInput\", \"nope\");", "Element is not editable: input.");
  await expectError("await browser.fill(\"#clickButton\", \"nope\");", "Element is not editable: button.");
  assert.equal(await run("return readState().inputs.readonly;"), "Read only value");

  const keys = await run(`
    await browser.focus("#formInput");
    const focused = document.activeElement.id;
    await browser.keyboard("type", "query text");
    await browser.press("Enter");
    await browser.focus("#textInput");
    await browser.press("Control+a");
    await browser.keyboard("type", "Z");
    await browser.press("Tab");
    const afterTab = document.activeElement.id;
    await browser.press("Shift+Tab");
    const afterShiftTab = document.activeElement.id;
    await browser.focus("#focusable");
    const state = readState();
    return {
      focused,
      afterTab,
      afterShiftTab,
      focusableFocuses: state.focusableFocuses,
      form: state.form,
      formResult: document.querySelector("#formResult").textContent,
      text: state.inputs.text,
      keys: state.keys
    };
  `);
  assert.equal(keys.focused, "formInput");
  assert.deepEqual(keys.form, { submits: 1, value: "query text", enterTrusted: true });
  assert.equal(keys.formResult, "submitted:query text");
  assert.equal(keys.text, "Z");
  assert.equal(keys.afterTab, "numberInput");
  assert.equal(keys.afterShiftTab, "textInput");
  assert.ok(keys.focusableFocuses >= 1);
  assert.ok(keys.keys.some(key => key.key === "q" && key.code === "KeyQ" && key.trusted && key.target === "formInput"));
  assert.ok(keys.keys.some(key => key.key === "Enter" && key.code === "Enter" && key.target === "formInput"));
  assert.ok(keys.keys.some(key => key.key === "a" && key.code === "KeyA" && key.ctrlKey && !key.shiftKey));
  assert.ok(keys.keys.some(key => key.key === "Tab" && key.code === "Tab" && !key.shiftKey));
  assert.ok(keys.keys.some(key => key.key === "Tab" && key.shiftKey));

  const keyboard = await run(`
    await browser.fill("#notesArea", "");
    await browser.focus("#notesArea");
    await browser.keyboard("type", "typed");
    await browser.keyboard("inserttext", " inserted");
    await browser.focus("#keyArea");
    await browser.keyboard("down", "Shift");
    await browser.keyboard("down", "ArrowRight");
    await browser.keyboard("up", "ArrowRight");
    await browser.keyboard("up", "Shift");
    const state = readState();
    return {
      notes: state.inputs.notes,
      keys: state.keys.filter(key => key.target === "keyArea"),
      keyUps: state.keyUps.map(key => key.key)
    };
  `);
  assert.equal(keyboard.notes, "typed inserted");
  assert.ok(keyboard.keys.some(key => key.key === "ArrowRight" && key.code === "ArrowRight" && key.shiftKey && key.trusted));
  assert.ok(keyboard.keyUps.includes("ArrowRight"));
  assert.ok(keyboard.keyUps.includes("Shift"));

  await expectError(
    "document.activeElement.blur(); await browser.type(\"x\");",
    /No focused element to type into\.|Focused element is not editable: body\./
  );
  await expectError("await browser.focus(\"#clickButton\"); await browser.type(\"x\");", "Focused element is not editable: button.");

  const typed = await run(`
    await browser.fill("#emailInput", "");
    await browser.focus("#emailInput");
    const result = await browser.type("grace@example.com");
    return { result, value: readState().inputs.email };
  `);
  assert.equal(typed.result.ok, true);
  assert.equal(typed.result.target.id, "emailInput");
  assert.equal(typed.result.target.text, "");
  assert.equal(typed.value, "grace@example.com");
});

test("selects options and toggles checkable controls", async () => {
  await open("/agent");

  const selects = await run(`
    await browser.select("#nativeSelect", "banana");
    const byValue = readState().selected.native;
    await browser.select("#nativeSelect", "Cherry");
    const byLabel = readState().selected.native;
    await browser.select("#multiSelect", "cheese", "onion");
    const multiple = readState().selected.multiple;
    await browser.select("#ariaCombobox", "Green");
    await browser.select("#sizeListbox", "Large");
    const state = readState();
    return {
      byValue,
      byLabel,
      multiple,
      combobox: state.combobox,
      expanded: state.selected.comboboxExpanded,
      listbox: state.listbox,
      changes: state.selectChanges
    };
  `);
  assert.equal(selects.byValue, "banana");
  assert.equal(selects.byLabel, "cherry");
  assert.deepEqual(selects.multiple, ["cheese", "onion"]);
  assert.deepEqual(selects.combobox, { value: "green", label: "Green" });
  assert.equal(selects.expanded, false);
  assert.equal(selects.listbox, "large");
  assert.ok(selects.changes >= 3, `changes=${selects.changes}`);

  await expectError("await browser.select(\"#nativeSelect\", \"durian\");", "No option matched [\"durian\"]. Available options:");

  const checks = await run(`
    const steps = {};
    await browser.check("#nativeCheckbox");
    await browser.check("#nativeCheckbox");
    steps.nativeOn = await browser.is("checked", "#nativeCheckbox");
    steps.nativeTrusted = readState().checkboxClickTrusted;
    await browser.uncheck("#nativeCheckbox");
    steps.nativeOff = await browser.is("checked", "#nativeCheckbox");
    await browser.check("#radioPro");
    steps.radio = readState().checked.radio;
    await browser.check("#ariaSwitch");
    steps.switchOn = await browser.is("checked", "#ariaSwitch");
    await browser.uncheck("#ariaSwitch");
    steps.switchOff = readState().checked.switch;
    await browser.check("#customCheckbox");
    steps.customOn = await browser.is("checked", "#customCheckbox");
    steps.customInputOn = readState().checked.custom;
    await browser.uncheck("#customCheckbox");
    steps.customOff = readState().checked.custom;
    await browser.check("#customCheckboxInput");
    steps.hiddenInput = readState().checked.custom;
    return steps;
  `);
  assert.deepEqual(checks, {
    nativeOn: true,
    nativeTrusted: true,
    nativeOff: false,
    radio: "pro",
    switchOn: true,
    switchOff: false,
    customOn: true,
    customInputOn: true,
    customOff: false,
    hiddenInput: true
  });
});

test("rejects options that do not belong to the ARIA combobox", async () => {
  await open("/agent");

  const outcome = await run(`
    const failure = promise => promise.then(() => null, error => error.message);
    const missing = await failure(browser.select("#ariaCombobox", "Purple"));
    const foreign = await failure(browser.select("#ariaCombobox", "Small"));
    const state = readState();
    return { missing, foreign, listbox: state.listbox, combobox: state.combobox.value };
  `);
  assert.deepEqual(
    {
      missing: outcome.missing?.startsWith("No option matched [\"Purple\"]. Available options:"),
      foreign: outcome.foreign?.startsWith("No option matched [\"Small\"]. Available options:"),
      listbox: outcome.listbox,
      combobox: outcome.combobox
    },
    { missing: true, foreign: true, listbox: "", combobox: "" },
    JSON.stringify(outcome)
  );
});

test("drives the mouse, drags, and scrolls", async () => {
  await open("/agent");

  const mouse = await run(`
    document.querySelector("#mouseArea").scrollIntoView({ block: "center" });
    await browser.sleep(100);
    const box = await browser.get("box", "#mouseArea");
    const x = Math.round(box.x) + 20;
    const y = Math.round(box.y) + 30;
    await browser.mouse("move", x, y);
    await browser.mouse("down");
    await browser.mouse("move", x + 40, y + 40);
    await browser.mouse("up");
    await browser.mouse("down", "right");
    await browser.mouse("up", "right");
    await browser.mouse("wheel", 120);
    await browser.sleep(150);
    return { x, y, events: readState().mouse };
  `);
  const near = (event, x, y) => Math.abs(event.x - x) <= 1 && Math.abs(event.y - y) <= 1;
  const mouseEvents = JSON.stringify(mouse.events);
  assert.ok(mouse.events.every(event => event.trusted), mouseEvents);
  assert.ok(mouse.events.some(event => event.type === "mousemove" && event.buttons === 0 && near(event, mouse.x, mouse.y)), mouseEvents);
  assert.ok(mouse.events.some(event => event.type === "mousedown" && event.button === 0 && near(event, mouse.x, mouse.y)), mouseEvents);
  assert.ok(mouse.events.some(event => event.type === "mousemove" && event.buttons === 1 && near(event, mouse.x + 40, mouse.y + 40)), mouseEvents);
  assert.ok(mouse.events.some(event => event.type === "mouseup" && event.button === 0 && near(event, mouse.x + 40, mouse.y + 40)), mouseEvents);
  assert.ok(mouse.events.some(event => event.type === "mousedown" && event.button === 2), mouseEvents);
  assert.ok(mouse.events.some(event => event.type === "wheel" && event.deltaY > 0 && event.deltaX === 0), mouseEvents);

  const drags = await run(`
    document.querySelector("#dragSource").scrollIntoView({ block: "center" });
    await browser.sleep(100);
    await browser.drag("#dragSource", "#dropTarget");
    document.querySelector("#mouseDragSource").scrollIntoView({ block: "center" });
    await browser.sleep(100);
    const from = await browser.get("box", "#mouseDragSource");
    const to = await browser.get("box", "#mouseDropZone");
    await browser.drag(from.x + from.width / 2, from.y + from.height / 2, to.x + to.width / 2, to.y + to.height / 2, 200);
    const state = readState();
    return { html5: state.html5Drag, mouse: state.mouseDrag, dropResult: document.querySelector("#dropResult").textContent };
  `);
  assert.deepEqual(drags.html5, { started: true, entered: true, dropped: true, data: "fixture-payload", trusted: true });
  assert.equal(drags.dropResult, "dropped:fixture-payload");
  assert.equal(drags.mouse.started, true);
  assert.equal(drags.mouse.dropped, true);
  assert.ok(drags.mouse.movesWithButton > 0);

  const failedDrag = await run(`
    document.querySelector("#dragSource").scrollIntoView({ block: "center" });
    await browser.sleep(100);
    const error = await browser.drag("#dragSource", "#doesNotExist").catch(error => error.message);
    const before = readState().click.clicks;
    await browser.click("#clickButton");
    return { error, clicks: readState().click.clicks - before };
  `);
  assert.match(failedDrag.error, /did not match any element/);
  assert.equal(failedDrag.clicks, 1);

  const scrolled = await run(`
    document.querySelector("#scrollBox").scrollIntoView({ block: "center" });
    await browser.sleep(100);
    await browser.scroll("#scrollBox", 300);
    await browser.sleep(400);
    const byTarget = readState().scrollTop;
    const box = await browser.get("box", "#scrollBox");
    await browser.scroll(box.x + 20, box.y + 20, -300);
    await browser.sleep(400);
    return { byTarget, back: readState().scrollTop };
  `);
  assert.ok(scrolled.byTarget > 100, `scrollTop=${scrolled.byTarget}`);
  assert.ok(scrolled.back < scrolled.byTarget, `scrollTop=${scrolled.back}`);
});

test("reads element properties and states with get and is", async () => {
  await open("/agent");

  const values = await run(`
    await browser.mouse("move", 2, 2);
    await browser.fill("#textInput", "value to read");
    return {
      text: await browser.get("text", "#htmlSample"),
      xpathText: await browser.get("text", "xpath=//p[@id='htmlSample']"),
      html: await browser.get("html", "#htmlSample"),
      value: await browser.get("value", "#textInput"),
      attr: await browser.get("attr", "#testIdButton", "data-testid"),
      missingAttr: await browser.get("attr", "#testIdButton", "data-missing"),
      url: await browser.get("url"),
      title: await browser.get("title"),
      count: await browser.get("count", ".duplicate"),
      noCount: await browser.get("count", ".no-such-class"),
      box: await browser.get("box", "#clickButton"),
      rect: document.querySelector("#clickButton").getBoundingClientRect().toJSON(),
      styles: await browser.get("styles", "#cssHover", ["display", "background-color"])
    };
  `);
  assert.equal(values.text, "Plain bold text");
  assert.equal(values.xpathText, "Plain bold text");
  assert.equal(values.html, "Plain <strong>bold</strong> text");
  assert.equal(values.value, "value to read");
  assert.equal(values.attr, "fixture-testid");
  assert.equal(values.missingAttr, null);
  assert.equal(values.url, agentUrl);
  assert.equal(values.title, "Browser MCP Agent Fixture");
  assert.equal(values.count, 2);
  assert.equal(values.noCount, 0);
  assert.deepEqual(Object.keys(values.box).sort(), ["height", "width", "x", "y"]);
  for (const key of ["x", "y", "width", "height"]) {
    assert.ok(Math.abs(values.box[key] - values.rect[key]) <= 1, `${key}: ${values.box[key]} vs ${values.rect[key]}`);
  }
  assert.deepEqual(values.styles, { display: "inline-block", "background-color": "rgb(238, 244, 251)" });

  const states = await run(`
    const checkedBefore = await browser.is("checked", "#nativeCheckbox");
    await browser.check("#nativeCheckbox");
    return {
      visible: await browser.is("visible", "#clickButton"),
      hidden: await browser.is("visible", "#hoverReveal"),
      enabled: await browser.is("enabled", "#textInput"),
      disabled: await browser.is("enabled", "#disabledInput"),
      checkedBefore,
      checkedAfter: await browser.is("checked", "#nativeCheckbox")
    };
  `);
  assert.deepEqual(states, {
    visible: true,
    hidden: false,
    enabled: true,
    disabled: false,
    checkedBefore: false,
    checkedAfter: true
  });

  await expectError("await browser.get(\"text\", \"#missingElement\");", "Selector '#missingElement' did not match any element");
  await expectError("await browser.is(\"visible\", \"@e99999\");", "Unknown ref: e99999");
});

test("waits for time, elements, text, URL, functions, and load states", async () => {
  await open("/agent");

  const waits = await run(`
    const steps = {};
    const started = Date.now();
    await browser.wait(250);
    steps.fixedMs = Date.now() - started;

    await browser.click("#delayedButton");
    steps.delayedBefore = document.querySelector("#delayed") === null;
    await browser.wait("#delayed");
    steps.delayed = await browser.get("text", "#delayed");

    await browser.click("#attachButton");
    await browser.wait("#attachedHidden", { state: "attached" });
    await browser.wait("#attachedHidden", { state: "hidden" });
    steps.attachedVisible = await browser.is("visible", "#attachedHidden");

    await browser.click("#vanishButton");
    await browser.wait("#vanishing", { state: "hidden" });
    steps.vanished = document.querySelector("#vanishing").hidden;

    await browser.click("#detachButton");
    await browser.wait("#detachable", { state: "detached" });
    steps.detached = document.querySelector("#detachable") === null;

    await browser.click("#textChangeButton");
    await browser.wait({ text: "Status: ready" });
    await browser.wait({ fn: "document.querySelector('#statusText').textContent === 'Status: ready'" });
    steps.status = document.querySelector("#statusText").textContent;

    await browser.click("#pushStateButton");
    await browser.wait({ url: "view=pushed" });
    await browser.wait({ url: "*/agent?view=*" });
    steps.search = location.search;

    await browser.wait({ load: "domcontentloaded" });
    await browser.wait({ load: "load" });
    await browser.click("#slowButton");
    await browser.sleep(100);
    await browser.wait({ load: "networkidle" });
    steps.slow = document.querySelector("#slowResult").textContent;
    return steps;
  `, 20000);
  assert.ok(waits.fixedMs >= 240, `fixedMs=${waits.fixedMs}`);
  assert.equal(waits.delayedBefore, true);
  assert.equal(waits.delayed, "Delayed content");
  assert.equal(waits.attachedVisible, false);
  assert.equal(waits.vanished, true);
  assert.equal(waits.detached, true);
  assert.equal(waits.status, "Status: ready");
  assert.equal(waits.search, "?view=pushed");
  assert.equal(waits.slow, "200:{\"slow\":true}");

  assert.equal(await expectError("await browser.wait(\"#neverThere\", { timeout: 300 });"), "Wait timed out after 300ms");
  assert.equal(await expectError("await browser.wait({ text: \"never on this page\", timeout: 300 });"), "Wait timed out after 300ms");
  assert.equal(await expectError("await browser.wait({ url: \"*/nowhere\", timeout: 300 });"), "Wait timed out after 300ms");
  assert.equal(await expectError("await browser.wait({ fn: \"false\", timeout: 300 });"), "Wait timed out after 300ms");

  const defaultTimeout = /^Wait timed out after (\d+)ms$/.exec(await expectError("await browser.wait(\"#neverThere\");", /^Wait timed out after \d+ms$/, 2500));
  assert.ok(Number(defaultTimeout[1]) > 1000 && Number(defaultTimeout[1]) <= 2000, defaultTimeout[0]);
});

test("finds elements by every strategy and runs every action", async () => {
  await open("/agent");

  const found = await run(`
    await browser.find("role", "button", "click", undefined, { name: "click target" });
    await browser.find("role", "button", "click", undefined, { name: "Click target", exact: true });
    await browser.find("text", "Plain clickable");
    await browser.find("label", "Text field", "fill", "via label");
    await browser.find("placeholder", "name@example.com", "fill", "via@placeholder.dev");
    await browser.find("alt", "Fixture logo", "hover");
    await browser.find("title", "Helpful title", "click");
    await browser.find("testid", "fixture-testid", "click");
    await browser.find("label", "Native checkbox", "check");
    await browser.find("first", ".duplicate", "click");
    const first = readState().duplicate;
    await browser.find("last", ".duplicate", "click");
    const last = readState().duplicate;
    await browser.find("nth", 0, ".duplicate", "click");
    const nth = readState().duplicate;
    const state = readState();
    return {
      first,
      last,
      nth,
      nthText: await browser.find("nth", 1, ".duplicate", "text"),
      statusText: await browser.find("text", "Status: idle", "text"),
      clicks: state.click.clicks,
      plainClicks: state.plainClicks,
      text: state.inputs.text,
      email: state.inputs.email,
      logoHovers: state.logoHovers,
      titledClicks: state.titledClicks,
      testIdClicks: state.testIdClicks,
      checked: state.checked.native
    };
  `);
  assert.deepEqual(found, {
    first: "duplicateOne",
    last: "duplicateTwo",
    nth: "duplicateOne",
    nthText: "Duplicate action",
    statusText: "Status: idle",
    clicks: 2,
    plainClicks: 1,
    text: "via label",
    email: "via@placeholder.dev",
    logoHovers: 1,
    titledClicks: 1,
    testIdClicks: 1,
    checked: true
  });

  const namesSeen = await expectError(
    "await browser.find(\"role\", \"button\", \"click\", undefined, { name: \"click target\", exact: true });",
    /^\d+ element\(s\) have role "button", but none match name "click target"\. Names seen: /
  );
  assert.ok(namesSeen.includes("\"Click target\""), namesSeen);

  await expectError(
    "await browser.find(\"role\", \"slider\", \"click\", undefined, { name: \"Volume\" });",
    "No element found: getByRole('slider', { name: 'Volume' })"
  );
  await expectError("await browser.find(\"text\", \"Text that is nowhere\", \"click\");", "No element found by text 'Text that is nowhere'");
  await expectError("await browser.find(\"nth\", 7, \".duplicate\", \"click\");", "No element at index 7 for selector '.duplicate'");

  const unknownAction = await expectError(
    "await browser.find(\"text\", \"Plain clickable\", \"smash\");",
    "Unknown action 'smash' for find. Valid actions: "
  );
  for (const action of ["click", "fill", "check", "hover", "text"]) {
    assert.ok(unknownAction.includes(action), unknownAction);
  }
});

test("accepts null for optional helper arguments", async () => {
  await open("/agent");

  const clicks = await run(`
    await browser.click("#clickButton", null);
    await browser.find("role", "button", "click", null, { name: "Click target", exact: true });
    return readState().click.clicks;
  `);
  assert.equal(clicks, 2);
});

test("scopes commands to same-origin, cross-origin, and nested frames", async () => {
  await open("/agent");

  const frameSnapshot = await snapshot({ interactive: true, selector: "#framesSection" });
  assert.match(frameSnapshot, /- Iframe "Same origin frame" \[ref=e\d+\]/);
  assert.match(frameSnapshot, /button "Cross frame button" \[ref=e\d+\]/);
  assert.match(frameSnapshot, /button "Nested frame button" \[ref=e\d+\]/);

  const same = await run(`
    const selected = await browser.frame("#sameFrame");
    await browser.click("#frameButton");
    await browser.fill("#frameInput", "same value");
    return {
      selected,
      count: await browser.get("text", "#frameCount"),
      outerButtons: await browser.get("count", "#clickButton"),
      snapshot: await browser.snapshot({ interactive: true })
    };
  `);
  assert.equal(same.selected.ok, true);
  assert.equal(same.count, "1");
  assert.equal(same.outerButtons, 0);
  assert.match(same.snapshot, /button "Same frame button"/);
  assert.doesNotMatch(same.snapshot, /Click target/);

  const persisted = await run(`
    const scoped = await browser.get("count", "#clickButton");
    await browser.frame("main");
    return { scoped, main: await browser.get("count", "#clickButton"), frameButtons: await browser.get("count", "#frameButton") };
  `);
  assert.deepEqual(persisted, { scoped: 0, main: 1, frameButtons: 3 });

  const others = await run(`
    await browser.frame("#crossFrame");
    await browser.click("#frameButton");
    await browser.fill("#frameInput", "cross value");
    await browser.frame("main");
    await browser.frame("#nestedFrame");
    await browser.frame("#innerFrame");
    await browser.click("#frameButton");
    await browser.frame("main");
    await browser.frame("@${refOf(frameSnapshot, "Iframe \"Same origin frame\"")}");
    await browser.click("#frameButton");
    await browser.frame("main");
    await browser.sleep(100);
    return readState().frames;
  `);
  assert.deepEqual(others.Same, { fixtureFrame: "Same", clicks: 2, value: "same value", trusted: true, origin });
  assert.deepEqual(others.Cross, { fixtureFrame: "Cross", clicks: 1, value: "cross value", trusted: true, origin: crossOrigin });
  assert.deepEqual(others.Nested, { fixtureFrame: "Nested", clicks: 1, value: "", trusted: true, origin });

  await expectError("await browser.frame(\"#clickButton\");", "Target is not an iframe element");
  await expectError("await browser.frame(\"#noSuchFrame\");", /Frame not found|Selector '#noSuchFrame' did not match any element/);
  await expectError(`
    await browser.frame("#sameFrame");
    document.querySelector("#sameFrame").remove();
    await browser.get("text", "#frameCount");
  `, "Frame not found");
  assert.equal(await run("return await browser.get(\"count\", \"#clickButton\");"), 1);
});

test("reaches open shadow roots by selector and closed shadow roots by ref", async () => {
  await open("/agent");

  const opened = await run(`
    await browser.click("#shadowButton");
    await browser.fill("#shadowInput", "shadow text");
    return { result: await browser.get("text", "#shadowResult"), shadow: readState().shadow };
  `);
  assert.equal(opened.result, "1");
  assert.equal(opened.shadow.openClicks, 1);
  assert.equal(opened.shadow.openValue, "shadow text");
  assert.equal(opened.shadow.openTrusted, true);

  await expectError("await browser.click(\"#closedButton\");", "Selector '#closedButton' did not match any element");

  const shadowSnapshot = await snapshot({ interactive: true, selector: "#shadowSection" });
  assert.match(shadowSnapshot, /button "Open shadow button" \[ref=e\d+\]/);

  const closed = await run(`
    await browser.click("@${refOf(shadowSnapshot, "button \"Closed shadow button\"")}");
    return {
      clicks: readState().shadow.closedClicks,
      all: await browser.shadowelements(),
      scoped: await browser.shadowelements("#openCard"),
      outside: await browser.shadowelements("#pointerSection")
    };
  `);
  assert.equal(closed.clicks, 1);
  assert.deepEqual(closed.all.elements.map(({ mode, name, role }) => ({ mode, name, role })), [
    { mode: "open", name: "Open shadow button", role: "button" },
    { mode: "open", name: "Open shadow input", role: "textbox" },
    { mode: "closed", name: "Closed shadow button", role: "button" }
  ]);
  assert.ok(closed.all.elements.every(element => /^e\d+$/.test(element.ref)), JSON.stringify(closed.all));
  assert.deepEqual(closed.scoped.elements.map(element => element.name), ["Open shadow button", "Open shadow input"]);
  assert.deepEqual(closed.outside, { elements: [] });

  const listedRef = closed.all.elements.find(element => element.mode === "closed").ref;
  assert.equal(await run(`await browser.click("@${listedRef}"); return readState().shadow.closedClicks;`), 2);

  await expectError("await browser.shadowelements(\"#noSuchHost\");", "Selector '#noSuchHost' did not match any element");
});

test("uploads files and saves downloads to disk", async () => {
  await open("/agent");

  const textFile = path.join(tempDir, "upload-a.txt");
  const binaryFile = path.join(tempDir, "upload-b.bin");
  const missingFile = path.join(tempDir, "missing.txt");
  fs.writeFileSync(textFile, "alpha upload\n");
  fs.writeFileSync(binaryFile, Buffer.alloc(2048, 7));

  const uploadAndRead = (target, files) => run(`
    const result = await browser.upload(${JSON.stringify(target)}, ...${JSON.stringify(files)});
    await browser.wait({ fn: "document.querySelector('#uploadResult').textContent.startsWith('{')" });
    return { result, files: readState().files };
  `);

  const direct = await uploadAndRead("#fileInput", [textFile]);
  assert.equal(direct.result.uploaded, 1);
  assert.equal(direct.result.files.length, 1);
  assert.deepEqual(direct.files, {
    input: "fileInput",
    selected: [{ name: "upload-a.txt", size: 13 }],
    trusted: true,
    upload: { files: [{ name: "upload-a.txt", size: 13 }] }
  });

  const multiple = await uploadAndRead("#multiFileInput", [textFile, binaryFile]);
  assert.equal(multiple.result.uploaded, 2);
  assert.equal(multiple.files.input, "multiFileInput");
  assert.deepEqual(multiple.files.upload, { files: [{ name: "upload-a.txt", size: 13 }, { name: "upload-b.bin", size: 2048 }] });

  const viaButton = await uploadAndRead("#chooseFileButton", [binaryFile]);
  assert.equal(viaButton.result.uploaded, 1);
  assert.equal(viaButton.files.input, "hiddenFileInput");
  assert.deepEqual(viaButton.files.upload, { files: [{ name: "upload-b.bin", size: 2048 }] });

  await expectError(`await browser.upload("#fileInput", ${JSON.stringify(missingFile)});`, `File not found: ${missingFile}`);
  assert.equal(await run("return readState().files.input;"), "hiddenFileInput");

  for (const target of ["#fileInput", "#chooseFileButton"]) {
    await expectError(`await browser.upload("${target}", ...${JSON.stringify([textFile, binaryFile])});`, "The file input accepts a single file.");
  }

  const linkTarget = path.join(tempDir, "saved-report.csv");
  const link = await run(`return await browser.download("#downloadLink", ${JSON.stringify(linkTarget)});`);
  assert.equal(link.path, linkTarget);
  assert.equal(link.filename, "report.csv");
  assert.equal(link.url, `${origin}/download/report.csv`);
  assert.equal(link.bytes, Buffer.byteLength(reportCsv));
  assert.equal(fs.readFileSync(linkTarget, "utf8"), reportCsv);

  const blobTarget = path.join(tempDir, "saved-blob.csv");
  const blob = await run(`return await browser.download("#blobDownloadButton", ${JSON.stringify(blobTarget)});`);
  assert.equal(blob.path, blobTarget);
  assert.equal(blob.filename, "blob-report.csv");
  assert.equal(fs.readFileSync(blobTarget, "utf8"), "blob,fixture\n3,4\n");

  const waitTarget = path.join(tempDir, "waited-report.csv");
  const waited = await run(`
    await browser.click("#downloadLink");
    return await browser.wait({ download: ${JSON.stringify(waitTarget)} });
  `);
  assert.equal(waited.path, waitTarget);
  assert.equal(fs.readFileSync(waitTarget, "utf8"), reportCsv);

  const automatic = await run("return await browser.download(\"#downloadLink\");");
  strayFiles.push(automatic.path);
  assert.equal(fs.readFileSync(automatic.path, "utf8"), reportCsv);
  assert.equal(await run("return await browser.get(\"title\");"), "Browser MCP Agent Fixture");
});

test("manages cookies and web storage", async () => {
  await open("/agent");

  const cookies = await run(`
    await browser.cookies("clear");
    await browser.cookies("set", "agent-cookie", "cookie-value");
    await browser.cookies("set", "agent-http", "http-value", { httpOnly: true, path: "/" });
    await browser.click("#writeStorageButton");
    const listed = (await browser.cookies("get")).cookies;
    const visible = document.cookie;
    await browser.cookies("clear");
    return { listed, visible, afterClear: (await browser.cookies("get")).cookies, visibleAfterClear: document.cookie };
  `);
  const cookieNamed = name => cookies.listed.find(cookie => cookie.name === name);
  assert.equal(cookieNamed("agent-cookie").value, "cookie-value");
  assert.equal(cookieNamed("agent-cookie").httpOnly, false);
  assert.equal(cookieNamed("agent-http").value, "http-value");
  assert.equal(cookieNamed("agent-http").httpOnly, true);
  assert.equal(cookieNamed("fixture-cookie").value, "cookie-value");
  assert.match(cookies.visible, /agent-cookie=cookie-value/);
  assert.doesNotMatch(cookies.visible, /agent-http/);
  assert.deepEqual(cookies.afterClear, []);
  assert.equal(cookies.visibleAfterClear, "");

  const storage = await run(`
    const result = {};
    for (const kind of ["local", "session"]) {
      await browser.storage(kind, "clear");
      await browser.click("#writeStorageButton");
      await browser.storage(kind, "set", "agent-key", kind + "-agent-value");
      const one = await browser.storage(kind, "get", "agent-key");
      const all = await browser.storage(kind, "get");
      await browser.click("#readStorageButton");
      const page = JSON.parse(document.querySelector("#storageResult").textContent)[kind];
      await browser.storage(kind, "clear");
      result[kind] = { one, all, page, afterClear: await browser.storage(kind, "get") };
    }
    return result;
  `);
  for (const kind of ["local", "session"]) {
    const expected = { "agent-key": `${kind}-agent-value`, [`fixture-${kind}`]: `${kind}-value` };
    assert.deepEqual(storage[kind].one, { key: "agent-key", value: `${kind}-agent-value` });
    assert.deepEqual(storage[kind].all, { data: expected });
    assert.deepEqual(storage[kind].page, expected);
    assert.deepEqual(storage[kind].afterClear, { data: {} });
  }
});

// This test replaces the system clipboard of the logged-in user, so it only runs when asked for.
test("reads, writes, copies, and pastes the system clipboard and restores the user's text", {
  skip: !process.env.BROWSER_MCP_TEST_CLIPBOARD && "set BROWSER_MCP_TEST_CLIPBOARD=1 to run; it writes to the system clipboard"
}, async t => {
  await open("/agent");

  const original = await run("return (await browser.clipboard(\"read\")).text;");
  if (!original) {
    t.skip("The system clipboard holds no text (it is empty or holds an image or files); writing to it would destroy the user's content.");
    return;
  }

  try {
    const clipboard = await run(`
      await browser.clipboard("write", "agent clipboard text");
      const written = (await browser.clipboard("read")).text;
      await browser.focus("#pasteInput");
      await browser.clipboard("paste");
      await browser.sleep(200);
      const pasted = readState();
      await browser.fill("#textInput", "copied from page");
      await browser.press("Control+a");
      await browser.clipboard("copy");
      await browser.sleep(200);
      const copied = (await browser.clipboard("read")).text;
      await browser.click("#copyButton");
      await browser.wait({ fn: "document.querySelector('#clipboardResult').textContent === 'copied'" });
      const fromPage = (await browser.clipboard("read")).text;
      return { written, pastedValue: pasted.inputs.paste, pastedEvent: pasted.pasted, copied, fromPage };
    `);
    assert.deepEqual(clipboard, {
      written: "agent clipboard text",
      pastedValue: "agent clipboard text",
      pastedEvent: "agent clipboard text",
      copied: "copied from page",
      fromPage: "fixture clipboard text"
    });
  } finally {
    // The page writes through navigator.clipboard asynchronously; the pause lets a pending write land before the restore.
    await run(`await browser.sleep(300); await browser.clipboard("write", ${JSON.stringify(original)});`);
  }
});

test("navigates history with pushstate, back, forward, and reload, and reads pages", async () => {
  await open("/agent");

  const sameDocument = await run(`
    const pushed = await browser.pushstate("/agent?view=helper");
    const search = location.search;
    const back = await browser.back();
    const afterBack = location.search;
    const forward = await browser.forward();
    await browser.click("#hashLink");
    return { pushed, search, back, afterBack, forward, afterForward: location.search, hash: location.hash, url: await browser.get("url") };
  `);
  assert.deepEqual(sameDocument.pushed, { url: `${agentUrl}?view=helper` });
  assert.equal(sameDocument.search, "?view=helper");
  assert.equal(sameDocument.back.url, agentUrl);
  assert.equal(sameDocument.afterBack, "");
  assert.equal(sameDocument.forward.url, `${agentUrl}?view=helper`);
  assert.equal(sameDocument.afterForward, "?view=helper");
  assert.equal(sameDocument.hash, "#hash-target");
  assert.equal(sameDocument.url, `${agentUrl}?view=helper#hash-target`);

  await open("/page-a");
  await run("await browser.click(\"#otherPage\");");
  assert.equal(await run("return await browser.get(\"title\");"), "Page B");

  const back = await run("return await browser.back();");
  assert.deepEqual(back, { ok: true, url: `${origin}/page-a`, navigated: true });
  assert.equal(await run("return await browser.get(\"title\");"), "Page A");

  const forward = await run("return await browser.forward();");
  assert.deepEqual(forward, { ok: true, url: `${origin}/page-b`, navigated: true });

  const reloaded = await run("document.body.dataset.marker = \"stale\"; return await browser.reload();");
  assert.deepEqual(reloaded, { ok: true, url: `${origin}/page-b`, navigated: true });
  assert.deepEqual(
    await run("return { title: document.title, marker: document.body.dataset.marker ?? null };"),
    { title: "Page B", marker: null }
  );

  await open("/agent");
  const read = await run(`
    return {
      page: await browser.read(),
      outline: await browser.read({ outline: true }),
      filtered: await browser.read({ filter: "Downloads" }),
      raw: await browser.read({ raw: true })
    };
  `);
  assert.equal(read.page.url, agentUrl);
  assert.equal(read.page.title, "Browser MCP Agent Fixture");
  assert.match(read.page.content, /^# Browser MCP Agent Fixture$/m);
  assert.match(read.page.content, /^## Pointer$/m);
  assert.match(read.page.content, /Download report/);
  assert.doesNotMatch(read.page.content, /<h2|getAgentState/);
  assert.match(read.outline.content, /Pointer/);
  assert.match(read.outline.content, /Frames/);
  assert.doesNotMatch(read.outline.content, /Download report/);
  assert.match(read.filtered.content, /Download report/);
  assert.doesNotMatch(read.filtered.content, /Scrollable content/);
  assert.match(read.raw.content, /<title>Browser MCP Agent Fixture<\/title>/);

  const readUrl = await run(`return await browser.read("${origin}/page-a");`);
  assert.equal(readUrl.url, `${origin}/page-a`);
  assert.equal(readUrl.title, "Page A");
  assert.match(readUrl.content, /^# Page A$/m);
});

test("records, mocks, blocks, and exports network traffic", async () => {
  await open("/agent");

  const recorded = await run(`
    await browser.network("requests", { clear: true });
    await browser.click("#fetchButton");
    await browser.wait({ text: '200:{"real":true}' });
    await (await fetch("/api/echo", { method: "POST", body: "payload" })).text();
    await browser.sleep(300);
    const posts = (await browser.network("requests", { method: "POST" })).requests;
    return {
      api: (await browser.network("requests", { filter: "/api/" })).requests,
      data: (await browser.network("requests", { filter: "/api/data" })).requests,
      posts,
      ok: (await browser.network("requests", { filter: "/api/", status: "2xx" })).requests,
      exact: (await browser.network("requests", { filter: "/api/", status: 200 })).requests,
      missing: (await browser.network("requests", { filter: "/api/", status: 404 })).requests,
      fetches: (await browser.network("requests", { filter: "/api/", type: "fetch" })).requests,
      documents: (await browser.network("requests", { filter: "/api/", type: "document" })).requests,
      detail: await browser.network("request", posts[0].id),
      afterClear: [(await browser.network("requests", { clear: true })).requests.length, (await browser.network("requests")).requests.length]
    };
  `);
  assert.equal(recorded.api.length, 2);
  assert.equal(recorded.data.length, 1);
  assert.equal(recorded.data[0].method, "GET");
  assert.equal(recorded.data[0].status, 200);
  assert.equal(recorded.data[0].url, `${origin}/api/data`);
  assert.equal(recorded.posts.length, 1);
  assert.equal(recorded.posts[0].url, `${origin}/api/echo`);
  assert.equal(recorded.ok.length, 2);
  assert.equal(recorded.exact.length, 2);
  assert.equal(recorded.missing.length, 0);
  assert.equal(recorded.fetches.length, 2);
  assert.equal(recorded.documents.length, 0);
  assert.equal(recorded.detail.request.postData, "payload");
  assert.match(recorded.detail.body.text, /"ok":true/);
  assert.ok(recorded.afterClear[0] >= 2);
  assert.equal(recorded.afterClear[1], 0);

  const partial = await run(`
    await (await fetch("/api/data")).text();
    await (await fetch("/api/echo")).text();
    await browser.sleep(300);
    const dropped = (await browser.network("requests", { filter: "/api/echo", clear: true })).requests.length;
    return { dropped, rest: (await browser.network("requests", { filter: "/api/" })).requests.map(item => item.url) };
  `);
  assert.deepEqual(partial, { dropped: 1, rest: [`${origin}/api/data`] });

  await expectError(
    "await browser.network(\"route\", \"/api/data\", { body: \"mock\", headers: { \"Bad Header\": \"value\" } });",
    "network route header 'Bad Header' is not a valid HTTP header name or value."
  );

  const mocked = await run(`
    const routed = await browser.network("route", "/api/data", {
      body: JSON.stringify({ mocked: true }),
      status: 201,
      headers: { "X-Mock": "yes" }
    });
    const response = await fetch("/api/data");
    const direct = { status: response.status, header: response.headers.get("x-mock"), body: await response.json() };
    await browser.click("#fetchButton");
    await browser.wait({ text: '201:{"mocked":true}' });
    const unrouted = await browser.network("unroute", "/api/data");
    return { routed, direct, unrouted, real: await (await fetch("/api/data")).json() };
  `);
  assert.deepEqual(mocked.routed, { routed: "/api/data", action: "mock" });
  assert.deepEqual(mocked.direct, { status: 201, header: "yes", body: { mocked: true } });
  assert.deepEqual(mocked.unrouted, { unrouted: "/api/data" });
  assert.deepEqual(mocked.real, { real: true });

  const aborted = await run(`
    const routed = await browser.network("route", "*/api/data", { abort: true });
    const failed = await fetch("/api/data").then(() => false, () => true);
    await browser.click("#fetchButton");
    await browser.wait({ text: "error:" });
    const other = (await fetch("/api/echo", { method: "POST", body: "still works" })).status;
    return { routed, failed, other, unrouted: await browser.network("unroute") };
  `);
  assert.deepEqual(aborted.routed, { routed: "*/api/data", action: "abort" });
  assert.equal(aborted.failed, true);
  assert.equal(aborted.other, 200);
  assert.deepEqual(aborted.unrouted, { unrouted: "all" });

  const crossPost = await run(`
    await browser.network("route", "/api/echo", { body: JSON.stringify({ mock: "cross" }) });
    await browser.click("#crossPostButton");
    await browser.wait({ text: '200:{"mock":"cross"}' });
    const mockedText = document.querySelector("#crossPostResult").textContent;
    await browser.network("unroute");
    await browser.click("#crossPostButton");
    await browser.wait({ text: '"body":"cross payload"' });
    return { mockedText, realText: document.querySelector("#crossPostResult").textContent };
  `);
  assert.equal(crossPost.mockedText, "200:{\"mock\":\"cross\"}");
  assert.deepEqual(JSON.parse(crossPost.realText.slice(4)), { ok: true, method: "POST", body: "cross payload" });
  assert.equal(await run("return await browser.get(\"title\");"), "Browser MCP Agent Fixture");

  const harFile = path.join(tempDir, "capture.har");
  const har = await run(`
    await browser.network("har", "start");
    await browser.click("#fetchButton");
    await browser.wait({ text: '200:{"real":true}' });
    await browser.sleep(300);
    return await browser.network("har", "stop", ${JSON.stringify(harFile)});
  `);
  assert.equal(har.path, harFile);

  const { log } = JSON.parse(fs.readFileSync(harFile, "utf8"));
  assert.equal(log.version, "1.2");
  assert.equal(typeof log.creator.name, "string");
  assert.equal(typeof log.creator.version, "string");
  assert.equal(log.entries.length, har.requestCount);

  const entry = log.entries.find(item => item.request.url === `${origin}/api/data`);
  assert.ok(entry, JSON.stringify(log.entries.map(item => item.request.url)));
  assert.ok(!Number.isNaN(Date.parse(entry.startedDateTime)));
  assert.equal(typeof entry.time, "number");
  assert.equal(entry.request.method, "GET");
  assert.ok(Array.isArray(entry.request.headers));
  assert.ok(Array.isArray(entry.request.queryString));
  assert.equal(entry.response.status, 200);
  assert.ok(Array.isArray(entry.response.headers));
  assert.match(entry.response.content.text, /"real":true/);
  assert.equal(typeof entry.cache, "object");
  assert.equal(typeof entry.timings.wait, "number");
});

test("applies viewport, device, geolocation, offline, headers, credentials, and media settings", async () => {
  await open("/agent");

  const viewport = await run(`
    await browser.set("viewport", 500, 700);
    await browser.sleep(150);
    const custom = { width: innerWidth, height: innerHeight };
    await browser.set("device", "mobile");
    await browser.sleep(150);
    const device = { width: innerWidth, userAgent: navigator.userAgent };
    await browser.setEmulation("none");
    await browser.sleep(150);
    return { custom, device, restored: innerWidth };
  `);
  assert.deepEqual(viewport.custom, { width: 500, height: 700 });
  assert.ok(viewport.device.width < 500, `width=${viewport.device.width}`);
  assert.match(viewport.device.userAgent, /Mobile/);
  assert.ok(viewport.restored > 500, `width=${viewport.restored}`);

  const network = await run(`
    await browser.set("geo", 48.8584, 2.2945);
    const position = await new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(
      ({ coords }) => resolve({ latitude: coords.latitude, longitude: coords.longitude }),
      error => reject(new Error(error.message)),
      { timeout: 4000 }
    ));

    await browser.set("offline", true);
    const offline = await fetch("/api/data").then(() => "reachable", () => "failed");
    await browser.set("offline", false);
    const online = await (await fetch("/api/data")).json();

    await browser.set("headers", { "X-Agent-Test": "header-value" });
    const withHeader = (await (await fetch("/headers")).json()).headers["x-agent-test"];
    await browser.set("headers", {});
    const withoutHeader = (await (await fetch("/headers")).json()).headers["x-agent-test"] ?? null;

    const anonymous = (await fetch("/basic")).status;
    await browser.set("credentials", "${basicCredentials.username}", "${basicCredentials.password}");
    const response = await fetch("/basic");
    return { position, offline, online, withHeader, withoutHeader, anonymous, status: response.status, body: await response.json() };
  `);
  assert.deepEqual(network.position, { latitude: 48.8584, longitude: 2.2945 });
  assert.equal(network.offline, "failed");
  assert.deepEqual(network.online, { real: true });
  assert.equal(network.withHeader, "header-value");
  assert.equal(network.withoutHeader, null);
  assert.equal(network.anonymous, 401);
  assert.equal(network.status, 200);
  assert.deepEqual(network.body, { authorized: true, user: basicCredentials.username });

  const media = await run(`
    const read = () => ({
      dark: matchMedia("(prefers-color-scheme: dark)").matches,
      light: matchMedia("(prefers-color-scheme: light)").matches,
      reduced: matchMedia("(prefers-reduced-motion: reduce)").matches
    });
    await browser.set("media", { colorScheme: "dark", reducedMotion: true });
    const dark = read();
    await browser.set("media", { colorScheme: "light", reducedMotion: false });
    const light = read();
    await browser.setColorScheme("default");
    return { dark, light };
  `);
  assert.deepEqual(media.dark, { dark: true, light: false, reduced: true });
  assert.deepEqual(media.light, { dark: false, light: true, reduced: false });
});

test("captures console errors, uncaught exceptions, rejections, and failed resources", async () => {
  await run("await browser.errors({ clear: true });");
  await open("/errors");

  const captured = await run(`
    await browser.sleep(400);
    const logs = await browser.consoleLogs();
    const errors = await browser.errors();
    await browser.errors({ clear: true });
    return { logs, errors: errors.errors, afterClear: (await browser.errors()).errors };
  `);
  const logs = JSON.stringify(captured.logs, null, 2);
  assert.ok(captured.logs.some(entry => entry.level === "error" && entry.type === "console" && entry.text.includes("fixture console error")), logs);
  assert.ok(captured.logs.some(entry => entry.level === "error" && entry.type === "exception" && /^Uncaught Error: fixture uncaught exception/.test(entry.text)), logs);
  assert.ok(captured.logs.some(entry => entry.type === "exception" && /^Uncaught \(in promise\) Error: fixture unhandled rejection/.test(entry.text)), logs);
  assert.ok(captured.logs.some(entry => entry.level === "error" && /404/.test(entry.text) && `${entry.text} ${entry.source}`.includes("/missing.png")), logs);
  for (const entry of captured.logs) {
    assert.ok(!Number.isNaN(Date.parse(entry.timestamp)), logs);
    assert.ok(["debug", "log", "info", "warn", "error"].includes(entry.level), logs);
    assert.ok(["console", "exception", "browser"].includes(entry.type), logs);
  }

  const errors = JSON.stringify(captured.errors, null, 2);
  assert.equal(captured.errors.length, 2, errors);
  for (const message of ["fixture uncaught exception", "fixture unhandled rejection"]) {
    const error = captured.errors.find(item => item.text.includes(message));
    assert.ok(error, errors);
    assert.equal(error.url, `${origin}/errors`, errors);
    assert.ok(Number.isInteger(error.line) && error.line > 0, errors);
    assert.ok(Number.isInteger(error.column) && error.column > 0, errors);
    assert.ok(error.stack.includes(message), errors);
  }
  assert.deepEqual(captured.afterClear, []);

  await open("/errors");
  const afterNoise = await run(`
    await browser.sleep(400);
    for (let index = 0; index < 300; index++) {
      console.log("noise " + index);
    }

    await browser.sleep(200);
    return (await browser.errors({ clear: true })).errors.length;
  `);
  assert.equal(afterNoise, 2);

  const afterStorm = await run(`
    for (let index = 0; index < 260; index++) {
      setTimeout(() => {
        throw new Error("storm " + index);
      }, 0);
    }

    await browser.sleep(500);
    console.error("after the storm");
    await browser.sleep(200);
    const logs = await browser.consoleLogs();
    await browser.errors({ clear: true });
    return logs.some(entry => entry.text.includes("after the storm"));
  `);
  assert.equal(afterStorm, true);
});

test("highlights elements, opens DevTools, and reports sessions", async () => {
  await open("/agent");

  const highlight = await run(`
    const button = document.querySelector("#clickButton");
    const read = () => ({ style: getComputedStyle(button).outlineStyle, color: getComputedStyle(button).outlineColor, inline: button.style.outline });
    const before = read();
    await browser.highlight("#clickButton");
    const during = read();
    await browser.sleep(3400);
    return { before, during, after: read() };
  `, 12000);
  assert.equal(highlight.during.style, "solid");
  assert.equal(highlight.during.color, "rgb(255, 0, 0)");
  assert.notEqual(highlight.before.inline, highlight.during.inline);
  assert.deepEqual(highlight.after, highlight.before);

  const sessions = await run("return { current: await browser.session(), list: await browser.session(\"list\") };");
  assert.equal(sessions.current.session_id, agentSessionId);
  assert.equal(sessions.current.url, agentUrl);
  assert.ok(sessions.list.sessions.some(session => session.session_id === agentSessionId), JSON.stringify(sessions.list));

  const inspectSessionId = await startBrowserSession(`${origin}/page-a`);
  try {
    const inspected = await runJson(inspectSessionId, "await browser.inspect(); await browser.sleep(800); return await browser.get(\"title\");");
    assert.equal(inspected.result, "Page A");
    await runJson(inspectSessionId, "await browser.click(\"#otherPage\");");
    assert.equal((await runJson(inspectSessionId, "return await browser.get(\"title\");")).result, "Page B");
  } finally {
    await callTool("browser_toggle_session", { action: "stop", session_id: inspectSessionId });
  }
});

test("saves, lists, shows, loads, renames, and clears encrypted state", async () => {
  await open("/agent");

  const saved = await run(`
    await browser.cookies("clear");
    await browser.cookies("set", "state-cookie", "saved-cookie-value");
    await browser.storage("local", "set", "state-key", "saved-local-value");
    const save = await browser.state("save", "agent-state");
    const list = await browser.state("list");
    const show = await browser.state("show", "agent-state");
    await browser.cookies("clear");
    await browser.storage("local", "clear");
    return { save, list, show, cookie: document.cookie, local: localStorage.getItem("state-key") };
  `);
  const shown = JSON.stringify(saved.show);
  assert.ok(saved.list.states.some(state => state.name === "agent-state"), JSON.stringify(saved.list));
  assert.ok(shown.includes("state-cookie") && shown.includes("state-key"), shown);
  assert.ok(!JSON.stringify(saved).includes("saved-cookie-value"));
  assert.ok(!JSON.stringify(saved).includes("saved-local-value"));
  assert.equal(saved.cookie, "");
  assert.equal(saved.local, null);

  await run("await browser.state(\"load\", \"agent-state\");", 20000);
  assert.deepEqual(
    await run("return { url: location.href, cookie: document.cookie, local: localStorage.getItem(\"state-key\") };"),
    { url: agentUrl, cookie: "state-cookie=saved-cookie-value", local: "saved-local-value" }
  );

  const renamed = await run(`
    await browser.state("rename", "agent-state", "agent-state-renamed");
    const names = (await browser.state("list")).states.map(state => state.name);
    await browser.state("clean", 30);
    const afterClean = (await browser.state("list")).states.map(state => state.name);
    await browser.state("clear", "agent-state-renamed");
    return { names, afterClean, afterClear: (await browser.state("list")).states.map(state => state.name) };
  `);
  assert.ok(renamed.names.includes("agent-state-renamed") && !renamed.names.includes("agent-state"), JSON.stringify(renamed.names));
  assert.ok(renamed.afterClean.includes("agent-state-renamed"), JSON.stringify(renamed.afterClean));
  assert.ok(!renamed.afterClear.includes("agent-state-renamed"), JSON.stringify(renamed.afterClear));

  await expectError("await browser.state(\"load\", \"agent-state-renamed\");", /agent-state-renamed/);
  await expectError("await browser.state(\"save\", \"../escape\");", /invalid/i);
  await run("await browser.cookies(\"clear\"); await browser.storage(\"local\", \"clear\");");
});

test("saves auth profiles without exposing the password and logs in", async () => {
  await open("/agent");
  const { username, password } = loginCredentials;
  const outputs = [];
  const runAuth = async (code, timeoutMs) => {
    const result = await callTool("browser_run_actions", { session_id: agentSessionId, code, timeout_ms: timeoutMs });
    outputs.push(result.content[0].text);
    assert.equal(result.isError, undefined, result.content[0].text);
    return JSON.parse(result.content[0].text).result;
  };

  const profiles = await runAuth(`
    await browser.cookies("clear");
    const save = await browser.auth("save", "fixture-login", { url: "${origin}/login", username: "${username}", password: "${password}" });
    await browser.auth("save", "fixture-wrong", { url: "${origin}/login", username: "${username}", password: "not-the-password" });
    return { save, list: await browser.auth("list"), show: await browser.auth("show", "fixture-login") };
  `);
  assert.ok(JSON.stringify(profiles.list).includes("fixture-login"), JSON.stringify(profiles.list));
  assert.ok(JSON.stringify(profiles.list).includes("fixture-wrong"), JSON.stringify(profiles.list));
  assert.ok(JSON.stringify(profiles.show).includes(username), JSON.stringify(profiles.show));
  assert.ok(JSON.stringify(profiles.show).includes(`${origin}/login`), JSON.stringify(profiles.show));

  await runAuth("return await browser.auth(\"login\", \"fixture-wrong\");", 20000);
  assert.deepEqual(
    await runAuth("return { path: location.pathname, error: document.querySelector(\"#loginError\").textContent, cookie: document.cookie };"),
    { path: "/login", error: "Invalid credentials", cookie: "" }
  );

  await runAuth("return await browser.auth(\"login\", \"fixture-login\");", 20000);
  assert.deepEqual(
    await runAuth("return { url: await browser.get(\"url\"), status: document.querySelector(\"#sessionStatus\").textContent, cookie: document.cookie };"),
    { url: `${origin}/welcome`, status: "signed in", cookie: "session=ok" }
  );

  const special = "fixture pw&1+\"ç'<";
  const basic = Buffer.from(`${username}:${special}`).toString("base64");
  const harFile = path.join(tempDir, "login.har");
  await runAuth(`
    await browser.auth("save", "fixture-special", { url: "${origin}/login", username: "${username}", password: ${JSON.stringify(special)} });
    await browser.network("requests", { clear: true });
    return await browser.network("har", "start");
  `);
  await runAuth("return await browser.auth(\"login\", \"fixture-special\");", 20000);

  const echoed = await runAuth(`
    const secret = ${JSON.stringify(special)};
    const holder = document.createElement("p");
    holder.title = secret;
    holder.textContent = secret;
    await (await fetch("/api/echo", {
      method: "POST",
      headers: { Authorization: "Basic ${basic}", "X-Secret": encodeURIComponent(secret) },
      body: JSON.stringify({ secret })
    })).text();

    return {
      html: holder.outerHTML,
      nested: JSON.stringify({ body: JSON.stringify({ secret }) }),
      query: "?p=" + encodeURIComponent(secret),
      twice: "?next=" + encodeURIComponent("/x?p=" + encodeURIComponent(secret)),
      latin1: "p=" + escape(secret),
      php: "value='" + secret.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&#039;").replace(/</g, "&lt;") + "'",
      basic: "Basic ${basic}",
      btoa: "Basic " + btoa("${username}:" + secret),
      flags: [true, 1, null]
    };
  `);
  assert.deepEqual(echoed, {
    html: "<p title=\"[redacted]\">[redacted]</p>",
    nested: "{\"body\":\"{\\\"secret\\\":\\\"[redacted]\\\"}\"}",
    query: "?p=[redacted]",
    twice: "?next=%2Fx%3Fp%3D[redacted]",
    latin1: "p=[redacted]",
    php: "value='[redacted]'",
    basic: "Basic [redacted]",
    btoa: "Basic [redacted]",
    flags: [true, 1, null]
  });

  const recorded = await runAuth(`
    const [post] = (await browser.network("requests", { method: "POST", filter: "/login" })).requests;
    const detail = await browser.network("request", post.id);
    await browser.network("har", "stop", ${JSON.stringify(harFile)});
    await browser.auth("delete", "fixture-special");
    return { postData: detail.request.postData, inspected: await browser.inspectNetworkRequest(post.id), logs: await browser.networkLogs() };
  `);
  assert.equal(recorded.postData, `username=${username}&password=[redacted]`);

  const harText = fs.readFileSync(harFile, "utf8");
  assert.ok(JSON.parse(harText).log.entries.some(entry => entry.request.url.endsWith("/api/echo")), harText);

  const specialForms = [
    special,
    encodeURIComponent(special),
    new URLSearchParams({ s: special }).toString().slice(2),
    JSON.stringify(special).slice(1, -1),
    "pw&amp;1",
    basic
  ];
  for (const text of [...outputs, harText]) {
    assert.ok(specialForms.every(form => !text.includes(form)), text);
  }

  const legacy = "fixture€pw–";
  const escapeHtml = text => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&#039;").replace(/</g, "&lt;");
  await runAuth(`return await browser.auth("save", "fixture-legacy", { url: "${origin}/login", username: "${username}", password: "${legacy}" });`);
  await runAuth("return await browser.auth(\"login\", \"fixture-legacy\");", 20000);
  await runAuth("return await browser.auth(\"delete\", \"fixture-legacy\");");

  const spaced = " fixture  spaced|pw ";
  await runAuth(`return await browser.auth("save", "fixture-spaced", { url: "${origin}/login", username: "${username}", password: "${spaced}" });`);
  await runAuth("return await browser.auth(\"login\", \"fixture-spaced\");", 20000);
  await runAuth("return await browser.auth(\"delete\", \"fixture-spaced\");");

  const started = JSON.parse((await callTool("browser_toggle_session", {
    action: "start",
    start_url: `data:text/html,<title>account ${password}</title><script>alert("hello ${password}")</script>`
  })).content[0].text);
  await callTool("browser_run_actions", { session_id: started.session_id, code: "return await browser.setDialog(true);" });
  await callTool("browser_toggle_session", { action: "stop", session_id: started.session_id });
  assert.deepEqual([started.title, started.pendingDialog.message], ["account [redacted]", "hello [redacted]"]);

  const otherSessionId = await startBrowserSession(`${origin}/page-a`);
  try {
    const shared = (await runJson(otherSessionId, `
      document.body.textContent = "x".repeat(10) + "${legacy}";
      document.title = "${spaced}";
      const table = document.createElement("table");
      table.insertRow().insertCell().textContent = "${spaced}";
      document.body.append(table);
      await (await fetch("/api/echo", { method: "POST", body: Uint8Array.from("p=fixture\\u0080pw\\u0096", char => char.charCodeAt(0)) })).text();
      const [post] = (await browser.network("requests", { method: "POST", filter: "/api/echo" })).requests;

      return {
        plain: "${legacy}",
        legacyBody: (await browser.network("request", post.id)).request.postData,
        windows1252: "p=" + escape("fixture\\u0080pw\\u0096"),
        entity: "p=" + encodeURIComponent("fixture&#8364;pw&#8211;"),
        escapedTwice: ${JSON.stringify(`value='${escapeHtml(escapeHtml(special))}'`)},
        spacedTitle: document.title,
        spacedCell: (await browser.read()).content.split("\\n").find(line => line.startsWith("| ")),
        cut: (await browser.read({ maxLength: 15 })).content
      };
    `)).result;
    assert.ok(!shared.cut.includes("fixt") && shared.cut.includes("truncated"), shared.cut);
    assert.deepEqual(
      { ...shared, cut: null },
      { plain: "[redacted]", legacyBody: "p=[redacted]", windows1252: "p=[redacted]", entity: "p=[redacted]", escapedTwice: "value='[redacted]'", spacedTitle: "[redacted]", spacedCell: "| [redacted] |", cut: null }
    );
  } finally {
    await callTool("browser_toggle_session", { action: "stop", session_id: otherSessionId });
  }

  await runAuth(`return await browser.auth("save", "fixture-short", { url: "${origin}/login", username: "${username}", password: "true" });`);
  const shortLogin = await runAuth("return await browser.auth(\"login\", \"fixture-short\");", 20000);
  assert.match(shortLogin.warning, /shorter than 6 characters/);

  await runAuth(`return await browser.auth("save", "fixture-trimmed", { url: "${origin}/login", username: "${username}", password: "abcd  " });`);
  assert.match((await runAuth("return await browser.auth(\"login\", \"fixture-trimmed\");", 20000)).warning, /trimmed and collapsed/);
  await runAuth("return await browser.auth(\"delete\", \"fixture-trimmed\");");

  assert.deepEqual(
    await runAuth("await browser.auth(\"delete\", \"fixture-short\"); return { flags: [true, \"a true story\"] };"),
    { flags: [true, "a true story"] }
  );

  const deleted = await runAuth(`
    await browser.auth("delete", "fixture-login");
    await browser.auth("delete", "fixture-wrong");
    await browser.cookies("clear");
    return await browser.auth("list");
  `);
  assert.ok(!JSON.stringify(deleted).includes("fixture-login"), JSON.stringify(deleted));
  assert.ok(outputs.every(text => !text.includes(password) && !text.includes("not-the-password")));

  await expectError("await browser.auth(\"login\", \"fixture-login\");", /fixture-login/);
  await expectError(
    `await browser.auth("save", "bad name!", { url: "${origin}/login", username: "${username}", password: "${password}" });`,
    /invalid/i
  );
});

test("resolves dialogs opened while a page loads or after the script returns", async () => {
  const loading = await run(`return await browser.navigate("${origin}/alert-on-load");`);
  assert.equal(loading.pendingDialog.message, "fixture load alert");
  assert.equal((await run("return await browser.dismissDialog();")).action, "dismiss");
  assert.equal(await run("return document.querySelector(\"#status\").textContent;"), "after");

  const late = await runJson(agentSessionId, "await browser.wait({ fn: \"(setTimeout(() => alert('late alert'), 100), true)\" }); return \"scheduled\";");
  assert.equal(late.result, "scheduled");
  assert.equal(late.pendingDialog.message, "late alert");
  assert.equal((await run("return await browser.setDialog(true);")).action, "set");

  const started = JSON.parse((await callTool("browser_toggle_session", { action: "start", start_url: `${origin}/alert-on-load` })).content[0].text);
  const sessionId = started.session_id;
  assert.equal(started.pendingDialog.message, "fixture load alert");
  assert.equal((await runJson(sessionId, "return await browser.setDialog(true);")).result.dialog.message, "fixture load alert");
  assert.equal((await runJson(sessionId, "return document.querySelector(\"#status\").textContent;")).result, "after");
  await callTool("browser_toggle_session", { action: "stop", session_id: sessionId });

  const imported = JSON.parse((await callTool("browser_import_session", {
    session: { url: `${origin}/alert-on-load`, localStorage: { imported: "yes" } }
  })).content[0].text);
  assert.equal(imported.action, "imported");
  assert.equal((await runJson(imported.session_id, "return await browser.setDialog(true);")).result.dialog.message, "fixture load alert");
  assert.equal((await runJson(imported.session_id, "return localStorage.getItem(\"imported\");")).result, "yes");
  await callTool("browser_toggle_session", { action: "stop", session_id: imported.session_id });

  const sessionCount = async () => JSON.parse((await callTool("browser_get_context", {})).content[0].text).sessions.length;
  const sessionsBefore = await sessionCount();
  const looping = JSON.parse((await callTool("browser_toggle_session", { action: "start", start_url: `${origin}/dialog-loop` })).content[0].text);
  assert.equal(looping.pendingDialog.message, "fixture loop prompt");
  assert.equal(JSON.parse((await callTool("browser_toggle_session", { action: "stop", session_id: looping.session_id })).content[0].text).action, "stopped");
  assert.equal(await run("return 1;"), 1);

  const refused = await callTool("browser_import_session", { session: { url: `${origin}/dialog-loop` } });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /kept opening JavaScript dialogs/);
  assert.equal(await run("return 1;"), 1);
  assert.equal(await sessionCount(), sessionsBefore);
});

test("recovers a page stuck in a loop and ends a session closed by its page", async () => {
  await open("/agent");

  const stuck = await runJson(agentSessionId, "while (true) {}", 1000);
  assert.equal(stuck.result.timedOut, true);
  assert.equal(stuck.result.recovered, true);
  assert.equal(await run("return await browser.get(\"title\");"), "Browser MCP Agent Fixture");

  const sessionId = await startBrowserSession(`${origin}/page-a`);
  const closed = await callTool("browser_run_actions", { session_id: sessionId, code: "window.close(); await browser.sleep(300);", timeout_ms: 5000 });
  assert.equal(closed.isError, true, closed.content[0].text);
  assert.match(closed.content[0].text, /The browser session was closed while the action was running/);

  const afterClose = await callTool("browser_run_actions", { session_id: sessionId, code: "return 1;" });
  assert.match(afterClose.content[0].text, /Browser session not found/);
  assert.equal(await run("return await browser.get(\"title\");"), "Browser MCP Agent Fixture");
});

test("rejects invalid helper arguments", async () => {
  await open("/agent");

  const invalid = [
    ["browser.navigate(\"javascript:document.title = 'ran'\")", "browser.navigate does not run javascript: URLs."],
    ["browser.set(\"offline\", \"false\")", "requires true or false"],
    ["browser.set(\"headers\", \"X-A: b\")", "requires an object of header names and values"],
    ["browser.set(\"media\", { colorScheme: \"sepia\" })", "Unknown colorScheme 'sepia'"],
    ["browser.set(\"geo\", \"a\", \"b\")", "requires two numbers"],
    ["browser.storage(\"local\", \"set\", \"key\", { a: 1 })", "requires a string key"],
    ["browser.storage(\"local\", \"set\")", "requires a string key"],
    ["browser.cookies(\"set\", \"name\", { a: 1 })", "requires a name and a string, number, or boolean value"],
    ["browser.wait(-5)", "requires a number of milliseconds that is zero or more"],
    ["browser.state(\"clean\", -1)", "requires a number of days that is zero or more"],
    ["browser.state(\"clean\", null)", "requires a number of days that is zero or more"],
    ["browser.network(\"route\", \"*/x\", { headers: \"X-A: b\" })", "headers must be an object"],
    ["browser.leftClick(5000, 5000)", "No element at (5000, 5000)"],
    ["browser.hover(-5, 10)", "No element at (-5, 10)"],
    ["browser.drag(\"#dragSource\", NaN, 100)", "must be two finite numbers"],
    ["browser.drag(\"#dragSource\", 300)", "must be two finite numbers"],
    ["browser.state(\"save\")", "Invalid state name"],
    [`browser.auth("save", 7, { url: "${origin}/login", username: "ada", password: "fake-pw-123" })`, "Invalid auth name"],
    ["browser.auth(\"save\", \"bad-url\", { url: \"not a url\", username: \"ada\", password: \"fake-pw-123\" })", "requires an absolute URL"]
  ];
  for (const [call, message] of invalid) {
    await expectError(`await ${call};`, message);
  }

  assert.equal(await run("return await browser.get(\"title\");"), "Browser MCP Agent Fixture");
});

test("holds gated actions until they are confirmed or denied", async () => {
  await disconnectHost();
  await connectHost(confirmPort, ["--confirm-actions", "click"]);

  const blocked = await run("return await browser.click(\"#clickButton\");");
  assert.equal(blocked.confirmationRequired, true);
  assert.equal(blocked.action, "click");
  assert.equal(typeof blocked.confirmationId, "string");
  assert.ok(blocked.confirmationId.length > 0);
  assert.equal(await run("return readState().click.clicks;"), 0);

  const confirmed = await run(`await browser.confirm("${blocked.confirmationId}"); return readState().click;`);
  assert.equal(confirmed.clicks, 1);
  assert.equal(confirmed.trusted, true);
  await expectError(`await browser.confirm("${blocked.confirmationId}");`, "No pending confirmation");

  const second = await run("return await browser.dblclick(\"#clickButton\");");
  assert.equal(second.confirmationRequired, true);
  assert.equal(second.action, "dblclick");
  assert.notEqual(second.confirmationId, blocked.confirmationId);

  const denied = await run(`await browser.deny("${second.confirmationId}"); return readState().click;`);
  assert.equal(denied.clicks, 1);
  assert.equal(denied.dblclicks, 0);
  await expectError(`await browser.confirm("${second.confirmationId}");`, "No pending confirmation");
  await expectError("await browser.deny(\"missing-confirmation\");", "No pending confirmation");

  const ungated = await run("await browser.fill(\"#textInput\", \"not gated\"); return readState().inputs.text;");
  assert.equal(ungated, "not gated");
});

test("holds clicks requested through find", async () => {
  const before = await run("return readState().click.clicks;");
  const blocked = await run("return await browser.find(\"role\", \"button\", \"click\", undefined, { name: \"Click target\", exact: true });");
  const after = await run("return readState().click.clicks;");

  assert.deepEqual(
    { confirmationRequired: blocked.confirmationRequired, clicks: after },
    { confirmationRequired: true, clicks: before },
    JSON.stringify(blocked)
  );
});

async function connectHost(port, extraArgs = []) {
  await removeSentinelContext();
  host = await startMcpHost(port, agentUrl, extraArgs);
  ({ client, transport } = await createMcpClient(host.url));
  ({ callTool, runJson, startBrowserSession } = createToolClient(client));
  agentSessionId = await startBrowserSession(agentUrl);
}

async function disconnectHost() {
  if (!host) {
    return;
  }

  await callTool("browser_toggle_session", { action: "stop", session_id: agentSessionId }).catch(() => {});
  await transport.close().catch(() => {});
  await stopMcpHost(host.child);

  for (let attempt = 0; fs.existsSync(host.dataDir) && attempt < 50; attempt++) {
    try {
      fs.rmSync(host.dataDir, { force: true, recursive: true });
    } catch {
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }

  host = null;
}

async function open(pathname) {
  await runJson(agentSessionId, `await browser.navigate("${origin}${pathname}"); return "ok";`);
}

async function snapshot(options = {}) {
  return (await runJson(agentSessionId, `return browser.snapshot(${JSON.stringify(options)});`)).result;
}

async function run(code, timeoutMs = 10000) {
  return (await runJson(agentSessionId, `${pageHelpers}${code}`, timeoutMs)).result;
}

async function expectError(code, expected = /./, timeoutMs = 10000) {
  const result = await callTool("browser_run_actions", {
    session_id: agentSessionId,
    code: `${pageHelpers}${code}`,
    timeout_ms: timeoutMs
  });
  const text = result.content[0].text;
  assert.equal(result.isError, true, text);

  if (typeof expected === "string") {
    assert.ok(text.includes(expected), text);
  } else {
    assert.match(text, expected);
  }

  return text;
}

function treeLines(snapshotText) {
  return snapshotText.slice(snapshotText.indexOf("\n\n") + 2).split("\n");
}

function refOf(snapshotText, label) {
  const match = new RegExp(`${label} \\[[^\\]]*ref=(e\\d+)`).exec(snapshotText);
  assert.ok(match, `No ref for ${label} in:\n${snapshotText}`);
  return match[1];
}
