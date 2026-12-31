// The original chrome sometimes uses identical paint for distinct interactions.
// Preserve every failed check. A screenshot cannot demonstrate reachability
// on its own, so require a trusted mouse event and an actual Tab landing too.
import { strict as assert } from "node:assert";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inspectOriginalInk } from "./original-ink.mjs";
import rules from "./chrome-reference.json" with { type: "json" };

export async function watchPress(page) {
  await page.evaluate(() => {
    window.__kitPress = null;
    document.addEventListener(
      "pointerdown",
      (event) => {
        const el = event.target.closest("button, [role=button], [role=separator]");
        if (!el) return;
        const rect = el.getBoundingClientRect();
        window.__kitPress = {
          x: rect.x + rect.width / 2,
          y: rect.y + rect.height / 2,
          role: el.role || el.tagName.toLowerCase(),
          trusted: event.isTrusted && event.pointerType === "mouse" && event.button === 0,
          hover: el.matches(":hover"),
          enabled: !el.matches(":disabled, [aria-disabled=true]"),
        };
      },
      { capture: true, once: true },
    );
  });
}

function reaches(sample, row) {
  const role = row.name === "separator" ? "separator" : "button";
  return sample?.role === role && Math.abs(sample.x - row.x) < 1 && Math.abs(sample.y - row.y) < 1;
}

export async function provePress(page, row) {
  const hit = await page.evaluate(() => window.__kitPress);
  assert.ok(
    reaches(hit, row) && hit.trusted && hit.hover && hit.enabled,
    "No trusted pointer press on " + row.name + " " + JSON.stringify(hit),
  );
  await writeFile(join(row.dir, "pointer-owner.json"), JSON.stringify(hit) + "\n");
}

export async function chromeFinding(row, failed, identical) {
  if (row.which !== "ref" || row.variant !== "main" || !failed.length) return null;
  const rule = rules.find(
    (r) =>
      r.layout === (row.compact ? "compact" : "desktop") &&
      (!r.surface || r.surface === row.surface) &&
      (!r.theme || r.theme === row.theme) &&
      r.owners.includes(row.name) &&
      failed.length === r.failures.length &&
      r.failures.every((f) => failed.includes(f)),
  );
  if (!rule) return null;
  const read = async (name) =>
    JSON.parse(await readFile(join(row.dir, name + "-owner.json"), "utf8"));
  const hit = await read("pointer");
  const { first, active } = await read("focus");
  if (
    !(
      reaches(hit, row) &&
      hit.trusted &&
      hit.hover &&
      hit.enabled &&
      reaches(first, row) &&
      reaches(active, row) &&
      active.wrapper === false
    )
  )
    return null;
  // A tooltip can contribute an extra tab stop. A nearby button or
  // hidden element can never excuse a missing focus indication.
  if (failed.includes("KEYBOARD_FOCUS_VISIBLE") && active.name !== row.label) return null;
  const [base, ...other] = rule.identical;
  let repainted = false;
  for (const key of other) {
    if (await identical(base, key)) continue;
    if (
      row.surface !== "electron" ||
      row.compact ||
      !(await inspectOriginalInk(row.files[base], row.files[key]))
    )
      return null;
    repainted = true;
  }
  if (!repainted) return rule.issue;
  // A measured change to the original owner or focus ring is never a
  // redraw artifact. A moved sibling still fails its separate check.
  const { checks } = JSON.parse(await readFile(join(row.dir, "states-summary.json"), "utf8"));
  for (const name of failed) {
    const test = checks.find((c) => c.check === name);
    if (
      !test ||
      test.status !== "FAIL" ||
      test.inside_px !== 0 ||
      test.ring_px !== 0 ||
      test.outside_px > 16
    )
      return null;
  }
  return rule.issue + "-electron-raster";
}
