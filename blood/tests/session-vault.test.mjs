import assert from "node:assert/strict";
import { test } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { sessionVault } from "../packages/app_web/browser/session-vault.js";

const scope = "https://example.test/work/";
const active = () => true;
const bytes = (value) => new TextEncoder().encode(value);
const decode = (value) => new TextDecoder().decode(value);
const browser = () => ({ crypto, indexedDB: new IDBFactory(), isSecureContext: true });

// Interrupt one operation at a real asynchronous boundary, keeping another
// caller on the same origin able to complete a competing transaction.
function delayed(platform, method) {
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const subtle = Object.fromEntries(
    ["generateKey", "encrypt", "decrypt"].map((key) => [
      key,
      async (...args) => {
        const value = await crypto.subtle[key](...args);
        if (key === method) {
          started.resolve(value);
          await gate.promise;
        }
        return value;
      },
    ]),
  );
  return {
    vault: sessionVault(scope, {
      ...platform,
      crypto: {
        subtle,
        randomUUID: () => crypto.randomUUID(),
        getRandomValues: (v) => crypto.getRandomValues(v),
      },
    }),
    started: started.promise,
    resume: gate.resolve,
  };
}

await test("a new pairing wins a race against a superseded key creation and cannot be overwritten by its ciphertext", async () => {
  const platform = browser();
  const current = sessionVault(scope, platform);
  const old = delayed(platform, "generateKey");
  const pending = old.vault.save(bytes("old"), null, true, active);
  const key = await old.started;
  assert.equal(key.extractable, false);
  assert.equal(key.algorithm.name, "AES-GCM");
  const next = await current.save(bytes("new"), null, true, active);
  old.resume();
  assert.equal(await pending, null);
  const value = await old.vault.read();
  assert.deepEqual(value.version, next);
  assert.equal(decode(value.bytes), "new");
});

await test("a refresh encrypted before deletion or invalidation cannot publish after it", async () => {
  for (const deleted of [true, false]) {
    const platform = browser();
    const current = sessionVault(scope, platform);
    const previous = await current.save(bytes("before"), null, true, active);
    const old = delayed(platform, "encrypt");
    let valid = true;
    const pending = old.vault.save(bytes("after"), previous, false, () => valid);
    await old.started;
    if (deleted) assert.ok(await current.forget(previous));
    else valid = false;
    old.resume();
    assert.equal(await pending, null);
    const actual = await current.read();
    if (deleted) assert.equal(actual, null);
    else assert.equal(decode(actual.bytes), "before");
  }
});

await test("a delayed decrypt cannot replace a newer rotation or leave a stale plaintext buffer", async () => {
  const platform = browser();
  const current = sessionVault(scope, platform);
  const v1 = await current.save(bytes("before"), null, true, active);
  const old = delayed(platform, "decrypt");
  const pending = old.vault.read();
  const plaintext = await old.started;
  assert.equal(decode(plaintext), "before");
  const v2 = await current.save(bytes("after"), v1, false, active);
  old.resume();
  await assert.rejects(pending, /unavailable/u);
  assert.ok(new Uint8Array(plaintext).every((byte) => byte === 0));
  const result = await current.read();
  assert.deepEqual(result.version, v2);
  assert.equal(decode(result.bytes), "after");
});

await test("an unrelated deployment committing in the middle of encryption cannot cancel its neighbor", async () => {
  const platform = browser();
  const other = sessionVault("https://example.test/other/", platform);
  const slow = delayed(platform, "encrypt");
  const pending = slow.vault.save(bytes("first"), null, true, active);
  await slow.started;
  const second = await other.save(bytes("second"), null, true, active);
  assert.ok(second);
  slow.resume();
  assert.ok(await pending);
  assert.equal(decode((await other.read()).bytes), "second");
  assert.equal(decode((await slow.vault.read()).bytes), "first");
});

// Give each use of the database its own handle. Synthetic requests allow
// the test to order blocked, timeout and late success events explicitly.
function interrupted(platform, store, onClose = () => {}) {
  const started = Promise.withResolvers();
  const tx = {
    aborts: 0,
    abort() {
      this.aborts++;
    },
    objectStore: () => store,
  };
  const request = { result: { transaction: () => tx, close: onClose } };
  const vault = sessionVault(scope, {
    ...platform,
    indexedDB: {
      open() {
        started.resolve();
        return request;
      },
    },
  });
  return { vault, tx, request, started: started.promise };
}

