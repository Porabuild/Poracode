import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createBrowserDeviceId } from "../packages/app_web/browser/device-id.js";
import {
  canInstall,
  createInstall,
  isIosInstallBrowser,
  isStandaloneDisplay,
  promptInstall,
  subscribeCanInstall,
} from "../packages/app_web/browser/install.js";
import {
  buildEnterUrl,
  buildRawTcpUrl,
  isDirectEndpoint,
  parseRelayVisitorPath,
} from "../packages/app_web/browser/port-forward.js";

const DEVICE_ID_KEY = "poracode.browser.push-device-id.v1";
const SHARED_SETTINGS_KEY = "poracode-shared-settings";

async function withBlockedNetwork(run) {
  const names = ["fetch", "WebSocket", "XMLHttpRequest"];
  const saved = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  let calls = 0;
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: function () {
        calls += 1;
        throw new Error(`Unexpected ${name} use`);
      },
    });
  }
  try {
    await run(() => calls);
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  const operations = [];
  const localStorage = {
    getItem(key) {
      operations.push(["get", key]);
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      operations.push(["set", key, value]);
      map.set(key, value);
    },
  };
  return { map, operations, localStorage };
}

function strictBrowser(parts) {
  const accessed = new Set();
  const proxy = new Proxy(parts, {
    get(target, property, receiver) {
      if (typeof property === "string") {
        accessed.add(property);
        if (!(property in target)) throw new Error(`Unexpected browser access: ${property}`);
      }
      return Reflect.get(target, property, receiver);
    },
  });
  return { proxy, accessed };
}

function fakeLegacyIndexedDB({
  includeDatabases = true,
  databases = [{ name: "lightcode-mobile" }],
  databasesThrows = false,
  openThrows = false,
  openMode = "success",
  hasStore = true,
  transactionThrows = false,
  readThrows = false,
  readError = false,
  readResult = { value: "legacy-device-id" },
} = {}) {
  const log = {
    databasesCalls: 0,
    opens: [],
    transactions: [],
    reads: [],
    databasesOpened: 0,
    closes: 0,
  };
  const factory = {
    open(name) {
      log.opens.push(name);
      if (openThrows) throw new DOMException("Storage is blocked.", "SecurityError");
      const request = {};
      queueMicrotask(() => {
        if (openMode === "error") {
          request.onerror?.();
          return;
        }
        if (openMode === "blocked") {
          request.onblocked?.();
          return;
        }
        log.databasesOpened += 1;
        const database = {
          objectStoreNames: { contains: (store) => hasStore && store === "preferences" },
          close() {
            log.closes += 1;
          },
          transaction(store, mode) {
            log.transactions.push([store, mode]);
            if (transactionThrows) throw new DOMException("Invalid state.", "InvalidStateError");
            const tx = {
              objectStore(storeName) {
                return {
                  get(key) {
                    log.reads.push([storeName, key]);
                    if (readThrows) throw new DOMException("Read failed.", "UnknownError");
                    const read = {};
                    queueMicrotask(() => {
                      if (readError) {
                        read.onerror?.();
                        return;
                      }
                      read.result = readResult;
                      read.onsuccess?.();
                      queueMicrotask(() => tx.oncomplete?.());
                    });
                    return read;
                  },
                };
              },
            };
            return tx;
          },
        };
        request.result = database;
        request.onsuccess?.();
      });
      return request;
    },
  };
  if (includeDatabases) {
    factory.databases = async () => {
      log.databasesCalls += 1;
      if (databasesThrows) throw new DOMException("Storage is denied.", "SecurityError");
      return databases;
    };
  }
  return { factory, log };
}

