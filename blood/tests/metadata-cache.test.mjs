import assert from "node:assert/strict";
import test from "node:test";

import {
  ALLOWED_LEGACY_KEYS,
  DATABASE_VERSION,
  DEFAULT_OPERATION_TIMEOUT_MS,
  DENIED_LOCAL_STORAGE_KEYS,
  DENIED_LOCAL_STORAGE_PREFIXES,
  METADATA_CACHE_DB_NAME,
  METADATA_CACHE_STORE_NAME,
  METADATA_OPS_RECORD_FORMAT_VERSION,
  createMetadataCacheAdapter,
  isDeniedStorageKey,
  isLegacyKeyAllowed,
  legacyPayloadFingerprint,
  metadataCache,
  scopedRecordKey,
} from "../packages/app_web/browser/metadata-cache.js";

function createFakeIndexedDb({ stallOpen = false, stallTx = false } = {}) {
  const stores = new Map();
  let opens = 0;
  let closedCount = 0;
  let abortedCount = 0;
  let lastDb = null;

  function ensureStore(name) {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name);
  }

  function makeDb() {
    const db = {
      onversionchange: null,
      onclose: null,
      objectStoreNames: {
        contains: (name) => stores.has(name),
      },
      createObjectStore: (name) => ensureStore(name),
      close() {
        closedCount += 1;
      },
      transaction(name) {
        const map = ensureStore(name);
        const tx = {
          error: null,
          oncomplete: null,
          onerror: null,
          onabort: null,
          _aborted: false,
          _finished: false,
          abort() {
            if (tx._finished || tx._aborted) return;
            tx._aborted = true;
            abortedCount += 1;
            queueMicrotask(() => tx.onabort?.());
          },
          objectStore() {
            return {
              get(key) {
                const req = { result: undefined, error: null, onsuccess: null, onerror: null };
                if (!stallTx) {
                  queueMicrotask(() => {
                    if (tx._aborted) return;
                    const value = map.get(key);
                    req.result = value === undefined ? undefined : structuredClone(value);
                    req.onsuccess?.();
                    if (!tx._written && !tx._cursor) {
                      tx._finished = true;
                      queueMicrotask(() => {
                        if (!tx._aborted) tx.oncomplete?.();
                      });
                    }
                  });
                }
                return req;
              },
              put(record) {
                tx._written = true;
                tx._pendingWrites = (tx._pendingWrites ?? 0) + 1;
                const clone = structuredClone(record);
                queueMicrotask(() => {
                  if (tx._aborted) return;
                  map.set(clone.key, clone);
                  tx._pendingWrites -= 1;
                  if (tx._pendingWrites === 0 && !tx._finished) {
                    tx._finished = true;
                    tx.oncomplete?.();
                  }
                });
              },
              delete(key) {
                tx._written = true;
                tx._pendingWrites = (tx._pendingWrites ?? 0) + 1;
                queueMicrotask(() => {
                  if (tx._aborted) return;
                  map.delete(key);
                  tx._pendingWrites -= 1;
                  if (tx._pendingWrites === 0 && !tx._finished) {
                    tx._finished = true;
                    tx.oncomplete?.();
                  }
                });
              },
              openCursor() {
                tx._cursor = true;
                const req = { result: null, error: null, onsuccess: null, onerror: null };
                const entries = [...map.entries()];
                let index = 0;
                const next = () => {
                  if (tx._aborted) return;
                  if (index >= entries.length) {
                    req.result = null;
                    req.onsuccess?.();
                    if (!tx._written) {
                      tx._finished = true;
                      queueMicrotask(() => {
                        if (!tx._aborted) tx.oncomplete?.();
                      });
                    }
                    return;
                  }
                  const [primaryKey, value] = entries[index++];
                  req.result = {
                    primaryKey,
                    value: structuredClone(value),
                    continue: () => queueMicrotask(next),
                  };
                  req.onsuccess?.();
                };
                queueMicrotask(next);
                return req;
              },
            };
          },
        };
        return tx;
      },
    };
    return db;
  }

  const factory = {
    open(name, version) {
      opens += 1;
      assert.equal(name, METADATA_CACHE_DB_NAME);
      assert.equal(version, DATABASE_VERSION);
      const req = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      if (!stallOpen) {
        queueMicrotask(() => {
          const db = makeDb();
          lastDb = db;
          req.result = db;
          if (!stores.has(METADATA_CACHE_STORE_NAME)) req.onupgradeneeded?.();
          req.onsuccess?.();
        });
      }
      return req;
    },
  };

  return {
    factory,
    stores,
    lastDb: () => lastDb,
    stats: () => ({ opens, closedCount, abortedCount }),
    seedRaw(key, record) {
      ensureStore(METADATA_CACHE_STORE_NAME).set(key, structuredClone(record));
    },
    getRaw(key) {
      return ensureStore(METADATA_CACHE_STORE_NAME).get(key);
    },
  };
}

function createFakeLocalStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  const writes = [];
  const reads = [];
  const removals = [];
  return {
    values,
    writes,
    reads,
    removals,
    get length() {
      return values.size;
    },
    key: (i) => [...values.keys()][i] ?? null,
    getItem(k) {
      reads.push(k);
      return values.get(k) ?? null;
    },
    setItem(k, v) {
      writes.push([k, v]);
      values.set(k, v);
    },
    removeItem(k) {
      removals.push(k);
      values.delete(k);
    },
  };
}

await test("constants match the renderer metadata cache schema", () => {
  assert.equal(METADATA_CACHE_DB_NAME, "poracode-renderer-cache");
  assert.equal(METADATA_CACHE_STORE_NAME, "records");
  assert.equal(METADATA_OPS_RECORD_FORMAT_VERSION, 1);
  assert.equal(DATABASE_VERSION, 1);
  assert.equal(DEFAULT_OPERATION_TIMEOUT_MS, 10_000);
});

await test("IndexedDB lifecycle supports write, CAS revision, stale rejection, budget, and delete", async () => {
  const idb = createFakeIndexedDb();
  const storage = createFakeLocalStorage();
  const adapter = createMetadataCacheAdapter({
    indexedDB: idb.factory,
    localStorage: storage,
    maxTotalBytes: 256,
    now: () => 4242,
  });
  const scope = { host: "host-a", name: "poracode-app-v2" };
  assert.equal(adapter.available(), true);

  assert.deepEqual(await adapter.readRecord(scope), { kind: "missing" });

  const first = await adapter.writeRecord(scope, {
    value: { state: { threads: ["t1"] }, version: 1 },
    bytes: 100,
    expectedRevision: 0,
  });
  assert.deepEqual(first, { kind: "committed", revision: 1, formatVersion: 1, totalBytes: 100 });

  const stale = await adapter.writeRecord(scope, {
    value: { state: { threads: ["stale"] }, version: 1 },
    bytes: 100,
    expectedRevision: 0,
  });
  assert.deepEqual(stale, { kind: "stale", revision: 1 });

  const other = { host: "host-b", name: "poracode-app-v2" };
  const overBudget = await adapter.writeRecord(other, {
    value: { state: { threads: ["t2"] }, version: 1 },
    bytes: 200,
    expectedRevision: 0,
  });
  assert.deepEqual(overBudget, { kind: "over-budget", totalBytes: 300 });

  const second = await adapter.writeRecord(scope, {
    value: { state: { threads: ["t1", "t2"] }, version: 1 },
    bytes: 120,
    expectedRevision: 1,
  });
  assert.deepEqual(second, { kind: "committed", revision: 2, formatVersion: 1, totalBytes: 120 });

  const read = await adapter.readRecord(scope);
  assert.equal(read.kind, "record");
  assert.equal(read.record.revision, 2);
  assert.equal(read.record.updatedAt, 4242);

  assert.deepEqual(await adapter.deleteRecord(scope), { kind: "deleted" });
  assert.deepEqual(await adapter.readRecord(scope), { kind: "missing" });
  assert.deepEqual(await adapter.deleteRecord(scope), { kind: "missing" });
  assert.equal(storage.writes.length, 0);
  adapter.close();
  await new Promise((r) => setImmediate(r));
  assert.equal(idb.stats().closedCount, 1);
});

