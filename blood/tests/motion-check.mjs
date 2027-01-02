// Pure motion rules over `uidiff motion` summaries, reduced-motion runs and idle
// probes. The live runner collects the numbers; nothing here needs a browser.

export const LIMITS = Object.freeze({
  // One captured frame per fake animation frame, which fires every 16 ms.
  fps: 62.5,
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
  // Under reduced motion, later redraws adding up to this share are motion.
  lateShare: 0.05,
  // Share of pixels allowed to differ between the two final frames.
  endStateDiff: 0.0005,
  // Two captures that differ in more than this before the trigger are not comparable.
  startStateDiff: 0.005,
  idleAnimationFrames: 2,
});

const violation = (kind, detail) => ({ kind, detail });
const percent = (share) => Math.round(share * 100) + "%";

// A missing or NaN number compares false against every limit, so it would pass.
function unmeasured(values) {
  const names = Object.keys(values).filter((name) => !Number.isFinite(values[name]));
  return names.length
    ? violation("invalid-metrics", "no usable value for: " + names.join(", "))
    : null;
}

function invalidSummary(summary) {
  const { total_frames, moving_frames, stutter_frames, teleport_count, duration_ms } = summary;
  const fps = summary.fps ?? LIMITS.fps;
  const values = {
    total_frames,
    moving_frames,
    stutter_frames,
    teleport_count,
    duration_ms,
    // Every duration divides by the rate.
    fps: fps > 0 ? fps : NaN,
  };
  for (const f of summary.frames) {
    if (!Number.isFinite(f.index)) values["frame index"] = f.index;
    if (!Number.isFinite(f.diff_px)) values["frame " + f.index + " diff_px"] = f.diff_px;
    if (f.mae !== undefined && !Number.isFinite(f.mae)) values["frame " + f.index + " mae"] = f.mae;
  }
  return unmeasured(values);
}

const totalOf = (frames, key) => frames.reduce((sum, f) => sum + (f[key] ?? 0), 0);

const spanMs = (summary, frames) =>
  frames.length
    ? ((frames.at(-1).index - frames[0].index + 1) * 1000) / (summary.fps ?? LIMITS.fps)
    : 0;

