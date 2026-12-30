// The palette is ranked separately for each image. Keep the unranked
// support for a reported color alongside the raw CLI data for review.
import { strict as assert } from "node:assert";
import { readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import sharp from "sharp";
import { replayFrame } from "./reviewed-frame.mjs";

const bin = (pixels, at) =>
  ((pixels[at] >> 3) << 10) | ((pixels[at + 1] >> 3) << 5) | (pixels[at + 2] >> 3);

export function swatchSupport({ data, info }, hex) {
  assert.match(hex, /^#[a-f0-9]{6}$/iu);
  assert.equal(info.channels, 4);
  const target = Buffer.from(hex.slice(1), "hex");
  const key = bin(target, 0);
  const { width, height } = info;
  const stride = width * height > 4500000 ? 2 : 1;
  let sampled = 0,
    members = 0,
    exact = 0,
    flat = 0;
  const total = [0, 0, 0];
  const matches = (at) => data[at + 3] >= 128 && bin(data, at) === key;
  for (let y = 0; y < height; y += stride) {
    for (let x = 0; x < width; x += stride) {
      const offset = 4 * (y * width + x);
      if (data[offset + 3] < 128) continue;
      sampled++;
      if (bin(data, offset) !== key) continue;
      members++;
      if (
        x > 0 &&
        y > 0 &&
        x + 1 < width &&
        y + 1 < height &&
        matches(offset - 4) &&
        matches(offset + 4) &&
        matches(offset - 4 * width) &&
        matches(offset + 4 * width)
      )
        flat++;
      if (target.every((v, n) => v === data[offset + n])) exact++;
      for (let n = 0; n < 3; n++) total[n] += data[offset + n];
    }
  }
  const mean = members ? total.map((v) => Math.round(v / members)) : null;
  return { sampled, members, flat, exact, mean };
}

// UPSTREAM(uidiff/swatch-search): record the original five-bit bin independently of the CLI shortlist.
export async function recordSupport(files, dir, tokens) {
  const name = join(dir, "swatch-support.json");
  const colors = tokens.findings.filter((r) => r.kind === "TOKEN_DRIFT").map((r) => r.ref_hex);
  if (!colors.length) {
    await rm(name, { force: true });
    return;
  }
  const images = [];
  for (const path of files) {
    const bytes = await readFile(path);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const pixels = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    images.push({
      sha256,
      swatches: Object.fromEntries(colors.map((hex) => [hex, swatchSupport(pixels, hex)])),
    });
  }
  await writeFile(name, JSON.stringify(images, null, 2) + "\n");
}

export function reviewedVariants(entry) {
  if (!entry) return [];
  const { alternates, ...base } = entry;
  if (alternates === undefined) return [base];
  if (!Array.isArray(alternates)) return [];
  const valid = [];
  for (const alt of alternates) {
    if (!alt || typeof alt !== "object" || Array.isArray(alt)) return [];
    const keys = Object.keys(alt).sort();
    if (
      keys.length !== 3 ||
      keys[0] !== "reference" ||
      keys[1] !== "support" ||
      keys[2] !== "tokens"
    )
      return [];
    if (!keys.every((k) => typeof alt[k] === "string" && /^[a-f0-9]{64}$/u.test(alt[k]))) return [];
    valid.push({ ...base, ...alt });
  }
  return [base, ...valid];
}

// UPSTREAM(uidiff/swatch-search): require the exact reviewed capture pair and its independent full-histogram result.
// The installed CLI always runs first. No control, background, contrast,
// or geometry finding can be cleared here.
export function matchRankReview(review, key, report, hashes, replay = null) {
  const variants = reviewedVariants(review.samples[key]);
  const entry = variants.find(
    (variant) =>
      variant.reference === hashes.reference &&
      (replay || (variant.tokens === hashes.tokens && variant.support === hashes.support)),
  );
  const { tokens } = report.colors;
  if (
    !entry ||
    report.status !== 2 ||
    report.colors.colorExit !== 2 ||
    report.strict.status ||
    report.review.status ||
    report.perceptual.status ||
    report.perceptualExit ||
    report.perceptual.metadata.sha256 !== review.uidiff ||
    tokens.status !== "DIFF" ||
    tokens.control_findings.length ||
    tokens.color_map.length ||
    tokens.findings.length !== entry.colors.length ||
    !tokens.findings.length ||
    tokens.control_count !== entry.controlCount ||
    entry.correctedExit !== 0 ||
    entry.correctedFindings !== 0 ||
    review.patch !== hashes.patch
  )
    return null;
  for (const field of ["reference", "referenceControlTree", "candidateControlTree"])
    if (hashes[field] !== entry[field]) return null;
  if (replay) {
    if (
      replay.candidate !== hashes.candidate ||
      replay.candidate === entry.candidate ||
      replay.pixels < 0 ||
      replay.pixels > 4096 ||
      !Number.isInteger(replay.pixels)
    )
      return null;
  } else {
    for (const field of ["candidate", "tokens", "support"])
      if (hashes[field] !== entry[field]) return null;
  }
  for (const [i, finding] of tokens.findings.entries()) {
    const [hex, ref, after, flatRef, flatAfter] = entry.colors[i];
    if (
      finding.kind !== "TOKEN_DRIFT" ||
      finding.ref_hex !== hex ||
      flatRef ||
      flatAfter ||
      ref < 8 ||
      after < 8 ||
      after * 4 < ref
    )
      return null;
  }
  return {
    key,
    originalExit: 2,
    patch: review.patch,
    ...entry,
    ...(replay ? { replay: { ...replay, tokens: hashes.tokens, support: hashes.support } } : {}),
  };
}

async function digest(file) {
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

export async function reviewFramePalette(job, files, dir, report) {
  if (
    job.scene !== "kit-chrome" ||
    job.variant !== "main" ||
    job.surface !== "electron" ||
    job.theme !== "dark" ||
    job.backend !== "metal" ||
    job.dpr !== 2 ||
    job.width !== 1280 ||
    job.height !== 800 ||
    report.colors.colorExit !== 2
  )
    return null;
  const key = [job.surface, job.theme, "1280x800", job.backend].join("/");
  const review = JSON.parse(
    await readFile(new URL("./reviewed-swatches.json", import.meta.url), "utf8"),
  );
  if (!Object.hasOwn(review.samples, key)) return null;
  if (!report.colors.tokens.findings.some((f) => f.kind === "TOKEN_DRIFT")) return null;
  const hashes = {
    reference: await digest(files[0]),
    candidate: await digest(files[1]),
    referenceControlTree: await digest(files[0].replace(/\.png$/u, ".json")),
    candidateControlTree: await digest(files[1].replace(/\.png$/u, ".json")),
    tokens: await digest(join(dir, "tokens-summary.json")),
    support: await digest(join(dir, "swatch-support.json")),
    patch: await digest(new URL("../../upstream/uidiff/009-swatch-search.patch", import.meta.url)),
  };
  return matchRankReview(review, key, report, hashes);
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
    report.perceptual.metadata.sha256 !== manifest.uidiff ||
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

export async function reviewHintPalette(job, slot, files, dir, report) {
  if (
    job.scene !== "kit-chrome" ||
    job.variant !== "main" ||
    job.dpr !== 2 ||
    job.width !== 1280 ||
    job.height !== 800 ||
    report.colors.colorExit !== 2
  )
    return null;
  const key = [job.surface, job.theme, "1280x800", job.backend, "hints", slot].join("/");
  const review = JSON.parse(
    await readFile(new URL("./reviewed-swatches.json", import.meta.url), "utf8"),
  );
  if (!Object.hasOwn(review.samples, key)) return null;
  if (!report.colors.tokens.findings.some((f) => f.kind === "TOKEN_DRIFT")) return null;
  const hashes = {
    reference: await digest(files[0]),
    candidate: await digest(files[1]),
    referenceControlTree: await digest(files[0].replace(/\.png$/u, ".json")),
    candidateControlTree: await digest(files[1].replace(/\.png$/u, ".json")),
    tokens: await digest(join(dir, "tokens-summary.json")),
    support: await digest(join(dir, "swatch-support.json")),
    patch: await digest(new URL("../../upstream/uidiff/009-swatch-search.patch", import.meta.url)),
  };
  const variants = reviewedVariants(review.samples[key]);
  const entry = variants.find((v) => v.reference === hashes.reference) ?? variants[0];
  if (!entry) return null;
  const replay =
    hashes.candidate === entry.candidate ? null : await replayFrame(key, entry.candidate, files[1]);
  if (replay) {
    const support = JSON.parse(await readFile(join(dir, "swatch-support.json"), "utf8"));
    for (const [hex, a, b] of entry.colors) {
      const samples = support.map((item) => item.swatches[hex]);
      if (
        samples.length !== 2 ||
        samples[0]?.members !== a ||
        samples[1]?.members !== b ||
        samples.some((sample) => sample.flat !== 0 || sample.sampled !== 4096000)
      )
        return null;
    }
  }
  return matchRankReview(review, key, report, hashes, replay);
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
    column.uidiff !== report.perceptual.metadata.sha256 ||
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
