import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { sheet, webScale } from "./compare.mjs";
import { contactSheet } from "./contact-sheet.mjs";
import { compare as compareKit } from "./kit/compare.mjs";
import {
  inspectStates,
  inspectCapture,
  inspectColors,
  inspectPair,
  inspectRegions,
} from "./ui-diff.mjs";

sharp.concurrency(1);

function fixture(w, h) {
  const data = Buffer.alloc(w * h * 3);
  return {
    paint(x, y, width, height, rgb) {
      for (let j = 0; j < height; j++)
        for (let i = 0; i < width; i++) {
          const offset = ((j + y) * w + i + x) * 3;
          data.writeUIntBE(rgb, offset, 3);
        }
    },
    circle(cx, cy, radius, bg, shadow, rim, fill) {
      this.paint(0, 0, w, h, bg);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const d = Math.hypot(x - cx, y - cy);
          let col = null;
          if (d <= radius - 3) col = fill;
          else if (d <= radius) col = rim;
          else if (d <= radius + 6) col = shadow;
          if (col !== null) data.writeUIntBE(col, (y * w + x) * 3, 3);
        }
    },
    save(file) {
      return sharp(data, { raw: { width: w, height: h, channels: 3 } })
        .png()
        .toFile(file);
    },
  };
}

async function pair(t, width = 380, height = 160) {
  const root = new URL("../../tmp/blood/", import.meta.url);
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(new URL("diff-", root));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ref = fixture(width, height),
    after = fixture(width, height);
  const check = async (left = [], right = [], scale = 1) => {
    const files = [join(dir, "ref.png"), join(dir, "after.png")];
    await ref.save(files[0]);
    await after.save(files[1]);
    for (const [i, tree] of [left, right].entries())
      await writeFile(files[i].replace(/\.png$/u, ".json"), JSON.stringify(tree));
    for (const file of files) await writeFile(file.replace(/\.png$/u, ".layout.json"), "[]");
    return inspectPair(files, join(dir, "out"), scale);
  };
  return {
    ref,
    after,
    check,
    dir: join(dir, "out"),
    files: [join(dir, "ref.png"), join(dir, "after.png")],
  };
}

await test("native visual gate retains the strict masks, shift, box extent, noise floor and artifacts", async (t) => {
  const { ref, after, check, dir } = await pair(t);
  ref.paint(20, 32, 10, 10, 0xff0000);
  after.paint(90, 32, 30, 10, 0x008000);
  ref.paint(160, 32, 50, 10, 0xffffff);
  after.paint(160, 35, 50, 10, 0xffffff);
  ref.paint(280, 10, 11, 1, 0xffffff);
  ref.paint(300, 70, 16, 11, 0x080808);
  const { summary: s, status } = await check();
  assert.equal(status, 2);
  assert.equal(s.active_diff_px, 711);
  assert.equal(s.aa_suppressed_px, 0);
  assert.equal(s.boxes.length, 3);
  const [missing, extra, moved] = s.boxes;
  assert.equal(missing.kind, "MISSING");
  assert.deepEqual([missing.ref_px, missing.after_px], [100, 0]);
  assert.equal(extra.kind, "EXTRA");
  assert.deepEqual([extra.ref_px, extra.after_px], [0, 300]);
  assert.deepEqual([moved.x, moved.y, moved.w, moved.h], [160, 32, 50, 13]);
  assert.equal(moved.dy, 3);
  assert.ok(Math.abs(moved.iou - 7 / 13) < 0.0001);
  assert.ok(Math.abs(moved.fg_mae - (255 * 6) / 13) < 0.001);
  const output = await readdir(dir);
  assert.ok(
    ["boxes.png", "boxes.txt", "crops.png", "summary.json"].every((f) => output.includes(f)),
  );
  const boxes = await sharp(join(dir, "boxes.png")).metadata();
  assert.ok(boxes.width >= 760 && boxes.height >= 160);
  const tiles = await sharp(join(dir, "crops.png")).metadata();
  assert.ok(tiles.width >= 300 && tiles.height >= 86);
});

await test("dilation clips to the image and keeps distinct clusters more than 16 pixels apart", async (t) => {
  const { ref, check } = await pair(t, 128, 40);
  for (const x of [0, 20, 41, 124]) ref.paint(x, 1, 4, 5, 0xffffff);
  const { summary: s } = await check();
  assert.deepEqual(
    s.boxes.map((b) => [b.x, b.y, b.w, b.h, b.diff_px]).sort((a, b) => a[0] - b[0]),
    [
      [0, 1, 24, 5, 40],
      [41, 1, 4, 5, 20],
      [124, 1, 4, 5, 20],
    ],
  );
});

await test("DPR maps controls to visual boxes and a reference change invalidates prior deltas", async (t) => {
  const { ref, after, check } = await pair(t);
  const tree = [{ role: "button", label: "Save", x: 75, y: 10, w: 15, h: 20 }];
  ref.paint(152, 25, 15, 18, 0xff0000);
  const before = await check(tree, tree, 2);
  assert.deepEqual(before.summary.boxes[0].controls_ref, ["Save"]);
  assert.deepEqual(before.summary.boxes[0].controls_after, ["Save"]);
  after.paint(152, 25, 15, 18, 0xff0000);
  const fixed = await check(tree, tree, 2);
  assert.equal(fixed.status, 0);
  assert.equal(fixed.summary.trend.comparable, true);
  assert.match(fixed.report, /pixels=0\(-270\)/u);
  assert.match(fixed.report, /MISSING=0\(-1\)/u);
  ref.paint(0, 0, 45, 20, 0xff0000);
  assert.equal((await check(tree, tree, 2)).summary.trend.comparable, false);
});

