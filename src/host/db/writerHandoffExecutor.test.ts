/**
 * Slice 5e rehearsal: quiesced handoff to the real Rust writer with online
 * backup + receipt + quick_check/integrity_check + canary + shadow parity,
 * mid-handoff abort recovery, and full rollback to the TypeScript writer.
 */
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, getSqlite, initDatabase } from "./connection";
import { LATEST_SCHEMA_VERSION, computeDatabaseRegistryDigest } from "./migrations";
import { dbSetState } from "./projectsThreads";
import { nativeBindingEnv, sqliteAvailable } from "./runtimeItems.testFixtures";
import {
  executeQuiescedWriterHandoff,
  rollbackWriterHandoffToTypeScript,
  WRITER_HANDOFF_CANARY_KEY,
} from "./writerHandoffExecutor";
import {
  WriterHandoffRefusedError,
  assertWriterHandoffAllowsSourceOpen,
  readWriterHandoffJournal,
  type WriterHandoffEvidence,
  type WriterHandoffRoot,
  type WriterHandoffSource,
} from "./writerHandoffJournal";

const tempDirs: string[] = [];

function makeHostRoot(): { root: WriterHandoffRoot; dataRoot: string; dbPath: string } {
  const dataRoot = mkdtempSync(join(tmpdir(), "poracode-writer-handoff-"));
  tempDirs.push(dataRoot);
  return {
    root: { dataRoot, profileNamespace: "slice5e-test" },
    dataRoot,
    dbPath: join(dataRoot, "state.sqlite"),
  };
}

function removeSidecars(dbPath: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const candidate = `${dbPath}${suffix}`;
    if (existsSync(candidate)) rmSync(candidate, { force: true });
  }
}

