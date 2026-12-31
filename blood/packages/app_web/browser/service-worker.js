// Worker-only service worker for the Blood web build. The build replaces the two
// tokens below with the staged tree digest and the scope-relative precache list.
// Never cache credentialed, cross-origin, query-bearing or host runtime traffic.
const BUILD_VERSION = "__BUILD__";
const PRECACHE_LIST = __PRECACHE__;

const SCOPE_URL = new URL(self.registration.scope);
if (!SCOPE_URL.pathname.endsWith("/")) SCOPE_URL.pathname += "/";
const SCOPE_PATH = SCOPE_URL.pathname;
const ORIGIN = SCOPE_URL.origin;
const CACHE_PREFIX = `poracode-blood:${SCOPE_URL.href}:`;
const CACHE_NAME = `${CACHE_PREFIX}${BUILD_VERSION}`;
const BUILD_KEY = BUILD_VERSION.slice(0, 20);
const ASSET_ROOT_PATH = `${SCOPE_PATH}assets/${BUILD_KEY}/`;
const SHELL_PATH = `${SCOPE_PATH}index.html`;
const MANIFEST_PATH = `${SCOPE_PATH}manifest.webmanifest`;
const NOTIFICATION_ICON_PATH = `${SCOPE_PATH}icons/icon.png`;
const NAVIGATION_FALLBACK_DELAY_MS = 500;
const CLIENT_REPLY_TIMEOUT_MS = 1000;
const MAX_ACTIVE_BUILD_ASSET_FILLS = 4;
const RUNTIME_PATHS = [
  "/ws",
  "/api/",
  "/oauth/",
  "/.well-known/",
  "/forward/",
  "/poracode-ssh-runtime/",
];

