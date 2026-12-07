import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LATEST_SCHEMA_VERSION } from "@/host/db/migrations";
import { HOST_CONTROL_DISCOVERY_FILE } from "@/shared/hostControlProtocol";
import { HostOwnerLease, readHostOwnerRecord } from "./hostOwnerLease";
import { ExecutionCustodyJournal } from "../executionCustody/ExecutionCustodyJournal";

/**
 * Fault injection for the staging cleanup path: `rm` fails only for paths
 * that still exist, so the success path (staging already renamed into place)
 * stays untouched. Everything else delegates to the real implementation.
 */
const cleanupFault = vi.hoisted(() => ({ failForExistingPaths: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rm: async (
      path: Parameters<typeof actual.rm>[0],
      options?: Parameters<typeof actual.rm>[1],
    ) => {
      if (cleanupFault.failForExistingPaths && typeof path === "string" && existsSync(path)) {
        throw new Error("synthetic cleanup failure");
      }
      return actual.rm(path, options);
    },
  };
});
import { HOST_ROOT_MANIFEST_FILE, resolveHostRootPaths } from "./hostRootPaths";
import {
  HOST_IMPORT_RECEIPT_FILE,
  HostActivationRequiredError,
  prepareOwnedHostRoot,
} from "./hostRootManifest";
import { readHostImportReceipt, stageHostImport } from "./stageHostImport";

const roots: string[] = [];
const leases: HostOwnerLease[] = [];

function fixture(schemaVersion = 0) {
  const created = mkdtempSync(join(tmpdir(), "poracode-owned-import-"));
  roots.push(created);
  const root = realpathSync.native(created);
  const lease = HostOwnerLease.acquire(resolveHostRootPaths(join(root, "profile")), "headless");
  leases.push(lease);
  const source = join(root, "offline-backup");
  mkdirSync(source);
  const database = new Database(join(source, "state.sqlite"));
  database.exec(
    "CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE scheduled_tasks (id TEXT PRIMARY KEY, enabled INTEGER, prompt TEXT); CREATE TABLE threads (id TEXT PRIMARY KEY, session_ref TEXT, worktree_path TEXT)",
  );
  database.prepare("INSERT INTO app_state VALUES ('schema_version', ?)").run(String(schemaVersion));
  database
    .prepare(
      "INSERT INTO scheduled_tasks VALUES ('synthetic-schedule', 1, 'synthetic inert backup text')",
    )
    .run();
  database
    .prepare("INSERT INTO threads VALUES ('synthetic-thread', 'synthetic-provider-reference', ?)")
    .run(join(root, "disposable-project"));
  database.close();
  writeFileSync(join(source, "settings.json"), '{"synthetic":true}\n');
  return { root, source, lease };
}

function importFixture(value: ReturnType<typeof fixture>) {
  return stageHostImport(value.lease, {
    sourceBackupPath: value.source,
    sourceDeclaredOffline: true,
  });
}

