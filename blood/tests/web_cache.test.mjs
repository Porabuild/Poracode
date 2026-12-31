import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { MessageChannel } from "node:worker_threads";

import {
  buildKeyFromModuleUrl,
  checkServiceWorkerBuild,
  registerCanonicalServiceWorker,
  requestServiceWorkerActivation,
  resolvePageBuildKey,
} from "../packages/app_web/browser/worker-registration.js";

const WORKER_TEMPLATE = readFileSync(
  new URL("../packages/app_web/browser/service-worker.js", import.meta.url),
  "utf8",
);

const ORIGIN = "https://app.example";
const BUILD = createHash("sha256").update("blood-web-cache-current-build").digest("hex");
const KEY = BUILD.slice(0, 20);
const PREVIOUS_BUILD = createHash("sha256").update("blood-web-cache-previous-build").digest("hex");
const PREVIOUS_KEY = PREVIOUS_BUILD.slice(0, 20);

const html = (body) => new Response(body, { headers: { "content-type": "text/html" } });
const script = (body = "export const build = 'current';") =>
  new Response(body, { headers: { "content-type": "application/javascript" } });
const textResponse = (body, contentType = "text/plain") =>
  new Response(body, { headers: { "content-type": contentType } });

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition");
    await setImmediate();
  }
}

function pythonReprList(values) {
  return `[${values
    .map((value) => `'${String(value).replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`)
    .join(", ")}]`;
}

function substituteWorker(template, build, precache) {
  return template
    .replaceAll("__BUILD__", build)
    .replaceAll("__PRECACHE__", pythonReprList(precache));
}

/* -------------------------------------------------------------------------- */
/* Fake page platform for worker-registration.js                              */
/* -------------------------------------------------------------------------- */

class FakeElement {
  constructor(tag, attributes = {}) {
    this.tag = tag.toLowerCase();
    this.attributes = new Map(Object.entries(attributes).map(([k, v]) => [k, String(v)]));
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  get name() {
    return this.getAttribute("name") ?? "";
  }
  set name(value) {
    this.setAttribute("name", value);
  }
  get content() {
    return this.getAttribute("content") ?? "";
  }
  set content(value) {
    this.setAttribute("content", value);
  }
  get href() {
    return this.getAttribute("href") ?? "";
  }
  set href(value) {
    this.setAttribute("href", value);
  }
  get src() {
    return this.getAttribute("src") ?? "";
  }
  set src(value) {
    this.setAttribute("src", value);
  }
}

class FakeWindow extends EventTarget {
  constructor(url) {
    super();
    this.location = new URL(url);
    this.isSecureContext = true;
    this.poracodeHost = undefined;
  }
}

class FakeDocument {
  constructor(win) {
    this.window = win;
    this.elements = [];
    this.readyState = "complete";
    this.head = {
      append: (element) => {
        this.elements.push(element);
      },
    };
  }
  get baseURI() {
    const base = this.querySelector("base[href]");
    const href = base ? base.getAttribute("href") : null;
    if (href) {
      try {
        return new URL(href, this.window.location.href).href;
      } catch {
        return this.window.location.href;
      }
    }
    return this.window.location.href;
  }
  createElement(tag) {
    return new FakeElement(tag);
  }
  querySelector(selector) {
    if (selector === "base[href]") {
      return (
        this.elements.find((el) => el.tag === "base" && el.getAttribute("href") !== null) ?? null
      );
    }
    const meta = /^meta\[name="([^"]+)"\]$/.exec(selector);
    if (meta) {
      return (
        this.elements.find((el) => el.tag === "meta" && el.getAttribute("name") === meta[1]) ?? null
      );
    }
    return null;
  }
  querySelectorAll(selector) {
    if (selector === "script[src], link[href]") {
      return this.elements.filter(
        (el) =>
          (el.tag === "script" && el.getAttribute("src") !== null) ||
          (el.tag === "link" && el.getAttribute("href") !== null),
      );
    }
    return [];
  }
}

const savedGlobals = new Map();

function setGlobal(name, value) {
  if (!savedGlobals.has(name)) {
    savedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  }
  Object.defineProperty(globalThis, name, {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  });
}

function restoreGlobals() {
  for (const [name, descriptor] of savedGlobals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }
  savedGlobals.clear();
}

function makeWorkerStub() {
  return {
    messages: [],
    postMessage(message) {
      this.messages.push(message);
    },
  };
}

function makeRegistration() {
  const registration = new EventTarget();
  registration.active = makeWorkerStub();
  registration.waiting = makeWorkerStub();
  registration.installing = makeWorkerStub();
  return registration;
}

function makeServiceWorkerContainer(registration, registerImpl) {
  const container = new EventTarget();
  container.registerCalls = [];
  container.register = async (...args) => {
    container.registerCalls.push(args);
    if (registerImpl) return registerImpl(...args);
    return registration;
  };
  container.ready = Promise.resolve(registration);
  return container;
}

async function withPage(options, run) {
  const entries = options.entries ?? [];
  const win = new FakeWindow(options.url ?? `${ORIGIN}/`);
  if (options.secure !== undefined) win.isSecureContext = options.secure;
  if (options.poracodeHost !== undefined) win.poracodeHost = options.poracodeHost;
  const doc = new FakeDocument(win);
  doc.readyState = options.readyState ?? "complete";
  if (options.markMeta !== undefined) {
    doc.head.append(
      new FakeElement("meta", { name: "poracode-build-asset-base", content: options.markMeta }),
    );
  }
  if (options.baseHref !== undefined) {
    doc.head.append(new FakeElement("base", { href: options.baseHref }));
  }
  for (const element of options.elements ?? []) doc.head.append(element);
  const nav = { onLine: options.onLine ?? true };
  if ("serviceWorker" in options) nav.serviceWorker = options.serviceWorker;
  else if (options.withServiceWorker !== false) nav.serviceWorker = options.defaultServiceWorker;
  const perf = globalThis.performance;
  const perfDescriptor = Object.getOwnPropertyDescriptor(perf, "getEntriesByType");
  Object.defineProperty(perf, "getEntriesByType", {
    configurable: true,
    writable: true,
    value: (type) => (type === "resource" ? entries.map((name) => ({ name })) : []),
  });
  setGlobal("window", win);
  setGlobal("document", doc);
  setGlobal("navigator", nav);
  setGlobal("PerformanceObserver", options.PerformanceObserver);
  try {
    return await run({ window: win, document: doc, navigator: nav, entries });
  } finally {
    if (perfDescriptor) Object.defineProperty(perf, "getEntriesByType", perfDescriptor);
    else delete perf.getEntriesByType;
    restoreGlobals();
  }
}

/* -------------------------------------------------------------------------- */
/* Page registration tests (registerServiceWorker.test.ts)                    */
/* -------------------------------------------------------------------------- */

await test("notifies all worker lifecycles of actual root assets from a nested local route", async () => {
  const registration = makeRegistration();
  const serviceWorker = makeServiceWorkerContainer(registration);
  const entries = [
    `${ORIGIN}/assets/entry.js`,
    `${ORIGIN}/assets/lazy.css`,
    `${ORIGIN}/thread/assets/wrong.js`,
    `${ORIGIN}/icons/icon.svg`,
    "https://elsewhere.example/assets/entry.js",
  ];
  await withPage(
    {
      url: `${ORIGIN}/thread/thread-1?host=local#resume`,
      markMeta: "/",
      entries,
      serviceWorker,
    },
    async (page) => {
      const route = page.window.location.href;
      registerCanonicalServiceWorker();
      await waitFor(() => registration.active.messages.length === 2);
      assert.equal(serviceWorker.registerCalls.length, 1);
      assert.deepEqual(serviceWorker.registerCalls[0], [
        "/service-worker.js",
        { scope: "/", updateViaCache: "none" },
      ]);
      const message = {
        type: "cache-build-assets",
        urls: [entries[0], entries[1]],
      };
      for (const worker of [registration.active, registration.waiting, registration.installing]) {
        assert.deepEqual(worker.messages.at(-1), message);
      }
      registration.dispatchEvent(new Event("updatefound"));
      assert.equal(registration.installing.messages.length, 2);
      assert.deepEqual(registration.installing.messages.at(-1), message);
      assert.equal(page.window.location.href, route);
    },
  );
});