function hasControl(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function isUnsafeText(value) {
  return typeof value !== "string" || value.includes("\\") || hasControl(value);
}

function precachePath(entry) {
  if (typeof entry !== "string" || entry.length === 0 || entry.length > 2048) return null;
  if (isUnsafeText(entry) || entry.includes("?") || entry.includes("#")) return null;
  const relative = entry.startsWith("./") ? entry.slice(2) : entry;
  if (relative.split("/").some((segment) => segment === "." || segment === "..")) return null;
  let url;
  try {
    url = new URL(entry, SCOPE_URL);
  } catch {
    return null;
  }
  if (url.origin !== ORIGIN || url.username || url.password) return null;
  if (!url.pathname.startsWith(SCOPE_PATH)) return null;
  return url.pathname;
}

const PRECACHE_PATHS = Array.isArray(PRECACHE_LIST)
  ? [...new Set(PRECACHE_LIST.map(precachePath).filter((value) => value !== null))]
  : [];
const REQUIRED_ASSET_PATHS = PRECACHE_PATHS.filter((path) => path.startsWith(ASSET_ROOT_PATH));
const OPTIONAL_PATHS = PRECACHE_PATHS.filter(
  (path) => path === MANIFEST_PATH || path.startsWith(`${SCOPE_PATH}icons/`),
);
const NOTIFICATION_ICON_URL = PRECACHE_PATHS.includes(NOTIFICATION_ICON_PATH)
  ? NOTIFICATION_ICON_PATH
  : null;

function isHtmlResponse(response) {
  return (response.headers.get("content-type") ?? "").toLowerCase().startsWith("text/html");
}

function referencedAssetKeys(html) {
  const keys = new Set();
  if (typeof html !== "string") return keys;
  for (const match of html.matchAll(/assets\/([A-Za-z0-9_-]+)\//g)) keys.add(match[1]);
  return keys;
}

function validateShellHtml(html) {
  const keys = referencedAssetKeys(html);
  if (keys.size === 0) throw new Error("Application shell has no build assets");
  if (keys.size !== 1 || !keys.has(BUILD_KEY)) {
    throw new Error("Application deployment changed");
  }
}

// All cache fills must be public fetches. Browser-managed cookies do not
// always appear in a service worker's observable Request headers.
const PUBLIC_FETCH = { credentials: "omit", redirect: "error" };
function publicAsset(response) {
  return (
    response.ok &&
    !response.redirected &&
    !isHtmlResponse(response) &&
    !/(?:^|,)\s*(?:private|no-store)\b/iu.test(response.headers.get("cache-control") ?? "")
  );
}

async function cacheBuildAsset(cache, url) {
  const response = await fetch(url, PUBLIC_FETCH);
  // A deployment SPA fallback can return HTTP 200 HTML for a missing hashed
  // asset. Validate before writing so readers never see HTML under a script URL.
  if (!publicAsset(response)) {
    throw new Error(`Unavailable build asset: ${url}`);
  }
  await cache.put(url, response);
}

async function cacheShell() {
  if (!PRECACHE_PATHS.includes(SHELL_PATH)) {
    throw new Error("Application shell is missing from precache");
  }
  const cache = await caches.open(CACHE_NAME);
  const shell = await fetch(SHELL_PATH, { ...PUBLIC_FETCH, cache: "reload" });
  if (!shell.ok || shell.redirected || !isHtmlResponse(shell))
    throw new Error("Unavailable application shell");
  const html = await shell.clone().text();
  validateShellHtml(html);
  await Promise.all(REQUIRED_ASSET_PATHS.map((url) => cacheBuildAsset(cache, url)));
  await cache.put(SHELL_PATH, shell);
  // Branding and install metadata are optional, not runnable-shell prerequisites.
  await Promise.allSettled(
    OPTIONAL_PATHS.map(async (url) => {
      const response = await fetch(url, PUBLIC_FETCH);
      if (!publicAsset(response)) throw new Error(`Unavailable optional asset: ${url}`);
      await cache.put(url, response);
    }),
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    cacheShell().catch(async (error) => {
      // A failed install must not leave a partial cache that looks like a
      // complete offline graph.
      await caches.delete(CACHE_NAME);
      throw error;
    }),
  );
});

const pendingBuildAssets = new Map();
const buildAssetQueue = [];
let activeBuildAssetFills = 0;

function drainBuildAssets() {
  while (activeBuildAssetFills < MAX_ACTIVE_BUILD_ASSET_FILLS && buildAssetQueue.length > 0) {
    const job = buildAssetQueue.shift();
    activeBuildAssetFills++;
    void fillBuildAsset(job);
  }
}

async function fillBuildAsset(job) {
  try {
    const cached = await job.cache.match(job.url, { ignoreVary: true });
    // Repair a legacy HTML fallback instead of treating it as an immutable hit.
    if (!cached || isHtmlResponse(cached)) {
      await cacheBuildAsset(job.cache, job.url);
    }
    job.resolve();
  } catch (error) {
    job.reject(error);
  } finally {
    pendingBuildAssets.delete(job.url);
    activeBuildAssetFills--;
    drainBuildAssets();
  }
}

function queueBuildAsset(cache, url) {
  const existing = pendingBuildAssets.get(url);
  if (existing) return existing;
  const completion = new Promise((resolve, reject) => {
    buildAssetQueue.push({ cache, url, resolve, reject });
  });
  pendingBuildAssets.set(url, completion);
  drainBuildAssets();
  return completion;
}

function validBuildAssetUrls(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 256).flatMap((candidate) => {
    if (typeof candidate !== "string" || candidate.length === 0 || candidate.length > 2048)
      return [];
    if (isUnsafeText(candidate) || candidate.includes("?") || candidate.includes("#")) return [];
    let url;
    try {
      url = new URL(candidate, SCOPE_URL);
    } catch {
      return [];
    }
    if (url.origin !== ORIGIN || url.username || url.password) return [];
    if (!url.pathname.startsWith(ASSET_ROOT_PATH)) return [];
    return [url.pathname];
  });
}

function clientBuildVersion(client) {
  return new Promise((resolve) => {
    let settled = false;
    const channel = new MessageChannel();
    const finish = (version) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof channel.port1.close === "function") channel.port1.close();
      resolve(typeof version === "string" ? version : null);
    };
    const timer = setTimeout(() => finish(null), CLIENT_REPLY_TIMEOUT_MS);
    channel.port1.onmessage = (event) => finish(event.data?.version ?? null);
    try {
      client.postMessage({ type: "poracode-build-activated", version: BUILD_KEY }, [channel.port2]);
    } catch {
      finish(null);
    }
  });
}

