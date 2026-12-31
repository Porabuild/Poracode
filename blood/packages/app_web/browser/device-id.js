// Browser-local Web Push device identity. Stored in the browser's own
// localStorage, with a read-only fallback to the legacy IndexedDB preference.
// Only the ID goes to the paired owner as part of push registration.
const STORAGE_KEY = "poracode.browser.push-device-id.v1";
const LEGACY_DATABASE = "lightcode-mobile";
const LEGACY_STORE = "preferences";
const LEGACY_PREFERENCE_KEY = "pushDeviceId";

function readLegacyDeviceId(browser) {
  let factory;
  try {
    factory = browser.indexedDB;
  } catch {
    return Promise.resolve(null);
  }
  if (!factory || typeof factory.databases !== "function") return Promise.resolve(null);
  return (async () => {
    let databases;
    try {
      databases = await factory.databases();
    } catch {
      return null;
    }
    if (
      typeof databases?.some !== "function" ||
      !databases.some((database) => database?.name === LEGACY_DATABASE)
    )
      return null;

    return await new Promise((resolve) => {
      let database = null;
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (database) {
          try {
            database.close?.();
          } catch {
            /* A failed close cannot invalidate the identity. */
          }
        }
        resolve(value);
      };

      let request;
      try {
        request = factory.open(LEGACY_DATABASE);
      } catch {
        finish(null);
        return;
      }
      if (!request) {
        finish(null);
        return;
      }
      request.onerror = () => finish(null);
      request.onblocked = () => finish(null);
      request.onsuccess = () => {
        database = request.result;
        try {
          if (!database?.objectStoreNames?.contains?.(LEGACY_STORE)) {
            finish(null);
            return;
          }
          const transaction = database.transaction(LEGACY_STORE, "readonly");
          if (!transaction) {
            finish(null);
            return;
          }
          const read = transaction.objectStore(LEGACY_STORE).get(LEGACY_PREFERENCE_KEY);
          if (!read) {
            finish(null);
            return;
          }
          read.onerror = () => finish(null);
          read.onsuccess = () => {
            const value = read.result?.value;
            finish(typeof value === "string" && value ? value : null);
          };
          transaction.oncomplete = () => finish(null);
          transaction.onerror = () => finish(null);
          transaction.onabort = () => finish(null);
        } catch {
          finish(null);
        }
      };
    });
  })();
}

/**
 * Creates an isolated identity reader/writer for a browser-like environment.
 * The default singleton below is what the browser runtime imports.
 */
export function createBrowserDeviceId(browser = globalThis) {
  let deviceIdPromise = null;

  async function createOrReadDeviceId() {
    const stored = browser.localStorage.getItem(STORAGE_KEY);
    if (stored) return stored;
    const deviceId = (await readLegacyDeviceId(browser)) ?? browser.crypto.randomUUID();
    try {
      browser.localStorage.setItem(STORAGE_KEY, deviceId);
    } catch {
      /* Storage is optional; keep the session identity. */
    }
    return deviceId;
  }

  function getOrCreateBrowserDeviceId() {
    deviceIdPromise ??= createOrReadDeviceId().catch((error) => {
      deviceIdPromise = null;
      throw error;
    });
    return deviceIdPromise;
  }

  function resetBrowserDeviceIdForTest() {
    deviceIdPromise = null;
  }

  return { getOrCreateBrowserDeviceId, resetBrowserDeviceIdForTest };
}

export const { getOrCreateBrowserDeviceId, resetBrowserDeviceIdForTest } = createBrowserDeviceId();
