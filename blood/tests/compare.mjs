import { sceneOptions } from "./scene-report.mjs";
import { strict as assert } from "node:assert";
import sharp from "sharp";
import { join } from "node:path";
import { inspectCapture, inspectRegions } from "./ui-diff.mjs";
import { writeFile } from "node:fs/promises";

sharp.concurrency(2);
sharp.cache(false);

// A modal's scrim can cover most of a light viewport. Require the
// indicated theme on the dialog itself, before comparing the entire PNG.
// Normal pages keep the original full-screen majority check.
export function assertCaptureTheme(
  data,
  { width, height },
  mode,
  label,
  dialogScale = 0,
  rightPanel = false,
  bottomSheet = false,
) {
  // A right drawer is 480 CSS px wide on desktop. Probe the actual
  // foreground surface at the stricter dialog threshold. The pixel diff
  // and semantic comparisons still cover the entire image.
  const center = rightPanel ? width - 240 * dialogScale : width / 2;
  const centerY = bottomSheet ? Math.max(height / 2, height - 160 * dialogScale) : height / 2;
  let bright = 0,
    sampled = 0;
  assert.equal(data.length, width * height * 3);
  assert.ok(mode === "light" || mode === "dark");
  for (let px = 0; px < data.length; px += 3 * (dialogScale ? 97 : 1021)) {
    if (dialogScale) {
      const x = (px / 3) % width,
        y = Math.floor(px / (3 * width));
      if (Math.abs(x - center) >= 120 * dialogScale || Math.abs(y - centerY) >= 60 * dialogScale)
        continue;
    }
    if (data[px] + data[px + 1] + data[px + 2] > 3 * 124) bright++;
    sampled++;
  }
  assert.ok(sampled > 0, "Empty theme probe");
  const message = label + " did not render " + mode;
  if (dialogScale) {
    assert.ok((mode === "light" ? bright : sampled - bright) >= 0.9 * sampled, message);
  } else {
    assert.equal(bright > sampled / 2, mode === "light", message);
  }
}

function metrics(left, right) {
  assert.equal(left.length, right.length);
  const delta = Buffer.alloc(left.length);
  let count = 0,
    absolute = 0;
  for (let i = 0; i < left.length; i += 3) {
    let max = 0;
    for (let channel = i; channel < i + 3; channel++) {
      const diff = Math.abs(left[channel] - right[channel]);
      max = Math.max(max, diff);
      absolute += diff;
      delta[channel] = Math.min(255, diff * 4);
    }
    if (max > 8) count++;
  }
  return { delta, changed: count / (left.length / 3), meanAbsolute: absolute / left.length };
}

function heading(width, name, subtitle) {
  return Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="' +
      width +
      '" height="100">' +
      '<rect width="100%" height="100%" fill="#15151c"/><text x="34" y="46" font-family="Helvetica, sans-serif" font-weight="bold" font-size="30" fill="#fafafa">' +
      name +
      "</text>" +
      '<text x="34" y="78" font-family="Helvetica, sans-serif" font-size="22" fill="#babac5">' +
      subtitle +
      "</text></svg>",
  );
}

// Keep each source at its real capture scale. Chromium can paint at 3×
// on phones while the native Retina capture and Electron use 2×.
export function webScale(width) {
  return width < 768 ? 3 : 2;
}