async function refreshBuildClient(client) {
  if ((await clientBuildVersion(client)) === BUILD_KEY) return;
  let url;
  try {
    url = new URL(client.url);
  } catch {
    return;
  }
  if (url.origin !== ORIGIN || url.username || url.password) return;
  if (!url.pathname.startsWith(SCOPE_PATH)) return;
  url.searchParams.set("__poracode_reload", String(Date.now()));
  await client.navigate(url.href);
}

async function retirePreviousBuilds() {
  const windows = await self.clients.matchAll({ type: "window" });
  const versions = await Promise.all(windows.map(clientBuildVersion));
  // A failed navigation or suspended old document can still need its graph.
  if (versions.some((version) => version !== BUILD_KEY)) return;
  const keys = await caches.keys();
  const currentIndex = keys.indexOf(CACHE_NAME);
  if (currentIndex < 0) return;
  // Retire only predecessors in this exact origin+scope cache prefix. Never
  // touch unrelated caches or a newer worker's in-progress graph.
  await Promise.all(
    keys
      .slice(0, currentIndex)
      .filter((key) => key.startsWith(CACHE_PREFIX))
      .map((key) => caches.delete(key)),
  );
}

async function refreshClientsAndRetire() {
  const windows = await self.clients.matchAll({ type: "window" });
  await Promise.allSettled(windows.map(refreshBuildClient));
  await retirePreviousBuilds();
}

self.addEventListener("activate", (event) => {
  event.waitUntil(
    self.clients.claim().then(() => {
      const activeWorker = self.registration.active;
      if (activeWorker && typeof activeWorker.postMessage === "function") {
        // Refresh in a separate event so the worker stays alive while WebKit
        // completes client navigations.
        activeWorker.postMessage({ type: "refresh-build-clients" });
      }
    }),
  );
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "activate-build") {
    event.waitUntil(self.skipWaiting());
    return;
  }
  if (data.type === "check-build") {
    if (
      data.version !== BUILD_KEY &&
      event.source?.type === "window" &&
      !self.registration.installing &&
      !self.registration.waiting
    ) {
      event.waitUntil(
        refreshBuildClient(event.source)
          .then(retirePreviousBuilds)
          .catch(() => undefined),
      );
    }
    return;
  }
  if (data.type === "refresh-build-clients" && event.source?.scriptURL === self.location.href) {
    event.waitUntil(refreshClientsAndRetire());
    return;
  }
  if (data.type !== "cache-build-assets") return;
  const urls = validBuildAssetUrls(data.urls);
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => Promise.allSettled(urls.map((url) => queueBuildAsset(cache, url)))),
  );
});

function matchesRuntimePath(pathname) {
  return RUNTIME_PATHS.some((route) =>
    route.endsWith("/")
      ? pathname === route.slice(0, -1) || pathname.startsWith(route)
      : pathname === route,
  );
}

function isRuntimePath(pathname) {
  if (matchesRuntimePath(pathname)) return true;
  if (!pathname.startsWith(SCOPE_PATH)) return false;
  return matchesRuntimePath(`/${pathname.slice(SCOPE_PATH.length)}`);
}

function isSensitiveRequest(request) {
  const headers = request.headers;
  if (!headers || typeof headers.has !== "function") return false;
  return (
    headers.has("authorization") ||
    headers.has("proxy-authorization") ||
    headers.has("cookie") ||
    headers.has("range")
  );
}

