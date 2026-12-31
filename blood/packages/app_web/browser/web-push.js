// Scope browser subscriptions to the active desktop. Host methods are
// supplied by the session bridge and never receive bearer credentials.
import {
  BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT,
  defaultBrowser,
  readNotificationPermission,
  resolveNavigator,
  resolveStorage,
  resolveWindow,
  safeGet,
  writeActive,
} from "./push-permission.js";
import {
  hostMethod,
  releaseBrowserSubscription,
  syncWebPushRegistration,
} from "./push-subscription.js";

export {
  BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT,
  WEB_PUSH_ACTIVE_STORAGE_KEY,
  isBrowserWebPushActive,
  requestBrowserNotificationPermission,
  setBrowserWebPushActive,
  shouldPromptForWebPushPermission,
  supportsWebPushRegistration,
} from "./push-permission.js";
export {
  SUBSCRIBE_RETRY_DELAYS_MS,
  syncWebPushRegistration,
  unregisterWebPush,
} from "./push-subscription.js";

function normalizeBindingString(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    try {
      return String(value);
    } catch {
      return "";
    }
  }
  return "";
}

function normalizeDesktop(raw) {
  if (raw == null || typeof raw !== "object") return null;
  const desktopId = normalizeBindingString(safeGet(raw, "desktopId"));
  const endpoint = normalizeBindingString(safeGet(raw, "endpoint"));
  const accessToken = normalizeBindingString(safeGet(raw, "accessToken"));
  const sessionRevision = normalizeBindingString(safeGet(raw, "sessionRevision"));
  const epoch = normalizeBindingString(safeGet(raw, "epoch"));
  const host = safeGet(raw, "host");
  return {
    desktopId,
    endpoint,
    accessToken,
    sessionRevision,
    epoch,
    host: host != null && (typeof host === "object" || typeof host === "function") ? host : null,
  };
}

function desktopDescriptor(desktop) {
  const descriptor = { desktopId: desktop.desktopId, endpoint: desktop.endpoint };
  if (desktop.sessionRevision) descriptor.sessionRevision = desktop.sessionRevision;
  if (desktop.epoch) descriptor.epoch = desktop.epoch;
  return descriptor;
}

function bindingKey(input) {
  const desktop = input.desktop;
  return [
    desktop ? desktop.desktopId : "",
    desktop ? desktop.endpoint : "",
    desktop ? desktop.accessToken : "",
    desktop ? desktop.sessionRevision : "",
    desktop ? desktop.epoch : "",
    input.connected,
    input.notificationsEnabled,
    input.permissionRevision,
  ];
}

function sameBindingKey(left, right) {
  if (!left || !right || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function createAbortHandle() {
  const Controller =
    typeof globalThis.AbortController === "function" ? globalThis.AbortController : null;
  if (Controller) {
    const controller = new Controller();
    return {
      signal: controller.signal,
      abort() {
        try {
          controller.abort();
        } catch {
          /* ignore hostile abort */
        }
      },
    };
  }
  const listeners = new Set();
  const signal = {
    aborted: false,
    addEventListener(type, listener) {
      if (type === "abort" && typeof listener === "function") listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === "abort") listeners.delete(listener);
    },
  };
  return {
    signal,
    abort() {
      if (signal.aborted) return;
      signal.aborted = true;
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
          /* ignore listener failure during abort */
        }
      }
      listeners.clear();
    },
  };
}

function defaultWarning(browser) {
  return (error) => {
    const consoleRef =
      safeGet(browser, "console") ?? (typeof console === "object" && console ? console : null);
    const warn = consoleRef ? safeGet(consoleRef, "warn") : undefined;
    if (typeof warn === "function") {
      try {
        warn.call(consoleRef, "[push] Web Push registration failed", error);
      } catch {
        /* warning output is best effort */
      }
    }
  };
}

/**
 * Create a Web Push lifecycle controller for the installed web app.
 *
 * @param {{
 *   browser?: object,
 *   storage?: object,
 *   getDeviceId: () => Promise<string> | string,
 *   hostFor?: (desktop: {desktopId: string, endpoint: string, sessionRevision?: string, epoch?: string}) => object | null | Promise<object | null>,
 *   onWarning?: (error: unknown) => void,
 *   subscribeRetryDelaysMs?: number[],
 * }} dependencies
 * @returns {{ update(input: object): Promise<boolean>, refreshPermission(): Promise<boolean>, dispose(): void }}
 */