await test("persists one stable identity for concurrent callers", async () => {
  const storage = makeStorage({ [SHARED_SETTINGS_KEY]: '{"themeMode":"light"}' });
  let uuidCalls = 0;
  const { proxy: browser, accessed } = strictBrowser({
    localStorage: storage.localStorage,
    indexedDB: undefined,
    crypto: {
      randomUUID() {
        uuidCalls += 1;
        return "00000000-0000-4000-8000-000000000001";
      },
    },
  });
  const ids = createBrowserDeviceId(browser);
  await withBlockedNetwork(async (calls) => {
    const [first, second] = await Promise.all([
      ids.getOrCreateBrowserDeviceId(),
      ids.getOrCreateBrowserDeviceId(),
    ]);
    assert.equal(first, "00000000-0000-4000-8000-000000000001");
    assert.equal(second, first);
    assert.equal(uuidCalls, 1);
    assert.equal(await ids.getOrCreateBrowserDeviceId(), first);
    assert.equal(uuidCalls, 1);
    assert.equal(calls(), 0);
  });
  assert.equal(storage.map.get(DEVICE_ID_KEY), "00000000-0000-4000-8000-000000000001");
  assert.equal(storage.map.get(SHARED_SETTINGS_KEY), '{"themeMode":"light"}');
  assert.deepEqual([...storage.map.keys()].sort(), [SHARED_SETTINGS_KEY, DEVICE_ID_KEY].sort());
  assert.deepEqual(
    storage.operations.filter(([kind]) => kind === "set"),
    [["set", DEVICE_ID_KEY, "00000000-0000-4000-8000-000000000001"]],
  );
  assert.deepEqual([...accessed].sort(), ["crypto", "indexedDB", "localStorage"]);
  ids.resetBrowserDeviceIdForTest();
});

await test("answers with a session identity when the id cannot be stored", async () => {
  const storage = makeStorage();
  storage.localStorage.setItem = () => {
    throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
  };
  let uuidCalls = 0;
  const browser = {
    localStorage: storage.localStorage,
    indexedDB: undefined,
    crypto: {
      randomUUID() {
        uuidCalls += 1;
        return "00000000-0000-4000-8000-000000000002";
      },
    },
  };
  const ids = createBrowserDeviceId(browser);
  assert.equal(await ids.getOrCreateBrowserDeviceId(), "00000000-0000-4000-8000-000000000002");
  assert.equal(await ids.getOrCreateBrowserDeviceId(), "00000000-0000-4000-8000-000000000002");
  assert.equal(uuidCalls, 1);
  assert.equal(storage.map.size, 0);
});

await test("returns an already stored id without reading the legacy database", async () => {
  const storage = makeStorage({ [DEVICE_ID_KEY]: "stored-device-id" });
  let uuidCalls = 0;
  const { proxy: browser, accessed } = strictBrowser({
    localStorage: storage.localStorage,
    crypto: {
      randomUUID() {
        uuidCalls += 1;
        return "unused";
      },
    },
  });
  const ids = createBrowserDeviceId(browser);
  assert.equal(await ids.getOrCreateBrowserDeviceId(), "stored-device-id");
  assert.equal(uuidCalls, 0);
  assert.deepEqual([...accessed], ["localStorage"]);
  assert.deepEqual(storage.operations, [["get", DEVICE_ID_KEY]]);
});

await test("migrates a real legacy preference and keeps the new id stable", async () => {
  const storage = makeStorage();
  const legacy = fakeLegacyIndexedDB({ readResult: { value: "legacy-device-id" } });
  let uuidCalls = 0;
  const browser = {
    localStorage: storage.localStorage,
    indexedDB: legacy.factory,
    crypto: {
      randomUUID() {
        uuidCalls += 1;
        return "new-device-id";
      },
    },
  };
  const ids = createBrowserDeviceId(browser);
  const [first, second] = await Promise.all([
    ids.getOrCreateBrowserDeviceId(),
    ids.getOrCreateBrowserDeviceId(),
  ]);
  assert.equal(first, "legacy-device-id");
  assert.equal(second, first);
  assert.equal(uuidCalls, 0);
  assert.equal(legacy.log.databasesCalls, 1);
  assert.deepEqual(legacy.log.opens, ["lightcode-mobile"]);
  assert.deepEqual(legacy.log.transactions, [["preferences", "readonly"]]);
  assert.deepEqual(legacy.log.reads, [["preferences", "pushDeviceId"]]);
  assert.equal(legacy.log.closes, 1);
  assert.equal(storage.map.get(DEVICE_ID_KEY), "legacy-device-id");
});

