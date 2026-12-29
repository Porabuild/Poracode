import {
  isBrowserWebPushActive,
  readNotificationPermission,
  requestBrowserNotificationPermission,
} from "./push-permission.js";

// Only live host deliveries can reach this adapter. Notification clicks
// return one-time tickets to Blood, never a URL or a selected host string.
export function liveNotifications(port, redraw, browser = globalThis) {
  let closed = false;
  let previousPolicy;
  let audio;
  const visible = new Map();
  function dismiss(id) {
    const current = visible.get(id);
    if (!current) return;
    visible.delete(id);
    current.onclick = null;
    current.onclose = null;
    try {
      current.close();
    } catch {
      /* The browser may already have removed it. */
    }
  }
  function sound() {
    try {
      if (!audio) {
        audio = new browser.Audio(new URL("./notification.mp3", import.meta.url).href);
        audio.volume = 0.4;
      }
      audio.currentTime = 0;
      void Promise.resolve(audio.play()).catch(() => {});
    } catch {
      /* Device policy can suppress sound. */
    }
  }
  function present(effect) {
    if (closed || !port.noticeAction(effect.id, 0) || isBrowserWebPushActive(browser)) return;
    try {
      const current = new browser.Notification(effect.title, { body: effect.body, silent: true });
      const { id } = effect;
      visible.set(id, current);
      current.onclick = () => {
        if (closed || visible.get(id) !== current) return;
        if (port.noticeAction(id, 1)) {
          try {
            browser.focus();
          } catch {
            /* Focus can be denied. */
          }
          redraw();
        }
        dismiss(id);
      };
      current.onclose = () => {
        if (closed || visible.get(id) !== current) return;
        visible.delete(id);
        port.noticeAction(id, 2);
      };
    } catch {
      port.noticeAction(effect.id, 2);
    }
  }
  function deliver(effect) {
    if (effect.id) {
      if (!port.noticeAction(effect.id, 0) || isBrowserWebPushActive(browser)) {
        port.noticeAction(effect.id, 2);
        return;
      }
      const permission = readNotificationPermission(browser);
      if (permission === "granted") present(effect);
      else if (permission === "default") {
        void requestBrowserNotificationPermission(browser).then((result) => {
          if (closed) return;
          if (result === "granted") present(effect);
          else port.noticeAction(effect.id, 2);
        });
      } else port.noticeAction(effect.id, 2);
    }
    if (effect.sound) sound();
  }
  return {
    prepare() {
      if (closed) return;
      const policy =
        (browser.document.hasFocus() ? 1 : 0) |
        (readNotificationPermission(browser) === undefined ? 0 : 2) |
        (isBrowserWebPushActive(browser) ? 4 : 0);
      if (policy !== previousPolicy) {
        port.noticePolicy(policy);
        previousPolicy = policy;
      }
    },
    drain() {
      if (closed) return;
      for (const id of visible.keys()) if (!port.noticeAction(id, 0)) dismiss(id);
      for (let effect = port.noticeEffect(); effect; effect = port.noticeEffect()) deliver(effect);
    },
    close() {
      closed = true;
      for (const id of visible.keys()) dismiss(id);
      try {
        audio?.pause();
      } catch {
        /* Released playback context. */
      }
      audio = undefined;
    },
  };
}