export async function sheet(dir, title, captures, mode, viewport) {
  const kind = viewport.width < 768 ? "mobile" : "desktop";
  const inputs = new Map();
  const result = {};
  const items = [];
  const differences = [];
  let totalWidth = 0,
    totalHeight = 0,
    deltaWidth = 0;
  const combine = (name, width, height, layers) =>
    sharp({
      create: { width, height: height + 100, channels: 3, background: "#15151c" },
    })
      .composite(layers)
      .png()
      .toFile(join(dir, name + ".png"));
  for (const c of captures) {
    const browser = c.label === "Blood Wasm" || c.label === "React PWA";
    const scale = browser ? webScale(viewport.width) : 2;
    const width = viewport.width * scale,
      height = viewport.height * scale;
    const raw = { width, height, channels: 3 };
    const input = await sharp(c.file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(input.info.width, width, c.label + " capture width");
    assert.equal(input.info.height, height, c.label + " capture height");
    const drawer = viewport.rightDrawer && viewport.width >= 768 && viewport.width < 1370;
    assertCaptureTheme(
      input.data,
      raw,
      mode,
      c.label,
      viewport.centeredDialog || drawer || viewport.bottomSheet ? scale : 0,
      drawer,
      viewport.bottomSheet,
    );
    const caption = c.label + (browser ? " · " + kind : "");
    const layer = (left) => [
      { input: heading(width, caption, title + " · " + scale + "×"), left, top: 0 },
      { input: input.data, raw, left, top: 100 },
    ];
    inputs.set(c.label, {
      data: input.data,
      layer,
      file: c.file,
      scene: c.scene,
      theme: c.theme,
      hints: c.hints,
    });
    totalHeight = Math.max(totalHeight, height);
    items.push(...layer(totalWidth));
    totalWidth += width;
    if (c.label === "Electron" || c.label === "React PWA") continue;
    const source = browser ? "React PWA" : "Electron";
    const reference = inputs.get(source);
    assert.ok(reference, "Missing matching reference " + source);
    const { delta, changed, meanAbsolute } = metrics(reference.data, input.data);
    const name = browser ? kind + "-pwa" : "electron-native";
    await combine(name, 2 * width, height, [...reference.layer(0), ...layer(width)]);
    differences.push(
      {
        input: heading(
          width,
          c.label + " vs " + source,
          "Absolute RGB difference ×4  ·  " + (changed * 100).toFixed(2) + "% over 8/255",
        ),
        left: deltaWidth,
        top: 0,
      },
      { input: delta, raw, left: deltaWidth, top: 100 },
    );
    deltaWidth += width;
    const { status, auditStatus, review, strict, colors, perceptual, perceptualExit } =
      await inspectCapture(
        [reference.file, c.file],
        join(dir, name),
        scale,
        reference.scene
          ? {
              ...sceneOptions(reference.scene, reference.theme ?? mode, viewport, name, source),
              hints: reference.hints,
            }
          : {},
      );
    const { summary } = strict;
    for (const entry of colors.map) console.log(name, entry);
    console.log(
      name,
      "exit=" + status,
      "render-tolerant",
      review.report.split("\n", 2).join(" "),
      "strict",
      strict.missingStatus,
      "strict-ui",
      perceptualExit,
      colors.report,
      "pixels",
      summary.active_diff_px,
    );
    if (auditStatus) process.exitCode = auditStatus;
    const panels = await inspectRegions([reference.file, c.file], join(dir, name), scale, summary);
    for (const { name: region, status: exit, summary: detail, colors: resolved } of panels) {
      console.log(
        name + "/" + region,
        "exit=" + exit,
        "pixels=" + detail.active_diff_px,
        resolved.report,
        detail.tree_findings.map((row) => row.kind + " " + JSON.stringify(row.name)).join(", "),
      );
      if (exit) process.exitCode = exit;
    }
    result[c.label] = {
      source,
      scale,
      changed,
      meanAbsolute,
      visualExit: status,
      auditExit: auditStatus,
      strictExit: strict.missingStatus,
      perceptual: {
        profile: perceptual.summary.profile,
        exit: perceptualExit,
        pixels: perceptual.summary.active_diff_px,
        comparable: perceptual.metadata.comparable,
      },
      tokenExit: colors.colorExit,
      contrastExit: colors.contrastExit,
      controlCount: colors.tokens.control_count,
      colorMap: colors.tokens.color_map,
      tokenCounts: colors.counts,
      triage: {
        profile: review.summary.profile,
        pixels: review.summary.active_diff_px,
        exit: review.missingStatus,
        comparable: review.metadata.comparable,
      },
      ...(panels.length
        ? {
            regions: Object.fromEntries(
              panels.map(
                ({ name: region, status: exit, rect, summary: detail, colors: resolved }) => [
                  region,
                  {
                    rect,
                    visualExit: exit,
                    changedPixels: detail.active_diff_px,
                    tokenExit: resolved.colorExit,
                    contrastExit: resolved.contrastExit,
                    colorMap: resolved.tokens.color_map,
                    tokenCounts: resolved.counts,
                  },
                ],
              ),
            ),
          }
        : {}),
      missingControls: summary.missing_ctrl_count,
      extraControls: summary.extra_ctrl_count,
    };
  }
  await combine("comparison", totalWidth, totalHeight, items);
  await combine("difference", deltaWidth, totalHeight, differences);
  await writeFile(join(dir, "metrics.json"), JSON.stringify(result, null, 2) + "\n");
  return result;
}
