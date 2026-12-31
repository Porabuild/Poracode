import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT,
  SUBSCRIBE_RETRY_DELAYS_MS,
  WEB_PUSH_ACTIVE_STORAGE_KEY,
  requestBrowserNotificationPermission,
  shouldPromptForWebPushPermission,
  supportsWebPushRegistration,
  syncWebPushRegistration,
  unregisterWebPush,
} from "../packages/app_web/browser/web-push.js";
import {
  memoryStorage,
  fakeWindow,
  deferred,
  waitFor,
  domError,
  keyBytes,
  makeSubscription,
  makePushEnv,
  makeBrowser,
  makeHost,
} from "./web-push-fixtures.mjs";

await test("web push: supports PushManager in standard desktop tabs while keeping standalone gate on iOS WebKit", () => {
  assert.equal(supportsWebPushRegistration(makeBrowser({ standalone: false })), true);
  assert.equal(
    supportsWebPushRegistration(
      makeBrowser({
        userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0",
        standalone: false,
      }),
    ),
    true,
  );
  const iphone = makeBrowser({
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15",
    standalone: false,
  });
  assert.equal(supportsWebPushRegistration(iphone), false);
  const iphoneStandalone = makeBrowser({
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15",
    standalone: true,
  });
  assert.equal(supportsWebPushRegistration(iphoneStandalone), true);
  const iosStandaloneProperty = makeBrowser({
    userAgent: "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15",
    standalone: false,
    navigatorStandalone: true,
  });
  assert.equal(supportsWebPushRegistration(iosStandaloneProperty), true);
  const macWithTouch = makeBrowser({
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
    maxTouchPoints: 5,
    standalone: false,
  });
  assert.equal(supportsWebPushRegistration(macWithTouch), false);
  const macDesktop = makeBrowser({
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
    maxTouchPoints: 0,
    standalone: false,
  });
  assert.equal(supportsWebPushRegistration(macDesktop), true);
  assert.equal(supportsWebPushRegistration(makeBrowser({ serviceWorker: null })), false);
  assert.equal(supportsWebPushRegistration(makeBrowser({ PushManager: null })), false);
  assert.equal(supportsWebPushRegistration(makeBrowser({ Notification: null })), false);
  assert.equal(supportsWebPushRegistration(makeBrowser({ navigator: null })), false);
});

await test("web push: reuses the browser subscription and registers it with the desktop", async () => {
  const storage = memoryStorage();
  const subscription = makeSubscription({ appKey: keyBytes([1, 2, 3]) });
  const env = makePushEnv({ subscription });
  const browser = makeBrowser({ storage, serviceWorker: env.serviceWorker, permission: "granted" });
  const host = makeHost({ publicKey: "AQID" });

  const synced = await syncWebPushRegistration(host, { deviceId: "browser-1234" }, { browser });

  assert.equal(synced, true);
  assert.equal(env.calls.subscribe.length, 0);
  assert.equal(host.calls.config, 1);
  assert.deepEqual(host.calls.register, [
    {
      deviceId: "browser-1234",
      platform: "web",
      webPushSubscription: {
        endpoint: "https://web.push.apple.com/subscription-1",
        expirationTime: null,
        keys: { p256dh: "p256dh-key", auth: "auth-key" },
      },
      webAppBasePath: "/",
    },
  ]);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), "1");
});

await test("web push: replaces a subscription created with an old VAPID key", async () => {
  const old = makeSubscription({ appKey: keyBytes([9]) });
  const env = makePushEnv({ subscription: old });
  const browser = makeBrowser({ serviceWorker: env.serviceWorker, permission: "granted" });
  const host = makeHost({ publicKey: "AQID" });

  const synced = await syncWebPushRegistration(host, { deviceId: "browser-1234" }, { browser });

  assert.equal(synced, true);
  assert.equal(old.state.unsubscribeCalls, 1);
  assert.equal(env.calls.subscribe.length, 1);
  assert.deepEqual(env.calls.subscribe[0], {
    userVisibleOnly: true,
    applicationServerKey: Uint8Array.from([1, 2, 3]),
  });
  assert.equal(host.calls.register.length, 1);
});