await test("records with formatVersion !== 1 are preserved across read, write, and delete", async () => {
  const idb = createFakeIndexedDb();
  const adapter = createMetadataCacheAdapter({
    indexedDB: idb.factory,
    localStorage: createFakeLocalStorage(),
  });
  const scope = { host: "host-a", name: "poracode-app-v2" };
  const key = scopedRecordKey(scope);
  const futureRecord = {
    key,
    formatVersion: 2,
    revision: 7,
    updatedAt: 99,
    bytes: 32,
    value: { future: true },
  };
  idb.seedRaw(key, futureRecord);

  assert.deepEqual(await adapter.readRecord(scope), { kind: "future", formatVersion: 2 });
  assert.deepEqual(
    await adapter.writeRecord(scope, {
      value: { state: { replaced: true }, version: 1 },
      bytes: 64,
      expectedRevision: 7,
    }),
    { kind: "preserved", formatVersion: 2 },
  );
  assert.deepEqual(await adapter.deleteRecord(scope), { kind: "preserved", formatVersion: 2 });
  assert.deepEqual(idb.getRaw(key), futureRecord);
  adapter.close();
});

await test("open and transaction deadlines reject stalled IndexedDB operations", async () => {
  const stalledOpen = createFakeIndexedDb({ stallOpen: true });
  const openAdapter = createMetadataCacheAdapter({
    indexedDB: stalledOpen.factory,
    localStorage: createFakeLocalStorage(),
    timeoutMs: 20,
  });
  await assert.rejects(
    () => openAdapter.readRecord({ host: "host-a", name: "poracode-app-v2" }),
    /timed out after 20 ms/,
  );
  openAdapter.close();

  const stalledTx = createFakeIndexedDb({ stallTx: true });
  const txAdapter = createMetadataCacheAdapter({
    indexedDB: stalledTx.factory,
    localStorage: createFakeLocalStorage(),
    timeoutMs: 20,
  });
  await assert.rejects(
    () => txAdapter.readRecord({ host: "host-a", name: "poracode-app-v2" }),
    /timed out after 20 ms/,
  );
  assert.equal(stalledTx.stats().abortedCount, 1);
  txAdapter.close();
});

await test("explicit allow/deny guard refuses poracode-composer-draft-* and every localStorage owner key", async () => {
  const draftKeys = [
    'poracode-composer-draft-v1:["thread","t1"]',
    'poracode-composer-draft-v2:["thread","t1"]',
    'poracode-composer-draft-journal-v1:["thread","t1"]',
    'poracode-composer-draft-migration-v2:["thread","t1"]',
  ];
  const deniedKeys = [
    ...draftKeys,
    ...DENIED_LOCAL_STORAGE_KEYS,
    "poracode-right-panel-extra",
    "poracode.blood.right-panel.extra",
    "lightcode-changelog-cache",
    "poracode-unlisted-custom-key",
    "",
    "host\0bad",
  ];
  const initial = {};
  for (const key of deniedKeys) {
    if (key && !key.includes("\0")) initial[key] = '{"state":{"owner":true}}';
  }
  const storage = createFakeLocalStorage(initial);
  const idb = createFakeIndexedDb();
  const adapter = createMetadataCacheAdapter({ indexedDB: idb.factory, localStorage: storage });

  for (const key of deniedKeys) {
    assert.equal(isLegacyKeyAllowed(key), false, `expected legacy deny for ${key}`);
    assert.deepEqual(adapter.readLegacy(key), { hasRaw: false, refused: true });
    assert.deepEqual(
      adapter.removeLegacyIfMatch(key, legacyPayloadFingerprint('{"state":{"owner":true}}')),
      {
        removed: false,
        refused: true,
      },
    );
  }
  for (const prefix of DENIED_LOCAL_STORAGE_PREFIXES) {
    assert.equal(isDeniedStorageKey(`${prefix}sample`), true);
  }
  assert.equal(storage.reads.length, 0);
  assert.equal(storage.removals.length, 0);
  assert.equal(storage.writes.length, 0);

  // Refused record scopes must also not hit IndexedDB.
  for (const key of draftKeys) {
    assert.equal(scopedRecordKey({ host: "host-a", name: key }), null);
    assert.equal((await adapter.readRecord({ host: "host-a", name: key })).failed, true);
  }

  // Allowlisted legacy keys are readable and only removed on exact fingerprint match.
  for (const allowed of ALLOWED_LEGACY_KEYS) {
    assert.equal(isLegacyKeyAllowed(allowed), true);
  }
  const legacyKey = "poracode-app-v2";
  const payload = '{"state":{"ok":true},"version":2}';
  storage.values.set(legacyKey, payload);
  assert.deepEqual(adapter.readLegacy(legacyKey), { hasRaw: true, raw: payload });
  assert.deepEqual(adapter.removeLegacyIfMatch(legacyKey, "mismatch"), { removed: false });
  assert.equal(storage.values.get(legacyKey), payload);
  assert.deepEqual(adapter.removeLegacyIfMatch(legacyKey, legacyPayloadFingerprint(payload)), {
    removed: true,
  });
  assert.equal(storage.values.has(legacyKey), false);
  assert.equal(storage.writes.length, 0);
  adapter.close();
});

