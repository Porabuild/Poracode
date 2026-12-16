import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  resolveHostDbWriterBinary,
  runRustDatabaseMigrateSync,
  runRustWriterBatchSync,
} from "@/shared/host/db/rustWriter";
import { HostOwnerLease } from "@/shared/hostOwnership/hostOwnerLease";
import { prepareOwnedHostRoot } from "@/shared/hostOwnership/hostRootManifest";
import { resolveHostRootPaths } from "@/shared/hostOwnership/hostRootPaths";
import { seedLoadWorkload } from "./helpers/loadWorkloadSeed";
import { prepareRealHostFixture, trackRealHostPaths } from "./harness/realHostRoot";
import { ProcessCleanup } from "./harness/processCleanup";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("production host fixture root preparation", () => {
  it("seeds the mapped owned database and leaves the namespace available for server startup", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "poracode-owned-load-fixture-")));
    roots.push(root);
    const namespace = join(root, "profile");
    const paths = resolveHostRootPaths(namespace);
    const seeded = await seedLoadWorkload(namespace);
    expect(existsSync(namespace) ? readdirSync(namespace) : []).toEqual([]);
    const dbPath = join(paths.dataRoot, "state.sqlite");
    expect(existsSync(dbPath)).toBe(true);
    const lease = HostOwnerLease.acquire(paths, "headless");
    try {
      prepareOwnedHostRoot(lease);
      lease.setPhase("ready");
      runRustDatabaseMigrateSync(resolveHostDbWriterBinary(), dbPath);
      const [catalog] = runRustWriterBatchSync(dbPath, [
        { op: "read_legacy_shell_catalog", params: {} },
      ]) as [{ threads: unknown[] }];
      expect(catalog.threads).toHaveLength(seeded.threadCount);
      expect(seeded.threadCount).toBe(60);
      expect(seeded.longThreads).toHaveLength(10);
      expect(seeded.longThreads.every((thread) => thread.itemCount === 40)).toBe(true);
    } finally {
      lease.release();
    }
  });

  it("prepares the Git fixture under the owned root and tracks all sibling state for cleanup", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "poracode-owned-git-fixture-")));
    roots.push(root);
    const namespace = join(root, "profile");
    const paths = resolveHostRootPaths(namespace);
    const cleanup = new ProcessCleanup();
    trackRealHostPaths(namespace, cleanup);
    const project = await prepareRealHostFixture(namespace);
    expect(project).toBe(join(paths.dataRoot, "fixture-repo"));
    expect(existsSync(join(project, ".git"))).toBe(true);
    expect(existsSync(namespace) ? readdirSync(namespace) : []).toEqual([]);
    const lease = HostOwnerLease.acquire(paths, "headless");
    try {
      prepareOwnedHostRoot(lease);
      lease.setPhase("ready");
      expect(paths.dataRoot).toBe(`${namespace}.host-v1`);
    } finally {
      lease.release();
    }
    writeFileSync(paths.dataFencePath, "");
    await cleanup.shutdown();
    expect(readdirSync(root)).toEqual([]);
  });

  it("refuses a legacy fixture candidate instead of adding an implicit upgrade", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "poracode-legacy-git-fixture-")));
    roots.push(root);
    const namespace = join(root, "profile");
    mkdirSync(namespace);
    writeFileSync(join(namespace, "settings.json"), "{}");
    await expect(prepareRealHostFixture(namespace)).rejects.toThrow("offline backup import");
    expect(readdirSync(namespace)).toEqual(["settings.json"]);
    expect(existsSync(resolveHostRootPaths(namespace).dataRoot)).toBe(false);
  });
});
