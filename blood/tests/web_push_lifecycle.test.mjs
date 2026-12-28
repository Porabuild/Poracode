import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT,
  WEB_PUSH_ACTIVE_STORAGE_KEY,
  createPushLifecycle,
  isBrowserWebPushActive,
  setBrowserWebPushActive,
  shouldPromptForWebPushPermission,
  supportsWebPushRegistration,
  unregisterWebPush,
} from "../packages/app_web/browser/web-push.js";
import {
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
} from "./web-push-fixtures.mjs";

await test("web push lifecycle: registers the paired desktop once and ignores duplicate updates", async () => {
  const storage = memoryStorage();
  const env = makePushEnv({ subscription: null });
  let requestCalls = 0;
  const browser = makeBrowser({
    storage,
    serviceWorker: env.serviceWorker,
    permission: "granted",
    requestPermission: () => {
      requestCalls += 1;
      return Promise.resolve("granted");
    },
  });
  const host = makeHost({ publicKey: "AQID" });
  const hostForCalls = [];
  let deviceCalls = 0;
  const warnings = [];
  const controller = createPushLifecycle({
    browser,
    getDeviceId: async () => {
      deviceCalls += 1;
      return "browser-1234";
    },
    hostFor: (desktop) => {
      hostForCalls.push(desktop);
      return host;
    },
    onWarning: (error) => warnings.push(error),
  });
  const desktop = {
    desktopId: "desktop-1",
    endpoint: "https://desktop.example.test",
    accessToken: "secret-token",
  };
  const input = { connected: true, notificationsEnabled: true, activeDesktop: desktop };

  assert.equal(await controller.update(input), true);
  assert.equal(host.calls.config, 1);
  assert.equal(host.calls.register.length, 1);
  assert.deepEqual(host.calls.register[0].webPushSubscription, {
    endpoint: "https://web.push.apple.com/subscription-1",
    expirationTime: null,
    keys: { p256dh: "p256dh-key", auth: "auth-key" },
  });
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), "1");
  assert.equal(requestCalls, 0);
  assert.equal(deviceCalls, 1);
  assert.equal(hostForCalls.length, 1);
  assert.deepEqual(hostForCalls[0], {
    desktopId: "desktop-1",
    endpoint: "https://desktop.example.test",
  });
  assert.equal(
    await controller.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: { ...desktop },
    }),
    true,
  );
  assert.equal(host.calls.config, 1);
  assert.equal(host.calls.register.length, 1);
  assert.equal(deviceCalls, 1);
  assert.equal(warnings.length, 0);
  controller.dispose();
});

await test("web push lifecycle: reruns on permission change events and clears the active flag when permission is revoked", async () => {
  const storage = memoryStorage();
  const window = fakeWindow();
  const env = makePushEnv({ subscription: null });
  let requestCalls = 0;
  const browser = makeBrowser({
    storage,
    serviceWorker: env.serviceWorker,
    permission: "default",
    window,
    requestPermission: () => {
      requestCalls += 1;
      return Promise.resolve("granted");
    },
  });
  const host = makeHost({ publicKey: "AQID" });
  const controller = createPushLifecycle({
    browser,
    getDeviceId: () => "browser-1234",
    hostFor: () => host,
    onWarning: () => assert.fail("unexpected warning"),
  });
  const input = {
    connected: true,
    notificationsEnabled: true,
    activeDesktop: { desktopId: "desktop-1", endpoint: "https://desktop.example.test" },
  };

  assert.equal(await controller.update(input), false);
  assert.equal(host.calls.config, 0);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);
  assert.equal(requestCalls, 0);

  browser.Notification.permission = "granted";
  window.dispatchEvent(new Event(BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT));
  await waitFor(() => host.calls.register.length === 1, "registration after permission change");
  assert.equal(host.calls.config, 1);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), "1");
  assert.equal(requestCalls, 0);

  browser.Notification.permission = "denied";
  window.dispatchEvent(new Event(BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT));
  await waitFor(
    () => storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY) === null,
    "active flag clear on permission revoke",
  );
  assert.equal(host.calls.config, 1);
  assert.equal(host.calls.register.length, 1);
  controller.dispose();
});

await test("web push lifecycle: follows the browser permission status change listener and disposes listeners cleanly", async () => {
  const status = eventTarget();
  const queries = [];
  const window = fakeWindow();
  const storage = memoryStorage();
  const env = makePushEnv({ subscription: null });
  const browser = makeBrowser({
    storage,
    serviceWorker: env.serviceWorker,
    permission: "default",
    window,
    permissions: {
      query: (descriptor) => {
        queries.push(descriptor);
        return Promise.resolve(status);
      },
    },
  });
  const host = makeHost({ publicKey: "AQID" });
  const controller = createPushLifecycle({
    browser,
    getDeviceId: () => "browser-1234",
    hostFor: () => host,
  });
  await waitFor(
    () => queries.length === 1 && status.count("change") === 1,
    "permission status query",
  );
  assert.deepEqual(queries, [{ name: "notifications" }]);
  assert.equal(window.count(BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT), 1);
  const input = {
    connected: true,
    notificationsEnabled: true,
    activeDesktop: { desktopId: "desktop-1", endpoint: "https://desktop.example.test" },
  };
  assert.equal(await controller.update(input), false);
  browser.Notification.permission = "granted";
  status.dispatchEvent({ type: "change" });
  await waitFor(() => host.calls.register.length === 1, "registration after status change");
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), "1");

  controller.dispose();
  assert.equal(window.count(BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT), 0);
  assert.equal(status.count("change"), 0);
  browser.Notification.permission = "denied";
  window.dispatchEvent(new Event(BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT));
  status.dispatchEvent({ type: "change" });
  await flush();
  assert.equal(host.calls.config, 1);
  assert.equal(host.calls.register.length, 1);

  const lateStatus = eventTarget();
  const lateQuery = deferred();
  const lateBrowser = makeBrowser({
    permission: "default",
    permissions: { query: () => lateQuery.promise },
  });
  const lateController = createPushLifecycle({
    browser: lateBrowser,
    getDeviceId: () => "browser-1234",
    hostFor: () => makeHost(),
  });
  lateController.dispose();
  lateQuery.resolve(lateStatus);
  await flush();
  assert.equal(lateStatus.count("change"), 0);

  const rejecting = createPushLifecycle({
    browser: makeBrowser({ permissions: { query: () => Promise.reject(new Error("no query")) } }),
    getDeviceId: () => "browser-1234",
    hostFor: () => makeHost(),
  });
  const throwing = createPushLifecycle({
    browser: makeBrowser({
      permissions: {
        query: () => {
          throw new Error("no query");
        },
      },
    }),
    getDeviceId: () => "browser-1234",
    hostFor: () => makeHost(),
  });
  await flush();
  rejecting.dispose();
  throwing.dispose();
});

