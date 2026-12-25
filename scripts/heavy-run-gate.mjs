/**
 * Machine-wide admission gate for local verification and native build runs.
 *
 * Parallel worktrees each assume they own the machine, so N simultaneous heavy
 * runs oversubscribe the CPU and spend their time on process starts and paging.
 * This gate bounds concurrency across every worktree of one repository (and
 * opt-in WSL2 guests on Windows) and queues the rest.
 *
 * Lanes:
 * - `"heavy"` (default, 1 slot via `PORACODE_HEAVY_GATE_SLOTS`): Vitest suites,
 *   Cargo/native helper builds, browser tests, native
 *   foundation, and local CI. A second run is admitted when the machine has
 *   the cores and free memory for it (see `createSpareSlot`); otherwise one
 *   uncontended job at a time finishes faster than two that page. Setting
 *   `PORACODE_HEAVY_GATE_SLOTS` fixes the count and turns the extra slot off.
 * - `"fast"` (1 slot via `PORACODE_FAST_GATE_SLOTS`): quick static checks
 *   (`fmt:check`, `lint`, `typecheck`, changed-file `rustfmt`) that run in
 *   1–3s and must never wait behind a multi-minute test or Cargo build, while
 *   still serializing multi-core `bun check` runs against each other. Smoke
 *   sessions bundle here too: that takes seconds, not minutes.
 *
 * - Heavy slots live under `<lock-root>/slot-<n>` and fast slots live under
 *   `<lock-root>/fast/slot-<n>`. `<lock-root>` defaults to
 *   `<git common dir>/poracode-heavy-gate/` (or `PORACODE_HEAVY_GATE_DIR`).
 * - Same-OS stale slots are reclaimed immediately when `owner.pid` is dead.
 * - Cross-OS stale slots (Windows host <-> WSL2 guest sharing a lock root) use
 *   a worker-thread heartbeat file so PID namespace differences never cause
 *   false reclaims, even while the main thread blocks in `spawnSync`.
 * - Nested gated commands under a live heavy holder run directly so wrappers
 *   cannot deadlock against themselves.
 * - CI never gates: hosted runners are isolated and always run fresh.
 *
 * CLI: `node scripts/heavy-run-gate.mjs [--lane heavy|fast] -- <command> [args...]`
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

export const DEFAULT_SLOTS = 1;
export const DEFAULT_FAST_SLOTS = 1;
const POLL_MS = 500;
const REPORT_MS = 30_000;
const HEARTBEAT_MS = 5_000;
/** A foreign-OS holder (e.g., Windows <-> WSL2) is considered dead after this heartbeat age. */
export const FOREIGN_HEARTBEAT_STALE_MS = 30_000;
/** A slot directory with no readable owner file is a crash between mkdir and write. */
const ORPHAN_GRACE_MS = 10_000;
const SPARE_SLOT_MIN_CPUS = 12;
/** One hostd rustc peaks near 7.5 GB; leave room for two such builds and the desktop. */
export const SPARE_SLOT_FREE_BYTES = 20 * 1024 ** 3;
const SPARE_CHECK_MS = 30_000;

const HEARTBEAT_WORKER_CODE = `
import fs from "node:fs";
import { workerData } from "node:worker_threads";
const { file, intervalMs } = workerData;
const beat = () => {
  try {
    fs.writeFileSync(file, String(Date.now()));
  } catch {
    // Slot released or parent exiting.
  }
};
beat();
setInterval(beat, intervalMs);
`;

const syncWaitArray = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(syncWaitArray, 0, 0, ms);
}

export function resolveSlots(env = process.env, { lane = "heavy" } = {}) {
  if (lane === "fast") {
    const fastSlots = Number.parseInt(env.PORACODE_FAST_GATE_SLOTS ?? "", 10);
    return Number.isInteger(fastSlots) && fastSlots > 0 ? fastSlots : DEFAULT_FAST_SLOTS;
  }
  const slots = Number.parseInt(env.PORACODE_HEAVY_GATE_SLOTS ?? "", 10);
  return Number.isInteger(slots) && slots > 0 ? slots : DEFAULT_SLOTS;
}

/** Memory that new processes can still allocate, or 0 when it cannot be read. */
export function allocatableBytes() {
  // macOS leaves out reclaimable pages, so the extra slot rarely opens there.
  if (process.platform !== "win32") return os.freemem();
  // Windows fails allocations at its commit limit, often with RAM still free.
  // WMI is queried directly because a PowerShell 7 parent breaks module loading.
  const query =
    "([wmisearcher]'SELECT FreeVirtualMemory FROM Win32_OperatingSystem').Get() | ForEach-Object { $_.FreeVirtualMemory }";
  try {
    const kib = Number.parseInt(
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", query], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 10_000,
        windowsHide: true,
      }),
      10,
    );
    return Number.isInteger(kib) ? kib * 1024 : 0;
  } catch {
    return 0;
  }
}

