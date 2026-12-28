import {
  defaultBrowser,
  optionStorage,
  readNotificationPermission,
  readServiceWorker,
  safeGet,
  supportsWebPushRegistration,
  writeActive,
} from "./push-permission.js";

export const SUBSCRIBE_RETRY_DELAYS_MS = Object.freeze([250, 750, 1500]);

const INCOMPLETE_SUBSCRIPTION = "Browser returned an incomplete Web Push subscription.";
const INVALID_SUBSCRIPTION = "Browser returned an invalid Web Push subscription.";

class RegistrationCancelledError extends Error {
  constructor() {
    super("Web Push registration was cancelled.");
    this.name = "AbortError";
  }
}

function decodeApplicationServerKey(value, browser = defaultBrowser()) {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError("A Web Push application server key is required.");
  }
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) {
    throw new TypeError("Invalid Web Push application server key.");
  }
  const unpadded = value.replace(/=+$/, "");
  if (unpadded.length === 0 || unpadded.length % 4 === 1) {
    throw new TypeError("Invalid Web Push application server key.");
  }
  const requiredPadding = (4 - (unpadded.length % 4)) % 4;
  if (value.length > unpadded.length && value.length !== unpadded.length + requiredPadding) {
    throw new TypeError("Invalid Web Push application server key.");
  }
  const padding = "=".repeat(requiredPadding);
  const base64 = (unpadded + padding).replace(/-/g, "+").replace(/_/g, "/");
  const atobFunction = safeGet(browser, "atob");
  const decode =
    typeof atobFunction === "function"
      ? (input) => atobFunction.call(browser, input)
      : typeof globalThis.atob === "function"
        ? (input) => globalThis.atob(input)
        : null;
  if (!decode) throw new TypeError("Base64 decoding is unavailable.");
  let decoded;
  try {
    decoded = decode(base64);
  } catch {
    throw new TypeError("Invalid Web Push application server key.");
  }
  if (typeof decoded !== "string" || decoded.length === 0) {
    throw new TypeError("Invalid Web Push application server key.");
  }
  const bytes = new Uint8Array(new ArrayBuffer(decoded.length));
  for (let index = 0; index < decoded.length; index += 1) {
    bytes[index] = decoded.charCodeAt(index);
  }
  return bytes;
}

function sameApplicationServerKey(current, expected) {
  if (current == null || expected == null) return false;
  let bytes;
  try {
    if (ArrayBuffer.isView(current)) {
      bytes = new Uint8Array(current.buffer, current.byteOffset, current.byteLength);
    } else {
      bytes = new Uint8Array(current);
    }
  } catch {
    return false;
  }
  if (bytes.length !== expected.length) return false;
  for (let index = 0; index < expected.length; index += 1) {
    if (bytes[index] !== expected[index]) return false;
  }
  return true;
}

