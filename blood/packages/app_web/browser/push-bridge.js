// An active registration borrows the exact paired connection that emitted
// the binding. All requests, including cleanup, return through that owner.
import { getOrCreateBrowserDeviceId } from "./device-id.js";
import { readNotificationPermission } from "./push-permission.js";
import {
  createPushLifecycle,
  requestBrowserNotificationPermission,
  shouldPromptForWebPushPermission,
} from "./web-push.js";

function scopeForModule(url) {
  const match = new URL(url).pathname.match(/^(\/(?:[^?#]*\/)?)assets\/[A-Za-z0-9_-]+\/[^/]+$/u);
  const scope = match?.[1] ?? "/";
  return !scope.startsWith("//") && !scope.includes("\\") ? scope : "/";
}

export function pushBridge(port, redraw, options = {}) {
  const browser = options.browser ?? globalThis;
  const pending = new Map();
  let active = 0;
  let next = 0;
  let closed = false;
  const base = scopeForModule(options.moduleUrl ?? import.meta.url);

  function cancel() {
    for (const ticket of pending.values()) ticket.reject(new Error("Web Push session changed."));
    pending.clear();
  }

  function request(generation, op, body = "") {
    return new Promise((resolve, reject) => {
      if (closed || generation !== active || !generation || pending.size >= 8) {
        reject(new Error("Web Push session inactive."));
        return;
      }
      next = (next + 1) >>> 0 || 1;
      const id = next;
      if (!port.pushRequest(generation, id, op, body)) {
        reject(new Error("Web Push request refused."));
        return;
      }
      pending.set(id, { resolve, reject });
      redraw();
    });
  }

  // The settings page shares the existing native permission listener.
  // Never query for a grant, or ask for one, on behalf of a host event.
  function syncPermission() {
    if (closed || !port.notificationPermission) return;
    const value = readNotificationPermission(browser);
    const code = value === "granted" ? 1 : value === "denied" ? 2 : value === "default" ? 3 : 0;
    if (port.notificationPermission(code)) redraw();
  }
  syncPermission();
  const lifecycle = createPushLifecycle({
    onPermissionChange: syncPermission,
    getDeviceId: options.getDeviceId ?? getOrCreateBrowserDeviceId,
    browser,
    hostFor({ sessionRevision }) {
      const expected = Number(sessionRevision);
      return {
        webPushConfig: () => request(expected, 1),
        registerPush: (payload) =>
          request(expected, 2, JSON.stringify({ ...payload, webAppBasePath: base })),
        unregisterPush: (id) => request(expected, 3, id),
      };
    },
  });

  function bind(event) {
    cancel();
    active = event.generation;
    const desktop =
      event.desktopId && event.endpoint
        ? { desktopId: event.desktopId, endpoint: event.endpoint, sessionRevision: String(active) }
        : null;
    if (
      desktop &&
      event.connected &&
      shouldPromptForWebPushPermission(event.enabled, browser) &&
      port.pushDisclosure(active, false)
    )
      redraw();
    void lifecycle.update({
      connected: event.connected,
      notificationsEnabled: event.enabled,
      activeDesktop: desktop,
    });
  }

  return {
    frame() {
      if (closed) return;
      const permission = port.pushPermission();
      if (permission && permission === active) {
        void requestBrowserNotificationPermission(browser).then(() => {
          if (closed) return;
          if (port.pushDisclosure(permission, true)) redraw();
          syncPermission();
        });
      }
      for (let event = port.pushEvent(); event; event = port.pushEvent()) {
        if (event.kind === "binding") {
          bind(event);
          continue;
        }
        const ticket = pending.get(event.id);
        if (!ticket || event.generation !== active) continue;
        pending.delete(event.id);
        if (!event.ok) {
          ticket.reject(new Error("Web Push request failed."));
          continue;
        }
        try {
          ticket.resolve(JSON.parse(event.result));
        } catch {
          ticket.reject(new Error("Invalid Web Push response."));
        }
      }
    },
    close() {
      if (closed) return;
      closed = true;
      lifecycle.dispose();
      cancel();
    },
  };
}
