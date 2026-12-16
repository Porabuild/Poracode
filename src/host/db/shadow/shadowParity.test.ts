import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, initDatabase } from "../connection";
import { resolveBetterSqliteNativeBindingOptions } from "../nativeBinding";
import { nativeBindingEnv, sqliteAvailable } from "../runtimeItems.testFixtures";
import { dbAppendThreadTerminalOutput } from "@/host/db/terminalScrollback.testFixtures";
import { canonicalProjectionBytes } from "./canonicalFormat";
import { compareShadowSnapshot } from "./comparator";
import { exportShadowSnapshot } from "./exporter";
import { sha256Bytes } from "./manifest";
import { projectSnapshotWithOracle } from "./oracle";

type SqliteDatabase = InstanceType<typeof Database>;

const THREAD_ID = "thread-shadow";

function seedThread(sqlite: SqliteDatabase): void {
  sqlite.exec(`
    INSERT INTO projects (id, name, location_kind, created_at)
      VALUES ('project-shadow', 'shadow', 'local', '2026-01-01T00:00:00.000Z');
    INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
      VALUES ('${THREAD_ID}', 'project-shadow', 'shadow', 'codex', '{}',
        'working', 'working', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  `);
}

function appendCommitted(
  text: string,
  outputLength: number,
  executionGenerationId: string,
  streamGenerationId: string,
  highWaterByte: number,
): void {
  dbAppendThreadTerminalOutput(THREAD_ID, text, outputLength, undefined, {
    executionGenerationId,
    streamGenerationId,
    scopeKey: THREAD_ID,
    rootId: "root-shadow",
    highWaterByte,
  });
}

function openDatabase(path: string): SqliteDatabase {
  return new Database(path, {
    ...resolveBetterSqliteNativeBindingOptions(),
    fileMustExist: true,
  });
}

