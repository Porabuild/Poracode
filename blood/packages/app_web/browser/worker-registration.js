// Page-side registration for the Blood web build's service worker. Caching,
// activation, refresh and notification policy live in service-worker.js; this
// module only registers that worker and reports loaded build assets.
const BUILD_ASSET_BASE_META = "poracode-build-asset-base";
const ASSET_KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

function resolvedUrl(value, base) {
  if (typeof value !== "string") return null;
  try {
    return base === undefined ? new URL(value) : new URL(value, base);
  } catch {
    return null;
  }
}

export function buildKeyFromModuleUrl(moduleUrl) {
  const url = resolvedUrl(moduleUrl);
  if (!url || !/^https?:$/.test(url.protocol)) return null;
  const match = /\/assets\/([A-Za-z0-9_-]+)\//.exec(url.pathname);
  return match && ASSET_KEY_PATTERN.test(match[1]) ? match[1] : null;
}

function firstElement(selector) {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return null;
  return document.querySelector(selector);
}

function documentElements(selector) {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return [];
  return Array.from(document.querySelectorAll(selector) ?? []);
}

function attributeValue(element, name) {
  if (!element) return null;
  if (typeof element.getAttribute === "function") {
    const value = element.getAttribute(name);
    if (typeof value === "string") return value;
  }
  const property = element[name];
  return typeof property === "string" ? property : null;
}

function resolveDeclaredBase() {
  if (typeof window === "undefined" || typeof document === "undefined") return "./";
  const documentUrl = resolvedUrl(document.baseURI);
  if (/^https?:$/.test(window.location?.protocol ?? "")) {
    const marker = firstElement(`meta[name="${BUILD_ASSET_BASE_META}"]`);
    const content = attributeValue(marker, "content");
    if (typeof content === "string" && content.startsWith("/") && content.endsWith("/")) {
      return content;
    }
  }
  const baseElement = firstElement("base[href]");
  const baseHref = attributeValue(baseElement, "href");
  if (typeof baseHref === "string" && baseHref.length > 0) {
    const baseUrl = resolvedUrl(baseHref, document.baseURI);
    if (baseUrl && documentUrl && baseUrl.origin === documentUrl.origin) {
      return baseUrl.pathname.endsWith("/") ? baseUrl.pathname : `${baseUrl.pathname}/`;
    }
  }
  for (const element of documentElements("script[src], link[href]")) {
    const value = attributeValue(element, "src") ?? attributeValue(element, "href");
    const url = resolvedUrl(value, document.baseURI);
    if (!url || !documentUrl || url.origin !== documentUrl.origin) continue;
    const index = url.pathname.indexOf("/assets/");
    if (index >= 0) return url.pathname.slice(0, index + 1);
  }
  if (documentUrl && documentUrl.pathname === "/") return "/";
  return "./";
}

function performanceEntries(type) {
  if (typeof performance === "undefined" || typeof performance.getEntriesByType !== "function") {
    return [];
  }
  try {
    return performance.getEntriesByType(type) ?? [];
  } catch {
    return [];
  }
}

function resolveAssetPrefix(buildBasePath, buildKey) {
  const relativePath = `${buildBasePath}assets/${buildKey ? `${buildKey}/` : ""}`;
  const url = resolvedUrl(relativePath, document.baseURI);
  return url ? url.href : null;
}

function resolveBuildKey(buildBasePath) {
  if (typeof import.meta !== "undefined") {
    const fromModule = buildKeyFromModuleUrl(import.meta.url);
    if (fromModule) return fromModule;
  }
  for (const element of documentElements("script[src], link[href]")) {
    const value = attributeValue(element, "src") ?? attributeValue(element, "href");
    const url = resolvedUrl(value, document.baseURI);
    if (!url) continue;
    const match = /\/assets\/([A-Za-z0-9_-]+)\//.exec(url.pathname);
    if (match && ASSET_KEY_PATTERN.test(match[1])) return match[1];
  }
  const assetBase = resolvedUrl(`${buildBasePath}assets/`, document.baseURI);
  if (assetBase) {
    for (const entry of performanceEntries("resource")) {
      const name = entry?.name;
      if (typeof name !== "string" || !name.startsWith(assetBase.href)) continue;
      const segment = name.slice(assetBase.href.length).split("/")[0];
      if (ASSET_KEY_PATTERN.test(segment ?? "")) return segment;
    }
  }
  return null;
}

export function resolvePageBuildKey() {
  if (typeof document === "undefined") return null;
  return resolveBuildKey(resolveDeclaredBase());
}

function loadedBuildAssetUrls(buildBasePath, buildKey) {
  const assetPrefix = resolveAssetPrefix(buildBasePath, buildKey);
  if (!assetPrefix) return [];
  return performanceEntries("resource")
    .map((entry) => entry?.name)
    .filter((url) => typeof url === "string" && url.startsWith(assetPrefix));
}

