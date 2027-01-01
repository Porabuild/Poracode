import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { runInNewContext } from "node:vm";

// Exercise the adapted host's real pointer listeners without a GPU or a host
// process. Keep the 16x coordinate conversion in the path under test.
test("Wasm surface routes secondary down and up without a left click or a browser menu", () => {
  const host = execFileSync(
    process.platform === "win32" ? "python" : "python3",
    ["-c", 'import build; print(build.runtime("host.js"))'],
    { cwd: new URL("../scripts/", import.meta.url), encoding: "utf8" },
  );
  const points = host.slice(
    host.indexOf("  function readPoint(e)"),
    host.indexOf("  try {\n", host.indexOf("  function point(")),
  );
  const handlers = host.slice(
    host.indexOf("    let pointerButton ="),
    host.indexOf("    listen(surface, 'pointerleave'"),
  );
  const events = [];
  const surface = Object.assign(new EventTarget(), {
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 800, height: 600 }),
    setPointerCapture() {},
  });
  const access = { classList: { add() {} } };
  const ctx = {
    surface,
    window: new EventTarget(),
    access,
    accessOverlay: access,
    listen: (node, type, fn) => node.addEventListener(type, fn),
    isInputElement: (target) => target.editable,
    cleanups: [],
    ev: { down: 1, up: 2, cancel: 3 },
    send: (...args) => {
      events.push(args);
    },
    posFinite: (n) => n,
    width: 400,
    height: 300,
    releasePointer() {
      ctx.pointer = null;
    },
    pointer: null,
    cachedBox: null,
    sync: null,
    tornDown: false,
  };
  runInNewContext(points + handlers, ctx);
  function fire(type, button, isPrimary = true) {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      button,
      isPrimary,
      pointerId: 7,
      clientX: 50,
      clientY: 30,
    });
    surface.dispatchEvent(event);
    return event.defaultPrevented;
  }
  assert.ok(fire("pointerdown", 2));
  assert.ok(fire("contextmenu", 2));
  fire("pointerup", 2);
  assert.deepEqual(events.splice(0), [
    [1, 1 << 16, 320, 80],
    [2, 1 << 16, 320, 80],
  ]);
  fire("pointerdown", 1);
  fire("pointerdown", 2, false);
  surface.editable = true;
  assert.equal(fire("pointerdown", 2), false);
  assert.equal(fire("contextmenu", 2), false);
  surface.editable = false;
  assert.equal(fire("contextmenu", 0), false);
  fire("pointerdown", 0);
  fire("pointerup", 0);
  assert.deepEqual(events, [
    [1, 0, 320, 80],
    [2, 0, 320, 80],
  ]);
});
