// A stand-in browser and Wasm port for tests that load Blood Web's transport.
import { registerHooks } from "node:module";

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

export const { bridge, transport } = await import("../packages/app_web/browser/transport.js");

export function target(extra = {}) {
  return Object.assign(new EventTarget(), extra);
}

/** Installs the globals the transport reads and restores them after test `t`. */
export function installBrowserEnv(
  t,
  { queries = new Map(), dataset = {}, fetchImpl = async () => new Response("{}") } = {},
) {
  const element = (extra = {}) =>
    target({ style: {}, append() {}, remove() {}, click() {}, getContext: () => null, ...extra });
  const surface = element({
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
    querySelectorAll: () => [],
  });
  const document = target({
    documentElement: {
      lang: "en",
      dataset,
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
    createElement: (tag) => element({ tagName: tag.toUpperCase() }),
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
    fetch: fetchImpl,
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

const answers = () => ({
  configure: () => true,
  artwork: () => true,
  providerCommands: () => true,
  fileMarks: () => true,
  contract: () => true,
  catalog: () => true,
  releaseDocument: () => true,
  receive: () => true,
  stageFile: () => true,
  complete: () => true,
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
  deadline: () => 0,
  themeJob: () => 0,
  themeLimit: () => 0,
  serverDocument: () => 0,
  serverLimit: () => 0,
  newsOutput: () => 0,
  shortcuts: () => 0,
  feedbackPending: () => 0,
  speechSetupPending: () => 0,
  fileAction: () => 0,
  fileGrant: () => 0,
  pairControls: () => 0,
  pairDevice: () => 0,
  pairPhoto: () => 0,
  pairAction: () => 0,
  pairVideo: () => 0,
  voiceAudio: () => 0,
  voiceSettings: () => 0,
  voiceCommand: () => 0,
  pushPermission: () => 0,
  splitChange: () => 0,
  terminalFontsRequest: () => 0,
  pictureStamp: () => 0n,
  pictureData: () => "",
  themeExport: () => "",
  serverExport: () => "",
  pairLabel: () => "",
  meta: () => "",
  workspaceSnapshot: () => "",
  sidebarSnapshot: () => "",
  externalUrl: () => "",
});

// Every port call not listed here reports "nothing happened".
export function makePort(overrides = {}) {
  return new Proxy(
    { ...answers(), ...overrides },
    { get: (port, key) => (key === "then" ? undefined : (port[key] ?? (() => false))) },
  );
}