function serializeSubscription(subscription) {
  let json;
  try {
    if (
      subscription == null ||
      typeof subscription !== "object" ||
      typeof subscription.toJSON !== "function"
    ) {
      throw new Error(INCOMPLETE_SUBSCRIPTION);
    }
    json = subscription.toJSON();
  } catch (error) {
    if (error instanceof Error && error.message === INCOMPLETE_SUBSCRIPTION) throw error;
    throw error;
  }
  if (json == null || typeof json !== "object") throw new Error(INCOMPLETE_SUBSCRIPTION);
  let endpoint;
  let expirationTime;
  let keys;
  try {
    endpoint = json.endpoint;
    expirationTime = json.expirationTime;
    keys = json.keys;
  } catch {
    throw new Error(INCOMPLETE_SUBSCRIPTION);
  }
  let p256dh;
  let auth;
  try {
    p256dh = keys != null && typeof keys === "object" ? keys.p256dh : undefined;
    auth = keys != null && typeof keys === "object" ? keys.auth : undefined;
  } catch {
    p256dh = undefined;
    auth = undefined;
  }
  if (
    typeof endpoint !== "string" ||
    endpoint.length === 0 ||
    typeof p256dh !== "string" ||
    p256dh.length === 0 ||
    typeof auth !== "string" ||
    auth.length === 0
  ) {
    throw new Error(INCOMPLETE_SUBSCRIPTION);
  }
  let secureEndpoint = false;
  if (typeof URL === "function") {
    try {
      secureEndpoint = new URL(endpoint).protocol === "https:";
    } catch {
      secureEndpoint = false;
    }
  } else {
    secureEndpoint = endpoint.startsWith("https://");
  }
  if (!secureEndpoint) throw new Error(INVALID_SUBSCRIPTION);
  const normalizedExpiration = expirationTime ?? null;
  if (
    normalizedExpiration !== null &&
    (typeof normalizedExpiration !== "number" ||
      !Number.isInteger(normalizedExpiration) ||
      normalizedExpiration < 0)
  ) {
    throw new Error(INVALID_SUBSCRIPTION);
  }
  return {
    endpoint,
    expirationTime: normalizedExpiration,
    keys: { p256dh, auth },
  };
}

function subscriptionApplicationServerKey(subscription) {
  if (subscription == null || typeof subscription !== "object") return null;
  const options = safeGet(subscription, "options");
  if (options == null || typeof options !== "object") return null;
  const key = safeGet(options, "applicationServerKey");
  return key ?? null;
}

function isTransientSubscriptionError(error) {
  if (error == null) return false;
  const name = safeGet(error, "name");
  return name === "AbortError" || name === "NotAllowedError";
}

function timerFunctions(browser) {
  const set = safeGet(browser, "setTimeout");
  const clear = safeGet(browser, "clearTimeout");
  const globalSet = typeof globalThis.setTimeout === "function" ? globalThis.setTimeout : null;
  const globalClear =
    typeof globalThis.clearTimeout === "function" ? globalThis.clearTimeout : null;
  return {
    set:
      typeof set === "function"
        ? (callback, milliseconds) => set.call(browser, callback, milliseconds)
        : globalSet
          ? (callback, milliseconds) => globalSet.call(globalThis, callback, milliseconds)
          : null,
    clear:
      typeof clear === "function"
        ? (handle) => clear.call(browser, handle)
        : globalClear
          ? (handle) => globalClear.call(globalThis, handle)
          : null,
  };
}

function cancellableDelay(milliseconds, signal, browser) {
  if (signal && signal.aborted) return Promise.reject(new RegistrationCancelledError());
  return new Promise((resolve, reject) => {
    const timers = timerFunctions(browser);
    if (!timers.set) {
      reject(new Error("Timers are unavailable."));
      return;
    }
    let settled = false;
    let timer;
    function detach() {
      if (signal && typeof signal.removeEventListener === "function") {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {
          /* ignore hostile signal */
        }
      }
    }
    function onAbort() {
      if (settled) return;
      settled = true;
      try {
        if (timers.clear) timers.clear(timer);
      } catch {
        /* ignore hostile timer */
      }
      detach();
      reject(new RegistrationCancelledError());
    }
    function done() {
      if (settled) return;
      settled = true;
      detach();
      resolve();
    }
    try {
      timer = timers.set(done, Math.max(0, Number(milliseconds) || 0));
    } catch (error) {
      settled = true;
      reject(error);
      return;
    }
    if (signal && typeof signal.addEventListener === "function") {
      try {
        signal.addEventListener("abort", onAbort, { once: true });
      } catch {
        /* ignore hostile signal */
      }
    }
    if (signal && signal.aborted) onAbort();
  });
}

function normalizeRetryDelays(value) {
  if (!Array.isArray(value)) return SUBSCRIBE_RETRY_DELAYS_MS;
  const delays = [];
  for (const delay of value) {
    if (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0) break;
    delays.push(delay);
  }
  return delays;
}

