import assert from "node:assert/strict";
import { test } from "node:test";
import { compactHistory } from "../packages/app_web/browser/compact-history.js";
import { finishThreadTarget } from "../packages/app_web/browser/thread-path.js";

function fixture() {
  const commands = [];
  const waiting = new Map();
  const calls = [];
  let key = 0;
  let owned = 0;
  const win = Object.assign(new EventTarget(), {
    crypto: { randomUUID: () => "client-" + ++owned },
    setTimeout(cb, ms) {
      assert.equal(ms, 250);
      waiting.set(++key, cb);
      return key;
    },
    clearTimeout(id) {
      waiting.delete(id);
    },
    location: { pathname: "/app/thread/request" },
    history: {
      state: {
        panel: 4,
        __poracodeMobilePage: { stale: true },
        __poracodeMobileNav: { sessionId: "old", seq: 2, depth: 4 },
      },
      replaceState(state, ...args) {
        this.state = state;
        calls.push(["replace", state, ...args]);
      },
      pushState(state, ...args) {
        this.state = state;
        calls.push(["push", state, ...args]);
      },
      back() {
        calls.push(["back"]);
      },
      go(n) {
        calls.push(["go", n]);
      },
    },
  });
  const port = {
    historyNext() {
      return commands.shift();
    },
    historyExpired(id) {
      calls.push(["expired", id]);
    },
    historyPop(id, entry) {
      calls.push(["pop", id, entry]);
      return true;
    },
  };
  const nav = compactHistory(port, () => calls.push(["redraw"]), win);
  return {
    win,
    nav,
    waiting,
    calls,
    issue(data) {
      commands.push({
        generation: 1,
        depth: 0,
        pushes: 0,
        replace: false,
        delta: 0,
        active: true,
        ...data,
      });
      nav.frame();
    },
    pop(state) {
      win.history.state = state;
      win.dispatchEvent(new Event("popstate"));
    },
  };
}

await test("compact history writes the complete logical stack with no routes, host ids or private data", () => {
  const { win, nav, issue, calls } = fixture();
  issue({ replace: true, pushes: 3, depth: 3 });
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["replace", "push", "push", "push"],
  );
  for (let i = 0; i < calls.length; i++) {
    assert.deepEqual(calls[i].slice(1), [
      { panel: 4, __poracodeMobileNav: { sessionId: "client-1", depth: i, seq: i + 1 } },
      "",
    ]);
  }
  issue({ replace: true, depth: 3 });
  assert.equal(calls[4][0], "replace");
  assert.deepEqual(calls[4][1].__poracodeMobileNav, { sessionId: "client-1", seq: 5, depth: 3 });
  finishThreadTarget({ path: "/app/thread/request", homePath: "/app/" }, win);
  assert.deepEqual(calls[5], ["replace", calls[4][1], "", "/app/"]);
  calls.length = 0;
  nav.frame();
  nav.close();
  assert.deepEqual(calls, []);
});

await test("Back expires once, a real pop cancels the timer, and only the active document supplies depth", () => {
  const { nav, issue, calls, waiting, pop } = fixture();
  issue({ replace: true, pushes: 2, depth: 2 });
  const first = calls[1][1];
  calls.length = 0;
  issue({ delta: -1, depth: 1 });
  assert.deepEqual(calls, [["back"]]);
  assert.equal(waiting.size, 1);
  pop(first);
  assert.equal(waiting.size, 0);
  assert.deepEqual(calls.slice(1), [["pop", 1, { depth: 1, seq: 2 }], ["redraw"]]);
  issue({ pushes: 1, depth: 2 });
  issue({ delta: -2 });
  assert.deepEqual(calls.at(-1), ["go", -2]);
  const expire = [...waiting.values()][0];
  waiting.clear();
  expire();
  assert.deepEqual(calls.at(-1), ["expired", 1]);
  issue({ active: false, generation: 2 });
  calls.length = 0;
  pop(first);
  assert.deepEqual(calls, []);
  issue({ generation: 3, replace: true });
  assert.equal(calls[0][1].__poracodeMobileNav.sessionId, "client-2");
  pop(first);
  assert.deepEqual(calls.at(-2), ["pop", 3, null]);
  for (const entry of [
    { depth: 0, seq: NaN },
    { depth: -1, seq: 1 },
    { depth: Infinity, seq: 1 },
    { depth: 1, seq: 0 },
  ]) {
    pop({ __poracodeMobileNav: { sessionId: "client-2", ...entry } });
    assert.deepEqual(calls.at(-2), ["pop", 3, null]);
  }
  issue({ delta: -1, generation: 3 });
  assert.equal(waiting.size, 1);
  nav.close();
  calls.length = 0;
  assert.equal(waiting.size, 0);
  pop(first);
  nav.close();
  assert.deepEqual(calls, []);
});

await test("no history permission leaves explicit navigation available and does not retry each frame", () => {
  const { win, nav, issue, calls, pop } = fixture();
  win.history.replaceState = () => {
    throw new DOMException("restricted", "SecurityError");
  };
  issue({ replace: true });
  nav.frame();
  issue({ pushes: 1, depth: 1 });
  pop(null);
  nav.close();
  assert.deepEqual(calls, [["expired", 1]]);
});