/**
 * Decides whether a queued heavy run may use one slot beyond the default.
 * Returns undefined where the count is fixed: an explicit slot setting, the
 * fast lane, small machines, WSL2 guests, which cannot see host memory, and a
 * shared CARGO_TARGET_DIR, where two builds would overwrite each other's output.
 */
export function createSpareSlot(
  env = process.env,
  {
    lane = "heavy",
    cpus = os.availableParallelism(),
    wsl = isWslEnvironment(env),
    freeBytes = allocatableBytes,
    now = Date.now,
  } = {},
) {
  if (lane !== "heavy" || env.PORACODE_HEAVY_GATE_SLOTS?.trim()) return undefined;
  if (cpus < SPARE_SLOT_MIN_CPUS || wsl || env.CARGO_TARGET_DIR?.trim()) return undefined;
  let nextCheck = 0;
  const spare = {
    note: "",
    admits() {
      if (now() < nextCheck) return false;
      nextCheck = now() + SPARE_CHECK_MS;
      const free = freeBytes();
      const admitted = free >= SPARE_SLOT_FREE_BYTES;
      spare.note = admitted
        ? ""
        : ` A second run starts with ${SPARE_SLOT_FREE_BYTES / 1024 ** 3} GB of allocatable memory; ${(free / 1024 ** 3).toFixed(1)} GB is free.`;
      return admitted;
    },
  };
  return spare;
}

export function resolveLaneRoot(root, lane = "heavy") {
  return lane === "fast" ? join(root, "fast") : root;
}

export function defaultCargoBuildJobs(
  env = process.env,
  { cpus = os.availableParallelism(), slots = resolveSlots(env) } = {},
) {
  const explicit = env.CARGO_BUILD_JOBS?.trim();
  if (explicit) return explicit;
  const gatePeers = Number.parseInt(env.PORACODE_HEAVY_GATE_PEERS ?? "", 10);
  if (env.CI && !(Number.isInteger(gatePeers) && gatePeers > 0)) return undefined;
  const concurrency = Math.max(
    1,
    Number.isInteger(slots) && slots > 0 ? slots : DEFAULT_SLOTS,
    Number.isInteger(gatePeers) && gatePeers > 0 ? gatePeers : 1,
  );
  // Leave most logical cores free for parallel coding agents and desktop responsiveness.
  const jobs = Math.max(2, Math.min(4, Math.floor(cpus / 2 / concurrency)));
  return String(jobs);
}

