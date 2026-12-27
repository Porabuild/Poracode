import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// Use the native tool on both actual pairs. Keep the 8/255 strict gate, plus
// its additional shift and control diagnostics. Status 2 is a visual finding,
// so the capture runner still finishes the remaining scenes and teardown.
export async function inspectPair([ref, after], dir, dpr, region = null) {
  const previous = join(dir, "previous", "summary.json");
  const summary = join(dir, "summary.json");
  await mkdir(join(dir, "previous"), { recursive: true });
  try {
    await rename(summary, previous);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    // The first capture has no reference hash. ui-diff will explicitly
    // decline a trend. Preserve the last successful report after a failed run.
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
    join(homedir(), ".local", "bin", "ui-diff"),
    [
      ref,
      after,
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
      "--strict",
      "--fg-thresh",
      "8",
      "--diff-thresh",
      "8",
      "--dilate-x",
      "8",
      "--dilate-y",
      "8",
      "--no-auto-scale",
    ],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (task.error) throw task.error;
  await writeFile(join(dir, "boxes.txt"), task.stdout + task.stderr);
  assert.ok(task.status === 0 || task.status === 2, "ui-diff failed: " + task.stderr.slice(-300));
  const result = JSON.parse(await readFile(summary, "utf8"));
  assert.equal(result.size_mismatch, false);
  const missing =
    result.missing_count + result.extra_count + result.missing_ctrl_count + result.extra_ctrl_count;
  assert.equal(task.status, missing ? 2 : 0);
  return { status: task.status, report: task.stdout, summary: result };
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
  // ui-diff crops the pixels but treats supplied trees as local coordinates.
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
