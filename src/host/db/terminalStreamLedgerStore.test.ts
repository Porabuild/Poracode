import Database from "@/shared/sqliteCompat";
import { describe, expect, it } from "vitest";
import { nativeBindingEnv, sqliteAvailable } from "@/host/db/runtimeItems.testFixtures";
import { terminalStreamLedgerStore } from "./terminalStreamLedgerStore.testFixtures";

function makeStore() {
  if (!sqliteAvailable) throw new Error("Stream ledger fixtures require real SQLite");
  const sqlite = new Database(
    ":memory:",
    nativeBindingEnv ? { nativeBinding: nativeBindingEnv } : {},
  );
  sqlite.exec(`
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
  `);
  return { sqlite, store: terminalStreamLedgerStore(sqlite) };
}

const entry = (overrides: Record<string, unknown> = {}) => ({
  executionGenerationId: "exec-gen",
  streamGenerationId: "stream-gen",
  scopeKey: "thread-1",
  rootId: "root-1",
  committedHighWaterByte: 128,
  committedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

describe("terminalStreamLedgerStore", () => {
  it("recovers the newest stream, even when its offset is lower", () => {
    const { sqlite, store } = makeStore();
    try {
      expect(store.readLatestByExecution("exec-gen")).toBeUndefined();
      store.commitHighWater(entry());
      store.commitHighWater(entry({ streamGenerationId: "next", committedHighWaterByte: 1 }));
      sqlite.pragma("query_only=ON");
      expect(store.readLatestByExecution("exec-gen")).toMatchObject({
        streamGenerationId: "next",
        committedHighWaterByte: 1,
      });
    } finally {
      sqlite.close();
    }
  });
  it("creates rows lazily on the first commit", () => {
    const { store } = makeStore();
    expect(store.read("exec-gen", "stream-gen")).toBeUndefined();
    const row = store.commitHighWater(entry());
    expect(row).toMatchObject({
      committedHighWaterByte: 128,
      commitSeq: 1,
      scopeKey: "thread-1",
      rootId: "root-1",
    });
    expect(store.read("exec-gen", "stream-gen")?.committedHighWaterByte).toBe(128);
  });

  it("advances the high-water monotonically and increments commitSeq", () => {
    const { store } = makeStore();
    store.commitHighWater(entry());
    const advanced = store.commitHighWater(entry({ committedHighWaterByte: 512 }));
    expect(advanced.committedHighWaterByte).toBe(512);
    expect(advanced.commitSeq).toBe(2);
    const again = store.commitHighWater(
      entry({ committedHighWaterByte: 1024, committedAt: "2026-01-01T00:00:01.000Z" }),
    );
    expect(again.commitSeq).toBe(3);
    expect(again.committedAt).toBe("2026-01-01T00:00:01.000Z");
  });

  it("treats an equal high-water as an idempotent no-op recommit", () => {
    const { store } = makeStore();
    store.commitHighWater(entry());
    const recommit = store.commitHighWater(entry());
    expect(recommit.committedHighWaterByte).toBe(128);
    expect(recommit.commitSeq).toBe(1);
  });

  it("refuses high-water regression loudly", () => {
    const { store } = makeStore();
    store.commitHighWater(entry({ committedHighWaterByte: 512 }));
    expect(() => store.commitHighWater(entry({ committedHighWaterByte: 128 }))).toThrow(
      /regression/i,
    );
    expect(store.read("exec-gen", "stream-gen")?.committedHighWaterByte).toBe(512);
  });

  it("refuses identity drift on an existing generation", () => {
    const { store } = makeStore();
    store.commitHighWater(entry());
    expect(() => store.commitHighWater(entry({ scopeKey: "other-thread" }))).toThrow(
      /identity mismatch/i,
    );
    expect(() => store.commitHighWater(entry({ rootId: "other-root" }))).toThrow(
      /identity mismatch/i,
    );
  });

  it("rejects invalid high-water values", () => {
    const { store } = makeStore();
    expect(() => store.commitHighWater(entry({ committedHighWaterByte: -1 }))).toThrow(
      /non-negative/,
    );
    expect(() => store.commitHighWater(entry({ committedHighWaterByte: 1.5 }))).toThrow(
      /non-negative/,
    );
  });

  it("retires a superseded stream generation when its replacement commits", () => {
    const { store } = makeStore();
    store.commitHighWater(entry({ committedHighWaterByte: 900 }));
    store.commitHighWater(entry({ streamGenerationId: "replacement", committedHighWaterByte: 40 }));
    expect(store.read("exec-gen", "stream-gen")).toBeUndefined();
    expect(store.read("exec-gen", "replacement")?.committedHighWaterByte).toBe(40);
  });

  it("reads one live row per execution by scope for reconciliation joins", () => {
    const { store } = makeStore();
    store.commitHighWater(entry());
    store.commitHighWater(entry({ streamGenerationId: "replacement" }));
    store.commitHighWater(
      entry({
        executionGenerationId: "other-exec",
        streamGenerationId: "other-stream",
        scopeKey: "thread-2",
      }),
    );
    const rows = store.readByScopeKey("thread-1");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.streamGenerationId).toBe("replacement");
    expect(rows.every((row) => row.scopeKey === "thread-1")).toBe(true);
  });

  it("removes one generation or every generation of an execution", () => {
    const { store } = makeStore();
    store.commitHighWater(entry());
    store.commitHighWater(entry({ streamGenerationId: "replacement" }));
    store.remove("exec-gen", "stream-gen");
    expect(store.read("exec-gen", "stream-gen")).toBeUndefined();
    expect(store.read("exec-gen", "replacement")).toBeDefined();
    store.removeExecution("exec-gen");
    expect(store.read("exec-gen", "replacement")).toBeUndefined();
  });

  it("rolls back atomically with the surrounding transaction", () => {
    const { sqlite, store } = makeStore();
    expect(() =>
      sqlite.transaction(() => {
        store.commitHighWater(entry());
        throw new Error("simulated scrollback append failure");
      })(),
    ).toThrow(/simulated/);
    // The failed transaction must not leave ledger durability claims behind:
    // atomicity with the scrollback append is the ledger's core invariant.
    expect(store.read("exec-gen", "stream-gen")).toBeUndefined();
  });
});
