import assert from "node:assert/strict";
import test from "node:test";

import {
  captureEditContext,
  createEditMenuState,
  executeEditEffects,
  installEditContextMenu,
} from "../packages/app_web/browser/edit-context-menu.js";

function setupDom(t, options = {}) {
  const doc = Object.assign(new EventTarget(), {
    activeElement: options.activeElement ?? null,
    documentElement: { dataset: { mobilePlatform: options.platform ?? "darwin" } },
    body: {},
    getSelection: () => options.selection ?? null,
    execCommand: options.execCommand,
    queryCommandEnabled: options.queryCommandEnabled,
  });
  const win = {
    open: options.open ?? (() => ({})),
    getComputedStyle: () => ({ userSelect: "text", webkitUserSelect: "text" }),
  };
  const saved = new Map();
  for (const [key, value] of [
    ["document", doc],
    ["window", win],
  ]) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  t.after(() => {
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  return { doc, win };
}

function makeSurface() {
  const target = new EventTarget();
  target.getBoundingClientRect = () => ({ left: 10, top: 20 });
  target.contains = () => true;
  return target;
}

function makeInput(overrides = {}) {
  const events = [];
  const selectionCalls = [];
  const el = {
    tagName: "INPUT",
    type: "text",
    value: "hello world",
    selectionStart: 0,
    selectionEnd: 5,
    selectionDirection: "forward",
    disabled: false,
    readOnly: false,
    isConnected: true,
    getAttribute: () => null,
    focus: () => {},
    setSelectionRange(start, end, dir) {
      selectionCalls.push([start, end, dir]);
      el.selectionStart = start;
      el.selectionEnd = end;
      el.selectionDirection = dir;
    },
    dispatchEvent(ev) {
      events.push(ev);
      return !ev.defaultPrevented;
    },
    closest: () => null,
    events,
    selectionCalls,
    ...overrides,
  };
  return el;
}

await test("respects defaultPrevented set by capture-phase compact.js entity holds", (t) => {
  setupDom(t);
  const surface = makeSurface();
  let opened = 0;
  const port = {
    open() {
      opened += 1;
      return true;
    },
    effects: () => [],
    complete: () => true,
  };
  surface.addEventListener(
    "contextmenu",
    (ev) => {
      ev.preventDefault();
    },
    { capture: true },
  );
  const handle = installEditContextMenu(surface, port, () => {});
  const ev = new Event("contextmenu", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "target", { value: makeInput(), configurable: true });
  Object.assign(ev, { clientX: 25, clientY: 40 });
  surface.dispatchEvent(ev);
  assert.equal(ev.defaultPrevented, true);
  assert.equal(opened, 0);
  handle.close();
});

await test("captures editable snapshot with relative coordinates and retains element key", (t) => {
  const input = makeInput();
  const { doc } = setupDom(t, { activeElement: input });
  input.ownerDocument = doc;
  const surface = makeSurface();
  const state = createEditMenuState();
  const ev = { defaultPrevented: false, target: input, clientX: 40, clientY: 65 };
  const snapshot = captureEditContext(ev, surface, state);
  assert.ok(snapshot);
  assert.equal(snapshot.x, 30);
  assert.equal(snapshot.y, 45);
  assert.equal(snapshot.editable.kind, "input");
  assert.equal(snapshot.editable.value, "hello world");
  assert.equal(snapshot.editable.start, 0);
  assert.equal(snapshot.editable.end, 5);
  assert.equal(snapshot.editable.focused, true);
  assert.equal(state.elements.get(snapshot.editable.key), input);
  assert.equal(snapshot.platform, "darwin");
});

await test("runs ReadClipboard, WriteClipboard, and DispatchPasteEvent lifecycle", async (t) => {
  const writes = [];
  const completions = [];
  const richEvents = [];
  const rich = {
    tagName: "DIV",
    textContent: "before",
    innerHTML: "<p>before</p>",
    isConnected: true,
    getAttribute: (name) => (name === "contenteditable" ? "true" : null),
    contains: () => true,
    dispatchEvent(ev) {
      richEvents.push(ev);
      if (ev.type === "paste") {
        assert.equal(ev.clipboardData.getData("text/plain"), "pasted text");
        ev.preventDefault();
        rich.textContent = "before pasted text";
        rich.innerHTML = "<p>before pasted text</p>";
        return false;
      }
      return true;
    },
  };
  const { doc, win } = setupDom(t, { activeElement: rich });
  rich.ownerDocument = doc;
  const state = createEditMenuState();
  state.generation = 1;
  state.elements.set("rich-1", rich);
  const port = {
    complete(kind, ticket, ok, data) {
      completions.push({ kind, ticket, ok, data });
      return true;
    },
  };
  const pending = executeEditEffects(
    [
      { type: "WriteClipboard", text: "copied" },
      { type: "ReadClipboard", ticket: 11 },
      { type: "DispatchPasteEvent", ticket: 12, key: "rich-1", text: "pasted text" },
    ],
    port,
    state,
    {
      document: doc,
      window: win,
      clipboard: {
        writeText: async (text) => writes.push(text),
        readText: async () => "clip-value",
      },
    },
  );
  await Promise.all(pending);
  assert.deepEqual(writes, ["copied"]);
  assert.equal(richEvents.length, 1);
  const pasteCompletion = completions.find((c) => c.ticket === 12);
  assert.equal(pasteCompletion.kind, 3);
  assert.equal(pasteCompletion.ok, true);
  assert.equal(pasteCompletion.data.value, "before pasted text");
  const readCompletion = completions.find((c) => c.ticket === 11);
  assert.equal(readCompletion.kind, 2);
  assert.equal(readCompletion.ok, true);
  assert.equal(readCompletion.data, "clip-value");
});

await test("isolates handles across menu generations and gates system browser schemes", async (t) => {
  const openedUrls = [];
  const completions = [];
  const { doc, win } = setupDom(t, {
    open: (url) => {
      openedUrls.push(url);
      return {};
    },
  });
  const state = createEditMenuState();
  state.generation = 2;
  let selected = 0;
  state.handles.set("old-handle", {
    generation: 1,
    range: {},
    node: {},
  });
  doc.getSelection = () => ({
    removeAllRanges() {
      selected += 1;
    },
    addRange() {
      selected += 1;
    },
  });
  const port = {
    complete(kind, ticket, ok, data) {
      completions.push({ kind, ticket, ok, data });
      return true;
    },
  };
  await Promise.all(
    executeEditEffects(
      [
        { type: "RestorePageSelection", generation: 1, handle: "old-handle", text: "stale" },
        { type: "OpenInSystemBrowser", ticket: 21, url: "javascript:alert(1)" },
        { type: "OpenInSystemBrowser", ticket: 22, url: "https://example.com/ok" },
        { type: "ShowEmojiPanel", ticket: 23 },
      ],
      port,
      state,
      { document: doc, window: win },
    ),
  );
  assert.equal(selected, 0);
  assert.deepEqual(openedUrls, ["https://example.com/ok"]);
  assert.deepEqual(completions, [
    { kind: 4, ticket: 21, ok: false, data: "Error" },
    { kind: 4, ticket: 22, ok: true, data: "" },
    { kind: 4, ticket: 23, ok: false, data: "Error" },
  ]);
});

await test("does not swallow ordinary keydown events on editable inputs", (t) => {
  setupDom(t);
  const surface = makeSurface();
  let keyListenerCount = 0;
  const origAdd = surface.addEventListener.bind(surface);
  surface.addEventListener = (type, fn, opts) => {
    if (type.startsWith("key")) keyListenerCount += 1;
    return origAdd(type, fn, opts);
  };
  const handle = installEditContextMenu(
    surface,
    { open: () => false, effects: () => [], complete: () => true },
    () => {},
  );
  assert.equal(keyListenerCount, 0);
  handle.close();
});