describe.skipIf(!sqliteAvailable)("storage shadow parity harness", () => {
  let directory: string;
  let databasePath: string;
  let snapshotDir: string;

  beforeEach(() => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    directory = mkdtempSync(join("tmp", "shadow-parity-"));
    databasePath = join(directory, "state.sqlite");
    snapshotDir = join(directory, "snapshot");
  });

  afterEach(() => {
    closeDatabase();
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
    rmSync(directory, { recursive: true, force: true });
  });

  it("produces byte-identical live projections from production ledger writes", async () => {
    const sqlite = initDatabase(databasePath) as SqliteDatabase;
    seedThread(sqlite);
    // Two commits for one generation prove commit_seq advancement; the
    // dynamic committed_at timestamp is projected as stored text.
    appendCommitted("hello", 5, "exec-alpha", "stream-a", 5);
    appendCommitted(" world", 11, "exec-alpha", "stream-a", 11);
    appendCommitted("β日本語", 4, "exec-beta", "stream-b", 10);
    appendCommitted("x", 1, "exec-gamma", "stream-c", 1);

    const manifest = await exportShadowSnapshot({
      database: sqlite,
      destination: snapshotDir,
      sourceKind: "live",
      createdAt: "2026-12-09T00:00:00.000Z",
      ownerGeneration: "owner-generation",
      ownerPhase: "active",
    });
    expect(manifest.schemaVersion).toBe(84);

    const comparison = compareShadowSnapshot(snapshotDir);
    expect(comparison.mismatches).toEqual([]);
    expect(comparison.ok).toBe(true);
    if (comparison.oracle.kind !== "projection" || comparison.rust.kind !== "projection")
      throw new Error("both readers must project a live snapshot");
    // THE proof: the two independent implementations agree byte-for-byte.
    expect(comparison.oracle.bytes.equals(comparison.rust.bytes)).toBe(true);
    expect(comparison.oracle.sha256).toBe(comparison.rust.sha256);
    expect(comparison.before.entries).toHaveLength(2);
    expect(comparison.after).toEqual(comparison.before);
    expect(comparison.after.sidecars).toEqual([]);

    const canonical = comparison.oracle.bytes.toString("utf8");
    expect(canonical.split("\n").slice(0, 6)).toEqual([
      "hostdb-shadow/v1",
      "shadowProjectionVersion\t1",
      "schemaVersion\t84",
      "ledger\tPRESENT",
      "rows\t3",
      "latest\t3",
    ]);
    expect(canonical).toContain(
      'row\texecution_generation_id=TEXT:"exec-alpha"\tstream_generation_id=TEXT:"stream-a"',
    );
    expect(canonical).toContain("committed_high_water_byte=INT:11\tcommit_seq=INT:2");
    expect(canonical).toContain('scope_key=TEXT:"thread-shadow"');
    expect(canonical).toContain(
      'latest\texecution_generation_id=TEXT:"exec-alpha"\tstream_generation_id=TEXT:"stream-a"\t' +
        "committed_high_water_byte=INT:11",
    );
    expect(canonical).toContain('stream_generation_id=TEXT:"stream-b"');
  });

  it("byte-matches composite-key ordering, rowid latest, and raw CESU-8 text", async () => {
    const sqlite = initDatabase(databasePath) as SqliteDatabase;
    const insert = sqlite.prepare(
      `INSERT INTO thread_terminal_stream_ledger (
         execution_generation_id, stream_generation_id, scope_key, root_id,
         committed_high_water_byte, commit_seq, committed_at
       ) VALUES (?, ?, CAST(? AS TEXT), 'root-shadow', ?, ?, ?)`,
    );
    // Insertion order deliberately differs from primary-key order. The second
    // row carries a UTF-8-encoded lone surrogate in scope_key, which must
    // project as three individual uppercase escapes. Binding the Buffer and
    // casting in SQL stores the exact bytes without a lossy string round-trip.
    insert.run("exec-a", "gen-z", Buffer.from("scope-a"), 0, 1, "2026-12-09T00:00:01.000Z");
    insert.run(
      "exec-b",
      "gen-1",
      Buffer.from([0x73, 0x63, 0x6f, 0x70, 0x65, 0x2d, 0xed, 0xa0, 0x80]),
      5,
      2,
      "2026-12-09T00:00:02.000Z",
    );
    insert.run("exec-a", "gen-a", Buffer.from("scope-a"), 9, 3, "2026-12-09T00:00:03.000Z");
    const manifest = await exportShadowSnapshot({
      database: sqlite,
      destination: snapshotDir,
      sourceKind: "old-release",
      createdAt: "2026-12-09T00:00:00.000Z",
    });
    expect(manifest.schemaVersion).toBe(84);

    const comparison = compareShadowSnapshot(snapshotDir);
    expect(comparison.mismatches).toEqual([]);
    if (comparison.oracle.kind !== "projection" || comparison.rust.kind !== "projection")
      throw new Error("both readers must project a live snapshot");
    expect(comparison.oracle.bytes.equals(comparison.rust.bytes)).toBe(true);

    const canonical = comparison.oracle.bytes.toString("utf8");
    const lines = canonical.split("\n");
    expect(lines[6]).toContain('execution_generation_id=TEXT:"exec-a"');
    expect(lines[6]).toContain('stream_generation_id=TEXT:"gen-a"');
    expect(lines[7]).toContain('execution_generation_id=TEXT:"exec-a"');
    expect(lines[7]).toContain('stream_generation_id=TEXT:"gen-z"');
    expect(lines[8]).toContain('execution_generation_id=TEXT:"exec-b"');
    expect(lines[8]).toContain('scope_key=TEXT:"scope-\\xED\\xA0\\x80"');
    expect(lines[9]).toBe(
      'latest\texecution_generation_id=TEXT:"exec-a"\tstream_generation_id=TEXT:"gen-a"\t' +
        "committed_high_water_byte=INT:9",
    );
    expect(lines[10]).toBe(
      'latest\texecution_generation_id=TEXT:"exec-b"\tstream_generation_id=TEXT:"gen-1"\t' +
        "committed_high_water_byte=INT:5",
    );
  });

  it("agrees on ledgerAbsent for a pre-schema-83 snapshot", async () => {
    const sqlite = initDatabase(databasePath) as SqliteDatabase;
    seedThread(sqlite);
    // Production scrollback without a StreamCommitRef: pre-upgrade history has
    // no ledger continuity claim.
    dbAppendThreadTerminalOutput(THREAD_ID, "pre-upgrade output", 18);
    closeDatabase();

    // Revert the additive ledger migration exactly as the migration test does.
    const reverter = openDatabase(databasePath);
    reverter.exec("DROP TABLE thread_terminal_stream_ledger");
    reverter.prepare("UPDATE app_state SET value = '82' WHERE key = 'schema_version'").run();
    reverter.close();

    const source = openDatabase(databasePath);
    await exportShadowSnapshot({
      database: source,
      destination: snapshotDir,
      sourceKind: "old-release",
      createdAt: "2026-12-09T00:00:00.000Z",
    });
    source.close();

    const comparison = compareShadowSnapshot(snapshotDir);
    expect(comparison.mismatches).toEqual([]);
    if (comparison.oracle.kind !== "projection" || comparison.rust.kind !== "projection")
      throw new Error("both readers must emit ledger ABSENT");
    expect(comparison.oracle.bytes.equals(comparison.rust.bytes)).toBe(true);
    expect(comparison.oracle.bytes.toString("utf8")).toBe(
      "hostdb-shadow/v1\n" +
        "shadowProjectionVersion\t1\n" +
        "schemaVersion\t82\n" +
        "ledger\tABSENT\n" +
        "rows\t0\n" +
        "latest\t0\n",
    );
  });

  it("agrees on schema-invalid when additive drift survives the version", async () => {
    const sqlite = initDatabase(databasePath) as SqliteDatabase;
    seedThread(sqlite);
    appendCommitted("drift", 5, "exec-drift", "stream-drift", 5);
    sqlite.exec("ALTER TABLE thread_terminal_stream_ledger ADD COLUMN repair_drift TEXT");
    await exportShadowSnapshot({
      database: sqlite,
      destination: snapshotDir,
      sourceKind: "live",
      createdAt: "2026-12-09T00:00:00.000Z",
    });

    const comparison = compareShadowSnapshot(snapshotDir);
    expect(comparison.ok).toBe(true);
    expect(comparison.mismatches).toEqual([]);
    if (comparison.oracle.kind !== "refusal" || comparison.rust.kind !== "refusal")
      throw new Error("both readers must refuse drifted schema");
    expect(comparison.oracle.code).toBe("schema-invalid");
    expect(comparison.rust.code).toBe("schema-invalid");
  });

  it("detects a corrupted oracle projection as a values mismatch", async () => {
    const sqlite = initDatabase(databasePath) as SqliteDatabase;
    seedThread(sqlite);
    appendCommitted("hello", 5, "exec-alpha", "stream-a", 5);
    appendCommitted(" world", 11, "exec-alpha", "stream-a", 11);
    await exportShadowSnapshot({
      database: sqlite,
      destination: snapshotDir,
      sourceKind: "live",
      createdAt: "2026-12-09T00:00:00.000Z",
    });

    const real = canonicalProjectionBytes(projectSnapshotWithOracle(snapshotDir)).toString("utf8");
    expect(real).toContain("committed_high_water_byte=INT:11");
    const corrupted = Buffer.from(
      real.replace("committed_high_water_byte=INT:11", "committed_high_water_byte=INT:12"),
    );
    const comparison = compareShadowSnapshot(snapshotDir, {
      oracle: () => ({ kind: "projection", bytes: corrupted, sha256: sha256Bytes(corrupted) }),
    });
    expect(comparison.ok).toBe(false);
    expect(comparison.mismatches.some((mismatch) => mismatch.kind === "values")).toBe(true);
  });

  it("detects a snapshot sidecar created during a read as snapshot mutation", async () => {
    const sqlite = initDatabase(databasePath) as SqliteDatabase;
    seedThread(sqlite);
    appendCommitted("hello", 5, "exec-alpha", "stream-a", 5);
    await exportShadowSnapshot({
      database: sqlite,
      destination: snapshotDir,
      sourceKind: "live",
      createdAt: "2026-12-09T00:00:00.000Z",
    });

    const comparison = compareShadowSnapshot(snapshotDir, {
      oracle: (path) => {
        const projection = projectSnapshotWithOracle(path);
        writeFileSync(join(path, "state.sqlite-journal"), Buffer.from([0]));
        const bytes = canonicalProjectionBytes(projection);
        return { kind: "projection", bytes, sha256: sha256Bytes(bytes) };
      },
    });
    expect(comparison.ok).toBe(false);
    expect(comparison.mismatches.some((mismatch) => mismatch.kind === "snapshot-mutation")).toBe(
      true,
    );
    expect(comparison.after.sidecars).toContain("state.sqlite-journal");
  });

  it("detects process-level refusal asymmetry", async () => {
    const sqlite = initDatabase(databasePath) as SqliteDatabase;
    seedThread(sqlite);
    appendCommitted("hello", 5, "exec-alpha", "stream-a", 5);
    await exportShadowSnapshot({
      database: sqlite,
      destination: snapshotDir,
      sourceKind: "live",
      createdAt: "2026-12-09T00:00:00.000Z",
    });

    const comparison = compareShadowSnapshot(snapshotDir, {
      rust: () => ({ kind: "refusal", code: "schema-invalid", detail: "injected refusal" }),
    });
    expect(comparison.ok).toBe(false);
    expect(
      comparison.mismatches.some((mismatch) => mismatch.kind === "process-level-refusal-asymmetry"),
    ).toBe(true);
  });
});
