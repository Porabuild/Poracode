import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { deviceSettings } from "../packages/app_web/browser/device-settings.js";

const key = "poracode-shared-settings";
function fixture(t, state) {
  const values = [];
  const replies = [];
  const languages = [];
  const source = {
    raw: JSON.stringify(state),
    getItem(name) {
      assert.equal(name, key);
      if (this.denied) throw new DOMException("unavailable", "SecurityError");
      return this.raw;
    },
    setItem(name, text) {
      assert.equal(name, key);
      if (this.full) throw new DOMException("full", "QuotaExceededError");
      this.raw = text;
    },
  };
  const page = new EventTarget();
  let settings;
  t.after(() => settings?.close());
  for (const [name, value] of [
    ["window", page],
    ["localStorage", source],
  ]) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const port = {
    preferences(raw) {
      values.push(JSON.parse(raw));
    },
    deviceReply(revision, ok, raw) {
      replies.push({ revision, ok, raw });
    },
  };
  settings = deviceSettings(
    port,
    () => {},
    () => {},
    (language) => languages.push(language),
  );
  function storage() {
    page.dispatchEvent(Object.assign(new Event("storage"), { key }));
  }
  return { settings, source, values, replies, languages, storage };
}

const stored = {
  themeMode: "light",
  notificationsEnabled: true,
  lastUsedProjectDirs: { native: "/old" },
};
const change = {
  revision: 7,
  key: "lastUsedProjectDirs",
  base: JSON.stringify(stored.lastUsedProjectDirs),
  patch: { lastUsedProjectDirs: { native: "/new" } },
};
test("project directory writes preserve other settings without projecting host-only data", (t) => {
  const hidden = { privacy: { enabled: true }, futureDeviceField: 42 };
  const { settings, values, source, replies } = fixture(t, { ...stored, ...hidden });
  assert.deepEqual(values, [stored]);
  settings.commit(change);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].revision, 7);
  assert.equal(replies[0].ok, true);
  assert.deepEqual(JSON.parse(replies[0].raw), { ...stored, ...change.patch });
  assert.deepEqual(JSON.parse(source.raw), { ...stored, ...change.patch, ...hidden });
});

test("browser projections and commits cover every supported Blood device key", (t) => {
  const code = readFileSync(
    new URL("../packages/state/preferences.blood", import.meta.url),
    "utf8",
  );
  const block = /pub fn device_field\b([\s\S]*?)\n\}/u.exec(code)?.[1];
  assert.ok(block);
  const fields = [...block.matchAll(/"([A-Za-z0-9_]+)"/gu)].map((match) => match[1]);
  assert.ok(fields.includes("workspaces") && fields.includes("lastUsedProjectDirs"));
  assert.equal(new Set(fields).size, fields.length);
  const entries = Object.fromEntries(fields.map((k, i) => [k, i]));
  const { settings, values, replies } = fixture(t, entries);
  assert.deepEqual(values, [entries]);
  for (const [revision, field] of fields.entries()) {
    settings.commit({
      revision,
      key: field,
      base: String(revision),
      patch: { [field]: revision + 1 },
    });
    assert.equal(replies[revision].ok, true, field);
    entries[field] = revision + 1;
    assert.deepEqual(JSON.parse(replies[revision].raw), entries);
  }
});

test("unreadable documents, unrelated patches and storage failures never report invented defaults", (t) => {
  const { settings, source, values, replies, languages, storage } = fixture(t, stored);
  settings.commit({ revision: 2, key: "privacy", base: "", patch: { privacy: true } });
  assert.deepEqual(replies.at(-1), { revision: 2, ok: false, raw: "" });
  assert.equal(source.raw, JSON.stringify(stored));
  for (const raw of ["{", "null", "[]", "false"]) {
    source.raw = raw;
    storage();
    settings.commit(change);
    assert.deepEqual(replies.at(-1), { revision: 7, ok: false, raw: "" });
    assert.equal(source.raw, raw);
  }
  source.denied = true;
  settings.commit({ revision: 3, key: "locale", base: "", patch: { locale: "fr" } });
  assert.deepEqual(replies.at(-1), { revision: 3, ok: false, raw: "" });
  assert.deepEqual(languages, []);
  assert.deepEqual(values, [stored]);
  source.denied = false;
  source.raw = JSON.stringify(stored);
  source.full = true;
  settings.commit(change);
  assert.equal(replies.at(-1).ok, false);
  assert.deepEqual(JSON.parse(replies.at(-1).raw), stored);
  assert.deepEqual(JSON.parse(source.raw), stored);
});

test("a stale write returns the winning projection and the storage listener releases on close", (t) => {
  const { settings, source, values, replies, storage } = fixture(t, stored);
  const winner = { ...stored, lastUsedProjectDirs: { native: "/other" }, themeMode: "dark" };
  source.raw = JSON.stringify(winner);
  settings.commit(change);
  assert.equal(replies[0].ok, false);
  assert.deepEqual(JSON.parse(replies[0].raw), winner);
  assert.equal(source.raw, JSON.stringify(winner));
  storage();
  assert.deepEqual(values, [stored, winner]);
  settings.close();
  source.raw = JSON.stringify(stored);
  storage();
  assert.deepEqual(values, [stored, winner]);
});
