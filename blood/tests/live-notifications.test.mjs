import { strict as assert } from "node:assert";
import test from "node:test";
import { liveNotifications } from "../packages/app_web/browser/live-notifications.js";
import { setBrowserWebPushActive } from "../packages/app_web/browser/push-permission.js";

function fixture() {
  const effects = [];
  const notifications = [];
  const audio = [];
  const live = new Set();
  const clicks = [];
  const policies = [];
  const storage = new Map();
  const prompt = Promise.withResolvers();
  let requests = 0;
  let redraws = 0;
  let focus = 0;
  class Notification {
    static permission = "granted";
    static requestPermission() {
      requests++;
      return prompt.promise;
    }
    constructor(title, options) {
      this.title = title;
      this.options = options;
      notifications.push(this);
    }
    close() {
      this.closed = true;
    }
  }
  class Audio {
    constructor(url) {
      this.src = url;
    }
    play() {
      audio.push(this.src);
      return Promise.reject(Error("gesture required"));
    }
    pause() {
      this.paused = true;
    }
  }
  const browser = {
    Notification,
    Audio,
    document: { hasFocus: () => false },
    focus() {
      focus++;
    },
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
  };
  const port = {
    noticeEffect: () => effects.shift(),
    noticePolicy: (flags) => policies.push(flags),
    noticeAction(id, mode) {
      if (!live.has(id)) return false;
      if (mode) live.delete(id);
      if (mode === 1) clicks.push(id);
      return mode !== 2;
    },
  };
  const page = liveNotifications(port, () => redraws++, browser);
  function show(id, sound = true) {
    if (id) live.add(id);
    effects.push({ id, title: "Repo", body: "Thread\nFinished · Waiting for your input", sound });
    page.prepare();
    page.drain();
  }
  return {
    page,
    show,
    prompt,
    browser,
    live,
    audio,
    policies,
    notifications,
    clicks,
    counters: () => ({ redraws, focus, requests }),
  };
}

await test("a host notification opens only its original thread once and a blocked sound never rejects the task", async () => {
  const f = fixture();
  f.show(8);
  assert.deepEqual(f.policies, [2]);
  assert.equal(f.notifications.length, 1);
  const notice = f.notifications[0];
  assert.equal(notice.title, "Repo");
  assert.deepEqual(notice.options, {
    body: "Thread\nFinished · Waiting for your input",
    silent: true,
  });
  assert.equal(f.audio.length, 1);
  assert.match(f.audio[0], /\/notification\.mp3$/u);
  const click = notice.onclick;
  click();
  click();
  assert.deepEqual(f.clicks, [8]);
  assert.equal(notice.closed, true);
  assert.deepEqual(f.counters(), { redraws: 1, focus: 1, requests: 0 });
  f.show(0);
  assert.equal(f.audio.length, 2);
  assert.equal(f.notifications.length, 1);
  f.page.close();
  await new Promise((resolve) => setImmediate(resolve));
});

await test("permission completion rechecks the owner, active web push and window teardown before display", async () => {
  for (const reason of ["allow", "deny", "switched", "push", "closed"]) {
    const f = fixture();
    f.browser.Notification.permission = "default";
    f.show(1, false);
    assert.equal(f.counters().requests, 1);
    assert.equal(f.notifications.length, 0);
    if (reason === "switched") f.live.clear();
    if (reason === "closed") f.page.close();
    if (reason === "push") setBrowserWebPushActive(true, f.browser);
    f.prompt.resolve(reason === "deny" ? "denied" : "granted");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.notifications.length, reason === "allow" ? 1 : 0, reason);
    assert.deepEqual(f.audio, []);
    f.page.close();
  }
});

await test("no page notification or sound duplicates a push subscription and stale clicks never regain focus", () => {
  const f = fixture();
  setBrowserWebPushActive(true, f.browser);
  f.show(1);
  assert.deepEqual(f.policies, [6]);
  assert.equal(f.notifications.length, 0);
  assert.deepEqual(f.audio, []);
  setBrowserWebPushActive(false, f.browser);
  f.show(2, false);
  const first = f.notifications[0];
  const click = first.onclick;
  f.live.clear();
  f.page.drain();
  assert.equal(first.closed, true);
  click();
  assert.deepEqual(f.clicks, []);
  assert.equal(f.counters().focus, 0);
  f.show(3, false);
  const current = f.notifications[1];
  current.onclose();
  assert.equal(f.live.has(3), false);
  f.show(4, false);
  const shown = f.notifications[2];
  f.page.close();
  assert.equal(shown.closed, true);
  f.show(5);
  assert.equal(f.notifications.length, 3);
  assert.deepEqual(f.audio, []);
});

await test("unsupported, denied and rejected native adapters preserve page use", () => {
  for (const kind of ["missing", "denied", "reject"]) {
    const f = fixture();
    if (kind === "missing") delete f.browser.Notification;
    else if (kind === "denied") f.browser.Notification.permission = "denied";
    else
      f.browser.Notification = class {
        static permission = "granted";
        constructor() {
          throw Error("unsupported");
        }
      };
    f.show(1, false);
    assert.equal(f.notifications.length, 0);
    assert.equal(f.counters().requests, 0);
    assert.equal(f.live.has(1), false);
    f.page.close();
  }
});
