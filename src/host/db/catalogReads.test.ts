import "@/host/db/nativeReads.testFixtures";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { threadSchema, type Thread } from "@/shared/contracts";
import {
  CATALOG_ROW_ENVELOPE_BYTES,
  CATALOG_THREAD_INVENTORY_CURSOR_PREFIX,
  CatalogCursorError,
  decodeCatalogThreadPaintCursor,
  encodeCatalogInventoryCursor,
  encodeCatalogThreadPaintCursor,
  serializedDecodeByteLength,
  serializedWireByteLength,
} from "@/shared/remote/catalogReadContract";
import { closeDatabase, getSqlite, initDatabase } from "./connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "./migratedDatabase.testFixtures";
import {
  dbGetProject,
  dbGetThread,
  encodeDbThreadPageCursor,
} from "./projectsThreads.testFixtures";
import { dbUpsertThread } from "./threadWrites.testFixtures";
import { dbUpsertProject } from "./projectWrites.testFixtures";
import {
  dbReadCatalogProjectPhase1 as dbReadNativeCatalogProjectPhase1,
  dbReadCatalogProjectSummaries as dbReadNativeCatalogProjectSummaries,
} from "./catalogReads";
import { PROJECT_ICON_CACHE_KEY } from "@/host/projectIcons/projectIconCache";
import {
  dbReadCatalogProjectPhase1,
  dbReadCatalogProjectPhase2,
  dbReadCatalogProjectSummaries,
  dbReadCatalogThreadPhase1,
  dbReadCatalogThreadPhase2,
} from "./catalogReads.testFixtures";
import { dbReadCatalogMembership } from "./catalogMembershipReads";
import { nativeBindingEnv, sqliteAvailable } from "./runtimeItems.testFixtures";
import { dbReadThreadWorkspaceGrantOwner } from "./workspaceGrantReads.testFixtures";
import {
  dbBeginThreadWorkspaceGrantOperation,
  dbCommitThreadWorkspaceGrants,
  dbMarkThreadWorkspaceGrantDispatched,
} from "./workspaceGrantWrites.testFixtures";

function testThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-1",
    projectId: "project-1",
    title: "Test thread",
    agentKind: "claude",
    config: { model: "sonnet" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    presentationMode: "gui",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const testProject = (id: string, name = `Project ${id}`) => ({
  id,
  name,
  location: { kind: "posix" as const, path: `/tmp/${id}` },
  createdAt: "2026-01-01T00:00:00.000Z",
});

/** Fast bulk insert for the 10k-row fixtures; values are test-controlled. */
function insertThreadRows(
  count: number,
  options: {
    readonly id: (index: number) => string;
    readonly sortOrder?: (index: number) => number;
    readonly updatedAt?: (index: number) => string;
    readonly projectId?: string;
  },
): void {
  const sqlite = getSqlite();
  const insert = sqlite.prepare(
    `INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  sqlite.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      const updatedAt = options.updatedAt?.(index) ?? "2026-01-01T00:00:00.000Z";
      insert.run(
        options.id(index),
        options.projectId ?? "project-1",
        `Thread ${index}`,
        "claude",
        '{"model":"sonnet"}',
        "idle",
        "none",
        options.sortOrder?.(index) ?? index,
        updatedAt,
        updatedAt,
      );
    }
  })();
}

describe.skipIf(!sqliteAvailable)("catalogReads (real sqlite)", () => {
  let dir: string;
  let template: ClosedDatabaseTemplate;

  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });

  beforeEach(() => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    dir = mkdtempSync(join(tmpdir(), "poracode-catalog-reads-"));
    initDatabase(template.copyInto(dir));
    dbUpsertProject(testProject("project-1"), 0);
  });

  afterEach(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  it("reads ordered local project summaries without parsing private or unrelated JSON", () => {
    dbUpsertProject(testProject("project-2"), 1);
    getSqlite()
      .prepare(`UPDATE projects SET mcp_servers = ?, scripts = ?,
      last_draft_config = ?, gh_account = ?, disabled = 1 WHERE id = ?`)
      .run(
        "invalid-private-credentials",
        "invalid-private-script",
        "invalid-config",
        "invalid-account",
        "project-1",
      );
    const summaries = dbReadCatalogProjectSummaries(["project-2", "missing", "project-1"]);
    expect(summaries.map((project) => project.id)).toEqual(["project-2", "project-1"]);
    expect(summaries[1]).toMatchObject({
      disabled: true,
      location: { kind: "posix", path: "/tmp/project-1" },
    });
    expect(JSON.stringify(summaries)).not.toMatch(
      /invalid|mcpServers|scripts|ghAccount|lastDraftConfig/,
    );
    expect(dbReadCatalogProjectSummaries([])).toEqual([]);
  });

  it("reads project phase 1 and summaries through the native Rust reader", async () => {
    dbUpsertProject(testProject("project-2"), 1);
    getSqlite()
      .prepare(`UPDATE projects SET mcp_servers = ?, scripts = ?,
      last_draft_config = ?, gh_account = ?, disabled = 1 WHERE id = ?`)
      .run(
        "invalid-private-credentials",
        "invalid-private-script",
        "invalid-config",
        "invalid-account",
        "project-1",
      );
    expect(
      await dbReadNativeCatalogProjectSummaries(["project-2", "missing", "project-1"]),
    ).toEqual(dbReadCatalogProjectSummaries(["project-2", "missing", "project-1"]));
    expect(await dbReadNativeCatalogProjectSummaries([])).toEqual([]);
    expect(await dbReadNativeCatalogProjectPhase1({ mode: "inventory", limit: 1 })).toEqual(
      dbReadCatalogProjectPhase1({ mode: "inventory", limit: 1 }),
    );
    const phase1BeforeIcon = await dbReadNativeCatalogProjectPhase1({ mode: "page", limit: 5 });
    expect(phase1BeforeIcon).toEqual(dbReadCatalogProjectPhase1({ mode: "page", limit: 5 }));
    const cachedIconUrl = "data:image/png;base64,AAAA";
    getSqlite()
      .prepare("INSERT OR REPLACE INTO app_state (key, value) VALUES (?, ?)")
      .run(
        PROJECT_ICON_CACHE_KEY,
        JSON.stringify({
          version: 1,
          entries: {
            "project-1": {
              key: "/tmp/project-1|auto",
              dataUrl: cachedIconUrl,
              discoveryVersion: 1,
            },
          },
        }),
      );
    const phase1WithIcon = await dbReadNativeCatalogProjectPhase1({ mode: "page", limit: 5 });
    const beforeP1 = phase1BeforeIcon.rows.find((row) => row.id === "project-1")!;
    const afterP1 = phase1WithIcon.rows.find((row) => row.id === "project-1")!;
    expect(afterP1.boundWireBytes).toBe(beforeP1.boundWireBytes + cachedIconUrl.length + 24);
    expect(phase1WithIcon.rows.find((row) => row.id === "project-2")).toEqual(
      phase1BeforeIcon.rows.find((row) => row.id === "project-2"),
    );
    await expect(
      dbReadNativeCatalogProjectPhase1({ mode: "inventory", limit: 1, cursor: "invalid" }),
    ).rejects.toThrow(CatalogCursorError);
    await expect(dbReadNativeCatalogProjectPhase1({ mode: "inventory", limit: 0 })).rejects.toThrow(
      /Catalog page limit/,
    );
  });

  function commitDirectories(paths: string[]): void {
    const current = dbReadThreadWorkspaceGrantOwner("thread-1");
    dbBeginThreadWorkspaceGrantOperation({
      threadId: "thread-1",
      operationToken: "catalog-scope",
      expectedRevision: current.revision,
      owner: current.owner,
      candidate: paths.map((path) => ({ kind: "posix", path })),
    });
    dbMarkThreadWorkspaceGrantDispatched("thread-1", "catalog-scope");
    dbCommitThreadWorkspaceGrants("thread-1", "catalog-scope");
  }

  it("projects the committed workspace scope and revision through catalog phase 2", () => {
    dbUpsertThread(testThread(), 0);
    expect(dbReadCatalogThreadPhase2(["thread-1"])).toEqual([dbGetThread("thread-1")]);
    commitDirectories(["/extra", "/second"]);
    const projected = dbReadCatalogThreadPhase2(["thread-1"])[0]!;
    expect(projected).toEqual(dbGetThread("thread-1"));
    expect(projected.additionalDirectories).toEqual([
      { kind: "posix", path: "/extra" },
      { kind: "posix", path: "/second" },
    ]);
    expect(projected.workspaceGrantRevision).toBeGreaterThan(0);
  });

  it("retains fork lineage across catalog refreshes and accounts for its JSON size", () => {
    const forkedFrom: NonNullable<Thread["forkedFrom"]> = {
      version: 1,
      threadId: "source",
      title: "Source 🥑".repeat(500),
      throughItemId: "reply",
      inheritedTurnCount: 1,
      contextStrategy: "transcript",
    };
    dbUpsertThread(testThread({ forkedFrom, canResumeWithConfig: true }), 0);
    const [projected] = dbReadCatalogThreadPhase2(["thread-1"]);
    expect(projected?.forkedFrom).toEqual(forkedFrom);
    expect(projected?.canResumeWithConfig).toBe(true);
    const actual = JSON.stringify(threadSchema.parse(projected));
    const page = dbReadCatalogThreadPhase1({ mode: "page", order: "manual", limit: 1 });
    expect(page.rows[0]!.boundWireBytes).toBeGreaterThanOrEqual(serializedWireByteLength(actual));
  });

  it("includes committed directory JSON in the payload-free phase-1 size bound", () => {
    dbUpsertThread(testThread(), 0);
    commitDirectories(
      Array.from({ length: 8 }, (_, index) => `/extra-${index}-${"🥑".repeat(500)}`),
    );
    const actual = JSON.stringify(threadSchema.parse(dbGetThread("thread-1")));
    const page = dbReadCatalogThreadPhase1({ mode: "page", order: "manual", limit: 1 });
    const row = page.rows[0]!;
    expect(row.boundWireBytes).toBeGreaterThanOrEqual(serializedWireByteLength(actual));
    expect(JSON.stringify(row)).not.toContain("🥑");
    expect(Object.hasOwn(row, "additionalDirectories")).toBe(false);
  });

  it("pages manual paint in (sort_order, id) order across cursors", () => {
    for (let index = 0; index < 25; index += 1) {
      dbUpsertThread(testThread({ id: `thread-${String(index).padStart(2, "0")}` }), index);
    }
    const first = dbReadCatalogThreadPhase1({ mode: "page", order: "manual", limit: 10 });
    expect(first.rows.map((row) => row.id)).toEqual(
      Array.from({ length: 10 }, (_, index) => `thread-${String(index).padStart(2, "0")}`),
    );
    expect(first.moreBeyondWindow).toBe(true);
    const cursor = encodeCatalogThreadPaintCursor({
      order: "manual",
      sortOrder: first.rows.at(-1)!.sortOrder,
      id: first.rows.at(-1)!.id,
    });
    const second = dbReadCatalogThreadPhase1({
      mode: "page",
      order: "manual",
      limit: 10,
      cursor,
    });
    expect(second.rows).toHaveLength(10);
    expect(second.rows[0]?.id).toBe("thread-10");
    expect(second.moreBeyondWindow).toBe(true);
    expect(decodeCatalogThreadPaintCursor(cursor)).toEqual({
      order: "manual",
      sortOrder: 9,
      id: "thread-09",
    });
  });

  it("seeks a late page using the previous tp1 cursor and the manual-order index", () => {
    insertThreadRows(10_000, { id: (i) => `late-${String(i).padStart(5, "0")}` });
    const db = getSqlite(),
      prepare = db.prepare.bind(db),
      queries: string[] = [];
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("FROM threads t")) queries.push(sql);
      return prepare(sql);
    });
    try {
      const page = dbReadCatalogThreadPhase1({
        mode: "page",
        order: "manual",
        limit: 50,
        cursor: encodeDbThreadPageCursor({ sortOrder: 9500, id: "late-09500" }),
      });
      expect(page.rows.map((row) => row.id)).toEqual(
        Array.from({ length: 50 }, (_, i) => `late-${String(9501 + i).padStart(5, "0")}`),
      );
      expect(queries).toHaveLength(1);
      const plan = prepare(`EXPLAIN QUERY PLAN ${queries[0]}`).all(9500, "late-09500", 51) as {
        detail: string;
      }[];
      expect(plan.map((row) => row.detail).join(" ")).toContain(
        "SEARCH t USING INDEX idx_threads_catalog_manual",
      );
    } finally {
      spy.mockRestore();
    }
  });

  it.each(["manual", "updated", "created"] as const)(
    "keeps old cursor ordering through ties for %s",
    (order) => {
      insertThreadRows(60, {
        id: (i) => `tie-${String(i).padStart(3, "0")}`,
        sortOrder: (i) => Math.floor(i / 4) - 10,
        updatedAt: (i) => `2026-01-${String(1 + Math.floor(i / 4)).padStart(2, "0")}`,
      });
      let cursor: string | undefined;
      const actual: string[] = [];
      for (;;) {
        const page = dbReadCatalogThreadPhase1({
          mode: "page",
          order,
          limit: 7,
          ...(cursor ? { cursor } : {}),
        });
        actual.push(...page.rows.map((row) => row.id));
        if (!page.moreBeyondWindow) break;
        const last = page.rows.at(-1)!;
        cursor = encodeCatalogThreadPaintCursor(
          order === "manual"
            ? { order, sortOrder: last.sortOrder, id: last.id }
            : order === "updated"
              ? { order, updatedAt: last.updatedAt, id: last.id }
              : { order, createdAt: last.createdAt, id: last.id },
        );
      }
      const sqlOrder =
        order === "manual"
          ? "sort_order,id"
          : `${order === "updated" ? "updated_at" : "created_at"} DESC,id DESC`;
      expect(actual).toEqual(
        (
          getSqlite().prepare(`SELECT id FROM threads ORDER BY ${sqlOrder}`).all() as {
            id: string;
          }[]
        ).map((row) => row.id),
      );
    },
  );

  it("pages updated paint recent-first and continues without overlap", () => {
    insertThreadRows(30, {
      id: (index) => `u-${String(index).padStart(3, "0")}`,
      updatedAt: (index) => `2026-02-${String((index % 28) + 1).padStart(2, "0")}T00:00:00.000Z`,
    });
    const first = dbReadCatalogThreadPhase1({ mode: "page", order: "updated", limit: 10 });
    expect(first.rows).toHaveLength(10);
    const times = first.rows.map((row) => row.updatedAt);
    expect([...times].sort().reverse()).toEqual(times);
    const cursor = encodeCatalogThreadPaintCursor({
      order: "updated",
      updatedAt: first.rows.at(-1)!.updatedAt,
      id: first.rows.at(-1)!.id,
    });
    const second = dbReadCatalogThreadPhase1({
      mode: "page",
      order: "updated",
      limit: 10,
      cursor,
    });
    const firstIds = new Set(first.rows.map((row) => row.id));
    expect(second.rows.every((row) => !firstIds.has(row.id))).toBe(true);
  });

  it("walks the full 10k inventory exactly once with a bounded frontier", () => {
    insertThreadRows(10_000, { id: (index) => `t-${index.toString(36).padStart(6, "0")}` });
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const page = dbReadCatalogThreadPhase1({
        mode: "inventory",
        limit: 200,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      pages += 1;
      for (const row of page.rows) {
        expect(seen.has(row.id)).toBe(false);
        seen.add(row.id);
      }
      const last = page.rows.at(-1);
      if (!page.moreBeyondWindow || last === undefined) break;
      cursor = encodeCatalogInventoryCursor("thread", { id: last.id, frontier: page.frontier! });
    }
    expect(seen.size).toBe(10_000);
    expect(pages).toBe(50);
    // Continuation pages carry the frontier from their own cursor.
    const continuation = dbReadCatalogThreadPhase1({
      mode: "inventory",
      limit: 10,
      cursor: encodeCatalogInventoryCursor("thread", { id: "0000", frontier: "zzzz" }),
    });
    expect(continuation.frontier).toBe("zzzz");
  });

  it("bounds the walk at the page-1 frontier even when inserts stream in ahead", () => {
    for (let index = 0; index < 5; index += 1) {
      dbUpsertThread(testThread({ id: `base-${index}` }), index);
    }
    const page1 = dbReadCatalogThreadPhase1({ mode: "inventory", limit: 2 });
    const frontier = page1.frontier!;
    expect(frontier).toBeDefined();
    // Hostile insert far above the frontier while the walk is in flight.
    dbUpsertThread(testThread({ id: "zzzz-inserted-ahead" }), 100);
    let cursor = encodeCatalogInventoryCursor("thread", { id: page1.rows.at(-1)!.id, frontier });
    const ids: string[] = [...page1.rows.map((row) => row.id)];
    for (;;) {
      const page = dbReadCatalogThreadPhase1({ mode: "inventory", limit: 2, cursor });
      ids.push(...page.rows.map((row) => row.id));
      if (!page.moreBeyondWindow || page.rows.length === 0) break;
      cursor = encodeCatalogInventoryCursor("thread", { id: page.rows.at(-1)!.id, frontier });
    }
    expect(ids).not.toContain("zzzz-inserted-ahead");
    expect(ids).toHaveLength(5);
  });

  it("ignores an insert behind the cursor but confirms it through membership", async () => {
    for (let index = 0; index < 6; index += 1) {
      dbUpsertThread(testThread({ id: `t-${index}` }), index);
    }
    const page1 = dbReadCatalogThreadPhase1({ mode: "inventory", limit: 3 });
    const cursor = encodeCatalogInventoryCursor("thread", {
      id: page1.rows.at(-1)!.id,
      frontier: page1.frontier!,
    });
    // Restore/insert an id that sorts before the cursor while the walk runs.
    dbUpsertThread(testThread({ id: "t-0000-behind" }), -1);
    const page2 = dbReadCatalogThreadPhase1({ mode: "inventory", limit: 10, cursor });
    expect(page2.rows.map((row) => row.id)).not.toContain("t-0000-behind");
    expect(await dbReadCatalogMembership({ threadIds: ["t-0000-behind"] })).toEqual({
      existingThreadIds: ["t-0000-behind"],
      existingProjectIds: [],
    });
  });

  it("refuses a cursor whose prefix does not match the requested mode or order", () => {
    dbUpsertThread(testThread({ id: "thread-1" }), 0);
    expect(() =>
      dbReadCatalogThreadPhase1({ mode: "page", order: "manual", limit: 5, cursor: "ti1.abc" }),
    ).toThrow(CatalogCursorError);
    const inventoryCursor = encodeCatalogInventoryCursor("thread", { id: "a", frontier: "b" });
    expect(inventoryCursor.startsWith(CATALOG_THREAD_INVENTORY_CURSOR_PREFIX)).toBe(true);
    expect(() =>
      dbReadCatalogThreadPhase1({
        mode: "page",
        order: "manual",
        limit: 5,
        cursor: inventoryCursor,
      }),
    ).toThrow(CatalogCursorError);
    const updatedCursor = encodeCatalogThreadPaintCursor({
      order: "updated",
      updatedAt: "2026-01-01T00:00:00.000Z",
      id: "a",
    });
    expect(() =>
      dbReadCatalogThreadPhase1({ mode: "page", order: "manual", limit: 5, cursor: updatedCursor }),
    ).toThrow(CatalogCursorError);
  });

  it("keeps the legacy tp1. cursor byte-compatible with the bounded manual paint", () => {
    const legacy = encodeDbThreadPageCursor({ sortOrder: 7, id: "thread-x" });
    expect(encodeCatalogThreadPaintCursor({ order: "manual", sortOrder: 7, id: "thread-x" })).toBe(
      legacy,
    );
    expect(decodeCatalogThreadPaintCursor(legacy)).toEqual({
      order: "manual",
      sortOrder: 7,
      id: "thread-x",
    });
  });

  it("bounds hostile stored JSON lexemes soundly and returns payload-free phase-1 metadata", () => {
    // Stored text (not the parsed value): legacy numeric forms can be shorter
    // than their canonical re-serialization, which is what the 6x factor covers.
    const hostileTexts = [
      `[${Array.from({ length: 2000 }, () => "1e20").join(",")}]`,
      `{"escaped":"\\ud800","literal":"\u{1F600}","controls":"\\u0001\\u0002"}`,
      `{"big":123456789012345678901234567890,"zero":-0,"one":1.0,"exp":1E+20}`,
    ];
    dbUpsertThread(testThread({ id: "hostile" }), 0);
    const raw = getSqlite().prepare("UPDATE threads SET config = ? WHERE id = ?");
    hostileTexts.forEach((text, index) => {
      const id = `hostile-${index}`;
      dbUpsertThread(testThread({ id }), index);
      raw.run(text, id);
    });
    const page = dbReadCatalogThreadPhase1({ mode: "page", order: "manual", limit: 10 });
    expect(page.rows).toHaveLength(4);
    // Phase 1 rows are metadata-only regardless of stored payload size.
    expect(JSON.stringify(page.rows).length).toBeLessThan(4096);
    for (const [index, text] of hostileTexts.entries()) {
      const canonical = JSON.stringify(JSON.parse(text) as unknown);
      const matching = page.rows.find((row) => row.id === `hostile-${index}`)!;
      expect(matching.boundWireBytes - CATALOG_ROW_ENVELOPE_BYTES).toBeGreaterThanOrEqual(
        serializedWireByteLength(canonical),
      );
      expect(matching.boundWireBytes - CATALOG_ROW_ENVELOPE_BYTES).toBeGreaterThanOrEqual(
        serializedDecodeByteLength(canonical) / 2,
      );
    }
  });

  it("keeps phase-2 rows mapped exactly and never selects terminal_prompt", () => {
    const rich = testThread({
      id: "round-trip",
      workspaceId: "ws-1",
      agentInstanceId: "instance-1",
      sessionRef: {
        providerSessionId: "sess-1",
        discoveredAt: "2026-01-01T00:00:00.000Z",
      },
      worktreePath: "/tmp/wt",
      worktreeBranch: "poracode/fix",
      prNumber: 42,
      groupId: "g-1",
      groupName: "Group",
      parentThreadId: "parent-1",
      archived: true,
      archivedAt: "2026-02-01T00:00:00.000Z",
      done: true,
      doneAt: "2026-02-02T00:00:00.000Z",
      starred: true,
      threadStatusSource: "cli_hook",
      activeTurnStartedAt: "2026-02-03T00:00:00.000Z",
      lastTurnStartedAt: "2026-02-03T00:00:00.000Z",
      lastTurnEndedAt: "2026-02-03T01:00:00.000Z",
    });
    dbUpsertThread(rich, 0);
    const [thread] = dbReadCatalogThreadPhase2(["round-trip"]);
    expect(thread).toEqual(dbGetThread("round-trip"));
    getSqlite()
      .prepare("UPDATE threads SET terminal_prompt = ? WHERE id = ?")
      .run("x".repeat(1000), "round-trip");
    const [after] = dbReadCatalogThreadPhase2(["round-trip"]);
    expect(JSON.stringify(after)).not.toContain("xxxx");
    expect(threadSchema.parse(after)).toBeTruthy();
  });

  it("keeps project phase-2 rows identical to the mapped project (minus mcpServers)", () => {
    const richProject = {
      ...testProject("rich"),
      icon: "lucide:folder",
      lastDraftConfig: { agentKind: "claude" as const, model: "sonnet" },
      scripts: { actions: [], setupScript: "pnpm i" },
      searchSettings: { useIgnoreFiles: true },
      worktreeLocation: { mode: "global" as const, basePath: "/tmp/wt" },
      mcpServers: [
        {
          id: "custom",
          name: "custom",
          description: "custom server",
          enabled: true,
          timeoutMs: 1000,
          transport: { type: "stdio" as const, command: "x", args: [], env: {} },
        },
      ],
      ghAccount: { host: "github.com", login: "octocat" },
      workspaceId: "ws-1",
      disabled: true,
    };
    dbUpsertProject(richProject, 0);
    const [project] = dbReadCatalogProjectPhase2(["rich"]);
    const { mcpServers: _mcpServers, ...expected } = dbGetProject("rich")!;
    expect(project).toEqual(expected);
    expect(project?.mcpServers).toBeUndefined();
  });

  it("reads project pages and inventory with the same budget contract", () => {
    for (let index = 0; index < 5; index += 1) {
      dbUpsertProject(testProject(`p-${index}`, `Project ${index}`), index);
    }
    const paint = dbReadCatalogProjectPhase1({ mode: "page", limit: 3 });
    expect(paint.rows.map((row) => row.id)).toEqual(["p-0", "project-1", "p-1"]);
    expect(paint.moreBeyondWindow).toBe(true);
    const inventory = dbReadCatalogProjectPhase1({ mode: "inventory", limit: 2 });
    expect(inventory.frontier).toBeDefined();
    const [first, second] = dbReadCatalogProjectPhase2(inventory.rows.map((row) => row.id));
    expect(first?.id).toBe("p-0");
    expect(second?.id).toBe("p-1");
    expect(first?.mcpServers).toBeUndefined();
  });

  it("membership preserves request order, filters absent ids, and enforces the bound", async () => {
    dbUpsertThread(testThread({ id: "a" }), 0);
    dbUpsertProject(testProject("pa"), 0);
    expect(
      await dbReadCatalogMembership({ threadIds: ["missing", "a"], projectIds: ["pa", "missing"] }),
    ).toEqual({ existingThreadIds: ["a"], existingProjectIds: ["pa"] });
    expect(await dbReadCatalogMembership({})).toEqual({
      existingThreadIds: [],
      existingProjectIds: [],
    });
    const tooMany = Array.from({ length: 201 }, (_, index) => `id-${index}`);
    await expect(dbReadCatalogMembership({ threadIds: tooMany })).rejects.toThrow(/200/);
  });

  it("computes lower bounds that never exceed the actual serialized row", () => {
    // Valid Unicode, hostile JSON lexemes, controls and emoji: the phase-1
    // lower bound is the exact escaped size of the verbatim raw columns, so it
    // must always be ≤ the real row, while the packing bound must dominate it.
    const fixtures: Array<{ id: string; title: string; config: Thread["config"] }> = [
      { id: "unicode", title: "界".repeat(50_000), config: { model: "界".repeat(10) } },
      { id: "emoji", title: `emoji ${"😀".repeat(20_000)}`, config: { model: "😀" } },
      { id: "controls", title: `ctl ${"\u0001".repeat(30_000)}`, config: { model: "\t\n\b" } },
      {
        id: "hostile-json",
        title: "hostile",
        config: {
          model: "opaque-hostile-model",
          exp: 1e20,
          zero: -0,
          one: 1.0,
          escaped: "\ud800",
        } as unknown as Thread["config"],
      },
    ];
    for (const [index, fixture] of fixtures.entries()) {
      dbUpsertThread(
        testThread({ id: fixture.id, title: fixture.title, config: fixture.config }),
        index,
      );
    }
    const page = dbReadCatalogThreadPhase1({ mode: "page", order: "manual", limit: 10 });
    expect(page.rows).toHaveLength(fixtures.length);
    for (const row of page.rows) {
      const [thread] = dbReadCatalogThreadPhase2([row.id]);
      const actualWire = serializedWireByteLength(JSON.stringify(thread));
      const actualDecode = serializedDecodeByteLength(JSON.stringify(thread));
      expect(row.lowerBoundWireBytes).toBeLessThanOrEqual(actualWire);
      expect(row.lowerBoundDecodeBytes).toBeLessThanOrEqual(actualDecode);
      expect(row.boundWireBytes).toBeGreaterThanOrEqual(actualWire);
    }
    // The empty optional columns contribute nothing to the lower bound: the
    // 50k-character CJK title dominates it and is exact for that column.
    const unicodeRow = page.rows.find((row) => row.id === "unicode")!;
    expect(unicodeRow.lowerBoundWireBytes).toBeGreaterThanOrEqual(50_000 * 3);
    expect(unicodeRow.lowerBoundWireBytes).toBeLessThan(50_000 * 3 + 1024);
  });

  it("guards project location columns by location kind in the lower bound", () => {
    const wsl = {
      ...testProject("wsl-project", "WSL project"),
      location: {
        kind: "wsl" as const,
        distro: "Ubuntu",
        linuxPath: "/home/me/work",
        uncPath: "\\\\wsl$\\Ubuntu\\home\\me\\work",
      },
    };
    dbUpsertProject(wsl, 1);
    // A stale posix path on a WSL row is never emitted by `rowToLocation`; the
    // lower bound must ignore it exactly like the wire schema does.
    getSqlite()
      .prepare("UPDATE projects SET location_path = ? WHERE id = ?")
      .run("x".repeat(1_000_000), "wsl-project");
    const page = dbReadCatalogProjectPhase1({ mode: "page", limit: 10 });
    const row = page.rows.find((candidate) => candidate.id === "wsl-project")!;
    const [project] = dbReadCatalogProjectPhase2(["wsl-project"]);
    expect(JSON.stringify(project)).not.toContain("xxxx");
    expect(row.lowerBoundWireBytes).toBeLessThanOrEqual(
      serializedWireByteLength(JSON.stringify(project)),
    );
    expect(row.lowerBoundWireBytes).toBeLessThan(10_000);
  });
});
