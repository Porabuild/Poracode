import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getSqlite, initDatabase, closeDatabase } from "./connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "./migratedDatabase.testFixtures";
import {
  dbMeasureLegacyHistoryCharge,
  dbMeasureLegacySnapshotCharge,
} from "./legacyReadCharge.testFixtures";
import { nativeBindingEnv, sqliteAvailable } from "./runtimeItems.testFixtures";

const bytes = (value: string) => Buffer.byteLength(value, "utf8");

function materializedStoredBytes(rows: readonly Record<string, unknown>[]): number {
  let total = 0;
  for (const row of rows) {
    for (const value of Object.values(row)) {
      if (typeof value === "string") total += bytes(value);
      else if (value instanceof Uint8Array) total += value.byteLength;
    }
  }
  return total;
}

describe.skipIf(!sqliteAvailable)("legacy read charges", () => {
  let dir: string;
  let template: ClosedDatabaseTemplate;

  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });

  beforeEach(() => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    dir = mkdtempSync(join(tmpdir(), "poracode-legacy-charge-"));
    initDatabase(template.copyInto(dir));
  });

  afterEach(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  it("charges the exact stored bytes of the full-row snapshot projection", () => {
    expect(dbMeasureLegacySnapshotCharge()).toEqual({
      threadsStoredBytes: 0,
      projectsStoredBytes: 0,
    });
    const sqlite = getSqlite();
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, location_kind, location_path, scripts, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run("project-1", "Project", "posix", "/tmp/p", '{"build":"x"}', "2026-01-01T00:00:00.000Z");
    sqlite
      .prepare(
        `INSERT INTO threads
           (id, project_id, title, agent_kind, config, status, attention, terminal_prompt, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "thread-1",
        "project-1",
        "T",
        "claude",
        '{"model":"sonnet"}',
        "idle",
        "none",
        "prompt",
        "2026-01-01T00:00:00.000Z",
        "2026-01-02T00:00:00.000Z",
      );
    // Both tables are read with `SELECT *`, so every column the row carries is
    // materialized: the defaulted `presentation_mode` text is charged, numeric
    // columns (disabled/sort_order/can_resume_with_config/...) are not, and
    // `terminal_prompt` is charged even though `rowToThread` never reads it.
    expect(dbMeasureLegacySnapshotCharge()).toEqual({
      threadsStoredBytes:
        bytes("thread-1") +
        bytes("project-1") +
        bytes("T") +
        bytes("claude") +
        bytes('{"model":"sonnet"}') +
        bytes("idle") +
        bytes("none") +
        bytes("prompt") +
        bytes("terminal") +
        bytes("[]") +
        bytes(
          (
            sqlite
              .prepare("SELECT workspace_owner_incarnation FROM threads WHERE id = 'thread-1'")
              .get() as { workspace_owner_incarnation: string }
          ).workspace_owner_incarnation,
        ) +
        bytes("2026-01-01T00:00:00.000Z") +
        bytes("2026-01-02T00:00:00.000Z"),
      projectsStoredBytes:
        bytes("project-1") +
        bytes("Project") +
        bytes("posix") +
        bytes("/tmp/p") +
        bytes('{"build":"x"}') +
        bytes("2026-01-01T00:00:00.000Z"),
    });
  });

  it("charges a real 68 MiB icon the legacy mapper materializes", () => {
    const sqlite = getSqlite();
    const icon = "i".repeat(68 * 1024 * 1024);
    const before = dbMeasureLegacySnapshotCharge();
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, icon, location_kind, location_path, created_at, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "project-icon",
        "icon-project",
        icon,
        "posix",
        "/tmp/icon",
        "2026-01-01T00:00:00.000Z",
        1,
      );
    const after = dbMeasureLegacySnapshotCharge();
    // The icon is part of the `SELECT *` projection the legacy snapshot
    // materializes (`dbGetProjects` parses it), so it must be charged in full.
    expect(after.projectsStoredBytes - before.projectsStoredBytes).toBeGreaterThanOrEqual(
      bytes(icon),
    );
    expect(after.projectsStoredBytes).toBeGreaterThan(64 * 1024 * 1024);
  });

  it("charges every column of the threads/projects SELECT * projection", () => {
    const sqlite = getSqlite();
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, location_kind, location_path, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run("project-1", "Project", "posix", "/tmp/p", "2026-01-01T00:00:00.000Z");
    const value = "x".repeat(64 * 1024);
    const projectColumns = (
      sqlite.prepare("PRAGMA table_info(projects)").all() as {
        name: string;
      }[]
    ).map((column) => column.name);
    const threadColumns = (
      sqlite.prepare("PRAGMA table_info(threads)").all() as {
        name: string;
      }[]
    ).map((column) => column.name);
    expect(projectColumns.length).toBeGreaterThan(0);
    expect(threadColumns.length).toBeGreaterThan(0);

    for (const column of projectColumns) {
      const row: Record<string, string> = {
        id: `probe-project-${column}`,
        name: "probe",
        location_kind: "posix",
        location_path: "/tmp/probe",
        created_at: "2026-01-01T00:00:00.000Z",
      };
      row[column] = value;
      const columns = Object.keys(row);
      const before = dbMeasureLegacySnapshotCharge().projectsStoredBytes;
      sqlite
        .prepare(
          `INSERT INTO projects (${columns.map((name) => `"${name}"`).join(", ")})
           VALUES (${columns.map(() => "?").join(", ")})`,
        )
        .run(...columns.map((name) => row[name]!));
      const after = dbMeasureLegacySnapshotCharge().projectsStoredBytes;
      // SQLite's dynamic typing lets the probe put text in any column; the
      // charge must count it wherever the full-row projection carries it.
      expect(after - before, `projects.${column}`).toBeGreaterThanOrEqual(bytes(value));
      sqlite.prepare("DELETE FROM projects WHERE id = ?").run(row.id!);
    }

    for (const column of threadColumns) {
      // `project_id` is FK-constrained, so the probe project itself carries the
      // large value; every other column is probed on a normal project row.
      const projectId = column === "project_id" ? value : "project-1";
      if (column === "project_id") {
        sqlite
          .prepare(
            `INSERT INTO projects (id, name, location_kind, location_path, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(value, "probe-project", "posix", "/tmp/probe-project", "2026-01-01T00:00:00.000Z");
      }
      const row: Record<string, string> = {
        id: `probe-thread-${column}`,
        project_id: projectId,
        title: "probe",
        agent_kind: "claude",
        config: "{}",
        status: "idle",
        attention: "none",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      };
      const hostMinted = new Set([
        "additional_directories",
        "workspace_grant_revision",
        "workspace_grants_initialized",
        "workspace_owner_incarnation",
      ]);
      if (!hostMinted.has(column))
        row[column] =
          column === "config" ? JSON.stringify({ model: "probe", opaque: value }) : value;
      const columns = Object.keys(row);
      const before = dbMeasureLegacySnapshotCharge().threadsStoredBytes;
      sqlite
        .prepare(
          `INSERT INTO threads (${columns.map((name) => `"${name}"`).join(", ")})
           VALUES (${columns.map(() => "?").join(", ")})`,
        )
        .run(...columns.map((name) => row[name]!));
      // These columns cannot accept arbitrary text at INSERT. Exercise legal
      // host-owned values instead of disabling the schema56 custody triggers.
      if (column === "additional_directories")
        sqlite
          .prepare(
            "UPDATE threads SET additional_directories = ?, workspace_grant_revision = 1, workspace_grants_initialized = 1 WHERE id = ?",
          )
          .run(JSON.stringify([`/${value}`]), row.id!);
      else if (column === "workspace_grant_revision" || column === "workspace_grants_initialized")
        sqlite
          .prepare(
            "UPDATE threads SET workspace_grant_revision = 1, workspace_grants_initialized = 1 WHERE id = ?",
          )
          .run(row.id!);
      const after = dbMeasureLegacySnapshotCharge().threadsStoredBytes;
      const actual = sqlite.prepare("SELECT * FROM threads WHERE id = ?").get(row.id!) as Record<
        string,
        unknown
      >;
      expect(after - before, `threads.${column}`).toBe(materializedStoredBytes([actual]));
      expect(after - before, `threads.${column}`).toBeGreaterThanOrEqual(
        hostMinted.has(column) ? 0 : bytes(value),
      );
      // Keep host-minted grant probes until this owned fixture is disposed;
      // do not reset custody or bypass its deletion guard just for cleanup.
      if (!hostMinted.has(column)) sqlite.prepare("DELETE FROM threads WHERE id = ?").run(row.id!);
      if (column === "project_id") {
        sqlite.prepare("DELETE FROM projects WHERE id = ?").run(value);
      }
    }
  });

  it("charges item payloads, stream tails, turns, scrollback and context usage", () => {
    const sqlite = getSqlite();
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, location_kind, location_path, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run("project-1", "Project", "posix", "/tmp/p", "2026-01-01T00:00:00.000Z");
    sqlite
      .prepare(
        `INSERT INTO threads
           (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-1", "project-1", "T", "claude", "{}", "idle", "none", "a", "b");
    sqlite
      .prepare(
        `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload, streams)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-1", "item-1", 0, "assistant", "completed", '{"text":"hi"}', '{"stdout":[]}');
    sqlite
      .prepare(
        `INSERT INTO thread_runtime_item_stream_chunks (thread_id, item_id, stream, seq, chars, text)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-1", "item-1", "stdout", 0, 5, "chunk");
    sqlite
      .prepare(
        `INSERT INTO thread_completed_turns (thread_id, idx, started_at, ended_at, anchor_item_id)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run("thread-1", 0, "s", "e", "item-1");
    sqlite
      .prepare(`INSERT INTO thread_terminal_scrollback (thread_id, transcript, output_length)
                VALUES (?, ?, ?)`)
      .run("thread-1", "scrollback", 10);
    sqlite
      .prepare(`INSERT INTO thread_context_usage (thread_id, usage) VALUES (?, ?)`)
      .run("thread-1", '{"tokens":1}');
    expect(dbMeasureLegacyHistoryCharge("thread-1")).toEqual({
      itemsStoredBytes:
        bytes("item-1") +
        bytes("assistant") +
        bytes("completed") +
        bytes('{"text":"hi"}') +
        bytes('{"stdout":[]}'),
      // The tail reader selects the chunk key columns alongside the text.
      streamTailStoredBytes: bytes("item-1") + bytes("stdout") + bytes("chunk"),
      completedTurnsStoredBytes: bytes("s") + bytes("e") + bytes("item-1"),
      scrollbackStoredBytes: bytes("scrollback"),
      contextUsageStoredBytes: bytes('{"tokens":1}'),
    });
    expect(dbMeasureLegacyHistoryCharge("missing-thread")).toEqual({
      itemsStoredBytes: 0,
      streamTailStoredBytes: 0,
      completedTurnsStoredBytes: 0,
      scrollbackStoredBytes: 0,
      contextUsageStoredBytes: 0,
    });
  });

  it("charges only the threadLimit page window and its one-row lookahead", () => {
    const sqlite = getSqlite();
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, location_kind, location_path, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run("project-1", "Project", "posix", "/tmp/p", "2026-01-01T00:00:00.000Z");
    const insertThread = sqlite.prepare(
      `INSERT INTO threads
         (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let index = 0; index < 4; index += 1) {
      insertThread.run(
        `thread-page-${index}`,
        "project-1",
        `t${index}`,
        "claude",
        "{}",
        "idle",
        "none",
        "a",
        "b",
        index,
      );
    }
    const selected = (ids: readonly string[]) => {
      const rows = sqlite
        .prepare(`SELECT * FROM threads WHERE id IN (${ids.map(() => "?").join(", ")})`)
        .all(...ids) as Record<string, unknown>[];
      return materializedStoredBytes(rows);
    };
    // Page 1 materializes the requested row plus the dbGetThreadsPage lookahead
    // row; the two older rows are never loaded.
    expect(dbMeasureLegacySnapshotCharge({ threadListLimit: 1 }).threadsStoredBytes).toBe(
      selected(["thread-page-0", "thread-page-1"]),
    );
    expect(dbMeasureLegacySnapshotCharge({ threadListLimit: 2 }).threadsStoredBytes).toBe(
      selected(["thread-page-0", "thread-page-1", "thread-page-2"]),
    );
    // The final page materializes the whole table (page 3 + the exhausted
    // lookahead).
    expect(dbMeasureLegacySnapshotCharge({ threadListLimit: 3 }).threadsStoredBytes).toBe(
      selected(["thread-page-0", "thread-page-1", "thread-page-2", "thread-page-3"]),
    );
    // The unbounded variant still charges every row.
    expect(dbMeasureLegacySnapshotCharge().threadsStoredBytes).toBe(
      selected(["thread-page-0", "thread-page-1", "thread-page-2", "thread-page-3"]),
    );
    // A row past the page lookahead is invisible to the paged charge.
    sqlite
      .prepare(`UPDATE threads SET terminal_prompt = ? WHERE id = ?`)
      .run("x".repeat(2 * 1024 * 1024), "thread-page-3");
    expect(dbMeasureLegacySnapshotCharge({ threadListLimit: 1 }).threadsStoredBytes).toBe(
      selected(["thread-page-0", "thread-page-1"]),
    );
    expect(
      dbMeasureLegacySnapshotCharge({ threadListLimit: 3 }).threadsStoredBytes,
    ).toBeGreaterThan(2 * 1024 * 1024);
  });

  it("keeps the full project table charged when the thread list is paged", () => {
    const sqlite = getSqlite();
    const name = "p".repeat(4 * 1024 * 1024);
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, location_kind, location_path, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run("project-1", name, "posix", "/tmp/p", "2026-01-01T00:00:00.000Z");
    sqlite
      .prepare(
        `INSERT INTO threads
           (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-1", "project-1", "small", "claude", "{}", "idle", "none", "a", "b");
    const paged = dbMeasureLegacySnapshotCharge({ threadListLimit: 1 });
    expect(paged.threadsStoredBytes).toBeLessThan(bytes(name));
    expect(paged.projectsStoredBytes).toBeGreaterThanOrEqual(bytes(name));
  });

  it("charges only the runtimePage item window and its one-row lookahead", () => {
    const sqlite = getSqlite();
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, location_kind, location_path, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run("project-1", "Project", "posix", "/tmp/p", "2026-01-01T00:00:00.000Z");
    sqlite
      .prepare(
        `INSERT INTO threads
           (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-1", "project-1", "T", "claude", "{}", "idle", "none", "a", "b");
    const insertItem = sqlite.prepare(
      `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (let index = 0; index < 502; index += 1) {
      insertItem.run(
        "thread-1",
        `item-${index}`,
        index,
        "assistant",
        "completed",
        `{"text":"${index}"}`,
      );
    }
    const oldPayload = "o".repeat(4 * 1024 * 1024);
    const lookaheadPayload = "n".repeat(1024 * 1024);
    const setPayload = sqlite.prepare(
      `UPDATE thread_runtime_items SET payload = ? WHERE thread_id = ? AND item_id = ?`,
    );
    setPayload.run(oldPayload, "thread-1", "item-0");
    setPayload.run(lookaheadPayload, "thread-1", "item-1");

    const paged = dbMeasureLegacyHistoryCharge("thread-1", { runtimePage: true });
    const windowRows = sqlite
      .prepare(
        `SELECT item_id, type, state, payload, streams, parent_item_id
         FROM thread_runtime_items WHERE thread_id = ? ORDER BY position DESC LIMIT 501`,
      )
      .all("thread-1") as Record<string, unknown>[];
    // The window is the newest 501 rows: the oldest selected row is excluded,
    // and the 501st row (the one-row lookahead) is charged.
    expect(paged.itemsStoredBytes).toBe(materializedStoredBytes(windowRows));
    expect(paged.itemsStoredBytes).toBeGreaterThanOrEqual(bytes(lookaheadPayload));
    expect(paged.itemsStoredBytes).toBeLessThan(bytes(oldPayload));
    const full = dbMeasureLegacyHistoryCharge("thread-1");
    expect(full.itemsStoredBytes).toBeGreaterThanOrEqual(
      paged.itemsStoredBytes + bytes(oldPayload),
    );
  });

  it("charges appended stream tails only for the guaranteed runtimePage target prefix", () => {
    const sqlite = getSqlite();
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, location_kind, location_path, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run("project-1", "Project", "posix", "/tmp/p", "2026-01-01T00:00:00.000Z");
    sqlite
      .prepare(
        `INSERT INTO threads
           (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-1", "project-1", "T", "claude", "{}", "idle", "none", "a", "b");
    const insertItem = sqlite.prepare(
      `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertChunk = sqlite.prepare(
      `INSERT INTO thread_runtime_item_stream_chunks (thread_id, item_id, stream, seq, chars, text)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (let index = 0; index < 42; index += 1) {
      insertItem.run("thread-1", `item-${index}`, index, "assistant", "completed", "{}");
    }
    const prefixTail = "a".repeat(1024 * 1024);
    const beyondTail = "b".repeat(2 * 1024 * 1024);
    // Newest-first rows are item-41 … item-0. The default 40-entry target
    // guarantees the newest 40 rows (item-41 … item-2); item-1 is the first row
    // outside that guarantee and its tail is not charged.
    insertChunk.run("thread-1", "item-2", "stdout", 0, prefixTail.length, prefixTail);
    insertChunk.run("thread-1", "item-1", "stdout", 0, beyondTail.length, beyondTail);

    const paged = dbMeasureLegacyHistoryCharge("thread-1", { runtimePage: true });
    expect(paged.streamTailStoredBytes).toBeGreaterThanOrEqual(bytes(prefixTail));
    expect(paged.streamTailStoredBytes).toBeLessThan(bytes(beyondTail));
    const widened = dbMeasureLegacyHistoryCharge("thread-1", {
      runtimePage: true,
      targetTimelineEntryCount: 41,
    });
    expect(widened.streamTailStoredBytes).toBeGreaterThanOrEqual(bytes(beyondTail));
    const full = dbMeasureLegacyHistoryCharge("thread-1");
    expect(full.streamTailStoredBytes).toBeGreaterThanOrEqual(
      bytes(prefixTail) + bytes(beyondTail),
    );
  });

  it("does not charge explicitly omitted scrollback", () => {
    const sqlite = getSqlite();
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, location_kind, location_path, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run("project-1", "Project", "posix", "/tmp/p", "2026-01-01T00:00:00.000Z");
    sqlite
      .prepare(
        `INSERT INTO threads
           (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-1", "project-1", "T", "claude", "{}", "idle", "none", "a", "b");
    const transcript = "x".repeat(68 * 1024 * 1024);
    sqlite
      .prepare(
        `INSERT INTO thread_terminal_scrollback (thread_id, transcript, output_length)
         VALUES (?, ?, ?)`,
      )
      .run("thread-1", transcript, transcript.length);

    const omitted = dbMeasureLegacyHistoryCharge("thread-1", {
      runtimePage: true,
      omitScrollback: true,
    });
    expect(omitted.scrollbackStoredBytes).toBe(0);
    expect(omitted.itemsStoredBytes + omitted.completedTurnsStoredBytes).toBeLessThan(
      64 * 1024 * 1024,
    );
    const kept = dbMeasureLegacyHistoryCharge("thread-1", { runtimePage: true });
    expect(kept.scrollbackStoredBytes).toBe(bytes(transcript));
  });

  it("keeps every completed turn charged for the runtimePage variant", () => {
    const sqlite = getSqlite();
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, location_kind, location_path, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run("project-1", "Project", "posix", "/tmp/p", "2026-01-01T00:00:00.000Z");
    sqlite
      .prepare(
        `INSERT INTO threads
           (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-1", "project-1", "T", "claude", "{}", "idle", "none", "a", "b");
    const startedAt = "s".repeat(2 * 1024 * 1024);
    sqlite
      .prepare(
        `INSERT INTO thread_completed_turns (thread_id, idx, started_at, ended_at, anchor_item_id)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run("thread-1", 0, startedAt, "e", "item-0");
    const paged = dbMeasureLegacyHistoryCharge("thread-1", {
      runtimePage: true,
      omitScrollback: true,
    });
    expect(paged.completedTurnsStoredBytes).toBeGreaterThanOrEqual(bytes(startedAt));
  });

  it("charges the parent_item_id and stream-chunk key columns the history readers materialize", () => {
    const sqlite = getSqlite();
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, location_kind, location_path, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run("project-1", "Project", "posix", "/tmp/p", "2026-01-01T00:00:00.000Z");
    sqlite
      .prepare(
        `INSERT INTO threads
           (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-1", "project-1", "T", "claude", "{}", "idle", "none", "a", "b");
    const before = dbMeasureLegacyHistoryCharge("thread-1");
    const parentItemId = "p".repeat(64 * 1024);
    const chunkItemId = "i".repeat(64 * 1024);
    const streamName = "s".repeat(1024);
    sqlite
      .prepare(
        `INSERT INTO thread_runtime_items
           (thread_id, item_id, position, type, state, payload, parent_item_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-1", chunkItemId, 0, "tool_call", "completed", "{}", parentItemId);
    sqlite
      .prepare(
        `INSERT INTO thread_runtime_item_stream_chunks (thread_id, item_id, stream, seq, chars, text)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-1", chunkItemId, streamName, 0, 5, "chunk");
    const afterChunks = dbMeasureLegacyHistoryCharge("thread-1");
    // `dbReadThreadRuntimeItems` projects parent_item_id; the tail reader
    // projects the chunk's item_id and stream columns next to its text.
    expect(afterChunks.itemsStoredBytes - before.itemsStoredBytes).toBe(
      bytes(parentItemId) +
        bytes(chunkItemId) +
        bytes("tool_call") +
        bytes("completed") +
        bytes("{}"),
    );
    expect(afterChunks.streamTailStoredBytes - before.streamTailStoredBytes).toBe(
      bytes(chunkItemId) + bytes(streamName) + bytes("chunk"),
    );

    // The tail reader also projects `item_id`/`stream` from the elided-stream
    // state rows, but only for rows with `elided_chars > 0`.
    const elidedStream = "e".repeat(1024);
    sqlite
      .prepare(
        `INSERT INTO thread_runtime_item_stream_state
           (thread_id, item_id, stream, next_seq, tail_chars, elided_chars)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-1", chunkItemId, streamName, 1, 5, 7);
    sqlite
      .prepare(
        `INSERT INTO thread_runtime_item_stream_state
           (thread_id, item_id, stream, next_seq, tail_chars, elided_chars)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-1", chunkItemId, elidedStream, 2, 0, 3);
    sqlite
      .prepare(
        `INSERT INTO thread_runtime_item_stream_state
           (thread_id, item_id, stream, next_seq, tail_chars, elided_chars)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-1", chunkItemId, "z".repeat(1024), 3, 0, 0);
    const afterState = dbMeasureLegacyHistoryCharge("thread-1");
    expect(afterState.streamTailStoredBytes - afterChunks.streamTailStoredBytes).toBe(
      bytes(chunkItemId) + bytes(streamName) + bytes(chunkItemId) + bytes(elidedStream),
    );
  });

  it("charges only the measured thread's rows across every history table", () => {
    const sqlite = getSqlite();
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, location_kind, location_path, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run("project-1", "Project", "posix", "/tmp/p", "2026-01-01T00:00:00.000Z");
    const insertThread = sqlite.prepare(
      `INSERT INTO threads
         (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertThread.run("thread-a", "project-1", "A", "claude", "{}", "idle", "none", "a", "b");
    insertThread.run("thread-b", "project-1", "B", "claude", "{}", "idle", "none", "a", "b");
    const insertItem = sqlite.prepare(
      `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insertItem.run("thread-a", "item-a", 0, "assistant", "completed", '{"text":"a"}');
    const bigPayload = "b".repeat(256 * 1024);
    insertItem.run("thread-b", "item-b", 0, "file_change", "completed", bigPayload);
    insertItem.run("thread-b", "item-b2", 1, "assistant", "completed", '{"text":"b2"}');
    const insertChunk = sqlite.prepare(
      `INSERT INTO thread_runtime_item_stream_chunks (thread_id, item_id, stream, seq, chars, text)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insertChunk.run("thread-a", "item-a", "stdout", 0, 1, "a");
    insertChunk.run("thread-b", "item-b", "stdout", 0, 6, "chunk-b");
    const insertTurn = sqlite.prepare(
      `INSERT INTO thread_completed_turns (thread_id, idx, started_at, ended_at, anchor_item_id)
       VALUES (?, ?, ?, ?, ?)`,
    );
    insertTurn.run("thread-a", 0, "sa", "ea", "item-a");
    insertTurn.run("thread-b", 0, "sb", "eb", "item-b");
    // thread-a uses the chunked layout; thread-b keeps a legacy transcript row
    // plus chunk rows its chunked = 0 gate must hide from the charge.
    const insertScrollback = sqlite.prepare(
      `INSERT INTO thread_terminal_scrollback
         (thread_id, transcript, output_length, chunked, stored_chars, next_seq)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insertScrollback.run("thread-a", "", 0, 1, 4, 2);
    insertScrollback.run("thread-b", "tb", 2, 0, 0, 0);
    const insertScrollChunk = sqlite.prepare(
      `INSERT INTO thread_terminal_scrollback_chunks (thread_id, seq, chars, data)
       VALUES (?, ?, ?, ?)`,
    );
    insertScrollChunk.run("thread-a", 0, 2, Buffer.alloc(4, 1));
    insertScrollChunk.run("thread-a", 1, 2, Buffer.alloc(4, 2));
    insertScrollChunk.run("thread-b", 0, 3, Buffer.alloc(6, 3));
    const insertUsage = sqlite.prepare(
      `INSERT INTO thread_context_usage (thread_id, usage) VALUES (?, ?)`,
    );
    insertUsage.run("thread-a", '{"u":1}');
    insertUsage.run("thread-b", '{"u":2}');
    // The auxiliary stores exist only on thread-b: a charge query that dropped
    // its thread predicate would leak these bytes into thread-a's reservation.
    const headId = Number(
      sqlite
        .prepare(
          `INSERT INTO thread_runtime_item_stream_heads
             (thread_id, item_id, stream_key, stream_order, seed_chars, head_chars,
              next_seq, open_seq, open_chars, head_wire_bytes, head_json_units,
              head_has_content, head_last_unit)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("thread-b", "item-b", "headkey", 0, 0, 4, 1, null, 0, 4, 4, 1, 65).lastInsertRowid,
    );
    sqlite
      .prepare(
        `INSERT INTO thread_runtime_item_stream_head_blocks (head_id, seq, chars, data)
         VALUES (?, ?, ?, ?)`,
      )
      .run(headId, 0, 2, Buffer.alloc(4, 1));
    sqlite
      .prepare(
        `INSERT INTO thread_runtime_item_payload_origins
           (thread_id, item_id, format_owner_key, origin_format_version)
         VALUES (?, ?, ?, ?)`,
      )
      .run("thread-b", "item-b", "codex.file-change/v1", 1);
    const insertBlob = sqlite.prepare(
      `INSERT INTO runtime_inline_image_blobs
         (blob_hash, encoding, header, mime, raw_bytes, inline_utf8_bytes)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insertBlob.run(
      "ab".repeat(32),
      "data_url",
      "data:image/png;base64,",
      "image/png",
      Buffer.alloc(100, 7),
      50,
    );
    insertBlob.run(
      "ef".repeat(32),
      "data_url",
      "data:image/gif;base64,",
      "image/gif",
      Buffer.alloc(50, 9),
      40,
    );
    const insertImageRef = sqlite.prepare(
      `INSERT INTO thread_runtime_item_image_refs (thread_id, item_id, path_json, blob_hash)
       VALUES (?, ?, ?, ?)`,
    );
    insertImageRef.run("thread-b", "item-b", '["img"]', "ab".repeat(32));
    // thread-a carries its own ref too: the measure early-returns per thread,
    // so a ref-less thread-a would never reach the SUM's thread predicate.
    insertImageRef.run("thread-a", "item-a", '["img-a"]', "ef".repeat(32));
    sqlite
      .prepare(
        `INSERT INTO thread_runtime_item_stream_state
           (thread_id, item_id, stream, next_seq, tail_chars, elided_chars)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-b", "item-b2", "stderr", 1, 0, 3);

    const headBytesB = bytes("thread-b") + bytes("item-b") + bytes("headkey") + 4;
    const imageBytesB = 100 + bytes("data:image/png;base64,");
    const imageBytesA = 50 + bytes("data:image/gif;base64,");
    expect(dbMeasureLegacyHistoryCharge("thread-a")).toEqual({
      itemsStoredBytes:
        bytes("item-a") +
        bytes("assistant") +
        bytes("completed") +
        bytes('{"text":"a"}') +
        imageBytesA,
      streamTailStoredBytes: bytes("item-a") + bytes("stdout") + bytes("a"),
      completedTurnsStoredBytes: bytes("sa") + bytes("ea") + bytes("item-a"),
      // Two 4-byte chunk payloads; the empty transcript adds nothing.
      scrollbackStoredBytes: 8,
      contextUsageStoredBytes: bytes('{"u":1}'),
    });
    expect(dbMeasureLegacyHistoryCharge("thread-b")).toEqual({
      itemsStoredBytes:
        bytes("item-b") +
        bytes("file_change") +
        bytes("completed") +
        bytes(bigPayload) +
        headBytesB +
        bytes("item-b") +
        bytes("codex.file-change/v1") +
        imageBytesB +
        bytes("item-b2") +
        bytes("assistant") +
        bytes("completed") +
        bytes('{"text":"b2"}'),
      streamTailStoredBytes:
        bytes("item-b") + bytes("stdout") + bytes("chunk-b") + bytes("item-b2") + bytes("stderr"),
      completedTurnsStoredBytes: bytes("sb") + bytes("eb") + bytes("item-b"),
      // The transcript is charged; the orphan chunk rows stay gated out.
      scrollbackStoredBytes: bytes("tb"),
      contextUsageStoredBytes: bytes('{"u":2}'),
    });
  });

  it("charges the stream heads, payload origins, inline images and chunked scrollback the readers materialize", () => {
    const sqlite = getSqlite();
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, location_kind, location_path, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run("project-1", "Project", "posix", "/tmp/p", "2026-01-01T00:00:00.000Z");
    sqlite
      .prepare(
        `INSERT INTO threads
           (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-1", "project-1", "T", "claude", "{}", "idle", "none", "a", "b");
    const insertItem = sqlite.prepare(
      `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insertItem.run("thread-1", "item-old", 0, "file_change", "completed", '{"k":1}');
    insertItem.run("thread-1", "item-new", 1, "assistant", "completed", '{"k":2}');
    let charge = dbMeasureLegacyHistoryCharge("thread-1");

    // A closed head block: the charge covers the head's key columns and the
    // block payload, never head_id or the numeric head metadata.
    const headId = Number(
      sqlite
        .prepare(
          `INSERT INTO thread_runtime_item_stream_heads
             (thread_id, item_id, stream_key, stream_order, seed_chars, head_chars,
              next_seq, open_seq, open_chars, head_wire_bytes, head_json_units,
              head_has_content, head_last_unit)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("thread-1", "item-old", "headkey", 0, 0, 4, 1, null, 0, 4, 4, 1, 65).lastInsertRowid,
    );
    sqlite
      .prepare(
        `INSERT INTO thread_runtime_item_stream_head_blocks (head_id, seq, chars, data)
         VALUES (?, ?, ?, ?)`,
      )
      .run(headId, 0, 2, Buffer.alloc(4, 1));
    const headBytes = bytes("thread-1") + bytes("item-old") + bytes("headkey") + 4;
    const afterHead = dbMeasureLegacyHistoryCharge("thread-1");
    expect(afterHead.itemsStoredBytes - charge.itemsStoredBytes).toBe(headBytes);

    // The payload-origin proof is charged for a spec-typed item.
    sqlite
      .prepare(
        `INSERT INTO thread_runtime_item_payload_origins
           (thread_id, item_id, format_owner_key, origin_format_version)
         VALUES (?, ?, ?, ?)`,
      )
      .run("thread-1", "item-old", "codex.file-change/v1", 1);
    const originBytes = bytes("item-old") + bytes("codex.file-change/v1");
    const afterOrigin = dbMeasureLegacyHistoryCharge("thread-1");
    expect(afterOrigin.itemsStoredBytes - afterHead.itemsStoredBytes).toBe(originBytes);

    // An elided stream removes the origin charge and charges its own key columns.
    sqlite
      .prepare(
        `INSERT INTO thread_runtime_item_stream_state
           (thread_id, item_id, stream, next_seq, tail_chars, elided_chars)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-1", "item-old", "stderr", 1, 0, 3);
    const afterElided = dbMeasureLegacyHistoryCharge("thread-1");
    expect(afterElided.itemsStoredBytes - afterOrigin.itemsStoredBytes).toBe(-originBytes);
    expect(afterElided.streamTailStoredBytes - afterOrigin.streamTailStoredBytes).toBe(
      bytes("item-old") + bytes("stderr"),
    );

    // Inline images charge raw_bytes + header; path_json and blob_hash stay out.
    sqlite
      .prepare(
        `INSERT INTO runtime_inline_image_blobs
           (blob_hash, encoding, header, mime, raw_bytes, inline_utf8_bytes)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "cd".repeat(32),
        "data_url",
        "data:image/png;base64,",
        "image/png",
        Buffer.alloc(100, 3),
        50,
      );
    sqlite
      .prepare(
        `INSERT INTO thread_runtime_item_image_refs (thread_id, item_id, path_json, blob_hash)
         VALUES (?, ?, ?, ?)`,
      )
      .run("thread-1", "item-old", '["img"]', "cd".repeat(32));
    const imageBytes = 100 + bytes("data:image/png;base64,");
    const afterImage = dbMeasureLegacyHistoryCharge("thread-1");
    expect(afterImage.itemsStoredBytes - afterElided.itemsStoredBytes).toBe(imageBytes);

    // With a one-entry target the guaranteed prefix is only item-new, so
    // item-old's head and image bytes leave the paged charge entirely (its
    // origin is already suppressed by the elided stream).
    const windowRows = sqlite
      .prepare(
        `SELECT item_id, type, state, payload, streams, parent_item_id
         FROM thread_runtime_items WHERE thread_id = ? ORDER BY position DESC LIMIT 501`,
      )
      .all("thread-1") as Record<string, unknown>[];
    const paged = dbMeasureLegacyHistoryCharge("thread-1", {
      runtimePage: true,
      targetTimelineEntryCount: 1,
    });
    expect(paged.itemsStoredBytes).toBe(materializedStoredBytes(windowRows));
    const full = dbMeasureLegacyHistoryCharge("thread-1");
    expect(full.itemsStoredBytes - paged.itemsStoredBytes).toBe(headBytes + imageBytes);

    // Chunked scrollback charges chunk data only while the row is chunked.
    sqlite
      .prepare(
        `INSERT INTO thread_terminal_scrollback
           (thread_id, transcript, output_length, chunked, stored_chars, next_seq)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run("thread-1", "", 0, 1, 6, 2);
    const insertScrollChunk = sqlite.prepare(
      `INSERT INTO thread_terminal_scrollback_chunks (thread_id, seq, chars, data)
       VALUES (?, ?, ?, ?)`,
    );
    insertScrollChunk.run("thread-1", 0, 3, Buffer.alloc(6, 1));
    insertScrollChunk.run("thread-1", 1, 3, Buffer.alloc(6, 2));
    const chunked = dbMeasureLegacyHistoryCharge("thread-1");
    expect(chunked.scrollbackStoredBytes).toBe(12);
    sqlite
      .prepare(`UPDATE thread_terminal_scrollback SET chunked = 0 WHERE thread_id = ?`)
      .run("thread-1");
    const unchanged = dbMeasureLegacyHistoryCharge("thread-1");
    expect(unchanged.scrollbackStoredBytes).toBe(0);
  });
});
