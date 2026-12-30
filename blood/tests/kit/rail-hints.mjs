// A rail hover paints the trigger first and mounts its tooltip after
// 150 ms. Capture each state at a declared time. A slow compositor must
// never turn a normal tooltip into an apparent shift of nearby buttons.
import { strict as assert } from "node:assert";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { inspectCapture } from "../ui-diff.mjs";
import {
  recordSupport,
  reviewHintPalette,
  reviewHintColumn,
  reviewHintTint,
} from "./swatch-support.mjs";
import { captureControls } from "../visual-controls.mjs";

export function railTrigger(job, name) {
  return (
    job.scene === "kit-chrome" &&
    job.variant === "main" &&
    job.surface !== "mobile-pwa" &&
    (name.startsWith("rail-") ||
      ["New thread", "Show sidebar", "Send feedback", "Collapse footer"].includes(name))
  );
}

const timed = new WeakSet();
export async function installGestureClock(page) {
  if (timed.has(page)) return;
  await page.clock.install();
  timed.add(page);
}

async function timedPaint(page, path, milliseconds) {
  await page.clock.runFor(milliseconds);
  await page.evaluate(async () => {
    await Promise.all(
      document
        .getAnimations()
        .filter((a) => Number.isFinite(a.effect?.getTiming().iterations))
        .map((a) => a.finished.catch(() => {})),
    );
  });
  await page.screenshot({ path, scale: "device", caret: "hide", omitBackground: true });
}