export function localCargoEnv(env = process.env, options = {}) {
  const jobs = defaultCargoBuildJobs(env, options);
  return {
    ...env,
    ...(jobs && !env.CARGO_BUILD_JOBS?.trim() ? { CARGO_BUILD_JOBS: jobs } : {}),
    // Release-derived profiles default to non-incremental. Local helper loops
    // rebuild the same large crates repeatedly; CI starts from a clean checkout.
    ...(env.CI || env.CARGO_PROFILE_CI_RELEASE_INCREMENTAL?.trim()
      ? {}
      : { CARGO_PROFILE_CI_RELEASE_INCREMENTAL: "true" }),
  };
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function gateBypassReason(env = process.env, { lane = "heavy" } = {}) {
  if (env.CI) return "CI";
  if (env.PORACODE_HEAVY_GATE_DISABLE === "1") return "disabled";
  const heavyHolder = Number.parseInt(env.PORACODE_HEAVY_GATE_HELD ?? "", 10);
  if (pidAlive(heavyHolder)) return "held by parent";
  if (lane === "fast") {
    const fastHolder = Number.parseInt(env.PORACODE_FAST_GATE_HELD ?? "", 10);
    if (pidAlive(fastHolder)) return "held by parent";
  }
  return null;
}

export function isWslEnvironment(env = process.env, platform = process.platform) {
  if (platform !== "linux") return false;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  try {
    return /microsoft/iu.test(fs.readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

export function translateWindowsPathForWsl(value, platform = process.platform) {
  if (typeof value !== "string" || platform !== "linux") return value;
  const match = /^([A-Za-z]):[\\/](.*)$/u.exec(value.trim());
  if (!match) return value;
  const drive = match[1].toLowerCase();
  const rest = match[2].replaceAll("\\", "/");
  return `/mnt/${drive}/${rest}`;
}

export function resolveLockRoot(cwd = process.cwd(), env = process.env) {
  const explicit = env.PORACODE_HEAVY_GATE_DIR?.trim();
  if (explicit) {
    return isWslEnvironment(env) ? translateWindowsPathForWsl(explicit) : explicit;
  }
  try {
    const common = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    ).trim();
    if (common) return join(common, "poracode-heavy-gate");
  } catch {
    // Not a git checkout: fall back to a per-machine location.
  }
  return join(os.tmpdir(), "poracode-heavy-gate");
}

function readOwner(slotDir) {
  try {
    return JSON.parse(fs.readFileSync(join(slotDir, "owner.json"), "utf8"));
  } catch {
    return null;
  }
}

export function isStale(
  slotDir,
  {
    now = Date.now(),
    platform = process.platform,
    foreignStaleMs = FOREIGN_HEARTBEAT_STALE_MS,
  } = {},
) {
  const owner = readOwner(slotDir);
  if (owner) {
    if (!owner.platform || owner.platform === platform) {
      return !pidAlive(owner.pid);
    }
    // Cross-OS holder (e.g. Windows <-> WSL2): PIDs live in separate kernels,
    // so judge liveness from the heartbeat file written by the owner's thread.
    for (const candidate of [join(slotDir, "heartbeat"), join(slotDir, "owner.json")]) {
      try {
        return now - fs.statSync(candidate).mtimeMs > foreignStaleMs;
      } catch {
        // Fall through to owner.json or orphan check.
      }
    }
    return true;
  }
  try {
    return now - fs.statSync(slotDir).mtimeMs > ORPHAN_GRACE_MS;
  } catch {
    return false;
  }
}

/** Removes a dead slot. Renaming first lets exactly one waiter win the reclaim. */
function reclaim(slotDir, staleOptions) {
  const trash = `${slotDir}.stale-${process.pid}-${Date.now()}`;
  try {
    fs.renameSync(slotDir, trash);
  } catch {
    return;
  }
  if (!isStale(trash, staleOptions)) {
    // A new live owner took the slot between the check and the rename.
    try {
      fs.renameSync(trash, slotDir);
      return;
    } catch {
      // Lost the slot to another waiter; fall through and discard the copy.
    }
  }
  fs.rmSync(trash, { recursive: true, force: true });
}

/** Every held slot, including a spare one outside the default range. */
function liveSlots(root, staleOptions) {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .filter((name) => /^slot-\d+$/u.test(name))
    .map((name) => join(root, name))
    .filter((dir) => !isStale(dir, staleOptions));
}

/** Returns `{ dir, peers }` when a slot was taken, or `{ holders }` when all are busy. */
export function tryAcquire(root, slots, owner, staleOptions) {
  fs.mkdirSync(root, { recursive: true });
  const record = { platform: process.platform, ...owner };
  const holders = [];
  for (let index = 0; index < slots; index += 1) {
    const dir = join(root, `slot-${index}`);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        fs.mkdirSync(dir);
        fs.writeFileSync(join(dir, "owner.json"), JSON.stringify(record));
        return { dir, peers: liveSlots(root, staleOptions).length };
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        if (attempt === 0 && isStale(dir, staleOptions)) {
          reclaim(dir, staleOptions);
          continue;
        }
        holders.push(readOwner(dir));
        break;
      }
    }
  }
  return { holders };
}

/**
 * Counts holders rather than free directories: a spare holder can outlive the
 * default one, and the free default slot must not admit a run without the check.
 */
function takeSlot(root, slots, owner, spare) {
  const live = liveSlots(root);
  if (live.length < slots) return tryAcquire(root, slots, owner);
  if (live.length === slots && spare?.admits()) return tryAcquire(root, slots + 1, owner);
  return { holders: live.map(readOwner) };
}

export function startHeartbeat(slot, intervalMs = HEARTBEAT_MS) {
  if (!slot?.dir || slot._heartbeatWorker) return;
  const file = join(slot.dir, "heartbeat");
  try {
    fs.writeFileSync(file, String(Date.now()));
  } catch {
    return;
  }
  try {
    const worker = new Worker(HEARTBEAT_WORKER_CODE, {
      eval: true,
      workerData: { file, intervalMs },
    });
    worker.unref();
    slot._heartbeatWorker = worker;
  } catch {
    // Fallback to initial heartbeat write if worker creation fails in restricted environments.
  }
}

export function release(slot) {
  if (!slot) return;
  if (slot._heartbeatWorker) {
    const worker = slot._heartbeatWorker;
    slot._heartbeatWorker = null;
    void worker.terminate();
  }
  fs.rmSync(slot.dir, { recursive: true, force: true });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function describeHolder(holder) {
  if (!holder) return "unknown";
  const osTag =
    holder.platform && holder.platform !== process.platform ? `, ${holder.platform}` : "";
  return `${holder.command ?? "?"} in ${holder.cwd ?? "?"} (pid ${holder.pid}${osTag})`;
}

export async function acquire(
  root,
  slots,
  owner,
  { lane = "heavy", log = console.error, spare } = {},
) {
  let waitingSince = 0;
  let lastReport = 0;
  for (;;) {
    const result = takeSlot(root, slots, owner, spare);
    if (result.dir) {
      if (waitingSince) {
        log(
          `[heavy-run-gate] ${lane === "fast" ? "fast " : ""}slot acquired after ${Math.round((Date.now() - waitingSince) / 1000)}s`,
        );
      }
      return result;
    }
    const now = Date.now();
    if (!waitingSince) waitingSince = now;
    if (now - lastReport >= REPORT_MS) {
      lastReport = now;
      log(
        `[heavy-run-gate] ${result.holders.length} ${lane} run(s) already active; waiting. Held by: ${result.holders
          .map(describeHolder)
          .join("; ")}.${spare?.note ?? ""}`,
      );
    }
    await sleep(POLL_MS);
  }
}

export function acquireSync(
  root,
  slots,
  owner,
  { lane = "heavy", log = console.error, spare } = {},
) {
  let waitingSince = 0;
  let lastReport = 0;
  for (;;) {
    const result = takeSlot(root, slots, owner, spare);
    if (result.dir) {
      if (waitingSince) {
        log(
          `[heavy-run-gate] ${lane === "fast" ? "fast " : ""}slot acquired after ${Math.round((Date.now() - waitingSince) / 1000)}s`,
        );
      }
      return result;
    }
    const now = Date.now();
    if (!waitingSince) waitingSince = now;
    if (now - lastReport >= REPORT_MS) {
      lastReport = now;
      log(
        `[heavy-run-gate] ${result.holders.length} ${lane} run(s) already active; waiting. Held by: ${result.holders
          .map(describeHolder)
          .join("; ")}.${spare?.note ?? ""}`,
      );
    }
    sleepSync(POLL_MS);
  }
}

function gateChildEnv(lane, slots, peers, env) {
  const localThreads = String(Math.max(2, Math.min(4, Math.floor(os.availableParallelism() / 2))));
  const threadCaps = env.CI
    ? {}
    : {
        ...(!env.RAYON_NUM_THREADS?.trim() ? { RAYON_NUM_THREADS: localThreads } : {}),
      };
  if (lane === "fast") {
    return {
      PORACODE_FAST_GATE_HELD: String(process.pid),
      PORACODE_FAST_GATE_SLOTS: String(slots),
      ...threadCaps,
    };
  }
  const cargoJobs = defaultCargoBuildJobs(env, { slots });
  return {
    PORACODE_HEAVY_GATE_HELD: String(process.pid),
    PORACODE_HEAVY_GATE_SLOTS: String(slots),
    PORACODE_HEAVY_GATE_PEERS: String(peers),
    ...threadCaps,
    ...(cargoJobs && !env.CARGO_BUILD_JOBS?.trim() ? { CARGO_BUILD_JOBS: cargoJobs } : {}),
  };
}

/**
 * Acquires a gate slot (unless bypassed), invokes `fn(extraEnv)` with the gate
 * environment variables, and always releases the slot on completion, throw, or
 * process exit.
 */
export async function withHeavyGate(
  fn,
  { command = "gated-task", cwd = process.cwd(), env = process.env, lockRoot, lane = "heavy" } = {},
) {
  if (gateBypassReason(env, { lane })) return fn({});

  const slots = resolveSlots(env, { lane });
  const owner = {
    pid: process.pid,
    platform: process.platform,
    cwd,
    command,
    lane,
    startedAt: new Date().toISOString(),
  };
  const root = resolveLaneRoot(lockRoot ?? resolveLockRoot(cwd, env), lane);
  let slot = null;
  const dropSlot = () => {
    if (slot) release(slot);
    slot = null;
  };
  // While queued there is no running task to unwind, so a signal leaves the queue.
  const abort = (code) => () => {
    dropSlot();
    process.exit(code);
  };
  const onInt = abort(130);
  const onTerm = abort(143);
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  process.on("exit", dropSlot);
  try {
    slot = await acquire(root, slots, owner, { lane, spare: createSpareSlot(env, { lane }) });
    startHeartbeat(slot);
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    return await fn(gateChildEnv(lane, slots, slot.peers, env));
  } finally {
    dropSlot();
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    process.off("exit", dropSlot);
  }
}

/**
 * Synchronous gate wrapper for CLI helpers that execute synchronously (such as
 * `native-helper-prepare.mjs`). Uses `Atomics.wait` (0% CPU) while waiting and
 * a worker-thread heartbeat while holding the slot.
 */
export function withHeavyGateSync(
  fn,
  { command = "gated-task", cwd = process.cwd(), env = process.env, lockRoot, lane = "heavy" } = {},
) {
  if (gateBypassReason(env, { lane })) return fn({});

  const slots = resolveSlots(env, { lane });
  const owner = {
    pid: process.pid,
    platform: process.platform,
    cwd,
    command,
    lane,
    startedAt: new Date().toISOString(),
  };
  const root = resolveLaneRoot(lockRoot ?? resolveLockRoot(cwd, env), lane);
  let slot = null;
  const dropSlot = () => {
    if (slot) release(slot);
    slot = null;
  };
  process.on("exit", dropSlot);
  try {
    slot = acquireSync(root, slots, owner, { lane, spare: createSpareSlot(env, { lane }) });
    startHeartbeat(slot);
    return fn(gateChildEnv(lane, slots, slot.peers, env));
  } finally {
    dropSlot();
    process.off("exit", dropSlot);
  }
}

/** Runs `command` once a slot is free (or immediately when the gate is bypassed). */
export async function runGated(
  command,
  args,
  { env = process.env, cwd = process.cwd(), lane = "heavy", lockRoot } = {},
) {
  return withHeavyGate(
    (extraEnv) =>
      new Promise((resolve, reject) => {
        const child = spawn(command, args, {
          cwd,
          stdio: "inherit",
          windowsHide: true,
          env: { ...env, ...extraEnv },
        });
        const forward = (signal) => () => child.kill(signal);
        const onInt = forward("SIGINT");
        const onTerm = forward("SIGTERM");
        process.on("SIGINT", onInt);
        process.on("SIGTERM", onTerm);
        child.once("error", reject);
        child.once("close", (code, signal) => {
          process.off("SIGINT", onInt);
          process.off("SIGTERM", onTerm);
          resolve(code ?? (signal ? 1 : 0));
        });
      }),
    { command: [command, ...args].slice(0, 4).join(" "), cwd, env, lane, lockRoot },
  );
}

/** Translates a host-recorded gate root when running inside WSL2 on Windows. */
export function resolveSharedGuestGateRoot(
  hostGateRoot,
  fallbackRoot,
  {
    env = process.env,
    platform = process.platform,
    wsl = isWslEnvironment(env, platform),
    pathExists = fs.existsSync,
  } = {},
) {
  if (env.PORACODE_HEAVY_GATE_DIR?.trim()) {
    return resolveLockRoot(process.cwd(), env);
  }
  if (wsl && typeof hostGateRoot === "string" && hostGateRoot.trim()) {
    const translated = translateWindowsPathForWsl(hostGateRoot, platform);
    if (pathExists(dirname(translated))) return translated;
  }
  return fallbackRoot;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let lane = "heavy";
  const rawArgs = process.argv.slice(2);
  let cursor = 0;
  while (cursor < rawArgs.length && rawArgs[cursor] !== "--") {
    if (rawArgs[cursor] === "--lane") {
      lane = rawArgs[cursor + 1] ?? "";
      cursor += 2;
    } else if (rawArgs[cursor].startsWith("--lane=")) {
      lane = rawArgs[cursor].slice("--lane=".length);
      cursor += 1;
    } else {
      break;
    }
  }
  if (lane !== "heavy" && lane !== "fast") {
    console.error(`Unknown --lane "${lane}". Expected "heavy" or "fast".`);
    process.exit(2);
  }
  const rest = rawArgs[cursor] === "--" ? rawArgs.slice(cursor + 1) : rawArgs.slice(cursor);
  const [command, ...args] = rest;
  if (!command) {
    console.error(
      "usage: node scripts/heavy-run-gate.mjs [--lane heavy|fast] -- <command> [args...]",
    );
    process.exit(2);
  }
  process.exit(await runGated(command, args, { lane }));
}