await test("preserves an old relative build without private metadata", async () => {
  const registration = makeRegistration();
  const serviceWorker = makeServiceWorkerContainer(registration);
  const entries = [
    `${ORIGIN}/assets/entry.js`,
    `${ORIGIN}/assets/lazy.css`,
    `${ORIGIN}/thread/assets/wrong.js`,
    `${ORIGIN}/icons/icon.svg`,
    "https://elsewhere.example/assets/entry.js",
  ];
  await withPage(
    {
      url: `${ORIGIN}/thread/thread-1?host=local#resume`,
      entries,
      serviceWorker,
    },
    async () => {
      registerCanonicalServiceWorker();
      await waitFor(() => registration.active.messages.length > 0);
      assert.deepEqual(serviceWorker.registerCalls[0], [
        "/service-worker.js",
        { scope: "/", updateViaCache: "none" },
      ]);
      assert.deepEqual(registration.active.messages.at(-1), {
        type: "cache-build-assets",
        urls: [entries[2]],
      });
    },
  );
});

await test("keeps a declared hosted subpath for worker scope and asset notification", async () => {
  const registration = makeRegistration();
  const serviceWorker = makeServiceWorkerContainer(registration);
  const entries = [`${ORIGIN}/hosted/assets/main.js`];
  await withPage(
    {
      url: `${ORIGIN}/hosted/`,
      markMeta: "/hosted/",
      entries,
      serviceWorker,
    },
    async () => {
      registerCanonicalServiceWorker();
      await waitFor(() => registration.active.messages.length > 0);
      assert.equal(serviceWorker.registerCalls.length, 1);
      assert.deepEqual(serviceWorker.registerCalls[0], [
        "/hosted/service-worker.js",
        { scope: "/hosted/", updateViaCache: "none" },
      ]);
      assert.deepEqual(registration.active.messages.at(-1), {
        type: "cache-build-assets",
        urls: [entries[0]],
      });
    },
  );
});

await test("uses the existing document base for relative loaded-asset URLs", async () => {
  const registration = makeRegistration();
  const serviceWorker = makeServiceWorkerContainer(registration);
  const entries = [`${ORIGIN}/hosted/assets/main.js`];
  await withPage(
    {
      url: `${ORIGIN}/hosted/`,
      baseHref: "/hosted/",
      entries,
      serviceWorker,
    },
    async (page) => {
      registerCanonicalServiceWorker();
      await waitFor(() => registration.active.messages.length > 0);
      assert.deepEqual(registration.active.messages.at(-1), {
        type: "cache-build-assets",
        urls: [entries.at(-1)],
      });
      const base = page.document.querySelector("base[href]");
      assert.equal(base.getAttribute("href"), "/hosted/");
    },
  );
});

await test("waits for load once and keeps registration rejection best-effort", async () => {
  const registration = makeRegistration();
  const serviceWorker = makeServiceWorkerContainer(registration, async () => {
    throw new Error("offline");
  });
  await withPage(
    {
      url: `${ORIGIN}/`,
      readyState: "loading",
      serviceWorker,
    },
    async (page) => {
      registerCanonicalServiceWorker();
      assert.equal(serviceWorker.registerCalls.length, 0);
      page.window.dispatchEvent(new Event("load"));
      page.window.dispatchEvent(new Event("load"));
      await waitFor(() => serviceWorker.registerCalls.length === 1);
      assert.equal(registration.active.messages.length, 0);
    },
  );
});

await test("retries service-worker registration once connectivity returns after an offline boot", async () => {
  const registration = makeRegistration();
  const serviceWorker = makeServiceWorkerContainer(registration);
  await withPage(
    {
      url: `${ORIGIN}/`,
      markMeta: "/",
      onLine: false,
      serviceWorker,
    },
    async (page) => {
      registerCanonicalServiceWorker();
      assert.equal(serviceWorker.registerCalls.length, 0);
      page.navigator.onLine = true;
      page.window.dispatchEvent(new Event("online"));
      await waitFor(() => serviceWorker.registerCalls.length === 1);
    },
  );
});

await test("chat sidebar never registers the standalone PWA or schedules it on reconnect", async () => {
  for (const online of [true, false]) {
    const serviceWorker = makeServiceWorkerContainer(makeRegistration());
    await withPage(
      { url: `${ORIGIN}/app/?host=paired&surface=chat-sidebar`, onLine: online, serviceWorker },
      async (page) => {
        registerCanonicalServiceWorker();
        page.navigator.onLine = true;
        page.window.dispatchEvent(new Event("online"));
        await setImmediate();
        assert.equal(serviceWorker.registerCalls.length, 0);
      },
    );
  }
});

await test("skips electron insecure missing-api and offline delivery", async () => {
  {
    const registration = makeRegistration();
    const serviceWorker = makeServiceWorkerContainer(registration);
    await withPage(
      { url: `${ORIGIN}/`, poracodeHost: { present: true }, serviceWorker },
      async () => {
        registerCanonicalServiceWorker();
        await setImmediate();
        assert.equal(serviceWorker.registerCalls.length, 0);
      },
    );
  }
  {
    const registration = makeRegistration();
    const serviceWorker = makeServiceWorkerContainer(registration);
    await withPage({ url: `${ORIGIN}/`, secure: false, serviceWorker }, async () => {
      registerCanonicalServiceWorker();
      await setImmediate();
      assert.equal(serviceWorker.registerCalls.length, 0);
    });
  }
  {
    await withPage({ url: `${ORIGIN}/`, withServiceWorker: false }, async () => {
      registerCanonicalServiceWorker();
    });
  }
  {
    const registration = makeRegistration();
    const serviceWorker = makeServiceWorkerContainer(registration);
    await withPage({ url: `${ORIGIN}/`, onLine: false, serviceWorker }, async () => {
      registerCanonicalServiceWorker();
      await setImmediate();
      assert.equal(serviceWorker.registerCalls.length, 0);
    });
  }
});

await test("returns page build key from a built module path and restricts notifications to that asset namespace", async () => {
  const registration = makeRegistration();
  const serviceWorker = makeServiceWorkerContainer(registration);
  const key = KEY;
  const entries = [
    `${ORIGIN}/assets/${key}/app.js`,
    `${ORIGIN}/assets/${key}/worker-registration.js`,
    `${ORIGIN}/assets/${"b".repeat(20)}/other.js`,
    `${ORIGIN}/thread/assets/${key}/wrong.js`,
    `${ORIGIN}/icons/icon.png`,
  ];
  const moduleUrl = `${ORIGIN}/assets/${key}/worker-registration.js`;
  assert.equal(buildKeyFromModuleUrl(moduleUrl), key);
  assert.equal(buildKeyFromModuleUrl("https://app.example/other/app.js"), null);
  await withPage(
    {
      url: `${ORIGIN}/thread/1`,
      markMeta: "/",
      entries,
      serviceWorker,
      elements: [new FakeElement("script", { type: "module", src: `./assets/${key}/app.js` })],
    },
    async () => {
      assert.equal(resolvePageBuildKey(), key);
      registerCanonicalServiceWorker();
      await waitFor(() => registration.active.messages.length === 2);
      assert.deepEqual(registration.active.messages.at(-1), {
        type: "cache-build-assets",
        urls: [entries[0], entries[1]],
      });
      assert.deepEqual(serviceWorker.registerCalls[0], [
        "/service-worker.js",
        { scope: "/", updateViaCache: "none" },
      ]);
    },
  );
});

