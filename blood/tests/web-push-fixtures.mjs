function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  const calls = [];
  return {
    calls,
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      calls.push(["set", key, String(value)]);
      values.set(key, String(value));
    },
    removeItem(key) {
      calls.push(["remove", key]);
      values.delete(key);
    },
    snapshot() {
      return Object.fromEntries(values);
    },
  };
}

function eventTarget() {
  const listeners = new Map();
  const dispatched = [];
  return {
    listeners,
    dispatched,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      dispatched.push(event);
      const set = listeners.get(event?.type);
      if (set) {
        for (const fn of [...set]) fn.call(this, event);
      }
      return true;
    },
    count(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function fakeWindow(extra = {}) {
  return Object.assign(eventTarget(), extra);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(predicate, label = "condition", timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function domError(name, message = name) {
  if (typeof DOMException === "function") return new DOMException(message, name);
  const error = new Error(message);
  error.name = name;
  return error;
}

function keyBytes(bytes) {
  return Uint8Array.from(bytes).buffer;
}

function makeSubscription(options = {}) {
  const appKey = options.appKey !== undefined ? options.appKey : keyBytes([1, 2, 3]);
  const endpoint = options.endpoint ?? "https://web.push.apple.com/subscription-1";
  const p256dh = options.p256dh ?? "p256dh-key";
  const auth = options.auth ?? "auth-key";
  const expirationTime = options.expirationTime !== undefined ? options.expirationTime : null;
  const state = { unsubscribeCalls: 0 };
  const unsubscribe =
    options.unsubscribe ??
    (async () => {
      state.unsubscribeCalls += 1;
      if (typeof options.onUnsubscribe === "function") options.onUnsubscribe();
      return true;
    });
  return {
    options: options.options !== undefined ? options.options : { applicationServerKey: appKey },
    toJSON:
      options.toJSON !== undefined
        ? options.toJSON
        : () => ({
            endpoint,
            expirationTime,
            keys: { p256dh, auth },
          }),
    unsubscribe,
    state,
  };
}

function makePushEnv(options = {}) {
  let current = options.subscription ?? null;
  const calls = { getSubscription: [], subscribe: [] };
  const registration = { pushManager: null };
  const subscribe =
    options.subscribe ??
    (async (init) => {
      calls.subscribe.push(init);
      let subscription;
      subscription = makeSubscription({
        appKey: init && init.applicationServerKey,
        ...(options.subscriptionOptions ?? {}),
        onUnsubscribe:
          options.subscriptionOptions?.onUnsubscribe ??
          (() => {
            if (current === subscription) current = null;
          }),
      });
      current = subscription;
      return subscription;
    });
  const getSubscription =
    options.getSubscription ??
    (async () => {
      calls.getSubscription.push(true);
      return current;
    });
  const pushManager = options.pushManager ?? { getSubscription, subscribe };
  registration.pushManager = pushManager;
  const ready = options.ready ?? Promise.resolve(registration);
  return {
    serviceWorker: { ready },
    registration,
    pushManager,
    calls,
    setCurrent(value) {
      current = value;
    },
    getCurrent() {
      return current;
    },
  };
}

function makeBrowser(options = {}) {
  const storage = options.storage !== undefined ? options.storage : memoryStorage();
  const window = options.window !== undefined ? options.window : fakeWindow();
  const userAgent = options.userAgent ?? "Mozilla/5.0 (X11; Linux x86_64)";
  const maxTouchPoints = options.maxTouchPoints ?? 0;
  const navigator =
    options.navigator !== undefined
      ? options.navigator
      : {
          userAgent,
          maxTouchPoints,
          serviceWorker: options.serviceWorker !== undefined ? options.serviceWorker : {},
          ...(options.permissions !== undefined ? { permissions: options.permissions } : {}),
        };
  if (navigator && options.navigatorStandalone !== undefined) {
    navigator.standalone = options.navigatorStandalone;
  }
  const Notification =
    options.Notification !== undefined
      ? options.Notification
      : {
          permission: options.permission ?? "granted",
          requestPermission: options.requestPermission ?? (() => Promise.resolve("granted")),
        };
  const PushManager =
    options.PushManager !== undefined ? options.PushManager : class PushManager {};
  const browser = {
    Notification,
    PushManager,
    navigator,
    window,
    localStorage: storage,
    matchMedia:
      options.matchMedia !== undefined
        ? options.matchMedia
        : (query) => ({
            matches: query === "(display-mode: standalone)" ? Boolean(options.standalone) : false,
          }),
  };
  if (options.setTimeout !== undefined) browser.setTimeout = options.setTimeout;
  if (options.clearTimeout !== undefined) browser.clearTimeout = options.clearTimeout;
  if (options.console !== undefined) browser.console = options.console;
  return browser;
}

function makeHost(options = {}) {
  const calls = { config: 0, register: [], unregister: [] };
  const host = {
    calls,
    async webPushConfig() {
      calls.config += 1;
      if (typeof options.config === "function") return options.config();
      return { publicKey: options.publicKey ?? "AQID" };
    },
    async registerPush(registration) {
      calls.register.push(registration);
      if (typeof options.register === "function") return options.register(registration);
    },
    async unregisterPush(deviceId) {
      calls.unregister.push(deviceId);
      if (typeof options.unregister === "function") return options.unregister(deviceId);
    },
  };
  return host;
}

export {
  memoryStorage,
  eventTarget,
  fakeWindow,
  deferred,
  flush,
  waitFor,
  domError,
  keyBytes,
  makeSubscription,
  makePushEnv,
  makeBrowser,
  makeHost,
};
