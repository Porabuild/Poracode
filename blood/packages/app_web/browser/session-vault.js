// Separate from the React database so the two apps never rotate, replace
// or remove one another's grants. The database never holds a pairing URL.
const DATABASE = "poracode.blood.sessions";
const STORE = "sessions";
const SCHEMA = 1;
const TIMEOUT = 10000;
const encoder = new TextEncoder();

function unavailable() {
  return new Error("Session storage unavailable");
}

function openDatabase(factory) {
  return new Promise((resolve, reject) => {
    const request = factory.open(DATABASE, SCHEMA);
    let settled = false;
    const finish = (db) => {
      if (settled) {
        db?.close();
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (db) resolve(db);
      else {
        try {
          request.transaction?.abort();
        } catch {
          // A blocked or completed open may have no active upgrade.
        }
        reject(unavailable());
      }
    };
    const timer = setTimeout(() => finish(), TIMEOUT);
    request.onerror = request.onblocked = () => finish();
    request.onupgradeneeded = () => {
      try {
        if (settled) request.transaction.abort();
        else if (!request.result.objectStoreNames.contains(STORE))
          request.result.createObjectStore(STORE);
      } catch {
        finish();
      }
    };
    request.onsuccess = () => {
      try {
        finish(request.result);
      } catch {
        finish();
      }
    };
  });
}

// Read, compare and mutate in one synchronous transaction callback. Only
// a completed transaction is a committed write. No awaits inside a write.
async function withRecord(factory, scope, mode, action) {
  const db = await openDatabase(factory);
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const store = tx.objectStore(STORE);
      const request = store.get(scope);
      let result;
      let done = false;
      const fail = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          tx.abort();
        } catch {
          // An abort event or version change may already have closed it.
        }
        reject(unavailable());
      };
      const timer = setTimeout(fail, TIMEOUT);
      tx.onerror = tx.onabort = request.onerror = db.onclose = db.onversionchange = fail;
      tx.oncomplete = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(result);
      };
      request.onsuccess = () => {
        if (done) return;
        try {
          result = action(request.result, store);
        } catch {
          fail();
        }
      };
    });
  } finally {
    db.close();
  }
}

function sameVersion(stored, seen) {
  return !seen
    ? stored === undefined
    : stored?.format === SCHEMA && stored.pair === seen.pair && stored.revision === seen.revision;
}

function stamp({ pair, revision }) {
  if (![pair, revision].every((id) => typeof id === "string" && /^[a-f0-9-]{36}$/u.test(id)))
    throw unavailable();
  return { pair, revision };
}

function params(scope, { pair, revision, iv }) {
  return {
    name: "AES-GCM",
    iv,
    additionalData: encoder.encode(JSON.stringify([SCHEMA, scope, pair, revision])),
  };
}

// A fresh, non-extractable key travels with each committed ciphertext.
// The slot name and revision are authenticated together with the bytes.
export function sessionVault(scope, browser = globalThis) {
  const factory = browser.indexedDB;
  const crypto = browser.crypto;
  if (!browser.isSecureContext || !crypto?.subtle || !crypto.randomUUID || !factory)
    throw unavailable();

  const read = () => withRecord(factory, scope, "readonly", (value) => value);
  return {
    async read() {
      const row = await read();
      if (row === undefined) return null;
      const version = stamp(row);
      if (
        row.format !== SCHEMA ||
        row.key?.extractable !== false ||
        row.key.type !== "secret" ||
        row.key.algorithm.name !== "AES-GCM" ||
        row.key.algorithm.length !== 256 ||
        !(row.iv instanceof Uint8Array) ||
        row.iv.length !== 12 ||
        !(row.data instanceof ArrayBuffer) ||
        row.data.byteLength <= 16 ||
        row.data.byteLength > 65552
      )
        throw unavailable();
      const raw = await crypto.subtle.decrypt(params(scope, row), row.key, row.data);
      const bytes = new Uint8Array(raw);
      // A slow decrypt cannot revive a record removed in another tab.
      try {
        if (!sameVersion(await read(), version)) throw unavailable();
      } catch (error) {
        bytes.fill(0);
        throw error;
      }
      return { version, bytes };
    },
    async save(bytes, observed, initial, current) {
      if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 65536)
        throw unavailable();
      const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
        "encrypt",
        "decrypt",
      ]);
      const next = {
        format: SCHEMA,
        pair: initial ? crypto.randomUUID() : observed.pair,
        revision: crypto.randomUUID(),
        key,
        iv: crypto.getRandomValues(new Uint8Array(12)),
      };
      next.data = await crypto.subtle.encrypt(params(scope, next), key, bytes);
      return withRecord(factory, scope, "readwrite", (existing, store) => {
        if (!current() || !sameVersion(existing, observed)) return null;
        store.put(next, scope);
        return stamp(next);
      });
    },
    forget(observed) {
      if (!observed) return false;
      return withRecord(factory, scope, "readwrite", (existing, store) => {
        if (!sameVersion(existing, observed)) return false;
        store.delete(scope);
        return true;
      });
    },
  };
}
