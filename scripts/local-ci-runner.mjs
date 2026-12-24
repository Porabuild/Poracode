// No package dependencies, so a Windows Rust guest only needs Node.
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readlinkSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  acquire,
  createSpareSlot,
  defaultCargoBuildJobs,
  gateBypassReason,
  release,
  resolveLockRoot,
  resolveSharedGuestGateRoot,
  resolveSlots,
  startHeartbeat,
} from "./heavy-run-gate.mjs";

// Windows' system bash.exe launches WSL, which loses the native job
// environment. Run Bash workflow fixtures with Git for Windows instead.
export function workflowBash() {
  if (process.platform !== "win32") return "bash";
  const gitExec = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
  return resolve(gitExec, "../../../bin/bash.exe");
}

export function jobKey(job) {
  return createHash("sha256").update(JSON.stringify(job)).digest("hex");
}

// Verify extracted files against the committed Git blobs, including symlink
// targets. Windows only consumes the native workspace and this standalone runner.
export function verifySnapshot(entries, windows = process.platform === "win32") {
  if (!entries?.length) throw new Error("Missing source manifest");
  for (const [path, mode, hash] of entries) {
    if (
      windows &&
      !path.startsWith("native/") &&
      path !== "scripts/local-ci-runner.mjs" &&
      path !== "scripts/heavy-run-gate.mjs"
    )
      continue;
    const bytes =
      mode === "120000" ? readlinkSync(path, { encoding: "buffer" }) : readFileSync(path);
    const digest = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    if (digest !== hash) throw new Error("Wrong source snapshot: " + path);
  }
}

export async function runJobs(jobs, filters = [], sha = null, lockRoot = resolveLockRoot()) {
  const os = { darwin: "macOS", win32: "Windows", linux: "Linux" }[process.platform];
  const selected = jobs.filter(
    (job) => job.os === os && (!filters.length || filters.includes(job.id)),
  );
  if (!selected.length || filters.some((id) => !selected.some((job) => job.id === id)))
    throw new Error(`No matching ${os} job for ${filters.join(", ")}`);
  if (gateBypassReason()) {
    runSelectedJobs(selected, os, sha, process.env.PORACODE_HEAVY_GATE_PEERS ?? 1);
    return;
  }
  // Acquire before setting CI for the child commands. CI on a developer's
  // machine shares the worktree budget even when the jobs emulate Actions.
  const owner = {
    pid: process.pid,
    platform: process.platform,
    cwd: process.cwd(),
    command: "ci:local",
    startedAt: new Date().toISOString(),
  };
  const slot = await acquire(lockRoot, resolveSlots(), owner, { spare: createSpareSlot() });
  startHeartbeat(slot);
  try {
    runSelectedJobs(selected, os, sha, slot.peers);
  } finally {
    release(slot);
  }
}

function runSelectedJobs(selected, os, sha, peers) {
  mkdirSync("tmp/local-ci", { recursive: true });
  const root = mkdtempSync(resolve("tmp/local-ci/run-"));
  const results = [];
  console.log("Local CI evidence:", root);
  for (const job of selected) {
    const dir = resolve(root, job.id);
    mkdirSync(dir);
    const envFile = resolve(dir, "env");
    writeFileSync(envFile, "");
    const failures = [];
    for (const step of job.steps) {
      if (failures.length && !step.cleanup) continue;
      const cargoJobs = defaultCargoBuildJobs({
        ...process.env,
        PORACODE_HEAVY_GATE_PEERS: String(peers),
      });
      const env = {
        ...process.env,
        CI: "true",
        PORACODE_HEAVY_GATE_HELD: String(process.pid),
        PORACODE_HEAVY_GATE_PEERS: String(peers),
        ...(cargoJobs && !process.env.CARGO_BUILD_JOBS?.trim()
          ? { CARGO_BUILD_JOBS: cargoJobs }
          : {}),
        RUNNER_TEMP: dir,
        GITHUB_ENV: envFile,
        GITHUB_RUN_ID: String(process.pid),
      };
      // Only use the simulator created and recorded by this job.
      delete env.IOS_SIMULATOR_ID;
      delete env.IOS_DESTINATION;
      // A parent Git -c selects CLI fallback instead of exercising libgit2.
      if (job.id === "git_helper" && step.cmd.startsWith("cargo ")) {
        delete env.GIT_CONFIG_PARAMETERS;
        delete env.GIT_CONFIG_COUNT;
      }
      for (const [k, v] of Object.entries(step.env))
        env[k] = v === "@RUNNER_TEMP@" ? dir : v.replaceAll("@WORKSPACE@", process.cwd());
      for (const line of readFileSync(envFile, "utf8").split(/\r?\n/u)) {
        const match = /^(IOS_SIMULATOR_ID|IOS_DESTINATION)=(.+)$/u.exec(line);
        if (match) env[match[1]] = match[2];
      }
      if (step.cleanup && !env.IOS_SIMULATOR_ID) continue;
      console.log(`[${os}/${job.id}] ${step.name}`);
      const [shell, ...args] =
        os === "Windows"
          ? [
              "powershell.exe",
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              '$ErrorActionPreference="Stop"\n' + step.cmd + "\nexit $LASTEXITCODE",
            ]
          : ["bash", "-eo", "pipefail", "-c", step.cmd];
      const result = spawnSync(shell, args, { cwd: step.cwd, env, stdio: "inherit" });
      if (result.status !== 0) {
        console.error(result.error ?? result.signal ?? result.status);
        failures.push(step.name);
      }
    }
    results.push({ id: job.id, key: jobKey(job), failures });
    writeFileSync(
      resolve(root, "results.json"),
      JSON.stringify({ sha, os, arch: process.arch, results }, null, 2),
    );
  }
  for (const { id, failures } of results)
    console.log(os, id, failures.length ? `FAILED ${failures.join(", ")}` : "passed");
  if (results.some((r) => r.failures.length)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { sha, jobs, entries, hostGateRoot } = JSON.parse(readFileSync(process.argv[2], "utf8"));
  verifySnapshot(entries);
  // On WSL2, share the Windows host's heavy-run gate so opt-in Linux jobs
  // serialize cleanly with Windows worktrees instead of doubling CPU usage.
  const lockRoot = resolveSharedGuestGateRoot(
    hostGateRoot,
    resolve(homedir(), ".cache", "poracode-local-ci-gate"),
  );
  await runJobs(jobs, process.argv.slice(3), sha, lockRoot);
}