await test("duplicate names consume the closest exact matches before reporting text changes", async (t) => {
  const { check } = await pair(t);
  const row = (label, text = "", x = 0) => ({ role: "button", label, text, x, y: 0, w: 24, h: 24 });
  const before = [
    row("Pin", "one"),
    row("Pin", "two", 70),
    row("Send"),
    row("Copy"),
    row("Copy", "", 75),
  ];
  const after = [row("Pin", "two"), row("Pin", "three", 50), row("Remove"), row("Copy", "", 70)];
  const { summary: s, status } = await check(before, { controls: after });
  assert.equal(status, 2);
  assert.equal(s.boxes.length, 0);
  assert.equal(s.missing_ctrl_count, 2);
  assert.equal(s.extra_ctrl_count, 1);
  assert.equal(s.text_mismatch_count, 1);
  const mismatch = s.tree_findings.find((r) => r.kind === "TEXT_MISMATCH");
  assert.deepEqual([mismatch.ref_text, mismatch.after_text], ["one", "three"]);
  const missing = s.tree_findings.filter((r) => r.kind === "MISSING_CONTROL");
  assert.ok(missing.some((r) => r.name === "Send"));
  assert.ok(missing.some((r) => r.name === "Copy" && r.x === 0));
  assert.ok(s.tree_findings.some((r) => r.kind === "EXTRA_CONTROL" && r.name === "Remove"));
});

await test("a dark camera overlay retains the light pairing scene's budget key", async (t) => {
  const { dir, files, check } = await pair(t, 360, 480);
  await check();
  const captures = ["React PWA", "Blood Wasm"].map((label, i) => ({
    label,
    file: files[i],
    scene: "pair-camera-blocked",
    theme: "light",
  }));
  await sheet(dir, "Camera blocked", captures, "dark", { width: 120, height: 160 });
  const report = JSON.parse(await readFile(join(dir, "mobile-pwa/geometry.json"), "utf8"));
  assert.equal(report.budget.key, "pair-camera-blocked/light/120x160/mobile-pwa");
});

await test("phone sheets preserve 3x PWA pixels and 2x desktop pixels without resampling", async (t) => {
  assert.equal(webScale(390), 3);
  assert.equal(webScale(767), 3);
  assert.equal(webScale(768), 2);
  assert.equal(webScale(1440), 2);
  const tmp = new URL("../../tmp/blood/", import.meta.url);
  await mkdir(tmp, { recursive: true });
  const dir = await mkdtemp(new URL("originals-", tmp));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const captures = [];
  const samples = new Map();
  for (const [label, name, scale] of [
    ["React PWA", "react", 3],
    ["Electron", "electron", 2],
    ["Blood Desktop", "desktop", 2],
    ["Blood Wasm", "wasm", 3],
  ]) {
    const file = join(dir, name + ".png");
    const source = fixture(390 * scale, 844 * scale);
    source.paint(17, 35, 3, 1, [81, 94, 255]);
    source.paint(390 * scale - 7, 844 * scale - 1, 7, 1, [220, 50, 70]);
    await source.save(file);
    await writeFile(join(dir, name + ".json"), "[]");
    captures.push({ label, file });
    samples.set(scale, await sharp(file).removeAlpha().raw().toBuffer());
  }
  const metrics = await sheet(dir, "Phone", captures, "dark", { width: 390, height: 844 });
  assert.equal(metrics["Blood Wasm"].scale, 3);
  assert.equal(metrics["Blood Desktop"].scale, 2);
  for (const [scale, name] of [
    [3, "mobile-pwa"],
    [2, "electron-native"],
  ]) {
    const image = join(dir, name + ".png");
    const { width, height } = await sharp(image).metadata();
    assert.equal(width, 2 * 390 * scale);
    assert.equal(height, 844 * scale + 100);
    for (const n of [0, 1]) {
      const raw = await sharp(image)
        .extract({ left: n * 390 * scale, top: 100, width: 390 * scale, height: 844 * scale })
        .removeAlpha()
        .raw()
        .toBuffer();
      assert.ok(samples.get(scale).equals(raw));
    }
  }
});

await test("a full-height change cannot bury the commit footer or replace the full-screen diff history", async (t) => {
  const { ref, after, files, dir, check } = await pair(t, 780, 1688);
  ref.paint(0, 0, 780, 1688, 0xebebef);
  after.paint(0, 0, 780, 1688, 0xf6f6f9);
  ref.paint(0, 1490, 748, 80, 0xdddddf);
  ref.paint(0, 1578, 748, 80, 0xd1d1d4);
  ref.paint(698, 1510, 16, 16, 0x222222);
  after.paint(98, 1474, 648, 96, 0xffffff);
  const title = { role: "button", label: "Unrelated", x: 12, y: 12, w: 32, h: 32 };
  const field = { role: "textbox", label: "Commit message", x: 0, y: 745, w: 374, h: 40 };
  const button = { role: "button", label: "Commit", x: 0, y: 789, w: 374, h: 40 };
  const generate = {
    role: "button",
    label: "Generate commit message",
    x: 346,
    y: 751,
    w: 24,
    h: 24,
  };
  const left = [title, field, generate, button];
  const right = [title, { ...field, x: 49, y: 737, w: 324, h: 48 }, { ...button, x: 49, w: 324 }];
  const first = await check(left, right, 2);
  assert.equal(first.status, 2);
  assert.equal(first.summary.boxes.length, 1);
  assert.equal(first.summary.boxes[0].h, 1688);
  const before = await readFile(join(dir, "summary.json"), "utf8");
  const [detail] = await inspectRegions(files, dir, 2, first.summary);
  assert.equal(detail.status, 2);
  assert.deepEqual(detail.rect, [0, 1442, 780, 246]);
  assert.equal(detail.summary.ref_h, 246);
  assert.equal(detail.summary.missing_ctrl_count, 1);
  const shifted = detail.summary.tree_findings.find((r) => r.name === field.label);
  assert.deepEqual([shifted.dx, shifted.dy, shifted.dw, shifted.dh], [49, -8, -50, 8]);
  const missing = detail.summary.tree_findings.find((r) => r.name === generate.label);
  assert.equal(missing.kind, "MISSING_CONTROL");
  assert.equal(missing.y, 30);
  assert.ok(detail.summary.boxes[0].controls_ref.includes(generate.label));
  assert.ok(!detail.summary.boxes[0].controls_ref.includes(title.label));
  assert.equal(await readFile(join(dir, "summary.json"), "utf8"), before);
  const next = await check(left, right, 2);
  const [again] = await inspectRegions(files, dir, 2, next.summary);
  assert.equal(again.summary.trend.comparable, true);
  assert.equal(next.summary.trend.comparable, true);
  const unrelated = await check([title], [title], 2);
  assert.deepEqual(await inspectRegions(files, dir, 2, unrelated.summary), []);
  assert.equal((await readdir(join(dir, "regions"))).includes("commit"), false);
  assert.equal(unrelated.summary.active_diff_px, first.summary.active_diff_px);
});