await test("web push: retries the transient iOS permission propagation failure", async () => {
  assert.deepEqual([...SUBSCRIBE_RETRY_DELAYS_MS], [250, 750, 1500]);
  const replacement = makeSubscription({ appKey: keyBytes([1, 2, 3]) });
  let attempts = 0;
  let env;
  env = makePushEnv({
    subscription: null,
    subscribe: async () => {
      attempts += 1;
      if (attempts === 1) throw domError("NotAllowedError", "Permission has not propagated");
      env.setCurrent(replacement);
      return replacement;
    },
  });
  const browser = makeBrowser({ serviceWorker: env.serviceWorker, permission: "granted" });
  const host = makeHost({ publicKey: "AQID" });

  const synced = await syncWebPushRegistration(host, { deviceId: "browser-1234" }, { browser });

  assert.equal(synced, true);
  assert.equal(attempts, 2);
  assert.equal(host.calls.register.length, 1);
  assert.equal(browser.localStorage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), "1");
});

await test("web push: does not retry a permanent subscription error", async () => {
  const error = domError("InvalidAccessError", "Invalid application server key");
  let attempts = 0;
  const env = makePushEnv({
    subscription: null,
    subscribe: async () => {
      attempts += 1;
      throw error;
    },
  });
  const browser = makeBrowser({ serviceWorker: env.serviceWorker, permission: "granted" });
  const host = makeHost({ publicKey: "AQID" });

  await assert.rejects(
    syncWebPushRegistration(host, { deviceId: "browser-1234" }, { browser }),
    (caught) => caught === error,
  );
  assert.equal(attempts, 1);
  assert.equal(host.calls.register.length, 0);
});

await test("web push: unregisters both the desktop record and browser subscription", async () => {
  const storage = memoryStorage({ [WEB_PUSH_ACTIVE_STORAGE_KEY]: "1" });
  const subscription = makeSubscription();
  const env = makePushEnv({ subscription });
  const browser = makeBrowser({ storage, serviceWorker: env.serviceWorker });
  const host = makeHost();

  await unregisterWebPush(host, "browser-1234", { browser });

  assert.deepEqual(host.calls.unregister, ["browser-1234"]);
  assert.equal(subscription.state.unsubscribeCalls, 1);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);
});

await test("web push prompt policy: stays out of plain browser tabs and unsupported browsers", () => {
  const desktopDefault = makeBrowser({ permission: "default", standalone: false });
  assert.equal(shouldPromptForWebPushPermission(true, desktopDefault), true);
  const unsupported = makeBrowser({ permission: "default", serviceWorker: null });
  assert.equal(shouldPromptForWebPushPermission(true, unsupported), false);
  const iphoneTab = makeBrowser({
    permission: "default",
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15",
    standalone: false,
  });
  assert.equal(shouldPromptForWebPushPermission(true, iphoneTab), false);
  assert.equal(
    shouldPromptForWebPushPermission(true, makeBrowser({ permission: "granted" })),
    false,
  );
  assert.equal(
    shouldPromptForWebPushPermission(true, makeBrowser({ permission: "denied" })),
    false,
  );
});

await test("web push prompt policy: does not ask when notifications are disabled", () => {
  assert.equal(
    shouldPromptForWebPushPermission(false, makeBrowser({ permission: "default" })),
    false,
  );
  const installedIphone = makeBrowser({
    permission: "default",
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15",
    standalone: true,
  });
  assert.equal(shouldPromptForWebPushPermission(false, installedIphone), false);
  assert.equal(shouldPromptForWebPushPermission(true, installedIphone), true);
});

await test("browser notification permission: resolves the granted permission and dispatches the change event", async () => {
  const window = fakeWindow();
  let calls = 0;
  let receiver;
  const notification = {
    permission: "default",
    requestPermission() {
      calls += 1;
      receiver = this;
      return Promise.resolve("granted");
    },
  };
  const browser = { Notification: notification, window };

  const permission = await requestBrowserNotificationPermission(browser);

  assert.equal(permission, "granted");
  assert.equal(calls, 1);
  assert.equal(receiver, notification);
  assert.deepEqual(
    window.dispatched.map((event) => event.type),
    [BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT],
  );
});

