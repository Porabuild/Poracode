import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// Use the native tool on both actual pairs. Keep the 8/255 strict gate, plus
// its additional shift and control diagnostics. Status 2 is a visual finding,
// so the capture runner still finishes the remaining scenes and teardown.
export async function inspectPair([ref, after], dir, dpr) {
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
      ref.replace(/\.png$/u, ".json"),
      "--after-tree",
      after.replace(/\.png$/u, ".json"),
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
