// Blood Web must report `prefers-reduced-motion` to Wasm at startup and on
// every later change, and stop listening once the transport closes.
import assert from "node:assert/strict";
import test from "node:test";
import {
  bridge,
  installBrowserEnv,
  makePort,
  target,
  transport,
} from "./browser-transport-fixture.mjs";

const REDUCED = "(prefers-reduced-motion: reduce)";

function start(port, redraw) {
  return transport(port, redraw, {
    version: 17,
    dark: false,
    appearance: () => ({ dark: false, wrap: false, fontSize: 13 }),
    system: target(),
  });
}

function recordingPort(seen) {
  return makePort({
    appearance: (dark, wrap, fontSize, coarse, hover, reducedMotion) => {
      const changed = seen.at(-1) !== reducedMotion;
      seen.push(reducedMotion);
      return changed;
    },
  });
}

await test("reduced motion reaches Wasm at startup and on change until close", async (t) => {
  const queries = new Map([[REDUCED, target({ matches: true })]]);
  installBrowserEnv(t, { queries });
  const seen = [];
  let redraws = 0;
  const handle = await start(recordingPort(seen), () => redraws++);
  // The first call configures the surface; the second catches a change made
  // while nothing was listening yet.
  assert.deepEqual(seen, [true, true]);

  const media = queries.get(REDUCED);
  const before = redraws;
  media.matches = false;
  media.dispatchEvent(new Event("change"));
  assert.deepEqual(seen, [true, true, false]);
  assert.equal(redraws, before + 1);

  media.matches = true;
  media.dispatchEvent(new Event("change"));
  assert.deepEqual(seen, [true, true, false, true]);

  handle.close();
  media.matches = false;
  media.dispatchEvent(new Event("change"));
  assert.deepEqual(seen, [true, true, false, true]);
});

await test("a preference that changes during startup still reaches Wasm", async (t) => {
  const queries = new Map([[REDUCED, target({ matches: true })]]);
  installBrowserEnv(t, {
    queries,
    // The startup fetches run before the transport listens for changes.
    async fetchImpl() {
      queries.get(REDUCED).matches = false;
      return new Response("{}");
    },
  });
  const seen = [];
  const handle = await start(recordingPort(seen), () => {});
  assert.deepEqual(seen, [true, false]);
  handle.close();
});

await test("the bridge packs reduced motion as bit 16 beside the font size", () => {
  const calls = [];
  const port = bridge(
    {
      poracode_appearance: (handle, bits) => {
        calls.push([handle, bits]);
        return true;
      },
    },
    7,
    (call) => call(),
    () => 0,
  );
  port.appearance(false, false, 13, false, false, false);
  port.appearance(false, false, 13, false, false, true);
  port.appearance(true, true, 20, true, true, true);
  assert.deepEqual(calls, [
    [7, 13 << 8],
    [7, (13 << 8) | 16],
    [7, (20 << 8) | 31],
  ]);
});
