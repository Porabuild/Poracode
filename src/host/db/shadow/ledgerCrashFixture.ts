/**
 * Real-process crash fixture for the storage shadowing slice.
 *
 * Writes one scrollback append with a durable `StreamCommitRef` (the ledger
 * row lands in the same transaction), then opens a second append inside an
 * uncommitted transaction, fsyncs a marker, and waits to be SIGKILLed before
 * any clean close or checkpoint. The parent snapshots the WAL-bearing
 * database and both readers must return the committed row and must not
 * return the uncommitted transaction.
 *
 * Never imported by a production entry point; the crash test bundles it with
 * esbuild and kills it.
 */
import { closeSync, fsyncSync, openSync, writeSync } from "node:fs";
import { initDatabase } from "@/host/db/connection";
import { dbAppendThreadTerminalOutput } from "@/host/db/terminalScrollback.testFixtures";

const THREAD_ID = "thread-ledger-crash";
const PROJECT_ID = "project-ledger-crash";
const COMMITTED_GENERATION = {
  executionGenerationId: "exec-committed",
  streamGenerationId: "stream-committed",
  scopeKey: THREAD_ID,
  rootId: "root-crash",
};
const UNCOMMITTED_GENERATION = {
  executionGenerationId: "exec-uncommitted",
  streamGenerationId: "stream-uncommitted",
  scopeKey: THREAD_ID,
  rootId: "root-crash",
};
const COMMITTED_TEXT = "committed-before-crash";
const UNCOMMITTED_TEXT = "uncommitted-and-killed";

function requiredArgument(index: number, name: string): string {
  const value = process.argv[index];
  if (!value) throw new Error(`Missing ledger crash fixture ${name}.`);
  return value;
}

function durableMarker(path: string): void {
  const descriptor = openSync(path, "a");
  try {
    writeSync(descriptor, "committed\n");
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

const databasePath = requiredArgument(2, "database path");
const markerPath = requiredArgument(3, "marker path");

const sqlite = initDatabase(databasePath);
sqlite.exec(`
  INSERT INTO projects (id, name, location_kind, created_at)
    VALUES ('${PROJECT_ID}', 'ledger crash', 'local', '2026-01-01T00:00:00.000Z');
  INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
    VALUES ('${THREAD_ID}', '${PROJECT_ID}', 'ledger crash', 'fixture-agent', '{}',
      'working', 'working', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
`);
// Keep the committed write in the WAL until the process is killed; the parent
// asserts the WAL-bearing database exists before it exports.
sqlite.pragma("wal_autocheckpoint = 0");

dbAppendThreadTerminalOutput(THREAD_ID, COMMITTED_TEXT, COMMITTED_TEXT.length, undefined, {
  ...COMMITTED_GENERATION,
  highWaterByte: COMMITTED_TEXT.length,
});

// An uncommitted transaction that must be rolled back by every reader. The
// production append path nests as a savepoint inside this transaction.
sqlite.exec("BEGIN IMMEDIATE");
dbAppendThreadTerminalOutput(
  THREAD_ID,
  UNCOMMITTED_TEXT,
  COMMITTED_TEXT.length + UNCOMMITTED_TEXT.length,
  undefined,
  {
    ...UNCOMMITTED_GENERATION,
    highWaterByte: UNCOMMITTED_TEXT.length,
  },
);

durableMarker(markerPath);
// Stay alive so the parent controls the SIGKILL point. The transaction is
// never committed and the database is never closed or checkpointed.
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
