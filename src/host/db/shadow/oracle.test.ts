import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveBetterSqliteNativeBindingOptions } from "../nativeBinding";
import { nativeBindingEnv, sqliteAvailable } from "../runtimeItems.testFixtures";
import { canonicalProjectionBytes } from "./canonicalFormat";
import { ShadowRefusal } from "./errors";
import { sha256File, writeShadowManifest, type ShadowManifestV1 } from "./manifest";
import { projectSnapshotWithOracle } from "./oracle";

type SqliteDatabase = InstanceType<typeof Database>;

const LEDGER_DDL = `
  CREATE TABLE thread_terminal_stream_ledger (
    execution_generation_id TEXT NOT NULL,
    stream_generation_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    root_id TEXT NOT NULL,
    committed_high_water_byte INTEGER NOT NULL CHECK(committed_high_water_byte >= 0),
    commit_seq INTEGER NOT NULL CHECK(commit_seq > 0),
    committed_at TEXT NOT NULL,
    PRIMARY KEY (execution_generation_id, stream_generation_id)
  );
  CREATE INDEX idx_stream_ledger_scope
    ON thread_terminal_stream_ledger (scope_key);
`;

function manifestFor(
  snapshotDir: string,
  schemaVersion: number,
  overrides: Partial<ShadowManifestV1> = {},
): ShadowManifestV1 {
  return {
    shadowFormatVersion: 1,
    schemaVersion,
    databaseSha256: sha256File(join(snapshotDir, "state.sqlite")),
    sourceKind: "live",
    createdAt: "2026-12-09T00:00:00.000Z",
    ownerGeneration: "owner-generation",
    ownerPhase: "active",
    ...overrides,
  };
}

function refusalCode(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof ShadowRefusal) return error.code;
    throw error;
  }
  throw new Error("expected a shadow refusal");
}