await test("metadataCache drains bridge effects without touching unsent-drafts keys", async () => {
  const idb = createFakeIndexedDb();
  const draftKey = 'poracode-composer-draft-v2:["thread","t1"]';
  const storage = createFakeLocalStorage({ [draftKey]: '{"draft":"keep"}' });
  const replies = [];
  const pumps = [];
  let availableArg = null;
  let redraws = 0;
  let queued = [
    {
      id: 1,
      kind: "WriteRecord",
      scope: { host: "host-a", name: "poracode-app-v2" },
      writeInput: { value: { state: { a: 1 }, version: 1 }, bytes: 32, expectedRevision: 0 },
    },
    {
      id: 2,
      kind: "ReadLegacy",
      scope: { host: "host-a", name: draftKey },
    },
    {
      id: 3,
      kind: "RemoveLegacyIfMatch",
      scope: { host: "host-a", name: draftKey },
      fingerprint: legacyPayloadFingerprint('{"draft":"keep"}'),
    },
  ];
  const port = {
    metadataCacheAvailable(ok) {
      availableArg = ok;
    },
    metadataCacheEffects() {
      return queued.splice(0);
    },
    metadataCacheReply(mode, id, payload) {
      replies.push([mode, id, payload]);
      return true;
    },
    metadataCachePump(host, name) {
      pumps.push([host, name]);
      return false;
    },
  };
  const handle = metadataCache(port, () => redraws++, {
    indexedDB: idb.factory,
    localStorage: storage,
  });
  assert.equal(availableArg, true);
  handle.frame();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(replies.length, 3);
  assert.deepEqual(replies.find(([, id]) => id === 1)?.slice(0, 2), [2, 1]);
  assert.equal(replies.find(([, id]) => id === 1)?.[2].kind, "committed");
  assert.deepEqual(
    replies.find(([, id]) => id === 2),
    [4, 2, { hasRaw: false }],
  );
  assert.deepEqual(
    replies.find(([, id]) => id === 3),
    [5, 3, {}],
  );
  assert.equal(storage.values.get(draftKey), '{"draft":"keep"}');
  assert.equal(storage.reads.length, 0);
  assert.equal(storage.removals.length, 0);
  assert.equal(storage.writes.length, 0);
  assert.deepEqual(pumps, [["host-a", "poracode-app-v2"]]);
  assert.equal(redraws, 3);
  handle.close();
});

