// The only path to a browser permission sheet is an explicit user gesture.
export const BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT =
  "poracode:browser-notification-permission-changed";

export const WEB_PUSH_ACTIVE_STORAGE_KEY = "poracode.webPushRegistrationActive";

export function defaultBrowser() {
  return typeof globalThis === "object" && globalThis !== null ? globalThis : {};
}

export function safeGet(target, key) {
  if (target == null) return undefined;
  try {
    return target[key];
  } catch {
    return undefined;
  }
}

export function resolveWindow(browser) {
  const win = safeGet(browser, "window");
  if (win != null) return win;
  if (browser && typeof safeGet(browser, "addEventListener") === "function") return browser;
  return undefined;
}

export function resolveNavigator(browser) {
  const nav = safeGet(browser, "navigator");
  if (nav != null) return nav;
  return safeGet(resolveWindow(browser), "navigator");
}

function resolveMatchMedia(browser) {
  const win = safeGet(browser, "window");
  if (win != null && typeof safeGet(win, "matchMedia") === "function") {
    return (query) => win.matchMedia(query);
  }
  if (browser && typeof safeGet(browser, "matchMedia") === "function") {
    return (query) => browser.matchMedia(query);
  }
  return null;
}

export function readNotificationPermission(browser) {
  const notification = safeGet(browser, "Notification");
  if (notification == null) return undefined;
  const permission = safeGet(notification, "permission");
  return typeof permission === "string" ? permission : undefined;
}

export function readServiceWorker(browser) {
  const navigator = resolveNavigator(browser);
  if (navigator == null) return undefined;
  try {
    const serviceWorker = navigator.serviceWorker;
    return serviceWorker == null ? undefined : serviceWorker;
  } catch {
    return undefined;
  }
}

export function resolveStorage(target) {
  if (target == null) return null;
  try {
    if (typeof target.getItem === "function" && typeof target.setItem === "function") {
      return target;
    }
  } catch {
    /* hostile storage getter */
  }
  try {
    const storage = target.localStorage;
    if (
      storage != null &&
      typeof storage.getItem === "function" &&
      typeof storage.setItem === "function"
    ) {
      return storage;
    }
  } catch {
    /* storage may be blocked */
  }
  return null;
}

export function optionStorage(browser, options) {
  if (options && Object.prototype.hasOwnProperty.call(options, "storage")) {
    return resolveStorage(options.storage);
  }
  return resolveStorage(browser);
}

export function writeActive(active, storage) {
  if (!storage) return;
  try {
    if (active) {
      storage.setItem(WEB_PUSH_ACTIVE_STORAGE_KEY, "1");
    } else if (typeof storage.removeItem === "function") {
      storage.removeItem(WEB_PUSH_ACTIVE_STORAGE_KEY);
    }
  } catch {
    /* Storage may be unavailable; page notifications remain a safe fallback. */
  }
}

function readActive(storage) {
  if (!storage) return false;
  try {
    return storage.getItem(WEB_PUSH_ACTIVE_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function setBrowserWebPushActive(active, target = defaultBrowser()) {
  writeActive(Boolean(active), resolveStorage(target));
}

export function isBrowserWebPushActive(target = defaultBrowser()) {
  return readActive(resolveStorage(target));
}

function isStandaloneDisplay(browser) {
  const navigator = resolveNavigator(browser);
  if (safeGet(navigator, "standalone") === true) return true;
  const matchMedia = resolveMatchMedia(browser);
  if (!matchMedia) return false;
  try {
    const media = matchMedia("(display-mode: standalone)");
    return media != null && media.matches === true;
  } catch {
    return false;
  }
}

function isAppleMobileBrowser(browser) {
  const navigator = resolveNavigator(browser);
  const userAgent = safeGet(navigator, "userAgent");
  if (typeof userAgent !== "string" || userAgent.length === 0) return false;
  if (/iPhone|iPad|iPod/i.test(userAgent)) return true;
  if (!userAgent.includes("Macintosh")) return false;
  const touchPoints = safeGet(navigator, "maxTouchPoints");
  return typeof touchPoints === "number" && touchPoints > 1;
}

export function supportsWebPushRegistration(browser = defaultBrowser()) {
  const notification = safeGet(browser, "Notification");
  if (notification == null) return false;
  const navigator = resolveNavigator(browser);
  if (navigator == null) return false;
  let hasServiceWorker = false;
  try {
    hasServiceWorker = "serviceWorker" in navigator && navigator.serviceWorker != null;
  } catch {
    hasServiceWorker = false;
  }
  if (!hasServiceWorker) return false;
  if (safeGet(browser, "PushManager") == null) return false;
  // Apple mobile browsers expose Web Push only to installed Home Screen apps;
  // desktop and Android browsers support PushManager in regular tabs.
  return !isAppleMobileBrowser(browser) || isStandaloneDisplay(browser);
}

export function shouldPromptForWebPushPermission(notificationsEnabled, browser = defaultBrowser()) {
  return (
    Boolean(notificationsEnabled) &&
    supportsWebPushRegistration(browser) &&
    readNotificationPermission(browser) === "default"
  );
}

function dispatchPermissionChanged(browser) {
  const win = resolveWindow(browser);
  if (!win || typeof safeGet(win, "dispatchEvent") !== "function") return;
  let EventConstructor = safeGet(browser, "Event");
  if (typeof EventConstructor !== "function") {
    EventConstructor = typeof globalThis.Event === "function" ? globalThis.Event : undefined;
  }
  if (typeof EventConstructor !== "function") return;
  try {
    win.dispatchEvent(new EventConstructor(BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT));
  } catch {
    /* A synthetic notification change event must never reject the request. */
  }
}

/**
 * Request browser notification permission from an explicit user gesture.
 * Never rejects; resolves to the current browser permission.
 */
export function requestBrowserNotificationPermission(browser = defaultBrowser()) {
  const notification = safeGet(browser, "Notification");
  const current = () => {
    const permission = readNotificationPermission(browser);
    return typeof permission === "string" ? permission : "denied";
  };
  if (notification == null) return Promise.resolve(current());
  const request = safeGet(notification, "requestPermission");
  if (typeof request !== "function") return Promise.resolve(current());
  let pending;
  try {
    pending = request.call(notification);
  } catch {
    return Promise.resolve(current());
  }
  try {
    if (!pending || typeof pending.then !== "function") return Promise.resolve(current());
    return Promise.resolve(pending).then(
      (permission) => {
        dispatchPermissionChanged(browser);
        return typeof permission === "string" ? permission : current();
      },
      () => current(),
    );
  } catch {
    return Promise.resolve(current());
  }
}
