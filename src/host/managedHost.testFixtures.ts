import { HostOwnerController } from "@/backend/ownership/HostOwnerController";
import { AsyncDatabaseWrites } from "@/host/db/asyncWrites";
import {
  computeDatabaseRegistryDigest,
  LATEST_SCHEMA_VERSION,
} from "@/host/db/databaseRegistry";
import { tryResolveHostdBinary } from "@/host/hostd/HostdClient";
import type { PoracodePaths } from "@/shared/poracodePaths";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach } from "vitest";

const managedWriters = new Map<string, AsyncDatabaseWrites>();

/** Test-only bridge used by suites that mock `@/host/managedHost`. */
export function executeNativeManagedHostTestOperation<T>(
  root: string,
  op: string,
  params: Record<string, unknown>,
): Promise<T> {
  const writer = managedWriters.get(root);
  if (!writer) throw new Error(`No native managed-host fixture owns ${root}.`);
  return writer.executeOp<T>(op, params);
}

/** Start a real hostd profile writer without replacing the process-global DB writer. */
export function useNativeManagedHostFixture() {
  let root = "";
  let fixtureRoot = "";
  let paths: PoracodePaths | undefined;
  let owner: HostOwnerController | undefined;
  let writer: AsyncDatabaseWrites | undefined;

  beforeEach(async () => {
    fixtureRoot = mkdtempSync(join(tmpdir(), "managed-host-fixture-"));
    owner = await HostOwnerController.acquireHeadless(join(fixtureRoot, "profile"));
    const initialized = await owner.initialize({ mode: "session-only" });
    paths = initialized.paths;
    root = paths.baseDir;
    const { nativeProfile, generation } = initialized.lease;
    if (!nativeProfile) throw new Error("Expected native profile for managed-host fixture.");
    const binary = tryResolveHostdBinary();
    if (!binary) throw new Error("Missing native host for managed-host fixture.");
    writer = new AsyncDatabaseWrites(
      join(root, "state.sqlite"),
      binary,
      [
        "--managed-stdio-v2",
        root,
        generation,
        String(LATEST_SCHEMA_VERSION),
        computeDatabaseRegistryDigest(),
      ],
      false,
      nativeProfile.attach(generation),
    );
    try {
      await writer.waitUntilReady();
      managedWriters.set(root, writer);
    } catch (error) {
      try {
        await writer.abortStartup();
      } finally {
        await owner.close();
        owner = undefined;
        rmSync(fixtureRoot, { recursive: true, force: true });
      }
      throw error;
    }
  });

  afterEach(async () => {
    if (root) managedWriters.delete(root);
    try {
      await writer?.close();
    } finally {
      try {
        await owner?.close();
      } finally {
        writer = undefined;
        owner = undefined;
        if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
      }
    }
  });

  return () => {
    if (!paths) throw new Error("Native managed-host fixture has not started.");
    return { root, paths };
  };
}
