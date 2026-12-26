import { strict as assert } from "node:assert";
import sharp from "sharp";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeFile } from "node:fs/promises";

sharp.concurrency(2);
sharp.cache(false);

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

export async function sheet(dir, title, captures, mode) {
  const { width, height } = await sharp(captures[0].file).metadata();
  const raw = { width, height, channels: 3 };
  const references = new Map();
  const kind = width / 2 < 768 ? "mobile" : "desktop";
  const caption = (label) =>
    label === "Blood Wasm" || label === "React PWA" ? label + " · " + kind : label;
  const targets = ["Blood Desktop", "Blood Wasm"];
  const pairs = [];
  const items = [];
  const differences = [];
  const result = {};
  for (const [i, c] of captures.entries()) {
    const input = await sharp(c.file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(input.info.width, width);
    assert.equal(input.info.height, height);
    // Independent image-level guard also covers the native Metal capture.
    // A renderer stuck on the other appearance cannot publish a valid sheet.
    let bright = 0,
      sampled = 0;
    for (let px = 0; px < input.data.length; px += 3 * 1021) {
      if (input.data[px] + input.data[px + 1] + input.data[px + 2] > 3 * 124) bright++;
      sampled++;
    }
    assert.equal(bright > sampled / 2, mode === "light", c.label + " did not render " + mode);
    const left = i * width;
    items.push(
      { input: heading(width, caption(c.label), title), left, top: 0 },
      { input: input.data, raw, left, top: 100 },
    );
    if (c.label === "Electron" || c.label === "React PWA") {
      references.set(c.label, input.data);
      continue;
    }
    const source = c.label === "Blood Wasm" ? "React PWA" : "Electron";
    assert.ok(references.has(source), "Missing matching reference " + source);
    pairs.push([source, c.label]);
    const { delta, changed, meanAbsolute } = metrics(references.get(source), input.data);
    result[c.label] = { source, changed, meanAbsolute };
    const x = (pairs.length - 1) * width;
    differences.push(
      {
        input: heading(
          width,
          c.label + " vs " + source,
          "Absolute RGB difference ×4  ·  " + (changed * 100).toFixed(2) + "% over 8/255",
        ),
        left: x,
        top: 0,
      },
      { input: delta, raw, left: x, top: 100 },
    );
  }
  const combine = (name, n, layers) =>
    sharp({
      create: { width: n * width, height: height + 100, channels: 3, background: "#15151c" },
    })
      .composite(layers)
      .png()
      .toFile(join(dir, name + ".png"));
  for (const [source, target] of pairs) {
    const layers = [source, target].flatMap((label, n) => {
      const i = captures.findIndex((c) => c.label === label);
      return items.slice(i * 2, i * 2 + 2).map((item) => ({ ...item, left: n * width }));
    });
    const name = target === targets[0] ? "electron-native" : kind + "-pwa";
    await combine(name, 2, layers);
    const files = [source, target].map((label) => captures.find((c) => c.label === label).file);
    const trees =
      target === "Blood Wasm"
        ? ["--ref-tree", join(dir, "react.json"), "--after-tree", join(dir, "wasm.json")]
        : [];
    const report = execFileSync(
      "uv",
      [
        "run",
        "--no-project",
        "--with",
        "pillow",
        "python",
        fileURLToPath(new URL("../scripts/ui_diff.py", import.meta.url)),
        ...files,
        "--scale",
        "2",
        "--previous",
        join(dir, name, "summary.json"),
        "--out",
        join(dir, name),
        ...trees,
      ],
      { encoding: "utf8" },
    );
    await writeFile(join(dir, name, "boxes.txt"), report);
    console.log(name, report.split("\n", 1)[0]);
  }
  await combine("comparison", captures.length, items);
  await combine("difference", captures.length - references.size, differences);
  await writeFile(join(dir, "metrics.json"), JSON.stringify(result, null, 2) + "\n");
  return result;
}
