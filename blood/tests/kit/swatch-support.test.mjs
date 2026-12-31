import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { compareInk, replayFrame } from "./reviewed-frame.mjs";
import reviewedColumn from "./reviewed-hint-column.json" with { type: "json" };
import reviewedTint from "./reviewed-hint-tint.json" with { type: "json" };
import { matchTintReview } from "./swatch-support.mjs";

await test("only isolated single-step WebGPU noise can repeat a reviewed hint", async () => {
  const original = Buffer.alloc(4000, 124);
  const changed = Buffer.from(original);
  assert.equal(compareInk(original, changed), 0);
  changed[3998]++;
  assert.equal(compareInk(original, changed), 1);
  changed[3998]++;
  assert.equal(compareInk(original, changed), null);
  changed[3998]--;
  changed[8]++;
  assert.equal(compareInk(original, changed), null);
  changed[8]--;
  changed[3999]--;
  assert.equal(compareInk(original, changed), null);
  assert.equal(compareInk(original, changed.subarray(0, 3996)), null);
  const homeKey = "desktop-pwa/light/1280x800/webgpu/hints/rail-home";
  const homePng = new URL("./reviewed/home.png", import.meta.url);
  assert.deepEqual(await replayFrame(homeKey, reviewedColumn.candidate, homePng), {
    candidate: reviewedColumn.candidate,
    pixels: 0,
  });
  const key = "desktop-pwa/dark/1280x800/webgpu/hints/new-thread";
  const png = new URL("./reviewed/new-thread.png", import.meta.url);
  const approved = createHash("sha256")
    .update(await readFile(png))
    .digest("hex");
  assert.deepEqual(await replayFrame(key, approved, png), { candidate: approved, pixels: 0 });
  assert.equal(await replayFrame(key.replace("webgpu", "canvas"), approved, png), null);
  assert.equal(await replayFrame(key, "different", png), null);
});

await test("reviewed light metal frost tint is strictly bound to exact hashes, zero errors, and delta=2", () => {
  const key = Object.keys(reviewedTint.samples)[0];
  const entry = reviewedTint.samples[key];
  const hashes = {
    reference: entry.reference,
    candidate: entry.candidate,
    referenceControlTree: entry.referenceControlTree,
    candidateControlTree: entry.candidateControlTree,
  };
  const report = {
    status: 0,
    strict: { status: 0 },
    review: { status: 0 },
    perceptual: {
      status: 0,
      metadata: { uidiff: reviewedTint.uidiff },
      summary: { fg_iou: 0.996 },
    },
    perceptualExit: 0,
    colors: { colorExit: 0 },
  };
  assert.deepEqual(matchTintReview(reviewedTint, key, report, entry.tints, hashes), entry);
  assert.equal(matchTintReview(reviewedTint, key + "-other", report, entry.tints, hashes), null);
  for (const field of ["reference", "candidate", "referenceControlTree", "candidateControlTree"]) {
    assert.equal(
      matchTintReview(reviewedTint, key, report, entry.tints, { ...hashes, [field]: "changed" }),
      null,
    );
  }
  for (const mutate of [
    (r) => (r.status = 2),
    (r) => (r.strict.status = 2),
    (r) => (r.colors.colorExit = 2),
    (r) => (r.perceptual.metadata.uidiff = "other"),
    (r) => (r.perceptual.summary.fg_iou = 0.994),
  ]) {
    const copy = structuredClone(report);
    mutate(copy);
    assert.equal(matchTintReview(reviewedTint, key, copy, entry.tints, hashes), null);
  }
  assert.equal(
    matchTintReview(
      reviewedTint,
      key,
      report,
      [
        [250, 250, 253],
        [251, 253, 253],
      ],
      hashes,
    ),
    null,
  );
});
