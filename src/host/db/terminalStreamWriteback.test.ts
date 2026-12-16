import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type Database from "@/shared/sqliteCompat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, initDatabase } from "./connection";
import { nativeBindingEnv, sqliteAvailable } from "./runtimeItems.testFixtures";
import { dbAppendThreadTerminalOutput } from "@/host/db/terminalScrollback.testFixtures";
import { terminalScrollbackStore } from "./terminalScrollbackStore.testFixtures";
import { terminalStreamLedgerStore } from "./terminalStreamLedgerStore.testFixtures";

type SqliteDatabase = InstanceType<typeof Database>;

const commit = (
  highWaterByte: number,
  streamGenerationId = "stream-1",
  executionGenerationId = "exec-1",
) => ({
  executionGenerationId,
  streamGenerationId,
  scopeKey: "thread-wb",
  rootId: "root-1",
  highWaterByte,
});

describe.skipIf(!sqliteAvailable)("terminal stream write-back integration", () => {
  let directory: string;
  let sqlite: SqliteDatabase;

  beforeEach(() => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    directory = mkdtempSync(join("tmp", "stream-writeback-"));
    sqlite = initDatabase(join(directory, "state.sqlite")) as SqliteDatabase;
    sqlite.exec(`
      INSERT INTO projects (id, name, location_kind, created_at)
        VALUES ('project-wb', 'wb', 'local', '2026-01-01T00:00:00.000Z');
      INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
        VALUES ('thread-wb', 'project-wb', 'wb', 'codex', '{}', 'working', 'working', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
  });

  afterEach(() => {
    closeDatabase();
    rmSync(directory, { recursive: true, force: true });
  });

  it("commits the ledger row with the scrollback append", () => {
    dbAppendThreadTerminalOutput("thread-wb", "hello", 5, undefined, commit(5));
    const row = terminalStreamLedgerStore(sqlite).read("exec-1", "stream-1");
    expect(row).toMatchObject({
      committedHighWaterByte: 5,
      scopeKey: "thread-wb",
      rootId: "root-1",
      commitSeq: 1,
    });
    expect(terminalScrollbackStore(sqlite).read("thread-wb")?.transcript).toBe("hello");
  });

  it("advances the high-water monotonically across appends", () => {
    dbAppendThreadTerminalOutput("thread-wb", "hello", 5, undefined, commit(5));
    dbAppendThreadTerminalOutput("thread-wb", " world", 11, undefined, commit(11));
    const row = terminalStreamLedgerStore(sqlite).read("exec-1", "stream-1");
    expect(row?.committedHighWaterByte).toBe(11);
    expect(row?.commitSeq).toBe(2);
    expect(terminalScrollbackStore(sqlite).read("thread-wb")?.transcript).toBe("hello world");
  });

  it("rolls back the scrollback append when the ledger commit refuses regression", () => {
    dbAppendThreadTerminalOutput("thread-wb", "hello", 5, undefined, commit(5));
    expect(() => dbAppendThreadTerminalOutput("thread-wb", "bad", 8, undefined, commit(3))).toThrow(
      /regression refused/,
    );
    // Atomicity proof: the refused ledger commit took the scrollback append
    // down with it — the ledger can never diverge from what scrollback holds.
    expect(terminalScrollbackStore(sqlite).read("thread-wb")?.transcript).toBe("hello");
    expect(terminalScrollbackStore(sqlite).read("thread-wb")?.outputLength).toBe(5);
    expect(
      terminalStreamLedgerStore(sqlite).read("exec-1", "stream-1")?.committedHighWaterByte,
    ).toBe(5);
  });

  it("tracks independent executions independently", () => {
    dbAppendThreadTerminalOutput("thread-wb", "first", 5, undefined, commit(5, "stream-1"));
    dbAppendThreadTerminalOutput(
      "thread-wb",
      "second",
      11,
      undefined,
      commit(11, "stream-2", "exec-2"),
    );
    const ledger = terminalStreamLedgerStore(sqlite);
    expect(ledger.read("exec-1", "stream-1")?.committedHighWaterByte).toBe(5);
    expect(ledger.read("exec-2", "stream-2")?.committedHighWaterByte).toBe(11);
  });

  it("retires the superseded generation when its replacement first commits", () => {
    // Re-adoption with replaced continuity mints a fresh generation; once the
    // replacement commits, the superseded row must be gone so the re-adoption
    // ledger lookup can never resolve a stale generation for the execution.
    dbAppendThreadTerminalOutput("thread-wb", "first", 5, undefined, commit(5, "stream-1"));
    dbAppendThreadTerminalOutput("thread-wb", "second", 11, undefined, commit(11, "stream-2"));
    const ledger = terminalStreamLedgerStore(sqlite);
    expect(ledger.read("exec-1", "stream-1")).toBeUndefined();
    expect(ledger.read("exec-1", "stream-2")?.committedHighWaterByte).toBe(11);
  });
});
