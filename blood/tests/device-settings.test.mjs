import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { deviceSettings } from "../packages/app_web/browser/device-settings.js";

const key = "poracode-shared-settings";
const revertKey = "poracode-chat-checkpoint-revert-skip-confirm";
function fixture(t, state) {
  const values = [];
  const replies = [];
  const languages = [];
  const source = {
    raw: JSON.stringify(state),
    answer: null,
    getItem(name) {
      if (this.denied) throw new DOMException("unavailable", "SecurityError");
      if (name === revertKey) return this.answer;
      assert.equal(name, key);
      return this.raw;
    },
    setItem(name, text) {
      if (this.full) throw new DOMException("full", "QuotaExceededError");
      if (name === revertKey) {
        this.answer = text;
        return;
      }
      assert.equal(name, key);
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
  function storage(name = key) {
    page.dispatchEvent(Object.assign(new Event("storage"), { key: name }));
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
await test("project directory writes preserve other settings without projecting host-only data", (t) => {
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

await test("browser projections and commits cover every supported Blood device key", (t) => {
  const code = readFileSync(
    new URL("../packages/state/preferences.blood", import.meta.url),
    "utf8",
  );
  const block = /pub fn device_field\b([\s\S]*?)\n\}/u.exec(code)?.[1];
  assert.ok(block);
  const known = [...block.matchAll(/"([A-Za-z0-9_]+)"/gu)].map((match) => match[1]);
  assert.ok(known.includes("skipRevertConfirm"));
  // Kept in its own storage item; the next test covers it.
  const fields = known.filter((name) => name !== "skipRevertConfirm");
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

await test("the revert answer shares the renderer's own storage item", (t) => {
  const { settings, source, values, replies, storage } = fixture(t, stored);
  const save = (patch) =>
    settings.commit({ revision: 9, key: "skipRevertConfirm", base: "", patch });
  save({ skipRevertConfirm: "yes" });
  save({ skipRevertConfirm: true, themeMode: "dark" });
  assert.deepEqual(
    replies.map((reply) => reply.ok),
    [false, false],
  );
  assert.equal(source.answer, null);
  source.full = true;
  save({ skipRevertConfirm: true });
  assert.equal(replies.at(-1).ok, false);
  assert.deepEqual(JSON.parse(replies.at(-1).raw), stored);
  source.full = false;
  save({ skipRevertConfirm: true });
  assert.equal(replies.at(-1).ok, true);
  assert.deepEqual(JSON.parse(replies.at(-1).raw), { ...stored, skipRevertConfirm: true });
  assert.equal(source.answer, "1");
  // The shared document never carries it, and another setting keeps it.
  assert.equal(source.raw, JSON.stringify(stored));
  settings.commit(change);
  assert.equal(JSON.parse(replies.at(-1).raw).skipRevertConfirm, true);
  source.answer = null;
  storage(revertKey);
  assert.equal(Object.hasOwn(values.at(-1), "skipRevertConfirm"), false);
  source.answer = "0";
  storage(revertKey);
  assert.equal(Object.hasOwn(values.at(-1), "skipRevertConfirm"), false);
});

await test("unreadable documents, unrelated patches and storage failures never report invented defaults", (t) => {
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

await test("a stale write returns the winning projection and the storage listener releases on close", (t) => {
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

await test("commit language survives device reload without publishing runtime preferences", (t) => {
  const hidden = { bloodFrontend: true, bloodHelpersBackend: "blood" };
  const { settings, source, values, replies, storage } = fixture(t, { ...stored, ...hidden });
  settings.commit({
    key: "gitTextLanguage",
    base: "",
    patch: { gitTextLanguage: "match-app" },
    revision: 1,
  });
  assert.equal(replies[0].ok, true);
  storage();
  assert.deepEqual(values.at(-1), { ...stored, gitTextLanguage: "match-app" });
  assert.deepEqual(JSON.parse(source.raw), { ...stored, ...hidden, gitTextLanguage: "match-app" });
  settings.commit({
    key: "gitTextLanguage",
    base: "",
    patch: { gitTextLanguage: "de" },
    revision: 2,
  });
  assert.equal(replies[1].ok, false);
  assert.equal(JSON.parse(source.raw).gitTextLanguage, "match-app");
});

await test("model stars stay on this device and stale windows cannot clobber another edit", (t) => {
  const hidden = { privacy: { productAnalytics: true } };
  const entry = { agentKind: "sample", modelId: "small", presentationMode: "gui" };
  const { settings, source, values, replies, storage } = fixture(t, hidden);
  const edit = { key: "favoriteModels", base: "", patch: { favoriteModels: [entry] }, revision: 1 };
  settings.commit(edit);
  storage();
  assert.equal(replies[0].ok, true);
  assert.deepEqual(values.at(-1), edit.patch);
  settings.commit({ ...edit, revision: 2, patch: { favoriteModels: [] } });
  assert.equal(replies[1].ok, false);
  assert.deepEqual(JSON.parse(source.raw), { ...hidden, ...edit.patch });
});
