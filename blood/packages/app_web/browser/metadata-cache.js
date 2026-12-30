// IndexedDB adapter for `state.MetadataOpsCache` ("poracode-renderer-cache").
// Keeps `poracode-composer-draft-*` (owned by `unsent-drafts.js`) and every
// other localStorage / IndexedDB owner key strictly isolated via an explicit
// deny-then-allow guard.

export const METADATA_CACHE_DB_NAME = "poracode-renderer-cache";
export const METADATA_CACHE_STORE_NAME = "records";
export const METADATA_OPS_RECORD_FORMAT_VERSION = 1;
export const DATABASE_VERSION = 1;
export const METADATA_OPS_MAX_RECORD_BYTES = 8 * 1024 * 1024;
export const METADATA_OPS_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
export const DEFAULT_OPERATION_TIMEOUT_MS = 10_000;

export const DENIED_LOCAL_STORAGE_PREFIXES = Object.freeze([
  "poracode-composer-draft-",
  "poracode-right-panel-",
  "poracode.blood.right-panel.",
  "lightcode-",
]);

export const DENIED_LOCAL_STORAGE_KEYS = Object.freeze(
  new Set([
    "poracode-shared-settings",
    "poracode-chat-checkpoint-revert-skip-confirm",
    "poracode-sidebar-ui",
    "poracode-collapsed-projects",
    "poracode-sidebar-overlay",
    "poracode-panel",
    "poracode.blood.right-panel.split.v1",
    "poracode-right-panel-split-percent",
    "poracode.browser.keybindings.v1",
    "poracode-newsline-discovery",
    "poracode-newsline-highlights",
    "poracode-newsline-hidden",
    "poracode-feature-signals",
    "poracode-news-feed-cache",
    "poracode-changelog-seen-version",
    "poracode-changelog-ack-version",
    "poracode-whatsnew-hidden",
    "poracode-changelog-cache",
    "poracode.web-blood.boot.v1",
    "poracode-active-workspace",
    "poracode.webPushRegistrationActive",
    "poracode.browser.push-device-id.v1",
    "poracode.blood.sessions",
  ]),
);

export const ALLOWED_LEGACY_KEYS = Object.freeze(
  new Set([
    "poracode-app-v2",
    "poracode-thread-todo-dock-v1",
    "poracode-thread-history-notice-dock-v1",
    "poracode-thread-background-tasks-dock-v1",
  ]),
);

const REPLY_MODE = Object.freeze({
  ReadRecord: 1,
  WriteRecord: 2,
  DeleteRecord: 3,
  ReadLegacy: 4,
  RemoveLegacyIfMatch: 5,
});

