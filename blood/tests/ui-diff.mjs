import { createHash } from "node:crypto";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { inspectTypography } from "./control-typography.mjs";
import { sceneReport } from "./scene-report.mjs";
import { compareFill } from "./state-fill.mjs";

const bin = join(homedir(), ".local", "bin");
const suffix = process.platform === "win32" ? ".exe" : "";
const profiles = {
  strict: [
    "--strict",
    "--fg-thresh",
    "8",
    "--diff-thresh",
    "8",
    "--min-px",
    "12",
    "--dilate-x",
    "8",
    "--dilate-y",
    "8",
  ],
  "strict-ui": ["--profile", "strict-ui", "--oklab-thresh", "2.5"],
  "render-tolerant": ["--profile", "render-tolerant"],
};

// Full-page color changes can join every control in a panel into one
// connected component. Keep the primary measurement untouched while asking
// uidiff for independent, magnified views of the comment and commit panels.
const regionGroups = [
  "review-comment:textbox:Review comment:Review comment,Comment,Cancel",
  "commit:textbox:Commit message:Commit message,Commit,Generate commit message",
];

let cachedExecutable;
async function tool() {
  if (cachedExecutable) return cachedExecutable;
  let executable = join(bin, "uidiff" + suffix);
  await stat(executable).catch(async (error) => {
    if (error.code !== "ENOENT") throw error;
    executable = join(bin, "ui-diff" + suffix);
    await stat(executable);
  });
  cachedExecutable = { executable };
  return cachedExecutable;
}

const colorKinds = ["BG_DRIFT", "TOKEN_DRIFT", "EXTRA_TOKEN", "CONTRAST_LOW"];
const controlKinds = ["CONTROL_BG_DRIFT", "CONTROL_FG_DRIFT", "CONTROL_BORDER_DRIFT"];
const colorFiles = ["tokens-summary.json", "tokens.json", "tokens.txt"];

function treeSpaceFor(region) {
  if (!region) return "crop";
  return region.treeSpace ?? (region.trees ? "crop" : "viewport");
}

function treeArgs([ref, after], dpr, region) {
  assert.ok(Number.isFinite(dpr) && dpr > 0, "Invalid capture scale");
  return [
    "--ref-tree",
    region?.trees?.[0] ?? ref.replace(/\.png$/u, ".json"),
    "--after-tree",
    region?.trees?.[1] ?? after.replace(/\.png$/u, ".json"),
    "--scale",
    String(dpr),
  ];
}

function cropArgs(region) {
  if (!region) return [];
  return ["--crop", region.rect.join(","), "--tree-space", treeSpaceFor(region)];
}

function expectedTokenExit(result, failOn) {
  const dirty =
    result.findings.length + result.control_findings.length + result.color_map.length > 0;
  const contrastDirty = result.contrast_status === "DIFF";
  const contrastIntroduced = result.contrast_findings.some((row) => row.origin === "introduced");
  switch (failOn) {
    case "contrast":
      return contrastDirty ? 2 : 0;
    case "contrast-introduced":
      return contrastIntroduced ? 2 : 0;
    case "any":
      return dirty || contrastDirty ? 2 : 0;
    case "color":
    default:
      return dirty ? 2 : 0;
  }
}