describe.skipIf(!sqliteAvailable)("TypeScript shadow oracle", () => {
  let directory: string;
  let snapshotDir: string;
  let databasePath: string;

  beforeEach(() => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    directory = mkdtempSync(join("tmp", "shadow-oracle-"));
    snapshotDir = join(directory, "snapshot");
    databasePath = join(snapshotDir, "state.sqlite");
  });

  afterEach(() => {
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
    rmSync(directory, { recursive: true, force: true });
  });

  function openSnapshot(schemaVersion: number, withLedger: boolean): SqliteDatabase {
    mkdirSync(snapshotDir);
    const sqlite = new Database(databasePath, {
      ...resolveBetterSqliteNativeBindingOptions(),
      fileMustExist: false,
    });
    sqlite.exec("CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
    sqlite
      .prepare("INSERT INTO app_state (key, value) VALUES ('schema_version', ?)")
      .run(String(schemaVersion));
    if (withLedger) sqlite.exec(LEDGER_DDL);
    return sqlite;
  }

  it("projects the README example byte-for-byte, including a CESU-8 scope", () => {
    const sqlite = openSnapshot(83, true);
    sqlite
      .prepare(
        `INSERT INTO thread_terminal_stream_ledger (
           execution_generation_id, stream_generation_id, scope_key, root_id,
           committed_high_water_byte, commit_seq, committed_at
         ) VALUES ('exec-1', 'gen-a', CAST(x'73636f70652deda080' AS TEXT), 'root-1', 42, 3,
                   '2026-12-09T00:00:00.000Z')`,
      )
      .run();
    sqlite.close();
    writeShadowManifest(snapshotDir, manifestFor(snapshotDir, 83));

    const projection = projectSnapshotWithOracle(snapshotDir);
    expect(projection.schemaVersion).toBe(83);
    expect(canonicalProjectionBytes(projection).toString("utf8")).toBe(
      "hostdb-shadow/v1\n" +
        "shadowProjectionVersion\t1\n" +
        "schemaVersion\t83\n" +
        "ledger\tPRESENT\n" +
        "rows\t1\n" +
        "latest\t1\n" +
        'row\texecution_generation_id=TEXT:"exec-1"\tstream_generation_id=TEXT:"gen-a"\t' +
        'scope_key=TEXT:"scope-\\xED\\xA0\\x80"\troot_id=TEXT:"root-1"\t' +
        "committed_high_water_byte=INT:42\tcommit_seq=INT:3\t" +
        'committed_at=TEXT:"2026-12-09T00:00:00.000Z"\n' +
        'latest\texecution_generation_id=TEXT:"exec-1"\tstream_generation_id=TEXT:"gen-a"\t' +
        "committed_high_water_byte=INT:42\n",
    );
  });

  it("selects the greatest rowid per execution and sorts by primary key", () => {
    const sqlite = openSnapshot(83, true);
    const insert = sqlite.prepare(
      `INSERT INTO thread_terminal_stream_ledger (
         execution_generation_id, stream_generation_id, scope_key, root_id,
         committed_high_water_byte, commit_seq, committed_at
       ) VALUES (?, ?, 'scope', 'root', ?, 1, '2026-12-09T00:00:00.000Z')`,
    );
    // Insertion order is deliberately not primary-key order; gen-z is the last
    // row for exec-a only in primary-key order, not rowid order.
    insert.run("exec-a", "gen-z", 1);
    insert.run("exec-b", "gen-1", 2);
    insert.run("exec-a", "gen-a", 3);
    sqlite.close();
    writeShadowManifest(snapshotDir, manifestFor(snapshotDir, 83));

    const projection = projectSnapshotWithOracle(snapshotDir);
    if (projection.ledger.kind !== "present") throw new Error("expected a present ledger");
    expect(
      projection.ledger.rows.map((row) => [
        row.executionGenerationId.toString(),
        row.streamGenerationId.toString(),
      ]),
    ).toEqual([
      ["exec-a", "gen-a"],
      ["exec-a", "gen-z"],
      ["exec-b", "gen-1"],
    ]);
    expect(
      projection.ledger.latest.map((row) => [
        row.executionGenerationId.toString(),
        row.streamGenerationId.toString(),
        row.committedHighWaterByte,
      ]),
    ).toEqual([
      ["exec-a", "gen-a", 3n],
      ["exec-b", "gen-1", 2n],
    ]);
  });

  it("refuses additive schema drift on the ledger even at schema 83", () => {
    const sqlite = openSnapshot(83, true);
    sqlite.exec("ALTER TABLE thread_terminal_stream_ledger ADD COLUMN drift TEXT");
    sqlite.close();
    writeShadowManifest(snapshotDir, manifestFor(snapshotDir, 83));
    expect(refusalCode(() => projectSnapshotWithOracle(snapshotDir))).toBe("schema-invalid");
  });

  it("refuses a pre-83 snapshot that still carries ledger objects", () => {
    const sqlite = openSnapshot(82, true);
    sqlite.close();
    writeShadowManifest(snapshotDir, manifestFor(snapshotDir, 82));
    expect(refusalCode(() => projectSnapshotWithOracle(snapshotDir))).toBe("schema-invalid");
  });

  it("refuses app_state drift and a missing schema_version row", () => {
    let sqlite = openSnapshot(83, true);
    sqlite.exec("ALTER TABLE app_state ADD COLUMN extra TEXT");
    sqlite.close();
    writeShadowManifest(snapshotDir, manifestFor(snapshotDir, 83));
    expect(refusalCode(() => projectSnapshotWithOracle(snapshotDir))).toBe("schema-invalid");

    rmSync(snapshotDir, { recursive: true, force: true });
    sqlite = openSnapshot(83, true);
    sqlite.exec("DELETE FROM app_state WHERE key = 'schema_version'");
    sqlite.close();
    writeShadowManifest(snapshotDir, manifestFor(snapshotDir, 83));
    expect(refusalCode(() => projectSnapshotWithOracle(snapshotDir))).toBe("sqlite");
  });

  it("refuses an unknown manifest field, a sidecar, and a hash mismatch", () => {
    let sqlite = openSnapshot(83, true);
    sqlite.close();
    writeShadowManifest(snapshotDir, manifestFor(snapshotDir, 83));
    const manifestText = JSON.stringify({
      ...manifestFor(snapshotDir, 83),
      unexpected: true,
    });
    writeFileSync(join(snapshotDir, "manifest.json"), manifestText);
    expect(refusalCode(() => projectSnapshotWithOracle(snapshotDir))).toBe("manifest-invalid");

    writeShadowManifest(snapshotDir, manifestFor(snapshotDir, 83));
    writeFileSync(join(snapshotDir, "state.sqlite-wal"), Buffer.alloc(0));
    expect(refusalCode(() => projectSnapshotWithOracle(snapshotDir))).toBe("sidecar-present");

    rmSync(join(snapshotDir, "state.sqlite-wal"));
    writeShadowManifest(snapshotDir, manifestFor(snapshotDir, 83));
    sqlite = new Database(databasePath, resolveBetterSqliteNativeBindingOptions());
    sqlite.exec("PRAGMA journal_mode = DELETE");
    sqlite.exec("CREATE TABLE evidence (value TEXT)");
    sqlite.close();
    expect(refusalCode(() => projectSnapshotWithOracle(snapshotDir))).toBe("hash-mismatch");
  });

  it("does not create sidecars or mutate the snapshot while projecting", () => {
    const sqlite = openSnapshot(83, true);
    sqlite.close();
    writeShadowManifest(snapshotDir, manifestFor(snapshotDir, 83));
    const before = sha256File(databasePath);
    projectSnapshotWithOracle(snapshotDir);
    expect(sha256File(databasePath)).toBe(before);
    expect(() => projectSnapshotWithOracle(snapshotDir)).not.toThrow();
  });

  it("exposes typed refusals rather than raw SQLite errors", () => {
    const sqlite = openSnapshot(83, true);
    sqlite.close();
    writeShadowManifest(snapshotDir, manifestFor(snapshotDir, 83));
    writeFileSync(join(snapshotDir, "state.sqlite-wal"), Buffer.alloc(0));
    expect(() => projectSnapshotWithOracle(snapshotDir)).toThrowError(ShadowRefusal);
    expect(refusalCode(() => projectSnapshotWithOracle(snapshotDir))).toBe("sidecar-present");
  });
});
