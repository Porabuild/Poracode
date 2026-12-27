import { strict as assert } from "node:assert";
import { test } from "node:test";
import { openWeb, waitForSurface } from "./web.mjs";

await test("Wasm reuses only clean frames, preserving real labels, independent surfaces and dirty browser updates", async () => {
  await openWeb(async (browser, endpoint) => {
    const page = await browser.newPage({ serviceWorkers: "block", reducedMotion: "reduce" });
    try {
      await page.goto(endpoint);
      await waitForSurface(page);
      const state = await page.evaluate(async () => {
        const base = new URL(".", document.querySelector('script[type="module"]').src);
        const { openWindow, compileSurfaceModule } = await import(new URL("window.js", base));
        const { EV } = await import(new URL("abi.js", base));
        const url = new URL("surface.wasm", base).href;
        const mod = await compileSurfaceModule(url);
        const sameModule = (await compileSurfaceModule(url)) === mod;
        const left = await openWindow(mod, 1280, 800, true);
        const right = await openWindow(mod, 390, 844, true);
        let now = 0;
        function send(surface, event = EV.tick, a = 0, b = 0) {
          return surface.step((now += 17), event, 0, a, b);
        }
        try {
          const leftReady = left.port.configure(true, "01".repeat(16));
          const rightReady = right.port.configure(false, "02".repeat(16));
          const preferences = [
            left.port.preferences('{"themeMode":"dark"}'),
            right.port.preferences('{"themeMode":"light"}'),
          ];
          const initial = send(left, EV.resize, 1280 * 16, 800 * 16);
          send(right, EV.resize, 390 * 16, 844 * 16);
          const baseline = send(left);
          const labels = baseline.labels.map((row) => row.name);
          const controls = baseline.controls.map((row) => row.name);
          const quiet = send(left, EV.move, 16, 16);
          const still = send(left, EV.move, 32, 32);
          const sameLabels = still.labels === quiet.labels && still.controls === quiet.controls;
          const sameBytes = still.runBytes === quiet.runBytes;
          const rightDark = send(right).dark;
          const update = left.port.preferences('{"themeMode":"light"}');
          const painted = send(left);
          const repaint = send(left, EV.resize, 390 * 16, 844 * 16);
          const onPhone = repaint.controls.map((row) => row.name);
          const rightUpdate = right.port.preferences('{"themeMode":"dark"}');
          const changedRight = send(right);
          left.close();
          const other = send(right);
          return {
            sameModule,
            leftReady,
            rightReady,
            preferences,
            update,
            rightUpdate,
            first: initial.unchanged,
            initialDark: initial.dark,
            rightDark,
            clean: still.unchanged,
            sameLabels,
            sameBytes,
            labels,
            controls,
            stillLabels: still.labels.map((row) => row.name),
            stillControls: still.controls.map((row) => row.name),
            pair: [still.cursorPolicy, still.scrollBehavior],
            changed: !painted.unchanged,
            dark: painted.dark,
            resize: !repaint.unchanged,
            onPhone,
            changedRight: !changedRight.unchanged && changedRight.dark,
            closed: left.dead,
            surviving: !right.dead && !other.quit && other.dark,
          };
        } finally {
          if (!left.dead) left.close();
          right.close();
        }
      });
      assert.equal(state.sameModule, true);
      assert.ok(state.leftReady && state.rightReady && state.preferences.every(Boolean));
      assert.ok(state.update && state.rightUpdate);
      assert.equal(state.first, false);
      assert.equal(state.initialDark, true);
      assert.equal(state.rightDark, false);
      assert.deepEqual(state.pair, ["auto", "smooth"]);
      assert.equal(state.clean, true);
      assert.equal(state.sameLabels, true);
      assert.equal(state.sameBytes, true);
      assert.ok(state.labels.length > 0 && state.controls.length > 0);
      assert.deepEqual(state.stillLabels, state.labels);
      assert.deepEqual(state.stillControls, state.controls);
      assert.ok(state.changed && !state.dark && state.resize && state.changedRight);
      assert.ok(state.onPhone.length > 0 && state.closed && state.surviving);
    } finally {
      await page.close();
    }
  });
});
