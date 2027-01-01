import { strict as assert } from "node:assert";
import test from "node:test";
import {
  LIMITS,
  analyzeIdle,
  analyzeReduced,
  analyzeTransition,
  classify,
  metrics,
  referenceDrift,
  transitionDiff,
} from "./motion-check.mjs";
import { exitCode, restoreAfter, summarize } from "./live-rules.mjs";

const FRAME_MS = 1000 / LIMITS.fps;

// A `uidiff motion` summary built from the changed pixel count of every frame,
// and optionally its mean error.
function summary(diffs, over = {}, maes) {
  const moving = diffs.flatMap((d, i) => (d ? [i] : []));
  const first = moving[0] ?? -1;
  const last = moving.at(-1) ?? -1;
  const stutter = diffs.filter((d, i) => !d && i > first && i < last).length;
  return {
    total_frames: diffs.length,
    moving_frames: moving.length,
    stutter_frames: stutter,
    settle_frame: last + 1,
    start_delay_ms: Math.max(0, first) * FRAME_MS,
    duration_ms: moving.length ? (last - first + 1) * FRAME_MS : 0,
    teleport_count: 0,
    max_step_dist: 0,
    frames: diffs.map((d, index) => ({
      index,
      diff_px: d,
      ...(maes && { mae: maes[index] ?? 0 }),
      moving: d > 0,
      teleport: false,
      step_dist: 0,
    })),
    ...over,
  };
}

const still = (n) => Array(n).fill(0);
const smooth = [0, 0, ...Array(12).fill(500), ...still(20)];
const snap = [0, 0, 9000, ...still(20)];
const ok = { expected: "animated", changed: true, endState: true };
const kinds = (violations) => violations.map((v) => v.kind);

await test("a smooth settled transition passes", () => {
  assert.deepEqual(analyzeTransition(summary(smooth), ok), []);
  assert.equal(classify(summary(smooth)), "animated");
  assert.equal(metrics(summary(smooth)).peak_share, 0.083);
});

await test("an animated change delivered in one frame is a teleport", () => {
  assert.deepEqual(kinds(analyzeTransition(summary(snap), ok)), ["teleport"]);
  assert.equal(classify(summary(snap)), "instant");
  assert.deepEqual(analyzeTransition(summary(snap), { ...ok, expected: "instant" }), []);
});

await test("a uidiff teleport gates only when that frame carries most of the change", () => {
  const withTeleport = (diffs, at) => {
    const s = summary(diffs, { teleport_count: 1 });
    s.frames[at] = { ...s.frames[at], teleport: true, step_dist: 240 };
    return s;
  };
  const diffuse = withTeleport(smooth, 5);
  assert.deepEqual(analyzeTransition(diffuse, ok), []);
  assert.deepEqual(kinds(analyzeTransition(diffuse, { ...ok, strictTeleports: true })), [
    "teleport",
  ]);
  const jump = withTeleport([0, 0, 6000, 4000, ...still(20)], 2);
  assert.deepEqual(kinds(analyzeTransition(jump, ok)), ["teleport"]);
});

await test("held frames during motion are stutter", () => {
  const diffs = [0, 400, 400, 0, 0, 0, 400, 400, 400, ...still(20)];
  assert.deepEqual(kinds(analyzeTransition(summary(diffs), ok)), ["stutter"]);
  const brief = [0, 400, 400, 0, 400, 400, 400, ...still(20)];
  assert.deepEqual(analyzeTransition(summary(brief), ok), []);
});

await test("a loop that never settles and an unbounded duration fail", () => {
  const forever = [0, ...Array(70).fill(400)];
  assert.deepEqual(kinds(analyzeTransition(summary(forever), ok)), ["not-settled", "too-long"]);
});

await test("a transition that does nothing or lands wrong fails", () => {
  assert.deepEqual(kinds(analyzeTransition(summary(still(30)), { ...ok, changed: false })), [
    "no-op",
  ]);
  assert.deepEqual(kinds(analyzeTransition(summary(smooth), { ...ok, endState: false })), [
    "wrong-end-state",
  ]);
});