await test("browser notification permission: treats a rejected request as undecided instead of rejecting", async () => {
  const window = fakeWindow();
  const browser = {
    Notification: {
      permission: "default",
      requestPermission: () => Promise.reject(domError("NotAllowedError", "denied")),
    },
    window,
  };

  assert.equal(await requestBrowserNotificationPermission(browser), "default");
  assert.deepEqual(window.dispatched, []);
});

await test("browser notification permission: treats a synchronous throw as undecided", async () => {
  const window = fakeWindow();
  const browser = {
    Notification: {
      permission: "default",
      requestPermission() {
        throw domError("NotAllowedError", "denied");
      },
    },
    window,
  };

  assert.equal(await requestBrowserNotificationPermission(browser), "default");
  assert.deepEqual(window.dispatched, []);
});

await test("browser notification permission: returns a current fallback when Notification is missing or requestPermission is not callable", async () => {
  assert.equal(await requestBrowserNotificationPermission({}), "denied");
  const window = fakeWindow();
  assert.equal(
    await requestBrowserNotificationPermission({
      Notification: { permission: "default" },
      window,
    }),
    "default",
  );
  assert.equal(
    await requestBrowserNotificationPermission({
      Notification: { permission: "denied", requestPermission: () => "granted" },
      window,
    }),
    "denied",
  );
  assert.deepEqual(window.dispatched, []);
});

await test("web push: validates VAPID application server keys and malformed configuration before subscribing", async () => {
  const badKeys = ["", "!!!!", "A", "AQ=A", "AQID=", "AQID==", "AQ ID", "AAAAA"];
  for (const publicKey of badKeys) {
    const env = makePushEnv({ subscription: null });
    const browser = makeBrowser({ serviceWorker: env.serviceWorker, permission: "granted" });
    const host = makeHost({ publicKey });
    await assert.rejects(
      syncWebPushRegistration(host, { deviceId: "browser-1234" }, { browser }),
      TypeError,
      `expected key rejection for ${JSON.stringify(publicKey)}`,
    );
    assert.equal(env.calls.subscribe.length, 0);
    assert.equal(host.calls.register.length, 0);
  }
  for (const config of [() => null, () => ({}), () => ({ publicKey: 123 }), () => undefined]) {
    const env = makePushEnv({ subscription: null });
    const browser = makeBrowser({ serviceWorker: env.serviceWorker, permission: "granted" });
    const host = makeHost({ config });
    await assert.rejects(
      syncWebPushRegistration(host, { deviceId: "browser-1234" }, { browser }),
      TypeError,
    );
    assert.equal(env.calls.subscribe.length, 0);
    assert.equal(host.calls.register.length, 0);
  }
  const urlKeySubscription = makeSubscription({ appKey: keyBytes([251, 255]) });
  const env = makePushEnv({ subscription: urlKeySubscription });
  const browser = makeBrowser({ serviceWorker: env.serviceWorker, permission: "granted" });
  const host = makeHost({ publicKey: "-_8" });
  assert.equal(
    await syncWebPushRegistration(host, { deviceId: "browser-1234" }, { browser }),
    true,
  );
  assert.equal(env.calls.subscribe.length, 0);
  assert.equal(host.calls.register.length, 1);
});

