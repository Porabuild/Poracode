import { strict as assert } from "node:assert";
import { test } from "node:test";
import { assertCaptureTheme } from "./compare.mjs";

await test("the modal theme probe rejects the wrong foreground even under a majority scrim", () => {
  for (const scale of [1, 2, 3]) {
    const width = 800 * scale,
      height = 500 * scale;
    const pixels = Buffer.alloc(width * height * 3, 80);
    const area = { width, height };
    const probe = (mode, dialog = true) =>
      assertCaptureTheme(pixels, area, mode, "Mock client", dialog ? scale : 0);
    assert.throws(() => probe("light"), /did not render light/u);
    for (let y = 140 * scale; y < 360 * scale; y++) {
      pixels.fill(245, 3 * (y * width + 220 * scale), 3 * (y * width + 580 * scale));
    }
    probe("light");
    assert.throws(() => probe("dark"), /did not render dark/u);
    assert.throws(() => probe("light", false), /did not render light/u);
    probe("dark", false);
    for (let y = 140 * scale; y < 250 * scale; y++) {
      pixels.fill(15, 3 * (y * width + 220 * scale), 3 * (y * width + 580 * scale));
    }
    for (const mode of ["light", "dark"]) assert.throws(() => probe(mode), /did not render/u);
  }
});

await test("a light or dark right drawer owns the foreground while a modal scrim covers the center", () => {
  for (const scale of [1, 2, 3]) {
    const width = 1280 * scale,
      height = 800 * scale;
    const pixels = Buffer.alloc(width * height * 3, 55);
    const probe = (mode) =>
      assertCaptureTheme(pixels, { width, height }, mode, "Drawer", scale, true);
    assert.throws(() => probe("light"), /did not render light/u);
    for (let y = 0; y < height; y++)
      pixels.fill(240, 3 * (y * width + 800 * scale), 3 * ((y + 1) * width));
    probe("light");
    assert.throws(() => probe("dark"), /did not render dark/u);
    assert.throws(
      () => assertCaptureTheme(pixels, { width, height }, "light", "Page"),
      /did not render light/u,
    );
    assert.throws(
      () => assertCaptureTheme(pixels, { width, height }, "light", "Dialog", scale),
      /did not render light/u,
    );
    for (let y = 0; y < height; y++)
      pixels.fill(15, 3 * (y * width + 800 * scale), 3 * ((y + 1) * width));
    probe("dark");
  }
});

await test("bottom drawers must meet the full 90 percent foreground theme threshold outside the center scrim", () => {
  for (const scale of [2, 3]) {
    const width = 390 * scale,
      height = 844 * scale;
    const pixels = Buffer.alloc(width * height * 3, 40);
    pixels.fill(250, (height - 300 * scale) * width * 3);
    const probe = (mode) =>
      assertCaptureTheme(pixels, { width, height }, mode, "Bottom sheet", scale, false, true);
    probe("light");
    assert.throws(() => probe("dark"), /did not render dark/u);
    assert.throws(
      () => assertCaptureTheme(pixels, { width, height }, "light", "Dialog", scale),
      /did not render light/u,
    );
    pixels.fill(0, (height - 170 * scale) * width * 3);
    assert.throws(() => probe("light"), /did not render light/u);
    assert.throws(() => probe("dark"), /did not render dark/u);
  }
});