function isClientInScope(client) {
  let url;
  try {
    url = new URL(client.url);
  } catch {
    return false;
  }
  return (
    url.origin === ORIGIN && !url.username && !url.password && url.pathname.startsWith(SCOPE_PATH)
  );
}

// A cache belonging to a different application on this origin cannot
// supply a shell or executable asset, even if it stores the same URL.
async function scopedMatch(request, activeOnly = false) {
  const active = await caches.open(CACHE_NAME);
  const match = await active.match(request, { ignoreVary: true });
  if (match || activeOnly) return match;
  const keys = await caches.keys();
  for (const key of keys.reverse()) {
    if (key === CACHE_NAME || !key.startsWith(CACHE_PREFIX)) continue;
    const cache = await caches.open(key);
    const prior = await cache.match(request, { ignoreVary: true });
    if (prior) return prior;
  }
}

function cachedShell() {
  return scopedMatch(SHELL_PATH);
}

function handleNavigation(request, url) {
  // A navigation can be personalized, carry a query, or follow a redirect.
  // Only install's verified credential-free shell belongs in offline storage.
  const networkResponse = fetch(request);
  const lifetime = networkResponse.then(
    () => undefined,
    () => undefined,
  );
  const isReload =
    request.cache === "no-cache" ||
    request.cache === "reload" ||
    url.searchParams.has("__poracode_reload");
  if (isReload) {
    const response = networkResponse.catch(async () => (await cachedShell()) || Response.error());
    return { response, lifetime };
  }
  const response = Promise.race([
    networkResponse,
    new Promise((resolve) => {
      setTimeout(() => {
        void cachedShell().then(resolve);
      }, NAVIGATION_FALLBACK_DELAY_MS);
    }),
  ])
    .then((value) => value || networkResponse)
    .catch(async () => (await cachedShell()) || Response.error());
  return { response, lifetime };
}

async function handleBuildAsset(request) {
  // Hashed assets are immutable. Ignore Vary so a later URL-only cache refresh
  // without an Origin header does not strand a cached offline PWA.
  const cached = await scopedMatch(request, true);
  if (cached && !isHtmlResponse(cached)) return cached;
  const response = await fetch(request, PUBLIC_FETCH);
  // A stale hashed asset rewritten to the SPA shell must not be served or
  // cached under a script/style URL.
  if (response.ok && isHtmlResponse(response)) {
    return new Response("Not found", { status: 404, statusText: "Not Found" });
  }
  if (publicAsset(response)) {
    const clone = response.clone();
    void caches
      .open(CACHE_NAME)
      .then((cache) => cache.put(request, clone))
      .catch(() => undefined);
  }
  return response;
}

async function handleRetainedAsset(request) {
  const cached = await scopedMatch(request);
  if (cached && !isHtmlResponse(cached)) return cached;
  const response = await fetch(request, PUBLIC_FETCH);
  if (response.ok && isHtmlResponse(response)) {
    return new Response("Not found", { status: 404, statusText: "Not Found" });
  }
  return response;
}

async function handleStatic(request) {
  try {
    const response = await fetch(request, PUBLIC_FETCH);
    if (publicAsset(response)) {
      const clone = response.clone();
      void caches
        .open(CACHE_NAME)
        .then((cache) => cache.put(request, clone))
        .catch(() => undefined);
    }
    return response;
  } catch {
    const cached = await scopedMatch(request);
    return cached || Response.error();
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  if (isSensitiveRequest(request)) return;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  // Only same-origin requests within this worker's scope are eligible.
  if (url.origin !== ORIGIN || url.username || url.password) return;
  if (!url.pathname.startsWith(SCOPE_PATH)) return;
  if (isRuntimePath(url.pathname)) return;

  if (request.mode === "navigate") {
    const navigation = handleNavigation(request, url);
    event.waitUntil(navigation.lifetime);
    event.respondWith(navigation.response);
    return;
  }
  // Arbitrary query strings are never cached or intercepted.
  if (url.search) return;

  if (url.pathname.startsWith(ASSET_ROOT_PATH)) {
    event.respondWith(handleBuildAsset(request));
    return;
  }
  if (url.pathname.startsWith(`${SCOPE_PATH}assets/`)) {
    // Serve a retained previous build only from its already scoped cache.
    event.respondWith(handleRetainedAsset(request));
    return;
  }
  if (
    url.pathname === MANIFEST_PATH ||
    url.pathname === NOTIFICATION_ICON_PATH ||
    PRECACHE_PATHS.includes(url.pathname)
  ) {
    event.respondWith(handleStatic(request));
  }
});

