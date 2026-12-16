import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HostOwnerLease } from "@/shared/hostOwnership/hostOwnerLease";
import { prepareOwnedHostRoot } from "@/shared/hostOwnership/hostRootManifest";
import { resolveHostRootPaths } from "@/shared/hostOwnership/hostRootPaths";
import type { ProcessCleanup } from "./processCleanup";

/** Synthetic fixture key only; never inherit the operator's storage key. */
export const REAL_HOST_FIXTURE_KEY = Buffer.alloc(32, 0x73).toString("base64");

export function trackRealHostPaths(profileNamespace: string, cleanup?: ProcessCleanup): void {
  const paths = resolveHostRootPaths(profileNamespace);
  for (const path of [
    paths.profileNamespace,
    paths.dataRoot,
    paths.electronUserDataRoot,
    paths.leasePath,
    paths.ownerRecordPath,
    paths.dataFencePath,
  ])
    cleanup?.trackTempDir(path);
}

export async function acquireRealHostFixtureRoot(profileNamespace: string) {
  const paths = resolveHostRootPaths(profileNamespace);
  const lease = HostOwnerLease.acquire(paths, "headless");
  try {
    prepareOwnedHostRoot(lease);
    lease.setPhase("ready");
    const baseDir = paths.dataRoot;
    const dbPath = join(baseDir, "state.sqlite");
    return {
      owner: {
        close: async () => {
          lease.release();
        },
      },
      runtime: {
        paths: {
          ...paths,
          baseDir,
          dbPath,
        },
      },
    };
  } catch (error) {
    lease.release();
    throw error;
  }
}

export async function prepareRealHostFixture(profileNamespace: string): Promise<string> {
  const { owner, runtime } = await acquireRealHostFixtureRoot(profileNamespace);
  try {
    const fixtureDir = join(runtime.paths.baseDir, "fixture-repo");
    mkdirSync(fixtureDir, { recursive: true });
    writeFileSync(join(fixtureDir, "README.md"), "native-e2e fixture\n", "utf8");
    const initialized = spawnSync("git", ["-C", fixtureDir, "init"], { stdio: "ignore" });
    if (initialized.error || initialized.status !== 0)
      throw new Error("Could not initialize the synthetic real-host Git fixture.");
    for (const [key, value] of [
      ["user.name", "Poracode Native E2E"],
      ["user.email", "native-e2e@poracode.invalid"],
    ] as const) {
      const configured = spawnSync("git", ["-C", fixtureDir, "config", key, value], {
        stdio: "ignore",
      });
      if (configured.error || configured.status !== 0) {
        throw new Error(`Could not configure ${key} for the synthetic real-host Git fixture.`);
      }
    }
    return fixtureDir;
  } finally {
    await owner.close();
  }
}
