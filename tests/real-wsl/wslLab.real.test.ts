// Fail-closed real-WSL qualification scenarios, driven against the lab that
// scripts/ci-windows-wsl-lab.mjs provisions: an ASCII-named Ubuntu 24.04
// primary plus a second distro whose name carries spaces and non-ASCII
// characters — the shapes real users create and production code must survive.
//
// Every scenario goes through the native Rust `--wsl-staging-v1` service inside
// `poracode-hostd` plus direct `wsl.exe` distro probes via `./helpers/lab`.
//
// Gating: without PORACODE_WSL_LAB=1 everything skips (macOS dev machines);
// with the flag set, any lab defect fails the run instead of skipping.
// Scenarios register through `test` directly and open with `skipIfDisabled`
// so the vitest lint rules see a plain test structure.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { afterAll, expect, test, type TestContext } from "vitest";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { getWslLocationHostFsPath, toWslUncPath, wslLinuxToHostFsPath } from "@/shared/wsl";
import {
  guestTcpProbeArgs,
  listRegisteredDistros,
  resolveRealWslGate,
  runInDistro,
  startTcpPayloadServer,
  terminateDistro,
  type RealWslGate,
} from "./helpers/lab";

const gate: RealWslGate = resolveRealWslGate(process.env);

// ── Harness: skip guard + evidence ledger ───────────────────────────────────

interface EvidenceRow {
  name: string;
  ok: boolean;
  ms: number;
  detail: Record<string, unknown>;
}

const evidence: EvidenceRow[] = [];

/** Skip with a note on ordinary hosts; the caller returns immediately. */
function skipIfDisabled(ctx: TestContext): boolean {
  if (gate.enabled) return false;
  ctx.skip(gate.skipReason ?? "real-WSL lab disabled");
  return true;
}

function startedRow(): number {
  return performance.now();
}

function passRow(name: string, started: number, detail: Record<string, unknown> = {}): void {
  evidence.push({ name, ok: true, ms: Math.round(performance.now() - started), detail });
}

function failRow(name: string, started: number, error: unknown): void {
  evidence.push({
    name,
    ok: false,
    ms: Math.round(performance.now() - started),
    detail: { error: error instanceof Error ? error.message : String(error) },
  });
}

/** Run `fn` under the evidence ledger; rethrows after recording the failure. */
async function ledger(name: string, started: number, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passRow(name, started);
  } catch (error) {
    failRow(name, started, error);
    throw error;
  }
}

afterAll(() => {
  if (!gate.enabled || !gate.evidenceDir) return;
  writeFileSync(
    join(gate.evidenceDir, "suite-evidence.json"),
    `${JSON.stringify({ mode: gate.lab?.mode, rows: evidence }, null, 2)}\n`,
    "utf8",
  );
});

// ── Shared helpers ──────────────────────────────────────────────────────────

function enabledDistro(role: "primary" | "secondary"): string {
  const lab = gate.lab;
  if (!gate.enabled || !lab) throw new Error("the lab must be enabled inside a scenario");
  const distro = lab.distros.find((entry) => entry.role === role);
  if (!distro) throw new Error(`lab has no ${role} distro`);
  return distro.name;
}

interface StagingReplyBase {
  id?: string;
  ok: boolean;
  error?: string;
}

interface UncPathReply extends StagingReplyBase {
  distro: string;
  linuxPath: string;
  uncPath: string;
}

interface ProjectLocationReply extends StagingReplyBase {
  kind: "wsl";
  distro: string;
  linuxPath: string;
  uncPath: string;
  hostFsPath: string;
}

interface StageReply extends StagingReplyBase {
  contentKey: string;
  generationDir: string;
  reused: boolean;
  stagedPaths: Record<string, string>;
}

interface PruneReply extends StagingReplyBase {
  kept: string[];
  removed: string[];
  removedCount: number;
}

interface WslCommandSpecReply extends StagingReplyBase {
  program: string;
  args: string[];
}

interface HostAccessCandidate {
  kind: "gateway" | "loopback";
  ip: string;
  url?: string;
}

interface HostAccessReply extends StagingReplyBase {
  distro: string;
  port?: number;
  kind: "gateway" | "loopback" | "none";
  ip: string | null;
  nameservers: string[];
  candidates: HostAccessCandidate[];
}

