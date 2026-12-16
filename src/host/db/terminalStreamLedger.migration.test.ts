import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import Database from "@/shared/sqliteCompat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, initDatabase } from "./connection";
import { nativeBindingEnv, sqliteAvailable } from "./runtimeItems.testFixtures";

type SqliteDatabase = InstanceType<typeof Database>;

describe.skipIf(!sqliteAvailable)("migration 84 terminal stream write-back ledger", () => {
  let directory: string;
  let path: string;

  beforeEach(() => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    directory = mkdtempSync(join("tmp", "stream-ledger-migration-"));
    path = join(directory, "state.sqlite");
  });

  afterEach(() => {
    closeDatabase();
    rmSync(directory, { recursive: true, force: true });
  });

  it("creates the ledger table empty on a pre-upgrade database with scrollback evidence intact", () => {
    const sqlite = initDatabase(path) as SqliteDatabase;
    sqlite.exec(`
      INSERT INTO projects (id, name, location_kind, created_at)
        VALUES ('project-evidence', 'evidence', 'local', '2026-01-01T00:00:00.000Z');
      INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
        VALUES ('thread-evidence', 'project-evidence', 'evidence', 'codex', '{}', 'working', 'working', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    sqlite
      .prepare(
        `INSERT INTO thread_terminal_scrollback
           (thread_id, transcript, output_length, chunked, stored_chars, next_seq)
         VALUES ('thread-evidence', 'pre-upgrade output', 18, 0, 18, 0)`,
      )
      .run();
    closeDatabase();

    // Revert the database to its exact schema-83 state (the state migration
    // 84 upgrades from): the additive ledger migration never transforms data,
    // so dropping the new artifacts is a faithful pre-upgrade database.
    const reverter = new Database(
      path,
      nativeBindingEnv ? { nativeBinding: nativeBindingEnv } : {},
    );
    reverter.exec(`DROP TABLE thread_terminal_stream_ledger`);
    reverter.prepare("UPDATE app_state SET value = '83' WHERE key = 'schema_version'").run();
    expect(
      reverter
        .prepare("SELECT name FROM sqlite_master WHERE name = 'thread_terminal_stream_ledger'")
        .all(),
    ).toHaveLength(0);
    reverter.close();

    const migrated = initDatabase(path) as SqliteDatabase;
    expect(
      (
        migrated.prepare("SELECT value FROM app_state WHERE key = 'schema_version'").get() as {
          value: string;
        }
      ).value,
    ).toBe("84");
    const evidence = migrated
      .prepare("SELECT * FROM thread_terminal_scrollback WHERE thread_id = 'thread-evidence'")
      .get() as { transcript: string; output_length: number };
    expect(evidence.transcript).toBe("pre-upgrade output");
    expect(evidence.output_length).toBe(18);
    // The ledger starts empty: pre-upgrade executions have no rows, which the
    // continuity decision matrix reads as generation replacement — never as
    // fabricated continuity.
    expect(
      migrated.prepare("SELECT COUNT(*) AS count FROM thread_terminal_stream_ledger").get(),
    ).toMatchObject({ count: 0 });
  });

  it("enforces the ledger constraints declared in the migration", () => {
    const sqlite = initDatabase(path) as SqliteDatabase;
    const insert = sqlite.prepare(
      `INSERT INTO thread_terminal_stream_ledger (
         execution_generation_id, stream_generation_id, scope_key, root_id,
         committed_high_water_byte, commit_seq, committed_at
       ) VALUES ('e', 's', 'scope', 'root', ?, ?, '2026-01-01T00:00:00.000Z')`,
    );
    expect(() => insert.run(-1, 1)).toThrow(/constraint/i);
    expect(() => insert.run(0, 0)).toThrow(/constraint/i);
    expect(() => insert.run(0, 1)).not.toThrow();
    // The primary key is the generation pair, not either identity alone.
    expect(() => insert.run(5, 1)).toThrow(/constraint/i);
  });
});