function hasControl(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export function isValidScopePart(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 512 && !hasControl(value);
}

export function isDeniedStorageKey(key) {
  if (!isValidScopePart(key)) return true;
  if (DENIED_LOCAL_STORAGE_KEYS.has(key)) return true;
  for (const prefix of DENIED_LOCAL_STORAGE_PREFIXES) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

export function isLegacyKeyAllowed(key, allowedKeys = ALLOWED_LEGACY_KEYS) {
  if (isDeniedStorageKey(key)) return false;
  return allowedKeys.has(key);
}

export function scopedRecordKey(scope) {
  if (!scope || !isValidScopePart(scope.host) || isDeniedStorageKey(scope.name)) return null;
  return `${scope.host}\0${scope.name}`;
}

export function legacyPayloadFingerprint(raw) {
  let fnv = 0x811c9dc5;
  let djb2 = 5381;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    fnv ^= code;
    fnv = Math.imul(fnv, 0x01000193);
    djb2 = Math.imul(djb2, 33) ^ code;
  }
  return `${raw.length}:${(fnv >>> 0).toString(16)}:${(djb2 >>> 0).toString(16)}`;
}

function errorMessage(error, fallback) {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function createMetadataCacheAdapter(options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
  const maxRecordBytes = options.maxRecordBytes ?? METADATA_OPS_MAX_RECORD_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? METADATA_OPS_MAX_TOTAL_BYTES;
  const allowedLegacyKeys = options.allowedLegacyKeys ?? ALLOWED_LEGACY_KEYS;
  const now = options.now ?? (() => Date.now());
  const resolveIndexedDb = () =>
    "indexedDB" in options ? options.indexedDB : globalThis.indexedDB;
  const resolveLocalStorage = () =>
    "localStorage" in options ? options.localStorage : globalThis.localStorage;

  let databasePromise = null;
  let closed = false;

  function available() {
    try {
      const factory = resolveIndexedDb();
      return factory != null && typeof factory.open === "function";
    } catch {
      return false;
    }
  }

  function openDatabase() {
    if (closed) return Promise.reject(new Error("Browser metadata cache is closed."));
    const factory = resolveIndexedDb();
    if (!factory || typeof factory.open !== "function") {
      return Promise.reject(new Error("IndexedDB is not available."));
    }
    databasePromise ??= new Promise((resolve, reject) => {
      const request = factory.open(METADATA_CACHE_DB_NAME, DATABASE_VERSION);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`Opening the browser metadata cache timed out after ${timeoutMs} ms.`));
      }, timeoutMs);
      const claim = () => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        return true;
      };
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(METADATA_CACHE_STORE_NAME)) {
          db.createObjectStore(METADATA_CACHE_STORE_NAME, { keyPath: "key" });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (!claim() || closed) {
          db.close();
          return;
        }
        db.onversionchange = () => {
          db.close();
          databasePromise = null;
        };
        db.onclose = () => {
          databasePromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        if (!claim()) return;
        reject(request.error ?? new Error("Unable to open the browser metadata cache."));
      };
      request.onblocked = () => {
        if (!claim()) return;
        reject(new Error("Opening the browser metadata cache is blocked by another connection."));
      };
    }).catch((error) => {
      databasePromise = null;
      throw error;
    });
    return databasePromise;
  }

  function beginTransaction(db, mode, operation, reject) {
    const transaction = db.transaction(METADATA_CACHE_STORE_NAME, mode);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        transaction.abort();
      } catch {
        // Already finished; rejection below still settles the caller.
      }
      reject(new Error(`${operation} timed out after ${timeoutMs} ms.`));
    }, timeoutMs);
    return {
      transaction,
      timedOut: () => timedOut,
      clearDeadline: () => clearTimeout(timer),
    };
  }

  function sumOtherBytes(store, key, onDone, onError) {
    let total = 0;
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor === null) {
        onDone(total);
        return;
      }
      const record = cursor.value;
      if (cursor.primaryKey !== key && Number.isFinite(record?.bytes)) total += record.bytes;
      cursor.continue();
    };
    request.onerror = () =>
      onError(request.error ?? new Error("Unable to inspect the browser metadata cache."));
  }

  function runReadWriteTx(db, operation, fallbackError, abortError, body) {
    return new Promise((resolve, reject) => {
      const { transaction, timedOut, clearDeadline } = beginTransaction(
        db,
        "readwrite",
        operation,
        reject,
      );
      const store = transaction.objectStore(METADATA_CACHE_STORE_NAME);
      let result;
      const fail = (error) => {
        if (timedOut()) return;
        clearDeadline();
        try {
          transaction.abort();
        } catch {
          // Already finished; rejection below still settles the caller.
        }
        reject(error);
      };
      body(store, {
        timedOut,
        fail,
        setResult(next) {
          result = next;
        },
      });
      transaction.oncomplete = () => {
        if (timedOut()) return;
        clearDeadline();
        resolve(result);
      };
      transaction.onerror = () => {
        if (timedOut()) return;
        clearDeadline();
        reject(transaction.error ?? new Error(fallbackError));
      };
      transaction.onabort = () => {
        if (timedOut()) return;
        clearDeadline();
        reject(transaction.error ?? new Error(abortError));
      };
    });
  }

  async function readRecord(scope) {
    const key = scopedRecordKey(scope);
    if (!key) {
      return { kind: "failed", failed: true, message: "Refused metadata cache scope." };
    }
    const db = await openDatabase();
    const record = await new Promise((resolve, reject) => {
      const { transaction, timedOut, clearDeadline } = beginTransaction(
        db,
        "readonly",
        "Reading the browser metadata cache",
        reject,
      );
      const request = transaction.objectStore(METADATA_CACHE_STORE_NAME).get(key);
      request.onsuccess = () => {
        if (timedOut()) return;
        clearDeadline();
        resolve(request.result);
      };
      request.onerror = () => {
        if (timedOut()) return;
        clearDeadline();
        reject(request.error ?? new Error("Unable to read the browser metadata cache."));
      };
      transaction.onabort = () => {
        if (timedOut()) return;
        clearDeadline();
        reject(transaction.error ?? new Error("Browser metadata cache read aborted."));
      };
    });
    if (!record) return { kind: "missing" };
    if (record.formatVersion !== METADATA_OPS_RECORD_FORMAT_VERSION) {
      return { kind: "future", formatVersion: record.formatVersion };
    }
    return { kind: "record", record };
  }

  async function writeRecord(scope, input) {
    const key = scopedRecordKey(scope);
    if (!key) {
      return { kind: "failed", failed: true, message: "Refused metadata cache scope." };
    }
    if (
      !input ||
      !Number.isFinite(input.bytes) ||
      input.bytes < 0 ||
      input.bytes > maxRecordBytes
    ) {
      return {
        kind: "failed",
        failed: true,
        message: "Metadata cache record exceeds record byte limit.",
      };
    }
    const totalBudgetBytes = Number.isFinite(input.totalBudgetBytes)
      ? input.totalBudgetBytes
      : maxTotalBytes;
    const db = await openDatabase();
    return await runReadWriteTx(
      db,
      "Writing the browser metadata cache",
      "Unable to write the browser metadata cache.",
      "Browser metadata cache write aborted.",
      (store, { timedOut, fail, setResult }) => {
        setResult({ kind: "stale", revision: input.expectedRevision ?? 0 });
        const read = store.get(key);
        read.onsuccess = () => {
          if (timedOut()) return;
          const existing = read.result;
          if (
            existing !== undefined &&
            existing.formatVersion !== METADATA_OPS_RECORD_FORMAT_VERSION
          ) {
            setResult({ kind: "preserved", formatVersion: existing.formatVersion });
            return;
          }
          if (existing !== undefined && existing.revision !== (input.expectedRevision ?? 0)) {
            setResult({ kind: "stale", revision: existing.revision });
            return;
          }
          sumOtherBytes(
            store,
            key,
            (otherBytes) => {
              if (timedOut()) return;
              const totalBytes = otherBytes + input.bytes;
              if (totalBytes > totalBudgetBytes) {
                setResult({ kind: "over-budget", totalBytes });
                return;
              }
              const revision = (existing?.revision ?? 0) + 1;
              const stamp = now();
              const record = {
                key,
                formatVersion: METADATA_OPS_RECORD_FORMAT_VERSION,
                revision,
                updatedAt: stamp,
                bytes: input.bytes,
                value: input.value,
                ...(input.truncated ? { truncated: true } : {}),
                ...(input.droppedThreadCount
                  ? { droppedThreadCount: input.droppedThreadCount }
                  : {}),
                ...(input.migratedFrom
                  ? {
                      migratedFrom: input.migratedFrom,
                      migratedFingerprint: input.migratedFingerprint,
                      migratedAt: stamp,
                    }
                  : {}),
              };
              try {
                store.put(record);
              } catch (error) {
                fail(error);
                return;
              }
              setResult({
                kind: "committed",
                revision,
                formatVersion: METADATA_OPS_RECORD_FORMAT_VERSION,
                totalBytes,
              });
            },
            fail,
          );
        };
        read.onerror = () => fail(read.error ?? new Error("Unable to read the metadata record."));
      },
    );
  }

  async function deleteRecord(scope) {
    const key = scopedRecordKey(scope);
    if (!key) {
      return { kind: "failed", failed: true, message: "Refused metadata cache scope." };
    }
    const db = await openDatabase();
    return await runReadWriteTx(
      db,
      "Deleting the browser metadata cache",
      "Unable to delete the browser metadata cache.",
      "Browser metadata cache delete aborted.",
      (store, { timedOut, fail, setResult }) => {
        setResult({ kind: "missing" });
        const read = store.get(key);
        read.onsuccess = () => {
          if (timedOut()) return;
          const existing = read.result;
          if (existing === undefined) {
            setResult({ kind: "missing" });
            return;
          }
          if (existing.formatVersion !== METADATA_OPS_RECORD_FORMAT_VERSION) {
            setResult({ kind: "preserved", formatVersion: existing.formatVersion });
            return;
          }
          store.delete(key);
          setResult({ kind: "deleted" });
        };
        read.onerror = () => fail(read.error ?? new Error("Unable to read the metadata record."));
      },
    );
  }

  function readLegacy(name) {
    if (!isLegacyKeyAllowed(name, allowedLegacyKeys)) {
      return { hasRaw: false, refused: true };
    }
    try {
      const storage = resolveLocalStorage();
      const raw = storage?.getItem(name);
      return raw === null || raw === undefined ? { hasRaw: false } : { hasRaw: true, raw };
    } catch {
      return { hasRaw: false };
    }
  }

  function removeLegacyIfMatch(name, fingerprint) {
    if (!isLegacyKeyAllowed(name, allowedLegacyKeys)) {
      return { removed: false, refused: true };
    }
    if (typeof fingerprint !== "string" || fingerprint.length === 0) {
      return { removed: false };
    }
    try {
      const storage = resolveLocalStorage();
      const current = storage?.getItem(name);
      if (current === null || current === undefined) return { removed: false };
      if (legacyPayloadFingerprint(current) !== fingerprint) return { removed: false };
      storage.removeItem(name);
      return { removed: true };
    } catch {
      return { removed: false };
    }
  }

  async function purgeHost(host) {
    if (!isValidScopePart(host)) {
      return { deleted: 0, refused: true };
    }
    const prefix = `${host}\0`;
    const db = await openDatabase();
    return await runReadWriteTx(
      db,
      "Purging the browser metadata cache",
      "Unable to purge the browser metadata cache.",
      "Browser metadata cache purge aborted.",
      (store, { timedOut, fail, setResult }) => {
        const keys = [];
        let deleted = 0;
        setResult({ deleted });
        const request = store.openCursor();
        request.onsuccess = () => {
          if (timedOut()) return;
          const cursor = request.result;
          if (cursor === null) {
            for (const key of keys) {
              store.delete(key);
              deleted += 1;
            }
            setResult({ deleted });
            return;
          }
          const record = cursor.value;
          if (
            typeof cursor.primaryKey === "string" &&
            cursor.primaryKey.startsWith(prefix) &&
            record?.formatVersion === METADATA_OPS_RECORD_FORMAT_VERSION
          ) {
            keys.push(cursor.primaryKey);
          }
          cursor.continue();
        };
        request.onerror = () =>
          fail(request.error ?? new Error("Unable to purge the browser metadata cache."));
      },
    );
  }

  function close() {
    closed = true;
    const pending = databasePromise;
    databasePromise = null;
    if (pending) {
      void pending.then((db) => db.close()).catch(() => undefined);
    }
  }

  return {
    available,
    readRecord,
    writeRecord,
    deleteRecord,
    readLegacy,
    removeLegacyIfMatch,
    purgeHost,
    close,
  };
}

