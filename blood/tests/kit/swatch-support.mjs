// Reviewed supplemental tooltip material findings (Blood Metal frost blur radius
// and the single fractional WebGPU edge column).
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { replayFrame } from "./reviewed-frame.mjs";

async function digest(file) {
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

// UPSTREAM(blood/metal-frost-radius): require the exact reviewed light Metal tooltip capture when Metal's fixed frost kernel differs by two green steps.
export function matchTintReview(manifest, key, report, tints, hashes) {
  const entry = manifest?.samples?.[key];
  if (
    !entry ||
    report.status !== 0 ||
    report.strict.status ||
    report.review.status ||
    report.perceptual.status ||
    report.perceptualExit ||
    report.colors.colorExit ||
    report.perceptual.metadata.uidiff !== manifest.uidiff ||
    report.perceptual.summary.fg_iou < 0.995 ||
    entry.key !== key ||
    entry.uidiff !== manifest.uidiff ||
    !Number.isInteger(entry.maxChannelDelta) ||
    entry.maxChannelDelta < 2 ||
    entry.maxChannelDelta > 2
  )
    return null;
  if (
    !Array.isArray(tints) ||
    tints.length !== 2 ||
    !Array.isArray(entry.tints) ||
    entry.tints.length !== 2
  )
    return null;
  const maxDelta = Math.max(...tints[0].map((v, i) => Math.abs(v - tints[1][i])));
  if (maxDelta !== entry.maxChannelDelta) return null;
  for (let side = 0; side < 2; side++) {
    for (let c = 0; c < 3; c++) {
      if (tints[side][c] !== entry.tints[side][c]) return null;
    }
  }
  for (const field of ["reference", "candidate", "referenceControlTree", "candidateControlTree"]) {
    if (hashes[field] !== entry[field]) return null;
  }
  return entry;
}

export async function reviewHintTint(job, slot, files, report, tints) {
  if (
    job.scene !== "kit-chrome" ||
    job.variant !== "main" ||
    job.surface !== "electron" ||
    job.theme !== "light" ||
    job.backend !== "metal" ||
    job.dpr !== 2 ||
    job.width !== 1280 ||
    job.height !== 800 ||
    report.status !== 0
  )
    return null;
  const key = [
    job.scene,
    job.variant,
    job.surface,
    job.theme,
    job.width + "x" + job.height,
    job.backend,
    "hints",
    slot,
  ].join("/");
  const manifest = JSON.parse(
    await readFile(new URL("./reviewed-hint-tint.json", import.meta.url), "utf8"),
  );
  if (!Object.hasOwn(manifest.samples, key)) return null;
  const hashes = {
    reference: await digest(files[0]),
    candidate: await digest(files[1]),
    referenceControlTree: await digest(files[0].replace(/\.png$/u, ".json")),
    candidateControlTree: await digest(files[1].replace(/\.png$/u, ".json")),
  };
  return matchTintReview(manifest, key, report, tints, hashes);
}

// A single confirmed fractional material edge in the extra dwell series.
// Preserve its raw strict failure and require the reviewed frame, exact
// panel bounds and an unchanged finding with no other structural defect.
export async function reviewHintColumn(job, slot, files, report, reference, candidate) {
  if (
    report.perceptualExit !== 2 ||
    report.perceptual.status !== 2 ||
    report.strict.status ||
    report.review.status ||
    report.colors.colorExit ||
    report.typography?.status ||
    report.geometry?.status ||
    job.dpr !== 2 ||
    !candidate
  )
    return null;
  const key = [
    job.scene,
    job.variant,
    job.surface,
    job.theme,
    job.width + "x" + job.height,
    job.backend,
    "hints",
    slot,
  ].join("/");
  const column = JSON.parse(
    await readFile(new URL("./reviewed-hint-column.json", import.meta.url), "utf8"),
  );
  const summary = report.perceptual.summary;
  if (
    key !== column.key ||
    column.uidiff !== report.perceptual.metadata.uidiff ||
    summary.profile !== column.profile ||
    summary.fg_iou < 0.996 ||
    summary.missing_count !== 1 ||
    summary.extra_count ||
    summary.shifted_count ||
    summary.bbox_shift_count ||
    summary.tree_findings.length
  )
    return null;
  const found = summary.boxes.filter((box) => box.kind === "MISSING");
  if (
    found.length !== 1 ||
    Object.entries(column.box).some(([name, value]) => found[0][name] !== value)
  )
    return null;
  for (const rect of [reference, candidate])
    if (["x", "y", "width", "height"].some((axis, i) => rect[axis] !== column.rect[i])) return null;
  for (const [pos, side] of ["reference", "candidate"].entries()) {
    if (
      (pos === 0 && (await digest(files[pos])) !== column[side]) ||
      (await digest(files[pos].replace(/\.png$/u, ".json"))) !== column[side + "ControlTree"]
    )
      return null;
  }
  if ((await digest(files[1])) === column.candidate) return column;
  const replay = await replayFrame(
    key.slice("kit-chrome/main/".length),
    column.candidate,
    files[1],
  );
  return replay ? { ...column, replay } : null;
}
