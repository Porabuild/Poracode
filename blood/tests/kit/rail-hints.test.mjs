import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { browserArgs, kitPage } from "./capture.mjs";
import { captionInk, railTrigger, sameBackdrop } from "./rail-hints.mjs";
import { ownersFor } from "./owners.mjs";
import registry from "./registry.json" with { type: "json" };

const spec = { scene: "kit-chrome", variant: "main" };
await test("hover timing is scoped to the real sidebar tooltip triggers", () => {
  for (const surface of ["electron", "desktop-pwa", "mobile-pwa"]) {
    const trigger = (name) => railTrigger({ ...spec, surface }, name);
    const cases = ownersFor(registry["kit-chrome"].main, surface);
    const timed = cases.map((row) => row.name).filter(trigger);
    const expected =
      surface === "mobile-pwa"
        ? []
        : [
            "rail-home",
            "rail-search",
            "rail-browser",
            ...(surface === "electron" ? ["rail-terminal"] : []),
            "New thread",
            "rail-settings",
            "Show sidebar",
            "Send feedback",
            "Collapse footer",
          ];
    assert.deepEqual(timed, expected);
    assert.ok(!trigger("Search") && !trigger("Terminal"));
    assert.ok(!railTrigger({ ...spec, surface, variant: "icons" }, "rail-home"));
    assert.ok(!railTrigger({ ...spec, surface, scene: "kit-buttons" }, "rail-home"));
  }
});

await test("React uses the same browser and adapter exposure for both candidate backends", async () => {
  assert.deepEqual(browserArgs("react"), ["--force-color-profile=srgb"]);
  assert.ok(browserArgs("webgpu").includes("--enable-gpu"));
  const calls = [];
  const browser = {
    newPage: (options) => {
      calls.push(options);
      return {
        addInitScript: () => {
          calls.push("canvas");
        },
      };
    },
  };
  const job = { width: 1280, height: 800, dpr: 2, surface: "desktop-pwa" };
  for (const backend of ["webgpu", "canvas"]) {
    await kitPage(browser, { ...job, backend }, false, "react");
    await kitPage(browser, { ...job, backend }, false, "wasm");
  }
  assert.equal(calls.length, 5);
  assert.deepEqual(calls.slice(0, 4), Array(4).fill(calls[0]));
  assert.equal(calls[4], "canvas");
});

await test("a delayed caption must paint inside its own box even on a large desktop", async (t) => {
  const root = join(import.meta.dirname, "../../../tmp/blood");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "rail-ink-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const img = (x) =>
    sharp({ create: { width: 260, height: 120, channels: 3, background: "black" } }).composite([
      {
        left: x,
        top: 15,
        input: { create: { width: 28, height: 10, channels: 3, background: "white" } },
      },
    ]);
  const box = { x: 22, y: 2, width: 52, height: 20 };
  await img(170).png().toFile(join(dir, "hover.png"));
  await img(205).png().toFile(join(dir, "hint.png"));
  assert.deepEqual(await captionInk(dir, box, 2), { ink: 0, tint: [0, 0, 0] });
  await img(52).png().toFile(join(dir, "hint.png"));
  assert.deepEqual(await captionInk(dir, box, 2), { ink: 280, tint: [255, 255, 255] });
});

await test("tooltip materials align to the visible reference without intercepting the trigger", () => {
  const ref = {
    text: "Show sidebar",
    x: 43,
    y: 756,
    width: 76.6,
    height: 32,
    filter: "blur(24px) saturate(1.1)",
    radius: "8px",
  };
  const live = { ...ref, text: "", hidden: true, width: 77, pointer: "none" };
  assert.ok(sameBackdrop(ref, live));
  for (const change of [
    { hidden: false },
    { text: ref.text },
    { filter: "none" },
    { pointer: "auto" },
    { radius: "0px" },
    { y: 760 },
    { width: 79 },
  ])
    assert.equal(sameBackdrop(ref, { ...live, ...change }), false);
  assert.equal(sameBackdrop(ref, null), false);
});