await test("web push: includes appVersion when supplied and rejects incomplete browser subscriptions", async () => {
  const subscription = makeSubscription({ appKey: keyBytes([1, 2, 3]), expirationTime: 123 });
  const env = makePushEnv({ subscription });
  const browser = makeBrowser({ serviceWorker: env.serviceWorker, permission: "granted" });
  const host = makeHost({ publicKey: "AQID" });
  assert.equal(
    await syncWebPushRegistration(
      host,
      { deviceId: "browser-1234", appVersion: "2.3.4" },
      { browser },
    ),
    true,
  );
  assert.deepEqual(host.calls.register[0], {
    deviceId: "browser-1234",
    platform: "web",
    webPushSubscription: {
      endpoint: "https://web.push.apple.com/subscription-1",
      expirationTime: 123,
      keys: { p256dh: "p256dh-key", auth: "auth-key" },
    },
    webAppBasePath: "/",
    appVersion: "2.3.4",
  });

  const invalidPayloads = [
    () => ({
      endpoint: "https://web.push.apple.com/subscription-1",
      expirationTime: null,
      keys: { p256dh: "p256dh-key" },
    }),
    () => ({
      endpoint: "",
      expirationTime: null,
      keys: { p256dh: "p256dh-key", auth: "auth-key" },
    }),
    () => ({
      endpoint: "https://web.push.apple.com/subscription-1",
      expirationTime: null,
      keys: { p256dh: "", auth: "auth-key" },
    }),
    () => null,
    () => ({
      endpoint: "http://web.push.apple.com/subscription-1",
      expirationTime: null,
      keys: { p256dh: "p256dh-key", auth: "auth-key" },
    }),
    () => ({
      endpoint: "https://web.push.apple.com/subscription-1",
      expirationTime: -1,
      keys: { p256dh: "p256dh-key", auth: "auth-key" },
    }),
  ];
  for (const toJSON of invalidPayloads) {
    const bad = makeSubscription({ appKey: keyBytes([1, 2, 3]), toJSON });
    const badEnv = makePushEnv({ subscription: bad });
    const badBrowser = makeBrowser({
      serviceWorker: badEnv.serviceWorker,
      permission: "granted",
    });
    const badHost = makeHost({ publicKey: "AQID" });
    await assert.rejects(
      syncWebPushRegistration(badHost, { deviceId: "browser-1234" }, { browser: badBrowser }),
      /Web Push subscription/,
    );
    assert.equal(badHost.calls.register.length, 0);
    assert.equal(badEnv.calls.subscribe.length, 0);
  }
  const hostileJson = makeSubscription({
    appKey: keyBytes([1, 2, 3]),
    toJSON() {
      throw new Error("broken toJSON");
    },
  });
  const hostileEnv = makePushEnv({ subscription: hostileJson });
  const hostileBrowser = makeBrowser({
    serviceWorker: hostileEnv.serviceWorker,
    permission: "granted",
  });
  const hostileHost = makeHost({ publicKey: "AQID" });
  await assert.rejects(
    syncWebPushRegistration(hostileHost, { deviceId: "browser-1234" }, { browser: hostileBrowser }),
    /broken toJSON/,
  );
  const noJson = {
    options: { applicationServerKey: keyBytes([1, 2, 3]) },
    unsubscribe: async () => true,
  };
  const noJsonEnv = makePushEnv({ subscription: noJson });
  const noJsonBrowser = makeBrowser({
    serviceWorker: noJsonEnv.serviceWorker,
    permission: "granted",
  });
  await assert.rejects(
    syncWebPushRegistration(
      makeHost({ publicKey: "AQID" }),
      { deviceId: "browser-1234" },
      { browser: noJsonBrowser },
    ),
    /incomplete Web Push subscription/,
  );
});