export function tokenReport(cli, images, options) {
  const task = spawnSync(cli.executable, ["tokens", "--json", ...images, ...options], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (task.error) throw task.error;
  assert.ok(
    task.status === 0 || task.status === 2,
    "uidiff tokens failed: " + task.stderr.slice(-300),
  );
  const result = JSON.parse(task.stdout);
  assert.equal(result.schema_version, 2);
  for (const key of [
    "ref_palette",
    "after_palette",
    "findings",
    "control_findings",
    "color_map",
    "contrast_findings",
  ]) {
    assert.ok(Array.isArray(result[key]), "Require uidiff 1.1.0+ with " + key);
  }
  assert.ok(["PASS", "DIFF"].includes(result.contrast_status), "Missing contrast_status");
  assert.ok(Number.isSafeInteger(result.control_count) && result.control_count >= 0);
  assert.ok(Number.isFinite(result.bg_oklab_de));
  for (const row of result.findings) {
    assert.ok(colorKinds.includes(row.kind), "Unknown palette finding: " + row.kind);
    assert.ok([row.oklab_de, row.wcag_after, row.apca_lc_after].every(Number.isFinite));
  }
  for (const row of result.control_findings) {
    assert.ok(controlKinds.includes(row.kind), "Unknown control color finding: " + row.kind);
    assert.ok(
      [row.oklab_de, row.ref_wcag, row.after_wcag, row.ref_apca_lc, row.after_apca_lc].every(
        Number.isFinite,
      ),
    );
  }
  for (const row of result.contrast_findings) {
    assert.equal(row.kind, "CONTRAST_LOW");
    assert.ok(["inherited", "introduced"].includes(row.origin), "Unknown contrast origin");
    assert.ok([row.oklab_de, row.wcag, row.apca_lc].every(Number.isFinite));
  }
  for (const row of result.color_map) {
    assert.ok(["bg", "fg", "border"].includes(row.channel));
    assert.ok(row.count > 0 && Number.isFinite(row.oklab_de) && Array.isArray(row.sample_controls));
  }
  const dirty =
    result.findings.length + result.control_findings.length + result.color_map.length > 0;
  assert.equal(result.status, dirty ? "DIFF" : "PASS");
  assert.equal(result.contrast_status, result.contrast_findings.length > 0 ? "DIFF" : "PASS");
  const failOnIndex = options.lastIndexOf("--fail-on");
  const failOn = failOnIndex >= 0 ? options[failOnIndex + 1] : "color";
  assert.equal(
    task.status,
    expectedTokenExit(result, failOn),
    "uidiff color exit disagrees with reported findings",
  );
  return result;
}

export async function inspectColors(files, dir, dpr, region = null, failOn = "color") {
  const cli = await tool();
  await mkdir(dir, { recursive: true });
  const native = join(dir, "tokens-summary.json");
  await rm(native, { force: true });
  const tokens = tokenReport(cli, files, [
    ...treeArgs(files, dpr, region),
    ...cropArgs(region),
    "--max-oklab-de",
    "2.5",
    "--max-regions",
    "0",
    "--out",
    dir,
    "--fail-on",
    failOn,
  ]);
  assert.deepEqual(JSON.parse(await readFile(native, "utf8")), tokens);
  const findings = [...tokens.findings, ...tokens.control_findings, ...tokens.contrast_findings];
  const counts = Object.fromEntries(
    [...colorKinds, ...controlKinds].map((kind) => [
      kind,
      findings.filter((row) => row.kind === kind).length,
    ]),
  );
  const colorExit = tokens.status === "PASS" ? 0 : 2;
  const contrastExit = tokens.contrast_status === "PASS" ? 0 : 2;
  const status = Math.max(colorExit, contrastExit);
  const report = Object.entries(counts)
    .map(([kind, count]) => kind + "=" + count)
    .join(" ");
  const map = tokens.color_map.map(
    (row) =>
      "COLOR_MAP " +
      row.channel +
      " " +
      row.after_hex +
      " -> " +
      row.ref_hex +
      " controls=" +
      row.count +
      " oklab_dE=" +
      row.oklab_de.toFixed(2) +
      " " +
      JSON.stringify(row.sample_controls),
  );
  return { tokens, status, colorExit, contrastExit, counts, report, map };
}

async function archiveColors(dir) {
  for (const name of colorFiles) {
    const file = join(dir, name);
    const prior = join(dir, "previous", name);
    await rename(file, prior).catch(async (err) => {
      if (err.code !== "ENOENT") throw err;
      await rm(prior, { force: true });
    });
  }
}

async function writeColors(dir, colors) {
  await writeFile(join(dir, "tokens-summary.json"), JSON.stringify(colors.tokens, null, 2) + "\n");
  await writeFile(join(dir, "tokens.txt"), [...colors.map, colors.report].join("\n") + "\n");
  await writeFile(join(dir, "tokens.json"), JSON.stringify(colors.tokens, null, 2) + "\n");
}

function validateAnalysis(analysis, dpr, region) {
  assert.ok(
    analysis && typeof analysis === "object",
    "Require uidiff 1.1.0+ PairSummary.analysis fingerprint",
  );
  assert.ok(
    typeof analysis.uidiff_version === "string" && analysis.uidiff_version.length > 0,
    "Missing analysis.uidiff_version",
  );
  assert.ok(
    Number.isSafeInteger(analysis.algo_rev) && analysis.algo_rev >= 2,
    "Missing analysis.algo_rev",
  );
  assert.equal(analysis.align, "viewport");
  assert.equal(analysis.tree_space, treeSpaceFor(region));
  assert.equal(analysis.control_scale, dpr);
  assert.match(analysis.config_hash, /^[a-f0-9]{64}$/u);
  assert.match(analysis.fingerprint_sha256, /^[a-f0-9]{64}$/u);
  return analysis.uidiff_version + "/r" + analysis.algo_rev;
}

// Keep independent histories for the strict 8/255 gate, the quieter
// render-tolerant pass and each focused region. No profile can realign a page.
export async function inspectPair(files, dir, dpr, region = null, profile = "strict") {
  const result = await inspectProfile(files, dir, dpr, region, profile);
  return { ...result, status: Math.max(result.status, result.colors.status) };
}

async function inspectProfile([ref, after], dir, dpr, region, profile, measured) {
  const cli = await tool();
  const flags = profiles[profile];
  assert.ok(Array.isArray(flags), "Unknown comparison profile");
  const identity = join(dir, "uidiff.json");
  const priorIdentity = join(dir, "previous", "uidiff.json");
  const previous = join(dir, "previous", "summary.json");
  const summary = join(dir, "summary.json");
  await mkdir(join(dir, "previous"), { recursive: true });
  try {
    await rename(summary, previous);
    await archiveColors(dir);
    await rename(identity, priorIdentity).catch(async (err) => {
      if (err.code !== "ENOENT") throw err;
      await rm(priorIdentity, { force: true });
    });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    // The first capture has no reference hash. Keep the last complete report
    // intact if a previous attempt failed after moving it to the archive.
    await writeFile(previous, JSON.stringify({ status: "NO_PREVIOUS_CAPTURE" }), {
      flag: "wx",
    }).catch((writeError) => {
      if (writeError.code !== "EEXIST") throw writeError;
    });
  }
  for (const name of await readdir(dir)) {
    if (/^(?:boxes|crops(?:-\d+)?)\.png$/u.test(name)) await rm(join(dir, name));
  }
  const colors = measured ?? (await inspectColors([ref, after], dir, dpr, region));
  const groupArgs =
    !region && profile === "strict" ? regionGroups.flatMap((spec) => ["--region-group", spec]) : [];
  const task = spawnSync(
    cli.executable,
    [
      ref,
      after,
      ...flags,
      "--align",
      "viewport",
      "--no-auto-scale",
      "--max-regions",
      "0",
      "--out",
      dir,
      ...treeArgs([ref, after], dpr, region),
      ...cropArgs(region),
      ...groupArgs,
      "--previous",
      previous,
      "--fail-on",
      "missing",
    ],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (task.error) throw task.error;
  const report = task.stdout;
  await writeFile(join(dir, "boxes.txt"), report + task.stderr);
  assert.ok(task.status === 0 || task.status === 2, "uidiff failed: " + task.stderr.slice(-300));
  const result = JSON.parse(await readFile(summary, "utf8"));
  assert.equal(result.schema_version, 2);
  assert.equal(result.size_mismatch, false);
  assert.equal(result.align, "viewport");
  assert.equal(result.cropped_to_content, false);
  assert.equal(result.control_scale, dpr);
  const uidiff = validateAnalysis(result.analysis, dpr, region);
  assert.ok(result.trend && typeof result.trend === "object", "Missing trend summary");
  assert.equal(typeof result.trend.comparable, "boolean");
  assert.equal(typeof result.trend.reason, "string");
  const missing =
    result.missing_count + result.extra_count + result.missing_ctrl_count + result.extra_ctrl_count;
  assert.equal(task.status, missing ? 2 : 0);
  await writeColors(dir, colors);
  const metadata = {
    tokenExit: colors.colorExit,
    contrastExit: colors.contrastExit,
    controlsAudited: colors.tokens.control_count,
    tokenCounts: colors.counts,
    uidiff,
    analysis: result.analysis,
    comparable: result.trend.comparable === true,
    trendReason: result.trend.reason,
  };
  await writeFile(identity, JSON.stringify(metadata, null, 2) + "\n");
  return {
    status: task.status,
    missingStatus: task.status,
    colors,
    report,
    summary: result,
    metadata,
  };
}

export async function inspectProfiles(files, dir, dpr) {
  const target = join(dir, "render-tolerant");
  // Carry the last native report across the v1.0.2 profile rename once.
  // Leave the previous evidence directory available for review.
  const legacy = join(dir, "cross-backend");
  const history = join(target, "previous");
  await mkdir(history, { recursive: true });
  for (const name of ["summary.json", "uidiff.json"]) {
    await copyFile(join(legacy, name), join(history, name), fsConstants.COPYFILE_EXCL).catch(
      (error) => {
        if (error.code !== "ENOENT" && error.code !== "EEXIST") throw error;
      },
    );
  }
  // Keep the original strict RGB and tolerant results visible independently
  // of the perceptual gate. All three profiles share the same control samples.
  const strict = await inspectProfile(files, dir, dpr, null, "strict");
  const colors = strict.colors;
  const review = await inspectProfile(files, target, dpr, null, "render-tolerant", colors);
  const perceptual = await inspectProfile(
    files,
    join(dir, "strict-ui"),
    dpr,
    null,
    "strict-ui",
    colors,
  );
  const perceptualExit = strictKitExit(perceptual.summary);
  // Pixel parity is distinct from absolute contrast. Identical images
  // can match perfectly while both fail the independent contrast check.
  const pixelStatus = Math.max(
    strict.status,
    review.status,
    perceptual.status,
    perceptualExit,
    colors.colorExit,
  );
  return { review, strict, colors, perceptual, perceptualExit, pixelStatus };
}

export async function inspectCapture(files, dir, dpr, options = {}) {
  const results = await inspectProfiles(files, dir, dpr);
  const scene = await sceneReport(
    files,
    dir,
    dpr,
    results.perceptual.summary,
    results.pixelStatus,
    {
      ...options,
      colors: results.colors,
      typography: await inspectTypography(files, !!options.budgetKey),
    },
  );
  return {
    ...results,
    ...scene,
    auditStatus: Math.max(scene.status, results.colors.contrastExit),
  };
}

export async function inspectRegions(files, dir, dpr, summary) {
  const regionRoot = join(dir, "regions");
  const nativeRegions = Array.isArray(summary?.regions) ? summary.regions : [];
  const results = [];
  for (const region of nativeRegions) {
    const rect = [region.x, region.y, region.w, region.h];
    assert.ok(rect[2] > 0 && rect[3] > 0, "Empty visual region " + region.id);
    const out = join(regionRoot, region.id);
    const detail = JSON.parse(await readFile(join(out, "summary.json"), "utf8"));
    assert.equal(detail.schema_version, 2);
    assert.equal(detail.control_scale, dpr);
    validateAnalysis(detail.analysis, dpr, { rect, treeSpace: "viewport" });
    if (region.trend !== undefined) detail.trend = region.trend;
    const colors = await inspectColors(files, out, dpr, { rect, treeSpace: "viewport" });
    await writeColors(out, colors);
    await writeFile(
      join(out, "region.json"),
      JSON.stringify(
        {
          rect,
          dpr,
          historyKey: region.history_key,
          containingBoxId: region.containing_box_id,
        },
        null,
        2,
      ) + "\n",
    );
    const missing =
      detail.missing_count +
      detail.extra_count +
      detail.missing_ctrl_count +
      detail.extra_ctrl_count;
    const missingStatus = missing ? 2 : 0;
    const status = Math.max(missingStatus, colors.status);
    results.push({ name: region.id, rect, status, missingStatus, colors, summary: detail });
  }
  return results;
}

export function strictKitExit(summary) {
  assert.equal(summary.profile, "strict-ui");
  for (const key of [
    "missing_count",
    "extra_count",
    "shifted_count",
    "missing_ctrl_count",
    "extra_ctrl_count",
    "text_mismatch_count",
    "bbox_shift_count",
  ]) {
    assert.ok(Number.isInteger(summary[key]) && summary[key] >= 0, "Missing count " + key);
    if (summary[key]) return 2;
  }
  assert.ok(Number.isFinite(summary.fg_iou), "Missing foreground IoU");
  return summary.fg_iou >= 0.96 ? 0 : 2;
}

// State checks always cover the whole interaction, including the disabled
// control and focus after pointer activation. A partial set cannot pass.
export async function inspectStates(files, dir, dpr, target, sensitivity = 4, focusInset = 0) {
  assert.ok(Number.isInteger(sensitivity) && sensitivity >= 1 && sensitivity <= 4);
  assert.ok(Number.isInteger(focusInset) && focusInset >= 0);
  const cli = await tool();
  assert.ok(Number.isFinite(dpr) && dpr > 0);
  assert.ok(Array.isArray(target) && target.length === 4 && target.every(Number.isSafeInteger));
  assert.ok(target[0] >= 0 && target[1] >= 0 && target[2] > 0 && target[3] > 0);
  const names = [
    "rest",
    "hover",
    "pressed",
    "focus",
    "click-after",
    "disabled-rest",
    "disabled-hover",
  ];
  for (const name of names) assert.ok(files[name], "Missing " + name + " capture");
  await mkdir(dir, { recursive: true });
  const args = [
    "states",
    "--json",
    // Field controls can differ by only three sRGB steps. Use the
    // tighter threshold for all changes, including sibling and ring leaks.
    "--diff-thresh",
    String(sensitivity),
    "--focus-inset",
    String(focusInset),
    ...names.flatMap((name) => ["--" + name, files[name]]),
    "--target",
    target.join(","),
    "--scale",
    String(dpr),
    "--out",
    dir,
    "--fail-on",
    "any",
  ];
  const task = spawnSync(cli.executable, args, { encoding: "utf8", maxBuffer: 2 * 1024 * 1024 });
  if (task.error) throw task.error;
  assert.ok(
    task.status === 0 || task.status === 2,
    "uidiff states failed: " + task.stderr.slice(-300),
  );
  const summary = JSON.parse(task.stdout);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "states-summary.json"), "utf8")), summary);
  assert.equal(summary.schema_version, 2);
  assert.equal(summary.passed + summary.failed, summary.checks.length);
  assert.equal(summary.failed, summary.checks.filter((row) => row.status === "FAIL").length);
  for (const name of [
    "HOVER_LIVENESS",
    "HOVER_NO_SIBLING_SHIFT",
    "PRESS_LIVENESS",
    "PRESS_DISTINCT_FROM_HOVER",
    "KEYBOARD_FOCUS_VISIBLE",
    "MOUSE_FOCUS_RING_LEAK",
    "DISABLED_SILENCE",
  ]) {
    assert.ok(
      summary.checks.some((c) => c.check === name),
      "Missing state check " + name,
    );
  }
  assert.equal(task.status, summary.failed === 0 ? 0 : 2);
  assert.equal(summary.status, summary.failed === 0 ? "PASS" : "FAIL");
  return { status: task.status, summary };
}

// Interaction liveness alone says nothing about agreement with the source.
export async function inspectPairedState(files, dir, dpr, state, targets) {
  assert.ok(["hover", "focus", "pressed", "selected"].includes(state));
  const pair = await inspectProfile(files, dir, dpr, null, "strict-ui");
  const fill =
    state === "hover" || state === "selected" ? await compareFill(files, targets, dpr) : null;
  const status = Math.max(
    pair.status,
    strictKitExit(pair.summary),
    pair.colors.colorExit,
    fill?.status ?? 0,
  );
  const hashes = [];
  for (const file of files)
    for (const path of [file, file.replace(/\.png$/u, ".json")]) {
      hashes.push(
        createHash("sha256")
          .update(await readFile(path))
          .digest("hex"),
      );
    }
  const result = { state, status, fill, uidiff: pair.metadata.uidiff, hashes };
  await writeFile(join(dir, "paired.json"), JSON.stringify(result, null, 2) + "\n");
  return result;
}
