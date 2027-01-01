import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { runInNewContext } from "node:vm";

// Exercise the adapted host's real pointer listeners without a GPU or a host
// process. Keep the 16x coordinate conversion in the path under test.
await test("Wasm surface routes secondary down and up without a left click or a browser menu", () => {
  const host = execFileSync(
    process.platform === "win32" ? "python" : "python3",
    ["-c", 'import build; print(build.runtime("host.js"))'],
    { cwd: new URL("../scripts/", import.meta.url), encoding: "utf8" },
  );
  // Both boundaries exist in the pinned, unadapted runtime. Removing the
  // patch should fail the behavioral assertions, not the source extraction.
  const points = host.match(/  function readPoint\(e\)[\s\S]*?function point\([\s\S]*?\n  \}/u);
  const handlers = host.match(
    /    const onPointerUp =[\s\S]*?(?=    listen\(surface, 'pointerleave')/u,
  );
  assert.ok(points && handlers);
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
    navigator: { platform: "MacIntel" },
    isInputElement: (target) => target.tagName === "INPUT",
    isEditableTarget: (target) =>
      target.isContentEditable || ["INPUT", "TEXTAREA"].includes(target.tagName),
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
  runInNewContext(points[0] + handlers[0], ctx);
  function fire(type, button, isPrimary = true, ctrlKey = false) {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      button,
      isPrimary,
      ctrlKey,
      pointerId: 7,
      clientX: 50,
      clientY: 30,
    });
    surface.dispatchEvent(event);
    return event.defaultPrevented;
  }
  assert.ok(fire("pointerdown", 2));
  assert.ok(fire("contextmenu", 2));
  fire("pointerup", 0); // Last button released in a chord.
  assert.deepEqual(events.splice(0), [
    [1, 1 << 16, 320, 80],
    [2, 1 << 16, 320, 80],
  ]);
  fire("pointerdown", 1);
  fire("pointerdown", 2, false);
  for (const tagName of ["INPUT", "TEXTAREA", "SPAN"]) {
    surface.tagName = tagName;
    surface.isContentEditable = tagName === "SPAN";
    assert.equal(fire("pointerdown", 2), false);
    assert.equal(fire("contextmenu", 2), false);
    assert.equal(fire("pointerdown", 0, true, true), false);
  }
  surface.isContentEditable = false;
  assert.ok(fire("pointerdown", 0, true, true));
  assert.ok(fire("contextmenu", 0, true, true));
  fire("pointerup", 0);
  assert.deepEqual(events.splice(0), [
    [1, 1 << 16, 320, 80],
    [2, 1 << 16, 320, 80],
  ]);
  ctx.navigator.platform = "Linux x86_64";
  assert.equal(fire("contextmenu", 0), false);
  fire("pointerdown", 0, true, true);
  fire("pointerup", 0);
  assert.deepEqual(events, [
    [1, 0, 320, 80],
    [2, 0, 320, 80],
  ]);
});