async function subscribeWithPermissionRetry(pushManager, applicationServerKey, context) {
  const { browser, signal, stopped, delays } = context;
  for (let attempt = 0; ; attempt += 1) {
    if (stopped()) throw new RegistrationCancelledError();
    try {
      const subscription = await pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });
      if (stopped()) throw new RegistrationCancelledError();
      return subscription;
    } catch (error) {
      if (error instanceof RegistrationCancelledError) throw error;
      if (stopped()) throw new RegistrationCancelledError();
      const retryDelay = delays[attempt];
      // Mobile WebKit can resolve Notification.requestPermission() before the
      // push daemon observes the new authorization. A bounded backoff bridges
      // that propagation window without retrying permanent denials or keys.
      if (
        retryDelay === undefined ||
        readNotificationPermission(browser) !== "granted" ||
        !isTransientSubscriptionError(error)
      ) {
        throw error;
      }
      await cancellableDelay(retryDelay, signal, browser);
      if (stopped()) throw new RegistrationCancelledError();
    }
  }
}

export function hostMethod(host, name) {
  if (host == null) return undefined;
  const method = safeGet(host, name);
  return typeof method === "function" ? method : undefined;
}

/**
 * Register (or refresh) the installed web app's Push API subscription against
 * the active paired desktop through an injected scoped host interface.
 *
 * @param {{ webPushConfig(): Promise<{publicKey: string}>, registerPush(registration: object): Promise<unknown> }} host
 * @param {{ deviceId: string, appVersion?: string }} input
 * @param {{ browser?: object, storage?: object, isCurrent?: () => boolean, signal?: AbortSignal, retryDelaysMs?: number[], onStaleRegistration?: () => void }} [options]
 * @returns {Promise<boolean>}
 */
export async function syncWebPushRegistration(host, input, options = {}) {
  const browser = options.browser != null ? options.browser : defaultBrowser();
  const storage = optionStorage(browser, options);
  const signal = options.signal;
  const isCurrent = typeof options.isCurrent === "function" ? options.isCurrent : undefined;
  const stopped = () => Boolean(signal && signal.aborted) || (isCurrent ? !isCurrent() : false);
  const markInactive = () => {
    if (!stopped()) writeActive(false, storage);
  };
  if (stopped()) return false;
  if (!supportsWebPushRegistration(browser) || readNotificationPermission(browser) !== "granted") {
    markInactive();
    return false;
  }
  if (!hostMethod(host, "webPushConfig") || !hostMethod(host, "registerPush")) {
    throw new TypeError("A scoped Web Push host with webPushConfig and registerPush is required.");
  }
  const deviceId = safeGet(input, "deviceId");
  if (typeof deviceId !== "string" || deviceId.length === 0) {
    throw new TypeError("A Web Push device identity is required.");
  }
  const appVersion = safeGet(input, "appVersion");
  const serviceWorker = readServiceWorker(browser);
  if (!serviceWorker) throw new Error("Service workers are unavailable.");
  let config;
  let registration;
  try {
    [config, registration] = await Promise.all([
      (async () => host.webPushConfig())(),
      (async () => serviceWorker.ready)(),
    ]);
  } catch (error) {
    if (stopped()) return false;
    throw error;
  }
  if (stopped()) return false;
  const publicKey =
    config != null && typeof config === "object" ? safeGet(config, "publicKey") : undefined;
  if (typeof publicKey !== "string" || publicKey.length === 0) {
    throw new TypeError("A Web Push application server key is required.");
  }
  const applicationServerKey = decodeApplicationServerKey(publicKey, browser);
  const pushManager = registration != null ? safeGet(registration, "pushManager") : undefined;
  if (pushManager == null) throw new Error("The service worker registration has no push manager.");
  if (
    typeof safeGet(pushManager, "getSubscription") !== "function" ||
    typeof safeGet(pushManager, "subscribe") !== "function"
  ) {
    throw new Error("The browser does not expose a Push API subscription manager.");
  }
  let subscription;
  try {
    subscription = await pushManager.getSubscription();
  } catch (error) {
    if (stopped()) return false;
    throw error;
  }
  if (stopped()) return false;
  if (subscription != null) {
    if (
      !sameApplicationServerKey(
        subscriptionApplicationServerKey(subscription),
        applicationServerKey,
      )
    ) {
      if (stopped()) return false;
      const unsubscribe = safeGet(subscription, "unsubscribe");
      if (typeof unsubscribe !== "function") {
        throw new Error("The browser returned a subscription that cannot be replaced.");
      }
      try {
        await unsubscribe.call(subscription);
      } catch (error) {
        if (stopped()) return false;
        throw error;
      }
      if (stopped()) return false;
      subscription = null;
    }
  }
  if (subscription == null) {
    const delays = normalizeRetryDelays(options.retryDelaysMs);
    try {
      subscription = await subscribeWithPermissionRetry(pushManager, applicationServerKey, {
        browser,
        signal,
        stopped,
        delays,
      });
    } catch (error) {
      if (error instanceof RegistrationCancelledError || stopped()) return false;
      throw error;
    }
    if (stopped()) return false;
  }
  const serialized = serializeSubscription(subscription);
  if (stopped()) return false;
  const registrationPayload = {
    deviceId,
    platform: "web",
    webPushSubscription: serialized,
    webAppBasePath: "/",
    ...(appVersion ? { appVersion } : {}),
  };
  try {
    await host.registerPush(registrationPayload);
  } catch (error) {
    if (stopped()) return false;
    throw error;
  }
  if (stopped()) {
    if (typeof options.onStaleRegistration === "function") {
      try {
        options.onStaleRegistration();
      } catch {
        /* best-effort stale cleanup */
      }
    }
    return false;
  }
  writeActive(true, storage);
  return true;
}