await test("review editor controls retain their own trend while the commit field is also present", async (t) => {
  const { ref, after, files, dir, check } = await pair(t, 780, 1688);
  const title = { role: "textbox", label: "Review comment", x: 19, y: 216, w: 344, h: 80 };
  const action = { role: "button", label: "Comment", x: 283, y: 309, w: 80, h: 44 };
  const commit = { role: "textbox", label: "Commit message", x: 8, y: 682, w: 374, h: 40 };
  const post = { role: "button", label: "Commit", x: 8, y: 726, w: 374, h: 44 };
  ref.paint(38, 432, 688, 160, 0xeeeeee);
  after.paint(38, 432, 688, 160, 0xeeeeee);
  ref.paint(566, 618, 160, 88, 0xcccccc);
  for (const image of [ref, after]) image.paint(16, 1364, 748, 80, 0xcccccc);
  for (const prior of [false, true]) {
    const full = await check([title, action, commit, post], [title, commit, post], 2);
    const results = await inspectRegions(files, dir, 2, full.summary);
    assert.deepEqual(
      results.map((r) => r.name),
      ["review-comment", "commit"],
    );
    const [review, footer] = results;
    assert.equal(review.status, 2);
    assert.equal(review.summary.missing_ctrl_count, 1);
    assert.equal(
      review.summary.tree_findings.find((r) => r.kind === "MISSING_CONTROL").name,
      "Comment",
    );
    assert.equal(footer.summary.missing_ctrl_count, 0);
    assert.equal(footer.status, 0);
    assert.ok(review.rect[1] + review.rect[3] < footer.rect[1]);
    if (prior) {
      assert.equal(review.summary.trend.comparable, true);
      assert.equal(footer.summary.trend.comparable, true);
    }
  }
});

await test("native analysis fingerprint labels cross-version trends and keeps unmodified previous summary", async (t) => {
  const { ref, check, dir } = await pair(t);
  ref.paint(26, 35, 20, 20, 0xffeeee);
  const first = await check([], [], 2);
  assert.equal(first.status, 2);
  assert.equal(first.metadata.comparable, false);
  assert.match(first.metadata.uidiff, /^\d+\.\d+\.\d+\/r\d+$/u);
  assert.match(first.summary.analysis.config_hash, /^[a-f0-9]{64}$/u);
  assert.match(first.summary.analysis.fingerprint_sha256, /^[a-f0-9]{64}$/u);
  const mutated = JSON.stringify({
    ...first.summary,
    analysis: { ...first.summary.analysis, uidiff_version: "1.0.9" },
  });
  await writeFile(join(dir, "summary.json"), mutated);
  const changed = await check([], [], 2);
  assert.equal(changed.status, 2);
  assert.equal(changed.metadata.comparable, false);
  assert.match(changed.summary.trend.reason, /uidiff version changed/u);
  assert.match(changed.report, /uidiff version changed/u);
  assert.equal(await readFile(join(dir, "previous/summary.json"), "utf8"), mutated);
  const stable = await check([], [], 2);
  assert.equal(stable.metadata.comparable, true);
  assert.equal(stable.summary.trend.comparable, true);
  assert.equal(stable.summary.trend.reason, "");
  assert.equal(stable.summary.missing_count, 1);
});