await test("web push lifecycle: keeps inactive sessions inert until connected and never registers while disabled", async () => {
  const storage = memoryStorage();
  const env = makePushEnv({ subscription: null });
  const browser = makeBrowser({ storage, serviceWorker: env.serviceWorker, permission: "granted" });
  const host = makeHost({ publicKey: "AQID" });
  let deviceCalls = 0;
  const controller = createPushLifecycle({
    browser,
    getDeviceId: () => {
      deviceCalls += 1;
      return "browser-1234";
    },
    hostFor: () => host,
  });
  const desktop = { desktopId: "desktop-1", endpoint: "https://desktop.example.test" };

  assert.equal(
    await controller.update({
      connected: false,
      notificationsEnabled: true,
      activeDesktop: desktop,
    }),
    false,
  );
  assert.equal(deviceCalls, 1);
  assert.equal(host.calls.config, 0);
  assert.equal(host.calls.register.length, 0);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);
  assert.equal(
    await controller.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: desktop,
    }),
    true,
  );
  assert.equal(host.calls.register.length, 1);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), "1");
  controller.dispose();

  const disabledStorage = memoryStorage();
  const disabledEnv = makePushEnv({ subscription: null });
  const disabledBrowser = makeBrowser({
    storage: disabledStorage,
    serviceWorker: disabledEnv.serviceWorker,
    permission: "default",
  });
  const disabledHost = makeHost();
  let disabledDevice = 0;
  const disabled = createPushLifecycle({
    browser: disabledBrowser,
    getDeviceId: () => {
      disabledDevice += 1;
      return "browser-1234";
    },
    hostFor: () => disabledHost,
  });
  assert.equal(
    await disabled.update({
      connected: false,
      notificationsEnabled: false,
      activeDesktop: desktop,
    }),
    false,
  );
  assert.equal(disabledDevice, 1);
  assert.deepEqual(disabledHost.calls.unregister, ["browser-1234"]);
  assert.equal(disabledHost.calls.config, 0);
  assert.equal(disabledHost.calls.register.length, 0);
  disabled.dispose();
});

await test("web push lifecycle: unregisters host and browser subscription when notifications are disabled and re-registers when enabled", async () => {
  const storage = memoryStorage();
  const env = makePushEnv({ subscription: null });
  const browser = makeBrowser({ storage, serviceWorker: env.serviceWorker, permission: "granted" });
  const host = makeHost({ publicKey: "AQID" });
  const controller = createPushLifecycle({
    browser,
    getDeviceId: () => "browser-1234",
    hostFor: () => host,
  });
  const desktop = { desktopId: "desktop-1", endpoint: "https://desktop.example.test" };

  assert.equal(
    await controller.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: desktop,
    }),
    true,
  );
  const firstSubscription = env.getCurrent();
  assert.ok(firstSubscription);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), "1");

  assert.equal(
    await controller.update({
      connected: true,
      notificationsEnabled: false,
      activeDesktop: desktop,
    }),
    false,
  );
  assert.deepEqual(host.calls.unregister, ["browser-1234"]);
  assert.equal(firstSubscription.state.unsubscribeCalls, 1);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);
  assert.equal(host.calls.config, 1);
  assert.equal(host.calls.register.length, 1);

  assert.equal(
    await controller.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: desktop,
    }),
    true,
  );
  assert.equal(host.calls.config, 2);
  assert.equal(host.calls.register.length, 2);
  assert.equal(env.calls.subscribe.length, 2);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), "1");
  controller.dispose();
});

await test("web push lifecycle: clears stale active state on logout and unregisters the previous desktop before reuse", async () => {
  const storage = memoryStorage();
  const env = makePushEnv({ subscription: null });
  const browser = makeBrowser({ storage, serviceWorker: env.serviceWorker, permission: "granted" });
  const host = makeHost({ publicKey: "AQID" });
  const controller = createPushLifecycle({
    browser,
    getDeviceId: () => "browser-1234",
    hostFor: () => host,
  });
  const desktop = { desktopId: "desktop-1", endpoint: "https://desktop.example.test" };

  assert.equal(
    await controller.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: desktop,
    }),
    true,
  );
  const pending = controller.update({
    connected: false,
    notificationsEnabled: true,
    activeDesktop: null,
  });
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);
  assert.equal(await pending, false);
  assert.deepEqual(host.calls.unregister, ["browser-1234"]);
  await waitFor(() => env.getCurrent() === null, "browser release on logout");
  controller.dispose();

  const staleStorage = memoryStorage({ [WEB_PUSH_ACTIVE_STORAGE_KEY]: "1" });
  const staleBrowser = makeBrowser({
    storage: staleStorage,
    serviceWorker: makePushEnv().serviceWorker,
    permission: "granted",
  });
  let staleHostFor = 0;
  const stale = createPushLifecycle({
    browser: staleBrowser,
    getDeviceId: () => "browser-1234",
    hostFor: () => {
      staleHostFor += 1;
      return makeHost();
    },
  });
  assert.equal(
    await stale.update({ connected: false, notificationsEnabled: true, activeDesktop: null }),
    false,
  );
  assert.equal(staleStorage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);
  assert.equal(staleHostFor, 0);
  stale.dispose();
});

