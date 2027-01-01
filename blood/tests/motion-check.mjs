// Pure motion rules over `uidiff motion` summaries, reduced-motion runs and idle
// probes. The live runner collects the numbers; nothing here needs a browser.

export const LIMITS = Object.freeze({
  fps: 60,
  maxJump: 15,
  maxStutterFrames: 2,
  maxDurationMs: 800,
  // Trailing unchanged frames that prove a transition came to rest.
  settleFrames: 10,
  // One frame carrying this share of all changed pixels is a snap.
  snapShare: 0.8,
  // A uidiff teleport frame carrying this share moved most of the change.
  teleportShare: 0.5,
  reducedMovingFrames: 2,
  reducedDurationMs: 50,
  // A later redraw below this share of the change is not motion.
  noiseShare: 0.01,
  // Share of pixels allowed to differ between the two final frames.
  endStateDiff: 0.005,
  idleAnimationFrames: 2,
});

const violation = (kind, detail) => ({ kind, detail });

// uidiff's teleport flag follows the centroid of the whole foreground, which
// fades move too. The share of changed pixels says whether a jump mattered.
export function shape(summary) {
  const moving = summary.frames.filter((f) => f.diff_px > 0);
  const total = moving.reduce((sum, f) => sum + f.diff_px, 0);
  const peak = moving.reduce((best, f) => (f.diff_px > (best?.diff_px ?? 0) ? f : best), null);
  const last = summary.frames.findLast((f) => f.moving || f.diff_px > 0);
  return {
    total,
    peakShare: total ? peak.diff_px / total : 0,
    peakFrame: peak?.index ?? -1,
    lastMovingFrame: last?.index ?? -1,
    dominantTeleports: summary.frames.filter(
      (f) => f.teleport && total && f.diff_px / total >= LIMITS.teleportShare,
    ),
  };
}

export function metrics(summary) {
  const s = shape(summary);
  return {
    total_frames: summary.total_frames,
    duration_ms: Math.round(summary.duration_ms * 10) / 10,
    start_delay_ms: Math.round(summary.start_delay_ms * 10) / 10,
    moving_frames: summary.moving_frames,
    stutter_frames: summary.stutter_frames,
    settle_frame: summary.settle_frame,
    teleport_count: summary.teleport_count,
    max_step_dist: Math.round(summary.max_step_dist * 10) / 10,
    changed_px: s.total,
    peak_share: Math.round(s.peakShare * 1000) / 1000,
  };
}

// What the frames themselves show, independent of any expectation.
export function classify(summary) {
  if (!summary.moving_frames) return "none";
  return shape(summary).peakShare >= LIMITS.snapShare ? "instant" : "animated";
}

function settlement(summary, violations) {
  const s = shape(summary);
  const still = summary.total_frames - 1 - s.lastMovingFrame;
  if (s.lastMovingFrame >= 0 && still < LIMITS.settleFrames)
    violations.push(
      violation(
        "not-settled",
        "still changing at frame " + s.lastMovingFrame + " of " + summary.total_frames,
      ),
    );
  if (summary.duration_ms > LIMITS.maxDurationMs)
    violations.push(
      violation(
        "too-long",
        Math.round(summary.duration_ms) + "ms exceeds " + LIMITS.maxDurationMs + "ms",
      ),
    );
}

function liveness(summary, { changed, endState }, violations) {
  if (!summary.moving_frames || !changed)
    violations.push(violation("no-op", "the transition did not change the frame"));
  if (!endState) violations.push(violation("wrong-end-state", "the expected controls are missing"));
}

// `expected` is "animated" or "instant", matching how the React PWA presents the
// same change. `strictTeleports` gates every teleport uidiff reports.
export function analyzeTransition(summary, { expected, changed, endState, strictTeleports }) {
  const violations = [];
  liveness(summary, { changed, endState }, violations);
  settlement(summary, violations);
  const s = shape(summary);
  if (strictTeleports && summary.teleport_count > 0)
    violations.push(violation("teleport", summary.teleport_count + " uidiff teleport frames"));
  if (expected !== "animated" || !summary.moving_frames) return violations;
  const percent = (share) => Math.round(share * 100) + "%";
  if (s.peakShare >= LIMITS.snapShare)
    violations.push(
      violation(
        "teleport",
        "snaps: frame " + s.peakFrame + " carries " + percent(s.peakShare) + " of the change",
      ),
    );
  else if (!strictTeleports && s.dominantTeleports.length)
    violations.push(
      violation(
        "teleport",
        "frame " +
          s.dominantTeleports[0].index +
          " jumps " +
          Math.round(s.dominantTeleports[0].step_dist) +
          "px with most of the change",
      ),
    );
  if (summary.stutter_frames > LIMITS.maxStutterFrames)
    violations.push(
      violation(
        "stutter",
        summary.stutter_frames + " held frames during motion, limit " + LIMITS.maxStutterFrames,
      ),
    );
  return violations;
}

// Frames that carry a visible part of the change, and the time they span.
export function visibleMotion(summary) {
  const { total } = shape(summary);
  const frames = summary.frames.filter(
    (f) => f.diff_px > 0 && f.diff_px >= total * LIMITS.noiseShare,
  );
  const span = frames.length ? frames.at(-1).index - frames[0].index + 1 : 0;
  return { frames: frames.length, duration: (span * 1000) / LIMITS.fps };
}

// Under prefers-reduced-motion the change lands at once and stays.
export function analyzeReduced(summary, { changed, endState, endDiff }) {
  const violations = [];
  liveness(summary, { changed, endState }, violations);
  settlement(summary, violations);
  const motion = visibleMotion(summary);
  if (motion.frames > LIMITS.reducedMovingFrames || motion.duration > LIMITS.reducedDurationMs)
    violations.push(
      violation(
        "reduced-motion-leak",
        motion.frames +
          " moving frames over " +
          Math.round(motion.duration) +
          "ms with reduced motion",
      ),
    );
  if (endDiff !== undefined && endDiff > LIMITS.endStateDiff)
    violations.push(
      violation(
        "reduced-motion-end-state",
        (endDiff * 100).toFixed(2) + "% of pixels differ from the full-motion result",
      ),
    );
  return violations;
}

// With no input nothing may keep painting.
export function analyzeIdle({ animationFrames, draws, changedFrames }) {
  const violations = [];
  if (animationFrames > LIMITS.idleAnimationFrames)
    violations.push(
      violation("idle-churn", animationFrames + " animation frames requested while idle"),
    );
  if (changedFrames > 0)
    violations.push(violation("idle-repaint", changedFrames + " idle captures changed"));
  if (draws > 0 && animationFrames <= LIMITS.idleAnimationFrames)
    violations.push(violation("idle-churn", draws + " canvas or GPU submissions while idle"));
  return violations;
}

// The declared expectation is only right while the reference still behaves so.
export function referenceDrift(expected, summary) {
  const actual = classify(summary);
  return actual === expected
    ? null
    : "expected " + expected + " motion, the reference is " + actual;
}

export function summarize(entries) {
  const byKind = {};
  let failed = 0;
  for (const entry of entries) {
    if (entry.violations.length) failed++;
    for (const v of entry.violations) byKind[v.kind] = (byKind[v.kind] ?? 0) + 1;
  }
  return {
    checked: entries.length,
    failed,
    byKind,
    status: failed ? "fail" : entries.length ? "pass" : "empty",
  };
}

export const exitCode = (summary) => (summary.status === "pass" ? 0 : 2);