function seedDatabase(dbPath: string): void {
  initDatabase(dbPath);
  try {
    getSqlite().exec(`
      INSERT INTO projects (id, name, location_kind, location_path, created_at)
        VALUES ('p1', 'P1', 'posix', '/tmp/slice5e-p1', '2026-01-01T00:00:00.000Z');
      INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
        VALUES ('t1', 'p1', 'Slice 5e thread', 'claude', '{"model":"seed"}', 'inactive', 'none', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    getSqlite().pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    closeDatabase();
  }
  removeSidecars(dbPath);
}

function sourceDescriptor(): WriterHandoffSource {
  return {
    implementation: "typescript",
    ownerGeneration: "slice5e-owner",
    schemaVersion: LATEST_SCHEMA_VERSION,
    registryDigest: computeDatabaseRegistryDigest(),
  };
}

const EVIDENCE: WriterHandoffEvidence = {
  checkpointed: true,
  writersClosed: true,
  readersClosed: true,
  runtimeQueueEmpty: true,
  controlQueueEmpty: true,
  sidecarsAbsent: true,
};

function latestPhase(root: WriterHandoffRoot): string | undefined {
  return readWriterHandoffJournal(root)?.transitions.at(-1)?.phase;
}

function readStateValue(dbPath: string, key: string): string | undefined {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare("SELECT value FROM app_state WHERE key = ?").get(key) as
      | { value?: string }
      | undefined;
    return row?.value;
  } finally {
    db.close();
  }
}

beforeEach(() => {
  if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
});

afterEach(() => {
  closeDatabase();
  delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(!sqliteAvailable)("writer handoff rehearsal", { timeout: 180_000 }, () => {
  it("completes a quiesced handoff with backup receipt, checks, canary, and shadow parity", async () => {
    const { root, dbPath } = makeHostRoot();
    seedDatabase(dbPath);

    const result = await executeQuiescedWriterHandoff({
      hostRoot: root,
      transitionId: "handoff-complete-1",
      source: sourceDescriptor(),
      quiesce: async () => EVIDENCE,
    });

    expect(result.phase).toBe("completed");
    expect(result.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(result.registryDigest).toBe(computeDatabaseRegistryDigest());
    expect(result.shadowComparisonOk).toBe(true);
    expect(result.databaseSha256).toMatch(/^[a-f0-9]{64}$/u);

    const receipt = JSON.parse(readFileSync(result.receiptPath, "utf8")) as {
      databaseSha256: string;
      schemaVersion: number;
      registryDigest: string;
      transitionId: string;
      createdAt: string;
    };
    expect(receipt.transitionId).toBe("handoff-complete-1");
    expect(receipt.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(receipt.registryDigest).toBe(computeDatabaseRegistryDigest());
    expect(receipt.databaseSha256).toBe(result.databaseSha256);
    expect(receipt.databaseSha256).toBe(
      createHash("sha256").update(readFileSync(result.backupPath)).digest("hex"),
    );

    const backup = new Database(result.backupPath, { readonly: true, fileMustExist: true });
    try {
      const checks = backup.prepare("PRAGMA quick_check").all() as Array<{ quick_check: string }>;
      expect(checks.every((row) => row.quick_check === "ok")).toBe(true);
    } finally {
      backup.close();
    }

    expect(latestPhase(root)).toBe("completed");
    const record = readWriterHandoffJournal(root)?.transitions.at(-1);
    expect(record?.target?.registryDigest).toBe(computeDatabaseRegistryDigest());
    expect(record?.note).toContain("backup-receipt.json");

    // Inspect sidecar quiescence before read-only probes: opening a WAL-mode
    // database legitimately recreates -wal/-shm even when the probe writes nothing.
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      expect(existsSync(`${dbPath}${suffix}`)).toBe(false);
    }
    expect(readStateValue(dbPath, WRITER_HANDOFF_CANARY_KEY)).toBe("handoff-complete-1");
    expect(readStateValue(dbPath, "schema_version")).toBe(String(LATEST_SCHEMA_VERSION));
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      expect(db.prepare("SELECT title FROM threads WHERE id = 't1'").get()).toEqual({
        title: "Slice 5e thread",
      });
    } finally {
      db.close();
    }
  });

  it("aborts cleanly on a bad registry digest and after an injected mid-handoff failure", async () => {
    const { root, dbPath } = makeHostRoot();
    seedDatabase(dbPath);

    await expect(
      executeQuiescedWriterHandoff({
        hostRoot: root,
        transitionId: "handoff-bad-digest",
        source: sourceDescriptor(),
        quiesce: async () => EVIDENCE,
        expectedRegistryDigest: "0".repeat(64),
      }),
    ).rejects.toThrow(/registry digest/u);
    // Handshake validation runs before prepare: no transition was recorded.
    expect(readWriterHandoffJournal(root)).toBeUndefined();
    expect(() => assertWriterHandoffAllowsSourceOpen(root)).not.toThrow();

    await expect(
      executeQuiescedWriterHandoff({
        hostRoot: root,
        transitionId: "handoff-injected-failure",
        source: sourceDescriptor(),
        quiesce: async () => EVIDENCE,
        afterQuiesce: () => {
          throw new Error("injected failure after quiesce");
        },
      }),
    ).rejects.toThrow(/injected failure/u);
    expect(latestPhase(root)).toBe("aborted");
    expect(readStateValue(dbPath, WRITER_HANDOFF_CANARY_KEY)).toBeUndefined();
    expect(readStateValue(dbPath, "schema_version")).toBe(String(LATEST_SCHEMA_VERSION));

    // TypeScript reopens as sole writer and writes cleanly.
    initDatabase(dbPath);
    try {
      dbSetState("after-abort", "yes");
    } finally {
      closeDatabase();
    }
    removeSidecars(dbPath);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      expect(existsSync(`${dbPath}${suffix}`)).toBe(false);
    }
    expect(readStateValue(dbPath, "after-abort")).toBe("yes");
  });

  it("rolls a completed handoff back to TypeScript proving exactly one owner", async () => {
    const { root, dbPath } = makeHostRoot();
    seedDatabase(dbPath);

    await executeQuiescedWriterHandoff({
      hostRoot: root,
      transitionId: "handoff-rollback-1",
      source: sourceDescriptor(),
      quiesce: async () => EVIDENCE,
    });
    expect(latestPhase(root)).toBe("completed");
    expect(() => assertWriterHandoffAllowsSourceOpen(root)).toThrow(/target owns/u);

    // Newer accepted writes block a plain rollback.
    expect(() =>
      rollbackWriterHandoffToTypeScript({
        hostRoot: root,
        transitionId: "handoff-rollback-1",
        newerAcceptedWritesExist: true,
      }),
    ).toThrow(/Newer accepted writes/u);
    expect(latestPhase(root)).toBe("completed");

    const rolledBack = rollbackWriterHandoffToTypeScript({
      hostRoot: root,
      transitionId: "handoff-rollback-1",
      rollbackTransitionId: "handoff-rollback-1-rollback",
      allowLiveDatabaseRollback: true,
      newerAcceptedWritesExist: true,
    });
    expect(rolledBack.phase).toBe("aborted");
    expect(latestPhase(root)).toBe("aborted");
    expect(() => assertWriterHandoffAllowsSourceOpen(root)).not.toThrow();

    initDatabase(dbPath);
    try {
      dbSetState("rolled-back", "yes");
      const title = getSqlite().prepare("SELECT title FROM threads WHERE id = 't1'").get() as {
        title: string;
      };
      expect(title.title).toBe("Slice 5e thread");
    } finally {
      closeDatabase();
    }
    removeSidecars(dbPath);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      expect(existsSync(`${dbPath}${suffix}`)).toBe(false);
    }
    expect(readStateValue(dbPath, "rolled-back")).toBe("yes");
    expect(readStateValue(dbPath, WRITER_HANDOFF_CANARY_KEY)).toBe("handoff-rollback-1");
  });

  it("fences initDatabase after completion and re-allows it after rollback", async () => {
    const { root, dbPath } = makeHostRoot();
    seedDatabase(dbPath);

    await executeQuiescedWriterHandoff({
      hostRoot: root,
      transitionId: "handoff-fence-1",
      source: sourceDescriptor(),
      quiesce: async () => EVIDENCE,
    });
    expect(latestPhase(root)).toBe("completed");

    // Dual-writer prevention: the TypeScript source must refuse to reopen
    // the database while the Rust target owns it.
    expect(() => initDatabase(dbPath)).toThrow(WriterHandoffRefusedError);
    expect(() => initDatabase(dbPath)).toThrow(/target owns/u);
    // The refused opens never touched the database file.
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      expect(existsSync(`${dbPath}${suffix}`)).toBe(false);
    }

    rollbackWriterHandoffToTypeScript({
      hostRoot: root,
      transitionId: "handoff-fence-1",
      rollbackTransitionId: "handoff-fence-1-rollback",
      allowLiveDatabaseRollback: true,
    });
    expect(latestPhase(root)).toBe("aborted");

    // Ownership returned: initDatabase succeeds cleanly again.
    initDatabase(dbPath);
    try {
      dbSetState("fence-rolled-back", "yes");
    } finally {
      closeDatabase();
    }
    removeSidecars(dbPath);
    expect(readStateValue(dbPath, "fence-rolled-back")).toBe("yes");
    expect(readStateValue(dbPath, WRITER_HANDOFF_CANARY_KEY)).toBe("handoff-fence-1");
  });

  it("refuses unsafe transition ids before touching the journal or backup path", async () => {
    const { root, dataRoot } = makeHostRoot();
    for (const transitionId of ["../evil", "a/b", "a\\b", "a..b", "bad\u0001id", ""]) {
      await expect(
        executeQuiescedWriterHandoff({
          hostRoot: root,
          transitionId,
          source: sourceDescriptor(),
          quiesce: async () => EVIDENCE,
        }),
      ).rejects.toThrow(/Invalid writer-handoff transition id/u);
    }
    expect(readWriterHandoffJournal(root)).toBeUndefined();
    expect(existsSync(join(dataRoot, "writer-handoff-backups"))).toBe(false);
  });

  it("refuses a new handoff after completion until an explicit rollback", async () => {
    const { root, dbPath } = makeHostRoot();
    seedDatabase(dbPath);

    await executeQuiescedWriterHandoff({
      hostRoot: root,
      transitionId: "handoff-again-1",
      source: sourceDescriptor(),
      quiesce: async () => EVIDENCE,
    });
    expect(latestPhase(root)).toBe("completed");

    const second = executeQuiescedWriterHandoff({
      hostRoot: root,
      transitionId: "handoff-again-2",
      source: sourceDescriptor(),
      quiesce: async () => EVIDENCE,
    });
    await expect(second).rejects.toBeInstanceOf(WriterHandoffRefusedError);
    await expect(
      executeQuiescedWriterHandoff({
        hostRoot: root,
        transitionId: "handoff-again-3",
        source: sourceDescriptor(),
        quiesce: async () => EVIDENCE,
      }),
    ).rejects.toThrow(/already completed/u);
    // The completed fence is intact: no new transition was prepared.
    expect(readWriterHandoffJournal(root)?.transitions).toHaveLength(1);
    expect(readWriterHandoffJournal(root)?.transitions.at(-1)?.transitionId).toBe(
      "handoff-again-1",
    );
    expect(latestPhase(root)).toBe("completed");

    rollbackWriterHandoffToTypeScript({
      hostRoot: root,
      transitionId: "handoff-again-1",
      rollbackTransitionId: "handoff-again-1-rollback",
      allowLiveDatabaseRollback: true,
    });
    expect(latestPhase(root)).toBe("aborted");
  });
});
