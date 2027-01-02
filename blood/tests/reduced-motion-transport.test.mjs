// Blood Web must report `prefers-reduced-motion` to Wasm at startup and on
// every later change, and stop listening once the transport closes.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === "./voice-audio.js" &&
      context.parentURL?.endsWith("/blood/packages/app_web/browser/dictation.js")
    ) {
      return {
        url: "data:text/javascript,export function prepareVoiceAudio() { throw new Error('unused'); }",
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { transport } = await import("../packages/app_web/browser/transport.js");

const REDUCED = "(prefers-reduced-motion: reduce)";

function target(extra = {}) {
  return Object.assign(new EventTarget(), extra);
}

function installBrowserEnv(t, queries) {
  const element = () =>
    target({ style: {}, append() {}, remove() {}, click() {}, getContext: () => null });
  const surface = Object.assign(element(), {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
    querySelectorAll: () => [],
  });
  const document = target({
    documentElement: {
      lang: "en",
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      hasAttribute: () => false,
    },
    body: element(),
    activeElement: null,
    visibilityState: "visible",
    fonts: target({ load: async () => [] }),
    hasFocus: () => true,
    getElementById: (id) => (id === "surface" ? surface : null),
    querySelector: () => null,
    createElement: element,
  });
  const storage = new Map();
  const window = target({
    devicePixelRatio: 1,
    open: () => null,
    focus() {},
    history: { state: null, back() {}, go() {} },
    crypto: globalThis.crypto,
  });
  const globals = {
    document,
    window,
    localStorage: {
      get length() {
        return storage.size;
      },
      key: (i) => [...storage.keys()][i] ?? null,
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
    matchMedia: (query) => {
      if (!queries.has(query)) queries.set(query, target({ matches: false }));
      return queries.get(query);
    },
    location: { href: "http://127.0.0.1:49152/" },
    fetch: async () => new Response("{}"),
    history: window.history,
    navigator: { languages: ["en-US"] },
    HTMLInputElement: class {},
    HTMLTextAreaElement: class {},
  };
  const saved = new Map();
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  t.after(() => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
}

// Every port call not listed here reports "nothing happened".
function makePort(overrides) {
  const answers = {
    configure: () => true,
    artwork: () => true,
    providerCommands: () => true,
    fileMarks: () => true,
    contract: () => true,
    catalog: () => true,
    releaseDocument: () => true,
    preferred: () => "en",
    shortcutFile: () => '{"version":1,"keybindings":[]}',
    theme: () => null,
    releaseMarker: () => null,
    devicePatch: () => null,
    keybindingsSave: () => null,
    pushEvent: () => null,
    portAction: () => null,
    noticeEffect: () => null,
    historyNext: () => null,
    next: () => null,
    copy: () => null,
    draftChanges: () => [],
    metadataCacheEffects: () => [],
    feedbackEffects: () => [],
    effects: () => [],
    ...overrides,
  };
  return new Proxy(answers, {
    get: (port, key) => (key === "then" ? undefined : (port[key] ?? (() => false))),
  });
}

await test("reduced motion reaches Wasm at startup and on change until close", async (t) => {
  const queries = new Map();
  installBrowserEnv(t, queries);
  queries.set(REDUCED, target({ matches: true }));
  const seen = [];
  let redraws = 0;
  const port = makePort({
    appearance: (dark, wrap, fontSize, coarse, hover, reducedMotion) => {
      seen.push(reducedMotion);
      return true;
    },
  });
  const handle = await transport(port, () => redraws++, {
    version: 17,
    dark: false,
    appearance: () => ({ dark: false, wrap: false, fontSize: 13 }),
    system: target(),
  });
  assert.deepEqual(seen, [true]);

  const media = queries.get(REDUCED);
  const before = redraws;
  media.matches = false;
  media.dispatchEvent(new Event("change"));
  assert.deepEqual(seen, [true, false]);
  assert.equal(redraws, before + 1);

  media.matches = true;
  media.dispatchEvent(new Event("change"));
  assert.deepEqual(seen, [true, false, true]);

  handle.close();
  media.matches = false;
  media.dispatchEvent(new Event("change"));
  assert.deepEqual(seen, [true, false, true]);
});