function decodeNotificationSegment(segment) {
  let value = segment;
  for (let index = 0; index < 3; index++) {
    let next;
    try {
      next = decodeURIComponent(value);
    } catch {
      return null;
    }
    if (next === value) return value;
    value = next;
  }
  return value;
}

function allowedNotificationPath(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return null;
  if (!raw.startsWith("/") || raw.startsWith("//")) return null;
  if (/[\\?#\s]/u.test(raw) || hasControl(raw)) return null;
  let url;
  try {
    url = new URL(raw, ORIGIN);
  } catch {
    return null;
  }
  if (url.origin !== ORIGIN || url.username || url.password) return null;
  if (url.search || url.hash) return null;
  // Reject any URL-parser normalization (encoded dot segments, backslashes,
  // duplicate separators) between the validated text and the parsed path.
  if (url.pathname !== raw) return null;
  if (!raw.startsWith(SCOPE_PATH)) return null;

  const relative = raw.slice(SCOPE_PATH.length);
  if (relative === "") return raw;
  if (relative === "index.html") return raw;
  if (relative.startsWith("/")) return null;
  const trimmed = relative.endsWith("/") ? relative.slice(0, -1) : relative;
  const parts = trimmed.split("/");
  if (parts.length !== 2 || parts[0] !== "thread") return null;
  const encodedId = parts[1];
  if (!encodedId || encodedId.length > 512 * 3) return null;
  const decodedId = decodeNotificationSegment(encodedId);
  if (!decodedId || decodedId.length === 0 || decodedId.length > 512) return null;
  if (decodedId === "." || decodedId === "..") return null;
  if (/[/\\?#]/u.test(decodedId) || hasControl(decodedId)) return null;
  return raw;
}

function parsePushPayload(event) {
  try {
    const payload = event.data && typeof event.data.json === "function" ? event.data.json() : null;
    if (!payload || typeof payload !== "object") return null;
    if (typeof payload.title !== "string" || payload.title.length > 256) return null;
    if (typeof payload.body !== "string" || payload.body.length > 1024) return null;
    if (typeof payload.threadId !== "string" || payload.threadId.length === 0) return null;
    if (payload.threadId.length > 256 || hasControl(payload.threadId)) return null;
    const url = allowedNotificationPath(payload.url);
    if (!url) return null;
    return { title: payload.title, body: payload.body, threadId: payload.threadId, url };
  } catch {
    return null;
  }
}

self.addEventListener("push", (event) => {
  const payload = parsePushPayload(event);
  if (!payload) return;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      // A visible app renders its in-app toast from the live event stream.
      if (
        windows.some((client) => isClientInScope(client) && client.visibilityState === "visible")
      ) {
        return;
      }
      const options = {
        body: payload.body,
        tag: `poracode-thread-${payload.threadId}`,
        data: { url: payload.url },
      };
      if (NOTIFICATION_ICON_URL) {
        options.icon = NOTIFICATION_ICON_URL;
        options.badge = NOTIFICATION_ICON_URL;
      }
      return self.registration.showNotification(payload.title, options);
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = allowedNotificationPath(event.notification.data?.url);
  if (!path) return;
  const targetUrl = new URL(path, ORIGIN).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const existing = windows.find(isClientInScope);
      if (existing) {
        try {
          await existing.navigate(targetUrl);
        } catch {
          // Still focus the retained client when navigation is interrupted.
        }
        return existing.focus();
      }
      return self.clients.openWindow(targetUrl);
    })(),
  );
});