await test("web push lifecycle: protects the active flag from stale registration replies across desktop changes", async () => {
  const storage = memoryStorage();
  const env = makePushEnv({ subscription: null });
  const browser = makeBrowser({ storage, serviceWorker: env.serviceWorker, permission: "granted" });
  const deferredRegister = deferred();
  const hostA = makeHost({ publicKey: "AQID", register: () => deferredRegister.promise });
  const hostB = makeHost({ publicKey: "AQID" });
  const hosts = { a: hostA, b: hostB };
  const controller = createPushLifecycle({
    browser,
    getDeviceId: () => "browser-1234",
    hostFor: (owner) => hosts[owner.desktopId],
  });
  const pendingA = controller.update({
    connected: true,
    notificationsEnabled: true,
    activeDesktop: { desktopId: "a", endpoint: "https://a.example.test", accessToken: "token-a" },
  });
  await waitFor(() => hostA.calls.register.length === 1, "host A register call");
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);

  assert.equal(
    await controller.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: { desktopId: "b", endpoint: "https://b.example.test", accessToken: "token-b" },
    }),
    true,
  );
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), "1");
  assert.equal(hostB.calls.register.length, 1);

  deferredRegister.resolve(undefined);
  assert.equal(await pendingA, false);
  await flush();
  assert.deepEqual(hostA.calls.unregister, ["browser-1234"]);
  assert.equal(hostB.calls.unregister.length, 0);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), "1");
  assert.equal(hostB.calls.register.length, 1);
  assert.equal(env.calls.subscribe.length, 1);
  assert.equal(env.getCurrent().state.unsubscribeCalls, 0);

  assert.equal(
    await controller.update({ connected: true, notificationsEnabled: true, activeDesktop: null }),
    false,
  );
  assert.deepEqual(hostA.calls.unregister, ["browser-1234"]);
  assert.deepEqual(hostB.calls.unregister, ["browser-1234"]);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);
  await waitFor(() => env.getCurrent() === null, "browser release on logout after host change");
  controller.dispose();
});

await test("web push lifecycle: ignores a stale registration rejection after logout without warnings", async () => {
  const storage = memoryStorage();
  const env = makePushEnv({ subscription: null });
  const browser = makeBrowser({ storage, serviceWorker: env.serviceWorker, permission: "granted" });
  const deferredRegister = deferred();
  const host = makeHost({ publicKey: "AQID", register: () => deferredRegister.promise });
  const warnings = [];
  const controller = createPushLifecycle({
    browser,
    getDeviceId: () => "browser-1234",
    hostFor: () => host,
    onWarning: (error) => warnings.push(error),
  });
  const pendingA = controller.update({
    connected: true,
    notificationsEnabled: true,
    activeDesktop: { desktopId: "a", endpoint: "https://a.example.test" },
  });
  await waitFor(() => host.calls.register.length === 1, "host register call");
  assert.equal(
    await controller.update({ connected: false, notificationsEnabled: true, activeDesktop: null }),
    false,
  );
  deferredRegister.reject(new Error("stale failure"));
  assert.equal(await pendingA, false);
  await flush();
  assert.equal(warnings.length, 0);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);
  assert.equal(host.calls.unregister.length, 0);
  controller.dispose();
});

await test("web push lifecycle: aborts retry backoff when notifications change and cleans the timer", async () => {
  const scheduled = deferred();
  let cleared = 0;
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
      if (milliseconds >= 50) scheduled.resolve();
      return handle;
    },
    clearTimeout: (handle) => {
      cleared += 1;
      clearTimeout(handle);
    },
  });
  const host = makeHost({ publicKey: "AQID" });
  const controller = createPushLifecycle({
    browser,
    getDeviceId: () => "browser-1234",
    hostFor: () => host,
    subscribeRetryDelaysMs: [80, 80],
  });
  const desktop = { desktopId: "desktop-1", endpoint: "https://desktop.example.test" };
  const pending = controller.update({
    connected: true,
    notificationsEnabled: true,
    activeDesktop: desktop,
  });
  await scheduled.promise;
  assert.equal(attempts, 1);
  assert.equal(host.calls.config, 1);
  assert.equal(
    await controller.update({
      connected: true,
      notificationsEnabled: false,
      activeDesktop: desktop,
    }),
    false,
  );
  assert.equal(await pending, false);
  assert.ok(cleared >= 1);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(attempts, 1);
  assert.equal(host.calls.config, 1);
  assert.equal(host.calls.register.length, 0);
  assert.deepEqual(host.calls.unregister, ["browser-1234"]);
  assert.equal(browser.localStorage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);
  controller.dispose();

  const secondScheduled = deferred();
  let secondCleared = 0;
  const secondHostA = makeHost({ publicKey: "AQID" });
  const secondHostB = makeHost({ publicKey: "AQID" });
  const hosts = { a: secondHostA, b: secondHostB };
  let secondAttempts = 0;
  let secondEnv;
  secondEnv = makePushEnv({
    subscription: null,
    subscribe: async (init) => {
      secondAttempts += 1;
      if (secondAttempts === 1) throw domError("NotAllowedError", "propagating");
      const subscription = makeSubscription({
        appKey: init && init.applicationServerKey,
        onUnsubscribe: () => {
          if (secondEnv.getCurrent() === subscription) secondEnv.setCurrent(null);
        },
      });
      secondEnv.setCurrent(subscription);
      return subscription;
    },
  });
  const secondBrowser = makeBrowser({
    serviceWorker: secondEnv.serviceWorker,
    permission: "granted",
    setTimeout: (callback, milliseconds) => {
      const handle = setTimeout(callback, milliseconds);
      if (milliseconds >= 50) secondScheduled.resolve();
      return handle;
    },
    clearTimeout: (handle) => {
      secondCleared += 1;
      clearTimeout(handle);
    },
  });
  const secondController = createPushLifecycle({
    browser: secondBrowser,
    getDeviceId: () => "browser-1234",
    hostFor: (owner) => hosts[owner.desktopId],
    subscribeRetryDelaysMs: [80, 80],
  });
  const pendingA = secondController.update({
    connected: true,
    notificationsEnabled: true,
    activeDesktop: { desktopId: "a", endpoint: "https://a.example.test" },
  });
  await secondScheduled.promise;
  assert.equal(
    await secondController.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: { desktopId: "b", endpoint: "https://b.example.test" },
    }),
    true,
  );
  assert.equal(await pendingA, false);
  assert.ok(secondCleared >= 1);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(secondAttempts, 2);
  assert.equal(secondHostA.calls.register.length, 0);
  assert.equal(secondHostB.calls.register.length, 1);
  assert.equal(secondHostB.calls.config, 1);
  assert.equal(secondBrowser.localStorage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), "1");
  secondController.dispose();
});