await test("web push: retries bounded transient AbortError backoff and stops when permission is no longer granted", async () => {
  const delaysUsed = [];
  const aborted = domError("AbortError", "aborted");
  let attempts = 0;
  const env = makePushEnv({
    subscription: null,
    subscribe: async () => {
      attempts += 1;
      throw aborted;
    },
  });
  const browser = makeBrowser({
    serviceWorker: env.serviceWorker,
    permission: "granted",
    setTimeout: (callback, milliseconds) => {
      delaysUsed.push(milliseconds);
      return setTimeout(callback, milliseconds);
    },
    clearTimeout: (handle) => clearTimeout(handle),
  });
  const host = makeHost({ publicKey: "AQID" });
  await assert.rejects(
    syncWebPushRegistration(
      host,
      { deviceId: "browser-1234" },
      { browser, retryDelaysMs: [2, 4, 6] },
    ),
    (caught) => caught === aborted,
  );
  assert.equal(attempts, 4);
  assert.deepEqual(delaysUsed, [2, 4, 6]);
  assert.equal(host.calls.register.length, 0);

  let flippedAttempts = 0;
  let permissionBrowser;
  const flipEnv = makePushEnv({
    subscription: null,
    subscribe: async () => {
      flippedAttempts += 1;
      permissionBrowser.Notification.permission = "denied";
      throw domError("NotAllowedError", "not granted");
    },
  });
  permissionBrowser = makeBrowser({
    serviceWorker: flipEnv.serviceWorker,
    permission: "granted",
  });
  await assert.rejects(
    syncWebPushRegistration(
      makeHost({ publicKey: "AQID" }),
      { deviceId: "browser-1234" },
      { browser: permissionBrowser, retryDelaysMs: [2, 4, 6] },
    ),
    /not granted/,
  );
  assert.equal(flippedAttempts, 1);
});

await test("web push: skips registration when browser support or notification permission is unavailable", async () => {
  const host = makeHost();
  const denied = makeBrowser({ permission: "denied" });
  assert.equal(
    await syncWebPushRegistration(host, { deviceId: "browser-1234" }, { browser: denied }),
    false,
  );
  const unsupported = makeBrowser({ permission: "granted", PushManager: null });
  assert.equal(
    await syncWebPushRegistration(host, { deviceId: "browser-1234" }, { browser: unsupported }),
    false,
  );
  let requested = 0;
  const defaultBrowser = makeBrowser({
    permission: "default",
    requestPermission: () => {
      requested += 1;
      return Promise.resolve("granted");
    },
  });
  assert.equal(
    await syncWebPushRegistration(host, { deviceId: "browser-1234" }, { browser: defaultBrowser }),
    false,
  );
  assert.equal(requested, 0);
  assert.equal(host.calls.config, 0);
  assert.equal(host.calls.register.length, 0);
  const storage = memoryStorage({ [WEB_PUSH_ACTIVE_STORAGE_KEY]: "1" });
  const unsupportedWithActive = makeBrowser({
    storage,
    permission: "granted",
    PushManager: null,
  });
  assert.equal(
    await syncWebPushRegistration(
      host,
      { deviceId: "browser-1234" },
      { browser: unsupportedWithActive },
    ),
    false,
  );
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);
});

await test("web push: cleans up cancellation during retry backoff and ignores late subscription replies", async () => {
  let cleared = 0;
  const timerStarted = deferred();
  let attempts = 0;
  const env = makePushEnv({
    subscription: null,
    subscribe: async () => {
      attempts += 1;
      throw domError("NotAllowedError", "propagating");
    },
  });
  const browser = makeBrowser({
    serviceWorker: env.serviceWorker,
    permission: "granted",
    setTimeout: (callback, milliseconds) => {
      const handle = setTimeout(callback, milliseconds);
      if (milliseconds === 100) timerStarted.resolve();
      return handle;
    },
    clearTimeout: (handle) => {
      cleared += 1;
      clearTimeout(handle);
    },
  });
  const controller = new AbortController();
  const pending = syncWebPushRegistration(
    makeHost({ publicKey: "AQID" }),
    { deviceId: "browser-1234" },
    { browser, signal: controller.signal, retryDelaysMs: [100, 100] },
  );
  await timerStarted.promise;
  controller.abort();
  assert.equal(await pending, false);
  assert.ok(cleared >= 1);
  await new Promise((resolve) => setTimeout(resolve, 130));
  assert.equal(attempts, 1);
  assert.equal(browser.localStorage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);

  const pendingSubscribe = deferred();
  let lateAttempts = 0;
  const lateEnv = makePushEnv({
    subscription: null,
    subscribe: () => {
      lateAttempts += 1;
      return pendingSubscribe.promise;
    },
  });
  const lateBrowser = makeBrowser({
    serviceWorker: lateEnv.serviceWorker,
    permission: "granted",
  });
  const lateController = new AbortController();
  const lateHost = makeHost({ publicKey: "AQID" });
  const latePending = syncWebPushRegistration(
    lateHost,
    { deviceId: "browser-1234" },
    { browser: lateBrowser, signal: lateController.signal },
  );
  await waitFor(() => lateAttempts === 1, "late subscribe start");
  lateController.abort();
  pendingSubscribe.resolve(makeSubscription({ appKey: keyBytes([1, 2, 3]) }));
  assert.equal(await latePending, false);
  assert.equal(lateEnv.calls.subscribe.length, 0);
  assert.equal(lateHost.calls.register.length, 0);
  assert.equal(lateBrowser.localStorage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);
});

