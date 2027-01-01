import { strict as assert } from "node:assert";
import test from "node:test";
import {
  LIMITS,
  analyzeIdle,
  analyzeReduced,
  analyzeTransition,
  classify,
  exitCode,
  metrics,
  referenceDrift,
  summarize,
} from "./motion-check.mjs";

const FRAME_MS = 1000 / 60;

// A `uidiff motion` summary built from the changed pixel count of every frame.
function summary(diffs, over = {}) {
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
  assert.equal(exitCode(summarize([{ violations: [] }])), 0);
  const failed = summarize([{ violations: [{ kind: "no-op" }] }, { violations: [] }]);
  assert.deepEqual(failed, { checked: 2, failed: 1, byKind: { "no-op": 1 }, status: "fail" });
  assert.equal(exitCode(failed), 2);
  assert.equal(exitCode(summarize([])), 2);
});