await test("web push lifecycle: dispose cancels backoff, removes listeners and leaves late replies without active state", async () => {
  const scheduled = deferred();
  let cleared = 0;
  const status = eventTarget();
  const window = fakeWindow();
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
    window,
    permissions: { query: () => Promise.resolve(status) },
    setTimeout: (callback, milliseconds) => {
      const handle = setTimeout(callback, milliseconds);
      if (milliseconds >= 50) scheduled.resolve();
      return handle;
    },
    clearTimeout: (handle) => {
      cleared += 1;
      clearTimeout(handle);
    },
  });
  const host = makeHost({ publicKey: "AQID" });
  const warnings = [];
  const controller = createPushLifecycle({
    browser,
    getDeviceId: () => "browser-1234",
    hostFor: () => host,
    onWarning: (error) => warnings.push(error),
    subscribeRetryDelaysMs: [80],
  });
  await waitFor(() => status.count("change") === 1, "permission status listener");
  assert.equal(window.count(BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT), 1);
  const pending = controller.update({
    connected: true,
    notificationsEnabled: true,
    activeDesktop: { desktopId: "desktop-1", endpoint: "https://desktop.example.test" },
  });
  await scheduled.promise;
  controller.dispose();
  controller.dispose();
  assert.ok(cleared >= 1);
  assert.equal(await pending, false);
  assert.equal(
    await controller.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: { desktopId: "desktop-2", endpoint: "https://desktop2.example.test" },
    }),
    false,
  );
  assert.equal(window.count(BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT), 0);
  assert.equal(status.count("change"), 0);
  window.dispatchEvent(new Event(BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT));
  status.dispatchEvent({ type: "change" });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(attempts, 1);
  assert.equal(host.calls.register.length, 0);
  assert.deepEqual(host.calls.unregister, []);
  assert.equal(browser.localStorage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);
  assert.equal(warnings.length, 0);
});

await test("web push lifecycle: dispose leaves a completed registration on the host for background delivery", async () => {
  const storage = memoryStorage();
  const env = makePushEnv({ subscription: null });
  const browser = makeBrowser({ storage, serviceWorker: env.serviceWorker, permission: "granted" });
  const deferredRegister = deferred();
  const host = makeHost({ publicKey: "AQID", register: () => deferredRegister.promise });
  const controller = createPushLifecycle({
    browser,
    getDeviceId: () => "browser-1234",
    hostFor: () => host,
  });
  const pending = controller.update({
    connected: true,
    notificationsEnabled: true,
    activeDesktop: { desktopId: "desktop-1", endpoint: "https://desktop.example.test" },
  });
  await waitFor(() => host.calls.register.length === 1, "host register call");
  controller.dispose();
  deferredRegister.resolve(undefined);
  assert.equal(await pending, false);
  await flush();
  assert.deepEqual(host.calls.unregister, []);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);
  assert.notEqual(env.getCurrent(), null);
});

await test("web push lifecycle: unregisters the previous desktop and serializes browser release before registering the new one", async () => {
  const storage = memoryStorage();
  const unsubscribeGate = deferred();
  const sequence = [];
  let env;
  env = makePushEnv({
    subscription: null,
    subscriptionOptions: {
      unsubscribe: async () => {
        sequence.push("unsubscribe");
        await unsubscribeGate.promise;
        env.setCurrent(null);
        return true;
      },
    },
  });
  const originalGetSubscription = env.pushManager.getSubscription;
  env.pushManager.getSubscription = async () => {
    sequence.push("getSubscription");
    return originalGetSubscription();
  };
  const browser = makeBrowser({ storage, serviceWorker: env.serviceWorker, permission: "granted" });
  const hostA = makeHost({
    publicKey: "AQID",
    unregister: async () => {
      sequence.push("hostA-unregister");
      throw new Error("old host offline");
    },
  });
  const hostB = makeHost({ publicKey: "AQID" });
  const hosts = { a: hostA, b: hostB };
  const warnings = [];
  const controller = createPushLifecycle({
    browser,
    getDeviceId: () => "browser-1234",
    hostFor: (owner) => hosts[owner.desktopId],
    onWarning: (error) => warnings.push(error),
  });
  assert.equal(
    await controller.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: { desktopId: "a", endpoint: "https://a.example.test" },
    }),
    true,
  );
  sequence.length = 0;
  const pendingB = controller.update({
    connected: true,
    notificationsEnabled: true,
    activeDesktop: { desktopId: "b", endpoint: "https://b.example.test" },
  });
  await waitFor(() => sequence.includes("unsubscribe"), "old subscription unsubscribe call");
  assert.equal(hostB.calls.config, 0);
  assert.equal(hostA.calls.unregister.length, 1);
  unsubscribeGate.resolve();
  assert.equal(await pendingB, true);
  assert.equal(hostB.calls.config, 1);
  assert.equal(hostB.calls.register.length, 1);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), "1");
  assert.equal(sequence.indexOf("unsubscribe") < sequence.lastIndexOf("getSubscription"), true);
  assert.equal(warnings.length, 0);
  controller.dispose();
});

