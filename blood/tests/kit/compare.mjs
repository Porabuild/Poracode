import { strict as assert } from "node:assert";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { createHash } from "node:crypto";
import edgeReview from "./reviewed-edge.json" with { type: "json" };
import { publishChromeSheets } from "./details.mjs";
import { inspectMobileChrome } from "./circle-ink.mjs";
import { inspectIconInk } from "./icon-ink.mjs";
import { inspectCapture } from "../ui-diff.mjs";
import { inspectRailHints } from "./rail-hints.mjs";
import { recordSupport, reviewFramePalette } from "./swatch-support.mjs";

async function preserve(source, dest) {
  try {
    await copyFile(source, dest, constants.COPYFILE_EXCL);
    return false;
  } catch (error) {
    if (error.code === "EEXIST") return true;
    throw error;
  }
}

function title(width, name, subtitle) {
  return Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="' +
      width +
      '" height="120">' +
      '<g fill="white" font-family="Helvetica, sans-serif"><text x="32" y="52" font-weight="bold" font-size="32">' +
      name +
      '</text><text x="32" y="93" fill="lightgray" font-size="25">' +
      subtitle +
      "</text></g></svg>",
  );
}

// UIDiff's quantized palette intentionally ignores low-coverage colors.
// For the identity chart, independently sample the middle of every CSS
// swatch and require the actual composited bytes to agree within one step.
async function swatches(job) {
  const tiles = JSON.parse(await readFile(join(job.dir, "swatches.json"), "utf8"));
  assert.equal(tiles.length, 36);
  assert.equal(new Set(tiles.map((t) => t.name)).size, 36);
  const bytes = [];
  for (const image of [job.ref, job.after])
    bytes.push(await sharp(image).removeAlpha().raw().toBuffer());
  const measurements = [];
  for (const { x, y, name } of tiles) {
    const offset = 3 * (Math.floor(y * job.dpr) * job.width * job.dpr + Math.floor(x * job.dpr));
    const [reference, candidate] = bytes.map((data) => [...data.subarray(offset, offset + 3)]);
    assert.equal(reference.length, 3);
    const delta = Math.max(...reference.map((v, i) => Math.abs(v - candidate[i])));
    measurements.push({ name, reference, candidate, delta });
  }
  await writeFile(
    join(job.dir, "swatch-report.json"),
    JSON.stringify(measurements, null, 2) + "\n",
  );
  return Math.max(...measurements.map((s) => s.delta));
}

// This manual review is bound to the exact two PNGs and a single
// physical pixel column. Keep every CLI status, including the diagnostic.
// Any changed input, new finding, or strict failure requires a new review.
export async function reviewedEdge(job, report) {
  const key = [
    job.scene,
    job.variant,
    job.surface,
    job.theme,
    job.width + "x" + job.height,
    job.backend,
  ].join("/");
  if (
    key !== edgeReview.key ||
    job.dpr !== 3 ||
    report.review.status !== 2 ||
    report.strict.status !== 0 ||
    report.perceptual.status !== 0 ||
    report.perceptualExit !== 0 ||
    report.colors.colorExit !== 0 ||
    report.perceptual.summary.fg_iou < 0.996
  )
    return null;
  const r = report.review.summary;
  if (
    r.profile !== edgeReview.profile ||
    r.missing_count ||
    r.extra_count !== 1 ||
    r.shifted_count ||
    r.tree_findings.length ||
    r.ignored_px
  )
    return null;
  const [extra] = r.boxes.filter((box) => box.kind === "EXTRA");
  if (!extra || extra.w !== 1 || Object.entries(edgeReview.box).some(([k, v]) => extra[k] !== v))
    return null;
  const digest = async (path) =>
    createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  return (await digest(job.ref)) === edgeReview.reference &&
    (await digest(job.after)) === edgeReview.candidate
    ? edgeReview
    : null;
}