export async function releaseBrowserSubscription(browser) {
  const serviceWorker = readServiceWorker(browser);
  if (!serviceWorker) return;
  let subscription = null;
  try {
    let ready;
    try {
      ready = serviceWorker.ready;
    } catch {
      return;
    }
    if (ready == null) return;
    const registration = await ready;
    const pushManager = registration != null ? safeGet(registration, "pushManager") : undefined;
    if (pushManager == null) return;
    const getSubscription = safeGet(pushManager, "getSubscription");
    if (typeof getSubscription !== "function") return;
    const current = await pushManager.getSubscription();
    subscription = current ?? null;
  } catch {
    subscription = null;
  }
  if (subscription == null) return;
  const unsubscribe = safeGet(subscription, "unsubscribe");
  if (typeof unsubscribe !== "function") return;
  try {
    await unsubscribe.call(subscription);
  } catch {
    /* Browser subscription cleanup is best effort. */
  }
}

/**
 * Drop both the desktop push record and the browser Push API subscription.
 *
 * @param {{ unregisterPush(deviceId: string): Promise<unknown> }} host
 * @param {string} deviceId
 * @param {{ browser?: object, storage?: object, isCurrent?: () => boolean }} [options]
 */
export async function unregisterWebPush(host, deviceId, options = {}) {
  const browser = options.browser != null ? options.browser : defaultBrowser();
  const storage = optionStorage(browser, options);
  const isCurrent = typeof options.isCurrent === "function" ? options.isCurrent : undefined;
  if (isCurrent && !isCurrent()) return;
  if (typeof deviceId !== "string" || deviceId.length === 0) {
    throw new TypeError("A Web Push device identity is required.");
  }
  if (!hostMethod(host, "unregisterPush")) {
    throw new TypeError("A scoped Web Push host with unregisterPush is required.");
  }
  writeActive(false, storage);
  await Promise.allSettled([
    Promise.resolve().then(() => host.unregisterPush(deviceId)),
    releaseBrowserSubscription(browser),
  ]);
}