export async function captureRailHover(page, row) {
  const start = (await page.evaluate(() => Date.now())) + 1000;
  await page.clock.pauseAt(new Date(start));
  try {
    await page.mouse.move(row.x, row.y);
    await timedPaint(page, row.files.hover, 80);
    const reference = row.which === "ref";
    const view = page.locator(reference ? ".tooltip" : '#surface > div[aria-hidden="true"]:not([id])');
    const before = await view.count();
    assert.equal(before, 0, "Early tooltip on " + row.name);
    await timedPaint(page, row.files.hint, 320);
    const current = await view.evaluateAll((tips) =>
      tips
        .filter((el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
        .map((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          const css = getComputedStyle(el);
          return {
            text: el.textContent.trim(),
            x,
            y,
            width,
            height,
            pointer: css.pointerEvents,
            filter: css.backdropFilter,
            radius: css.borderTopLeftRadius,
            hidden: el.getAttribute("aria-hidden") === "true",
          };
        }),
    );
    // Preserve the images even if a candidate forgot to draw its blur.
    if (reference) {
      assert.equal(current.length, 1, "Expected a single tooltip on " + row.name);
      const [tip] = current;
      assert.equal(tip.text, row.label);
      assert.equal(tip.pointer, "none");
      assert.ok(tip.width > 0 && tip.height > 0 && tip.x > row.x);
    }
    await writeFile(
      join(row.dir, "hint-box.json"),
      JSON.stringify(current[0] ?? null, null, 2) + "\n",
    );
    await captureControls(page, row.files.hint, row.which === "ref");
  } finally {
    await page.clock.resume();
  }
}

// Measuring only the whole frame can overlook an absent overlay on a
// large desktop. Require the tooltip's own location to change after dwell.
export async function captionInk(dir, box, dpr) {
  const area = {
    left: Math.ceil(box.x * dpr),
    top: Math.ceil(box.y * dpr),
    width: Math.floor(box.width * dpr) - 1,
    height: Math.floor(box.height * dpr) - 1,
  };
  const crop = (name) =>
    sharp(join(dir, name + ".png"))
      .extract(area)
      .removeAlpha()
      .raw()
      .toBuffer();
  const early = await crop("hover");
  const late = await crop("hint");
  let ink = 0;
  for (let i = 0; i < late.length; i += 3) {
    const delta = Math.max(
      Math.abs(early[i] - late[i]),
      Math.abs(early[i + 1] - late[i + 1]),
      Math.abs(early[i + 2] - late[i + 2]),
    );
    if (delta >= 24) ink++;
  }
  // Sample the empty leading inset at the label's midline. Its tint is
  // too small for a frame palette and the tooltip has no focusable control.
  // Read the existing RGB crop so the extra check never decodes another PNG.
  const channels = [[], [], []];
  const y = Math.round((box.height * dpr) / 2);
  for (let dy = -dpr; dy <= dpr; dy++) {
    for (let x = 4 * dpr; x <= 6 * dpr; x++) {
      const offset = 3 * ((y + dy) * area.width + x);
      for (let c = 0; c < 3; c++) channels[c].push(late[offset + c]);
    }
  }
  const tint = channels.map(
    (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)],
  );
  return { ink, tint };
}

export function sameBackdrop(reference, candidate) {
  return (
    !!candidate &&
    candidate.hidden &&
    candidate.pointer === "none" &&
    !candidate.text &&
    reference.filter === candidate.filter &&
    reference.filter !== "none" &&
    Math.abs(parseFloat(reference.radius) - parseFloat(candidate.radius)) < 1 &&
    ["x", "y", "width", "height"].every((k) => Math.abs(reference[k] - candidate[k]) <= 1)
  );
}

export async function inspectRailHints(job, states) {
  const hints = [];
  for (const { source, label } of states) {
    if (source !== "blood" || !railTrigger(job, label)) continue;
    const slot = label.toLowerCase().replaceAll(" ", "-");
    const dirs = ["ref", "blood"].map((kind) => join(job.dir, "states", kind, slot));
    const box = JSON.parse(await readFile(join(dirs[0], "hint-box.json"), "utf8"));
    const location = join(job.dir, "hints", slot);
    const files = dirs.map((dir) => join(dir, "hint.png"));
    const report = await inspectCapture(files, location, job.dpr);
    await recordSupport(files, location, report.colors.tokens);
    const ink = [],
      tints = [];
    for (const dir of dirs) {
      const sample = await captionInk(dir, box, job.dpr);
      ink.push(sample.ink);
      tints.push(sample.tint);
    }
    const match = tints[0].every((v, i) => Math.abs(v - tints[1][i]) <= 1);
    const tint = match ? null : await reviewHintTint(job, slot, files, report, tints);
    if (tint)
      console.log("Reviewed metal frost tint", tint.key, "max channel delta", tint.maxChannelDelta);
    const webBox =
      job.surface === "electron"
        ? null
        : JSON.parse(await readFile(join(dirs[1], "hint-box.json"), "utf8"));
    const material = job.surface === "electron" || sameBackdrop(box, webBox);
    const column = await reviewHintColumn(job, slot, files, report, box, webBox);
    if (column)
      console.log("Reviewed fractional edge", column.key, "raw strict exit", column.strictExit);
    const rank = await reviewHintPalette(job, slot, files, location, report);
    const passed =
      material &&
      (match || tint !== null) &&
      (report.status === 0 || rank !== null || column !== null) &&
      ink.every((n) => n > 5 * job.dpr ** 2);
    if (rank)
      console.log(
        "Reviewed uidiff 009",
        rank.key,
        "released color exit",
        rank.originalExit,
        "corrected exit",
        rank.correctedExit,
      );
    const iou = report.perceptual.summary.fg_iou;
    hints.push({
      label,
      ink,
      tints,
      iou,
      passed,
      material,
      colorExit: report.colors.colorExit,
      strictExit: report.perceptualExit,
      ...(rank ? { rank } : {}),
      ...(column ? { column } : {}),
      ...(tint ? { tint } : {}),
    });
    if (!passed)
      console.error(
        "Rail hint",
        job.surface,
        job.theme,
        job.backend,
        label,
        ink,
        iou,
        material,
        tints,
        report.status,
      );
  }
  if (hints.length)
    console.log(
      "Rail hints",
      job.surface,
      job.theme,
      job.backend,
      hints.filter((h) => h.passed).length + "/" + hints.length,
    );
  return hints;
}
