import { strict as assert } from "node:assert";
import { test } from "node:test";
import { flush, makeBrowser, makePushEnv, memoryStorage, waitFor } from "./web-push-fixtures.mjs";
import { pushBridge } from "../packages/app_web/browser/push-bridge.js";
import { isBrowserWebPushActive } from "../packages/app_web/browser/web-push.js";

function fixture(permission = "granted") {
  const events = [];
  const requests = [];
  const prompts = [];
  let gesture = 0;
  const env = makePushEnv();
  const storage = memoryStorage();
  const browser = makeBrowser({ permission, serviceWorker: env.serviceWorker, storage });
  const ui = pushBridge(
    {
      pushPermission() {
        const id = gesture;
        gesture = 0;
        return id;
      },
      pushDisclosure(generation, finished) {
        prompts.push({ generation, finished });
        return true;
      },
      pushEvent() {
        return events.shift();
      },
      pushRequest(generation, id, op, body) {
        requests.push({ generation, id, op, body });
        return true;
      },
    },
    () => {},
    {
      browser,
      getDeviceId: () => "browser-a",
      moduleUrl: "https://app.example.test/public/assets/abcd1234/push-bridge.js",
    },
  );
  function bind(generation, enabled = true, desktopId = "desktop-a") {
    events.push({
      kind: "binding",
      generation,
      enabled,
      connected: true,
      desktopId,
      endpoint: "https://owner.example.test",
    });
    ui.frame();
  }
  function reply(request, value) {
    events.push({
      kind: "reply",
      id: request.id,
      generation: request.generation,
      ok: true,
      result: JSON.stringify(value),
    });
    ui.frame();
  }
  return {
    bind,
    reply,
    ui,
    requests,
    storage,
    browser,
    prompts,
    allow(generation) {
      gesture = generation;
      ui.frame();
    },
  };
}

await test("the browser binding uses the paired generation and the actual hosted app path", async () => {
  const b = fixture();
  try {
    b.bind(1);
    await waitFor(() => b.requests.length === 1);
    const config = b.requests[0];
    assert.deepEqual(config, { generation: 1, id: 1, op: 1, body: "" });
    b.reply(config, { publicKey: "AQID" });
    await waitFor(() => b.requests.length === 2);
    const post = b.requests[1];
    assert.equal(post.op, 2);
    const body = JSON.parse(post.body);
    assert.equal(body.platform, "web");
    assert.equal(body.webAppBasePath, "/public/");
    assert.equal(body.deviceId, "browser-a");
    assert.ok(body.webPushSubscription.endpoint.startsWith("https:"));
    assert.equal(isBrowserWebPushActive(b.storage), false);
    b.reply(post, { ok: true });
    await waitFor(() => isBrowserWebPushActive(b.storage));
    b.bind(2, false);
    await waitFor(() => b.requests.length === 3);
    const unregister = b.requests[2];
    assert.deepEqual(unregister, { generation: 2, id: 3, op: 3, body: "browser-a" });
    assert.equal(isBrowserWebPushActive(b.storage), false);
    b.reply(unregister, { ok: true });
  } finally {
    b.ui.close();
  }
});

await test("replaced session, stale config, dismissed permission and teardown cannot register", async () => {
  const skipped = fixture("default");
  skipped.bind(1);
  await flush();
  assert.equal(skipped.requests.length, 0);
  skipped.ui.close();
  const b = fixture();
  b.bind(1);
  await waitFor(() => b.requests.length === 1);
  b.bind(2);
  await waitFor(() => b.requests.length === 2);
  b.reply(b.requests[0], { publicKey: "AQID" });
  await flush();
  assert.deepEqual(
    b.requests.map((r) => r.op),
    [1, 1],
  );
  b.ui.close();
  b.reply(b.requests[1], { publicKey: "AQID" });
  await flush();
  assert.equal(b.requests.length, 2);
  assert.equal(isBrowserWebPushActive(b.storage), false);
});

await test("the permission sheet is called synchronously on the Allow gesture and only for the current host", async () => {
  const b = fixture("default");
  let clicks = 0;
  b.browser.Notification.requestPermission = () => {
    clicks++;
    return Promise.resolve("denied");
  };
  b.bind(26);
  assert.deepEqual(b.prompts, [{ generation: 26, finished: false }]);
  assert.equal(clicks, 0);
  b.allow(25);
  assert.equal(clicks, 0);
  b.allow(26);
  assert.equal(clicks, 1);
  await flush();
  assert.deepEqual(b.prompts.at(-1), { generation: 26, finished: true });
  assert.equal(b.requests.length, 0);
  b.ui.close();
});

await test("permission updates use the existing lifecycle observer without requesting access and stop at disposal", async () => {
  const changed = [];
  const browser = new EventTarget();
  const status = new EventTarget();
  let observers = 0;
  let gestures = 0;
  browser.Notification = {
    permission: "default",
    requestPermission() {
      gestures++;
      return "granted";
    },
  };
  browser.navigator = {
    permissions: {
      async query({ name }) {
        assert.equal(name, "notifications");
        observers++;
        return status;
      },
    },
  };
  const device = pushBridge(
    {
      notificationPermission(value) {
        changed.push(value);
        return true;
      },
      pushEvent() {
        return null;
      },
      pushPermission() {
        return 0;
      },
    },
    () => {},
    { browser },
  );
  await flush();
  assert.equal(observers, 1);
  assert.deepEqual(changed, [3]);
  browser.Notification.permission = "denied";
  status.dispatchEvent(new Event("change"));
  assert.deepEqual(changed, [3, 2]);
  browser.Notification.permission = "granted";
  browser.dispatchEvent(new Event("poracode:browser-notification-permission-changed"));
  assert.deepEqual(changed, [3, 2, 1]);
  device.close();
  status.dispatchEvent(new Event("change"));
  browser.dispatchEvent(new Event("poracode:browser-notification-permission-changed"));
  assert.deepEqual(changed, [3, 2, 1]);
  assert.equal(gestures, 0);
});