export async function compare(job) {
  const { scene, variant, ref, after, dir, width, height, dpr, surface, theme, backend } = job;
  const native = surface === "electron";
  const label = native
    ? "Electron"
    : surface === "mobile-pwa"
      ? "React PWA mobile"
      : "React PWA desktop";
  const target = native ? "Blood Desktop" : "Blood Wasm";
  const before = join(dir, "before.png");
  const panels = [{ name: label, input: ref }];
  if (await preserve(after, before)) panels.push({ name: target + " before", input: before });
  panels.push({ name: target + (panels.length === 1 ? " initial" : " after"), input: after });
  const x = width * dpr,
    y = height * dpr;
  const parts = [];
  for (const [idx, panel] of panels.entries()) {
    const data = await sharp(panel.input).metadata();
    assert.equal(data.width, x);
    assert.equal(data.height, y);
    const left = idx * (x + 16);
    const subtitle = [
      scene,
      variant === "main" ? "" : variant,
      theme,
      width + "×" + height,
      dpr + "×",
      idx ? backend : "",
    ]
      .filter(Boolean)
      .join(" · ");
    parts.push(
      { input: title(x, panel.name, subtitle), left, top: 0 },
      { input: panel.input, left, top: 120 },
    );
  }
  await sharp({
    create: {
      width: x * panels.length + 16 * (panels.length - 1),
      height: y + 120,
      channels: 3,
      background: "#15151c",
    },
  })
    .composite(parts)
    .png()
    .toFile(join(dir, "comparison.png"));
  const out = join(dir, "uidiff");
  await mkdir(out, { recursive: true });
  const report = await inspectCapture([ref, after], out, dpr);
  await recordSupport([ref, after], out, report.colors.tokens);
  const summary = report.perceptual.summary;
  const maxSwatchDelta = scene === "kit-tokens" ? await swatches(job) : null;
  const ink = scene === "kit-chrome" && variant === "icons" ? await inspectIconInk(job) : null;
  const circles =
    scene === "kit-chrome" && job.variant === "main" && surface === "mobile-pwa"
      ? await inspectMobileChrome(job)
      : null;
  if (circles)
    await writeFile(join(dir, "circle-ink.json"), JSON.stringify(circles, null, 2) + "\n");
  const inkFailure =
    ink && (!ink.equalInk || !ink.distinct || ink.colorDelta > 1 || ink.maxWidthError > 0.5);
  const exit =
    (circles && circles.largest > 3) ||
    inkFailure ||
    (maxSwatchDelta !== null && maxSwatchDelta > 1)
      ? 2
      : report.status;
  const edge = exit === 2 ? await reviewedEdge(job, report) : null;
  const rank =
    exit === 2 && !edge && report.colors.colorExit === 2
      ? await reviewFramePalette(job, [ref, after], out, report)
      : null;
  if (rank)
    console.log(
      "Reviewed uidiff 009",
      rank.key,
      "released color exit",
      rank.originalExit,
      "corrected exit",
      rank.correctedExit,
    );
  const states = job.states;
  assert.ok(Array.isArray(states));
  const candidates = states.filter((row) => row.source === "blood");
  const references = states.filter((row) => row.source === "ref");
  assert.equal(candidates.length, references.length);
  const formSources = scene === "kit-inputs" ? (native ? ["electron"] : ["react", "wasm"]) : [];
  const inputChecks = job.inputChecks ?? {};
  const formFailure = formSources.some((source) => inputChecks[source] !== "PASS");
  const splitChecks = job.splitChecks ?? {};
  const splitSources =
    scene === "kit-chrome" && variant === "main" && surface !== "mobile-pwa"
      ? native
        ? ["electron"]
        : ["react", "wasm"]
      : [];
  const splitFailure = splitSources.some((source) => splitChecks[source] !== "PASS");
  const mounts = job.mounts ?? {};
  const mountFailure =
    scene === "kit-chrome" &&
    variant === "main" &&
    (native ? ["ref"] : ["ref", "blood"]).some(
      (side) => !mounts[side]?.passed || mounts[side].count !== candidates.length,
    );
  const hints = await inspectRailHints(job, states);
  const stateExit =
    formFailure ||
    splitFailure ||
    mountFailure ||
    hints.some((hint) => !hint.passed) ||
    candidates.some((row) => row.status !== 0)
      ? 2
      : 0;
  const referenceStateExit = references.some((row) => row.status !== 0) ? 2 : 0;
  const unknownReferenceFailure = references.some((row) => row.status !== 0 && !row.referenceIssue);
  const details = await publishChromeSheets(job);
  const result = {
    ...(details.length ? { details } : {}),
    scene,
    variant,
    theme,
    surface,
    width,
    height,
    backend,
    dpr,
    visualExit: exit,
    ...(edge ? { reviewedEdge: edge } : {}),
    ...(rank ? { reviewedRank: rank } : {}),
    stateExit,
    referenceStateExit,
    inputChecks,
    splitChecks,
    mounts,
    hints,
    unknownReferenceFailure,
    states,
    maxSwatchDelta,
    colorExit: report.colors.colorExit,
    contrastExit: report.colors.contrastExit,
    strictExit: report.perceptualExit,
    iou: summary.fg_iou,
    counts: Object.fromEntries(Object.entries(summary).filter(([k]) => k.endsWith("_count"))),
    colorCounts: report.colors.counts,
    map: report.colors.tokens.color_map,
  };
  await writeFile(join(dir, "gate.json"), JSON.stringify(result, null, 2) + "\n");
  console.log(
    [
      scene,
      variant,
      surface,
      backend,
      theme,
      stateExit !== 0 || unknownReferenceFailure
        ? "FAIL"
        : edge || rank
          ? "REVIEWED"
          : exit === 0
            ? "PASS"
            : "FAIL",
      "Blood-states=" +
        candidates.reduce((total, row) => total + row.passed, 0) +
        "/" +
        candidates.length * 7,
      "reference-states=" +
        references.reduce((total, row) => total + row.passed, 0) +
        "/" +
        references.length * 7,
      "IoU=" + summary.fg_iou,
      "strict=" + report.perceptualExit,
      "colors=" + report.colors.colorExit,
      "missing=" + summary.missing_count,
      "extra=" + summary.extra_count,
      "shifted=" + summary.shifted_count,
      "controls=" +
        (summary.missing_ctrl_count +
          summary.extra_ctrl_count +
          summary.bbox_shift_count +
          summary.text_mismatch_count),
    ].join(" "),
  );
  return result;
}