await test("web push: rejects hostile browser APIs without calling host mutation", async () => {
  const host = makeHost();
  const throwingReady = makeBrowser({
    serviceWorker: {
      get ready() {
        throw new Error("ready getter failed");
      },
    },
    permission: "granted",
  });
  const getterHost = makeHost();
  await assert.rejects(
    syncWebPushRegistration(getterHost, { deviceId: "browser-1234" }, { browser: throwingReady }),
    /ready getter failed/,
  );
  assert.equal(getterHost.calls.config, 1);
  assert.equal(getterHost.calls.register.length, 0);

  const rejectingGet = makePushEnv({
    subscription: null,
    getSubscription: () => Promise.reject(new Error("lookup failed")),
  });
  const getBrowser = makeBrowser({
    serviceWorker: rejectingGet.serviceWorker,
    permission: "granted",
  });
  const getHost = makeHost({ publicKey: "AQID" });
  await assert.rejects(
    syncWebPushRegistration(getHost, { deviceId: "browser-1234" }, { browser: getBrowser }),
    /lookup failed/,
  );
  assert.equal(getHost.calls.register.length, 0);

  for (const registration of [
    {},
    { pushManager: {} },
    { pushManager: { getSubscription: async () => null } },
  ]) {
    const env = makePushEnv({ subscription: null, ready: Promise.resolve(registration) });
    const browser = makeBrowser({ serviceWorker: env.serviceWorker, permission: "granted" });
    const caseHost = makeHost({ publicKey: "AQID" });
    await assert.rejects(
      syncWebPushRegistration(caseHost, { deviceId: "browser-1234" }, { browser }),
    );
    assert.equal(caseHost.calls.register.length, 0);
  }

  let requested = 0;
  const throwingPermission = {};
  Object.defineProperty(throwingPermission, "permission", {
    get() {
      throw new Error("no permission");
    },
  });
  throwingPermission.requestPermission = () => {
    requested += 1;
    return Promise.resolve("granted");
  };
  const permissionBrowser = makeBrowser({
    Notification: throwingPermission,
    permission: "granted",
  });
  assert.equal(
    await syncWebPushRegistration(
      host,
      { deviceId: "browser-1234" },
      { browser: permissionBrowser },
    ),
    false,
  );
  assert.equal(requested, 0);
  assert.equal(host.calls.config, 0);

  const swGetterBrowser = makeBrowser({ permission: "granted" });
  Object.defineProperty(swGetterBrowser.navigator, "serviceWorker", {
    get() {
      throw new Error("no service worker");
    },
  });
  assert.equal(supportsWebPushRegistration(swGetterBrowser), false);
  assert.equal(
    await syncWebPushRegistration(host, { deviceId: "browser-1234" }, { browser: swGetterBrowser }),
    false,
  );
  assert.equal(host.calls.config, 0);

  const envHostCheck = makePushEnv({ subscription: null });
  const browserHostCheck = makeBrowser({
    serviceWorker: envHostCheck.serviceWorker,
    permission: "granted",
  });
  await assert.rejects(
    syncWebPushRegistration({}, { deviceId: "browser-1234" }, { browser: browserHostCheck }),
    TypeError,
  );
  await assert.rejects(
    syncWebPushRegistration(
      { webPushConfig: async () => ({ publicKey: "AQID" }) },
      { deviceId: "browser-1234" },
      { browser: browserHostCheck },
    ),
    TypeError,
  );
  await assert.rejects(
    syncWebPushRegistration(makeHost(), { deviceId: "" }, { browser: browserHostCheck }),
    TypeError,
  );
  assert.equal(envHostCheck.calls.subscribe.length, 0);
  assert.equal(host.calls.register.length, 0);
});