await test("falls back to a new id when the legacy preference is unavailable or malformed", async () => {
  const scenarios = [
    { includeDatabases: false },
    { databasesThrows: true },
    { databases: [{ name: "other" }] },
    { openThrows: true },
    { openMode: "error" },
    { openMode: "blocked" },
    { hasStore: false },
    { transactionThrows: true },
    { readThrows: true },
    { readError: true },
    { readResult: { value: 42 } },
    { readResult: { value: "" } },
    { readResult: null },
  ];
  for (const [index, scenario] of scenarios.entries()) {
    const storage = makeStorage({ [SHARED_SETTINGS_KEY]: "kept" });
    const legacy = fakeLegacyIndexedDB(scenario);
    let uuidCalls = 0;
    const generated = `generated-${index}`;
    const browser = {
      localStorage: storage.localStorage,
      indexedDB: legacy.factory,
      crypto: {
        randomUUID() {
          uuidCalls += 1;
          return generated;
        },
      },
    };
    const ids = createBrowserDeviceId(browser);
    assert.equal(await ids.getOrCreateBrowserDeviceId(), generated, `scenario ${index}`);
    assert.equal(uuidCalls, 1, `scenario ${index}`);
    assert.equal(storage.map.get(DEVICE_ID_KEY), generated, `scenario ${index}`);
    assert.equal(storage.map.get(SHARED_SETTINGS_KEY), "kept", `scenario ${index}`);
    assert.ok(legacy.log.opens.length <= 1, `scenario ${index}`);
    assert.equal(legacy.log.closes, legacy.log.databasesOpened, `scenario ${index}`);
  }
});

await test("resets the memoized identity after a storage read or uuid failure", async () => {
  const storage = makeStorage();
  let failRead = true;
  const originalGet = storage.localStorage.getItem.bind(storage.localStorage);
  storage.localStorage.getItem = (key) => {
    if (failRead) throw new DOMException("Storage is blocked.", "SecurityError");
    return originalGet(key);
  };
  let uuidCalls = 0;
  let failUuid = true;
  const browser = {
    localStorage: storage.localStorage,
    indexedDB: undefined,
    crypto: {
      randomUUID() {
        uuidCalls += 1;
        if (failUuid) throw new Error("Random source unavailable");
        return "recovered-device-id";
      },
    },
  };
  const ids = createBrowserDeviceId(browser);
  await assert.rejects(ids.getOrCreateBrowserDeviceId(), /Storage is blocked/);
  failRead = false;
  await assert.rejects(ids.getOrCreateBrowserDeviceId(), /Random source unavailable/);
  failUuid = false;
  assert.equal(await ids.getOrCreateBrowserDeviceId(), "recovered-device-id");
  assert.equal(uuidCalls, 2);
  assert.equal(storage.map.get(DEVICE_ID_KEY), "recovered-device-id");
});

function promptEvent({ outcome = "accepted", prompt = async () => {}, userChoice } = {}) {
  let calls = 0;
  const event = new Event("beforeinstallprompt", { cancelable: true });
  Object.defineProperties(event, {
    prompt: {
      value: async () => {
        calls += 1;
        await prompt();
      },
    },
    userChoice: {
      get() {
        return userChoice ? userChoice() : Promise.resolve({ outcome });
      },
    },
  });
  return { event, calls: () => calls };
}