export function createPushLifecycle(dependencies = {}) {
  const browser =
    dependencies && dependencies.browser != null ? dependencies.browser : defaultBrowser();
  const storage =
    dependencies && Object.prototype.hasOwnProperty.call(dependencies, "storage")
      ? resolveStorage(dependencies.storage)
      : resolveStorage(browser);
  const getDeviceId = dependencies ? dependencies.getDeviceId : undefined;
  const hostFor = dependencies ? dependencies.hostFor : undefined;
  const retryDelaysMs = dependencies ? dependencies.subscribeRetryDelaysMs : undefined;
  const onWarning =
    dependencies && typeof dependencies.onWarning === "function"
      ? dependencies.onWarning
      : defaultWarning(browser);
  if (typeof getDeviceId !== "function") {
    throw new TypeError("A getDeviceId callback is required.");
  }
  const windowRef = resolveWindow(browser);

  let disposed = false;
  let permissionRevision = 0;
  let applied = false;
  let lastKey = null;
  let lastInput = null;
  let currentRun = null;
  let runCounter = 0;
  let lastRegistered = null;
  let browserQueue = Promise.resolve();
  let permissionStatus = null;
  let windowBound = false;

  function reportWarning(error) {
    try {
      onWarning(error);
    } catch {
      /* warning reporting is best effort */
    }
  }

  function enqueueBrowser(task) {
    const next = browserQueue.then(task, task).catch(() => {});
    browserQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return browserQueue;
  }

  function callHostUnregister(host, deviceId) {
    try {
      const method = hostMethod(host, "unregisterPush");
      if (!method) return Promise.resolve();
      return Promise.resolve(method.call(host, deviceId)).catch(() => {});
    } catch {
      return Promise.resolve();
    }
  }

  function permissionChanged() {
    if (disposed) return;
    dependencies.onPermissionChange?.();
    permissionRevision += 1;
    if (!lastInput) return;
    lastInput = { ...lastInput, permissionRevision };
    applied = true;
    lastKey = bindingKey(lastInput);
    void startRun(lastInput);
  }

  if (windowRef && typeof safeGet(windowRef, "addEventListener") === "function") {
    try {
      windowRef.addEventListener(BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT, permissionChanged);
      windowBound = true;
    } catch {
      windowBound = false;
    }
  }

  try {
    const navigator = resolveNavigator(browser);
    const permissions = navigator != null ? safeGet(navigator, "permissions") : undefined;
    const query = permissions != null ? safeGet(permissions, "query") : undefined;
    if (typeof query === "function") {
      let pending;
      try {
        pending = query.call(permissions, { name: "notifications" });
      } catch {
        pending = null;
      }
      if (pending != null) {
        try {
          Promise.resolve(pending)
            .then((status) => {
              if (disposed || status == null) return;
              const add = safeGet(status, "addEventListener");
              if (typeof add !== "function") return;
              permissionStatus = status;
              try {
                status.addEventListener("change", permissionChanged);
              } catch {
                permissionStatus = null;
              }
            })
            .catch(() => {});
        } catch {
          /* hostile thenable */
        }
      }
    }
  } catch {
    /* Permissions API is optional. */
  }

  function cleanupStaleRegistration(desktopId, endpoint, host, deviceId) {
    if (disposed) return;
    const current = lastInput;
    if (!current) return;
    const currentDesktop = current.desktop;
    const currentId = currentDesktop ? currentDesktop.desktopId : "";
    const currentEndpoint = currentDesktop ? currentDesktop.endpoint : "";
    const differentDesktop = !currentId || currentId !== desktopId || currentEndpoint !== endpoint;
    const disabled = !current.notificationsEnabled;
    if (!differentDesktop && !disabled) return;
    void callHostUnregister(host, deviceId);
    if (!currentId || disabled) {
      void enqueueBrowser(() => releaseBrowserSubscription(browser));
    }
  }

  async function runBinding(input, token, isCurrent) {
    const desktop = input.desktop;
    const desktopId = desktop ? desktop.desktopId : "";
    const endpoint = desktop ? desktop.endpoint : "";
    const previous = lastRegistered;
    if (
      previous &&
      (!desktopId || previous.desktopId !== desktopId || previous.endpoint !== endpoint)
    ) {
      lastRegistered = null;
      writeActive(false, storage);
      void callHostUnregister(previous.host, previous.deviceId);
      void enqueueBrowser(() => releaseBrowserSubscription(browser));
    }
    if (!desktopId || !endpoint) {
      if (isCurrent()) writeActive(false, storage);
      return false;
    }
    const deviceId = await getDeviceId();
    if (!isCurrent()) return false;
    if (typeof deviceId !== "string" || deviceId.length === 0) {
      throw new TypeError("A Web Push device identity is required.");
    }
    let host = desktop.host;
    if (!host) {
      if (typeof hostFor !== "function") {
        throw new TypeError("A scoped Web Push host is required for the active desktop.");
      }
      host = await hostFor(desktopDescriptor(desktop));
      if (!isCurrent()) return false;
    }
    if (!host || (typeof host !== "object" && typeof host !== "function")) {
      throw new TypeError("A scoped Web Push host is required for the active desktop.");
    }
    if (!input.notificationsEnabled) {
      lastRegistered = null;
      writeActive(false, storage);
      const hostDone = callHostUnregister(host, deviceId);
      const releaseDone = enqueueBrowser(() => releaseBrowserSubscription(browser));
      await Promise.allSettled([hostDone, releaseDone]);
      return false;
    }
    if (readNotificationPermission(browser) !== "granted") {
      if (isCurrent()) writeActive(false, storage);
      return false;
    }
    if (!input.connected) return false;
    await browserQueue;
    if (!isCurrent()) return false;
    let synced = false;
    try {
      synced = await syncWebPushRegistration(
        host,
        { deviceId },
        {
          browser,
          storage,
          signal: token.abortHandle.signal,
          isCurrent,
          ...(retryDelaysMs !== undefined ? { retryDelaysMs } : {}),
          onStaleRegistration: () => {
            cleanupStaleRegistration(desktopId, endpoint, host, deviceId);
          },
        },
      );
    } catch (error) {
      if (isCurrent()) {
        writeActive(false, storage);
        reportWarning(error);
      }
      return false;
    }
    if (!synced || !isCurrent()) return false;
    lastRegistered = { desktopId, endpoint, deviceId, host };
    return true;
  }

  function startRun(input) {
    const token = {
      id: ++runCounter,
      abortHandle: createAbortHandle(),
    };
    if (currentRun) currentRun.abortHandle.abort();
    currentRun = token;
    const isCurrent = () => !disposed && currentRun === token && !token.abortHandle.signal.aborted;
    const promise = runBinding(input, token, isCurrent)
      .catch((error) => {
        if (!disposed && currentRun === token) {
          writeActive(false, storage);
          reportWarning(error);
        }
        return false;
      })
      .then((result) => (typeof result === "boolean" ? result : false));
    token.promise = promise;
    return promise;
  }

  function normalizeInput(input) {
    return {
      connected: Boolean(safeGet(input, "connected")),
      notificationsEnabled: Boolean(safeGet(input, "notificationsEnabled")),
      desktop: normalizeDesktop(safeGet(input, "activeDesktop")),
      permissionRevision,
    };
  }

  function update(input) {
    if (disposed) return Promise.resolve(false);
    const normalized = normalizeInput(input);
    lastInput = normalized;
    const key = bindingKey(normalized);
    if (applied && sameBindingKey(key, lastKey)) {
      return currentRun ? currentRun.promise : Promise.resolve(false);
    }
    applied = true;
    lastKey = key;
    return startRun(normalized);
  }

  function refreshPermission() {
    if (disposed) return Promise.resolve(false);
    permissionRevision += 1;
    if (!lastInput) return Promise.resolve(false);
    lastInput = { ...lastInput, permissionRevision };
    applied = true;
    lastKey = bindingKey(lastInput);
    return startRun(lastInput);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (currentRun) {
      currentRun.abortHandle.abort();
      currentRun = null;
    }
    lastRegistered = null;
    lastInput = null;
    lastKey = null;
    applied = false;
    if (windowBound && windowRef) {
      try {
        windowRef.removeEventListener(
          BROWSER_NOTIFICATION_PERMISSION_CHANGED_EVENT,
          permissionChanged,
        );
      } catch {
        /* ignore hostile window */
      }
      windowBound = false;
    }
    if (permissionStatus) {
      try {
        permissionStatus.removeEventListener("change", permissionChanged);
      } catch {
        /* ignore hostile PermissionStatus */
      }
      permissionStatus = null;
    }
  }

  return { update, refreshPermission, dispose };
}