await test("web push lifecycle: handles identity and host lookup failures without mutating host", async () => {
  const desktop = { desktopId: "desktop-1", endpoint: "https://desktop.example.test" };
  {
    const warnings = [];
    let hostForCalls = 0;
    const host = makeHost();
    const browser = makeBrowser({
      permission: "granted",
      storage: memoryStorage({ [WEB_PUSH_ACTIVE_STORAGE_KEY]: "1" }),
      serviceWorker: makePushEnv().serviceWorker,
    });
    const controller = createPushLifecycle({
      browser,
      getDeviceId: () => Promise.reject(new Error("identity failed")),
      hostFor: () => {
        hostForCalls += 1;
        return host;
      },
      onWarning: (error) => warnings.push(error),
    });
    assert.equal(
      await controller.update({
        connected: true,
        notificationsEnabled: true,
        activeDesktop: desktop,
      }),
      false,
    );
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0].message), /identity failed/);
    assert.equal(hostForCalls, 0);
    assert.equal(host.calls.config, 0);
    assert.equal(browser.localStorage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);
    controller.dispose();
  }
  {
    const warnings = [];
    let hostForCalls = 0;
    const host = makeHost();
    const controller = createPushLifecycle({
      browser: makeBrowser({ permission: "granted", serviceWorker: makePushEnv().serviceWorker }),
      getDeviceId: () => "",
      hostFor: () => {
        hostForCalls += 1;
        return host;
      },
      onWarning: (error) => warnings.push(error),
    });
    assert.equal(
      await controller.update({
        connected: true,
        notificationsEnabled: true,
        activeDesktop: desktop,
      }),
      false,
    );
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0].message), /device identity/);
    assert.equal(hostForCalls, 0);
    assert.equal(host.calls.config, 0);
    controller.dispose();
  }
  {
    const warnings = [];
    const host = makeHost();
    const controller = createPushLifecycle({
      browser: makeBrowser({ permission: "granted", serviceWorker: makePushEnv().serviceWorker }),
      getDeviceId: () => "browser-1234",
      hostFor: () => {
        throw new Error("host lookup failed");
      },
      onWarning: (error) => warnings.push(error),
    });
    assert.equal(
      await controller.update({
        connected: true,
        notificationsEnabled: true,
        activeDesktop: desktop,
      }),
      false,
    );
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0].message), /host lookup failed/);
    assert.equal(host.calls.config, 0);
    controller.dispose();
  }
  {
    const warnings = [];
    const controller = createPushLifecycle({
      browser: makeBrowser({ permission: "granted", serviceWorker: makePushEnv().serviceWorker }),
      getDeviceId: () => "browser-1234",
      hostFor: () => null,
      onWarning: (error) => warnings.push(error),
    });
    assert.equal(
      await controller.update({
        connected: true,
        notificationsEnabled: true,
        activeDesktop: desktop,
      }),
      false,
    );
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0].message), /scoped Web Push host/);
    controller.dispose();
  }
  {
    const warnings = [];
    const controller = createPushLifecycle({
      browser: makeBrowser({ permission: "granted", serviceWorker: makePushEnv().serviceWorker }),
      getDeviceId: () => "browser-1234",
      onWarning: (error) => warnings.push(error),
    });
    assert.equal(
      await controller.update({
        connected: true,
        notificationsEnabled: true,
        activeDesktop: desktop,
      }),
      false,
    );
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0].message), /scoped Web Push host/);
    controller.dispose();
  }
  {
    let deviceCalls = 0;
    const warnings = [];
    const controller = createPushLifecycle({
      browser: makeBrowser({ permission: "granted", serviceWorker: makePushEnv().serviceWorker }),
      getDeviceId: () => {
        deviceCalls += 1;
        return "browser-1234";
      },
      hostFor: () => makeHost(),
      onWarning: (error) => warnings.push(error),
    });
    assert.equal(
      await controller.update({ connected: true, notificationsEnabled: true, activeDesktop: null }),
      false,
    );
    assert.equal(deviceCalls, 0);
    assert.equal(warnings.length, 0);
    controller.dispose();
  }
});

await test("web push lifecycle: reports host registration failure and clears the active flag", async () => {
  const storage = memoryStorage({ [WEB_PUSH_ACTIVE_STORAGE_KEY]: "1" });
  const window = fakeWindow();
  const env = makePushEnv({ subscription: null });
  const browser = makeBrowser({
    storage,
    serviceWorker: env.serviceWorker,
    permission: "granted",
    window,
  });
  const failure = new Error("registration refused");
  let fail = true;
  const host = makeHost({
    publicKey: "AQID",
    register: () => {
      if (fail) throw failure;
    },
  });
  const warnings = [];
  const controller = createPushLifecycle({
    browser,
    getDeviceId: () => "browser-1234",
    hostFor: () => host,
    onWarning: (error) => warnings.push(error),
  });
  const desktop = { desktopId: "desktop-1", endpoint: "https://desktop.example.test" };
  assert.equal(
    await controller.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: desktop,
    }),
    false,
  );
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0], failure);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);
  assert.equal(host.calls.config, 1);
  assert.equal(host.calls.register.length, 1);

  fail = false;
  window.dispatchEvent(new Event(BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT));
  await waitFor(() => host.calls.register.length === 2, "registration retry on permission event");
  await waitFor(
    () => storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY) === "1",
    "active marker after retry",
  );
  assert.equal(warnings.length, 1);
  assert.equal(host.calls.config, 2);
  assert.equal(env.calls.subscribe.length, 1);
  controller.dispose();
});