await test("captures the browser install prompt and replays it once", async () => {
  const win = new EventTarget();
  const install = createInstall(win);
  assert.equal(install.canInstall(), false);

  const { event, calls } = promptEvent({ outcome: "accepted" });
  win.dispatchEvent(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(install.canInstall(), true);
  assert.equal(await install.promptInstall(), true);
  assert.equal(calls(), 1);
  assert.equal(install.canInstall(), false);
  assert.equal(await install.promptInstall(), false);
  assert.equal(calls(), 1);

  const dismissed = promptEvent({ outcome: "dismissed" });
  win.dispatchEvent(dismissed.event);
  assert.equal(dismissed.event.defaultPrevented, true);
  assert.equal(install.canInstall(), true);
  assert.equal(await install.promptInstall(), false);
  assert.equal(dismissed.calls(), 1);
  assert.equal(install.canInstall(), false);
  install.dispose();
});

await test("clears a captured install prompt after the app is installed", async () => {
  const win = new EventTarget();
  const install = createInstall(win);
  const notifications = [];
  const unsubscribe = install.subscribeCanInstall(() => notifications.push(install.canInstall()));
  const { event, calls } = promptEvent();
  win.dispatchEvent(event);
  assert.equal(install.canInstall(), true);
  assert.deepEqual(notifications, [true]);

  win.dispatchEvent(new Event("appinstalled"));
  assert.deepEqual(notifications, [true, false]);
  assert.equal(install.canInstall(), false);
  assert.equal(await install.promptInstall(), false);
  assert.equal(calls(), 0);
  unsubscribe();
  install.dispose();
});

await test("detects the standalone display context", () => {
  const view = {
    navigator: {
      standalone: true,
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
      platform: "iPhone",
      maxTouchPoints: 5,
    },
    matchMedia: (query) => ({ matches: query === "(display-mode: standalone)" }),
  };
  assert.equal(isStandaloneDisplay(view), true);
  assert.equal(isIosInstallBrowser(view), false);

  const displayModeOnly = {
    navigator: {
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      platform: "MacIntel",
      maxTouchPoints: 0,
    },
    matchMedia: (query) => ({ matches: query === "(display-mode: standalone)" }),
  };
  assert.equal(isStandaloneDisplay(displayModeOnly), true);
  assert.equal(isIosInstallBrowser(displayModeOnly), false);

  const normalBrowser = {
    navigator: {
      standalone: false,
      userAgent: "Mozilla/5.0 (X11; Linux x86_64)",
      platform: "Linux x86_64",
      maxTouchPoints: 0,
    },
    matchMedia: () => ({ matches: false }),
  };
  assert.equal(isStandaloneDisplay(normalBrowser), false);
  assert.equal(isIosInstallBrowser(normalBrowser), false);
  assert.equal(isStandaloneDisplay({}), false);
  assert.equal(isIosInstallBrowser({}), false);
});

await test("reports the iOS install browser only outside standalone mode", () => {
  const view = (overrides = {}) => ({
    navigator: {
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
      platform: "iPhone",
      maxTouchPoints: 5,
      ...overrides,
    },
    matchMedia: () => ({ matches: false }),
  });
  assert.equal(isIosInstallBrowser(view()), true);
  assert.equal(
    isIosInstallBrowser(view({ userAgent: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)" })),
    true,
  );
  assert.equal(
    isIosInstallBrowser(view({ userAgent: "Mozilla/5.0 (iPod touch; CPU iPhone OS 15_0)" })),
    true,
  );
  assert.equal(
    isIosInstallBrowser(
      view({
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        platform: "MacIntel",
        maxTouchPoints: 5,
      }),
    ),
    true,
  );
  assert.equal(
    isIosInstallBrowser(
      view({
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        platform: "MacIntel",
        maxTouchPoints: 0,
      }),
    ),
    false,
  );
  assert.equal(
    isIosInstallBrowser(
      view({
        userAgent: "Mozilla/5.0 (Linux; Android 14)",
        platform: "Linux armv8l",
        maxTouchPoints: 5,
      }),
    ),
    false,
  );
  const iosStandalone = view({ standalone: true });
  assert.equal(isIosInstallBrowser(iosStandalone), false);
  const displayModeIos = view();
  displayModeIos.matchMedia = (query) => ({ matches: query === "(display-mode: standalone)" });
  assert.equal(isIosInstallBrowser(displayModeIos), false);
});

await test("clears a consumed prompt when prompting or user choice rejects", async () => {
  const win = new EventTarget();
  const install = createInstall(win);
  const failedPrompt = promptEvent({
    prompt: async () => {
      throw new DOMException("Install is not allowed.", "NotAllowedError");
    },
  });
  win.dispatchEvent(failedPrompt.event);
  assert.equal(await install.promptInstall(), false);
  assert.equal(failedPrompt.calls(), 1);
  assert.equal(install.canInstall(), false);

  const failedChoice = promptEvent({
    userChoice: () => Promise.reject(new DOMException("Prompt closed.", "AbortError")),
  });
  win.dispatchEvent(failedChoice.event);
  assert.equal(await install.promptInstall(), false);
  assert.equal(failedChoice.calls(), 1);
  assert.equal(install.canInstall(), false);

  const recovered = promptEvent({ outcome: "accepted" });
  win.dispatchEvent(recovered.event);
  assert.equal(await install.promptInstall(), true);
  install.dispose();
});

await test("does not replay a prompt twice for concurrent callers", async () => {
  const win = new EventTarget();
  const install = createInstall(win);
  const gate = Promise.withResolvers();
  let calls = 0;
  const event = new Event("beforeinstallprompt", { cancelable: true });
  Object.defineProperties(event, {
    prompt: {
      value: async () => {
        calls += 1;
        await gate.promise;
      },
    },
    userChoice: { value: Promise.resolve({ outcome: "accepted" }) },
  });
  win.dispatchEvent(event);
  const first = install.promptInstall();
  assert.equal(install.canInstall(), false);
  assert.equal(await install.promptInstall(), false);
  assert.equal(calls, 1);
  gate.resolve();
  assert.equal(await first, true);
  install.dispose();
});

await test("notifies subscribers and releases browser listeners on unsubscribe or dispose", async () => {
  const win = new EventTarget();
  const install = createInstall(win);
  const states = [];
  const unsubscribe = install.subscribeCanInstall(() => states.push(install.canInstall()));
  const first = promptEvent();
  win.dispatchEvent(first.event);
  assert.deepEqual(states, [true]);
  assert.equal(await install.promptInstall(), true);
  assert.deepEqual(states, [true, false]);

  unsubscribe();
  const second = promptEvent();
  win.dispatchEvent(second.event);
  assert.deepEqual(states, [true, false]);
  assert.equal(install.canInstall(), true);

  install.dispose();
  assert.equal(install.canInstall(), false);
  const after = promptEvent();
  win.dispatchEvent(after.event);
  assert.equal(after.event.defaultPrevented, false);
  assert.equal(install.canInstall(), false);
  assert.equal(await install.promptInstall(), false);
  const stop = install.subscribeCanInstall(() => {
    throw new Error("Disposed install must not subscribe.");
  });
  stop();
  install.dispose();
});

await test("keeps the default install exports inert without a browser window", async () => {
  assert.equal(canInstall(), false);
  assert.equal(await promptInstall(), false);
  const unsubscribe = subscribeCanInstall(() => {});
  assert.equal(typeof unsubscribe, "function");
  unsubscribe();
  assert.equal(isStandaloneDisplay(), false);
  assert.equal(isIosInstallBrowser(), false);
});

await test('"http://192.168.1.10:3200"', () => {
  assert.equal(isDirectEndpoint("http://192.168.1.10:3200"), true);
});

await test('"https://desktop.example.test"', () => {
  assert.equal(isDirectEndpoint("https://desktop.example.test"), false);
});

await test('"https://relay.example.test/s/desktop-1/"', () => {
  assert.equal(isDirectEndpoint("https://relay.example.test/s/desktop-1/"), false);
});

await test('host "192.168.1.10", port 4100', () => {
  assert.equal(buildRawTcpUrl("192.168.1.10", 4100), "http://192.168.1.10:4100/");
});

await test('host "fd7a:115c:a1e0::1", port 4100', () => {
  assert.equal(buildRawTcpUrl("fd7a:115c:a1e0::1", 4100), "http://[fd7a:115c:a1e0::1]:4100/");
});

await test('host "[::1]", port 4100', () => {
  assert.equal(buildRawTcpUrl("[::1]", 4100), "http://[::1]:4100/");
});

await test("a relay URL with a trailing slash and authenticated entry path", () => {
  assert.equal(
    buildEnterUrl("https://relay.example.test/s/desktop-1/", "/forward/fwd-1/enter?fwt=token"),
    "https://relay.example.test/s/desktop-1/forward/fwd-1/enter?fwt=token",
  );
});

await test("keeps the relay base path in the enter URL and drops endpoint query parameters", () => {
  assert.equal(
    buildEnterUrl(
      "https://relay.example.test/s/desktop-1/?session=abc",
      "/forward/fwd-1/enter?fwt=token",
    ),
    "https://relay.example.test/s/desktop-1/forward/fwd-1/enter?fwt=token",
  );
});

await test("recognizes direct IPv6 and relay paths and rejects malformed endpoint URLs", () => {
  assert.equal(isDirectEndpoint("http://[fd7a:115c:a1e0::1]:3200"), true);
  assert.equal(isDirectEndpoint("http://relay.example.test/s/desktop-1/"), false);
  assert.equal(isDirectEndpoint("https://relay.example.test/s/desktop-1"), false);
  assert.equal(isDirectEndpoint(""), false);
  assert.equal(isDirectEndpoint("not a url"), false);
});

await test("parses relay visitor paths with decoded server ids and safe fallbacks", () => {
  assert.deepEqual(parseRelayVisitorPath("/s/desktop-1/"), {
    serverId: "desktop-1",
    path: "/",
  });
  assert.deepEqual(parseRelayVisitorPath("/s/desktop-1/forward/fwd-1/enter"), {
    serverId: "desktop-1",
    path: "/forward/fwd-1/enter",
  });
  assert.deepEqual(parseRelayVisitorPath("/s/desk%20top/"), {
    serverId: "desk top",
    path: "/",
  });
  assert.equal(parseRelayVisitorPath("/s/"), null);
  assert.equal(parseRelayVisitorPath("/s/%E0%A4%A/"), null);
  assert.equal(parseRelayVisitorPath("/other/s/desktop-1/"), null);
  assert.equal(parseRelayVisitorPath(""), null);
});

await test("builds IPv6 entry URLs and strips trailing slashes and fragments", () => {
  assert.equal(
    buildEnterUrl("http://[fd7a:115c:a1e0::1]:3200", "/forward/fwd-1/enter?fwt=token"),
    "http://[fd7a:115c:a1e0::1]:3200/forward/fwd-1/enter?fwt=token",
  );
  assert.equal(
    buildEnterUrl(
      "https://relay.example.test/s/desktop-1///?session=abc#fragment",
      "/forward/fwd-1/enter?fwt=token",
    ),
    "https://relay.example.test/s/desktop-1/forward/fwd-1/enter?fwt=token",
  );
  assert.equal(
    buildEnterUrl("https://relay.example.test/", "/forward/fwd-1/enter?fwt=token"),
    "https://relay.example.test/forward/fwd-1/enter?fwt=token",
  );
  assert.equal(buildRawTcpUrl("  [fd7a:115c:a1e0::1]  ", 4100), "http://[fd7a:115c:a1e0::1]:4100/");
  assert.equal(buildRawTcpUrl("  fd7a:115c:a1e0::1  ", 4100), "http://[fd7a:115c:a1e0::1]:4100/");
});

await test("URL helpers never open a connection", async () => {
  await withBlockedNetwork(async (calls) => {
    assert.equal(isDirectEndpoint("http://192.168.1.10:3200"), true);
    assert.equal(buildRawTcpUrl("fd7a:115c:a1e0::1", 4100), "http://[fd7a:115c:a1e0::1]:4100/");
    assert.equal(
      buildEnterUrl(
        "https://relay.example.test/s/desktop-1/?session=abc",
        "/forward/fwd-1/enter?fwt=token",
      ),
      "https://relay.example.test/s/desktop-1/forward/fwd-1/enter?fwt=token",
    );
    assert.equal(calls(), 0);
  });
});

await test("forwarding rejects an invalid or credentialed origin before building a navigation target", () => {
  const valid = "/forward/fwd-1/enter?fwt=token";
  for (const endpoint of ["file:///tmp/mock", "ftp://invalid.test/", "http://name@local.test/"]) {
    assert.equal(isDirectEndpoint(endpoint), false);
    assert.throws(() => buildEnterUrl(endpoint, valid), TypeError);
  }
  assert.equal(isDirectEndpoint("http://local.test/s/%FF/"), false);
  for (const path of [
    "//invalid.test",
    "@invalid.test",
    "/forward/../enter?fwt=x",
    valid + "#fragment",
    valid + "&next=untrusted",
  ]) {
    assert.throws(() => buildEnterUrl("http://local.test/", path), TypeError);
  }
  for (const host of [
    "",
    "user@invalid.test",
    "local.test/",
    "host?query",
    "[::1",
    "local.test:1234",
  ]) {
    assert.throws(() => buildRawTcpUrl(host, 3210), TypeError);
  }
  for (const port of [0, -1, 65536, 1.25, NaN])
    assert.throws(() => buildRawTcpUrl("localhost", port), TypeError);
});