await test("an uncloneable key rejects inside its transaction without replacing the existing record", async () => {
  const platform = browser();
  const current = sessionVault(scope, platform);
  const observed = await current.save(bytes("initial"), null, true, active);
  const req = { result: { format: 1, ...observed } };
  let puts = 0;
  const trouble = interrupted(platform, {
    get: () => req,
    put() {
      puts++;
      throw new DOMException("key cannot be cloned", "DataCloneError");
    },
  });
  const pending = trouble.vault.save(bytes("invalid"), observed, false, active);
  await trouble.started;
  trouble.request.onsuccess();
  await Promise.resolve();
  assert.doesNotThrow(() => req.onsuccess());
  await assert.rejects(pending, /unavailable/u);
  assert.equal(puts, 1);
  assert.equal(trouble.tx.aborts, 1);
  assert.equal(decode((await current.read()).bytes), "initial");
});

await test("a stalled read, replacement or deletion is aborted and a late completion cannot acknowledge it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const platform = browser();
  const current = sessionVault(scope, platform);
  const v1 = await current.save(bytes("existing"), null, true, active);
  for (const op of ["read", "write", "delete"]) {
    const observed = [];
    const req = { result: { format: 1, ...v1 } };
    const trouble = interrupted(platform, {
      get: () => req,
      put: (entry, key) => observed.push([key, entry.pair]),
      delete: (key) => observed.push([key, v1.pair]),
    });
    const pending =
      op === "read"
        ? trouble.vault.read()
        : op === "write"
          ? trouble.vault.save(bytes("replacement"), v1, false, active)
          : trouble.vault.forget(v1);
    await trouble.started;
    trouble.request.onsuccess();
    await Promise.resolve();
    if (op !== "read") req.onsuccess();
    t.mock.timers.tick(10000);
    await assert.rejects(pending, /unavailable/u);
    req.onsuccess();
    trouble.tx.oncomplete();
    assert.equal(trouble.tx.aborts, 1);
    assert.deepEqual(observed, op === "read" ? [] : [[scope, v1.pair]]);
    assert.equal(decode((await current.read()).bytes), "existing");
  }
  assert.ok(await current.forget(v1));
  assert.equal(await current.read(), null);
});

await test("version changes close only the obsolete transaction and late events leave fresh reads intact", async () => {
  const platform = browser();
  const current = sessionVault(scope, platform);
  await current.save(bytes("first"), null, true, active);
  let closes = 0;
  const read = interrupted(platform, { get: () => ({}) }, () => closes++);
  const pending = read.vault.read();
  read.request.onsuccess();
  await Promise.resolve();
  const staleChange = read.request.result.onversionchange;
  staleChange();
  await assert.rejects(pending, /unavailable/u);
  const retry = current.read();
  staleChange();
  assert.equal(read.tx.aborts, 1);
  assert.equal(closes, 1);
  assert.equal(decode((await retry).bytes), "first");
});

await test("a timed out open aborts a pending schema upgrade and releases late connections without clearing a live retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const platform = browser();
  let closes = 0,
    aborts = 0,
    created = 0;
  const early = interrupted(platform, {}, () => closes++);
  const req = early.request;
  req.transaction = {
    abort() {
      aborts++;
    },
  };
  req.result.createObjectStore = () => {
    created++;
  };
  req.result.objectStoreNames = { contains: () => false };
  const pending = early.vault.read();
  t.mock.timers.tick(10000);
  await assert.rejects(pending, /unavailable/u);
  const current = sessionVault(scope, platform);
  const retry = current.save(bytes("next"), null, true, active);
  req.onupgradeneeded();
  req.onerror();
  req.onsuccess();
  assert.equal(aborts, 2);
  assert.equal(created, 0);
  assert.equal(closes, 1);
  assert.ok(await retry);
  assert.equal(decode((await current.read()).bytes), "next");
});
