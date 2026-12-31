import assert from "node:assert/strict";
import test from "node:test";

import { browserKeybindings } from "../packages/app_web/browser/keybindings.js";

const STORAGE_KEY = "poracode.browser.keybindings.v1";

function setup(t, initial = {}) {
  const values = new Map(Object.entries(initial));
  const store = {
    denied: false,
    full: false,
    getItem(key) {
      if (store.denied) throw new DOMException("denied", "SecurityError");
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      if (store.denied) throw new DOMException("denied", "SecurityError");
      if (store.full) throw new DOMException("full", "QuotaExceededError");
      values.set(key, value);
    },
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: store, configurable: true });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const loaded = [];
  const results = [];
  let pending = null;
  let migratedDoc = '{"version":1,"keybindings":[]}';
  let loadResult = 1;
  const port = {
    shortcuts(text) {
      loaded.push(text);
      return loadResult;
    },
    shortcutFile: () => migratedDoc,
    keybindingsSave() {
      const next = pending;
      pending = null;
      return next;
    },
    keybindingsSaveResult(revision, ok, json) {
      results.push({ revision, ok, json });
      return true;
    },
  };
  return {
    values,
    store,
    port,
    loaded,
    results,
    setPending: (value) => {
      pending = value;
    },
    setLoadResult: (value, doc) => {
      loadResult = value;
      if (doc) migratedDoc = doc;
    },
  };
}

await test("loads stored keybindings on boot and writes back migrated documents", (t) => {
  const oldDoc = '{"version":1,"keybindings":[{"command":"thread.search.open"}]}';
  const migrated = '{"version":1,"keybindings":[{"command":"palette.open"}]}';
  const env = setup(t, { [STORAGE_KEY]: oldDoc });
  env.setLoadResult(2, migrated);
  browserKeybindings(env.port, () => {});
  assert.deepEqual(env.loaded, [oldDoc]);
  assert.equal(env.values.get(STORAGE_KEY), migrated);
});

await test("idle frames do nothing and pending saves write to poracode.browser.keybindings.v1", (t) => {
  const env = setup(t);
  let redraws = 0;
  const kb = browserKeybindings(env.port, () => {
    redraws += 1;
  });
  kb.frame();
  assert.equal(redraws, 0);
  assert.deepEqual(env.results, []);

  const json = '{"version":1,"keybindings":[{"command":"settings.open","key":"Ctrl+Alt+,"}]}';
  env.setPending({ revision: 3, json });
  kb.frame();
  assert.equal(env.values.get(STORAGE_KEY), json);
  assert.deepEqual(env.results, [{ revision: 3, ok: true, json }]);
  assert.equal(redraws, 1);
});

await test("storage errors report failure so the model can roll back, and close stops further saves", (t) => {
  const env = setup(t);
  let redraws = 0;
  const kb = browserKeybindings(env.port, () => {
    redraws += 1;
  });
  env.store.full = true;
  env.setPending({ revision: 4, json: '{"version":1,"keybindings":[]}' });
  kb.frame();
  assert.deepEqual(env.results, [{ revision: 4, ok: false, json: "" }]);
  assert.equal(redraws, 1);

  kb.close();
  env.store.full = false;
  env.setPending({ revision: 5, json: '{"version":1,"keybindings":[]}' });
  kb.frame();
  assert.equal(env.results.length, 1);
});

await test("inaccessible storage on boot still keeps the app working", (t) => {
  const env = setup(t);
  env.store.denied = true;
  const kb = browserKeybindings(env.port, () => {});
  kb.frame();
  assert.deepEqual(env.loaded, []);
  assert.deepEqual(env.results, []);
});