await test("reduced motion must land at once on the same result", () => {
  const done = { changed: true, endState: true, endDiff: 0 };
  assert.deepEqual(analyzeReduced(summary(snap), done), []);
  // A tiny redraw after the change has landed is not motion.
  assert.deepEqual(analyzeReduced(summary([0, 0, 50000, 0, 0, 200, ...still(20)]), done), []);
  assert.deepEqual(kinds(analyzeReduced(summary([0, 0, 50000, 0, 0, 5000, ...still(20)]), done)), [
    "reduced-motion-leak",
  ]);
  assert.deepEqual(kinds(analyzeReduced(summary(smooth), done)), ["reduced-motion-leak"]);
  assert.deepEqual(kinds(analyzeReduced(summary(snap), { ...done, endDiff: 0.2 })), [
    "reduced-motion-end-state",
  ]);
});

const landed = { changed: true, endState: true, endDiff: 0 };
const instant = { expected: "instant", changed: true, endState: true };
// A scrim fade that stays under uidiff's per-pixel threshold after it starts.
const scrim = [0, 0, 3.339, 0.63, 0.683, 0.674, 0.441, 0.547, 0.492, 0.296, 0.199, 0.365];

await test("a fade that only moves the mean error is a reduced-motion leak", () => {
  const diffs = [0, 0, 50255, 0, 160, 198, ...still(27)];
  const leak = summary(diffs, {}, scrim);
  assert.deepEqual(kinds(analyzeReduced(leak, landed)), ["reduced-motion-leak"]);
  const faint = summary([0, 0, 50255, ...still(30)], {}, [0, 0, 3.339, ...Array(9).fill(0.6)]);
  assert.deepEqual(kinds(analyzeReduced(faint, landed)), ["reduced-motion-leak"]);
});

await test("small trailing redraws add up to a reduced-motion leak", () => {
  // Each is under the noise floor, together they are a quarter of the change.
  const diffs = [0, 0, 76000, ...Array(30).fill(800), ...still(20)];
  assert.deepEqual(kinds(analyzeReduced(summary(diffs), landed)), ["reduced-motion-leak"]);
});

await test("one landing frame followed by faint noise is still instant", () => {
  const maes = [0, 0, 11.762, 0, 0, 0.009, 0.013, 0.014, 0.007, 0.001];
  const noisy = summary([0, 0, 196051, ...still(30)], {}, maes);
  assert.deepEqual(analyzeReduced(noisy, landed), []);
  assert.deepEqual(analyzeTransition(noisy, instant), []);
});

await test("a continuous faint fade neither settles nor stays bounded", () => {
  const diffs = [0, 0, 5000, ...still(68)];
  const fade = summary(diffs, {}, [0, 0, ...Array(69).fill(0.5)]);
  assert.deepEqual(kinds(analyzeTransition(fade, instant)), ["not-settled", "too-long"]);
});

await test("strict teleports spare instant changes and count a snap once", () => {
  const strict = { teleport_count: 1 };
  assert.deepEqual(
    analyzeTransition(summary(snap, strict), { ...instant, strictTeleports: true }),
    [],
  );
  assert.deepEqual(
    kinds(analyzeTransition(summary(snap, strict), { ...ok, strictTeleports: true })),
    ["teleport"],
  );
});

await test("a small end-state difference fails", () => {
  assert.deepEqual(kinds(analyzeReduced(summary(snap), { ...landed, endDiff: 0.002 })), [
    "reduced-motion-end-state",
  ]);
  assert.deepEqual(analyzeReduced(summary(snap), { ...landed, endDiff: 0.0001 }), []);
});