function seedExecutionCustody(source: string, version = 1): void {
  const path = join(source, "execution-custody.sqlite");
  const journal = ExecutionCustodyJournal.open({
    path,
    ownerGeneration: randomUUID(),
    writerGeneration: randomUUID(),
  });
  journal.prepareControlledLaunch({
    operationId: randomUUID(),
    launch: { threadId: "offline-thread" },
  });
  journal.close();
  if (version !== 1) {
    const database = new Database(path);
    database.pragma(`user_version = ${version}`);
    database.close();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const lease of leases.splice(0)) lease.release();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("explicit offline backup staging", () => {
  it("snapshots and binds execution custody with a self-contained v2 receipt", async () => {
    const value = fixture();
    seedExecutionCustody(value.source);
    const receipt = await importFixture(value);
    expect(receipt.formatVersion).toBe(2);
    expect(receipt).toHaveProperty(
      "executionCustodySha256",
      expect.stringMatching(/^[a-f0-9]{64}$/u),
    );
    expect(readHostImportReceipt(value.lease)).toEqual(receipt);
    const destination = value.lease.paths.dataRoot;
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      expect(existsSync(join(destination, `execution-custody.sqlite${suffix}`))).toBe(false);
    }
    const snapshot = new Database(join(destination, "execution-custody.sqlite"), {
      readonly: true,
    });
    try {
      expect(snapshot.prepare("SELECT root_epoch FROM execution_authority").pluck().get()).toBe(1);
      expect(snapshot.prepare("SELECT scope_key FROM execution_claims").pluck().get()).toBe(
        "offline-thread",
      );
      expect(snapshot.pragma("journal_mode", { simple: true })).toBe("delete");
    } finally {
      snapshot.close();
    }
    const state = new Database(join(destination, "state.sqlite"), { readonly: true });
    try {
      expect(state.pragma("journal_mode", { simple: true })).toBe("delete");
    } finally {
      state.close();
    }
  });

  it("keeps the previous v1 receipt shape when execution custody is absent", async () => {
    const value = fixture();
    const receipt = await importFixture(value);
    expect(receipt.formatVersion).toBe(1);
    expect(receipt).not.toHaveProperty("executionCustodySha256");
    expect(readHostImportReceipt(value.lease)).toEqual(receipt);
  });

  it.each([
    "execution-custody.sqlite-wal",
    "execution-custody.sqlite-shm",
    "execution-custody.sqlite-journal",
  ])("refuses unresolved execution custody bookkeeping %s", async (name) => {
    const value = fixture();
    seedExecutionCustody(value.source);
    writeFileSync(join(value.source, name), "unresolved");
    await expect(importFixture(value)).rejects.toThrow(/still contains/u);
    expect(existsSync(value.lease.paths.dataRoot)).toBe(false);
    expect(readFileSync(join(value.source, name), "utf8")).toBe("unresolved");
  });

  it("refuses an unknown future execution custody schema without changing it", async () => {
    const value = fixture();
    seedExecutionCustody(value.source, 999);
    const path = join(value.source, "execution-custody.sqlite");
    const before = readFileSync(path);
    await expect(importFixture(value)).rejects.toThrow(/Unsupported execution custody schema/u);
    expect(readFileSync(path)).toEqual(before);
    expect(existsSync(value.lease.paths.dataRoot)).toBe(false);
  });

  it("refuses corrupt execution custody instead of dropping it", async () => {
    const value = fixture();
    writeFileSync(join(value.source, "execution-custody.sqlite"), "not a database");
    await expect(importFixture(value)).rejects.toThrow(/not a database/u);
    expect(existsSync(value.lease.paths.dataRoot)).toBe(false);
  });

  it("refuses a SQLite-valid but malformed execution custody schema", async () => {
    const value = fixture();
    const path = join(value.source, "execution-custody.sqlite");
    const database = new Database(path);
    database.exec("CREATE TABLE wrong (value TEXT); PRAGMA user_version = 1");
    database.close();
    await expect(importFixture(value)).rejects.toThrow(/Invalid execution custody schema/u);
    expect(existsSync(value.lease.paths.dataRoot)).toBe(false);
  });

  it.each(["symlink", "hardlink"] as const)(
    "refuses an execution custody database with a %s alias",
    async (kind) => {
      const value = fixture();
      const path = join(value.source, "execution-custody.sqlite");
      seedExecutionCustody(value.source);
      if (kind === "symlink") {
        const target = join(value.root, "custody-original.sqlite");
        const bytes = readFileSync(path);
        writeFileSync(target, bytes);
        rmSync(path);
        symlinkSync(target, path, "file");
      } else {
        linkSync(path, join(value.root, "custody-alias.sqlite"));
      }
      await expect(importFixture(value)).rejects.toThrow(/regular, independently copied/u);
      expect(existsSync(value.lease.paths.dataRoot)).toBe(false);
    },
  );

  it("refuses a custody database that appears while an older backup is staged", async () => {
    const value = fixture();
    await expect(
      stageHostImport(value.lease, {
        sourceBackupPath: value.source,
        sourceDeclaredOffline: true,
        onCopyProgress: () => seedExecutionCustody(value.source),
      }),
    ).rejects.toThrow(/changed during import/u);
    expect(existsSync(value.lease.paths.dataRoot)).toBe(false);
  });

  it("holds the execution custody lock through the ordinary file copy", async () => {
    const value = fixture();
    seedExecutionCustody(value.source);
    let probe: { status: string; code?: string } | undefined;
    await stageHostImport(value.lease, {
      sourceBackupPath: value.source,
      sourceDeclaredOffline: true,
      onCopyProgress: () => {
        const child = spawnSync(
          process.execPath,
          [
            fileURLToPath(new URL("./fixtures/importDatabaseProbe.mjs", import.meta.url)),
            join(value.source, "execution-custody.sqlite"),
          ],
          { encoding: "utf8", timeout: 5_000 },
        );
        expect(child.status).toBe(0);
        probe = JSON.parse(child.stdout);
      },
    });
    expect(probe).toEqual({ status: "refused", code: "SQLITE_BUSY" });
  });
  it("preserves user files inside pre-upgrade CLI runtime trees during profile import", async () => {
    const value = fixture();
    const version = "2.0.0-nightly.202611091529";
    const target = "darwin-arm64";
    const release = join(value.source, "server", "releases", version);
    const cache = join(value.source, "runtime", version, target);
    for (const directory of [release, cache]) {
      mkdirSync(join(directory, "lib"), { recursive: true });
      writeFileSync(join(directory, "lib", "server.cjs"), "old CLI binary");
      writeFileSync(
        join(directory, "standalone.json"),
        JSON.stringify({ formatVersion: 1, kind: "poracode-standalone-runtime", version, target }),
      );
    }
    writeFileSync(join(release, "custom-config.json"), "user config");
    writeFileSync(
      join(cache, ".poracode-runtime.json"),
      JSON.stringify({
        formatVersion: 1,
        version,
        target,
        tarballSha256: "a".repeat(64),
        entrySha256: "b".repeat(64),
      }),
    );
    symlinkSync(`releases/${version}`, join(value.source, "server", "current"));
    mkdirSync(join(value.source, "server", "backups"));
    writeFileSync(join(value.source, "server", "backups", "keep.txt"), "user backup");
    mkdirSync(join(value.source, "runtime", "future", "target"), { recursive: true });
    writeFileSync(join(value.source, "runtime", "future", "target", "keep.txt"), "unknown data");
    await importFixture(value);
    const dest = value.lease.paths.dataRoot;
    expect(
      readFileSync(join(dest, "server", "releases", version, "custom-config.json"), "utf8"),
    ).toBe("user config");
    expect(existsSync(join(dest, "server", "current"))).toBe(true);
    expect(existsSync(join(dest, "runtime", version, target))).toBe(true);
    expect(readFileSync(join(dest, "server", "backups", "keep.txt"), "utf8")).toBe("user backup");
    expect(readFileSync(join(dest, "runtime", "future", "target", "keep.txt"), "utf8")).toBe(
      "unknown data",
    );
    expect(existsSync(join(value.source, "server", "releases", version))).toBe(true);
  });

  it("excludes the old owner's ephemeral control credential from an otherwise valid offline backup", async () => {
    const value = fixture();
    const sourceControl = join(value.source, HOST_CONTROL_DISCOVERY_FILE);
    const bytes = JSON.stringify({ token: "synthetic-old-owner-control-secret" });
    writeFileSync(sourceControl, bytes);
    const receipt = await importFixture(value);
    expect(existsSync(join(value.lease.paths.dataRoot, HOST_CONTROL_DISCOVERY_FILE))).toBe(false);
    expect(readFileSync(sourceControl, "utf8")).toBe(bytes);
    expect(receipt.files).toBe(1);
    expect(() => prepareOwnedHostRoot(value.lease)).toThrow(HostActivationRequiredError);
  });

  it.each(["secret-key.safe", "secret-key.headless"])(
    "preserves %s and database content behind the activation gate",
    async (keyFile) => {
      const value = fixture();
      mkdirSync(value.lease.paths.profileNamespace);
      const original = join(value.lease.paths.profileNamespace, "unchanged.txt");
      writeFileSync(original, "legacy profile remains untouched");
      const key =
        keyFile === "secret-key.safe"
          ? "synthetic-sealed-key-bytes"
          : Buffer.alloc(32, 7).toString("base64");
      writeFileSync(join(value.source, keyFile), key);
      const receipt = await importFixture(value);
      expect(receipt).toMatchObject({
        formatVersion: 1,
        activation: "required",
        sourceDeclaredOffline: true,
        databaseSchemaVersion: 0,
      });
      expect(readHostImportReceipt(value.lease)).toEqual(receipt);
      expect(readFileSync(join(value.lease.paths.dataRoot, keyFile), "utf8")).toBe(key);
      expect(readFileSync(join(value.source, keyFile), "utf8")).toBe(key);
      expect(readFileSync(original, "utf8")).toBe("legacy profile remains untouched");
      expect(() => prepareOwnedHostRoot(value.lease)).toThrow(HostActivationRequiredError);
      const copied = new Database(join(value.lease.paths.dataRoot, "state.sqlite"), {
        readonly: true,
      });
      try {
        expect(copied.prepare("SELECT enabled FROM scheduled_tasks").pluck().get()).toBe(1);
        expect(copied.prepare("SELECT session_ref FROM threads").pluck().get()).toBe(
          "synthetic-provider-reference",
        );
      } finally {
        copied.close();
      }
    },
  );

  it("retains the source SQLite lock while inventory and backup work run", async () => {
    const value = fixture();
    const original = Database.prototype.backup;
    let probe: { status: string; code?: string } | undefined;
    vi.spyOn(Database.prototype, "backup").mockImplementation(async function (
      this: InstanceType<typeof Database>,
      destination,
      options,
    ) {
      const result = await original.call(this, destination, options);
      const child = spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL("./fixtures/importDatabaseProbe.mjs", import.meta.url)),
          join(value.source, "state.sqlite"),
        ],
        { encoding: "utf8", timeout: 5_000 },
      );
      expect(child.status).toBe(0);
      probe = JSON.parse(child.stdout);
      return result;
    });
    await importFixture(value);
    expect(probe).toEqual({ status: "refused", code: "SQLITE_BUSY" });
  });

  it.each(["server.lock", "state.sqlite-wal", "state.sqlite-shm", "state.sqlite-journal"])(
    "refuses a backup with unresolved %s",
    async (name) => {
      const value = fixture();
      writeFileSync(join(value.source, name), "synthetic unresolved source");
      await expect(importFixture(value)).rejects.toThrow(/still contains/u);
      expect(existsSync(value.lease.paths.dataRoot)).toBe(false);
    },
  );

  it("refuses a dangling journal link before SQLite could follow it", async () => {
    const value = fixture();
    symlinkSync(
      join(value.root, "missing-outside-journal"),
      join(value.source, "state.sqlite-journal"),
      "file",
    );
    await expect(importFixture(value)).rejects.toThrow(/still contains/u);
    expect(existsSync(join(value.root, "missing-outside-journal"))).toBe(false);
  });

  it("refuses an existing source database owner", async () => {
    const value = fixture();
    const other = new Database(join(value.source, "state.sqlite"));
    other.pragma("locking_mode = EXCLUSIVE");
    other.exec("BEGIN EXCLUSIVE; COMMIT");
    try {
      await expect(importFixture(value)).rejects.toThrow(/locked/u);
    } finally {
      other.close();
    }
    expect(existsSync(value.lease.paths.dataRoot)).toBe(false);
  });

  it("refuses a future database schema without migrating it", async () => {
    const value = fixture(LATEST_SCHEMA_VERSION + 1);
    const before = readFileSync(join(value.source, "state.sqlite"));
    await expect(importFixture(value)).rejects.toThrow(/unsupported schema/u);
    expect(readFileSync(join(value.source, "state.sqlite"))).toEqual(before);
    expect(existsSync(value.lease.paths.dataRoot)).toBe(false);
  });

  it.each(["symlink", "hardlink", "database-hardlink"] as const)(
    "refuses a %s that could alias live state",
    async (kind) => {
      const value = fixture();
      if (kind === "symlink")
        symlinkSync(
          join(value.source, "settings.json"),
          join(value.source, "settings-alias"),
          "file",
        );
      else if (kind === "hardlink")
        linkSync(join(value.source, "settings.json"), join(value.source, "settings-alias"));
      else linkSync(join(value.source, "state.sqlite"), join(value.root, "database-alias"));
      await expect(importFixture(value)).rejects.toThrow(
        /symbolic link|multiply linked|independently copied/u,
      );
      expect(existsSync(value.lease.paths.dataRoot)).toBe(false);
    },
  );

  it.each([
    { names: ["secret-key.safe", "secret-key.headless"] },
    { names: ["secret-key.future"] },
  ])("refuses unknown or cross-mode credential files (%j)", async ({ names }) => {
    const value = fixture();
    for (const name of names) writeFileSync(join(value.source, name), "synthetic credential bytes");
    await expect(importFixture(value)).rejects.toThrow(/unknown or conflicting credential/u);
    expect(existsSync(value.lease.paths.dataRoot)).toBe(false);
  });

  it.each([HOST_ROOT_MANIFEST_FILE, HOST_IMPORT_RECEIPT_FILE])(
    "does not reinterpret a source with an owned format marker (%s)",
    async (marker) => {
      const value = fixture();
      writeFileSync(join(value.source, marker), '{"version":999}');
      await expect(importFixture(value)).rejects.toThrow(/format markers/u);
    },
  );

  it("requires a separate backup and refuses replacing existing owned state", async () => {
    const value = fixture();
    mkdirSync(value.lease.paths.profileNamespace);
    await expect(
      stageHostImport(value.lease, {
        sourceBackupPath: value.lease.paths.profileNamespace,
        sourceDeclaredOffline: true,
      }),
    ).rejects.toThrow(/separate offline backup/u);
    await expect(
      stageHostImport(value.lease, { sourceBackupPath: value.root, sourceDeclaredOffline: true }),
    ).rejects.toThrow(/separate offline backup/u);
    prepareOwnedHostRoot(value.lease);
    const before = readFileSync(join(value.lease.paths.dataRoot, HOST_ROOT_MANIFEST_FILE), "utf8");
    await expect(importFixture(value)).rejects.toThrow(/cannot overwrite/u);
    expect(readFileSync(join(value.lease.paths.dataRoot, HOST_ROOT_MANIFEST_FILE), "utf8")).toBe(
      before,
    );
  });

  it("rejects source changes during an asynchronous database backup and removes its staging directory", async () => {
    const value = fixture();
    const original = Database.prototype.backup;
    vi.spyOn(Database.prototype, "backup").mockImplementation(async function (
      this: InstanceType<typeof Database>,
      destination,
      options,
    ) {
      const result = await original.call(this, destination, options);
      writeFileSync(join(value.source, "settings.json"), '{"changed":true}');
      return result;
    });
    await expect(importFixture(value)).rejects.toThrow(/changed/u);
    expect(existsSync(value.lease.paths.dataRoot)).toBe(false);
    expect(readdirSync(value.root).some((name) => name.includes(".import-"))).toBe(false);
  });

  it("does not publish a late backup result after owner loss", async () => {
    const value = fixture();
    const original = Database.prototype.backup;
    vi.spyOn(Database.prototype, "backup").mockImplementation(async function (
      this: InstanceType<typeof Database>,
      destination,
      options,
    ) {
      const result = await original.call(this, destination, options);
      value.lease.release();
      return result;
    });
    await expect(importFixture(value)).rejects.toThrow(/no longer active/u);
    expect(existsSync(value.lease.paths.dataRoot)).toBe(false);
    expect(readdirSync(value.root).some((name) => name.includes(".import-"))).toBe(false);
  });

  it.each([0, 3, "1", undefined])(
    "refuses a receipt with an unsupported version (%s)",
    async (version) => {
      const value = fixture();
      const receipt = await importFixture(value);
      const path = join(value.lease.paths.dataRoot, HOST_IMPORT_RECEIPT_FILE);
      writeFileSync(path, JSON.stringify({ ...receipt, formatVersion: version }));
      expect(() => readHostImportReceipt(value.lease)).toThrow(/Unsupported.*receipt version/u);
    },
  );

  it("rejects a v2 receipt without its required custody digest", async () => {
    const value = fixture();
    seedExecutionCustody(value.source);
    const receipt = await importFixture(value);
    writeFileSync(
      join(value.lease.paths.dataRoot, HOST_IMPORT_RECEIPT_FILE),
      JSON.stringify({
        ...receipt,
        executionCustodySha256: undefined,
      }),
    );
    expect(() => readHostImportReceipt(value.lease)).toThrow(
      /Invalid host import receipt evidence/u,
    );
  });

  it("detects a changed receipt even when its version and profile still match", async () => {
    const value = fixture();
    const receipt = await importFixture(value);
    writeFileSync(
      join(value.lease.paths.dataRoot, HOST_IMPORT_RECEIPT_FILE),
      JSON.stringify({ ...receipt, files: receipt.files + 1 }),
    );
    expect(() => readHostImportReceipt(value.lease)).toThrow(/does not match its root manifest/u);
  });

  it("rejects a source that changes during the asynchronous file copy and removes staging", async () => {
    const value = fixture();
    writeFileSync(join(value.source, "extra.txt"), "extra");
    let mutated = false;
    await expect(
      stageHostImport(value.lease, {
        sourceBackupPath: value.source,
        sourceDeclaredOffline: true,
        onCopyProgress: (copied, total) => {
          // Mutate only after the last inventoried file was copied, so the
          // destination still matches its inventory and the staging-level
          // source re-inventory is the check that refuses.
          if (mutated || copied !== total) return;
          mutated = true;
          writeFileSync(join(value.source, "settings.json"), '{"changed":"during-copy"}');
        },
      }),
    ).rejects.toThrow(/changed during import/u);
    expect(mutated).toBe(true);
    expect(existsSync(value.lease.paths.dataRoot)).toBe(false);
    expect(readdirSync(value.root).some((name) => name.includes(".import-"))).toBe(false);
  });

  it("aborts on the caller's signal at a copy boundary without publishing staging", async () => {
    const value = fixture();
    writeFileSync(join(value.source, "extra-1.txt"), "one");
    writeFileSync(join(value.source, "extra-2.txt"), "two");
    const controller = new AbortController();
    const progress: number[] = [];
    await expect(
      stageHostImport(
        value.lease,
        {
          sourceBackupPath: value.source,
          sourceDeclaredOffline: true,
          onCopyProgress: (copied) => {
            progress.push(copied);
            controller.abort();
          },
        },
        controller.signal,
      ),
    ).rejects.toThrow(/abort/iu);
    expect(progress).toHaveLength(1);
    expect(existsSync(value.lease.paths.dataRoot)).toBe(false);
    expect(readdirSync(value.root).some((name) => name.includes(".import-"))).toBe(false);
  });

  it("delivers progress incrementally while the event loop keeps running", async () => {
    const value = fixture();
    writeFileSync(join(value.source, "extra-1.txt"), "one");
    writeFileSync(join(value.source, "extra-2.txt"), "two");
    let deferredRan = false;
    const progress: Array<[number, number]> = [];
    await stageHostImport(value.lease, {
      sourceBackupPath: value.source,
      sourceDeclaredOffline: true,
      onCopyProgress: (copied, total) => {
        progress.push([copied, total]);
        if (!deferredRan) setImmediate(() => (deferredRan = true));
      },
    });
    // The synchronous copy could never yield to a macrotask mid-copy.
    expect(progress.length).toBe(3);
    expect(deferredRan).toBe(true);
    expect(progress.at(-1)?.[0]).toBe(progress.at(-1)?.[1]);
  });

  it("keeps the staging phase for recovery when cleanup after a failed copy also fails", async () => {
    const value = fixture();
    writeFileSync(join(value.source, "extra.txt"), "extra");
    cleanupFault.failForExistingPaths = true;
    try {
      await expect(
        stageHostImport(value.lease, {
          sourceBackupPath: value.source,
          sourceDeclaredOffline: true,
          onCopyProgress: () => {
            writeFileSync(join(value.source, "settings.json"), '{"changed":"during-copy"}');
          },
        }),
      ).rejects.toThrow(/synthetic cleanup failure/u);
    } finally {
      cleanupFault.failForExistingPaths = false;
    }
    // The cleanup failure must not rewrite the owner record back to
    // "preparing": the staging phase is the recovery evidence that the next
    // launch classifies, and the failed destination was never published.
    expect(readHostOwnerRecord(value.lease.paths)?.phase).toBe("staging-import");
    expect(existsSync(value.lease.paths.dataRoot)).toBe(false);
  });
});