// uidiff's teleport flag follows the centroid of the whole foreground, which
// fades move too. The share of changed pixels says whether a jump mattered.
function shape(summary) {
  const total = totalOf(summary.frames, "diff_px");
  const totalMae = totalOf(summary.frames, "mae");
  // A fade too faint for uidiff's pixel threshold changes only the mean error.
  const fades = (f) => f.mae > 0 && f.mae >= totalMae * LIMITS.noiseShare;
  const changing = summary.frames.filter((f) => f.moving || f.diff_px > 0 || fades(f));
  const peak = summary.frames.reduce(
    (best, f) => (f.diff_px > (best?.diff_px ?? 0) ? f : best),
    null,
  );
  return {
    total,
    totalMae,
    fades,
    peakShare: total ? peak.diff_px / total : 0,
    peakFrame: peak?.index ?? -1,
    lastMovingFrame: changing.at(-1)?.index ?? -1,
    duration: spanMs(summary, changing),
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
    active_ms: Math.round(s.duration * 10) / 10,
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

function settlement(summary, { lastMovingFrame, duration }, violations) {
  const still = summary.total_frames - 1 - lastMovingFrame;
  if (lastMovingFrame >= 0 && still < LIMITS.settleFrames)
    violations.push(
      violation(
        "not-settled",
        "still changing at frame " + lastMovingFrame + " of " + summary.total_frames,
      ),
    );
  if (duration > LIMITS.maxDurationMs)
    violations.push(
      violation("too-long", Math.round(duration) + "ms exceeds " + LIMITS.maxDurationMs + "ms"),
    );
}

function liveness(summary, { changed, endState }, violations) {
  if (!summary.moving_frames || !changed)
    violations.push(violation("no-op", "the transition did not change the frame"));
  if (!endState) violations.push(violation("wrong-end-state", "the expected controls are missing"));
}

// `expected` is "animated" or "instant", matching how the React PWA presents the
// same change. `strictTeleports` gates every teleport uidiff reports in an
// animated one.
export function analyzeTransition(summary, { expected, changed, endState, strictTeleports }) {
  const invalid = invalidSummary(summary);
  if (invalid) return [invalid];
  const violations = [];
  liveness(summary, { changed, endState }, violations);
  const s = shape(summary);
  settlement(summary, s, violations);
  if (expected !== "animated" || !summary.moving_frames) return violations;
  if (s.peakShare >= LIMITS.snapShare)
    violations.push(
      violation(
        "teleport",
        "snaps: frame " + s.peakFrame + " carries " + percent(s.peakShare) + " of the change",
      ),
    );
  else if (strictTeleports && summary.teleport_count > 0)
    violations.push(violation("teleport", summary.teleport_count + " uidiff teleport frames"));
  else if (s.dominantTeleports.length)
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
function visibleMotion(summary, { total, fades }) {
  const frames = summary.frames.filter(
    (f) => (f.diff_px > 0 && f.diff_px >= total * LIMITS.noiseShare) || fades(f),
  );
  const first = frames[0] ?? summary.frames.find((f) => f.diff_px > 0 || f.mae > 0);
  return { frames: frames.length, duration: spanMs(summary, frames), start: first?.index ?? 0 };
}

// Share of the change that still arrives after it should have landed. Redraws too
// small to count one by one add up here.
function lateChange(summary, { total, totalMae }, start) {
  const late = summary.frames.filter((f) => f.index >= start + LIMITS.reducedMovingFrames);
  return Math.max(
    total ? totalOf(late, "diff_px") / total : 0,
    totalMae ? totalOf(late, "mae") / totalMae : 0,
  );
}

const differs = (a, b, i) =>
  Math.abs(a[i] - b[i]) > 8 ||
  Math.abs(a[i + 1] - b[i + 1]) > 8 ||
  Math.abs(a[i + 2] - b[i + 2]) > 8;

// Share of raw RGB pixels that differ between `a` and `b`, leaving out those that
// already differ between the two `before` buffers.
export function changedShare(a, b, before) {
  if (a.length !== b.length || before?.some((p) => p.length !== a.length)) return 1;
  let changed = 0;
  for (let i = 0; i < a.length; i += 3)
    if (differs(a, b, i) && !(before && differs(before[0], before[1], i))) changed++;
  return changed / (a.length / 3);
}

// Compares two captures of one transition. `endDiff` counts only what the
// transition itself made different, unless the captures started too far apart.
export function transitionDiff(starts, ends) {
  const startDiff = changedShare(...starts);
  const masked = startDiff <= LIMITS.startStateDiff ? starts : undefined;
  return { startDiff, endDiff: changedShare(...ends, masked) };
}

// Under prefers-reduced-motion the change lands at once and stays.
export function analyzeReduced(summary, { changed, endState, endDiff, startDiff }) {
  const invalid =
    invalidSummary(summary) ??
    unmeasured({
      ...(endDiff !== undefined && { endDiff }),
      ...(startDiff !== undefined && { startDiff }),
    });
  if (invalid) return [invalid];
  const violations = [];
  liveness(summary, { changed, endState }, violations);
  const s = shape(summary);
  settlement(summary, s, violations);
  const motion = visibleMotion(summary, s);
  const late = lateChange(summary, s, motion.start);
  if (
    motion.frames > LIMITS.reducedMovingFrames ||
    motion.duration > LIMITS.reducedDurationMs ||
    late >= LIMITS.lateShare
  )
    violations.push(
      violation(
        "reduced-motion-leak",
        motion.frames +
          " moving frames over " +
          Math.round(motion.duration) +
          "ms, " +
          percent(late) +
          " of the change late",
      ),
    );
  if (startDiff > LIMITS.startStateDiff)
    violations.push(
      violation(
        "reduced-motion-baseline",
        (startDiff * 100).toFixed(2) + "% of pixels differed before the transition",
      ),
    );
  if (endDiff > LIMITS.endStateDiff)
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
  const invalid = unmeasured({ animationFrames, draws, changedFrames });
  if (invalid) return [invalid];
  const violations = [];
  if (animationFrames > LIMITS.idleAnimationFrames)
    violations.push(
      violation("idle-churn", animationFrames + " animation frames requested while idle"),
    );
  else if (draws > 0)
    violations.push(violation("idle-churn", draws + " canvas or GPU submissions while idle"));
  if (changedFrames > 0)
    violations.push(violation("idle-repaint", changedFrames + " idle captures changed"));
  return violations;
}

// The declared expectation is only right while the reference still behaves so.
export function referenceDrift(expected, summary) {
  const actual = classify(summary);
  return actual === expected
    ? null
    : "expected " + expected + " motion, the reference is " + actual;
}
