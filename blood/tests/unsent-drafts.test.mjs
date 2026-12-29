import assert from "node:assert/strict";
import test from "node:test";

import { unsentDrafts } from "../packages/app_web/browser/unsent-drafts.js";

const draft = 'poracode-composer-draft-v2:["thread","t1"]';

function page(t, initial = {}) {
  const values = new Map(Object.entries(initial));
  const store = {
    get length() {
      if (store.denied) throw new DOMException("unavailable", "SecurityError");
      return values.size;
    },
    key: (i) => [...values.keys()][i] ?? null,
    getItem: (name) => values.get(name) ?? null,
    setItem(name, value) {
      if (store.full) throw new DOMException("full", "QuotaExceededError");
      values.set(name, value);
    },
    removeItem: (name) => values.delete(name),
  };
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  for (const [name, value] of [
    ["window", window],
    ["document", document],
    ["localStorage", store],
  ]) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const calls = [];
  const port = {
    wanted: false,
    changes: [],
    draftsInput(mode, value) {
      calls.push([mode, value]);
      if (mode === 2) port.wanted = false;
      return true;
    },
    draftsWanted: () => port.wanted,
    draftChanges: () => port.changes.splice(0),
  };
  return { values, store, window, document, port, calls };
}

await test("drafts are loaded before the first edit and other settings are left out", (t) => {
  const { port, calls } = page(t, { [draft]: "saved", "poracode-shared-settings": "{}" });
  unsentDrafts(port, () => {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 1);
  assert.deepEqual(calls[0][1].entries, [[draft, "saved"]]);
  assert.match(calls[0][1].writer, /^[0-9a-f-]{36}$/);
});

await test("a wanted save reads storage again, then writes and removes", (t) => {
  const other = 'poracode-composer-draft-v2:["project","p1"]';
  const { port, calls, values } = page(t, { [other]: "old" });
  const drafts = unsentDrafts(port, () => {});
  drafts.frame();
  assert.equal(calls.length, 1);
  values.set(draft, "from another window");
  port.wanted = true;
  port.changes = [{ key: draft, value: "merged" }, { key: other }];
  drafts.frame();
  assert.deepEqual(calls[1], [
    2,
    {
      entries: [
        [other, "old"],
        [draft, "from another window"],
      ],
    },
  ]);
  assert.deepEqual([...values], [[draft, "merged"]]);
});

await test("a full store reports the entry and keeps the page working", (t) => {
  let redraws = 0;
  const { port, calls, store } = page(t);
  const drafts = unsentDrafts(port, () => redraws++);
  store.full = true;
  port.wanted = true;
  port.changes = [{ key: draft, value: "long" }];
  drafts.frame();
  assert.deepEqual(calls.at(-1), [3, draft]);
  assert.equal(redraws, 1);
});

await test("hiding or leaving the page saves without waiting", (t) => {
  const { port, calls, window, document } = page(t);
  unsentDrafts(port, () => {});
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(calls.length, 1);
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("pagehide"));
  assert.deepEqual(
    calls.map(([mode]) => mode),
    [1, 2, 2],
  );
});

await test("only draft changes from other windows are passed on, and closing stops all of it", (t) => {
  const { port, calls, window, store } = page(t);
  const drafts = unsentDrafts(port, () => {});
  const send = (key, oldValue, newValue, storageArea = store) =>
    window.dispatchEvent(
      Object.assign(new Event("storage"), { key, oldValue, newValue, storageArea }),
    );
  send("poracode-shared-settings", "a", "b");
  send(null, null, null);
  send(draft, "a", null, {});
  send(draft, "a", null);
  send(draft, null, "b");
  assert.deepEqual(calls.slice(1), [
    [4, { key: draft, old: "a" }],
    [4, { key: draft, new: "b" }],
  ]);
  drafts.close();
  const count = calls.length;
  send(draft, "b", null);
  window.dispatchEvent(new Event("pagehide"));
  assert.equal(calls.length, count);
});

await test("a browser without storage still opens the app", (t) => {
  const { port, calls, store } = page(t);
  store.denied = true;
  const drafts = unsentDrafts(port, () => {});
  port.wanted = true;
  drafts.frame();
  drafts.close();
  assert.equal(calls.length, 0);
});
