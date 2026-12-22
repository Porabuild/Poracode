import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_FAST_SLOTS,
  DEFAULT_SLOTS,
  acquire,
  defaultCargoBuildJobs,
  gateBypassReason,
  isStale,
  localCargoEnv,
  release,
  resolveLaneRoot,
  resolveLockRoot,
  resolveSharedGuestGateRoot,
  resolveSlots,
  translateWindowsPathForWsl,
  tryAcquire,
  withHeavyGate,
  withHeavyGateSync,
} from "./heavy-run-gate.mjs";

const gate = fileURLToPath(new URL("./heavy-run-gate.mjs", import.meta.url));
const owner = (pid = process.pid, extra = {}) => ({ pid, cwd: "x", command: "y", ...extra });
const tempRoot = (t) => {
  const root = fs.mkdtempSync(join(os.tmpdir(), "heavy-gate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};

await test("slots are bounded and released slots are reusable", (t) => {
  const root = tempRoot(t);
  const first = tryAcquire(root, 2, owner());
  const second = tryAcquire(root, 2, owner());
  assert.equal(first.peers, 1);
  assert.equal(second.peers, 2);
  assert.equal(tryAcquire(root, 2, owner()).dir, undefined);
  release(first);
  assert.ok(tryAcquire(root, 2, owner()).dir);
});

await test("a slot owned by a dead pid is reclaimed", (t) => {
  const root = tempRoot(t);
  const deadPid = 2 ** 22 + 12345;
  const dead = tryAcquire(root, 1, owner(deadPid));
  assert.ok(dead.dir);
  assert.ok(tryAcquire(root, 1, owner()).dir);
});

await test("a slot owned by a live pid is never reclaimed", (t) => {
  const root = tempRoot(t);
  assert.ok(tryAcquire(root, 1, owner()).dir);
  const blocked = tryAcquire(root, 1, owner());
  assert.equal(blocked.dir, undefined);
  assert.equal(blocked.holders[0].pid, process.pid);
});

await test("cross-OS holders use heartbeat age instead of local pid liveness", (t) => {
  const root = tempRoot(t);
  const foreignOs = process.platform === "win32" ? "linux" : "win32";
  const deadLocalPid = 2 ** 22 + 54321;
  const held = tryAcquire(root, 1, owner(deadLocalPid, { platform: foreignOs }));
  assert.ok(held.dir);
  const heartbeat = join(held.dir, "heartbeat");
  fs.writeFileSync(heartbeat, String(Date.now()));

  // Even though deadLocalPid does not exist in our kernel, a fresh heartbeat keeps the slot live.
  assert.equal(isStale(held.dir, { now: Date.now(), foreignStaleMs: 30_000 }), false);
  assert.equal(tryAcquire(root, 1, owner()).dir, undefined);

  // Once the heartbeat ages past the stale threshold, the slot is reclaimed.
  const oldTime = new Date(Date.now() - 60_000);
  fs.utimesSync(heartbeat, oldTime, oldTime);
  assert.equal(isStale(held.dir, { now: Date.now(), foreignStaleMs: 30_000 }), true);
  const reclaimed = tryAcquire(root, 1, owner());
  assert.ok(reclaimed.dir);
  release(reclaimed);
});

await test("acquire waits for a release", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const root = tempRoot(t);
  const held = tryAcquire(root, 1, owner());
  const logs = [];
  const waiting = acquire(root, 1, owner(), { log: (line) => logs.push(line) });
  assert.match(logs[0], /waiting/);
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.equal(tryAcquire(root, 1, owner()).dir, undefined);

  release(held);
  t.mock.timers.tick(500);
  const slot = await waiting;
  assert.ok(slot.dir);
  assert.match(logs[1], /slot acquired after 1s/);
});

await test("bypass rules, slot parsing, fast lane isolation, and cargo job caps", () => {
  assert.equal(DEFAULT_SLOTS, 1);
  assert.equal(DEFAULT_FAST_SLOTS, 1);
  assert.equal(gateBypassReason({ CI: "1" }), "CI");
  assert.equal(gateBypassReason({ PORACODE_HEAVY_GATE_DISABLE: "1" }), "disabled");
  assert.equal(
    gateBypassReason({ PORACODE_HEAVY_GATE_HELD: String(process.pid) }),
    "held by parent",
  );
  assert.equal(
    gateBypassReason({ PORACODE_HEAVY_GATE_HELD: String(process.pid) }, { lane: "fast" }),
    "held by parent",
  );
  assert.equal(
    gateBypassReason({ PORACODE_FAST_GATE_HELD: String(process.pid) }, { lane: "fast" }),
    "held by parent",
  );
  // A fast-lane holder must not bypass a nested heavy-lane task.
  assert.equal(
    gateBypassReason({ PORACODE_FAST_GATE_HELD: String(process.pid) }, { lane: "heavy" }),
    null,
  );
  assert.equal(gateBypassReason({ PORACODE_HEAVY_GATE_HELD: "999999999" }), null);

  assert.equal(resolveSlots({}), 1);
  assert.equal(resolveSlots({ PORACODE_HEAVY_GATE_SLOTS: "3" }), 3);
  assert.equal(resolveSlots({ PORACODE_HEAVY_GATE_SLOTS: "0" }), 1);
  assert.equal(resolveSlots({}, { lane: "fast" }), 1);
  assert.equal(resolveSlots({ PORACODE_FAST_GATE_SLOTS: "4" }, { lane: "fast" }), 4);

  assert.equal(defaultCargoBuildJobs({ CARGO_BUILD_JOBS: "5" }, { cpus: 16 }), "5");
  assert.equal(defaultCargoBuildJobs({ CI: "true" }, { cpus: 16 }), undefined);
  assert.equal(defaultCargoBuildJobs({}, { cpus: 16, slots: 1 }), "4");
  assert.equal(defaultCargoBuildJobs({}, { cpus: 8, slots: 1 }), "4");
  assert.equal(defaultCargoBuildJobs({}, { cpus: 16, slots: 2 }), "4");
  assert.equal(defaultCargoBuildJobs({}, { cpus: 4, slots: 2 }), "2");
  assert.equal(localCargoEnv({}, { cpus: 16, slots: 1 }).CARGO_BUILD_JOBS, "4");
  assert.equal(localCargoEnv({ CARGO_BUILD_JOBS: "3" }, { cpus: 16 }).CARGO_BUILD_JOBS, "3");
});

await test("WSL path translation and shared guest gate root resolution", (t) => {
  assert.equal(
    translateWindowsPathForWsl("E:\\work\\lightcode\\.git\\poracode-heavy-gate", "linux"),
    "/mnt/e/work/lightcode/.git/poracode-heavy-gate",
  );
  assert.equal(
    translateWindowsPathForWsl("C:/Users/dev/repo/.git/poracode-heavy-gate", "linux"),
    "/mnt/c/Users/dev/repo/.git/poracode-heavy-gate",
  );
  assert.equal(
    translateWindowsPathForWsl("E:\\work\\lightcode\\.git\\poracode-heavy-gate", "win32"),
    "E:\\work\\lightcode\\.git\\poracode-heavy-gate",
  );

  const root = tempRoot(t);
  assert.equal(
    resolveLockRoot(root, { PORACODE_HEAVY_GATE_DIR: join(root, "custom") }),
    join(root, "custom"),
  );
  const shared = "E:\\work\\lightcode\\.git\\poracode-heavy-gate";
  assert.equal(
    resolveSharedGuestGateRoot(shared, join(root, "fallback"), {
      env: {},
      platform: "linux",
      wsl: true,
      pathExists: (candidate) => candidate.replaceAll("\\", "/") === "/mnt/e/work/lightcode/.git",
    }),
    "/mnt/e/work/lightcode/.git/poracode-heavy-gate",
  );
  assert.equal(
    resolveSharedGuestGateRoot(shared, join(root, "fallback"), {
      env: {},
      platform: "linux",
      wsl: true,
      pathExists: () => false,
    }),
    join(root, "fallback"),
  );
  assert.equal(
    resolveSharedGuestGateRoot(shared, join(root, "fallback"), {
      env: {},
      platform: "darwin",
      wsl: false,
      pathExists: () => true,
    }),
    join(root, "fallback"),
  );
});

const runCli = (args, env, cwd) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [gate, ...args], {
      cwd,
      env: {
        ...process.env,
        CI: "",
        PORACODE_HEAVY_GATE_DISABLE: "",
        PORACODE_HEAVY_GATE_HELD: "",
        PORACODE_FAST_GATE_HELD: "",
        CARGO_BUILD_JOBS: "",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.on("close", (code) => resolve({ code, stdout: stdout.trim() }));
  });

await test("CLI propagates the exit code and tells the child about its peers", async (t) => {
  const root = tempRoot(t);
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  const probe =
    "process.stdout.write([process.env.PORACODE_HEAVY_GATE_PEERS, process.env.CARGO_BUILD_JOBS].join('/')); process.exit(7)";
  const result = await runCli(["--", process.execPath, "-e", probe], {}, root);
  assert.equal(result.code, 7);
  const [peers, jobs] = result.stdout.split("/");
  assert.ok(Number(peers) >= 1);
  assert.ok(Number(jobs) >= 2);
});

await test("CLI fast lane runs even while the heavy lane is occupied", async (t) => {
  const root = tempRoot(t);
  const gateDir = join(root, "gate");
  const held = tryAcquire(gateDir, 1, owner());
  try {
    const probe = "process.stdout.write(process.env.PORACODE_FAST_GATE_HELD || 'none')";
    const result = await runCli(
      ["--lane", "fast", "--", process.execPath, "-e", probe],
      { PORACODE_HEAVY_GATE_DIR: gateDir },
      root,
    );
    assert.equal(result.code, 0);
    assert.ok(Number(result.stdout) > 0);
  } finally {
    release(held);
  }
});

await test("CLI runs a nested gated command directly under a live holder", async () => {
  const probe = "process.stdout.write(process.env.PORACODE_HEAVY_GATE_PEERS || 'none')";
  const result = await runCli(["--", process.execPath, "-e", probe], {
    PORACODE_HEAVY_GATE_HELD: String(process.pid),
    PORACODE_HEAVY_GATE_PEERS: "",
  });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "none");
});

await test("withHeavyGate acquires, exposes gate env, isolates lanes, and releases even on throw", async (t) => {
  const root = tempRoot(t);
  let seenEnv = null;
  const value = await withHeavyGate(
    async (extraEnv) => {
      seenEnv = extraEnv;
      assert.equal(tryAcquire(root, 1, owner()).dir, undefined);
      // Fast lane stays free while the heavy lane is held.
      const fastSlot = tryAcquire(resolveLaneRoot(root, "fast"), 2, owner());
      assert.ok(fastSlot.dir);
      release(fastSlot);
      return "ok";
    },
    {
      command: "unit-test",
      lockRoot: root,
      env: { PORACODE_HEAVY_GATE_SLOTS: "1" },
    },
  );
  assert.equal(value, "ok");
  assert.equal(seenEnv.PORACODE_HEAVY_GATE_HELD, String(process.pid));
  assert.equal(seenEnv.PORACODE_HEAVY_GATE_PEERS, "1");
  assert.ok(Number(seenEnv.CARGO_BUILD_JOBS) >= 2);
  const after = tryAcquire(root, 1, owner());
  assert.ok(after.dir);
  release(after);

  await assert.rejects(
    withHeavyGate(
      async () => {
        throw new Error("boom");
      },
      { command: "unit-fail", lockRoot: root, env: { PORACODE_HEAVY_GATE_SLOTS: "1" } },
    ),
    /boom/,
  );
  const afterThrow = tryAcquire(root, 1, owner());
  assert.ok(afterThrow.dir);
  release(afterThrow);
});

await test("withHeavyGateSync acquires, exposes gate env, and releases even on throw", (t) => {
  const root = tempRoot(t);
  let seenEnv = null;
  const result = withHeavyGateSync(
    (extraEnv) => {
      seenEnv = extraEnv;
      assert.equal(tryAcquire(root, 1, owner()).dir, undefined);
      return "sync-ok";
    },
    { command: "sync-test", lockRoot: root, env: { PORACODE_HEAVY_GATE_SLOTS: "1" } },
  );
  assert.equal(result, "sync-ok");
  assert.equal(seenEnv.PORACODE_HEAVY_GATE_HELD, String(process.pid));
  assert.ok(Number(seenEnv.CARGO_BUILD_JOBS) >= 2);
  const after = tryAcquire(root, 1, owner());
  assert.ok(after.dir);
  release(after);

  assert.throws(
    () =>
      withHeavyGateSync(
        () => {
          throw new Error("sync-boom");
        },
        { command: "sync-fail", lockRoot: root, env: { PORACODE_HEAVY_GATE_SLOTS: "1" } },
      ),
    /sync-boom/,
  );
  const afterThrow = tryAcquire(root, 1, owner());
  assert.ok(afterThrow.dir);
  release(afterThrow);
});
