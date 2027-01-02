import test from "node:test";
import assert from "node:assert/strict";
import {
  installPwaBootRecovery,
  isStaleBuildError,
} from "../packages/app_web/browser/boot-screen.js";

function createHarness(options = {}) {
  const {
    url = "https://app.example/thread/1?host=test#resume",
    electron = false,
    offline = false,
    language = "en-US",
    savedSettings = null,
    storageDenied = false,
    buildVersion = "current",
    onLine = true,
    observeRoot = true,
  } = options;

  let now = 1_000_000;
  let nextTimerId = 1;
  const timers = new Map();
  const setTimer = (fn, ms) => {
    const id = nextTimerId++;
    timers.set(id, { fn, at: now + ms });
    return id;
  };
  const clearTimer = (id) => timers.delete(id);
  const advance = async (ms) => {
    const target = now + ms;
    while (true) {
      let next = null;
      for (const [id, entry] of timers.entries()) {
        if (entry.at <= target && (!next || entry.at < next.at)) {
          next = { id, ...entry };
        }
      }
      if (!next) break;
      timers.delete(next.id);
      now = next.at;
      next.fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    now = target;
  };

  const makeEl = (id, tagName = "DIV") => {
    const attrs = new Map();
    const listeners = new Map();
    return {
      id,
      tagName,
      hidden: id === "poracode-boot" || id === "poracode-boot-retry",
      dataset: {},
      textContent: "",
      firstElementChild: null,
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      click() {
        for (const fn of listeners.get("click") ?? []) fn({});
      },
    };
  };

  const screen = makeEl("poracode-boot");
  const status = makeEl("poracode-boot-status", "SPAN");
  const retry = makeEl("poracode-boot-retry", "BUTTON");
  const root = makeEl("root");

  const winListeners = new Map();
  const docListeners = new Map();
  const dispatch = (map, type, event = {}) => {
    event.type = type;
    event.defaultPrevented = false;
    event.preventDefault = () => {
      event.defaultPrevented = true;
    };
    for (const fn of map.get(type) ?? []) fn(event);
    return event;
  };

  const target = {
    isSecureContext: true,
    poracodeHost: electron,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      return dispatch(winListeners, event.type, event);
    },
  };

  const doc = {
    visibilityState: "visible",
    getElementById(id) {
      return (
        {
          "poracode-boot": screen,
          "poracode-boot-status": status,
          "poracode-boot-retry": retry,
          root,
        }[id] ?? null
      );
    },
    querySelector(sel) {
      if (sel.includes("poracode-build-version")) return { content: buildVersion };
      if (sel.includes("manifest")) return { href: "https://app.example/manifest.webmanifest" };
      return null;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      return dispatch(docListeners, event.type, event);
    },
  };

  const regListeners = new Map();
  let updateCalls = 0;
  const registration = {
    active: null,
    waiting: null,
    installing: null,
    async update() {
      updateCalls += 1;
    },
    addEventListener(type, fn) {
      if (!regListeners.has(type)) regListeners.set(type, []);
      regListeners.get(type).push(fn);
    },
    emit(type) {
      for (const fn of regListeners.get(type) ?? []) fn({});
    },
  };

  let registerCalls = 0;
  let failOnce = offline;
  let registered = !offline;
  const swListeners = new Map();
  const serviceWorker = {
    async getRegistration() {
      return registered ? registration : undefined;
    },
    async register() {
      registerCalls += 1;
      if (failOnce) {
        failOnce = false;
        throw new Error("offline");
      }
      registered = true;
      return registration;
    },
    addEventListener(type, fn) {
      if (!swListeners.has(type)) swListeners.set(type, []);
      swListeners.get(type).push(fn);
    },
    emit(type, event) {
      for (const fn of swListeners.get(type) ?? []) fn(event);
    },
  };

  const replaces = [];
  const replaceStates = [];
  const loc = Object.assign(new URL(url), {
    replace(next) {
      replaces.push(next);
    },
  });
  const hist = {
    state: null,
    replaceState(s, t, u) {
      replaceStates.push(String(u));
    },
  };

  const store = new Map();
  if (savedSettings !== null) store.set("poracode-shared-settings", savedSettings);
  const storage = {
    getItem(k) {
      if (storageDenied) throw new Error("denied");
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      if (storageDenied) throw new Error("denied");
      store.set(k, String(v));
    },
  };

  let observerCb = null;
  class FakeMutationObserver {
    constructor(cb) {
      observerCb = cb;
    }
    observe() {}
  }

  const browserNavigator = { language, onLine, serviceWorker };
  const ctrl = installPwaBootRecovery({
    window: target,
    document: doc,
    navigator: browserNavigator,
    location: loc,
    localStorage: storage,
    sessionStorage: storage,
    history: hist,
    MutationObserver: FakeMutationObserver,
    now: () => now,
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    observeRoot,
  });

  return {
    ctrl,
    target,
    doc,
    browserNavigator,
    registration,
    serviceWorker,
    screen,
    status,
    retry,
    root,
    replaces,
    replaceStates,
    getUpdateCalls: () => updateCalls,
    getRegisterCalls: () => registerCalls,
    mountApp() {
      root.firstElementChild = { tagName: "MAIN" };
      observerCb?.();
    },
    failImport() {
      return dispatch(winListeners, "unhandledrejection", {
        reason: new TypeError("Importing a module script failed."),
      });
    },
    advance,
    flush: async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

await test("paints an accessible loader before modules load and hides it once the app mounts", async () => {
  const f = createHarness();
  assert.equal(f.screen.hidden, false);
  assert.equal(f.screen.getAttribute("aria-busy"), "true");
  assert.equal(f.status.textContent, "Loading…");
  f.mountApp();
  await f.flush();
  assert.equal(f.screen.hidden, true);
  await f.advance(25_000);
  assert.equal(f.replaces.length, 0);
  assert.equal(f.screen.hidden, true);
});

await test("recovers a missing static entry before any renderer handlers can install", async () => {
  const f = createHarness();
  f.target.dispatchEvent({
    type: "error",
    target: { tagName: "SCRIPT", src: "/assets/entry-removed.js" },
  });
  assert.equal(f.status.textContent, "Checking for updates…");
  await f.advance(8000);
  assert.deepEqual(f.replaces, [
    "https://app.example/thread/1?host=test&__poracode_reload=1008000#resume",
  ]);
});

await test("bounds Safari import recovery across reloads and provides a manual retry", async () => {
  const first = createHarness();
  assert.equal(first.failImport().defaultPrevented, true);
  await first.advance(8000);
  assert.equal(first.replaces.length, 1);

  const second = createHarness({ url: first.replaces[0] });
  second.failImport();
  assert.equal(second.status.textContent, "Failed to load");
  assert.equal(second.retry.hidden, false);
  await second.advance(8000);
  assert.equal(second.replaces.length, 0);
  second.retry.click();
  assert.equal(second.status.textContent, "Checking for updates…");
  await second.advance(8000);
  assert.equal(second.replaces.length, 1);
});

await test("keeps the reload bound when WebKit denies browser storage", async () => {
  const f = createHarness({
    url: "https://app.example/?__poracode_reload=999000",
    storageDenied: true,
  });
  f.failImport();
  assert.equal(f.status.textContent, "Failed to load");
  await f.advance(8000);
  assert.equal(f.replaces.length, 0);
});

await test("offers retry after a hung startup without repeatedly reloading an offline app", async () => {
  const f = createHarness();
  await f.advance(20_000);
  assert.equal(f.status.textContent, "Failed to load");
  assert.equal(f.retry.hidden, false);
  assert.equal(f.replaces.length, 0);
});

await test("uses the saved Lingui locale even if catalog modules cannot be fetched", () => {
  const saved = createHarness({ savedSettings: JSON.stringify({ locale: "de" }) });
  assert.equal(saved.status.textContent, "Laden…");
  assert.equal(saved.retry.textContent, "Neu laden");
});

await test("starts with the browser locale when the persisted locale is malformed", () => {
  const malformed = createHarness({ savedSettings: "{not-json", language: "de-DE" });
  assert.equal(malformed.status.textContent, "Laden…");
});

await test("checks for an update when a suspended iOS document is shown again", async () => {
  const f = createHarness();
  await f.flush();
  const before = f.getUpdateCalls();
  f.target.dispatchEvent({ type: "pageshow" });
  await f.flush();
  assert.ok(f.getUpdateCalls() > before);
});

await test("skips update fetches while offline and checks again when connectivity returns", async () => {
  const f = createHarness({ onLine: false });
  await f.flush();
  assert.equal(f.getUpdateCalls(), 0);
  f.browserNavigator.onLine = true;
  f.target.dispatchEvent({ type: "online" });
  await f.flush();
  assert.ok(f.getUpdateCalls() >= 1);
});

await test("retries registration on reconnect after the initial offline attempt fails", async () => {
  const f = createHarness({ offline: true, onLine: true });
  await f.flush();
  assert.equal(f.getRegisterCalls(), 1);
  f.target.dispatchEvent({ type: "online" });
  await f.flush();
  assert.equal(f.getRegisterCalls(), 2);
});

await test("activates a waiting update when installation finishes after the initial update check", async () => {
  const f = createHarness();
  await f.flush();
  const posted = [];
  let stateChangeFn = null;
  f.registration.installing = {
    addEventListener(type, fn) {
      if (type === "statechange") stateChangeFn = fn;
    },
  };
  f.registration.emit("updatefound");
  f.registration.waiting = {
    postMessage(msg) {
      posted.push(msg);
    },
  };
  stateChangeFn?.();
  assert.deepEqual(posted.at(-1), { type: "activate-build" });
});

await test("activates an already-waiting update when a suspended page resumes", async () => {
  const f = createHarness();
  await f.flush();
  const posted = [];
  f.registration.waiting = {
    postMessage(msg) {
      posted.push(msg);
    },
  };
  f.target.dispatchEvent({ type: "pageshow" });
  await f.flush();
  assert.ok(posted.some((m) => m.type === "activate-build"));
});

await test("checks the active worker's build after resume even if the worker has no new update", async () => {
  const f = createHarness();
  await f.flush();
  const posted = [];
  f.registration.active = {
    postMessage(msg) {
      posted.push(msg);
    },
  };
  f.target.dispatchEvent({ type: "pageshow" });
  await f.flush();
  assert.deepEqual(posted.at(-1), { type: "check-build", version: "current" });
});

await test("reports its build to a newly activated worker and shows progress for a different build", async () => {
  const f = createHarness();
  await f.flush();
  const reply = [];
  f.serviceWorker.emit("message", {
    data: { type: "poracode-build-activated", version: "next-build" },
    ports: [
      {
        postMessage(msg) {
          reply.push(msg);
        },
      },
    ],
  });
  assert.deepEqual(reply, [{ version: "current" }]);
  assert.equal(f.status.textContent, "Checking for updates…");
});

await test("leaves Electron's package lifecycle alone", () => {
  const f = createHarness({ electron: true });
  assert.equal(f.ctrl, null);
  assert.equal(f.screen.hidden, true);
  assert.equal(f.getRegisterCalls(), 0);
});

await test("observeRoot: false ignores pre-Wasm surface mutations until explicit finish()", async () => {
  const f = createHarness({ observeRoot: false });
  // Simulate static children / pre-Wasm overlay mutations on #surface.
  f.mountApp();
  await f.advance(20_000);
  assert.equal(f.screen.hidden, false);
  assert.equal(f.screen.dataset.state, "failed");
  assert.equal(f.retry.hidden, false);

  const g = createHarness({ observeRoot: false });
  g.ctrl.finish();
  assert.equal(g.screen.hidden, true);
  await g.advance(25_000);
  assert.equal(g.screen.hidden, true);
});

await test("settle() disarms the boot timer so fatal startup errors stay visible", async () => {
  const f = createHarness({ observeRoot: false });
  f.ctrl.settle();
  assert.equal(f.screen.hidden, true);
  await f.advance(25_000);
  assert.equal(f.screen.hidden, true);
});

await test("stale-build startup errors route to recover(false) while other errors do not", async () => {
  const f = createHarness({ observeRoot: false });
  await f.flush();
  const stale = new TypeError("Failed to fetch dynamically imported module: ./text-layout.js");
  assert.equal(isStaleBuildError(stale), true);
  assert.equal(isStaleBuildError(new Error("WebAssembly compile failed")), false);
  const updatesBefore = f.getUpdateCalls();
  f.ctrl.recover(false);
  assert.equal(f.screen.hidden, false);
  assert.equal(f.screen.dataset.state, "updating");
  assert.equal(f.getUpdateCalls(), updatesBefore + 1);
  await f.advance(8_000);
  assert.equal(f.replaces.length, 1);
  assert.match(f.replaces[0], /__poracode_reload=/);
});
