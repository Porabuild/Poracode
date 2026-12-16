import { readBoundedCompletedTurnPage as buildBoundedCompletedTurnPage } from "./boundedHistoryDatabaseReads.testFixtures";
import "@/host/db/nativeReads.testFixtures";
import { constants, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CATALOG_READS_CAPABILITY,
  decodeCatalogInventoryCursor,
  decodeCatalogProjectPaintCursor,
  decodeCatalogThreadPaintCursor,
  serializedWireByteLength,
} from "@/shared/remote/catalogReadContract";
import {
  decodeCompletedTurnCursor,
  historyTurnPageSchema,
} from "@/shared/remote/historyReadContract";
import { boundedRuntimeItemsPageSchema } from "@/shared/remote/historyReadSchemas";
import {
  boundedThreadListPageSchema,
  catalogProjectListPageSchema,
} from "@/shared/remote/catalogReadSchemas";
import { dbReadCatalogMembership } from "@/host/db/catalogMembershipReads";
import { getSqlite, initDatabase, closeDatabase } from "@/host/db/connection";
import { nativeBindingEnv, sqliteAvailable } from "@/host/db/runtimeItems.testFixtures";
import type { RemoteServerContext } from "./context";
import {
  buildCatalogProjectListPage,
  buildCatalogThreadListPage,
  type CatalogReadNegotiation,
} from "./catalogPageBuilders.testFixtures";
import { buildBoundedThreadHistoryItems } from "./historyRead";
import { parseCatalogReadNegotiation } from "./catalogPages";
import { parseHistoryReadNegotiation } from "./historyReadNegotiation";

/**
 * Real-SQLite scale test (10,000 threads / 5,000 items / 500 turns): the
 * bounded catalog selection and continuation walks cover every row exactly
 * once, the inventory frontier terminates, membership confirmation answers
 * exactly, and the completed-turn continuation is lossless. This is the
 * in-tree version of the B4 host probes; it uses the real builders and the
 * real DB, not mocks.
 */

const THREADS = 10_000;
const PROJECTS = 40;
const ITEMS = 5_000;
const TURNS = 500;

function negotiationFor(
  route: "thread-list" | "project-list",
  query: string,
): CatalogReadNegotiation {
  return parseCatalogReadNegotiation(
    new URL(`http://host/api/${route}?reads=${CATALOG_READS_CAPABILITY}${query}`),
    route,
  );
}

function context(): RemoteServerContext {
  return {
    options: { gitSummaries: () => ({}) },
    seq: 1,
  } as unknown as RemoteServerContext;
}