await test("answers the worker build handshake with the page build key and exposes explicit activation and check helpers", async () => {
  const registration = makeRegistration();
  const serviceWorker = makeServiceWorkerContainer(registration);
  const key = KEY;
  await withPage(
    {
      url: `${ORIGIN}/`,
      markMeta: "/",
      entries: [],
      serviceWorker,
      elements: [new FakeElement("script", { type: "module", src: `./assets/${key}/app.js` })],
    },
    async () => {
      registerCanonicalServiceWorker();
      await waitFor(() => registration.active.messages.length === 2);
      const replies = [];
      const replyPort = { postMessage: (message) => replies.push(message) };
      const event = new Event("message");
      Object.defineProperty(event, "data", {
        value: { type: "poracode-build-activated", version: key },
      });
      Object.defineProperty(event, "ports", { value: [replyPort] });
      serviceWorker.dispatchEvent(event);
      assert.deepEqual(replies, [{ version: key }]);

      const waiting = makeWorkerStub();
      requestServiceWorkerActivation({ waiting });
      assert.deepEqual(waiting.messages, [{ type: "activate-build" }]);
      const active = makeWorkerStub();
      checkServiceWorkerBuild({ active, installing: null, waiting: null }, key);
      assert.deepEqual(active.messages, [{ type: "check-build", version: key }]);
      const busyActive = makeWorkerStub();
      checkServiceWorkerBuild({ active: busyActive, installing: {}, waiting: null }, key);
      assert.equal(busyActive.messages.length, 0);
    },
  );
});

await test("streams newly observed build resources to build workers", async () => {
  const registration = makeRegistration();
  const serviceWorker = makeServiceWorkerContainer(registration);
  let observerCallback = null;
  class FakePerformanceObserver {
    constructor(callback) {
      observerCallback = callback;
    }
    observe() {}
  }
  await withPage(
    {
      url: `${ORIGIN}/`,
      markMeta: "/",
      entries: [],
      serviceWorker,
      PerformanceObserver: FakePerformanceObserver,
    },
    async () => {
      registerCanonicalServiceWorker();
      await waitFor(() => registration.active.messages.length === 2);
      const freshUrl = `${ORIGIN}/assets/lazy.js`;
      observerCallback({ getEntries: () => [{ name: freshUrl }] });
      const expected = { type: "cache-build-assets", urls: [freshUrl] };
      for (const worker of [registration.active, registration.waiting, registration.installing]) {
        assert.deepEqual(worker.messages.at(-1), expected);
      }
    },
  );
});

/* -------------------------------------------------------------------------- */
/* Worker fixture (real worker source in an explicit fake platform)           */
/* -------------------------------------------------------------------------- */

