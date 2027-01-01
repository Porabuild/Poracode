import assert from "node:assert/strict";
import test from "node:test";
import { pairingLinks, recoveryTimer } from "./browser/recovery.js";

void test("scrubs at boot and on same-document retry, retaining only an unprocessed link", () => {
  const win = new EventTarget();
  win.location = new URL(
    "https://example.test/app/?surface=chat-sidebar&host=https%3A%2F%2Fhost.test#token=old",
  );
  win.history = {
    state: { page: 1 },
    replaceState(state, _, href) {
      assert.equal(state, this.state);
      win.location.href = href;
    },
  };
  const links = pairingLinks(win);
  assert.equal(win.location.hash, "");
  const attempts = [];
  links.listen((href) => {
    assert.equal(win.location.hash, "");
    attempts.push(href);
  });
  const visit = (hash) => {
    win.location.hash = hash;
    win.dispatchEvent(new Event("hashchange"));
  };
  visit("#token=new&fp=assertion");
  assert.deepEqual(
    attempts.map((link) => new URL(link).searchParams.get("host")),
    ["https://host.test", "https://host.test"],
  );
  links.paired();
  assert.equal(win.location.href, "https://example.test/app/?surface=chat-sidebar");
  assert.deepEqual(
    attempts.map((link) => new URL(link).hash),
    ["#token=old", "#token=new&fp=assertion"],
  );
  visit("#other");
  assert.equal(win.location.hash, "#other");
  links.close();
  visit("#token=ignored");
  assert.equal(attempts.length, 2);
});

void test("socket close and ticket failures share one capped timer without retaining grants", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [];
  let eligible = false;
  const recovery = recoveryTimer(
    (request, code) => calls.push({ request, code }),
    (epoch, serial, code) => eligible && epoch === 2 && serial > 0 && code !== 200,
  );
  const socket = { epoch: 1, serial: 1, method: "WS", path: "/ws?ticket=spent" };
  const ticket = { epoch: 2, method: "POST", operation: "websocket-ticket", bearer: "private" };
  // Initial discovery has no recoverable stream, even on a network failure.
  assert.equal(recovery.defer({ ...ticket, serial: 1 }, 0), false);
  eligible = true;
  assert.equal(recovery.defer(socket, 0), true);
  t.mock.timers.tick(250);
  assert.deepEqual(calls, [{ request: { epoch: 1, serial: 1, method: "WS" }, code: 0 }]);
  for (const delay of [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    const before = calls.length;
    const serial = before + 1;
    const code = before % 2 ? 0 : 503;
    assert.equal(recovery.defer({ ...ticket, serial }, code), true);
    t.mock.timers.tick(delay - 1);
    assert.equal(calls.length, before);
    t.mock.timers.tick(1);
    assert.equal(calls.length, before + 1);
    assert.deepEqual(calls.at(-1), { request: { epoch: 2, serial, method: "POST" }, code });
  }
  assert.equal(recovery.defer({ ...ticket, serial: 10 }, 200), false);
  assert.equal(recovery.defer({ ...ticket, serial: 10, operation: "thread-send" }, 0), false);
  eligible = false;
  assert.equal(recovery.defer({ ...ticket, serial: 10 }, 503), false);
  recovery.reset();
  recovery.defer(socket, 0);
  recovery.defer({ ...socket, serial: 11 }, 0);
  t.mock.timers.tick(250);
  assert.equal(calls.length, 9);
  t.mock.timers.tick(250);
  assert.equal(calls.length, 10);
  assert.equal(calls.at(-1).request.serial, 11);
  recovery.defer(socket, 0);
  recovery.cancel();
  t.mock.timers.tick(60000);
  assert.equal(calls.length, 10);
});

void test("rewrites a thread link only for pairing and preserves later navigation", () => {
  const win = new EventTarget();
  const path = "/app/thread/abc";
  win.location = new URL(
    "https://example.test" + path + "?host=https%3A%2F%2Fhost.test#token=fresh",
  );
  win.history = {
    replaceState(_, __, href) {
      win.location.href = href;
    },
  };
  const links = pairingLinks(win, { path, homePath: "/app/" });
  const attempts = [];
  links.listen((href) => attempts.push(new URL(href)));
  assert.equal(attempts[0].pathname, "/app/");
  assert.equal(attempts[0].hash, "#token=fresh");
  assert.equal(win.location.pathname, path);
  assert.equal(win.location.hash, "");
  win.location.href = "https://example.test/other?host=unrelated#section";
  links.paired();
  assert.equal(win.location.href, "https://example.test/other?host=unrelated#section");
  links.close();
});
