import { HostOwnerController } from "@/backend/ownership/HostOwnerController";
import { startManagedDatabase, closeAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { tryResolveHostdBinary } from "@/host/hostd/HostdClient";
import { computeDatabaseRegistryDigest, LATEST_SCHEMA_VERSION } from "@/host/db/databaseRegistry";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { beforeEach, afterEach } from "vitest";
export function useNativeRemoteProfile() {
  let dir: string;
  let root: string;
  let owner: HostOwnerController | undefined;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "remote-profile-"));
    owner = await HostOwnerController.acquireHeadless(join(root, "profile"));
    const { paths, lease } = await owner.initialize({ mode: "session-only" });
    dir = paths.baseDir;
    const { nativeProfile: profile, generation } = lease;
    if (!profile) throw new Error("Expected native profile.");
    const binary = tryResolveHostdBinary();
    if (!binary) throw new Error("Missing native host for remote profile tests");
    await startManagedDatabase(
      join(dir, "state.sqlite"),
      binary,
      [
        "--managed-stdio-v2",
        dir,
        generation,
        String(LATEST_SCHEMA_VERSION),
        computeDatabaseRegistryDigest(),
      ],
      false,
      profile.attach(generation),
    );
  });

  afterEach(async () => {
    await closeAsyncDatabaseWrites();
    await owner?.close();
    owner = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  return () => dir;
}