function cacheLoadedBuildAssets(registration, buildBasePath, buildKey) {
  const sendUrls = (urls) => {
    if (urls.length === 0) return;
    const message = { type: "cache-build-assets", urls };
    registration.active?.postMessage(message);
    registration.waiting?.postMessage(message);
    registration.installing?.postMessage(message);
  };
  const notifyAll = (worker) => {
    worker?.postMessage({
      type: "cache-build-assets",
      urls: loadedBuildAssetUrls(buildBasePath, buildKey),
    });
  };
  notifyAll(registration.active);
  notifyAll(registration.waiting);
  notifyAll(registration.installing);
  if (typeof registration.addEventListener === "function") {
    registration.addEventListener("updatefound", () => notifyAll(registration.installing));
  }
  const ready = navigator.serviceWorker?.ready;
  if (typeof ready?.then === "function") {
    void ready.then((value) => notifyAll(value?.active)).catch(() => undefined);
  }

  if (typeof PerformanceObserver !== "undefined") {
    const assetPrefix = resolveAssetPrefix(buildBasePath, buildKey);
    if (!assetPrefix) return;
    const seen = new Set(loadedBuildAssetUrls(buildBasePath, buildKey));
    try {
      const observer = new PerformanceObserver((list) => {
        const fresh = (list.getEntries?.() ?? [])
          .map((entry) => entry?.name)
          .filter(
            (url) => typeof url === "string" && url.startsWith(assetPrefix) && !seen.has(url),
          );
        if (fresh.length === 0) return;
        for (const url of fresh) seen.add(url);
        sendUrls(fresh);
      });
      observer.observe({ type: "resource", buffered: false });
    } catch {
      // Unsupported entry type in older engines; the initial scan still ran.
    }
  }
}

const handshakeBound = new WeakSet();

function attachBuildHandshake(serviceWorker) {
  if (!serviceWorker || typeof serviceWorker.addEventListener !== "function") return;
  try {
    if (handshakeBound.has(serviceWorker)) return;
    handshakeBound.add(serviceWorker);
  } catch {
    return;
  }
  serviceWorker.addEventListener("message", (event) => {
    const data = event?.data;
    if (!data || data.type !== "poracode-build-activated") return;
    const port = event.ports?.[0];
    if (!port || typeof port.postMessage !== "function") return;
    const buildKey = resolveBuildKey(resolveDeclaredBase());
    if (!buildKey) return;
    port.postMessage({ version: buildKey });
  });
}

/** Registers the build's service worker once the page is loaded and online.
 * Electron and insecure contexts own their lifecycle/security separately. */
export function registerCanonicalServiceWorker() {
  if (typeof window === "undefined" || window.poracodeHost) return;
  if (new URLSearchParams(window.location?.search).get("surface") === "chat-sidebar") return;
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  const serviceWorker = navigator.serviceWorker;
  if (!serviceWorker || typeof serviceWorker.register !== "function") return;
  if (window.isSecureContext === false) return;
  if (typeof document === "undefined") return;

  attachBuildHandshake(serviceWorker);

  const register = () => {
    if (navigator.onLine === false) {
      window.addEventListener("online", register, { once: true });
      return;
    }
    const buildBasePath = resolveDeclaredBase();
    const buildKey = resolveBuildKey(buildBasePath);
    const scriptUrl = buildBasePath.startsWith("/")
      ? `${buildBasePath}service-worker.js`
      : "/service-worker.js";
    const scope = buildBasePath.startsWith("/") ? buildBasePath : "/";
    serviceWorker
      .register(scriptUrl, { scope, updateViaCache: "none" })
      .then((registration) => cacheLoadedBuildAssets(registration, buildBasePath, buildKey))
      .catch(() => {
        // Offline/install support is best-effort and must never block startup.
      });
  };

  if (document.readyState === "complete") {
    register();
  } else {
    window.addEventListener("load", register, { once: true });
  }
}

/** Signals an installed waiting update to activate after the page's explicit
 * activation request. */
export function requestServiceWorkerActivation(registration) {
  const worker = registration?.waiting ?? registration?.installing;
  if (worker && typeof worker.postMessage === "function") {
    worker.postMessage({ type: "activate-build" });
  }
}

/** Reconciles a resumed document with the active worker's build when no newer
 * worker is installing or waiting. */
export function checkServiceWorkerBuild(registration, buildKey) {
  if (!registration?.active || registration.installing || registration.waiting) return;
  if (typeof registration.active.postMessage !== "function") return;
  const version =
    typeof buildKey === "string" && buildKey.length > 0 ? buildKey : resolvePageBuildKey();
  if (!version) return;
  registration.active.postMessage({ type: "check-build", version });
}