await test("a number that is not finite fails instead of passing every limit", () => {
  const invalid = ["invalid-metrics"];
  assert.deepEqual(kinds(analyzeReduced(summary(snap), { ...landed, endDiff: NaN })), invalid);
  assert.deepEqual(kinds(analyzeTransition(summary([0, NaN, ...still(20)]), ok)), invalid);
  assert.deepEqual(kinds(analyzeTransition(summary(smooth, { duration_ms: NaN }), ok)), invalid);
  assert.deepEqual(kinds(analyzeReduced(summary(snap, {}, [0, 0, NaN]), landed)), invalid);
  assert.deepEqual(kinds(analyzeReduced(summary(snap, { fps: NaN }), landed)), invalid);
  assert.deepEqual(
    kinds(analyzeIdle({ animationFrames: 0, draws: undefined, changedFrames: 0 })),
    invalid,
  );
});

await test("an unusable frame rate or frame index fails", () => {
  const invalid = ["invalid-metrics"];
  for (const fps of [0, -30])
    assert.deepEqual(kinds(analyzeReduced(summary(snap, { fps }), landed)), invalid);
  const unindexed = summary(snap);
  unindexed.frames[2] = { ...unindexed.frames[2], index: undefined };
  assert.deepEqual(kinds(analyzeTransition(unindexed, ok)), invalid);
});

// A grey RGB buffer of 1000 pixels with the listed ones painted black.
const pixels = (...black) => {
  const data = Buffer.alloc(3000, 200);
  for (const at of black) data.fill(0, at * 3, at * 3 + 3);
  return data;
};

await test("only what the transition changed counts as an end-state difference", () => {
  const starts = [pixels(), pixels(1)];
  assert.deepEqual(transitionDiff(starts, [pixels(), pixels(1)]), {
    startDiff: 0.001,
    endDiff: 0,
  });
  const drifted = transitionDiff(starts, [pixels(), pixels(1, 2)]);
  assert.deepEqual(drifted, { startDiff: 0.001, endDiff: 0.001 });
  assert.deepEqual(kinds(analyzeReduced(summary(snap), { ...landed, ...drifted })), [
    "reduced-motion-end-state",
  ]);
});

await test("captures that start too far apart are compared whole and reported", () => {
  const black = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  const apart = transitionDiff([pixels(), pixels(...black)], [pixels(), pixels(...black)]);
  assert.deepEqual(apart, { startDiff: 0.01, endDiff: 0.01 });
  assert.deepEqual(kinds(analyzeReduced(summary(snap), { ...landed, ...apart })), [
    "reduced-motion-baseline",
    "reduced-motion-end-state",
  ]);
  assert.deepEqual(kinds(analyzeReduced(summary(snap), { ...landed, startDiff: NaN })), [
    "invalid-metrics",
  ]);
});

await test("a failing cleanup surfaces only when the work before it succeeded", async () => {
  const crashed = () => Promise.reject(new Error("page crashed"));
  await restoreAfter(false, crashed);
  await assert.rejects(restoreAfter(true, crashed), /page crashed/u);
});

await test("painting without input is idle churn", () => {
  assert.deepEqual(analyzeIdle({ animationFrames: 0, draws: 0, changedFrames: 0 }), []);
  assert.deepEqual(kinds(analyzeIdle({ animationFrames: 72, draws: 900, changedFrames: 0 })), [
    "idle-churn",
  ]);
  assert.deepEqual(kinds(analyzeIdle({ animationFrames: 0, draws: 12, changedFrames: 0 })), [
    "idle-churn",
  ]);
  assert.deepEqual(kinds(analyzeIdle({ animationFrames: 0, draws: 0, changedFrames: 2 })), [
    "idle-repaint",
  ]);
});

await test("an expectation the reference no longer meets is reported", () => {
  assert.equal(referenceDrift("animated", summary(smooth)), null);
  assert.match(referenceDrift("animated", summary(snap)), /reference is instant/u);
});

await test("violations exit 2 and an empty run is not a pass", () => {
  assert.ok(LIMITS.snapShare > LIMITS.teleportShare);
  assert.equal(exitCode(summarize([[]])), 0);
  const failed = summarize([[{ kind: "no-op" }], []]);
  assert.deepEqual(failed, { checked: 2, failed: 1, byKind: { "no-op": 1 }, status: "fail" });
  assert.equal(exitCode(failed), 2);
  assert.equal(exitCode(summarize([])), 2);
});