export function metadataCache(port, redraw, options = {}) {
  const adapter = createMetadataCacheAdapter(options);
  let closed = false;
  const inFlight = new Set();
  const hostPurges = new Map();

  try {
    port.metadataCacheAvailable?.(adapter.available());
  } catch {
    // Unavailable storage still lets the app operate in memory.
  }

  function reply(mode, effectId, payload) {
    if (closed) return;
    if (port.metadataCacheReply?.(mode, effectId, payload)) redraw();
  }

  async function runEffect(effect) {
    if (closed || !effect || typeof effect.id !== "number") return;
    const scope = effect.scope;
    const kind = effect.kind;
    if (kind === "PurgeHost") {
      try {
        await adapter.purgeHost(scope?.host);
      } catch {
        // Failed purge still leaves in-memory state cleared for the switched host.
      }
      return;
    }
    try {
      if (kind === "ReadRecord") {
        const result = await adapter.readRecord(scope);
        reply(REPLY_MODE.ReadRecord, effect.id, result);
      } else if (kind === "WriteRecord") {
        const result = await adapter.writeRecord(scope, effect.writeInput ?? effect.write_input);
        reply(REPLY_MODE.WriteRecord, effect.id, result);
      } else if (kind === "DeleteRecord") {
        const result = await adapter.deleteRecord(scope);
        reply(REPLY_MODE.DeleteRecord, effect.id, result);
      } else if (kind === "ReadLegacy") {
        const result = adapter.readLegacy(scope?.name);
        reply(REPLY_MODE.ReadLegacy, effect.id, {
          hasRaw: result.hasRaw,
          ...(result.hasRaw ? { raw: result.raw } : {}),
        });
      } else if (kind === "RemoveLegacyIfMatch") {
        adapter.removeLegacyIfMatch(scope?.name, effect.fingerprint);
        reply(REPLY_MODE.RemoveLegacyIfMatch, effect.id, {});
      }
    } catch (error) {
      const message = errorMessage(error, "Browser metadata cache operation failed.");
      if (kind === "ReadRecord") {
        reply(REPLY_MODE.ReadRecord, effect.id, { kind: "failed", failed: true, message });
      } else if (kind === "WriteRecord") {
        reply(REPLY_MODE.WriteRecord, effect.id, { kind: "failed", failed: true, message });
      } else if (kind === "DeleteRecord") {
        reply(REPLY_MODE.DeleteRecord, effect.id, { kind: "failed", failed: true, message });
      } else if (kind === "ReadLegacy") {
        reply(REPLY_MODE.ReadLegacy, effect.id, { hasRaw: false });
      } else if (kind === "RemoveLegacyIfMatch") {
        reply(REPLY_MODE.RemoveLegacyIfMatch, effect.id, {});
      }
    }
    if (!closed && scope && isValidScopePart(scope.host) && !isDeniedStorageKey(scope.name)) {
      queueMicrotask(() => {
        if (!closed && port.metadataCachePump?.(scope.host, scope.name)) redraw();
      });
    }
  }

  function drain() {
    if (closed) return;
    const effects = port.metadataCacheEffects?.();
    if (!Array.isArray(effects) || effects.length === 0) return;
    for (const effect of effects) {
      const host = effect?.scope?.host;
      const priorPurge = typeof host === "string" ? hostPurges.get(host) : undefined;
      const task = priorPurge ? priorPurge.then(() => runEffect(effect)) : runEffect(effect);
      if (effect?.kind === "PurgeHost" && typeof host === "string" && isValidScopePart(host)) {
        hostPurges.set(host, task);
        void task.finally(() => {
          if (hostPurges.get(host) === task) hostPurges.delete(host);
        });
      }
      inFlight.add(task);
      void task.finally(() => inFlight.delete(task));
    }
  }

  return {
    frame() {
      drain();
    },
    close() {
      closed = true;
      adapter.close();
    },
  };
}
