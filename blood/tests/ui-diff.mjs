import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// The CLI can classify a different number of shifts on identical pixels
// after an upgrade. Retain the native reports and record who produced each.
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
let lastTool;
// UPSTREAM(uidiff/trend-provenance): tool fingerprints the actual executable for each comparison history.
async function tool() {
  let executable = join(bin, "uidiff" + suffix);
  const info = await stat(executable, { bigint: true }).catch(async (error) => {
    if (error.code !== "ENOENT") throw error;
    executable = join(bin, "ui-diff" + suffix);
    return stat(executable, { bigint: true });
  });
  const stamp = [info.ino, info.mtimeNs, info.size].join("/");
  if (lastTool?.stamp !== stamp) {
    const sha256 = createHash("sha256")
      .update(await readFile(executable))
      .digest("hex");
    lastTool = { executable, stamp, sha256 };
  }
  return lastTool;
}

async function priorEngine(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

const colorKinds = ["BG_DRIFT", "TOKEN_DRIFT", "EXTRA_TOKEN", "CONTRAST_LOW"];
const controlKinds = ["CONTROL_BG_DRIFT", "CONTROL_FG_DRIFT", "CONTROL_BORDER_DRIFT"];
const colorFiles = ["tokens-summary.json", "tokens.json", "contrast.json", "tokens.txt"];

function treeArgs([ref, after], dpr, region) {
  assert.ok(Number.isFinite(dpr) && dpr > 0, "Invalid capture scale");
  return [
    "--ref-tree",
    region?.trees[0] ?? ref.replace(/\.png$/u, ".json"),
    "--after-tree",
    region?.trees[1] ?? after.replace(/\.png$/u, ".json"),
    "--scale",
    String(dpr),
  ];
}

function tokenReport(cli, images, options) {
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
  for (const key of ["ref_palette", "after_palette", "findings", "control_findings", "color_map"]) {
    assert.ok(Array.isArray(result[key]), "Require uidiff 1.0.4+ with " + key);
  }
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
  for (const row of result.color_map) {
    assert.ok(["bg", "fg", "border"].includes(row.channel));
    assert.ok(row.count > 0 && Number.isFinite(row.oklab_de) && Array.isArray(row.sample_controls));
  }
  const dirty =
    result.findings.length + result.control_findings.length + result.color_map.length > 0;
  assert.equal(result.status, dirty ? "DIFF" : "PASS");
  assert.equal(task.status, dirty ? 2 : 0, "uidiff color exit disagrees with reported findings");
  return result;
}

export async function inspectColors(files, dir, dpr, region = null) {
  const cli = await tool();
  const crop = region ? ["--crop", region.rect.join(",")] : [];
  await mkdir(dir, { recursive: true });
  const native = join(dir, "tokens-summary.json");
  await rm(native, { force: true });
  const tokens = tokenReport(cli, files, [
    ...treeArgs(files, dpr, region),
    ...crop,
    "--max-regions",
    "0",
    "--out",
    dir,
    "--fail-on",
    "color",
  ]);
  assert.deepEqual(JSON.parse(await readFile(native, "utf8")), tokens);
  // UPSTREAM(uidiff/pair-contrast): inspectColors checks the candidate separately to catch CONTRAST_LOW.
  const contrast = tokenReport(cli, [files[1]], [...crop, "--fail-on", "contrast"]);
  // A paired background can differ from a single-image corner estimate.
  const findings = [...tokens.findings, ...tokens.control_findings, ...contrast.findings];
  const counts = Object.fromEntries(
    [...colorKinds, ...controlKinds].map((kind) => [
      kind,
      findings.filter((row) => row.kind === kind).length,
    ]),
  );
  const colorExit = tokens.status === "PASS" ? 0 : 2;
  const contrastExit = contrast.status === "PASS" ? 0 : 2;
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
  return { tokens, contrast, status, colorExit, contrastExit, counts, report, map };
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
  await writeFile(join(dir, "contrast.json"), JSON.stringify(colors.contrast, null, 2) + "\n");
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
    const metadata = await priorEngine(identity);
    if (metadata) await rename(identity, priorIdentity);
    else await rm(priorIdentity, { force: true });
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
      ...(region ? ["--crop", region.rect.join(",")] : []),
      "--previous",
      previous,
      "--fail-on",
      "missing",
    ],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (task.error) throw task.error;
  const prior = await priorEngine(priorIdentity);
  const scope = JSON.stringify([flags, "viewport", dpr, region?.rect ?? null]);
  // UPSTREAM(uidiff/trend-provenance): inspectProfile checks the prior engine and comparison scope before showing a trend.
  const comparable = prior?.sha256 === cli.sha256 && prior?.scope === scope;
  const note = comparable
    ? ""
    : prior
      ? "UIDIFF TOOL OR SCOPE CHANGED · read totals independently"
      : "UIDIFF BASELINE · previous tool version unknown";
  const report = note ? note + "\n" + task.stdout : task.stdout;
  await writeFile(join(dir, "boxes.txt"), report + task.stderr);
  assert.ok(task.status === 0 || task.status === 2, "uidiff failed: " + task.stderr.slice(-300));
  const result = JSON.parse(await readFile(summary, "utf8"));
  assert.equal(result.schema_version, 2);
  assert.equal(result.size_mismatch, false);
  assert.equal(result.align, "viewport");
  assert.equal(result.cropped_to_content, false);
  assert.equal(result.control_scale, dpr);
  const missing =
    result.missing_count + result.extra_count + result.missing_ctrl_count + result.extra_ctrl_count;
  assert.equal(task.status, missing ? 2 : 0);
  await writeColors(dir, colors);
  const metadata = {
    tokenExit: colors.colorExit,
    contrastExit: colors.contrastExit,
    controlsAudited: colors.tokens.control_count,
    tokenCounts: colors.counts,
    sha256: cli.sha256,
    scope,
    comparable: comparable && result.trend?.comparable === true,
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

export async function inspectCapture(files, dir, dpr) {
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
  const status = Math.max(
    strict.status,
    review.status,
    perceptual.status,
    perceptualExit,
    colors.colorExit,
  );
  return {
    review,
    strict,
    colors,
    perceptual,
    perceptualExit,
    status,
    auditStatus: Math.max(status, colors.contrastExit),
  };
}

// Full-page color changes can join every control in a panel into one
// connected component. Keep the primary measurement untouched, then ask
// the same CLI for an independent, magnified view of the affected panel.
// UPSTREAM(uidiff/merged-regions): inspectRegions keeps the comment editor and the commit footer observable independently.
const groups = [
  {
    id: "review-comment",
    anchor: "Review comment",
    labels: ["Review comment", "Comment", "Cancel"],
  },
  {
    id: "commit",
    anchor: "Commit message",
    labels: ["Commit message", "Commit", "Generate commit message"],
  },
];

// UPSTREAM(uidiff/crop-coordinates): inRegion clips both control trees before a native pixel crop.
function inRegion(rows, [left, top, width, height], scale) {
  const x = left / scale,
    y = top / scale,
    w = width / scale,
    h = height / scale;
  const result = [];
  // uidiff crops the pixels but treats supplied trees as local coordinates.
  // Exclude the full-screen dismissal target and clip intersecting controls.
  for (const row of rows) {
    if (row.w > w && row.h > h) continue;
    const startX = Math.max(row.x, x),
      startY = Math.max(row.y, y);
    const endX = Math.min(row.x + row.w, x + w),
      endY = Math.min(row.y + row.h, y + h);
    if (startX < endX && startY < endY)
      result.push({ ...row, x: startX - x, y: startY - y, w: endX - startX, h: endY - startY });
  }
  return result;
}

export async function inspectRegions(files, dir, dpr, summary) {
  const regionRoot = join(dir, "regions");
  const controls = await Promise.all(
    files.map(async (file) => {
      const data = JSON.parse(await readFile(file.replace(/\.png$/u, ".json"), "utf8"));
      return Array.isArray(data) ? data : data.controls;
    }),
  );
  const rows = controls.flat();
  const results = [];
  for (const group of groups) {
    const out = join(regionRoot, group.id);
    if (!rows.some((r) => r.role === "textbox" && r.label === group.anchor)) {
      // Never present a region from an earlier capture of a different view.
      await rm(out, { recursive: true, force: true });
      continue;
    }
    const parts = rows.filter((r) => group.labels.includes(r.label));
    const pad = 16 * dpr;
    const min = (key) => Math.max(0, Math.floor(Math.min(...parts.map((r) => r[key])) * dpr) - pad);
    const max = (pos, size, limit) =>
      Math.min(limit, Math.ceil(Math.max(...parts.map((r) => r[pos] + r[size])) * dpr) + pad);
    const x = min("x"),
      y = min("y");
    const rect = [x, y, max("x", "w", summary.ref_w) - x, max("y", "h", summary.ref_h) - y];
    assert.ok(rect[2] > 0 && rect[3] > 0, "Empty visual region " + group.id);
    await mkdir(out, { recursive: true });
    const trees = [join(out, "ref.json"), join(out, "after.json")];
    for (const [i, tree] of controls.entries())
      await writeFile(trees[i], JSON.stringify(inRegion(tree, rect, dpr), null, 2) + "\n");
    const result = await inspectPair(files, out, dpr, { rect, trees });
    await writeFile(join(out, "region.json"), JSON.stringify({ rect, dpr }, null, 2) + "\n");
    results.push({ name: group.id, rect, ...result });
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
export async function inspectStates(files, dir, dpr, target, sensitivity = 4) {
  assert.ok(Number.isInteger(sensitivity) && sensitivity >= 1 && sensitivity <= 4);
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

// UPSTREAM(uidiff/inset-focus): inspectInsetFocus also checks the inside perimeter on momentary buttons.
// A toggle may deliberately change its entire fill after activation, so the
// extra perimeter test is reserved for controls with a stable resting state.
export async function inspectInsetFocus(files, dir, dpr, target) {
  const cli = await tool();
  const inset = Math.ceil(dpr);
  const [x, y, w, h] = target;
  assert.ok(dpr > 0 && w > inset * 2 && h > inset * 2);
  assert.ok(target.every(Number.isSafeInteger));
  const rect = [x + inset, y + inset, w - inset * 2, h - inset * 2];
  const out = join(dir, "inset");
  await mkdir(out, { recursive: true });
  const args = [
    "states",
    "--json",
    "--rest",
    files.rest,
    "--click-after",
    files["click-after"],
    "--target",
    rect.join(","),
    "--scale",
    String(dpr),
    "--out",
    out,
    "--fail-on",
    "any",
    "--diff-thresh",
    "4",
  ];
  const proc = spawnSync(cli.executable, args, { encoding: "utf8", maxBuffer: 2 * 1024 * 1024 });
  if (proc.error) throw proc.error;
  assert.ok(
    proc.status === 0 || proc.status === 2,
    "uidiff inset focus failed: " + proc.stderr.slice(-300),
  );
  const report = JSON.parse(proc.stdout);
  assert.deepEqual(JSON.parse(await readFile(join(out, "states-summary.json"), "utf8")), report);
  assert.equal(report.checks.length, 1);
  assert.equal(report.checks[0].check, "MOUSE_FOCUS_RING_LEAK");
  assert.equal(proc.status, report.checks[0].status === "PASS" ? 0 : 2);
  return { status: proc.status, summary: report };
}
