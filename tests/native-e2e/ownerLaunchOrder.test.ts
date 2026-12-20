// Gate 2.1 / S1.6 launch-order drill matrix at the native seam (Gates 2-3
// Batch 1 freeze evidence, Lane 1C).
//
// The full two-real-Electron run is scripted for the freeze boundary (see
// tmp/v4-g23-batch1/lane-1c/NOTES.md). Everything here exercises the REAL
// admission machinery in-process against a real profile root: the kernel
// lease (SQLite EXCLUSIVE), host-control discovery with the authenticated
// describe over loopback, the data-custody fence, and the owner-kind attach
// gate.
//
// Each assertion targets a NEW batch invariant and fails against pre-batch
// behavior:
// - desktop owners publish discovery and describe with mode "desktop" and a
//   null endpoint (pre-batch: desktop owners published nothing, so a second
//   launch got misleading guidance and fought the lease unauthenticated);
// - the latecomer's attach decision refuses with the explicit
//   "desktop-owner-admission-disabled" reason (pre-batch: fell through to
//   `managed` and started a second authority);
// - HostRootInUseError guidance names the holder kind;
// - a fresh admission that only hits the orphan-held data fence refuses AND
//   releases its lease (pre-batch: no fence existed at all);
// - a concurrently quitting owner is waited out by the bounded reprobe
//   instead of failing the launch immediately.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { callHostControl, HostControlRefusedError } from "@/shared/hostOwnership/hostControlClient";
import { readHostControlDiscovery } from "@/shared/hostOwnership/hostControlDiscovery";
import {
  acquireHostDataFenceWithWait,
  HostDataFenceInUseError,
} from "@/shared/hostOwnership/hostDataFence";
import { HostOwnerLease, HostRootInUseError } from "@/shared/hostOwnership/hostOwnerLease";
import { prepareOwnedHostRoot } from "@/shared/hostOwnership/hostRootManifest";
import {
  resolveDesktopHostRootPaths,
  resolveHostRootPaths,
  type HostRootPaths,
} from "@/shared/hostOwnership/hostRootPaths";
import {
  acquireDesktopOwnerLeaseWithReprobe,
  admitDesktopManagedOwner,
} from "@/main/backend/desktopOwnerAdmission";
import {
  decideStandaloneAttach,
  peekStandaloneOwnerDiscovery,
} from "@/main/backend/standaloneAttach";
import {
  createMigratedTestDb,
  requireTestHostdBinary,
  startTestHostd,
} from "../fixtures/hostdTestFixture";
import { launchWindowsHost } from "./harness/windowsHostJob";

const launch =
  process.platform === "win32"
    ? (binary: string, args: string[], env: NodeJS.ProcessEnv) =>
        launchWindowsHost(binary, process.cwd(), env, args)
    : undefined;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function startDesktopHostd(
  paths: HostRootPaths,
  lease: HostOwnerLease,
): Promise<{
  child: ChildProcessWithoutNullStreams;
  dispose: () => Promise<void>;
}> {
  const binary = requireTestHostdBinary();
  prepareOwnedHostRoot(lease);
  mkdirSync(paths.dataRoot, { recursive: true, mode: 0o700 });
  const dbPath = join(paths.dataRoot, "state.sqlite");
  createMigratedTestDb(dbPath).close();
  const args = [
    "--desktop-ipc",
    "--exit-on-stdin-eof",
    "--root",
    paths.dataRoot,
    "--database",
    dbPath,
    "--host-control",
    "--profile-namespace",
    paths.profileNamespace,
    "--delegated-owner",
    "--data-fence",
    paths.dataFencePath,
    "--owner-generation",
    lease.generation,
  ];
  const owned = await launch?.(binary, args, process.env);
  const child =
    owned?.child ??
    spawn(binary, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  const stderrChunks: string[] = [];
  child.stderr.on("data", (chunk: Buffer | string) => stderrChunks.push(chunk.toString("utf8")));
  await new Promise<void>((resolve, reject) => {
    let buffer = "";
    const timeout = setTimeout(() => {
      cleanup();
      child.kill("SIGKILL");
      reject(new Error(`poracode-hostd --desktop-ipc startup timed out: ${stderrChunks.join("")}`));
    }, 15_000);
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString("utf8");
      for (const line of buffer.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          if ((JSON.parse(trimmed) as { type?: string }).type === "ready") {
            cleanup();
            resolve();
            return;
          }
        } catch {
          // ignore non-JSON lines
        }
      }
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(
        new Error(`poracode-hostd --desktop-ipc exited early (${code}): ${stderrChunks.join("")}`),
      );
    };
    const cleanup = () => {
      clearTimeout(timeout);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
    };
    child.stdout.on("data", onData);
    child.once("exit", onExit);
  }).catch(async (error: unknown) => {
    await owned?.retire();
    throw error;
  });
  return {
    child,
    async dispose() {
      const exited = new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once("exit", () => resolve());
      });
      child.stdin.end();
      const deadline = setTimeout(() => child.kill("SIGKILL"), 5_000);
      try {
        await exited;
      } finally {
        clearTimeout(deadline);
        await owned?.retire();
      }
    },
  };
}

interface OwnerFixture {
  readonly namespace: string;
  readonly paths: HostRootPaths;
}