await test("metadataCache executes PurgeHost before same-host WriteRecord and isolates other hosts and future records", async () => {
  const idb = createFakeIndexedDb();
  const storage = createFakeLocalStorage({
    'poracode-composer-draft-v2:["thread","t1"]': '{"draft":"keep"}',
  });
  const adapter = createMetadataCacheAdapter({
    indexedDB: idb.factory,
    localStorage: storage,
    now: () => 1000,
  });
  const oldA = { host: "host-a", name: "poracode-app-v2" };
  const oldB = { host: "host-a", name: "poracode-thread-todo-dock-v1" };
  const other = { host: "host-b", name: "poracode-app-v2" };
  const futureScope = { host: "host-a", name: "poracode-thread-history-notice-dock-v1" };
  await adapter.writeRecord(oldA, {
    value: { state: { a: 1 }, version: 1 },
    bytes: 32,
    expectedRevision: 0,
  });
  await adapter.writeRecord(oldB, {
    value: { state: { b: 2 }, version: 1 },
    bytes: 32,
    expectedRevision: 0,
  });
  await adapter.writeRecord(other, {
    value: { state: { other: true }, version: 1 },
    bytes: 32,
    expectedRevision: 0,
  });
  const futureKey = scopedRecordKey(futureScope);
  const futureRecord = {
    key: futureKey,
    formatVersion: 2,
    revision: 3,
    updatedAt: 55,
    bytes: 16,
    value: { future: true },
  };
  idb.seedRaw(futureKey, futureRecord);
  assert.deepEqual(await adapter.purgeHost("host\0bad"), { deleted: 0, refused: true });
  adapter.close();

  const replies = [];
  const pumps = [];
  let queued = [
    { id: 0, kind: "PurgeHost", scope: { host: "host-a", name: "" } },
    {
      id: 10,
      kind: "WriteRecord",
      scope: oldA,
      writeInput: {
        key: "poracode-app-v2",
        value: { state: { refreshed: true }, version: 1 },
        bytes: 40,
        expectedRevision: 0,
        totalBudgetBytes: 4096,
        truncated: false,
        droppedThreadCount: 0,
      },
    },
    { id: 11, kind: "DeleteRecord", scope: other },
  ];
  const port = {
    metadataCacheAvailable() {},
    metadataCacheEffects() {
      return queued.splice(0);
    },
    metadataCacheReply(mode, id, payload) {
      replies.push([mode, id, payload]);
      return true;
    },
    metadataCachePump(host, name) {
      pumps.push([host, name]);
      return false;
    },
  };
  const handle = metadataCache(port, () => {}, {
    indexedDB: idb.factory,
    localStorage: storage,
  });
  handle.frame();
  await new Promise((r) => setTimeout(r, 40));

  // PurgeHost emits no reply and no pump; same-host WriteRecord succeeds at revision 1 after purge.
  assert.equal(replies.length, 2);
  assert.deepEqual(
    replies.find(([, id]) => id === 10),
    [2, 10, { kind: "committed", revision: 1, formatVersion: 1, totalBytes: 56 }],
  );
  assert.deepEqual(
    replies.find(([, id]) => id === 11),
    [3, 11, { kind: "deleted" }],
  );
  assert.equal(idb.getRaw(scopedRecordKey(oldB)), undefined);
  assert.equal(idb.getRaw(scopedRecordKey(other)), undefined);
  assert.deepEqual(idb.getRaw(futureKey), futureRecord);
  assert.equal(idb.getRaw(scopedRecordKey(oldA))?.value?.state?.refreshed, true);
  assert.equal(storage.reads.length, 0);
  assert.equal(storage.writes.length, 0);
  assert.equal(storage.removals.length, 0);
  assert.deepEqual(pumps.sort(), [
    ["host-a", "poracode-app-v2"],
    ["host-b", "poracode-app-v2"],
  ]);
  handle.close();
});

await test("recovers after db.onclose and rejects non-finite byte counts", async () => {
  const idb = createFakeIndexedDb();
  const adapter = createMetadataCacheAdapter({
    indexedDB: idb.factory,
    localStorage: createFakeLocalStorage(),
    maxTotalBytes: 256,
  });
  const scope = { host: "host-a", name: "poracode-app-v2" };
  assert.deepEqual(await adapter.readRecord(scope), { kind: "missing" });
  assert.equal(idb.stats().opens, 1);

  idb.lastDb()?.onclose?.();
  assert.deepEqual(await adapter.readRecord(scope), { kind: "missing" });
  assert.equal(idb.stats().opens, 2);

  const nanResult = await adapter.writeRecord(scope, {
    value: { state: { bad: true }, version: 1 },
    bytes: Number.NaN,
    expectedRevision: 0,
  });
  assert.deepEqual(nanResult, {
    kind: "failed",
    failed: true,
    message: "Metadata cache record exceeds record byte limit.",
  });
  const infResult = await adapter.writeRecord(scope, {
    value: { state: { bad: true }, version: 1 },
    bytes: Number.POSITIVE_INFINITY,
    expectedRevision: 0,
  });
  assert.equal(infResult.failed, true);
  assert.equal(idb.getRaw(scopedRecordKey(scope)), undefined);

  const corruptScope = { host: "host-b", name: "poracode-app-v2" };
  idb.seedRaw(scopedRecordKey(corruptScope), {
    key: scopedRecordKey(corruptScope),
    formatVersion: 1,
    revision: 1,
    updatedAt: 1,
    bytes: Number.NaN,
    value: { state: {}, version: 1 },
  });
  const validWrite = await adapter.writeRecord(scope, {
    value: { state: { ok: true }, version: 1 },
    bytes: 64,
    expectedRevision: 0,
  });
  assert.deepEqual(validWrite, {
    kind: "committed",
    revision: 1,
    formatVersion: 1,
    totalBytes: 64,
  });
  adapter.close();
});
