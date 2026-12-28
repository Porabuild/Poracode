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
  "render-tolerant": ["--profile", "render-tolerant"],
};
let lastTool;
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

// Keep independent histories for the strict 8/255 gate, the quieter
// render-tolerant pass and each focused region. No profile can realign a page.
export async function inspectPair([ref, after], dir, dpr, region = null, profile = "strict") {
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
      "--ref-tree",
      region?.trees[0] ?? ref.replace(/\.png$/u, ".json"),
      "--after-tree",
      region?.trees[1] ?? after.replace(/\.png$/u, ".json"),
      ...(region ? ["--crop", region.rect.join(",")] : []),
      "--scale",
      String(dpr),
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
  const metadata = {
    sha256: cli.sha256,
    scope,
    comparable: comparable && result.trend?.comparable === true,
  };
  await writeFile(identity, JSON.stringify(metadata, null, 2) + "\n");
  return { status: task.status, report, summary: result, metadata };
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
  const review = await inspectPair(files, target, dpr, null, "render-tolerant");
  const strict = await inspectPair(files, dir, dpr);
  return { review, strict, status: Math.max(strict.status, review.status) };
}

// Full-page color changes can join every control in a panel into one
// connected component. Keep the primary measurement untouched, then ask
// the same CLI for an independent, magnified view of the affected panel.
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
