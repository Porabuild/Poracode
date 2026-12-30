import { compareInk, replayFrame } from "./reviewed-frame.mjs";
import { strict as assert } from "node:assert";
import test from "node:test";
import reviewed from "./reviewed-swatches.json" with { type: "json" };
import reviewedTint from "./reviewed-hint-tint.json" with { type: "json" };
import {
  swatchSupport,
  matchRankReview,
  matchTintReview,
  reviewedVariants,
} from "./swatch-support.mjs";

await test("five-bit evidence distinguishes solid coverage, antialias edges, and a missing swatch", () => {
  const data = Buffer.alloc(5 * 5 * 4);
  const image = { data, info: { width: 5, height: 5, channels: 4 } };
  for (let i = 0; i < 25; i++) {
    data.set([100, 103, 109, 255], i * 4);
  }
  assert.deepEqual(swatchSupport(image, "#63656a"), {
    sampled: 25,
    members: 25,
    flat: 9,
    exact: 0,
    mean: [100, 103, 109],
  });
  assert.equal(swatchSupport(image, "#68656a").members, 0);
  for (let i = 0; i < 25; i += 2) data[i * 4 + 3] = 0;
  const scattered = swatchSupport(image, "#64676d");
  assert.equal(scattered.flat, 0);
  assert.equal(scattered.exact, 12);
  assert.equal(scattered.members, 12);
  assert.equal(scattered.sampled, 12);
});

await test("a reviewed palette ranking cannot absorb a missing control, pixel change, tool update or new color", () => {
  const key = Object.keys(reviewed.samples)[0];
  const entry = reviewed.samples[key];
  const hashes = { ...entry, patch: reviewed.patch };
  const scan = {
    status: 2,
    strict: { status: 0 },
    review: { status: 0 },
    perceptual: { status: 0, metadata: { sha256: reviewed.uidiff } },
    perceptualExit: 0,
    colors: {
      colorExit: 2,
      tokens: {
        status: "DIFF",
        control_count: entry.controlCount,
        control_findings: [],
        color_map: [],
        findings: entry.colors.map(([hex]) => ({ kind: "TOKEN_DRIFT", ref_hex: hex })),
      },
    },
  };
  assert.equal(matchRankReview(reviewed, key, scan, hashes).originalExit, 2);
  assert.equal(matchRankReview(reviewed, key + "-new", scan, hashes), null);
  for (const field of [
    "reference",
    "candidate",
    "referenceControlTree",
    "candidateControlTree",
    "tokens",
    "support",
    "patch",
  ])
    assert.equal(matchRankReview(reviewed, key, scan, { ...hashes, [field]: "changed" }), null);
  for (const mutate of [
    (s) => (s.perceptual.metadata.sha256 = "unknown"),
    (s) => (s.perceptualExit = 2),
    (s) => (s.review.status = 2),
    (s) => (s.strict.status = 2),
    (s) => s.colors.tokens.control_count--,
    (s) => s.colors.tokens.color_map.push({}),
    (s) => s.colors.tokens.control_findings.push({}),
    (s) => s.colors.tokens.findings.push({}),
    (s) => (s.colors.tokens.findings[0].kind = "BG_DRIFT"),
    (s) => (s.colors.tokens.findings[0].ref_hex = "#101010"),
  ]) {
    const copy = structuredClone(scan);
    mutate(copy);
    assert.equal(matchRankReview(reviewed, key, copy, hashes), null);
  }
  for (const [index, n] of [
    [2, 0],
    [3, 1],
    [4, 1],
  ]) {
    const altered = structuredClone(reviewed);
    altered.samples[key].colors[0][index] = n;
    assert.equal(matchRankReview(altered, key, scan, hashes), null);
  }
});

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
  const key = "desktop-pwa/dark/1280x800/webgpu/hints/new-thread";
  const png = new URL("./reviewed/new-thread.png", import.meta.url);
  const approved = reviewed.samples[key].candidate;
  assert.deepEqual(await replayFrame(key, approved, png), { candidate: approved, pixels: 0 });
  assert.equal(await replayFrame(key.replace("webgpu", "canvas"), approved, png), null);
  assert.equal(await replayFrame(key, "different", png), null);
});

await test("reviewed swatch alternates accept only exact reference/tokens/support triples", () => {
  const key = "electron/dark/1280x800/metal/hints/rail-terminal";
  const entry = reviewed.samples[key];
  const withAlt = {
    ...entry,
    alternates: [
      {
        reference: "1".repeat(64),
        tokens: "2".repeat(64),
        support: "3".repeat(64),
      },
    ],
  };
  const variants = reviewedVariants(withAlt);
  assert.equal(variants.length, 2);
  const scan = {
    status: 2,
    strict: { status: 0 },
    review: { status: 0 },
    perceptual: { status: 0, metadata: { sha256: reviewed.uidiff } },
    perceptualExit: 0,
    colors: {
      colorExit: 2,
      tokens: {
        status: "DIFF",
        control_count: entry.controlCount,
        control_findings: [],
        color_map: [],
        findings: entry.colors.map(([hex]) => ({ kind: "TOKEN_DRIFT", ref_hex: hex })),
      },
    },
  };
  const reviewedWithAlt = {
    ...reviewed,
    samples: { ...reviewed.samples, [key]: withAlt },
  };
  for (const variant of variants) {
    const matched = matchRankReview(reviewedWithAlt, key, scan, {
      ...variant,
      patch: reviewed.patch,
    });
    assert.ok(matched);
    assert.equal(Object.hasOwn(matched, "alternates"), false);
  }
  const [primary, alternate] = variants;
  assert.equal(
    matchRankReview(reviewedWithAlt, key, scan, {
      ...primary,
      tokens: alternate.tokens,
      patch: reviewed.patch,
    }),
    null,
  );
  assert.equal(
    matchRankReview(reviewedWithAlt, key, scan, {
      ...primary,
      support: alternate.support,
      patch: reviewed.patch,
    }),
    null,
  );
  const alteredCount = structuredClone(scan);
  alteredCount.colors.tokens.control_count--;
  assert.equal(
    matchRankReview(reviewedWithAlt, key, alteredCount, { ...alternate, patch: reviewed.patch }),
    null,
  );
  const alteredColors = structuredClone(reviewedWithAlt);
  alteredColors.samples[key].colors[0][0] = "#101010";
  assert.equal(
    matchRankReview(alteredColors, key, scan, { ...alternate, patch: reviewed.patch }),
    null,
  );
  assert.deepEqual(
    reviewedVariants({
      ...entry,
      alternates: [{ ...withAlt.alternates[0], candidate: "d".repeat(64) }],
    }),
    [],
  );
  assert.deepEqual(
    reviewedVariants({
      ...entry,
      alternates: [{ ...withAlt.alternates[0], tokens: "invalid" }],
    }),
    [],
  );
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
      metadata: { sha256: reviewedTint.uidiff },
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
    (r) => (r.perceptual.metadata.sha256 = "other"),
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