await test("web push lifecycle: tolerates hostile or missing browser APIs and browser failures", async () => {
  const emptyBrowser = {};
  assert.equal(supportsWebPushRegistration(emptyBrowser), false);
  assert.equal(shouldPromptForWebPushPermission(true, emptyBrowser), false);
  assert.equal(isBrowserWebPushActive(emptyBrowser), false);
  assert.doesNotThrow(() => setBrowserWebPushActive(true, emptyBrowser));
  const emptyHost = makeHost();
  const emptyController = createPushLifecycle({
    browser: emptyBrowser,
    getDeviceId: () => "browser-1234",
    hostFor: () => emptyHost,
    onWarning: () => {},
  });
  assert.equal(
    await emptyController.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: { desktopId: "desktop-1", endpoint: "https://desktop.example.test" },
    }),
    false,
  );
  assert.equal(emptyHost.calls.config, 0);
  emptyController.dispose();

  const hostile = {};
  for (const key of ["Notification", "PushManager", "navigator", "window", "localStorage"]) {
    Object.defineProperty(hostile, key, {
      get() {
        throw new Error(`hostile ${key}`);
      },
    });
  }
  assert.equal(supportsWebPushRegistration(hostile), false);
  assert.equal(shouldPromptForWebPushPermission(true, hostile), false);
  assert.equal(isBrowserWebPushActive(hostile), false);
  assert.doesNotThrow(() => setBrowserWebPushActive(true, hostile));
  const hostileHost = makeHost();
  const hostileWarnings = [];
  const hostileController = createPushLifecycle({
    browser: hostile,
    getDeviceId: () => "browser-1234",
    hostFor: () => hostileHost,
    onWarning: (error) => hostileWarnings.push(error),
  });
  assert.equal(
    await hostileController.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: { desktopId: "desktop-1", endpoint: "https://desktop.example.test" },
    }),
    false,
  );
  assert.equal(hostileHost.calls.config, 0);
  assert.equal(hostileWarnings.length, 0);
  hostileController.dispose();

  let requested = 0;
  const throwingNotification = {};
  Object.defineProperty(throwingNotification, "permission", {
    get() {
      throw new Error("no permission");
    },
  });
  throwingNotification.requestPermission = () => {
    requested += 1;
    return Promise.resolve("granted");
  };
  const permissionBrowser = makeBrowser({
    Notification: throwingNotification,
    permission: "granted",
  });
  const permissionHost = makeHost();
  const permissionController = createPushLifecycle({
    browser: permissionBrowser,
    getDeviceId: () => "browser-1234",
    hostFor: () => permissionHost,
  });
  assert.equal(
    await permissionController.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: { desktopId: "desktop-1", endpoint: "https://desktop.example.test" },
    }),
    false,
  );
  assert.equal(requested, 0);
  assert.equal(permissionHost.calls.config, 0);
  permissionController.dispose();

  const throwingWindow = {
    addEventListener() {
      throw new Error("add listener");
    },
    removeEventListener() {
      throw new Error("remove listener");
    },
    matchMedia: () => ({ matches: false }),
  };
  const workingEnv = makePushEnv({ subscription: null });
  const workingHost = makeHost({ publicKey: "AQID" });
  const browserWithThrowingWindow = makeBrowser({
    serviceWorker: workingEnv.serviceWorker,
    permission: "granted",
    window: throwingWindow,
    permissions: {
      query: () => {
        throw new Error("query failed");
      },
    },
  });
  const workingController = createPushLifecycle({
    browser: browserWithThrowingWindow,
    getDeviceId: () => "browser-1234",
    hostFor: () => workingHost,
  });
  assert.equal(
    await workingController.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: { desktopId: "desktop-1", endpoint: "https://desktop.example.test" },
    }),
    true,
  );
  assert.equal(workingHost.calls.register.length, 1);
  workingController.dispose();

  const readyFailureEnv = makePushEnv({
    subscription: null,
    ready: new Promise((_, reject) => setImmediate(() => reject(new Error("worker failed")))),
  });
  const readyBrowser = makeBrowser({
    serviceWorker: readyFailureEnv.serviceWorker,
    permission: "granted",
  });
  const readyHost = makeHost({ publicKey: "AQID" });
  const readyWarnings = [];
  const readyController = createPushLifecycle({
    browser: readyBrowser,
    getDeviceId: () => "browser-1234",
    hostFor: () => readyHost,
    onWarning: (error) => readyWarnings.push(error),
  });
  assert.equal(
    await readyController.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: { desktopId: "desktop-1", endpoint: "https://desktop.example.test" },
    }),
    false,
  );
  assert.equal(readyWarnings.length, 1);
  assert.match(String(readyWarnings[0].message), /worker failed/);
  assert.equal(readyHost.calls.register.length, 0);
  readyController.dispose();

  for (const mode of ["get", "toJSON"]) {
    const failure = new Error(`${mode} failed`);
    let failingEnv;
    if (mode === "get") {
      failingEnv = makePushEnv({
        subscription: null,
        getSubscription: () => Promise.reject(failure),
      });
    } else {
      const badSub = makeSubscription({
        appKey: keyBytes([1, 2, 3]),
        toJSON: () => {
          throw failure;
        },
      });
      failingEnv = makePushEnv({ subscription: badSub });
    }
    const failingHost = makeHost({ publicKey: "AQID" });
    const failingWarnings = [];
    const failingBrowser = makeBrowser({
      serviceWorker: failingEnv.serviceWorker,
      permission: "granted",
    });
    const failingController = createPushLifecycle({
      browser: failingBrowser,
      getDeviceId: () => "browser-1234",
      hostFor: () => failingHost,
      onWarning: (error) => failingWarnings.push(error),
    });
    assert.equal(
      await failingController.update({
        connected: true,
        notificationsEnabled: true,
        activeDesktop: { desktopId: "desktop-1", endpoint: "https://desktop.example.test" },
      }),
      false,
    );
    assert.equal(failingWarnings.length, 1);
    assert.equal(failingWarnings[0], failure);
    assert.equal(failingHost.calls.register.length, 0);
    failingController.dispose();
  }
});