describe.skipIf(!sqliteAvailable)("B4 real-scale catalog and history reads", () => {
  let dir: string;
  let templateDatabase: string;

  // One seeded database per file: migrate and insert the 10k/5k/500 rows once,
  // checkpoint the WAL on close, and let each case copy the closed template
  // into its own directory. Tests stay isolated on private writable copies.
  beforeAll(() => {
    const previousNativeBinding = process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
    const templateDirectory = mkdtempSync(join(tmpdir(), "poracode-b4-scale-template-"));
    try {
      if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
      templateDatabase = join(templateDirectory, "state.sqlite");
      initDatabase(templateDatabase);
      const sqlite = getSqlite();
      const insertProject = sqlite.prepare(
        `INSERT INTO projects (id, name, location_kind, location_path, created_at, sort_order)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const insertThread = sqlite.prepare(
        `INSERT INTO threads
           (id, project_id, title, agent_kind, config, status, attention, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertItem = sqlite.prepare(
        `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const insertTurn = sqlite.prepare(
        `INSERT INTO thread_completed_turns (thread_id, idx, started_at, ended_at, anchor_item_id)
         VALUES (?, ?, ?, ?, ?)`,
      );
      sqlite.transaction(() => {
        for (let index = 0; index < PROJECTS; index += 1) {
          insertProject.run(
            `project-${String(index).padStart(2, "0")}`,
            `Project ${index}`,
            "posix",
            `/tmp/project-${index}`,
            `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
            index,
          );
        }
        for (let index = 0; index < THREADS; index += 1) {
          insertThread.run(
            `thread-${String(index).padStart(5, "0")}`,
            `project-${String(index % PROJECTS).padStart(2, "0")}`,
            `Thread ${index}`,
            "claude",
            '{"model":"sonnet"}',
            "idle",
            "none",
            index,
            `2026-01-01T00:00:00.${String(index % 1000).padStart(3, "0")}Z`,
            `2026-02-01T00:00:00.${String(index % 1000).padStart(3, "0")}Z`,
          );
        }
        for (let index = 0; index < ITEMS; index += 1) {
          insertItem.run(
            "thread-00000",
            `item-${String(index).padStart(5, "0")}`,
            index,
            "assistant",
            "completed",
            `{"text":"item ${index}"}`,
          );
        }
        for (let index = 0; index < TURNS; index += 1) {
          insertTurn.run(
            "thread-00000",
            index,
            `2026-03-01T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
            `2026-03-01T01:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
            `item-${String(index).padStart(5, "0")}`,
          );
        }
      })();
      // closeDatabase() checkpoints the WAL (TRUNCATE) before close, leaving a
      // single self-contained template file with no -wal/-shm sidecars.
      closeDatabase();
    } catch (error) {
      try {
        closeDatabase();
      } catch {
        // The template directory is removed below regardless.
      }
      rmSync(templateDirectory, { recursive: true, force: true });
      throw error;
    } finally {
      if (previousNativeBinding === undefined) {
        delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
      } else {
        process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = previousNativeBinding;
      }
    }
    return () => rmSync(templateDirectory, { recursive: true, force: true });
  });

  beforeEach(() => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    dir = mkdtempSync(join(tmpdir(), "poracode-b4-scale-"));
    try {
      // COPYFILE_EXCL: a reused directory must not overwrite existing state.
      copyFileSync(templateDatabase, join(dir, "state.sqlite"), constants.COPYFILE_EXCL);
      initDatabase(join(dir, "state.sqlite"));
    } catch (error) {
      try {
        closeDatabase();
      } catch {
        // The test directory is removed below regardless.
      }
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  });

  afterEach(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  it("walks the 10k paint catalog once, in order, inside the wire cap", () => {
    const read = negotiationFor("thread-list", "&limit=200&order=manual");
    const expectedIds = Array.from(
      { length: THREADS },
      (_, index) => `thread-${String(index).padStart(5, "0")}`,
    );
    let seen = 0;
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const body = buildCatalogThreadListPage(context(), read, cursor);
      expect(serializedWireByteLength(body)).toBeLessThanOrEqual(32 * 1024 * 1024);
      expect(body.length * 2).toBeLessThanOrEqual(read.caps.maxDecodeBytes);
      const parsed = boundedThreadListPageSchema.parse(JSON.parse(body));
      const end = seen + parsed.threads.length;
      expect(parsed.threads.length).toBeGreaterThan(0);
      expect(parsed.threads.length).toBeLessThanOrEqual(200);
      expect(parsed.threads.map((thread) => thread.id)).toEqual(expectedIds.slice(seen, end));
      const next = parsed.nextCursor;
      expect(next === null ? null : decodeCatalogThreadPaintCursor(next)).toEqual(
        end === THREADS ? null : { order: "manual", sortOrder: end - 1, id: expectedIds[end - 1] },
      );
      seen = end;
      pages += 1;
      if (next === null) break;
      cursor = next;
      if (pages > 100) throw new Error("paint walk did not terminate");
    }
    // Conservative phase-1 bounds pack ~110-120 rows per 512 KiB soft target,
    // so the walk is more pages than the hard 50-row-count minimum; what
    // matters is exact coverage and termination.
    expect(pages).toBeGreaterThanOrEqual(THREADS / 200);
    expect(pages).toBeLessThan(THREADS);
    expect(seen).toBe(THREADS);
  });

  it("walks the 10k inventory to a bounded frontier and confirms membership exactly", async () => {
    const seen = new Set<string>();
    let cursor: string | undefined;
    const frontiers: (string | undefined)[] = [];
    for (;;) {
      const body = buildCatalogThreadListPage(
        context(),
        negotiationFor("thread-list", "&limit=200&mode=inventory"),
        cursor,
      );
      const parsed = boundedThreadListPageSchema.parse(JSON.parse(body));
      frontiers.push(parsed.inventoryFrontier);
      for (const thread of parsed.threads) seen.add(thread.id);
      if (parsed.nextCursor === null) break;
      const decoded = decodeCatalogInventoryCursor(parsed.nextCursor, "thread");
      expect(decoded.frontier).toBe(frontiers[0]);
      cursor = parsed.nextCursor;
      if (seen.size > THREADS) throw new Error("inventory walk did not terminate");
    }
    expect(frontiers[0]).toBe("thread-09999");
    expect(frontiers.slice(1).every((value) => value === undefined)).toBe(true);
    expect(seen.size).toBe(THREADS);

    const candidates = ["thread-00000", "thread-09999", "thread-missing"];
    expect(await dbReadCatalogMembership({ threadIds: candidates })).toEqual({
      existingThreadIds: ["thread-00000", "thread-09999"],
      existingProjectIds: [],
    });
    const batch = Array.from({ length: 200 }, (_, index) =>
      index % 2 === 0 ? `thread-${String(index).padStart(5, "0")}` : `missing-${index}`,
    );
    const confirmation = await dbReadCatalogMembership({ threadIds: batch });
    expect(confirmation.existingThreadIds).toHaveLength(100);
    expect(confirmation.existingThreadIds[0]).toBe("thread-00000");
  });

  it("pages the 40 projects in paint and inventory modes", () => {
    const expectedIds = Array.from(
      { length: PROJECTS },
      (_, index) => `project-${String(index).padStart(2, "0")}`,
    );
    for (const mode of ["inventory", "paint"] as const) {
      const read = negotiationFor(
        "project-list",
        mode === "paint" ? "&projectLimit=15" : "&mode=inventory&projectLimit=15",
      );
      let cursor: string | undefined;
      for (const [start, end] of [
        [0, 15],
        [15, 30],
        [30, 40],
      ] as const) {
        const body = buildCatalogProjectListPage(context(), read, cursor);
        const page = catalogProjectListPageSchema.parse(JSON.parse(body));
        expect(serializedWireByteLength(body)).toBeLessThanOrEqual(read.caps.maxWireBytes);
        expect(body.length * 2).toBeLessThanOrEqual(read.caps.maxDecodeBytes);
        expect(page.projects.map((project) => project.id)).toEqual(expectedIds.slice(start, end));
        expect(page.inventoryFrontier).toBe(
          mode === "inventory" && start === 0 ? "project-39" : undefined,
        );
        const next = page.projectsNextCursor;
        const continuation =
          next === null
            ? null
            : mode === "inventory"
              ? decodeCatalogInventoryCursor(next, "project")
              : decodeCatalogProjectPaintCursor(next);
        const id = expectedIds[end - 1];
        const expectedContinuation =
          end === PROJECTS
            ? null
            : mode === "inventory"
              ? { id, frontier: "project-39" }
              : { id, sortOrder: end - 1 };
        expect(continuation).toEqual(expectedContinuation);
        cursor = next ?? undefined;
      }
    }
  });

  it("walks the 5k-item history without holes and the 500-turn tail losslessly", async () => {
    const caps = negotiationFor("thread-list", "").caps;
    let itemEnd = ITEMS;
    let beforePosition: number | undefined;
    let pages = 0;
    for (;;) {
      const body = await buildBoundedThreadHistoryItems(
        {
          threadId: "thread-00000",
          limit: 500,
          ...(beforePosition !== undefined ? { beforePosition } : {}),
        },
        caps,
      );
      expect(serializedWireByteLength(body)).toBeLessThanOrEqual(caps.maxWireBytes);
      expect(body.length * 2).toBeLessThanOrEqual(caps.maxDecodeBytes);
      const parsed = boundedRuntimeItemsPageSchema.parse(JSON.parse(body));
      expect(parsed.items.length).toBeGreaterThan(0);
      expect(parsed.items.length).toBeLessThanOrEqual(500);
      const start = itemEnd - parsed.items.length;
      expect(parsed.items).toEqual(
        Array.from({ length: parsed.items.length }, (_, offset) => {
          const index = start + offset;
          return {
            id: `item-${String(index).padStart(5, "0")}`,
            type: "assistant",
            state: "completed",
            payload: { text: `item ${index}` },
            streams: {},
          };
        }),
      );
      expect(parsed.nextCursor).toBe(start === 0 ? null : start);
      itemEnd = start;
      pages += 1;
      if (parsed.nextCursor === null) break;
      beforePosition = parsed.nextCursor;
      if (pages > 30) throw new Error("history walk did not terminate");
    }
    expect(itemEnd).toBe(0);

    let turnEnd = TURNS;
    let cursorIdx: number | undefined;
    let turnPages = 0;
    for (;;) {
      const body = buildBoundedCompletedTurnPage({
        threadId: "thread-00000",
        limit: 200,
        caps,
        ...(cursorIdx !== undefined ? { cursorIdx } : {}),
      });
      expect(serializedWireByteLength(body)).toBeLessThanOrEqual(caps.maxWireBytes);
      expect(body.length * 2).toBeLessThanOrEqual(caps.maxDecodeBytes);
      const parsed = historyTurnPageSchema.parse(JSON.parse(body));
      expect(parsed.turns.length).toBeGreaterThan(0);
      expect(parsed.turns.length).toBeLessThanOrEqual(200);
      const start = turnEnd - parsed.turns.length;
      expect(parsed.turns).toEqual(
        Array.from({ length: parsed.turns.length }, (_, offset) => {
          const index = start + offset;
          return {
            startedAt: new Date(Date.UTC(2026, 2, 1, 0, 0, index)).toISOString(),
            endedAt: new Date(Date.UTC(2026, 2, 1, 1, 0, index)).toISOString(),
            anchorItemId: `item-${String(index).padStart(5, "0")}`,
          };
        }),
      );
      const next = parsed.completedTurnsNextCursor;
      expect(next === null ? null : decodeCompletedTurnCursor(next)).toBe(
        start === 0 ? null : start,
      );
      turnEnd = start;
      turnPages += 1;
      if (next === null) break;
      cursorIdx = decodeCompletedTurnCursor(next);
      if (turnPages > 5) throw new Error("turn walk did not terminate");
    }
    expect(turnPages).toBe(3);
    expect(turnEnd).toBe(0);
  });

  it("keeps a declared history tail bounded while the legacy read stays complete", () => {
    const caps = negotiationFor("thread-list", "").caps;
    const turnPage = buildBoundedCompletedTurnPage({ threadId: "thread-00000", limit: 200, caps });
    const parsed = JSON.parse(turnPage) as { turns: unknown[]; completedTurnsNextCursor: string };
    expect(parsed.turns).toHaveLength(200);
    expect(parsed.completedTurnsNextCursor).toMatch(/^ct1\./u);
    // Declared history negotiation defaults to the newest 200 turns; the
    // legacy variant keeps all 500 (the HTTP suite asserts that path).
    const negotiation = parseHistoryReadNegotiation(
      new URL(`http://host/api/threads/thread-00000/history?reads=${CATALOG_READS_CAPABILITY}`),
    );
    expect(negotiation.declared).toBe(true);
    expect(negotiation.completedTurnsLimit).toBe(200);
  });
});
