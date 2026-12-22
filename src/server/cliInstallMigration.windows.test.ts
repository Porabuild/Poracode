import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  acquireServerUpgradeLock,
  readServerUpgradeLockRecord,
  type ServerUpgradeLockRecord,
} from "./serverUpgradeLock";
import { migrateLegacyService } from "./cliInstallMigration";
import { readCliInstallMigration } from "./cliInstallMigrationJournal";
import {
  readServiceRegistration,
  serviceRegistrationId,
  writeServiceRegistration,
  type ServerServiceRegistration,
} from "./serverServiceRegistration";
import type { ServiceCliOptions, ServiceLifecycleDeps } from "./serverService";

async function workerIdentity() {
  const { dlopen } = await import("node:ffi");
  using kernel = dlopen("kernel32.dll", {
    GetCurrentProcess: { return: "pointer" },
    GetProcessTimes: {
      return: "int32",
      arguments: ["pointer", "pointer", "pointer", "pointer", "pointer"],
    },
  });
  // GetCurrentProcess returns a borrowed pseudo-handle. Each FILETIME is eight bytes.
  const { GetCurrentProcess, GetProcessTimes } = kernel.functions;
  const created = Buffer.alloc(8);
  const ok = GetProcessTimes(
    GetCurrentProcess(),
    created,
    Buffer.alloc(8),
    Buffer.alloc(8),
    Buffer.alloc(8),
  );
  if (!ok) throw new Error("Cannot read the Windows test worker's creation time");
  // Upgrade locks use .NET ticks since year 1. FILETIME counts from 1601.
  return `win32:${created.readBigUInt64LE() + 504_911_232_000_000_000n}`;
}

describe.runIf(process.platform === "win32")("Windows in-place service profile migration", () => {
  it("requires a stopped task before moving to the nightly profile, preserving stable data", async () => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), "poracode-win-profile-")));
    try {
      const prefix = join(home, "server");
      const stable = join(home, ".poracode");
      const nightly = join(home, ".poracode-nightly");
      const release = join(prefix, "releases", "old");
      mkdirSync(join(release, "lib"), { recursive: true });
      mkdirSync(join(release, "resources"));
      mkdirSync(join(release, "runtime"));
      mkdirSync(stable);
      writeFileSync(join(stable, "keep.txt"), "stable data");
      writeFileSync(
        join(release, "package.json"),
        JSON.stringify({ version: "2.0.0-nightly.202611091529" }),
      );
      writeFileSync(join(release, "lib", "server.cjs"), "server");
      writeFileSync(join(release, "runtime", "node.exe"), "node");
      writeFileSync(
        join(release, "standalone.json"),
        JSON.stringify({
          formatVersion: 1,
          kind: "poracode-standalone-runtime",
          version: "2.0.0-nightly.202611091529",
          target: "win32-x64",
          node: { version: "26.13.0", executable: "runtime/node.exe" },
        }),
      );
      symlinkSync(release, join(prefix, "current"), "junction");
      const account = { kind: "sid" as const, id: "S-1-5-21-1-2-3-1001" };
      const registration = (profile: string, nonce: string): ServerServiceRegistration => ({
        formatVersion: 2,
        state: "installed",
        registrationId: serviceRegistrationId(profile, account),
        registrationNonce: nonce,
        manager: "windows-task",
        account,
        profileNamespace: profile,
        installPrefix: prefix,
        nodeExecutable: join(release, "runtime", "node.exe"),
        entrypointRelative: "current/lib/server.cjs",
        configPath: null,
        definition: { locator: join(prefix, "service-definition-v1.json"), sha256: "a".repeat(64) },
        launcher: {
          protocolVersion: 1,
          relativePath: "service-launcher-v1.exe",
          bytes: 1,
          sha256: "b".repeat(64),
        },
      });
      writeServiceRegistration(registration(stable, "c".repeat(48)));
      let running = true;
      let interrupt = false;
      const locks: (ServerUpgradeLockRecord | null | undefined)[] = [];
      const processIdentity = await workerIdentity();
      const actions: string[] = [];
      const service = async (
        profile: string,
        options: ServiceCliOptions,
        deps?: ServiceLifecycleDeps,
      ) => {
        actions.push(options.action);
        if (options.action === "status") {
          if (actions.length === 1) {
            const target = deps?.existingLock?.record;
            const migration = readServerUpgradeLockRecord(join(prefix, ".legacy-migration"));
            locks.push(target, migration);
          }
          return {
            native: {
              ActiveState: running ? "active" : "inactive",
              MainPID: running ? "123" : "0",
            },
            ownerGeneration: running ? "g" : null,
            ownerManaged: running,
          };
        }
        if (options.action === "uninstall") {
          if (interrupt) {
            interrupt = false;
            throw new Error("interrupted before retirement");
          }
          rmSync(join(prefix, "service-registration.json"));
        }
        if (options.action === "install")
          writeServiceRegistration(registration(profile, deps!.registrationNonce!));
        return {};
      };
      const alias = join(home, "home-alias");
      symlinkSync(home, alias, "junction");
      const input = {
        oldPrefix: join(alias, "server"),
        newPrefix: join(alias, "server"),
        releaseRoot: join(alias, "server", "releases", "old"),
        targetProfile: join(alias, ".poracode-nightly"),
        home,
        allowRunning: true,
        service,
        assertTargetAvailable: async () => ({ assertActive() {}, release() {} }),
      };
      const migrate = async () => {
        const migrationLock = acquireServerUpgradeLock({
          prefix: join(prefix, ".legacy-migration"),
          releaseId: "legacy-install",
          processIdentity,
        });
        try {
          const targetLock = acquireServerUpgradeLock({
            prefix,
            releaseId: "old",
            processIdentity,
          });
          try {
            return await migrateLegacyService({ ...input, migrationLock, targetLock });
          } finally {
            targetLock.release();
          }
        } finally {
          migrationLock.release();
        }
      };
      expect(processIdentity).toMatch(/^win32:\d+$/u);
      await expect(migrate()).rejects.toThrow(/Stop the existing service with/u);
      expect(actions).toEqual(["status"]);
      expect(readServiceRegistration(prefix)?.profileNamespace).toBe(stable);
      const owner = { pid: process.pid, processIdentity };
      expect(locks).toMatchObject([owner, owner]);
      running = false;
      interrupt = true;
      await expect(migrate()).rejects.toThrow(/interrupted before retirement/u);
      expect(readCliInstallMigration(prefix, "profile")?.phase).toBe("prepared");
      running = true;
      await expect(migrate()).rejects.toThrow(/Stop the existing service with/u);
      expect(readServiceRegistration(prefix)?.profileNamespace).toBe(stable);
      running = false;
      await migrate();
      expect(readServiceRegistration(prefix)?.profileNamespace).toBe(nightly);
      expect(actions).toEqual([
        "status",
        "status",
        "status",
        "uninstall",
        "status",
        "status",
        "uninstall",
        "install",
      ]);
      expect(readFileSync(join(stable, "keep.txt"), "utf8")).toBe("stable data");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