await test("web push: handles subscription replacement failures and synchronous subscribe throws", async () => {
  const old = makeSubscription({
    appKey: keyBytes([9]),
    unsubscribe: async () => {
      throw new Error("cannot drop old");
    },
  });
  const env = makePushEnv({ subscription: old });
  const browser = makeBrowser({ serviceWorker: env.serviceWorker, permission: "granted" });
  const host = makeHost({ publicKey: "AQID" });
  await assert.rejects(
    syncWebPushRegistration(host, { deviceId: "browser-1234" }, { browser }),
    /cannot drop old/,
  );
  assert.equal(env.calls.subscribe.length, 0);
  assert.equal(host.calls.register.length, 0);

  const noUnsubscribe = {
    options: { applicationServerKey: keyBytes([9]) },
    toJSON: () => ({}),
  };
  const noUnsubEnv = makePushEnv({ subscription: noUnsubscribe });
  const noUnsubBrowser = makeBrowser({
    serviceWorker: noUnsubEnv.serviceWorker,
    permission: "granted",
  });
  const noUnsubHost = makeHost({ publicKey: "AQID" });
  await assert.rejects(
    syncWebPushRegistration(noUnsubHost, { deviceId: "browser-1234" }, { browser: noUnsubBrowser }),
  );
  assert.equal(noUnsubHost.calls.register.length, 0);

  let attempts = 0;
  let syncThrowEnv;
  const replacement = makeSubscription({ appKey: keyBytes([1, 2, 3]) });
  syncThrowEnv = makePushEnv({
    subscription: null,
    subscribe: () => {
      attempts += 1;
      if (attempts === 1) throw domError("NotAllowedError", "synchronous throw");
      syncThrowEnv.setCurrent(replacement);
      return Promise.resolve(replacement);
    },
  });
  const syncThrowBrowser = makeBrowser({
    serviceWorker: syncThrowEnv.serviceWorker,
    permission: "granted",
  });
  const syncThrowHost = makeHost({ publicKey: "AQID" });
  assert.equal(
    await syncWebPushRegistration(
      syncThrowHost,
      { deviceId: "browser-1234" },
      { browser: syncThrowBrowser, retryDelaysMs: [1] },
    ),
    true,
  );
  assert.equal(attempts, 2);
  assert.equal(syncThrowHost.calls.register.length, 1);

  const hostileOptions = makeSubscription({ appKey: keyBytes([1, 2, 3]) });
  Object.defineProperty(hostileOptions, "options", {
    get() {
      throw new Error("options failed");
    },
  });
  const hostileOptionsEnv = makePushEnv({ subscription: hostileOptions });
  const hostileOptionsBrowser = makeBrowser({
    serviceWorker: hostileOptionsEnv.serviceWorker,
    permission: "granted",
  });
  const hostileOptionsHost = makeHost({ publicKey: "AQID" });
  assert.equal(
    await syncWebPushRegistration(
      hostileOptionsHost,
      { deviceId: "browser-1234" },
      { browser: hostileOptionsBrowser },
    ),
    true,
  );
  assert.equal(hostileOptions.state.unsubscribeCalls, 1);
  assert.equal(hostileOptionsEnv.calls.subscribe.length, 1);
  assert.equal(hostileOptionsHost.calls.register.length, 1);
});