function createWorkerFixture(options = {}) {
  const scope = options.scope ?? `${ORIGIN}/`;
  const scopeUrl = new URL(scope);
  const origin = scopeUrl.origin;
  const scopePath = scopeUrl.pathname.endsWith("/") ? scopeUrl.pathname : `${scopeUrl.pathname}/`;
  scopeUrl.pathname = scopePath;
  const build = options.build ?? BUILD;
  const key = build.slice(0, 20);
  const previousBuild = options.previousBuild ?? PREVIOUS_BUILD;
  const oldKey = previousBuild.slice(0, 20);
  const scriptUrl = options.scriptUrl ?? `${origin}${scopePath}service-worker.js`;
  const shellPath = `${scopePath}index.html`;
  const manifestPath = `${scopePath}manifest.webmanifest`;
  const iconPath = `${scopePath}icons/icon.png`;
  const appPath = `${scopePath}assets/${key}/app.js`;
  const shellBody =
    options.shell ?? `<!doctype html><script type="module" src="./assets/${key}/app.js"></script>`;
  const precache = options.precache ?? [
    "./index.html",
    "./manifest.webmanifest",
    "./icons/icon.png",
    `./assets/${key}/app.js`,
  ];
  const cachePrefix = `poracode-blood:${scopeUrl.href}:`;
  const currentName = `${cachePrefix}${build}`;
  const oldName = `${cachePrefix}${previousBuild}`;
  const oldShell = `<!doctype html><script src="./assets/${oldKey}/previous.js"></script>`;
  const oldAssetPath = `${scopePath}assets/${oldKey}/previous.js`;

  const state = {
    offline: false,
    clients: [],
    installing: false,
    waiting: false,
    routes: new Map(),
  };
  const defaultRoutes = [
    [scopePath, () => html(shellBody)],
    [shellPath, () => html(shellBody)],
    [manifestPath, () => textResponse("{}", "application/manifest+json")],
    [iconPath, () => textResponse("icon", "image/png")],
    [appPath, () => script()],
  ];
  for (const [path, handler] of defaultRoutes) state.routes.set(path, handler);
  for (const [path, handler] of Object.entries(options.routes ?? {})) {
    state.routes.set(path, handler);
  }

  const cacheKey = (input) => {
    const raw = typeof input === "string" ? input : input.url;
    return new URL(raw, origin).href;
  };
  const requestHeadersOf = (input) => {
    if (input && typeof input === "object" && input.headers) {
      return input.headers instanceof Headers ? input.headers : new Headers(input.headers);
    }
    return new Headers();
  };

  const stores = new Map();
  const deleted = [];
  const openCalls = [];
  const matchCalls = [];

  function entryFor(cacheName, keyHref) {
    return stores.get(cacheName)?.get(keyHref);
  }

  function seedEntry(cacheName, path, response, { originHeader = null } = {}) {
    if (!stores.has(cacheName)) stores.set(cacheName, new Map());
    stores.get(cacheName).set(cacheKey(path), {
      response: response.clone(),
      originHeader,
    });
  }

  function matchIn(cacheName, input, queryOptions = {}) {
    const entry = entryFor(cacheName, cacheKey(input));
    if (!entry) return undefined;
    const vary = (entry.response.headers.get("vary") ?? "")
      .toLowerCase()
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    if (vary.includes("origin") && !queryOptions.ignoreVary) {
      const requestOrigin = requestHeadersOf(input).get("origin");
      if (requestOrigin !== entry.originHeader) return undefined;
    }
    return entry.response.clone();
  }

  const caches = {
    async open(name) {
      openCalls.push(name);
      if (!stores.has(name)) stores.set(name, new Map());
      const entries = stores.get(name);
      return {
        async match(input, queryOptions = {}) {
          matchCalls.push({ cache: name, input, options: queryOptions });
          const found = matchIn(name, input, queryOptions);
          return found;
        },
        async put(input, response) {
          entries.set(cacheKey(input), {
            response: response.clone(),
            originHeader: requestHeadersOf(input).get("origin"),
          });
        },
        async add(input) {
          const response = await fetch(input);
          if (!response.ok) throw new TypeError("Cache.add non-success response");
          entries.set(cacheKey(input), { response: response.clone(), originHeader: null });
        },
      };
    },
    async keys() {
      return [...stores.keys()];
    },
    async delete(name) {
      deleted.push(name);
      return stores.delete(name);
    },
    async match(input, queryOptions = {}) {
      matchCalls.push({ cache: null, input, options: queryOptions });
      for (const name of stores.keys()) {
        const found = matchIn(name, input, queryOptions);
        if (found) return found;
      }
      return undefined;
    },
  };

  const fetchCalls = [];
  let fetchImpl = async (input, init, url) => {
    if (state.offline) throw new TypeError("simulated offline network");
    const handler = state.routes.get(url.pathname + url.search) ?? state.routes.get(url.pathname);
    if (!handler) throw new TypeError(`simulated unavailable resource: ${url.pathname}`);
    return handler(url, init);
  };
  const fakeFetch = async (input, init) => {
    const raw = typeof input === "string" ? input : input.url;
    const url = new URL(raw, origin);
    fetchCalls.push({ url: url.href, pathname: url.pathname, search: url.search, init });
    return fetchImpl(input, init, url);
  };

  const notifications = [];
  const openedWindows = [];
  const controlMessages = [];
  const skipCalls = [];
  let claims = 0;
  const workerIdentity = { scriptURL: scriptUrl };

  const self = {
    location: new URL(scriptUrl),
    registration: {
      scope: scopeUrl.href,
      get installing() {
        return state.installing ? {} : null;
      },
      get waiting() {
        return state.waiting ? {} : null;
      },
      active: {
        postMessage: (message) => controlMessages.push(message),
      },
      showNotification: async (title, notificationOptions) => {
        notifications.push({ title, options: notificationOptions });
      },
    },
    addEventListener: (type, handler) => {
      listeners.set(type, handler);
    },
    skipWaiting: () => {
      skipCalls.push(true);
      return Promise.resolve();
    },
    clients: {
      claim: async () => {
        claims++;
      },
      matchAll: async () => state.clients,
      openWindow: async (url) => {
        openedWindows.push(url);
        return null;
      },
    },
  };

  const listeners = new Map();
  const timers = [];
  const setTimer = (callback, delay, ...args) => {
    if (delay === 500) {
      timers.push({ callback, delay });
      return timers.length;
    }
    return setTimeout(callback, delay, ...args);
  };

  const source =
    options.source ?? substituteWorker(options.template ?? WORKER_TEMPLATE, build, precache);
  runInNewContext(source, {
    URL,
    Response,
    Headers,
    caches,
    fetch: fakeFetch,
    MessageChannel,
    clearTimeout,
    setTimeout: setTimer,
    self,
    console,
  });

  seedEntry(oldName, shellPath, html(oldShell));
  seedEntry(oldName, oldAssetPath, script("previous();"));
  stores.set("unrelated-cache", new Map());

  function dispatch(type, event = {}) {
    const work = [];
    const listener = listeners.get(type);
    if (!listener) throw new Error(`Missing ${type} listener`);
    listener({
      ...event,
      waitUntil: (promise) => {
        work.push(Promise.resolve(promise));
      },
    });
    return Promise.all(work);
  }

  function startFetch(requestPath, requestOptions = {}) {
    const url = /^https?:/.test(requestPath) ? requestPath : new URL(requestPath, origin).href;
    const incoming = {
      method: requestOptions.method ?? "GET",
      url,
      mode: requestOptions.mode ?? "cors",
      cache: requestOptions.cache ?? "default",
      headers: new Headers(requestOptions.headers ?? {}),
    };
    let responded = false;
    let responsePromise = Promise.resolve(null);
    const work = [];
    const listener = listeners.get("fetch");
    listener({
      request: incoming,
      respondWith: (value) => {
        responded = true;
        responsePromise = Promise.resolve(value);
      },
      waitUntil: (promise) => {
        work.push(Promise.resolve(promise));
      },
    });
    for (const timer of timers.splice(0)) {
      assert.equal(timer.delay, 500);
      timer.callback();
    }
    return { responded, response: responsePromise, lifetime: Promise.all(work), request: incoming };
  }

  async function request(requestPath, requestOptions = {}) {
    const started = startFetch(requestPath, requestOptions);
    if (!started.responded) throw new Error(`Request was not intercepted: ${requestPath}`);
    try {
      return await started.response;
    } finally {
      await started.lifetime;
    }
  }

  return {
    origin,
    scope: scopeUrl.href,
    scopePath,
    build,
    key,
    scriptUrl,
    shellPath,
    manifestPath,
    iconPath,
    appPath,
    oldAssetPath,
    oldName,
    currentName,
    cachePrefix,
    state,
    stores,
    deleted,
    openCalls,
    matchCalls,
    fetchCalls,
    notifications,
    openedWindows,
    controlMessages,
    skillCalls: skipCalls,
    workerIdentity,
    caches,
    self,
    dispatch,
    install: () => dispatch("install"),
    activate: () => dispatch("activate"),
    async upgrade() {
      await dispatch("install");
      await this.activateWaiting();
      await dispatch("activate");
    },
    activateWaiting: () => dispatch("message", { data: { type: "activate-build" } }),
    message: (urls) => dispatch("message", { data: { type: "cache-build-assets", urls } }),
    refresh: () => dispatch("message", { data: controlMessages.shift(), source: workerIdentity }),
    checkBuild: (version, client) =>
      dispatch("message", { data: { type: "check-build", version }, source: client }),
    startFetch,
    request,
    fetchNow: async (requestPath, requestOptions) => request(requestPath, requestOptions),
    seedEntry,
    setFetchImpl: (next) => {
      fetchImpl = next;
    },
    get claims() {
      return claims;
    },
    get skips() {
      return skipCalls.length;
    },
    cacheHas(cacheName, path) {
      return stores.get(cacheName)?.has(cacheKey(path)) ?? false;
    },
    async cacheText(cacheName, path) {
      const response = matchIn(cacheName, path);
      return response ? response.text() : null;
    },
    cacheKeys(cacheName) {
      return [...(stores.get(cacheName)?.keys() ?? [])];
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Worker build model tests (serviceWorker.test.ts)                           */
/* -------------------------------------------------------------------------- */

await test("matches immutable modules across Origin Vary variants for offline startup", async () => {
  const fixture = createWorkerFixture({
    routes: {
      [`/assets/${KEY}/app.js`]: () =>
        new Response("export const build = 'current';", {
          headers: { "content-type": "application/javascript", vary: "Origin" },
        }),
    },
  });
  await fixture.upgrade();
  fixture.state.offline = true;
  const response = await fixture.request(fixture.appPath, {
    headers: { origin: ORIGIN },
  });
  assert.equal(await response.text(), "export const build = 'current';");
  assert.ok(fixture.matchCalls.some((call) => call.options && call.options.ignoreVary === true));
});

await test("invalidates the cache identity when service-worker behavior changes", async () => {
  assert.equal((WORKER_TEMPLATE.match(/__BUILD__/g) ?? []).length, 1);
  assert.equal((WORKER_TEMPLATE.match(/__PRECACHE__/g) ?? []).length, 1);
  assert.equal(/__PORACODE_/.test(WORKER_TEMPLATE), false);

  const digest = (stagedFiles) => {
    const hash = createHash("sha256");
    for (const [name, bytes] of [...stagedFiles].sort(([a], [b]) => a.localeCompare(b))) {
      hash.update(name);
      hash.update(createHash("sha256").update(bytes).digest());
    }
    return hash.digest("hex");
  };
  const firstBuild = digest([
    ["service-worker.js", WORKER_TEMPLATE],
    ["index.html", "<!doctype html>"],
  ]);
  const secondBuild = digest([
    ["service-worker.js", `${WORKER_TEMPLATE}\nself.first = true;`],
    ["index.html", "<!doctype html>"],
  ]);
  assert.notEqual(firstBuild, secondBuild);

  const first = createWorkerFixture({ build: firstBuild });
  await first.install();
  const second = createWorkerFixture({ build: secondBuild });
  await second.install();
  assert.ok(first.openCalls.includes(first.currentName));
  assert.ok(second.openCalls.includes(second.currentName));
  assert.notEqual(first.currentName, second.currentName);
  assert.ok(first.currentName.endsWith(firstBuild));
  assert.ok(second.currentName.endsWith(secondBuild));
});

await test("preserves build placeholders and accepts python-repr precache arrays", async () => {
  const template = WORKER_TEMPLATE;
  const literal = pythonReprList([
    "./index.html",
    `./assets/${KEY}/app.js`,
    "./manifest.webmanifest",
    "./icons/icon.png",
  ]);
  assert.match(literal, /^\[/);
  assert.match(literal, /'\.\/index\.html'/);
  const source = template.replace("__BUILD__", BUILD).replace("__PRECACHE__", literal);
  assert.equal(source.includes("__BUILD__"), false);
  assert.equal(source.includes("__PRECACHE__"), false);
  const fixture = createWorkerFixture({ source, build: BUILD });
  await fixture.upgrade();
  assert.ok(fixture.cacheHas(fixture.currentName, fixture.shellPath));
  assert.ok(fixture.cacheHas(fixture.currentName, fixture.appPath));
});

/* -------------------------------------------------------------------------- */
/* Worker install/refresh tests (serviceWorkerInstall.test.ts)                */
/* -------------------------------------------------------------------------- */

await test("waits for the current deployment with cache mode no-cache and reload instead of serving the previous shell", async () => {
  for (const cacheMode of ["no-cache", "reload"]) {
    const fixture = createWorkerFixture();
    const network = Promise.withResolvers();
    fixture.state.routes.set("/threads", () => network.promise);
    const pending = fixture.startFetch("/threads", { mode: "navigate", cache: cacheMode });
    await setImmediate();
    network.resolve(html(fixtureShell(fixture)));
    const response = await pending.response;
    await pending.lifetime;
    assert.equal(await response.text(), fixtureShell(fixture));
  }
});

function fixtureShell(fixture) {
  return `<!doctype html><script type="module" src="./assets/${fixture.key}/app.js"></script>`;
}

await test("keeps the fast cached shell fallback for ordinary slow navigations", async () => {
  const fixture = createWorkerFixture();
  const network = Promise.withResolvers();
  fixture.state.routes.set("/threads", () => network.promise);
  const pending = fixture.startFetch("/threads", { mode: "navigate" });
  const response = await pending.response;
  const body = await response.text();
  network.resolve(html(fixtureShell(fixture)));
  await pending.lifetime;
  assert.equal(body, `<!doctype html><script src="./assets/${PREVIOUS_KEY}/previous.js"></script>`);
});

await test("preserves the previous offline shell when cache mode no-cache and reload cannot reach the network", async () => {
  for (const cacheMode of ["no-cache", "reload"]) {
    const fixture = createWorkerFixture();
    fixture.state.offline = true;
    const response = await fixture.request("/threads", {
      mode: "navigate",
      cache: cacheMode,
    });
    assert.equal(
      await response.text(),
      `<!doctype html><script src="./assets/${PREVIOUS_KEY}/previous.js"></script>`,
    );
    assert.deepEqual(fixture.deleted, []);
  }
});

await test("activates a complete shell immediately on explicit request while retaining the previous asset graph", async () => {
  const fixture = createWorkerFixture();
  await fixture.install();
  assert.equal(fixture.skips, 0);
  assert.equal(fixture.claims, 0);
  await fixture.activateWaiting();
  assert.equal(fixture.skips, 1);
  await fixture.activate();
  assert.equal(fixture.claims, 1);
  assert.deepEqual(fixture.deleted, []);
  assert.ok(fixture.stores.has("unrelated-cache"));
  fixture.state.offline = true;
  assert.equal(
    await (await fixture.request("/thread/resume", { mode: "navigate" })).text(),
    fixtureShell(fixture),
  );
  assert.equal(
    await (await fixture.request(fixture.appPath)).text(),
    "export const build = 'current';",
  );
  assert.equal(await (await fixture.request(fixture.oldAssetPath)).text(), "previous();");
});

await test("accepts the activation handshake after an installed update reaches waiting", async () => {
  const fixture = createWorkerFixture();
  await fixture.activateWaiting();
  assert.equal(fixture.skips, 1);
  assert.deepEqual(fixture.deleted, []);
});

await test("keeps the installed offline shell when an online navigation sees a newer deployment", async () => {
  const fixture = createWorkerFixture();
  await fixture.upgrade();
  const nextShell = fixtureShell(fixture).replaceAll(fixture.key, "nextnextnextnextnext");
  fixture.state.routes.set("/", () => html(nextShell));
  assert.equal(
    await (await fixture.request("/", { mode: "navigate", cache: "reload" })).text(),
    nextShell,
  );
  fixture.state.offline = true;
  assert.equal(
    await (await fixture.request("/", { mode: "navigate" })).text(),
    fixtureShell(fixture),
  );
});

await test("bounds retained build caches without deleting unrelated origin data", async () => {
  const fixture = createWorkerFixture();
  const legacyName = `${fixture.cachePrefix}legacy-failed-install`;
  const otherScopePrefix = `poracode-blood:${ORIGIN}/other/:`;
  fixture.stores.set(legacyName, new Map());
  fixture.stores.set(`${otherScopePrefix}build`, new Map());
  await fixture.upgrade();
  assert.deepEqual(fixture.deleted, []);
  await fixture.refresh();
  assert.deepEqual(fixture.deleted, [fixture.oldName, legacyName]);
  assert.ok(fixture.stores.has("unrelated-cache"));
  assert.ok(fixture.stores.has(`${otherScopePrefix}build`));
  assert.ok(fixture.stores.has(fixture.currentName));
});

await test("joins all client navigations and retains legacy graphs until every client has the new build", async () => {
  const fixture = createWorkerFixture();
  const gate = Promise.withResolvers();
  const versions = ["previous", "previous"];
  let navigations = 0;
  for (const index of [0, 1]) {
    fixture.state.clients.push({
      type: "window",
      url: `${ORIGIN}/thread/${index}?host=saved#resume`,
      visibilityState: "hidden",
      postMessage: (_message, ports) => ports[0].postMessage({ version: versions[index] }),
      navigate: async (url) => {
        const target = new URL(url);
        assert.equal(target.pathname, `/thread/${index}`);
        assert.equal(target.searchParams.get("host"), "saved");
        assert.equal(target.searchParams.has("__poracode_reload"), true);
        assert.equal(target.hash, "#resume");
        navigations++;
        await gate.promise;
        versions[index] = fixture.key;
      },
    });
  }
  const legacyName = `${fixture.cachePrefix}legacy-failed-install`;
  fixture.stores.set(legacyName, new Map());
  await fixture.upgrade();
  let settled = false;
  const refresh = fixture.refresh().then(() => {
    settled = true;
  });
  try {
    await waitFor(() => navigations === 2);
    assert.equal(settled, false);
    assert.deepEqual(fixture.deleted, []);
    fixture.state.offline = true;
    assert.equal(await (await fixture.request(fixture.oldAssetPath)).text(), "previous();");
  } finally {
    gate.resolve();
    await refresh;
  }
  assert.equal(settled, true);
  assert.equal(fixture.stores.has(fixture.oldName), false);
  assert.ok(fixture.stores.has(fixture.currentName));
});

await test("keeps a legacy client's graph if its navigation fails", async () => {
  const fixture = createWorkerFixture();
  fixture.state.clients.push({
    type: "window",
    url: `${ORIGIN}/thread/1`,
    visibilityState: "hidden",
    postMessage: (_message, ports) => ports[0].postMessage({ version: "previous" }),
    navigate: async () => {
      throw new Error("navigation interrupted");
    },
  });
  await fixture.upgrade();
  await fixture.refresh();
  assert.deepEqual(fixture.deleted, []);
  fixture.state.offline = true;
  assert.equal(await (await fixture.request(fixture.oldAssetPath)).text(), "previous();");
});

await test("does not prune the active build when an installing worker receives optional warming", async () => {
  const fixture = createWorkerFixture();
  await fixture.message([`${ORIGIN}${fixture.appPath}`]);
  assert.deepEqual(fixture.deleted, []);
  assert.ok(fixture.stores.has(fixture.oldName));
  fixture.state.offline = true;
  assert.equal(await (await fixture.request(fixture.oldAssetPath)).text(), "previous();");
});

await test("refreshes a resumed old document when this worker was already activated", async () => {
  const fixture = createWorkerFixture();
  let version = "previous";
  let navigations = 0;
  const client = {
    type: "window",
    url: `${ORIGIN}/thread/resumed`,
    visibilityState: "hidden",
    postMessage: (_message, ports) => ports[0].postMessage({ version }),
    navigate: async () => {
      navigations++;
      version = fixture.key;
    },
  };
  fixture.state.clients.push(client);
  await fixture.upgrade();
  await fixture.checkBuild("previous", client);
  assert.equal(navigations, 1);
  assert.equal(fixture.stores.has(fixture.oldName), false);
});

await test("does not reload a newer document back through an older worker during installation", async () => {
  const fixture = createWorkerFixture();
  let navigations = 0;
  const client = {
    type: "window",
    url: `${ORIGIN}/thread/newer-document`,
    visibilityState: "hidden",
    postMessage: (_message, ports) => ports[0].postMessage({ version: "next" }),
    navigate: async () => {
      navigations++;
    },
  };
  fixture.state.clients.push(client);
  await fixture.upgrade();
  fixture.state.installing = true;
  await fixture.checkBuild("next", client);
  assert.equal(navigations, 0);
  assert.deepEqual(fixture.deleted, []);
});

await test("does not let a retiring active worker delete the next worker's in-progress cache", async () => {
  const fixture = createWorkerFixture();
  await fixture.upgrade();
  const futureName = `${fixture.cachePrefix}${"f".repeat(64)}`;
  fixture.stores.set(futureName, new Map());
  await fixture.refresh();
  assert.equal(fixture.stores.has(fixture.oldName), false);
  assert.ok(fixture.stores.has(fixture.currentName));
  assert.ok(fixture.stores.has(futureName));
});

await test("rejects a missing shell while retaining the previous offline build", async () => {
  const fixture = createWorkerFixture();
  fixture.state.offline = true;
  await assert.rejects(fixture.upgrade(), /simulated offline/);
  assert.deepEqual(fixture.deleted, [fixture.currentName]);
  assert.equal(fixture.claims, 0);
  assert.equal(
    await (await fixture.request("/", { mode: "navigate" })).text(),
    `<!doctype html><script src="./assets/${PREVIOUS_KEY}/previous.js"></script>`,
  );
  assert.equal(await (await fixture.request(fixture.oldAssetPath)).text(), "previous();");
});

await test("rejects an incomplete entry module without retiring the usable previous build", async () => {
  const fixture = createWorkerFixture();
  fixture.state.routes.set(fixture.appPath, () => {
    throw new TypeError("network interrupted");
  });
  await assert.rejects(fixture.upgrade(), /network interrupted/);
  assert.deepEqual(fixture.deleted, [fixture.currentName]);
  assert.equal(fixture.claims, 0);
  assert.equal(fixture.stores.has(fixture.currentName), false);
  fixture.state.offline = true;
  assert.equal(
    await (await fixture.request("/", { mode: "navigate" })).text(),
    `<!doctype html><script src="./assets/${PREVIOUS_KEY}/previous.js"></script>`,
  );
});

await test("rejects an update missing a required dynamic startup chunk even when the entry is cached", async () => {
  const fixture = createWorkerFixture({
    precache: [
      "./index.html",
      "./manifest.webmanifest",
      "./icons/icon.png",
      `./assets/${KEY}/app.js`,
      `./assets/${KEY}/remoteBridge.js`,
    ],
  });
  await assert.rejects(fixture.upgrade(), /remoteBridge\.js/);
  assert.equal(fixture.skips, 0);
  assert.equal(fixture.stores.has(fixture.currentName), false);
  assert.ok(fixture.stores.has(fixture.oldName));
  fixture.state.offline = true;
  assert.equal(
    await (await fixture.request("/", { mode: "navigate" })).text(),
    `<!doctype html><script src="./assets/${PREVIOUS_KEY}/previous.js"></script>`,
  );
});

await test("rejects a different deployment's shell during installation", async () => {
  const fixture = createWorkerFixture();
  const otherShell = `<!doctype html><script type="module" src="./assets/${"b".repeat(20)}/app.js"></script>`;
  fixture.state.routes.set(fixture.shellPath, () => html(otherShell));
  await assert.rejects(fixture.upgrade(), /deployment changed/);
  assert.equal(fixture.skips, 0);
  assert.deepEqual(fixture.deleted, [fixture.currentName]);
  assert.ok(fixture.stores.has(fixture.oldName));
});

await test("does not replace the previous build with an HTTP-200 error page", async () => {
  const fixture = createWorkerFixture();
  fixture.state.routes.set(fixture.shellPath, () => html("<h1>Temporarily unavailable</h1>"));
  await assert.rejects(fixture.upgrade(), /no build assets/);
  assert.deepEqual(fixture.deleted, [fixture.currentName]);
  assert.equal(fixture.claims, 0);
});

await test("rejects an HTTP-200 HTML fallback before caching it as an entry module", async () => {
  const fixture = createWorkerFixture();
  fixture.state.routes.set(fixture.appPath, () => html(fixtureShell(fixture)));
  await assert.rejects(fixture.upgrade(), /build asset/);
  assert.equal(fixture.stores.has(fixture.currentName), false);
  assert.deepEqual(fixture.deleted, [fixture.currentName]);
  assert.equal(fixture.claims, 0);
});

await test("does not poison optional prewarming and retries when a real script is available", async () => {
  const fixture = createWorkerFixture();
  fixture.state.routes.set(fixture.appPath, () => html(fixtureShell(fixture)));
  await fixture.message([`${ORIGIN}${fixture.appPath}`]);
  assert.equal(fixture.stores.get(fixture.currentName)?.has(`${ORIGIN}${fixture.appPath}`), false);
  fixture.state.routes.set(fixture.appPath, () => script());
  await fixture.message([`${ORIGIN}${fixture.appPath}`]);
  fixture.state.offline = true;
  assert.equal(
    await (await fixture.request(fixture.appPath)).text(),
    "export const build = 'current';",
  );
});

await test("refuses a poisoned legacy cache hit offline and repairs it online", async () => {
  const fixture = createWorkerFixture();
  fixture.seedEntry(fixture.currentName, fixture.appPath, html(fixtureShell(fixture)));
  fixture.state.offline = true;
  await assert.rejects(fixture.request(fixture.appPath), /simulated offline/);
  fixture.state.offline = false;
  await fixture.message([`${ORIGIN}${fixture.appPath}`]);
  fixture.state.offline = true;
  assert.equal(
    await (await fixture.request(fixture.appPath)).text(),
    "export const build = 'current';",
  );
});

await test("keeps manifest and icon fetches optional for a complete runnable shell", async () => {
  const fixture = createWorkerFixture();
  for (const path of [fixture.manifestPath, fixture.iconPath]) {
    fixture.state.routes.set(path, () => {
      throw new TypeError("optional resource unavailable");
    });
  }
  await fixture.upgrade();
  fixture.state.offline = true;
  assert.equal(
    await (await fixture.request("/", { mode: "navigate" })).text(),
    fixtureShell(fixture),
  );
  assert.equal(
    await (await fixture.request(fixture.appPath)).text(),
    "export const build = 'current';",
  );
});

await test("fetches the shell with reload and caches manifest icon and keyed assets separately", async () => {
  const fixture = createWorkerFixture();
  await fixture.upgrade();
  const shellFetch = fixture.fetchCalls.find((call) => call.pathname === fixture.shellPath);
  assert.ok(shellFetch);
  assert.equal(shellFetch.init?.cache, "reload");
  assert.ok(fixture.cacheHas(fixture.currentName, fixture.shellPath));
  assert.ok(fixture.cacheHas(fixture.currentName, fixture.manifestPath));
  assert.ok(fixture.cacheHas(fixture.currentName, fixture.iconPath));
  assert.ok(fixture.cacheHas(fixture.currentName, fixture.appPath));
  assert.equal(
    fixture.cacheHas(fixture.currentName, `${fixture.scopePath}service-worker.js`),
    false,
  );
});

await test("skips install entries outside the current scope and key", async () => {
  const fixture = createWorkerFixture({
    precache: [
      "./index.html",
      `./assets/${KEY}/app.js`,
      `./assets/${"b".repeat(20)}/foreign.js`,
      "https://elsewhere.example/assets/foreign.js",
      "../escape.js",
      "/api/leak",
    ],
  });
  await fixture.upgrade();
  const fetchedPaths = fixture.fetchCalls.map((call) => call.pathname);
  assert.equal(fetchedPaths.includes("/index.html"), true);
  assert.equal(fetchedPaths.includes(fixture.appPath), true);
  assert.equal(
    fetchedPaths.some(
      (path) => path.includes("foreign") || path.includes("escape") || path.includes("/api/"),
    ),
    false,
  );
  assert.equal(fixture.cacheKeys(fixture.currentName).length, 2);
});

/* -------------------------------------------------------------------------- */
/* Worker prewarm tests (serviceWorkerPrewarm.test.ts)                        */
/* -------------------------------------------------------------------------- */

await test("reuses immutable assets in its own cache, including Origin Vary variants", async () => {
  const fixture = createWorkerFixture();
  fixture.seedEntry(fixture.currentName, fixture.appPath, script(), {
    originHeader: "https://other-origin.example",
  });
  await fixture.message([`${ORIGIN}${fixture.appPath}`]);
  assert.equal(fixture.fetchCalls.length, 0);
  assert.ok(
    fixture.matchCalls.some(
      (call) =>
        call.cache === fixture.currentName &&
        call.options?.ignoreVary === true &&
        (typeof call.input === "string" ? call.input : call.input.url) === fixture.appPath,
    ),
  );
});

await test("joins overlapping snapshots while retaining each newly discovered asset", async () => {
  const fixture = createWorkerFixture();
  const gate = Promise.withResolvers();
  fixture.setFetchImpl(async (input) => {
    const url = typeof input === "string" ? input : input.url;
    await gate.promise;
    return {
      ok: true,
      headers: new Headers({ "content-type": "application/javascript" }),
      clone() {
        return this;
      },
      text: async () => `script:${url}`,
    };
  });
  fixture.fetchCalls.length = 0;
  const first = fixture.message([
    `${fixture.scopePath}assets/${KEY}/a.js`,
    `${fixture.scopePath}assets/${KEY}/b.js`,
    `${fixture.scopePath}assets/${KEY}/a.js`,
  ]);
  const second = fixture.message([
    `${fixture.scopePath}assets/${KEY}/b.js`,
    `${fixture.scopePath}assets/${KEY}/c.js`,
  ]);
  let joined = false;
  void Promise.all([first, second]).then(() => {
    joined = true;
  });
  try {
    await waitFor(() => fixture.fetchCalls.length === 3);
    assert.equal(joined, false);
  } finally {
    gate.resolve();
    await Promise.all([first, second]);
  }
  const stored = fixture.cacheKeys(fixture.currentName).sort();
  assert.deepEqual(stored, [
    `${ORIGIN}${fixture.scopePath}assets/${KEY}/a.js`,
    `${ORIGIN}${fixture.scopePath}assets/${KEY}/b.js`,
    `${ORIGIN}${fixture.scopePath}assets/${KEY}/c.js`,
  ]);
});

await test("bounds active fills across different simultaneous messages without dropping assets", async () => {
  const fixture = createWorkerFixture();
  const gate = Promise.withResolvers();
  let active = 0;
  let peak = 0;
  fixture.setFetchImpl(async (input) => {
    const url = typeof input === "string" ? input : input.url;
    peak = Math.max(peak, ++active);
    await gate.promise;
    active--;
    return new Response(`script:${url}`, {
      headers: { "content-type": "application/javascript" },
    });
  });
  fixture.fetchCalls.length = 0;
  const urls = Array.from(
    { length: 16 },
    (_, index) => `${ORIGIN}${fixture.scopePath}assets/${KEY}/${index}.js`,
  );
  const first = fixture.message(urls.slice(0, 8));
  const second = fixture.message(urls.slice(8));
  try {
    await waitFor(() => fixture.fetchCalls.length === 4);
    assert.equal(peak, 4);
  } finally {
    gate.resolve();
    await Promise.all([first, second]);
  }
  assert.equal(fixture.fetchCalls.length, 16);
  assert.equal(fixture.stores.get(fixture.currentName).size, 16);
  assert.equal(peak, 4);
  assert.equal(active, 0);
});

await test("retires failed fills so a later notification can retry", async () => {
  const fixture = createWorkerFixture();
  const url = `${ORIGIN}${fixture.scopePath}assets/${KEY}/retry.js`;
  const originalFetch = fixture.state.routes;
  let fail = true;
  originalFetch.set(fixture.scopePath + `assets/${KEY}/retry.js`, () => {
    if (fail) throw new TypeError("offline");
    return script();
  });
  await fixture.message([url]);
  assert.equal(fixture.stores.get(fixture.currentName)?.size ?? 0, 0);
  fail = false;
  await fixture.message([url]);
  assert.ok(fixture.cacheHas(fixture.currentName, fixture.scopePath + `assets/${KEY}/retry.js`));
  assert.equal(fixture.fetchCalls.filter((call) => call.pathname.endsWith("/retry.js")).length, 2);
});

await test("keeps legacy HTML fallback entries eligible for repair", async () => {
  const fixture = createWorkerFixture();
  fixture.seedEntry(fixture.currentName, fixture.appPath, html(fixtureShell(fixture)));
  fixture.fetchCalls.length = 0;
  await fixture.message([fixture.appPath]);
  assert.equal(fixture.fetchCalls.length, 1);
  assert.equal(fixture.fetchCalls[0].pathname, fixture.appPath);
});

await test("refills an evicted asset without retaining a permanent completion index", async () => {
  const fixture = createWorkerFixture();
  const url = `${ORIGIN}${fixture.scopePath}assets/${KEY}/evicted.js`;
  fixture.state.routes.set(fixture.scopePath + `assets/${KEY}/evicted.js`, () =>
    script("evicted();"),
  );
  await fixture.message([url]);
  assert.ok(fixture.cacheHas(fixture.currentName, fixture.scopePath + `assets/${KEY}/evicted.js`));
  fixture.stores
    .get(fixture.currentName)
    .delete(`${ORIGIN}${fixture.scopePath}assets/${KEY}/evicted.js`);
  await fixture.message([url]);
  assert.ok(fixture.cacheHas(fixture.currentName, fixture.scopePath + `assets/${KEY}/evicted.js`));
  assert.equal(
    fixture.fetchCalls.filter((call) => call.pathname.endsWith("/evicted.js")).length,
    2,
  );
});

await test("keeps other origins, runtime endpoints and other build roots outside prewarming", async () => {
  const fixture = createWorkerFixture();
  fixture.state.routes.set(`/assets/${KEY}/valid.js`, () => script("valid();"));
  await fixture.message([
    `${ORIGIN}${fixture.scopePath}assets/${KEY}/valid.js`,
    "https://elsewhere.example/assets/foreign.js",
    "/api/git/call",
    "/assets/other-build.js",
    `${ORIGIN}${fixture.scopePath}assets/${"b".repeat(20)}/other.js`,
    `${ORIGIN}/other/assets/${KEY}/nested.js`,
  ]);
  assert.deepEqual(fixture.cacheKeys(fixture.currentName), [
    `${ORIGIN}${fixture.scopePath}assets/${KEY}/valid.js`,
  ]);
  assert.equal(fixture.fetchCalls.length, 1);
  assert.equal(fixture.fetchCalls[0].pathname, `${fixture.scopePath}assets/${KEY}/valid.js`);
});

/* -------------------------------------------------------------------------- */
/* Security, scoping and notification policies                                */
/* -------------------------------------------------------------------------- */

await test("skips non-GET cross-origin bearer-bearing range runtime and query requests without caching", async () => {
  const fixture = createWorkerFixture();
  fixture.state.routes.set("/api/git/call", () => textResponse("host-data", "application/json"));
  const skipped = [
    fixture.startFetch(fixture.appPath, { method: "POST" }),
    fixture.startFetch("https://elsewhere.example/thread/x"),
    fixture.startFetch(fixture.appPath, { headers: { authorization: "Bearer secret" } }),
    fixture.startFetch(fixture.appPath, { headers: { "proxy-authorization": "Basic secret" } }),
    fixture.startFetch(fixture.appPath, { headers: { range: "bytes=0-10" } }),
    fixture.startFetch(`${fixture.appPath}?token=secret`),
    fixture.startFetch(`${fixture.manifestPath}?x=1`),
    fixture.startFetch("/api/git/call"),
    fixture.startFetch("/ws"),
    fixture.startFetch("/oauth/token"),
    fixture.startFetch("/.well-known/assetlinks.json"),
    fixture.startFetch("/forward/test"),
    fixture.startFetch("https://user:pass@app.example/assets/x.js"),
  ];
  for (const result of skipped) {
    assert.equal(result.responded, false);
  }
  assert.equal(fixture.stores.has(fixture.currentName), false);
  assert.equal(fixture.deleted.length, 0);
});

await test("serves retained previous-build assets from the scoped cache graph without polluting the current build cache", async () => {
  const fixture = createWorkerFixture();
  const unknownOldPath = `${fixture.scopePath}assets/${"c".repeat(20)}/network-only.js`;
  fixture.state.routes.set(unknownOldPath, () => script("network-old();"));
  await fixture.upgrade();
  const previous = await fixture.request(fixture.oldAssetPath);
  assert.equal(await previous.text(), "previous();");
  const networkOnly = await fixture.request(unknownOldPath);
  assert.equal(await networkOnly.text(), "network-old();");
  assert.equal(fixture.cacheHas(fixture.currentName, unknownOldPath), false);
});

await test("keeps nested scopes isolated in cache names fetches and pruning", async () => {
  const fixture = createWorkerFixture({
    scope: `${ORIGIN}/hosted/`,
    scriptUrl: `${ORIGIN}/hosted/service-worker.js`,
  });
  const rootScopeCache = `poracode-blood:${ORIGIN}/:${PREVIOUS_BUILD}`;
  fixture.stores.set(rootScopeCache, new Map());
  await fixture.upgrade();
  assert.equal(fixture.currentName, `poracode-blood:${ORIGIN}/hosted/:${BUILD}`);
  assert.equal(fixture.startFetch(`${ORIGIN}/assets/${KEY}/app.js`).responded, false);
  fixture.state.offline = true;
  assert.equal(
    await (await fixture.request(`/hosted/thread/1`, { mode: "navigate" })).text(),
    fixtureShell(fixture),
  );
  assert.equal(
    await (await fixture.request(`/hosted/assets/${KEY}/app.js`)).text(),
    "export const build = 'current';",
  );
  fixture.state.offline = false;
  await fixture.refresh();
  assert.equal(fixture.stores.has(fixture.oldName), false);
  assert.ok(fixture.stores.has(rootScopeCache));
  assert.ok(fixture.stores.has("unrelated-cache"));
});

await test("shows a notification only when no same-scope window is visible and uses the scoped icon", async () => {
  const fixture = createWorkerFixture({ scope: `${ORIGIN}/hosted/` });
  const payload = {
    title: "Thread ready",
    body: "Open the thread",
    threadId: "host-thread-1",
    url: "/hosted/thread/host-thread-1",
  };
  fixture.state.clients.push({
    type: "window",
    url: `${ORIGIN}/other/thread/1`,
    visibilityState: "visible",
  });
  await fixture.dispatch("push", { data: { json: () => payload } });
  assert.equal(fixture.notifications.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(fixture.notifications[0])), {
    title: "Thread ready",
    options: {
      body: "Open the thread",
      tag: "poracode-thread-host-thread-1",
      data: { url: "/hosted/thread/host-thread-1" },
      icon: "/hosted/icons/icon.png",
      badge: "/hosted/icons/icon.png",
    },
  });
  fixture.state.clients.push({
    type: "window",
    url: `${ORIGIN}/hosted/thread/visible`,
    visibilityState: "visible",
  });
  await fixture.dispatch("push", { data: { json: () => payload } });
  assert.equal(fixture.notifications.length, 1);
});

await test("ignores malformed or unsafe push payloads", async () => {
  const fixture = createWorkerFixture();
  const invalid = [
    null,
    {},
    { title: "t", body: "b", threadId: "", url: "/thread/x" },
    { title: "t", body: "b", threadId: "id", url: "/thread/x?token=1" },
    { title: "t", body: "b", threadId: "id", url: "/thread/x#fragment" },
    { title: "t", body: "b", threadId: "id", url: "/api/git/call" },
    { title: "t", body: "b", threadId: "id", url: "https://evil.example/thread/x" },
    { title: "t", body: "b", threadId: "id", url: "//evil.example/thread/x" },
    { title: "t", body: "b", threadId: "id", url: "/thread/../api" },
    { title: "t", body: "b", threadId: "id", url: "/thread/%5cevil" },
    { title: 1, body: "b", threadId: "id", url: "/thread/x" },
    { title: "t", body: "b", threadId: "id\n", url: "/thread/x" },
  ];
  for (const payload of invalid) {
    await fixture.dispatch("push", { data: { json: () => payload } });
  }
  await fixture.dispatch("push", {
    data: {
      json: () => {
        throw new TypeError("bad json");
      },
    },
  });
  assert.equal(fixture.notifications.length, 0);
});

await test("focuses and navigates an existing same-scope client on notification click", async () => {
  const fixture = createWorkerFixture({ scope: `${ORIGIN}/hosted/` });
  const actions = [];
  const other = {
    type: "window",
    url: `${ORIGIN}/other/thread/1`,
    visibilityState: "hidden",
    navigate: async (url) => actions.push(["other-navigate", url]),
    focus: async () => actions.push(["other-focus"]),
  };
  const existing = {
    type: "window",
    url: `${ORIGIN}/hosted/thread/old`,
    visibilityState: "visible",
    navigate: async (url) => actions.push(["navigate", url]),
    focus: async () => actions.push(["focus"]),
  };
  fixture.state.clients.push(other, existing);
  let closed = 0;
  await fixture.dispatch("notificationclick", {
    notification: {
      data: { url: "/hosted/thread/remote%3Ahost%3At1" },
      close: () => {
        closed++;
      },
    },
  });
  assert.equal(closed, 1);
  assert.deepEqual(actions, [
    ["navigate", `${ORIGIN}/hosted/thread/remote%3Ahost%3At1`],
    ["focus"],
  ]);
});

await test("opens a new window when no same-scope client exists", async () => {
  const fixture = createWorkerFixture({ scope: `${ORIGIN}/hosted/` });
  const actions = [];
  fixture.state.clients.push({
    type: "window",
    url: `${ORIGIN}/other/thread/1`,
    visibilityState: "hidden",
    navigate: async (url) => actions.push(["navigate", url]),
    focus: async () => actions.push(["focus"]),
  });
  await fixture.dispatch("notificationclick", {
    notification: {
      data: { url: "/hosted/thread/thread-1" },
      close: () => {},
    },
  });
  assert.deepEqual(actions, []);
  assert.deepEqual(fixture.openedWindows, [`${ORIGIN}/hosted/thread/thread-1`]);
});

await test("rejects unsafe or out-of-scope notification click urls", async () => {
  const fixture = createWorkerFixture({ scope: `${ORIGIN}/hosted/` });
  const actions = [];
  fixture.state.clients.push({
    type: "window",
    url: `${ORIGIN}/hosted/thread/old`,
    visibilityState: "hidden",
    navigate: async (url) => actions.push(["navigate", url]),
    focus: async () => actions.push(["focus"]),
  });
  const unsafe = [
    "https://app.example/hosted/thread/x",
    "https://evil.example/hosted/thread/x",
    "//evil.example/hosted/thread/x",
    "/hosted/thread/x?token=1",
    "/hosted/thread/x#frag",
    "/hosted/thread/",
    "/hosted/thread/a/b",
    "/hosted/thread/../api",
    "/hosted/thread/%2e%2e/api",
    "/hosted/thread/%5cevil",
    "/hosted/thread/%2fapi",
    "/hosted/thread/a%252fb",
    "/hosted/thread/a%255cb",
    "/hosted\\thread\\x",
    "/hosted/api/git/call",
    "/hosted/settings",
    "/thread/x",
    "/hosted//thread/x",
    "/hosted/thread/%00x",
    "thread/x",
  ];
  for (const url of unsafe) {
    await fixture.dispatch("notificationclick", {
      notification: { data: { url }, close: () => {} },
    });
  }
  assert.deepEqual(actions, []);
  assert.deepEqual(fixture.openedWindows, []);
});

await test("all offline cache fills omit browser credentials and refuse redirects", async () => {
  const fixture = createWorkerFixture();
  await fixture.upgrade();
  assert.ok(fixture.fetchCalls.length > 1);
  for (const call of fixture.fetchCalls) {
    assert.equal(call.init?.credentials, "omit");
    assert.equal(call.init?.redirect, "error");
  }
});

await test("other applications cannot seed a stale executable into the worker's cache lookup", async () => {
  const fixture = createWorkerFixture();
  fixture.seedEntry("unrelated", fixture.appPath, script("not-the-app();"));
  await fixture.upgrade();
  const served = await fixture.request(fixture.appPath);
  assert.doesNotMatch(await served.text(), /not-the-app/u);
});