function fixture(kind: "desktop" | "headless"): OwnerFixture {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "poracode-owner-launch-order-")));
  const namespace = join(root, "profile");
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return {
    namespace,
    paths:
      kind === "desktop" ? resolveDesktopHostRootPaths(namespace) : resolveHostRootPaths(namespace),
  };
}

async function waitForDiscovery(paths: HostRootPaths): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      readHostControlDiscovery(paths);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error("Host control discovery did not appear in time.");
}

describe("owner launch-order drill (Gate 2.1 freeze matrix, native seam)", () => {
  it("desktop owner first: the latecomer discovers it, attach admission refuses with the batch reason, and the lease refusal carries desktop guidance", async () => {
    const { namespace, paths } = fixture("desktop");
    const lease = HostOwnerLease.acquire(paths, "desktop");
    let hostd: Awaited<ReturnType<typeof startDesktopHostd>> | undefined;
    try {
      lease.setPhase("ready");
      hostd = await startDesktopHostd(paths, lease);
      await waitForDiscovery(paths);
      const describeReply = await callHostControl(paths, "describe");
      expect(describeReply.ownerGeneration).toBe(lease.generation);
      expect(describeReply.result).toMatchObject({
        state: "ready",
        mode: "desktop",
        endpoint: null,
        profileNamespace: namespace,
      });

      // The latecomer sees authenticated evidence and fails closed on the
      // kind gate instead of fighting the lease.
      expect(peekStandaloneOwnerDiscovery(namespace)).toBe(true);
      await expect(decideStandaloneAttach(namespace)).resolves.toMatchObject({
        kind: "refuse",
        reason: "desktop-owner-admission-disabled",
        controlPaths: { profileNamespace: namespace },
      });

      // A second desktop admission never acquires: bounded reprobe, then a
      // loud refusal whose guidance matches the holder kind.
      const admission = admitDesktopManagedOwner(namespace);
      await expect(admission).rejects.toThrow(HostRootInUseError);
      await expect(admission).rejects.toThrow(/Quit the running Poracode app/);
      expect(() => HostOwnerLease.acquire(paths, "desktop")).toThrow(HostRootInUseError);

      // The desktop owner mints no attach pairings: the handler failure maps
      // to the protocol's refused outcome without leaking handler detail.
      const pairingError = await callHostControl(paths, "issue-pairing").then(
        () => null,
        (error: unknown) => error,
      );
      expect(pairingError).toBeInstanceOf(HostControlRefusedError);
      expect((pairingError as HostControlRefusedError).code).toBe("unavailable");
    } finally {
      try {
        await hostd?.dispose();
      } finally {
        await lease.close();
      }
    }
  });

  it("an orphaned backend holding the data fence refuses a fresh admission, and the failed admission does not retain its lease", async () => {
    const { namespace, paths } = fixture("desktop");
    const fence = await acquireHostDataFenceWithWait(paths.dataFencePath, 1, 10);
    try {
      // S1.3: the custody fence is a real artifact on the shared root.
      expect(existsSync(paths.dataFencePath)).toBe(true);

      // Lease is free, so admission gets past the lease and must refuse on
      // the fence probe — the orphaned-backend window is closed.
      await expect(admitDesktopManagedOwner(namespace)).rejects.toThrow(HostDataFenceInUseError);

      // The refused admission released its lease before throwing: a clean
      // owner can acquire immediately.
      const lease = HostOwnerLease.acquire(paths, "desktop");
      await lease.close();
    } finally {
      fence.release();
    }
  });

  it("a concurrently quitting owner is waited out: the second admission defers through the bounded reprobe and succeeds", async () => {
    const { namespace, paths } = fixture("desktop");
    const quitting = HostOwnerLease.acquire(paths, "desktop");
    const released = new Promise<void>((resolve) =>
      setTimeout(() => {
        quitting.release();
        resolve();
      }, 300),
    );

    const started = Date.now();
    const lease = await acquireDesktopOwnerLeaseWithReprobe(namespace, {
      attempts: 6,
      delayMs: 100,
    });
    try {
      await released;
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    } finally {
      await lease.close();
    }
  });

  it("a genuinely held root fails loudly after the bounded reprobe instead of waiting forever", async () => {
    const { namespace, paths } = fixture("desktop");
    const holder = HostOwnerLease.acquire(paths, "desktop");
    try {
      await expect(
        acquireDesktopOwnerLeaseWithReprobe(namespace, { attempts: 2, delayMs: 10 }),
      ).rejects.toThrow(HostRootInUseError);
    } finally {
      holder.release();
    }
  });

  it("headless owner first: the latecomer attaches through the authenticated describe instead of starting a second authority", async () => {
    const { namespace, paths } = fixture("headless");
    mkdirSync(paths.dataRoot, { recursive: true, mode: 0o700 });
    const dbPath = join(paths.dataRoot, "state.sqlite");
    createMigratedTestDb(dbPath).close();
    const hostd = await startTestHostd({
      dataRoot: paths.dataRoot,
      dbPath,
      hostControl: true,
      mintPairingToken: false,
      extraArgs: ["--profile-namespace", namespace],
      ...(launch ? { launch } : {}),
    });

    try {
      await waitForDiscovery(paths);
      const decision = await decideStandaloneAttach(namespace);
      expect(decision).toMatchObject({
        kind: "attach",
        endpoint: hostd.httpBaseUrl,
        ownerGeneration: hostd.ownerGeneration,
        description: { mode: "headless" },
      });
    } finally {
      await hostd.dispose();
    }
  });
});