await test("native reports retain all numbered regions above the default two-hundred limit", async (t) => {
  const { ref, check } = await pair(t, 840, 336);
  for (let n = 0; n < 203; n++)
    ref.paint(8 + (n % 29) * 28, 10 + Math.floor(n / 29) * 44, 8, 8, 0xeeeeee);
  const { status, report, summary } = await check();
  assert.equal(status, 2);
  assert.equal(summary.missing_count, 203);
  assert.match(report, /#203\b/u);
  assert.ok(summary.boxes.every((b) => typeof b.fix_hint === "string" && b.fix_hint.length > 0));
});

await test("render-tolerant triage keeps native coordinates and cannot hide a low-contrast strict failure", async (t) => {
  const { ref, after, check, dir, files } = await pair(t, 480, 340);
  const tree = [{ role: "button", label: "Add", x: 104, y: 91, w: 36, h: 36 }];
  ref.paint(220, 192, 20, 20, 0x0b0b0b);
  await check(tree, tree, 2);
  const first = await inspectCapture(files, dir, 2);
  assert.equal(first.status, 2);
  assert.equal(first.strict.status, 2);
  assert.equal(first.review.status, 0);
  assert.equal(first.review.summary.profile, "render-tolerant");
  assert.equal(first.review.summary.align, "viewport");
  assert.equal(first.strict.summary.align, "viewport");
  assert.equal(first.review.summary.cropped_to_content, false);
  assert.equal(first.strict.summary.boxes[0].x, 220);
  assert.deepEqual(first.strict.summary.boxes[0].controls_ref, ["Add"]);
  assert.equal(first.review.metadata.comparable, false);
  assert.equal(first.strict.metadata.comparable, true);
  after.paint(220, 192, 20, 20, 0x0b0b0b);
  await after.save(files[1]);
  const next = await inspectCapture(files, dir, 2);
  assert.equal(next.status, 0);
  assert.equal(next.strict.metadata.comparable, true);
  assert.equal(next.review.metadata.comparable, true);
  const previous = async (name) =>
    JSON.parse(await readFile(join(dir, name, "previous/summary.json"), "utf8"));
  assert.equal((await previous("render-tolerant")).active_diff_px, 0);
  assert.equal((await previous("")).active_diff_px, 400);
});

await test("the uidiff 1.0.2 profile rename carries a prior report once and keeps coordinates in the viewport", async (t) => {
  const { ref, after, files, check, dir } = await pair(t, 420, 310);
  const control = { role: "button", label: "Add", x: 118, y: 105, w: 40, h: 32 };
  ref.paint(250, 220, 16, 16, 0xffffff);
  after.paint(290, 220, 16, 16, 0xffffff);
  await check([control], [], 2);
  const prior = await inspectPair(files, join(dir, "cross-backend"), 2, null, "render-tolerant");
  const marker = JSON.stringify({
    ...prior.summary,
    profile: "cross-backend",
    analysis: { ...prior.summary.analysis, profile: "cross-backend" },
  });
  await writeFile(join(dir, "cross-backend/summary.json"), marker);
  const get = () => readFile(join(dir, "render-tolerant/previous/summary.json"), "utf8");
  const first = await inspectCapture(files, dir, 2);
  assert.equal(first.status, 2);
  assert.equal(await get(), marker);
  assert.equal(first.review.summary.align, "viewport");
  assert.equal(first.review.summary.aligned_w, 420);
  assert.equal(first.review.summary.aligned_h, 310);
  assert.equal(first.review.summary.missing_ctrl_count, 1);
  assert.equal(first.review.summary.trend.comparable, true);
  assert.ok(first.review.summary.boxes.some((b) => b.controls_ref.includes("Add")));
  await inspectCapture(files, dir, 2);
  assert.equal(JSON.parse(await get()).profile, "render-tolerant");
  assert.equal(await readFile(join(dir, "cross-backend/summary.json"), "utf8"), marker);
});

await test("color-only changes fail the capture even when both missing gates are green", async (t) => {
  const { ref, after, files, dir, check } = await pair(t, 420, 210);
  ref.paint(0, 0, 420, 210, 0x0b0b11);
  after.paint(0, 0, 420, 210, 0x121217);
  await check();
  const result = await inspectCapture(files, dir, 2);
  assert.equal(result.strict.missingStatus, 0);
  assert.equal(result.review.missingStatus, 0);
  assert.equal(result.colors.counts.BG_DRIFT, 1);
  assert.equal(result.colors.status, 2);
  assert.equal(result.status, 2);
  assert.ok(result.colors.tokens.bg_oklab_de >= 2.5);
  for (const path of [dir, join(dir, "render-tolerant")]) {
    assert.deepEqual(
      JSON.parse(await readFile(join(path, "tokens.json"), "utf8")),
      result.colors.tokens,
    );
  }
  await ref.save(files[1]);
  const fixed = await inspectCapture(files, dir, 2);
  assert.equal(fixed.status, 0);
  assert.deepEqual(
    JSON.parse(await readFile(join(dir, "previous/tokens.json"), "utf8")),
    result.colors.tokens,
  );
  assert.equal(fixed.colors.tokens.bg_oklab_de, 0);
});

await test("paired token drift catches recolored glyphs and reports introduced vs inherited contrast in one pass", async (t) => {
  const { ref, after, check, files, dir } = await pair(t, 400, 200);
  ref.paint(100, 50, 80, 40, 0xffffff);
  after.paint(100, 50, 80, 40, 0x303030);
  const changed = await check();
  assert.equal(changed.missingStatus, 0);
  assert.equal(changed.status, 2);
  assert.equal(changed.colors.counts.TOKEN_DRIFT, 1);
  assert.equal(changed.colors.counts.CONTRAST_LOW, 1);
  assert.equal(changed.colors.tokens.contrast_status, "DIFF");
  assert.ok(
    changed.colors.tokens.contrast_findings.some(
      (row) => row.origin === "introduced" && row.wcag < 3 && Math.abs(row.apca_lc) < 45,
    ),
  );
  const introGate = await inspectColors(files, join(dir, "intro"), 1, null, "contrast-introduced");
  assert.equal(introGate.contrastExit, 2);
  await after.save(files[0]);
  const same = await inspectCapture(files, dir, 1);
  assert.equal(same.colors.counts.BG_DRIFT, 0);
  assert.equal(same.colors.counts.TOKEN_DRIFT, 0);
  assert.equal(same.colors.counts.CONTRAST_LOW, 1);
  assert.equal(same.colors.tokens.contrast_findings[0].origin, "inherited");
  assert.equal(same.status, 0);
  assert.equal(same.colors.contrastExit, 2);
  assert.equal(same.auditStatus, 2);
  const inheritedGate = await inspectColors(
    files,
    join(dir, "inherited"),
    1,
    null,
    "contrast-introduced",
  );
  assert.equal(inheritedGate.tokens.contrast_status, "DIFF");
  assert.equal(inheritedGate.tokens.contrast_findings[0].origin, "inherited");
});

await test("a focused crop audits a small control in viewport coordinates without clipping the tree in JS", async (t) => {
  const { ref, after, files, check, dir } = await pair(t, 1080, 720);
  const bounds = [80, 80, 64, 64];
  ref.paint(100, 100, 16, 16, 0xffffff);
  after.paint(100, 100, 16, 16, 0x991155);
  const tree = [{ role: "button", label: "Save", x: 48, y: 48, w: 12, h: 12 }];
  const full = await check(tree, tree, 2);
  assert.equal(full.summary.boxes[0].kind, "CHANGED");
  const focus = join(dir, "glyph");
  const control = await inspectColors(files, focus, 2, { rect: bounds });
  assert.equal(control.status, 2);
  assert.ok(control.counts.TOKEN_DRIFT > 0);
  assert.equal(control.tokens.control_count, 1);
  assert.equal(control.tokens.control_findings[0].name, "Save");
  assert.equal(control.tokens.control_findings[0].x, 8);
  assert.equal(control.tokens.control_findings[0].y, 8);
});

await test("a label repeated as DOM text matches an unnamed text slot while a genuinely different caption stays visible", async (t) => {
  const { check } = await pair(t);
  const control = { role: "button", label: "Connect", text: "Connect", x: 4, y: 4, w: 84, h: 38 };
  const same = await check([control], [{ ...control, text: "" }]);
  assert.equal(same.summary.text_mismatch_count, 0);
  assert.equal(same.summary.missing_ctrl_count, 0);
  const edited = await check([control], [{ ...control, text: "Disconnect" }]);
  assert.equal(edited.summary.text_mismatch_count, 1);
  const mismatch = edited.summary.tree_findings.find((r) => r.kind === "TEXT_MISMATCH");
  assert.deepEqual([mismatch.ref_text, mismatch.after_text], ["Connect", "Disconnect"]);
});

await test("two independently positioned controls keep the shared ink drift and their actual DPR in COLOR_MAP", async (t) => {
  const { ref, after, files, dir, check } = await pair(t, 480, 240);
  const old = [],
    next = [];
  for (const [index, name] of ["Show", "Hide"].entries()) {
    const x = 18 + 100 * index;
    old.push({ role: "button", label: name, text: name, x, y: 10, w: 68, h: 32 });
    next.push({ ...old.at(-1), y: 64 });
    for (let i = 0; i < 5; i++) {
      ref.paint(x * 2 + 30 + i * 12, 36, 6, 32, 0xffffff);
      after.paint(x * 2 + 30 + i * 12, 144, 6, 32, 0x959698);
    }
  }
  await check(old, next, 2);
  const current = await inspectCapture(files, dir, 2);
  assert.equal(current.colors.tokens.control_count, 2);
  assert.equal(current.colors.counts.CONTROL_FG_DRIFT, 2);
  assert.equal(current.controlColors.filter((f) => f.kind === "CONTROL_FG_DRIFT").length, 2);
  assert.equal(current.colors.colorExit, 2);
  assert.ok(
    current.colors.tokens.color_map.some((entry) => entry.channel === "fg" && entry.count === 2),
  );
  assert.match(await readFile(join(dir, "tokens.txt"), "utf8"), /COLOR_MAP fg .*controls=2/u);
  const report = JSON.parse(await readFile(join(dir, "tokens-summary.json"), "utf8"));
  assert.deepEqual(report.control_findings.map((row) => row.name).sort(), ["Hide", "Show"]);
  assert.equal(current.perceptual.summary.profile, "strict-ui");
  assert.equal(current.perceptual.summary.control_scale, 2);
  assert.equal(current.perceptualExit, 2);
  for (const profile of ["strict-ui", "render-tolerant"]) {
    assert.deepEqual(
      JSON.parse(await readFile(join(dir, profile, "tokens-summary.json"), "utf8")),
      report,
    );
    assert.ok((await readdir(join(dir, profile))).includes("boxes.png"));
  }
});

await test("native circular border sampling ignores exterior shadow changes and flags removed rims", async (t) => {
  const { ref, after, files, dir, check } = await pair(t, 240, 240);
  const tree = [{ role: "button", label: "Search", x: 18, y: 18, w: 44, h: 44 }];
  ref.circle(120, 120, 66, 0xf6f6f9, 0xd8d8dc, 0xc8c8ce, 0xfafafb);
  after.circle(120, 120, 66, 0xf6f6f9, 0xe8e8ec, 0xc8c8ce, 0xfafafb);
  await check(tree, tree, 3);
  const sameRim = await inspectColors(files, join(dir, "same-rim"), 3);
  assert.deepEqual(sameRim.tokens.control_findings, []);
  after.circle(120, 120, 66, 0xf6f6f9, 0xd8d8dc, 0xfafafb, 0xfafafb);
  await after.save(files[1]);
  const missingRim = await inspectColors(files, join(dir, "missing-rim"), 3);
  assert.equal(missingRim.colorExit, 2);
  assert.ok(
    missingRim.tokens.control_findings.some(
      (row) => row.kind === "CONTROL_BORDER_DRIFT" && row.name === "Search",
    ),
  );
});

await test("native palette bin support accepts shrunk swatches beyond the top-24 shortlist and flags missing ones", async (t) => {
  const { ref, after, files, dir, check } = await pair(t, 800, 800);
  const drawSwatches = (canvas, sqSize) => {
    canvas.paint(0, 0, 800, 800, 0x101010);
    for (let i = 0; i < 28; i++) {
      const col =
        (((i % 4) * 60 + 20) << 16) |
        (((Math.floor(i / 4) % 4) * 60 + 20) << 8) |
        (Math.floor(i / 16) * 120 + 20);
      canvas.paint((i % 7) * 100 + 10, Math.floor(i / 7) * 100 + 10, 40, 40, col);
    }
    if (sqSize > 0) canvas.paint(700, 700, sqSize, sqSize, 0x63656a);
  };
  drawSwatches(ref, 50);
  drawSwatches(after, 32);
  await check();
  const shrunk = await inspectColors(files, join(dir, "shrunk"), 2);
  assert.equal(shrunk.colorExit, 0);
  assert.deepEqual(shrunk.tokens.findings, []);
  drawSwatches(after, 0);
  await after.save(files[1]);
  const absent = await inspectColors(files, join(dir, "absent"), 2);
  assert.equal(absent.colorExit, 2);
  assert.ok(
    absent.tokens.findings.some((row) => row.kind === "TOKEN_DRIFT" && row.ref_hex === "#63656a"),
  );
});

await test("strict-ui perceptual comparison detects a dark tone difference below the eight-level RGB cutoff", async (t) => {
  const { ref, after, files, dir, check } = await pair(t, 400, 200);
  ref.paint(0, 0, 400, 200, 0x0b0b11);
  after.paint(0, 0, 400, 200, 0x0b0b11);
  after.paint(80, 40, 130, 80, 0x121217);
  await check();
  const current = await inspectCapture(files, dir, 1);
  assert.equal(current.strict.summary.active_diff_px, 0);
  assert.ok(current.perceptual.summary.active_diff_px >= 130 * 80);
  assert.equal(current.perceptualExit, 2);
  assert.equal(current.status, 2);
});

await test("interaction checks reject the mouse focus ring and keep all seven states observable", async (t) => {
  const { dir } = await pair(t, 180, 120);
  await mkdir(dir, { recursive: true });
  const files = {};
  for (const [name, ink] of Object.entries({
    rest: 0x555555,
    hover: 0x777777,
    pressed: 0x333333,
    focus: 0x555555,
    "click-after": 0x555555,
    "disabled-rest": 0x141414,
    "disabled-hover": 0x141414,
  })) {
    const image = fixture(180, 120);
    if (name === "focus") image.paint(39, 29, 102, 62, 0xffffff);
    image.paint(40, 30, 100, 60, ink);
    files[name] = join(dir, name + ".png");
    await image.save(files[name]);
  }
  const clean = await inspectStates(files, dir, 1, [40, 30, 100, 60]);
  assert.equal(clean.status, 0);
  assert.equal(clean.summary.passed, 7);
  const leak = await inspectStates(
    { ...files, "click-after": files.focus },
    dir,
    1,
    [40, 30, 100, 60],
  );
  assert.equal(leak.status, 2);
  assert.deepEqual(
    leak.summary.checks.filter((row) => row.status === "FAIL").map((row) => row.check),
    ["MOUSE_FOCUS_RING_LEAK"],
  );
});

await test("native --focus-inset rejects an inset focus wash after click while allowing a committed toggle fill", async (t) => {
  const { dir } = await pair(t, 180, 120);
  await mkdir(dir, { recursive: true });
  const files = {};
  for (const name of ["rest", "hover", "pressed", "focus", "disabled-rest", "disabled-hover"]) {
    const src = fixture(180, 120);
    const bg = name.startsWith("disabled")
      ? 0x202020
      : name === "hover"
        ? 0x363636
        : name === "pressed"
          ? 0x3e3e3e
          : 0x303030;
    src.paint(40, 30, 100, 60, bg);
    if (name === "focus") {
      src.paint(40, 30, 100, 60, 0xb0b0b0);
      src.paint(42, 32, 96, 56, bg);
    }
    const path = join(dir, name + ".png");
    await src.save(path);
    files[name] = path;
  }
  const toggled = fixture(180, 120);
  toggled.paint(40, 30, 100, 60, 0x2266cc);
  const toggledPath = join(dir, "toggled.png");
  await toggled.save(toggledPath);

  const rect = [40, 30, 100, 60];
  const leak = await inspectStates({ ...files, "click-after": files.focus }, dir, 2, rect, 4, 2);
  assert.equal(leak.status, 2);
  assert.equal(leak.summary.checks.find((c) => c.check === "HOVER_LIVENESS").status, "PASS");
  const leakCheck = leak.summary.checks.find((c) => c.check === "MOUSE_FOCUS_RING_LEAK");
  assert.equal(leakCheck.status, "FAIL");
  assert.ok(leakCheck.ring_px > 0);

  const clean = await inspectStates({ ...files, "click-after": files.rest }, dir, 2, rect, 4, 2);
  assert.equal(clean.status, 0);
  assert.equal(clean.summary.passed, 7);

  const toggleOk = await inspectStates(
    { ...files, "click-after": toggledPath },
    dir,
    2,
    rect,
    4,
    2,
  );
  assert.equal(toggleOk.status, 0);
  assert.equal(
    toggleOk.summary.checks.find((c) => c.check === "MOUSE_FOCUS_RING_LEAK").status,
    "PASS",
  );
});

await test("paired interaction catches a live but dim menu fill and compares each state", async (t) => {
  const { inspectPairedState } = await import("./ui-diff.mjs");
  const { ref, after, files, dir, check } = await pair(t);
  const target = { label: "Rename", role: "menuitem", x: 40, y: 20, w: 140, h: 28 };
  ref.paint(40, 20, 140, 28, 0x242429);
  after.paint(40, 20, 140, 28, 0x19191f);
  await check([target], [target]);
  for (const state of ["hover", "selected", "focus", "pressed"]) {
    const report = await inspectPairedState(files, join(dir, state), 1, state, [target, target]);
    assert.equal(report.status, 2);
    if (["hover", "selected"].includes(state)) {
      assert.equal(report.fill.after, "#19191f");
      assert.ok(report.fill.oklab_de > 2.5);
    }
  }
  await ref.save(files[1]);
  assert.equal(
    (await inspectPairedState(files, join(dir, "hover"), 1, "hover", [target, target])).status,
    0,
  );
});

await test("unchanged pixels cannot hide clipped geometry or a missing accessible name", async (t) => {
  const { files, dir, check } = await pair(t);
  const c = { role: "button", label: "Cancel", x: 40, y: 20, w: 70, h: 28 };
  await check([c, { ...c, label: "Add", x: 140 }], [{ ...c, h: 1.6 }]);
  const result = await inspectCapture(files, dir, 1);
  assert.equal(result.status, 2);
  assert.equal(result.geometry.missing, 1);
  assert.equal(result.geometry.clipped, 1);
  assert.equal(JSON.parse(await readFile(join(dir, "geometry.json"))).geometry.missing, 1);
});

await test("paired fill clips partial targets and returns a finding for an empty interior", async (t) => {
  const { compareFill } = await import("./state-fill.mjs");
  const { files, check } = await pair(t, 100, 60);
  await check();
  const rect = { x: -10, y: -10, w: 120, h: 80 };
  assert.equal((await compareFill(files, [rect, rect], 1)).status, 0);
  for (const off of [{ x: 110 }, { y: -100 }, { w: 0 }]) {
    assert.deepEqual(await compareFill(files, [rect, { ...rect, ...off }], 1), {
      status: 2,
      reason: "Empty visible fill",
      side: "blood",
    });
  }
});
await test("explicit hover and footer evidence works outside the gallery without sidecars", async (t) => {
  const { files, dir, check } = await pair(t);
  const target = { x: 20, y: 10, w: 30, h: 30, role: "button", label: "Add" };
  await check();
  const report = await inspectCapture(files, dir, 1, {
    hover: { targets: [target, target], label: "Add" },
    extraRefControls: [target],
  });
  assert.equal(report.fill.oklab_de, 0);
  assert.equal(report.geometry.missing, 1);
  assert.equal(report.status, 2);
});

await test("paired exceptions follow only the verified original gesture and a live Blood owner", async () => {
  const { referenceNoop } = await import("./kit/paired.mjs");
  const ref = { source: "ref", label: "Owner", status: 2, referenceIssue: "verified" };
  const blood = { source: "blood", label: "Owner", status: 0, passed: 7, failed: [] };
  for (const [code, state] of Object.entries({
    HOVER_LIVENESS: "hover",
    KEYBOARD_FOCUS_VISIBLE: "focus",
    PRESS_LIVENESS: "pressed",
    PRESS_DISTINCT_FROM_HOVER: "pressed",
  })) {
    const records = [{ ...ref, failed: [code] }, blood];
    assert.equal(referenceNoop(records, "Owner", state), "verified");
    assert.equal(referenceNoop(records, "Owner", "selected"), null);
    assert.equal(referenceNoop(records, "Other", state), null);
    assert.equal(referenceNoop([records[0], { ...blood, status: 2 }], "Owner", state), null);
    assert.equal(
      referenceNoop([{ ...records[0], referenceIssue: null }, blood], "Owner", state),
      null,
    );
  }
});

await test("an inert sidebar under a modal cannot create 926px of checkbox drift", async (t) => {
  const { files, dir, check } = await pair(t, 1280, 800);
  const c = { role: "checkbox", label: "Select all servers", x: 337, y: 290, w: 16, h: 16 };
  await check([c], [{ ...c, x: 333, y: 311 }]);
  const { geometry } = await inspectCapture(files, dir, 1, { hints: { edge: 350, outlines: [] } });
  assert.equal(geometry.maxDrift, 21);
});

await test("clean pristine frame is eligible without a baseline, but an empty hover fails closed", async (t) => {
  const { files, dir, check } = await pair(t);
  const target = { label: "Add", role: "button", x: 30, y: 20, w: 80, h: 32 };
  await check([target], [target]);
  const clean = await inspectCapture(files, dir, 1, {
    budgetKey: "fresh-scene/dark/380x160/electron-native",
    hints: { edge: 180 },
  });
  assert.equal(clean.status, 0);
  assert.deepEqual(clean.budget.failures, []);
  const hidden = await inspectCapture(files, dir, 1, {
    hover: { label: "Add", targets: [target, { ...target, x: 390 }] },
  });
  assert.equal(hidden.status, 2);
  assert.equal(hidden.fill.reason, "Empty visible fill");
});

await test("one-pixel light border, sidebar fill and type changes survive all the way to the scene budget", async (t) => {
  const { ref, after, check, files, dir } = await pair(t);
  const tree = [{ role: "button", label: "Sidebar", x: 20, y: 20, w: 140, h: 48 }];
  function draw(canvas, border, fill) {
    canvas.paint(0, 0, 380, 160, 0xffffff);
    canvas.paint(20, 20, 140, 48, border);
    canvas.paint(21, 21, 138, 46, fill);
    canvas.paint(40, 38, 66, 8, 0x181818);
  }
  for (const canvas of [ref, after]) draw(canvas, 0xd4d4d4, 0xfafafa);
  await check(tree, tree);
  const name = "test-typography-" + process.pid;
  const options = { budgetKey: name + "/light/380x160/desktop-pwa" };
  t.after(() =>
    rm(
      join(
        import.meta.dirname,
        "../../tmp/pr-shots/blood/sheets",
        name + "-light-380x160-desktop-pwa.png",
      ),
      { force: true },
    ),
  );
  const same = await inspectCapture(files, dir, 1, options);
  assert.deepEqual(same.controlColors, []);
  assert.equal(same.status, 0);
  const run = {
    text: "hello.txt",
    x: 40,
    y: 38,
    w: 66,
    h: 12,
    fontStyle: "italic",
    fontSize: 12,
    renderedFamily: "Geist",
    fontWeight: 500,
    letterSpacing: 0,
    lineHeight: 16,
    tabularNums: false,
  };
  for (const [i, file] of files.entries())
    await writeFile(
      file.replace(/\.png$/u, ".layout.json"),
      JSON.stringify([{ ...run, fontStyle: i ? "normal" : "italic" }]),
    );
  const typeOnly = await inspectCapture(files, dir, 1, options);
  assert.equal(typeOnly.pixelStatus, 0);
  assert.equal(typeOnly.status, 2);
  assert.equal(typeOnly.typography.findings[0].kind, "font_style");
  assert.ok(typeOnly.budget.failures.some((f) => f.includes("max_typography_findings")));
  const kit = await compareKit({
    dir,
    scene: "kit-surfaces",
    variant: "main",
    ref: files[0],
    after: files[1],
    width: 380,
    height: 160,
    dpr: 1,
    surface: "desktop-pwa",
    theme: "light",
    backend: "canvas",
    states: [],
  });
  assert.equal(kit.visualExit, 2);
  assert.equal(kit.typography.findings[0].kind, "font_style");
  assert.equal(kit.strictExit, 0);
  assert.equal(kit.colorExit, 0);
  draw(after, 0xbfbfbf, 0xeeeeee);
  await after.save(files[1]);
  await inspectCapture(files, dir, 1, options);
  const report = JSON.parse(await readFile(join(dir, "geometry.json")));
  for (const channel of ["BORDER", "BG"]) {
    assert.ok(
      report.controlColors.some(
        (row) => row.kind === "CONTROL_" + channel + "_DRIFT" && row.name === "Sidebar",
      ),
    );
    assert.ok(
      report.budget.failures.some((f) =>
        f.includes("max_control_" + channel.toLowerCase() + "_drifts"),
      ),
    );
  }
  assert.equal(report.status, 2);
});

await test("a faint light border halo and a text color change fail their own budget channels", async (t) => {
  const { ref, after, check, files, dir } = await pair(t);
  const tree = [{ role: "button", label: "Sidebar", x: 20, y: 20, w: 140, h: 48 }];
  function draw(canvas, border, ink) {
    canvas.paint(0, 0, 380, 160, 0xffffff);
    canvas.paint(20, 20, 140, 48, border);
    canvas.paint(21, 21, 138, 46, 0xfafafa);
    canvas.paint(40, 38, 66, 8, ink);
  }
  for (const canvas of [ref, after]) draw(canvas, 0xd4d4d4, 0x181818);
  await check(tree, tree);
  const name = "test-halo-" + process.pid;
  const options = { budgetKey: name + "/light/380x160/desktop-pwa" };
  const sheets = join(import.meta.dirname, "../../tmp/pr-shots/blood/sheets");
  t.after(() => rm(join(sheets, name + "-light-380x160-desktop-pwa.png"), { force: true }));
  for (const [border, ink, channel] of [
    [0xcacaca, 0x181818, "BORDER"],
    [0xd4d4d4, 0x2348a8, "FG"],
  ]) {
    draw(after, border, ink);
    await after.save(files[1]);
    const report = await inspectCapture(files, dir, 1, options);
    const drift = report.controlColors.find((row) => row.kind === "CONTROL_" + channel + "_DRIFT");
    assert.ok(drift, channel);
    if (channel === "BORDER")
      assert.ok(drift.oklab_de > 2.5 && drift.oklab_de < 3.5, String(drift.oklab_de));
    const ceiling = "max_control_" + channel.toLowerCase() + "_drifts";
    assert.ok(report.budget.failures.some((f) => f.includes(ceiling)));
    assert.equal(report.status, 2);
  }
});

await test("budgeted and live captures refuse missing typography evidence", async (t) => {
  const { check, files, dir } = await pair(t);
  await check();
  for (const file of files) await rm(file.replace(/\.png$/u, ".layout.json"));
  assert.equal((await inspectCapture(files, dir, 1)).typography, null);
  for (const options of [
    { budgetKey: "test-missing/light/380x160/desktop-pwa" },
    { requireTypography: true },
  ])
    await assert.rejects(inspectCapture(files, dir, 1, options), /recapture/u);
});

await test("the contact sheet escapes markup and grows for every verdict line", async (t) => {
  const { ref, after, check, files, dir } = await pair(t);
  for (const canvas of [ref, after]) canvas.paint(0, 0, 380, 160, 0xffffff);
  await check();
  const markup = '<tag & "q">';
  const geometry = [{ kind: "clipped", control: markup, visible: { w: 1, h: 1 } }];
  const rows = async (notes, callouts) => {
    const file = join(dir, "sheet.png");
    await contactSheet(
      file,
      [...files, files[0]],
      markup,
      geometry,
      notes,
      "Electron",
      0,
      callouts,
    );
    const { height } = await sharp(file).metadata();
    return (height - Math.round((660 * 160) / 380) - 120) / 30;
  };
  const notes = (count) => Array.from({ length: count }, (_, i) => markup + " " + i);
  // Twelve verdict lines stay whole, with the callout after them.
  assert.equal(await rows(notes(12), [markup]), 13);
  // Geometry fills what is left of ten lines and never displaces a callout.
  assert.equal(await rows(notes(9), [markup, markup]), 12);
  assert.equal(await rows(notes(2), []), 3);
});