await test("web push lifecycle: supports iOS standalone only and does not prompt or request permission automatically", async () => {
  const iphoneUA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15";
  let requested = 0;
  const requestPermission = () => {
    requested += 1;
    return Promise.resolve("granted");
  };
  const tabBrowser = makeBrowser({
    permission: "default",
    userAgent: iphoneUA,
    standalone: false,
    requestPermission,
    serviceWorker: makePushEnv().serviceWorker,
  });
  assert.equal(supportsWebPushRegistration(tabBrowser), false);
  assert.equal(shouldPromptForWebPushPermission(true, tabBrowser), false);
  let tabHostFor = 0;
  const tabController = createPushLifecycle({
    browser: tabBrowser,
    getDeviceId: () => "browser-1234",
    hostFor: () => {
      tabHostFor += 1;
      return makeHost();
    },
  });
  assert.equal(
    await tabController.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: { desktopId: "desktop-1", endpoint: "https://desktop.example.test" },
    }),
    false,
  );
  assert.equal(tabHostFor, 1);
  assert.equal(requested, 0);
  assert.equal(tabBrowser.localStorage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);
  tabController.dispose();

  const env = makePushEnv({ subscription: null });
  const standaloneBrowser = makeBrowser({
    permission: "granted",
    userAgent: iphoneUA,
    standalone: true,
    requestPermission,
    serviceWorker: env.serviceWorker,
  });
  assert.equal(supportsWebPushRegistration(standaloneBrowser), true);
  assert.equal(shouldPromptForWebPushPermission(true, standaloneBrowser), false);
  const standaloneHost = makeHost({ publicKey: "AQID" });
  const standaloneController = createPushLifecycle({
    browser: standaloneBrowser,
    getDeviceId: () => "browser-1234",
    hostFor: () => standaloneHost,
  });
  assert.equal(
    await standaloneController.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: { desktopId: "desktop-1", endpoint: "https://desktop.example.test" },
    }),
    true,
  );
  assert.equal(requested, 0);
  assert.equal(standaloneHost.calls.register.length, 1);
  standaloneController.dispose();

  assert.equal(
    supportsWebPushRegistration(
      makeBrowser({
        permission: "granted",
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        maxTouchPoints: 3,
        standalone: false,
      }),
    ),
    false,
  );
  assert.equal(
    supportsWebPushRegistration(
      makeBrowser({
        permission: "granted",
        userAgent: "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X)",
        standalone: true,
      }),
    ),
    true,
  );
});

await test("web push lifecycle: isolates access tokens from host payloads, storage, errors and warnings", async () => {
  const storage = memoryStorage();
  const env = makePushEnv({ subscription: null });
  const secret = "super-secret-access-token";
  const consoleLogs = [];
  const browser = makeBrowser({
    storage,
    serviceWorker: env.serviceWorker,
    permission: "granted",
    console: {
      warn: (...args) => consoleLogs.push(args),
    },
  });
  const failure = new Error("registration refused");
  let fail = true;
  const host = makeHost({
    publicKey: "AQID",
    register: () => {
      if (fail) throw failure;
    },
  });
  const hostForCalls = [];
  const warnings = [];
  const controller = createPushLifecycle({
    browser,
    getDeviceId: () => "browser-1234",
    hostFor: (desktop) => {
      hostForCalls.push(desktop);
      return host;
    },
    onWarning: (error) => warnings.push(error),
  });
  const desktop = {
    desktopId: "desktop-1",
    endpoint: "https://desktop.example.test",
    accessToken: secret,
    sessionRevision: "rev-1",
  };

  assert.equal(
    await controller.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: desktop,
    }),
    false,
  );
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0], failure);
  assert.equal(JSON.stringify(warnings.map(String)).includes(secret), false);
  assert.equal(JSON.stringify(hostForCalls).includes(secret), false);
  assert.deepEqual(hostForCalls, [
    {
      desktopId: "desktop-1",
      endpoint: "https://desktop.example.test",
      sessionRevision: "rev-1",
    },
  ]);
  assert.equal("accessToken" in hostForCalls[0], false);
  assert.equal(JSON.stringify(host.calls.register).includes(secret), false);
  assert.equal(JSON.stringify(storage.snapshot()).includes(secret), false);
  assert.deepEqual(storage.snapshot(), {});
  assert.equal(consoleLogs.length, 0);

  fail = false;
  const rotatedToken = "another-secret-token";
  assert.equal(
    await controller.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: { ...desktop, accessToken: rotatedToken },
    }),
    true,
  );
  assert.equal(host.calls.config, 2);
  assert.equal(host.calls.register.length, 2);
  assert.equal(hostForCalls.length, 2);
  assert.equal(JSON.stringify(hostForCalls).includes(rotatedToken), false);
  assert.equal(JSON.stringify(host.calls.register).includes(rotatedToken), false);
  assert.equal(JSON.stringify(storage.snapshot()).includes(rotatedToken), false);
  assert.deepEqual(Object.keys(storage.snapshot()), [WEB_PUSH_ACTIVE_STORAGE_KEY]);
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), "1");
  assert.equal(warnings.length, 1);
  controller.dispose();

  const defaultStorage = memoryStorage();
  const defaultEnv = makePushEnv({ subscription: null });
  const logs = [];
  const defaultBrowser = makeBrowser({
    storage: defaultStorage,
    serviceWorker: defaultEnv.serviceWorker,
    permission: "granted",
    console: {
      warn: (...args) => logs.push(args),
    },
  });
  const failingHost = makeHost({
    publicKey: "AQID",
    register: () => Promise.reject(new Error("denied")),
  });
  const defaultController = createPushLifecycle({
    browser: defaultBrowser,
    getDeviceId: () => "browser-1234",
    hostFor: () => failingHost,
  });
  assert.equal(
    await defaultController.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: {
        desktopId: "desktop-2",
        endpoint: "https://two.example.test",
        accessToken: "leaked-token",
      },
    }),
    false,
  );
  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], "[push] Web Push registration failed");
  assert.equal(
    JSON.stringify(logs.map((entry) => entry.map(String))).includes("leaked-token"),
    false,
  );
  assert.equal(JSON.stringify(defaultStorage.snapshot()).includes("leaked-token"), false);
  defaultController.dispose();
});

