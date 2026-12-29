import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { inspectOriginalInk } from "./original-ink.mjs";
import { chromeFinding } from "./chrome-reference.mjs";
import { ownersFor } from "./owners.mjs";
import registry from "./registry.json" with { type: "json" };
import rules from "./chrome-reference.json" with { type: "json" };

await test("each reviewed original response belongs to a visible owner on that layout", () => {
  const variants = registry["kit-chrome"].main;
  for (const surface of ["electron", "desktop-pwa", "mobile-pwa"]) {
    const layout = surface === "mobile-pwa" ? "compact" : "desktop";
    const seen = new Set();
    const names = ownersFor(variants, surface).map((item) => item.name);
    for (const rule of rules) {
      if (rule.layout !== layout || (rule.surface && rule.surface !== surface)) continue;
      assert.ok(rule.identical.length > 1);
      assert.equal(new Set(rule.failures).size, rule.failures.length);
      for (const owner of rule.owners) {
        if (
          surface === "desktop-pwa" &&
          variants.desktop.some((item) => item.name === owner && item.nativeOnly)
        )
          continue;
        assert.ok(names.includes(owner), surface + " requires " + owner);
        const key = owner + ":" + rule.failures.join(",");
        assert.ok(!seen.has(key), key);
        seen.add(key);
      }
    }
  }
});

await test("independent hover and focus evidence never forgives a missed control or a Blood failure", async (t) => {
  const base = join(process.cwd(), "tmp/blood");
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, "owner-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const row = {
    which: "ref",
    compact: true,
    dir,
    variant: "main",
    name: "Search",
    label: "Search",
    x: 40,
    y: 12,
  };
  const point = { role: "button", x: 40, y: 12, name: "Search", wrapper: false };
  const expect = ["HOVER_LIVENESS", "KEYBOARD_FOCUS_VISIBLE"];
  const record = async (hit = {}, active = {}) => {
    await writeFile(
      join(dir, "pointer-owner.json"),
      JSON.stringify({ ...point, hover: true, enabled: true, trusted: true, ...hit }),
    );
    await writeFile(
      join(dir, "focus-owner.json"),
      JSON.stringify({ first: point, active: { ...point, ...active } }),
    );
  };
  const same = async () => true;
  await record();
  assert.equal(await chromeFinding(row, expect, same), "compact-button-identical-hover-and-focus");
  for (const change of [
    { which: "blood" },
    { name: "More actions" },
    { variant: "icons" },
    { compact: false },
    { x: 4 },
  ])
    assert.equal(await chromeFinding({ ...row, ...change }, expect, same), null);
  for (const frame of ["hover", "focus", "click-after"])
    assert.equal(await chromeFinding(row, expect, async (_a, b) => b !== frame), null);
  for (const leak of ["MOUSE_FOCUS_RING_LEAK", "DISABLED_SILENCE", "HOVER_NO_SIBLING_SHIFT"])
    assert.equal(await chromeFinding(row, [...expect, leak], same), null);
  for (const [pointer, active] of [
    [{ trusted: false }, {}],
    [{ hover: false }, {}],
    [{ enabled: false }, {}],
    [{ x: 3 }, {}],
    [{}, { name: "Other" }],
    [{}, { wrapper: true }],
    [{}, { y: 14 }],
  ]) {
    await record(pointer, active);
    assert.equal(await chromeFinding(row, expect, same), null);
  }
});

await test("electron raster records require untouched control ink and never count as a candidate pass", async (t) => {
  const parent = join(process.cwd(), "tmp/blood");
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, "ink-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const row = {
    which: "ref",
    surface: "electron",
    compact: false,
    dir,
    variant: "main",
    name: "Mark done",
    label: "Mark done",
    x: 40,
    y: 12,
    files: { hover: join(dir, "hover.png"), pressed: join(dir, "pressed.png") },
  };
  const marker = { role: "button", x: 40, y: 12, name: "Mark done", wrapper: false };
  const save = (file, data) => writeFile(join(dir, file), JSON.stringify(data));
  await save("focus-owner.json", { first: marker, active: marker });
  await save("pointer-owner.json", { ...marker, trusted: true, hover: true, enabled: true });
  const missing = ["PRESS_DISTINCT_FROM_HOVER"];
  const state = (inside, ring, outside) =>
    save("states-summary.json", {
      checks: [
        {
          check: missing[0],
          status: "FAIL",
          inside_px: inside,
          ring_px: ring,
          outside_px: outside,
        },
      ],
    });
  const image = async (name, n, delta, channel = 0) => {
    const data = Buffer.alloc(32 * 32 * 4, 255);
    for (let i = 0; i < n; i++) data[i * 4 + channel] -= delta;
    await sharp(data, { raw: { width: 32, height: 32, channels: 4 } })
      .png()
      .toFile(name);
  };
  await image(row.files.hover, 0, 0);
  const original = async (client = row) => chromeFinding(client, missing, async () => false);
  await state(0, 0, 0);
  for (const [pixels, delta, channel] of [
    [17, 2, 0],
    [1, 6, 1],
    [129, 1, 2],
    [1, 1, 3],
  ]) {
    await image(row.files.pressed, pixels, delta, channel);
    assert.equal(await inspectOriginalInk(row.files.hover, row.files.pressed), false);
    assert.equal(await original(), null);
  }
  await image(row.files.pressed, 114, 1);
  assert.equal(await original(), "native-header-identical-press-electron-raster");
  assert.equal(await original({ ...row, which: "blood" }), null);
  assert.equal(await original({ ...row, surface: "desktop-pwa" }), null);
  for (const counters of [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 17],
  ]) {
    await state(...counters);
    assert.equal(await original(), null);
  }
});