await test("web push: unregister settles host and browser failures and tolerates a missing service worker", async () => {
  const storage = memoryStorage({ [WEB_PUSH_ACTIVE_STORAGE_KEY]: "1" });
  let unsubscribeCalls = 0;
  const subscription = makeSubscription({
    unsubscribe: async () => {
      unsubscribeCalls += 1;
      throw new Error("unsubscribe failed");
    },
  });
  const env = makePushEnv({ subscription });
  const browser = makeBrowser({ storage, serviceWorker: env.serviceWorker });
  const host = makeHost({
    unregister: async () => {
      throw new Error("host unregister failed");
    },
  });
  await unregisterWebPush(host, "browser-1234", { browser });
  assert.deepEqual(host.calls.unregister, ["browser-1234"]);
  assert.equal(unsubscribeCalls, 1);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);

  let syncUnregisterCalls = 0;
  let syncUnsubscribeCalls = 0;
  const syncSubscription = makeSubscription({
    unsubscribe() {
      syncUnsubscribeCalls += 1;
      throw new Error("sync unsubscribe");
    },
  });
  const syncEnv = makePushEnv({ subscription: syncSubscription });
  const syncBrowser = makeBrowser({
    storage: memoryStorage({ [WEB_PUSH_ACTIVE_STORAGE_KEY]: "1" }),
    serviceWorker: syncEnv.serviceWorker,
  });
  await unregisterWebPush(
    {
      unregisterPush() {
        syncUnregisterCalls += 1;
        throw new Error("sync host");
      },
    },
    "browser-1234",
    { browser: syncBrowser },
  );
  assert.equal(syncUnregisterCalls, 1);
  assert.equal(syncUnsubscribeCalls, 1);
  assert.equal(syncBrowser.localStorage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);

  const noSwStorage = memoryStorage({ [WEB_PUSH_ACTIVE_STORAGE_KEY]: "1" });
  const noSwBrowser = makeBrowser({ storage: noSwStorage, serviceWorker: null });
  const noSwHost = makeHost();
  await unregisterWebPush(noSwHost, "browser-1234", { browser: noSwBrowser });
  assert.deepEqual(noSwHost.calls.unregister, ["browser-1234"]);
  assert.equal(noSwStorage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);

  const readyRejectEnv = makePushEnv({
    subscription: null,
    ready: new Promise((_, reject) => setImmediate(() => reject(new Error("no ready")))),
  });
  const readyRejectBrowser = makeBrowser({ serviceWorker: readyRejectEnv.serviceWorker });
  const readyRejectHost = makeHost();
  await unregisterWebPush(readyRejectHost, "browser-1234", { browser: readyRejectBrowser });
  assert.deepEqual(readyRejectHost.calls.unregister, ["browser-1234"]);

  const getRejectEnv = makePushEnv({
    subscription: null,
    getSubscription: () => Promise.reject(new Error("lookup failed")),
  });
  const getRejectBrowser = makeBrowser({ serviceWorker: getRejectEnv.serviceWorker });
  const getRejectHost = makeHost();
  await unregisterWebPush(getRejectHost, "browser-1234", { browser: getRejectBrowser });
  assert.deepEqual(getRejectHost.calls.unregister, ["browser-1234"]);

  const noUnsubEnv = makePushEnv({ subscription: { options: {}, toJSON: () => ({}) } });
  const noUnsubBrowser = makeBrowser({ serviceWorker: noUnsubEnv.serviceWorker });
  const noUnsubHost = makeHost();
  await unregisterWebPush(noUnsubHost, "browser-1234", { browser: noUnsubBrowser });
  assert.deepEqual(noUnsubHost.calls.unregister, ["browser-1234"]);
});

await test("web push: unregister skips stale calls and rejects invalid host or identity", async () => {
  const storage = memoryStorage({ [WEB_PUSH_ACTIVE_STORAGE_KEY]: "1" });
  const subscription = makeSubscription();
  const env = makePushEnv({ subscription });
  const browser = makeBrowser({ storage, serviceWorker: env.serviceWorker });
  const host = makeHost();
  await unregisterWebPush(host, "browser-1234", { browser, isCurrent: () => false });
  assert.deepEqual(host.calls.unregister, []);
  assert.equal(subscription.state.unsubscribeCalls, 0);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), "1");
  await assert.rejects(unregisterWebPush({}, "browser-1234", { browser }), TypeError);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), "1");
  await assert.rejects(unregisterWebPush(host, "", { browser }), TypeError);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), "1");
});