await test("web push lifecycle: handles permission revocation during an in-flight registration", async () => {
  const storage = memoryStorage();
  const window = fakeWindow();
  const env = makePushEnv({ subscription: null });
  const browser = makeBrowser({
    storage,
    serviceWorker: env.serviceWorker,
    permission: "granted",
    window,
  });
  const deferredRegister = deferred();
  const host = makeHost({ publicKey: "AQID", register: () => deferredRegister.promise });
  const warnings = [];
  const controller = createPushLifecycle({
    browser,
    getDeviceId: () => "browser-1234",
    hostFor: () => host,
    onWarning: (error) => warnings.push(error),
  });
  const desktop = { desktopId: "desktop-1", endpoint: "https://desktop.example.test" };
  const pending = controller.update({
    connected: true,
    notificationsEnabled: true,
    activeDesktop: desktop,
  });
  await waitFor(() => host.calls.register.length === 1, "host register call");
  browser.Notification.permission = "denied";
  window.dispatchEvent(new Event(BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT));
  await flush();
  deferredRegister.resolve(undefined);
  assert.equal(await pending, false);
  await flush();
  assert.equal(storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY), null);
  assert.equal(host.calls.unregister.length, 0);
  assert.equal(host.calls.config, 1);
  assert.equal(host.calls.register.length, 1);
  assert.equal(warnings.length, 0);

  browser.Notification.permission = "granted";
  window.dispatchEvent(new Event(BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT));
  await waitFor(
    () => storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY) === "1",
    "active marker after re-grant",
  );
  assert.equal(host.calls.config, 2);
  assert.equal(host.calls.register.length, 2);
  controller.dispose();
});

await test("web push lifecycle: stores the active marker safely when storage is unavailable or hostile", async () => {
  const env = makePushEnv({ subscription: null });
  const browser = makeBrowser({ serviceWorker: env.serviceWorker, permission: "granted" });
  Object.defineProperty(browser, "localStorage", {
    get() {
      throw new Error("storage blocked");
    },
  });
  const host = makeHost({ publicKey: "AQID" });
  const controller = createPushLifecycle({
    browser,
    getDeviceId: () => "browser-1234",
    hostFor: () => host,
    onWarning: () => assert.fail("unexpected warning"),
  });
  assert.equal(
    await controller.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: { desktopId: "desktop-1", endpoint: "https://desktop.example.test" },
    }),
    true,
  );
  assert.equal(host.calls.register.length, 1);
  assert.equal(isBrowserWebPushActive(browser), false);
  controller.dispose();

  const throwingStorage = {
    getItem() {
      throw new Error("get blocked");
    },
    setItem() {
      throw new Error("set blocked");
    },
    removeItem() {
      throw new Error("remove blocked");
    },
  };
  assert.doesNotThrow(() => setBrowserWebPushActive(true, throwingStorage));
  assert.equal(isBrowserWebPushActive(throwingStorage), false);
  const env2 = makePushEnv({ subscription: null });
  const browser2 = makeBrowser({
    storage: throwingStorage,
    serviceWorker: env2.serviceWorker,
    permission: "granted",
  });
  const host2 = makeHost({ publicKey: "AQID" });
  const controller2 = createPushLifecycle({
    browser: browser2,
    getDeviceId: () => "browser-1234",
    hostFor: () => host2,
  });
  assert.equal(
    await controller2.update({
      connected: true,
      notificationsEnabled: true,
      activeDesktop: { desktopId: "desktop-1", endpoint: "https://desktop.example.test" },
    }),
    true,
  );
  assert.equal(host2.calls.register.length, 1);
  await unregisterWebPush(host2, "browser-1234", { browser: browser2 });
  assert.deepEqual(host2.calls.unregister, ["browser-1234"]);
  assert.doesNotThrow(() => setBrowserWebPushActive(false, throwingStorage));
  controller2.dispose();

  const partialStorage = {
    getItem: (key) => (key === WEB_PUSH_ACTIVE_STORAGE_KEY ? "1" : null),
    setItem: () => {},
  };
  assert.equal(isBrowserWebPushActive(partialStorage), true);
  assert.doesNotThrow(() => setBrowserWebPushActive(false, partialStorage));
  assert.equal(isBrowserWebPushActive(partialStorage), true);
});