interface PendingCall {
  resolve: (value: StagingReplyBase) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Lightweight NDJSON client around `poracode-hostd --wsl-staging-v1`.
 * Fails closed when `poracode-hostd` is missing or refuses `--wsl-staging-v1`
 * while `PORACODE_WSL_LAB=1` is enabled.
 */
class HostdWslStagingClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly rl: ReadlineInterface;
  private readonly pending = new Map<string, PendingCall>();
  private readonly stderrLines: string[] = [];
  private seq = 0;
  private closed = false;

  private constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    this.rl = createInterface({ input: child.stdout });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) this.stderrLines.push(text);
    });
    this.rl.on("line", (line) => {
      let parsed: StagingReplyBase;
      try {
        parsed = JSON.parse(line) as StagingReplyBase;
      } catch {
        return;
      }
      if (!parsed.id) return;
      const entry = this.pending.get(parsed.id);
      if (!entry) return;
      this.pending.delete(parsed.id);
      clearTimeout(entry.timer);
      entry.resolve(parsed);
    });
    child.on("exit", (code, signal) => {
      this.closed = true;
      const detail = this.stderrLines.join(" | ");
      const reason = new Error(
        `poracode-hostd --wsl-staging-v1 exited unexpectedly (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail}` : ""}`,
      );
      for (const [id, entry] of this.pending) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(reason);
      }
    });
  }

  static async start(): Promise<HostdWslStagingClient> {
    const binary = tryResolveHostdBinary();
    if (!binary) {
      throw new Error(
        "poracode-hostd binary is unavailable for PORACODE_WSL_LAB=1; set PORACODE_HOSTD_BIN or run bun run prepare:hostd",
      );
    }
    const child = spawn(binary, ["--wsl-staging-v1"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const client = new HostdWslStagingClient(child);
    try {
      await client.ping();
    } catch (error) {
      await client.dispose();
      throw error;
    }
    return client;
  }

  private async request<T extends StagingReplyBase>(
    payload: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<T> {
    if (this.closed) {
      throw new Error("poracode-hostd --wsl-staging-v1 process is already closed");
    }
    const id = `req-${String(++this.seq)}`;
    const reply = await new Promise<StagingReplyBase>((resolveReply, rejectReply) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReply(new Error(`--wsl-staging-v1 request ${id} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveReply, reject: rejectReply, timer });
      this.child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`, (writeError) => {
        if (!writeError) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        rejectReply(writeError);
      });
    });
    if (!reply.ok) {
      throw new Error(reply.error ?? "poracode-hostd --wsl-staging-v1 request failed");
    }
    return reply as T;
  }

  async ping(): Promise<void> {
    await this.request({ op: "ping" }, 15_000);
  }

  uncPath(distro: string, linuxPath: string): Promise<UncPathReply> {
    return this.request<UncPathReply>({ op: "uncPath", distro, linuxPath });
  }

  projectLocation(distro: string, windowsPath: string): Promise<ProjectLocationReply> {
    return this.request<ProjectLocationReply>({ op: "projectLocation", distro, windowsPath });
  }

  stage(
    stagingRoot: string,
    artifacts: readonly { name: string; sourcePath: string }[],
  ): Promise<StageReply> {
    return this.request<StageReply>({ op: "stage", stagingRoot, artifacts }, 60_000);
  }

  prune(stagingRoot: string, keepCount: number): Promise<PruneReply> {
    return this.request<PruneReply>({ op: "prune", stagingRoot, keepCount });
  }

  wslCommandSpec(
    distro: string,
    tool: "wslexec" | "wslfs",
    stagedPath: string,
    args: readonly string[] = [],
  ): Promise<WslCommandSpecReply> {
    return this.request<WslCommandSpecReply>({
      op: "wslCommandSpec",
      distro,
      tool,
      stagedPath,
      args,
    });
  }

  hostAccess(distro: string, port?: number, resolvConfText?: string): Promise<HostAccessReply> {
    return this.request<HostAccessReply>({
      op: "hostAccess",
      distro,
      ...(port !== undefined ? { port } : {}),
      ...(resolvConfText !== undefined ? { resolvConfText } : {}),
    });
  }

  async dispose(): Promise<void> {
    this.rl.close();
    if (this.closed) return;
    this.child.stdin.end();
    await new Promise<void>((resolveDispose) => {
      const killTimer = setTimeout(() => {
        if (!this.closed) this.child.kill("SIGKILL");
        resolveDispose();
      }, 2_000);
      this.child.once("exit", () => {
        clearTimeout(killTimer);
        resolveDispose();
      });
    });
  }
}

// ── 1. Cold boot + stop/restart through wsl.exe probes ──────────────────────

test("cold boot and stop/restart via distro probes", async (ctx) => {
  if (skipIfDisabled(ctx)) return;
  const started = startedRow();
  await ledger("cold-boot", started, async () => {
    const distro = enabledDistro("primary");

    // The manifest must match reality, and both names — including the
    // space/Unicode one — must survive wsl.exe's UTF-16LE list decoding.
    const registered = await listRegisteredDistros();
    expect(registered).toContain(distro);
    expect(registered).toContain(enabledDistro("secondary"));

    const archProbe = await runInDistro(distro, ["uname", "-m"], { timeoutMs: 15_000 });
    expect(["x86_64", "amd64", "aarch64", "arm64"]).toContain(archProbe.stdout.trim());

    const warmMarker = await runInDistro(distro, ["sh", "-c", "printf warm-boot-marker"], {
      timeoutMs: 15_000,
    });
    expect(warmMarker.stdout).toContain("warm-boot-marker");

    await terminateDistro(distro);
    const coldStarted = performance.now();
    const coldMarker = await runInDistro(
      distro,
      ["sh", "-c", "printf cold-boot-marker; uname -r"],
      { timeoutMs: 15_000 },
    );
    expect(coldMarker.stdout).toContain("cold-boot-marker");
    const coldBootMs = Math.round(performance.now() - coldStarted);

    // Stop/restart must be repeatable within the 15s bootstrap probe budget.
    await terminateDistro(distro);
    const secondMarker = await runInDistro(distro, ["sh", "-c", "printf restart-marker"], {
      timeoutMs: 15_000,
    });
    expect(secondMarker.stdout).toContain("restart-marker");

    passRow("cold-boot-ms", coldStarted, {
      coldBootMs,
      bound: 15_000,
      note: "production bootstrap probe budget",
    });
  });
});

// ── 2. Unicode/space distro: project location + UNC staging round-trips ─────

test("unicode/space distro: project location translation and UNC staging round-trips", async (ctx) => {
  if (skipIfDisabled(ctx)) return;
  const started = startedRow();
  const staging = await HostdWslStagingClient.start();
  const hostDir = mkdtempSync(join(tmpdir(), "poracode-wsl-lab-ünïcodé dir-"));
  const sourceDir = mkdtempSync(join(tmpdir(), "poracode-wsl-lab-src-"));
  try {
    await ledger("unicode-unc-roundtrip", started, async () => {
      const distro = enabledDistro("secondary");
      const nativeHostDir = realpathSync.native(hostDir);
      const markerName = "grüße 日本語.txt";
      const markerContent = "pängu-lab-roundtrip";
      writeFileSync(join(nativeHostDir, markerName), markerContent, "utf8");

      const location = await staging.projectLocation(distro, nativeHostDir);
      expect(location.distro).toBe(distro);
      expect(location.linuxPath.startsWith("/mnt/")).toBe(true);
      expect(location.uncPath.startsWith("\\\\wsl.localhost\\")).toBe(true);
      expect(location.hostFsPath.toLowerCase()).toBe(nativeHostDir.toLowerCase());

      const linuxMarker = `${location.linuxPath}/${markerName}`;
      const viaDistro = await runInDistro(distro, ["cat", linuxMarker]);
      expect(viaDistro.stdout).toContain(markerContent);

      // The host fs path of a DrvFs-backed project is the native Windows path:
      // \\wsl.localhost\<distro>\mnt\c\... loops through 9P and is refused.
      const hostRoot = getWslLocationHostFsPath({
        kind: "wsl",
        distro: location.distro,
        linuxPath: location.linuxPath,
        uncPath: location.uncPath,
      });
      expect(hostRoot.toLowerCase()).toBe(nativeHostDir.toLowerCase());
      expect(readFileSync(join(hostRoot, markerName), "utf8")).toBe(markerContent);

      // Host -> guest over UNC still round-trips for a native WSL path.
      const nativeDir = `/tmp/poracode-lab-ünï-${Date.now()}`;
      const nativeMarker = `${nativeDir}/${markerName}`;
      await runInDistro(distro, ["mkdir", "-p", nativeDir]);
      await runInDistro(distro, [
        "sh",
        "-c",
        'printf %s "$1" > "$2"',
        "sh",
        markerContent,
        nativeMarker,
      ]);
      const uncMarker = await staging.uncPath(distro, nativeMarker);
      expect(uncMarker.uncPath).toBe(toWslUncPath(distro, nativeMarker));
      expect(readFileSync(uncMarker.uncPath, "utf8")).toBe(markerContent);
      await runInDistro(distro, ["rm", "-rf", nativeDir]);

      // Atomic content-keyed staging + reuse + pruning through `--wsl-staging-v1`.
      const binV1 = join(sourceDir, "poracode-wslexec-v1");
      const binV2 = join(sourceDir, "poracode-wslexec-v2");
      writeFileSync(binV1, "wslexec-lab-payload-v1", "utf8");
      writeFileSync(binV2, "wslexec-lab-payload-v2", "utf8");

      const uncStagingBase = `/tmp/poracode-lab-helpers-${Date.now()}`;
      const uncStagingRoot = (await staging.uncPath(distro, uncStagingBase)).uncPath;
      const firstStage = await staging.stage(uncStagingRoot, [
        { name: "poracode-wslexec", sourcePath: binV1 },
      ]);
      expect(firstStage.reused).toBe(false);
      const linuxHelperPath = `${uncStagingBase}/${firstStage.contentKey}/poracode-wslexec`;
      expect(existsSync(wslLinuxToHostFsPath(distro, linuxHelperPath))).toBe(true);
      const inDistroHelper = await runInDistro(distro, ["cat", linuxHelperPath]);
      expect(inDistroHelper.stdout).toBe("wslexec-lab-payload-v1");

      const reusedStage = await staging.stage(uncStagingRoot, [
        { name: "poracode-wslexec", sourcePath: binV1 },
      ]);
      expect(reusedStage.reused).toBe(true);
      expect(reusedStage.contentKey).toBe(firstStage.contentKey);

      const secondStage = await staging.stage(uncStagingRoot, [
        { name: "poracode-wslexec", sourcePath: binV2 },
      ]);
      expect(secondStage.reused).toBe(false);
      expect(secondStage.contentKey).not.toBe(firstStage.contentKey);

      const pruned = await staging.prune(uncStagingRoot, 1);
      expect(pruned.kept).toHaveLength(1);
      expect(pruned.removedCount).toBeGreaterThanOrEqual(1);

      const wslexecSpec = await staging.wslCommandSpec(distro, "wslexec", linuxHelperPath, [
        "--hello",
      ]);
      expect(wslexecSpec.program).toBe("wsl.exe");
      expect(wslexecSpec.args).toContain(distro);
      expect(wslexecSpec.args).toContain(linuxHelperPath);

      const wslfsSpec = await staging.wslCommandSpec(
        distro,
        "wslfs",
        `${uncStagingBase}/${secondStage.contentKey}`,
        ["--stdio"],
      );
      expect(wslfsSpec.program).toBe("wsl.exe");
      expect(wslfsSpec.args.some((arg) => arg.endsWith("/poracode-wslfs"))).toBe(true);

      await runInDistro(distro, ["rm", "-rf", uncStagingBase]);
    });
  } finally {
    rmSync(hostDir, { recursive: true, force: true });
    rmSync(sourceDir, { recursive: true, force: true });
    await staging.dispose();
  }
});

// ── 3. Host reachability in the lab's real networking mode ──────────────────

function hostAccessIpForMode(mode: "nat" | "mirrored", access: HostAccessReply): string {
  if (mode === "nat") {
    if (access.kind !== "gateway" || !access.ip) {
      throw new Error(`NAT lab resolved host access as ${access.kind}, expected gateway`);
    }
    return access.ip;
  }
  if (access.kind !== "loopback") {
    throw new Error(`mirrored lab resolved host access as ${access.kind}, expected loopback`);
  }
  return access.ip ?? "127.0.0.1";
}

test("host reachability matches the lab networking mode", async (ctx) => {
  if (skipIfDisabled(ctx)) return;
  const started = startedRow();
  const staging = await HostdWslStagingClient.start();
  try {
    await ledger("host-reachability", started, async () => {
      const lab = gate.lab;
      if (!lab) throw new Error("unreachable: enabled runs always have the manifest");
      const distro = enabledDistro("primary");

      const access = await staging.hostAccess(distro, lab.reachabilityPort || 0);
      const targetIp = hostAccessIpForMode(lab.mode, access);

      // Cross-check the resolver's gateway against a live route probe (NAT
      // only; in mirrored mode the resolver intentionally reports loopback).
      if (lab.mode === "nat") {
        const route = await runInDistro(distro, ["ip", "route", "show", "default"]);
        const defaultRoute = route.stdout
          .split(/\r?\n/u)
          .map((line) => line.trim().split(/\s+/u))
          .find(([kind]) => kind === "default");
        const routeGateway = defaultRoute?.[1] === "via" ? defaultRoute[2] : undefined;
        if (routeGateway !== targetIp) {
          throw new Error(
            `route gateway ${String(routeGateway)} does not match resolver ${targetIp}`,
          );
        }

        // Also exercise deterministic resolv.conf parsing via `--wsl-staging-v1`.
        const syntheticResolv = await staging.hostAccess(
          distro,
          lab.reachabilityPort || 4242,
          `nameserver 10.255.255.254\nnameserver ${targetIp}\n`,
        );
        if (syntheticResolv.kind !== "gateway" || syntheticResolv.ip !== targetIp) {
          throw new Error(
            `synthetic resolv.conf hostAccess returned ${syntheticResolv.kind}:${String(syntheticResolv.ip)}, expected gateway:${targetIp}`,
          );
        }
      }
      expect(lab.firewall.ruleAdded).toBe(lab.mode === "nat");

      const payload = "poracode-wsl-lab-ok";
      const server = await startTcpPayloadServer(payload, lab.reachabilityPort);
      try {
        const probe = await runInDistro(distro, guestTcpProbeArgs(targetIp, server.port), {
          timeoutMs: 30_000,
        });
        expect(probe.stdout).toContain(payload);
        expect(server.connectionCount()).toBeGreaterThanOrEqual(1);
      } finally {
        await server.close();
      }
    });
  } finally {
    await staging.dispose();
  }
});

// ── 4. Concurrent staging + distro termination recovery ─────────────────────

test("concurrent staging and distro termination recovery", async (ctx) => {
  if (skipIfDisabled(ctx)) return;
  const started = startedRow();
  const staging = await HostdWslStagingClient.start();
  const sourceDir = mkdtempSync(join(tmpdir(), "poracode-wsl-lab-concurrent-"));
  try {
    await ledger("concurrent-staging-and-recovery", started, async () => {
      const secondary = enabledDistro("secondary");
      const primary = enabledDistro("primary");

      const helperSrc = join(sourceDir, "poracode-wslfs");
      writeFileSync(helperSrc, "wslfs-concurrent-binary", "utf8");
      const linuxRoot = `/tmp/poracode-lab-concurrent-${Date.now()}`;
      const uncRoot = (await staging.uncPath(primary, linuxRoot)).uncPath;

      const [stageA, stageB] = await Promise.all([
        staging.stage(uncRoot, [{ name: "poracode-wslfs", sourcePath: helperSrc }]),
        staging.stage(uncRoot, [{ name: "poracode-wslfs", sourcePath: helperSrc }]),
      ]);
      expect(stageA.contentKey).toBe(stageB.contentKey);
      const stagedLinux = `${linuxRoot}/${stageA.contentKey}/poracode-wslfs`;
      expect(existsSync(toWslUncPath(primary, stagedLinux))).toBe(true);
      await runInDistro(primary, ["rm", "-rf", linuxRoot]);

      // Terminate secondary distro and verify healthy primary remains responsive,
      // then confirm secondary recovers cleanly.
      await terminateDistro(secondary);
      const healthyStarted = performance.now();
      const healthyUnc = await staging.uncPath(primary, "/tmp");
      expect(healthyUnc.uncPath).toBe(toWslUncPath(primary, "/tmp"));
      const healthyProbe = await runInDistro(primary, ["printf", "healthy-ok"], {
        timeoutMs: 15_000,
      });
      const healthyMs = Math.round(performance.now() - healthyStarted);
      expect(healthyProbe.stdout).toBe("healthy-ok");
      expect(healthyMs).toBeLessThan(20_000);

      const rebooted = await runInDistro(secondary, ["printf", "rebooted"], {
        timeoutMs: 15_000,
      });
      expect(rebooted.stdout).toBe("rebooted");

      const recoveredRoot = `/tmp/poracode-lab-recovered-${Date.now()}`;
      const recoveredUnc = (await staging.uncPath(secondary, recoveredRoot)).uncPath;
      const recoveredStage = await staging.stage(recoveredUnc, [
        { name: "poracode-wslfs", sourcePath: helperSrc },
      ]);
      expect(recoveredStage.reused).toBe(false);
      await runInDistro(secondary, ["rm", "-rf", recoveredRoot]);

      passRow("recovery-ms", healthyStarted, { healthyMs });
    });
  } finally {
    rmSync(sourceDir, { recursive: true, force: true });
    await staging.dispose();
  }
});
