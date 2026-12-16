import { dbReplaceThreadCompletedTurns } from "@/host/db/runtimeMutations.testFixtures";
import { readBoundedCompletedTurnPage as buildBoundedCompletedTurnPage } from "./boundedHistoryDatabaseReads.testFixtures";
import { checkNativeAndSqlProjection } from "@/host/db/nativeReads.testFixtures";
import { ThreadHistoryReplay } from "@/host/remote/server/threadHistoryReplay";
import { ThreadLiveReadState } from "@/host/remote/server/threadLiveReadState";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CATALOG_HOST_DECODE_MAX_BYTES,
  CATALOG_HOST_WIRE_MAX_BYTES,
  CATALOG_READS_CAPABILITY,
  HISTORY_ITEMS_SOFT_PACK_WIRE_BYTES,
  encodeCompletedTurnCursor,
  historyItemTooLargeBodySchema,
  serializedDecodeByteLength,
  serializedWireByteLength,
} from "@/shared/remote/historyReadContract";
import { closeDatabase, getSqlite, initDatabase } from "@/host/db/connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "@/host/db/migratedDatabase.testFixtures";
import { dbUpsertThread } from "@/host/db/threadWrites.testFixtures";
import { dbUpsertProject } from "@/host/db/projectWrites.testFixtures";
import {
  dbReplaceThreadRuntimeItems,
  dbApplyThreadRuntimeEvents,
  type PersistedCompletedTurn,
} from "@/host/db/runtimeItems";
import { RuntimePersistenceBusyError } from "@/host/db/runtimePersistenceTypes";
import { nativeBindingEnv, sqliteAvailable, testThread } from "@/host/db/runtimeItems.testFixtures";
import { RemoteHttpError } from "../auth";
import type { RemoteServerContext } from "./context";
import { SessionConfigInventory } from "./sessionConfigInventory";
import {
  HistoryItemTooLargeError,
  boundedThreadSnapshotSchema,
  buildBoundedThreadHistoryItems,
  buildBoundedThreadSnapshot,
  handleBoundedThreadHistory,
  handleBoundedThreadHistoryItems,
  handleBoundedThreadConversation,
  handleBoundedThreadTurns,
  mapHistoryPersistenceRefusal,
  parseHistoryReadNegotiation,
} from "./historyRead";
import { buildThreadRuntimeItemsPage, buildThreadSnapshot } from "./snapshots";
import { handleHistoryItemDetails } from "./historyItemDetails";
import { handleHistoryPromptIndex } from "./historyPromptIndex";
import {
  beginRuntimeFence,
  flushRuntimeFence,
  releaseRuntimeFence,
  runThreadRuntimeMutation,
} from "@/host/db/runtimePersistenceRuntime";
import { runtimeHistoryRevision } from "@/host/db/runtimeHistoryRevision";
import { persistThreadStateEvent } from "./threadStatePersistence.testFixtures";
import { getAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import * as projectsThreads from "@/host/db/projectsThreads";
import { dbGetThread as fixtureDbGetThread } from "@/host/db/projectsThreads.testFixtures";

function turn(index: number, anchor: string | null = `item-${index}`): PersistedCompletedTurn {
  const hour = String(Math.floor(index / 60)).padStart(2, "0");
  const minute = String(index % 60).padStart(2, "0");
  return {
    startedAt: `2026-01-01T${hour}:${minute}:00.000Z`,
    endedAt: `2026-01-01T${hour}:${minute}:30.000Z`,
    anchorItemId: anchor,
  };
}

function item(index: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `item-${String(index).padStart(3, "0")}`,
    type: "assistant_message",
    state: "completed" as const,
    streams: {},
    ...overrides,
  };
}

function context(): RemoteServerContext {
  return {
    options: {
      callSupervisor: async (method: string) => {
        if (method === "readTerminalScrollback") return "";
        if (method === "readTerminalSize") return { cols: 80, rows: 24 };
        if (method === "readThreadBackgroundTasks") return [];
        if (method === "getThreadFollowUpQueue") return null;
        return null;
      },
    },
    backgroundTasksByThread: new Map(),
    threadLiveReadState: new ThreadLiveReadState(),
    threadHistoryReplay: new ThreadHistoryReplay(),
    sessionConfigInventory: new SessionConfigInventory(),
    seq: 42,
  } as unknown as RemoteServerContext;
}

function negotiation(query = "") {
  return parseHistoryReadNegotiation(
    new URL(`http://host/api/threads/thread-1/history?reads=${CATALOG_READS_CAPABILITY}${query}`),
  );
}

interface FakeResponse {
  statusCode: number;
  body: string;
  headers: Record<string, string | number | string[] | undefined>;
}

function fakeResponse(): ServerResponse & FakeResponse {
  const state: FakeResponse = { statusCode: 200, body: "", headers: {} };
  const res = {
    get statusCode() {
      return state.statusCode;
    },
    set statusCode(value: number) {
      state.statusCode = value;
    },
    get body() {
      return state.body;
    },
    headers: state.headers,
    setHeader(name: string, value: string | number | readonly string[]) {
      state.headers[name.toLowerCase()] = Array.isArray(value)
        ? [...value]
        : (value as string | number);
      return res;
    },
    appendHeader(name: string, value: string | readonly string[]) {
      const key = name.toLowerCase();
      const previous = state.headers[key];
      const next = Array.isArray(value) ? value : [value];
      state.headers[key] = previous === undefined ? [...next] : [previous, ...next].flat();
      return res;
    },
    end(body?: string) {
      if (body !== undefined) state.body += body;
      return res;
    },
  };
  return res as unknown as ServerResponse & FakeResponse;
}

async function invoke(
  handler: (call: never) => Promise<void>,
  url: string,
  params: Record<string, string> = { threadId: "thread-1" },
): Promise<FakeResponse> {
  const res = fakeResponse();
  const req = Readable.from([]) as unknown as IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {};
  await handler({
    ctx: context(),
    req,
    res,
    url: new URL(url, "http://host"),
    forwardOrigin: null,
    bearerToken: null,
    session: null,
    readClass: "normal",
    params,
  } as never);
  return res;
}

async function captureSqlAsync(run: () => Promise<void>): Promise<string[]> {
  const sqlite = getSqlite();
  const original = sqlite.prepare.bind(sqlite);
  const sql: string[] = [];
  (sqlite as unknown as { prepare: (statement: string) => unknown }).prepare = (
    statement: string,
  ) => {
    sql.push(statement);
    return original(statement);
  };
  try {
    await checkNativeAndSqlProjection(run);
  } finally {
    (sqlite as unknown as { prepare: typeof original }).prepare = original;
  }
  return sql;
}

describe.skipIf(!sqliteAvailable)("B4 bounded history server composition", () => {
  let dir: string;
  let template: ClosedDatabaseTemplate;

  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });

  beforeEach(() => {
    const nativeDbGetThread = projectsThreads.dbGetThread;
    vi.spyOn(projectsThreads, "dbGetThread").mockImplementation(
      (threadId: string, view: "activity") =>
        getAsyncDatabaseWrites()?.required
          ? nativeDbGetThread(threadId, view)
          : fixtureDbGetThread(threadId, view),
    );
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    dir = mkdtempSync(join(tmpdir(), "poracode-b4-history-server-"));
    initDatabase(template.copyInto(dir));
    dbUpsertProject(
      {
        id: "project-1",
        name: "Test project",
        location: { kind: "posix", path: "/tmp/project" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      0,
    );
    dbUpsertThread(testThread(), 0);
  });

  afterEach(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("includes current foreign-read eligibility in bounded reconnect snapshots", async () => {
    const ctx = context();
    ctx.threadLiveReadState.observe({
      type: "thread-state",
      threadId: "thread-1",
      agentKind: testThread().agentKind,
      status: "idle",
      attention: "none",
      canResumeWithConfig: false,
      crossHostThreadReadsAvailable: true,
    });
    const snapshot = boundedThreadSnapshotSchema.parse(
      JSON.parse(await buildBoundedThreadSnapshot(ctx, "thread-1", negotiation())),
    );
    expect(snapshot.crossHostThreadReadsAvailable).toBe(true);
    ctx.threadLiveReadState.observe({ type: "thread-exited", threadId: "thread-1", exitCode: 0 });
    const afterExit = boundedThreadSnapshotSchema.parse(
      JSON.parse(await buildBoundedThreadSnapshot(ctx, "thread-1", negotiation())),
    );
    expect(afterExit).not.toHaveProperty("crossHostThreadReadsAvailable");
  });

  it("returns the saved provider error after restart without a live supervisor session", async () => {
    const errorMessage = "Your weekly usage quota has been exhausted.";
    persistThreadStateEvent({
      type: "thread-state",
      threadId: "thread-1",
      status: "error",
      attention: "error",
      canResumeWithConfig: true,
      errorMessage,
    });
    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));
    const ctx = context();
    const bounded = boundedThreadSnapshotSchema.parse(
      JSON.parse(await buildBoundedThreadSnapshot(ctx, "thread-1", negotiation())),
    );
    expect(bounded.thread.errorMessage).toBe(errorMessage);
    const legacy = await buildThreadSnapshot(ctx, "thread-1");
    expect(legacy.thread.errorMessage).toBe(errorMessage);
  });

  it("validates durable history after restart while refreshing live state and sequence proofs", async () => {
    dbUpsertThread({ ...testThread(), presentationMode: "gui" }, 0);
    await dbReplaceThreadRuntimeItems("thread-1", [item(1)]);
    const first = boundedThreadSnapshotSchema.parse(
      JSON.parse(
        await buildBoundedThreadSnapshot(context(), "thread-1", negotiation(), {
          historyCache: {},
        }),
      ),
    );
    expect(first.historyCache?.unchanged).toBe(false);
    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));
    const ctx = { ...context(), seq: 1 };
    ctx.threadLiveReadState.observe({
      type: "thread-state",
      threadId: "thread-1",
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
    });
    let second!: typeof first;
    const sql = await captureSqlAsync(async () => {
      second = boundedThreadSnapshotSchema.parse(
        JSON.parse(
          await buildBoundedThreadSnapshot(ctx, "thread-1", negotiation(), {
            historyCache: { revision: first.historyCache!.revision },
          }),
        ),
      );
    });
    expect(second.historyCache).toEqual({
      revision: first.historyCache!.revision,
      unchanged: true,
    });
    expect(second.runtimeItems).toEqual([]);
    expect(second.thread.status).toBe("working");
    expect(second.snapshotSeq).toBe(1);
    expect(second.runtimeResumeCursor).not.toBe(first.runtimeResumeCursor);
    expect(sql.some((statement) => /FROM thread_runtime_items\b/i.test(statement))).toBe(false);
  });

  it("returns fresh history in the same read when its revision or selection changed", async () => {
    dbUpsertThread({ ...testThread(), presentationMode: "gui" }, 0);
    await dbReplaceThreadRuntimeItems(
      "thread-1",
      Array.from({ length: 25 }, (_, i) => item(i)),
    );
    const read = (revision?: string, targetTimelineEntryCount = 20) =>
      buildBoundedThreadSnapshot(context(), "thread-1", negotiation(), {
        targetTimelineEntryCount,
        historyCache: { ...(revision ? { revision } : {}) },
      }).then((body) => boundedThreadSnapshotSchema.parse(JSON.parse(body)));
    const first = await read();
    // The previous renderer cached 20 entries. A paired open requests ten
    // and must receive the matching continuation in the same response.
    expect(first.runtimeItems).toHaveLength(20);
    const paired = await read(first.historyCache!.revision, 10);
    expect(paired.historyCache?.unchanged).toBe(false);
    expect(paired.runtimeItems).toEqual(first.runtimeItems.slice(-10));
    expect(paired.runtimeNextCursor).toBe(15);
    expect((await read(paired.historyCache!.revision, 10)).historyCache?.unchanged).toBe(true);
    const differentWindow = await read(first.historyCache!.revision, 40);
    expect(differentWindow.historyCache?.unchanged).toBe(false);
    await dbReplaceThreadRuntimeItems("thread-1", [item(2)]);
    const changed = await read(first.historyCache!.revision);
    expect(changed.historyCache?.unchanged).toBe(false);
    expect(changed.runtimeItems.map(({ id }) => id)).toEqual(["item-002"]);
    const legacy = JSON.parse(
      await buildBoundedThreadSnapshot(context(), "thread-1", negotiation()),
    );
    expect(legacy.historyCache).toBeUndefined();
    expect(legacy.runtimeItems).toEqual(changed.runtimeItems);
  });

  it("flushes admitted stream writes before validating a cached revision", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      { ...item(1), state: "started", streams: { assistant_text: "before" } },
    ]);
    const ctx = context();
    const first = boundedThreadSnapshotSchema.parse(
      JSON.parse(
        await buildBoundedThreadSnapshot(ctx, "thread-1", negotiation(), { historyCache: {} }),
      ),
    );
    const accepted = dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "content.delta",
        threadId: "thread-1",
        itemId: "item-001",
        stream: "assistant_text",
        delta: " after",
      },
    ]);
    expect(accepted.kind).toBe("accepted");
    const latest = boundedThreadSnapshotSchema.parse(
      JSON.parse(
        await buildBoundedThreadSnapshot(ctx, "thread-1", negotiation(), {
          historyCache: { revision: first.historyCache!.revision },
        }),
      ),
    );
    expect(latest.historyCache?.unchanged).toBe(false);
    expect(latest.runtimeItems[0]?.streams.assistant_text).toBe("before after");
  });

  it.each(["legacy", "bounded"] as const)(
    "serves current runtime state after a subsecond turn through %s history",
    async (shape) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2020-01-01T00:00:00.000Z"));
      const row = { ...testThread(), status: "idle" as const, attention: "none" as const };
      dbUpsertThread(row, 0);
      const ctx = context();
      const working = {
        type: "thread-state" as const,
        threadId: row.id,
        agentKind: row.agentKind,
        status: "working" as const,
        attention: "working" as const,
        canResumeWithConfig: true,
      };
      ctx.threadLiveReadState.observe(working);
      persistThreadStateEvent(working);
      await dbReplaceThreadRuntimeItems(row.id, [
        { id: "submitted-user", type: "user_message", state: "completed", streams: {} },
      ]);
      vi.setSystemTime(new Date("2020-01-01T00:00:00.100Z"));
      const settled = { ...working, status: "idle" as const, attention: "none" as const };
      ctx.threadLiveReadState.observe(settled);
      persistThreadStateEvent(settled);
      // Simulate the durable control row lagging its already published state.
      dbUpsertThread({ ...row, status: "working", attention: "working" }, 0);
      const snapshot =
        shape === "legacy"
          ? await buildThreadSnapshot(ctx, row.id)
          : boundedThreadSnapshotSchema.parse(
              JSON.parse(await buildBoundedThreadSnapshot(ctx, row.id, negotiation())),
            );
      expect(snapshot).toMatchObject({
        runtimeStateCurrent: true,
        thread: {
          status: "idle",
          lastTurnStartedAt: "2020-01-01T00:00:00.000Z",
          lastTurnEndedAt: "2020-01-01T00:00:00.100Z",
        },
      });
      expect(snapshot.completedTurns).toMatchObject([
        { startedAt: "2020-01-01T00:00:00.000Z", endedAt: "2020-01-01T00:00:00.100Z" },
      ]);
      expect(snapshot.runtimeItems.map(({ id }) => id)).toContain("submitted-user");
    },
  );

  it("parses declared negotiation strictly and leaves undeclared requests alone", () => {
    const declared = negotiation("&completedTurnsLimit=17&maxBytes=4096&maxDecodeBytes=8192");
    expect(declared.declared).toBe(true);
    expect(declared.completedTurnsLimit).toBe(17);
    expect(declared.caps.maxWireBytes).toBe(4096);
    expect(declared.caps.maxDecodeBytes).toBe(8192);

    const clamped = negotiation("&maxBytes=999999999999");
    expect(clamped.caps.maxWireBytes).toBe(CATALOG_HOST_WIRE_MAX_BYTES);
    expect(clamped.caps.maxDecodeBytes).toBe(CATALOG_HOST_DECODE_MAX_BYTES);

    expect(
      parseHistoryReadNegotiation(new URL("http://host/api/threads/thread-1/history")).declared,
    ).toBe(false);

    const expectCode = (query: string, code: string) => {
      expect(() => negotiation(query)).toThrowError(expect.objectContaining({ code }) as Error);
    };
    expectCode("&completedTurnsLimit=0", "invalid_completed_turns_limit");
    expectCode("&completedTurnsLimit=501", "invalid_completed_turns_limit");
    expectCode("&maxBytes=0", "invalid_max_bytes");
    expect(() =>
      parseHistoryReadNegotiation(new URL("http://host/api/threads/thread-1/history?reads=nope")),
    ).toThrowError(expect.objectContaining({ code: "invalid_reads_capability" }) as Error);
  });

  it("refuses an oversized stored command detail before fetching its body", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      item(0, { type: "command_execution", payload: { command: "stored" } }),
    ]);
    getSqlite()
      .prepare("UPDATE thread_runtime_items SET streams = ? WHERE thread_id = ?")
      .run(
        JSON.stringify({ command_output: "q".repeat(CATALOG_HOST_WIRE_MAX_BYTES + 1000) }),
        "thread-1",
      );
    const sql = await captureSqlAsync(async () => {
      const response = await invoke(
        handleHistoryItemDetails as unknown as (call: never) => Promise<void>,
        "http://host/api/threads/thread-1/history/items/item-000?notices=v1",
        { threadId: "thread-1", itemId: "item-000" },
      );
      expect(response.statusCode).toBe(422);
      expect(historyItemTooLargeBodySchema.parse(JSON.parse(response.body)).readItem).toMatchObject(
        { id: "item-000", resource: "runtime_item" },
      );
    });
    expect(
      sql.some((statement) => /SELECT item_id, type, state, payload, streams/u.test(statement)),
    ).toBe(false);
  });

  it("checks the detail envelope against the negotiated client caps", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      item(0, { type: "command_execution", streams: { command_output: "Stored".repeat(1000) } }),
    ]);
    const response = await invoke(
      handleHistoryItemDetails as unknown as (call: never) => Promise<void>,
      "http://host/api/threads/thread-1/history/items/item-000?notices=v1&maxBytes=1024",
      { threadId: "thread-1", itemId: "item-000" },
    );
    expect(response.statusCode).toBe(422);
    expect(
      historyItemTooLargeBodySchema.parse(JSON.parse(response.body)).readItem.measurement,
    ).toBe("serialized-exact");
  });

  it("reports the item's canonical transcript position outside the stored item", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      item(0, { type: "user_message", payload: { content: [{ kind: "text", text: "First" }] } }),
      item(1, { type: "user_message", payload: { content: [{ kind: "text", text: "Second" }] } }),
      item(2, { type: "user_message", payload: { content: [{ kind: "text", text: "Third" }] } }),
    ]);
    const response = await invoke(
      handleHistoryItemDetails as unknown as (call: never) => Promise<void>,
      "http://host/api/threads/thread-1/history/items/item-001?notices=v1",
      { threadId: "thread-1", itemId: "item-001" },
    );
    expect(response.statusCode).toBe(200);
    const detail = JSON.parse(response.body) as {
      item: { id: string };
      position?: number;
    };
    expect(detail.item.id).toBe("item-001");
    expect(detail.position).toBe(1);
    // Position lives outside the stored item; older readers ignore the field.
    expect(detail.item).not.toHaveProperty("position");
  });

  it("lists the thread's prompts without reading transcript bodies", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      item(0, { type: "user_message", payload: { content: [{ kind: "text", text: "First" }] } }),
      item(1, { type: "assistant_message", streams: { assistant_text: "Reply ".repeat(500) } }),
      item(2, { type: "user_message", payload: { content: [{ kind: "text", text: "Second" }] } }),
    ]);
    const response = await invoke(
      handleHistoryPromptIndex as unknown as (call: never) => Promise<void>,
      "http://host/api/threads/thread-1/history/prompts",
      { threadId: "thread-1" },
    );
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body) as {
      prompts: Array<{ itemId: string; text: string }>;
      truncated: boolean;
    };
    expect(body.truncated).toBe(false);
    expect(body.prompts.map((prompt) => [prompt.itemId, prompt.text])).toEqual([
      ["item-000", "First"],
      ["item-002", "Second"],
    ]);
  });

  it("answers 404 for a thread that does not exist", async () => {
    await expect(
      invoke(
        handleHistoryPromptIndex as unknown as (call: never) => Promise<void>,
        "http://host/api/threads/missing/history/prompts",
        { threadId: "missing" },
      ),
    ).rejects.toMatchObject({ code: "thread_not_found", status: 404 });
  });

  it("preserves the async mutation identity through the public persistence facade", async () => {
    let callbackRan = false;
    const before = runtimeHistoryRevision("thread-1");
    await expect(
      runThreadRuntimeMutation("thread-1", "reset", (async () => {
        callbackRan = true;
      }) as unknown as () => void),
    ).rejects.toThrow(/synchronous/);
    expect(callbackRan).toBe(false);
    expect(runtimeHistoryRevision("thread-1")).toBe(before);
  });

  it("returns the newest completed-turn tail with an exact ct1. cursor", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [item(0), item(1), item(2)]);
    dbReplaceThreadCompletedTurns(
      "thread-1",
      Array.from({ length: 300 }, (_, index) => turn(index, index % 3 === 0 ? null : `a-${index}`)),
    );

    const body = await buildBoundedThreadSnapshot(context(), "thread-1", negotiation());
    const parsed = boundedThreadSnapshotSchema.parse(JSON.parse(body));
    expect(parsed.reads).toBe(CATALOG_READS_CAPABILITY);
    expect(parsed.runtimeItems.map((entry) => entry.id)).toEqual([
      "item-000",
      "item-001",
      "item-002",
    ]);
    expect(parsed.runtimeNextCursor).toBeNull();
    expect(parsed.completedTurns).toHaveLength(200);
    expect(parsed.completedTurns[0]?.startedAt).toBe(turn(100).startedAt);
    expect(parsed.completedTurns.at(-1)?.startedAt).toBe(turn(299).startedAt);
    expect(parsed.completedTurnsNextCursor).toBe(encodeCompletedTurnCursor(100));
    // Anchorless turns inside the tail are preserved.
    expect(parsed.completedTurns.some((entry) => entry.anchorItemId === null)).toBe(true);
  });

  it("delegates undeclared thread-history and thread-history-items byte-for-byte", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [item(0), item(1), item(2)]);
    dbReplaceThreadCompletedTurns("thread-1", [turn(0), turn(1)]);

    const legacySnapshot = await invoke(
      handleBoundedThreadHistory as unknown as (call: never) => Promise<void>,
      "http://host/api/threads/thread-1/history?runtimePage=1",
    );
    const expectedSnapshot = `${JSON.stringify(
      await buildThreadSnapshot(context(), "thread-1", { runtimePage: true }),
    )}\n`;
    expect(legacySnapshot.statusCode).toBe(200);
    expect(legacySnapshot.body).toBe(expectedSnapshot);

    const legacyItems = await invoke(
      handleBoundedThreadHistoryItems as unknown as (call: never) => Promise<void>,
      "http://host/api/threads/thread-1/history/items?limit=2",
    );
    const expectedItems = `${JSON.stringify(
      await buildThreadRuntimeItemsPage({ threadId: "thread-1", limit: 2 }),
    )}\n`;
    expect(legacyItems.statusCode).toBe(200);
    expect(legacyItems.body).toBe(expectedItems);

    await expect(
      invoke(
        handleBoundedThreadTurns as unknown as (call: never) => Promise<void>,
        "http://host/api/threads/thread-1/turns?limit=5",
      ),
    ).rejects.toMatchObject({ code: "invalid_reads_capability" });
  });

  it("pages only top-level conversation rows and stops before older tool-only rows", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      item(0, { type: "tool_call" }),
      item(1, { type: "user_message" }),
      item(2, { type: "tool_call" }),
      item(3, { type: "user_message", parentItemId: "item-002" }),
      item(4),
      item(5, { type: "tool_call" }),
      item(6, { type: "user_message" }),
      item(7, { type: "tool_call" }),
    ]);
    const handler = handleBoundedThreadConversation as unknown as (call: never) => Promise<void>;
    let first!: FakeResponse;
    const sql = await captureSqlAsync(async () => {
      first = await invoke(
        handler,
        "http://host/api/threads/thread-1/history/conversation?reads=bounded-v1&limit=2",
      );
    });
    expect(sql.some((statement) => statement.includes("SELECT DISTINCT parent_item_id"))).toBe(
      false,
    );
    const page = JSON.parse(first.body) as { items: { id: string }[]; nextCursor: number | null };
    expect(page.items.map((row) => row.id)).toEqual(["item-004", "item-006"]);
    expect(page.nextCursor).toBe(4);
    const older = await invoke(
      handler,
      `http://host/api/threads/thread-1/history/conversation?reads=bounded-v1&limit=2&beforePosition=${page.nextCursor}`,
    );
    const previous = JSON.parse(older.body) as typeof page;
    expect(previous.items.map((row) => row.id)).toEqual(["item-001"]);
    expect(previous.nextCursor).toBeNull();
    await expect(
      invoke(handler, "http://host/api/threads/thread-1/history/conversation?limit=1"),
    ).rejects.toMatchObject({ code: "invalid_reads_capability" });
  });

  it("keeps byte-cut conversation pages contiguous and refuses an oversized boundary row", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      item(0, { streams: { assistant_text: "a".repeat(60_000) } }),
      item(1, { type: "tool_call" }),
      item(2, { streams: { assistant_text: "b".repeat(60_000) } }),
      item(3, { streams: { assistant_text: "c".repeat(60_000) } }),
    ]);
    const handler = handleBoundedThreadConversation as unknown as (call: never) => Promise<void>;
    const pages: string[] = [];
    let before: number | null = null;
    for (let count = 0; count < 4; count += 1) {
      const cursor = before === null ? "" : `&beforePosition=${before}`;
      const response = await invoke(
        handler,
        `http://host/api/threads/thread-1/history/conversation?reads=bounded-v1&limit=3&maxBytes=100000${cursor}`,
      );
      expect(serializedWireByteLength(response.body)).toBeLessThanOrEqual(100_000);
      const page = JSON.parse(response.body) as {
        items: { id: string }[];
        nextCursor: number | null;
      };
      pages.push(...page.items.map((row) => row.id));
      before = page.nextCursor;
      if (before === null) break;
    }
    expect(pages).toEqual(["item-003", "item-002", "item-000"]);
    expect(before).toBeNull();
    const refused = await invoke(
      handler,
      "http://host/api/threads/thread-1/history/conversation?reads=bounded-v1&limit=3&maxBytes=1000",
    );
    expect(refused.statusCode).toBe(422);
    expect(historyItemTooLargeBodySchema.parse(JSON.parse(refused.body)).readItem.id).toBe(
      "item-003",
    );
  });

  it("refuses a conversation read when the persistence fence is busy", async () => {
    const held = beginRuntimeFence("thread-1");
    expect((await flushRuntimeFence(held)).kind).toBe("committed");
    const queued = [beginRuntimeFence("thread-1"), beginRuntimeFence("thread-1")];
    try {
      await expect(
        invoke(
          handleBoundedThreadConversation as unknown as (call: never) => Promise<void>,
          "http://host/api/threads/thread-1/history/conversation?reads=bounded-v1&limit=1",
        ),
      ).rejects.toMatchObject({ code: "persistence_read_refused", status: 503 });
    } finally {
      releaseRuntimeFence(held);
      for (const token of queued) releaseRuntimeFence(token);
    }
  });

  it("walks items pages with a small client cap with no holes, duplicates, or run splits", async () => {
    const ids = Array.from({ length: 8 }, (_, index) => `item-${String(index).padStart(3, "0")}`);
    await dbReplaceThreadRuntimeItems(
      "thread-1",
      ids.map((id) => ({
        id,
        type: "assistant_message",
        state: "completed" as const,
        streams: { assistant_text: "x".repeat(60_000) },
      })),
    );
    const caps = negotiation("&maxBytes=500000").caps;
    const pages: string[][] = [];
    let cursor: number | undefined;
    for (let pageIndex = 0; pageIndex < 50; pageIndex += 1) {
      const body = await buildBoundedThreadHistoryItems(
        {
          threadId: "thread-1",
          limit: 500,
          ...(cursor !== undefined ? { beforePosition: cursor } : {}),
        },
        caps,
      );
      expect(serializedWireByteLength(body)).toBeLessThanOrEqual(caps.maxWireBytes);
      const parsed = JSON.parse(body) as { items: { id: string }[]; nextCursor: number | null };
      const pageIds = parsed.items.map((entry) => entry.id);
      // Ascending page order, and the cursor is the oldest included position.
      expect(pageIds).toEqual([...pageIds].sort());
      expect(parsed.nextCursor === null || parsed.nextCursor === ids.indexOf(pageIds[0]!)).toBe(
        true,
      );
      pages.push(pageIds);
      if (parsed.nextCursor === null) break;
      cursor = parsed.nextCursor;
    }
    const seen = pages.flat();
    expect([...seen].sort()).toEqual(ids);
    expect(new Set(seen).size).toBe(ids.length);
    // Pages continue strictly older: every row of the next page precedes the
    // previous page's oldest row.
    for (let index = 1; index < pages.length; index += 1) {
      const newestOfThisPage = ids.indexOf(pages[index]!.at(-1)!);
      const oldestOfPreviousPage = ids.indexOf(pages[index - 1]![0]!);
      expect(newestOfThisPage).toBeLessThan(oldestOfPreviousPage);
    }
  });

  it("keeps an entire timeline group run on one page when it fits the declared budget", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      item(0),
      ...Array.from({ length: 5 }, (_, index) => ({
        id: `group-${index}`,
        type: "command_execution",
        state: "completed" as const,
        streams: { command_output: "y".repeat(60_000) },
      })),
      item(9, { id: "tail" }),
    ]);
    const caps = negotiation("&maxBytes=500000").caps;
    const first = await buildBoundedThreadHistoryItems({ threadId: "thread-1", limit: 500 }, caps);
    const firstParsed = JSON.parse(first) as { items: { id: string }[]; nextCursor: number | null };
    expect(firstParsed.items.map((entry) => entry.id)).toEqual(["tail"]);

    const second = await buildBoundedThreadHistoryItems(
      {
        threadId: "thread-1",
        limit: 500,
        ...(firstParsed.nextCursor !== null ? { beforePosition: firstParsed.nextCursor } : {}),
      },
      caps,
    );
    const secondParsed = JSON.parse(second) as {
      items: { id: string }[];
      nextCursor: number | null;
    };
    // Exact projected packing keeps all five group rows together and fills
    // the remaining space with the older message.
    expect(secondParsed.items.map((entry) => entry.id)).toEqual([
      "item-000",
      "group-0",
      "group-1",
      "group-2",
      "group-3",
      "group-4",
    ]);
    expect(secondParsed.nextCursor).toBeNull();
  });

  it("refuses a host-cap-breaking stream before its payload is fetched", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      item(0),
      {
        id: "oversized",
        type: "assistant_message",
        state: "completed",
        streams: {},
      },
    ]);
    // Hostile stored state that bypasses the append-time retention trim: raw
    // control characters that JSON-escape to 6× their stored bytes, so the
    // stream bound alone exceeds the host wire cap. No payload text may be
    // selected into JS for this row.
    const sqlite = getSqlite();
    const insertChunk = sqlite.prepare(
      `INSERT INTO thread_runtime_item_stream_chunks (thread_id, item_id, stream, seq, chars, text)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    sqlite.transaction(() => {
      for (let seq = 0; seq < 6; seq += 1) {
        const text = "\u0001".repeat(1_000_000);
        insertChunk.run("thread-1", "oversized", "assistant_text", seq, text.length, text);
      }
    })();

    const sql = await captureSqlAsync(async () => {
      let failure: unknown;
      try {
        await buildBoundedThreadHistoryItems(
          { threadId: "thread-1", limit: 500 },
          negotiation().caps,
        );
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(HistoryItemTooLargeError);
      expect((failure as HistoryItemTooLargeError).body.readItem).toMatchObject({
        resource: "runtime_item",
        id: "oversized",
        measurement: "serialized-upper-bound",
      });
    });
    expect(sql.some((statement) => /payload, streams/u.test(statement))).toBe(false);
    // Selected-ID queries only measure stored head/tail bytes; the payload
    // fetch-by-key never ran.
    expect(
      sql
        .filter((statement) => statement.includes("item_id IN ("))
        .every(
          (statement) =>
            statement.includes("SUM(length(CAST(text AS BLOB)))") ||
            (statement.includes("AS metadataKeyBytes") &&
              statement.includes("SUM(length(b.data))")),
        ),
    ).toBe(true);

    const response = await invoke(
      handleBoundedThreadHistoryItems as unknown as (call: never) => Promise<void>,
      `http://host/api/threads/thread-1/history/items?reads=${CATALOG_READS_CAPABILITY}&limit=500`,
    );
    expect(response.statusCode).toBe(422);
    expect(historyItemTooLargeBodySchema.parse(JSON.parse(response.body)).readItem).toMatchObject({
      resource: "runtime_item",
      id: "oversized",
    });
  });

  it("fetches only the packed newest rows and never selects payload text for the rest", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [item(0), item(1)]);
    // The older row carries a large non-image payload that the soft cut must
    // exclude, so its text never crosses into JS.
    getSqlite()
      .prepare("UPDATE thread_runtime_items SET payload = ? WHERE thread_id = ? AND item_id = ?")
      .run(JSON.stringify({ blob: "q".repeat(1_000_000) }), "thread-1", "item-000");

    let pageIds: string[] = [];
    const sql = await captureSqlAsync(async () => {
      const body = await buildBoundedThreadHistoryItems(
        { threadId: "thread-1", limit: 500 },
        negotiation("&maxBytes=200000").caps,
      );
      pageIds = (JSON.parse(body) as { items: { id: string }[] }).items.map((entry) => entry.id);
    });
    expect(pageIds).toEqual(["item-001"]);
    const payloadSelects = sql.filter((statement) =>
      /SELECT item_id, type, state, payload, streams/u.test(statement),
    );
    expect(payloadSelects).toHaveLength(1);
    expect(payloadSelects[0]!.split("?").length - 1).toBe(2);
  });

  it("keeps a long run of small tool rows in the initial tail when it fits the soft target", async () => {
    // 300 rows serialize far below 1 MiB, but charging the 4 KiB hard-bound
    // envelope per row estimated the group above it and left only the reply.
    const toolRows = Array.from({ length: 300 }, (_, index) =>
      item(index + 1, { type: "command_execution", payload: { command: `step ${index}` } }),
    );
    await dbReplaceThreadRuntimeItems("thread-1", [
      item(0, { type: "user_message", payload: { content: [{ kind: "text", text: "Go" }] } }),
      ...toolRows,
      item(301, { streams: { assistant_text: "Done" } }),
    ]);

    const body = await buildBoundedThreadSnapshot(context(), "thread-1", negotiation());
    expect(serializedWireByteLength(body)).toBeLessThan(HISTORY_ITEMS_SOFT_PACK_WIRE_BYTES);
    const snapshot = boundedThreadSnapshotSchema.parse(JSON.parse(body));
    expect(snapshot.runtimeItems).toHaveLength(302);
    expect(snapshot.runtimeItems[0]!.id).toBe("item-000");
  });

  it("keeps the whole latest turn in the initial tail beyond the soft target", async () => {
    const bulk = "b".repeat(900_000);
    await dbReplaceThreadRuntimeItems("thread-1", [
      item(0, { type: "user_message", payload: { content: [{ kind: "text", text: "Old" }] } }),
      item(1, { streams: { assistant_text: "Old reply" } }),
      item(2, { type: "user_message", payload: { content: [{ kind: "text", text: "Latest" }] } }),
      ...[3, 4, 5].map((index) =>
        item(index, {
          type: "dynamic_tool_call",
          payload: { name: "Fetch", status: "success", result: bulk },
        }),
      ),
      item(6, { streams: { assistant_text: "Done" } }),
    ]);

    const body = await buildBoundedThreadSnapshot(context(), "thread-1", negotiation());
    expect(serializedWireByteLength(body)).toBeGreaterThan(HISTORY_ITEMS_SOFT_PACK_WIRE_BYTES);
    const snapshot = boundedThreadSnapshotSchema.parse(JSON.parse(body));
    expect(snapshot.runtimeItems.map((entry) => entry.id)).toEqual([
      "item-002",
      "item-003",
      "item-004",
      "item-005",
      "item-006",
    ]);
    expect(snapshot.runtimeNextCursor).not.toBeNull();
  });

  it("falls back to the soft cut when the latest turn exceeds the client's caps", async () => {
    const bulk = "b".repeat(900_000);
    await dbReplaceThreadRuntimeItems("thread-1", [
      item(0, { type: "user_message", payload: { content: [{ kind: "text", text: "Latest" }] } }),
      ...[1, 2, 3].map((index) =>
        item(index, {
          type: "dynamic_tool_call",
          payload: { name: "Fetch", status: "success", result: bulk },
        }),
      ),
      item(4, { streams: { assistant_text: "Done" } }),
    ]);

    let body = "";
    const sql = await captureSqlAsync(async () => {
      body = await buildBoundedThreadSnapshot(
        context(),
        "thread-1",
        negotiation("&maxBytes=2500000"),
      );
    });
    const snapshot = boundedThreadSnapshotSchema.parse(JSON.parse(body));
    expect(snapshot.runtimeItems.map((entry) => entry.id)).toEqual(["item-004"]);
    expect(snapshot.runtimeNextCursor).not.toBeNull();
    // The oversized turn is never materialized just to be trimmed away.
    const pageSelects = sql.filter((statement) =>
      /SELECT item_id, type, state, payload, streams[\s\S]*item_id IN \(/u.test(statement),
    );
    expect(pageSelects).toHaveLength(1);
    expect(pageSelects[0]!.split("?").length - 1).toBe(2);
  });

  it("keeps the soft cut for older pages", async () => {
    const bulk = "b".repeat(900_000);
    await dbReplaceThreadRuntimeItems("thread-1", [
      item(0, { type: "user_message", payload: { content: [{ kind: "text", text: "First" }] } }),
      ...[1, 2, 3].map((index) =>
        item(index, {
          type: "dynamic_tool_call",
          payload: { name: "Fetch", status: "success", result: bulk },
        }),
      ),
      item(4, { streams: { assistant_text: "First reply" } }),
      item(5, { type: "user_message", payload: { content: [{ kind: "text", text: "Second" }] } }),
      item(6, { streams: { assistant_text: "Second reply" } }),
    ]);

    const page = JSON.parse(
      await buildBoundedThreadHistoryItems(
        { threadId: "thread-1", limit: 500, beforePosition: 5 },
        negotiation().caps,
      ),
    ) as { items: { id: string }[]; nextCursor: number | null };
    expect(page.items.map((entry) => entry.id)).toEqual(["item-004"]);
    expect(page.nextCursor).not.toBeNull();
  });

  it("pages a long tool run at the soft target when its conservative bound exceeds the hard cap", async () => {
    const bulk = "b".repeat(600_000);
    await dbReplaceThreadRuntimeItems("thread-1", [
      item(0, { type: "user_message", payload: { content: [{ kind: "text", text: "Prompt" }] } }),
      ...Array.from({ length: 12 }, (_, offset) =>
        item(offset + 1, {
          type: "dynamic_tool_call",
          payload: { name: "Fetch", status: "success", result: bulk },
        }),
      ),
      item(13, { type: "user_message", payload: { content: [{ kind: "text", text: "Next" }] } }),
    ]);

    const page = JSON.parse(
      await buildBoundedThreadHistoryItems(
        { threadId: "thread-1", limit: 500, beforePosition: 13 },
        negotiation().caps,
      ),
    ) as { items: { id: string }[]; nextCursor: number | null };
    // 12 rows bound to ~43 MiB, yet each 600 KB row fits the 2 MiB soft target
    // three at a time; it must not degrade to one row per read.
    expect(page.items.map((entry) => entry.id)).toEqual(["item-010", "item-011", "item-012"]);
    expect(page.nextCursor).not.toBeNull();
  });

  describe("deferred file-change bodies", () => {
    const body = "n".repeat(80_000);
    const fileChangeRows = (count: number) => [
      item(0, { type: "user_message", payload: { content: [{ kind: "text", text: "Prompt" }] } }),
      ...Array.from({ length: count }, (_, offset) =>
        item(offset + 1, {
          type: "file_change",
          payload: {
            path: `src/file-${offset}.ts`,
            changeKind: "edit",
            diffSummary: { added: 2, removed: 1 },
            status: "completed",
            args: { old_str: body, new_str: body },
          },
        }),
      ),
      item(count + 1, {
        type: "user_message",
        payload: { content: [{ kind: "text", text: "Next" }] },
      }),
    ];
    const readOlder = async (defer: boolean) =>
      JSON.parse(
        await buildBoundedThreadHistoryItems(
          { threadId: "thread-1", limit: 500, beforePosition: 41 },
          negotiation("&projection=details-v1").caps,
          undefined,
          true,
          defer,
        ),
      ) as {
        items: {
          id: string;
          type: string;
          payload: Record<string, unknown>;
          detailsDeferred?: true;
        }[];
      };

    it("packs far more rows per read and flags each one", async () => {
      await dbReplaceThreadRuntimeItems("thread-1", fileChangeRows(40));
      const page = await readOlder(true);
      const complete = await readOlder(false);
      // ~160 KB rows pack about a dozen per 2 MiB soft-target page; deferred rows
      // pack the whole group plus its preceding prompt in one compact read.
      expect(page.items.length).toBeGreaterThan(2 * complete.items.length);
      const fileChanges = page.items.filter((entry) => entry.type === "file_change");
      expect(fileChanges).toHaveLength(40);
      expect(fileChanges.every((entry) => entry.detailsDeferred === true)).toBe(true);
      expect(Object.keys(fileChanges[0]!.payload).sort()).toEqual([
        "changeKind",
        "diffSummary",
        "path",
        "status",
      ]);
    });

    it("keeps complete rows for a read that does not ask for deferral", async () => {
      await dbReplaceThreadRuntimeItems("thread-1", fileChangeRows(40));
      const page = await readOlder(false);
      expect(page.items.length).toBeGreaterThan(0);
      for (const entry of page.items) {
        expect(entry.detailsDeferred).toBeUndefined();
        expect(entry.payload.args).toBeDefined();
      }
    });

    it("defers bodies on the tail snapshot a declared client sends first", async () => {
      await dbReplaceThreadRuntimeItems("thread-1", fileChangeRows(3));
      const deferredSnapshot = boundedThreadSnapshotSchema.parse(
        JSON.parse(
          await buildBoundedThreadSnapshot(
            context(),
            "thread-1",
            negotiation("&projection=details-v1&deferBodies=file_change"),
          ),
        ),
      );
      const fileChanges = deferredSnapshot.runtimeItems.filter(
        (entry) => entry.type === "file_change",
      );
      expect(fileChanges).toHaveLength(3);
      expect(fileChanges.every((entry) => entry.detailsDeferred === true)).toBe(true);

      const plainSnapshot = boundedThreadSnapshotSchema.parse(
        JSON.parse(
          await buildBoundedThreadSnapshot(
            context(),
            "thread-1",
            negotiation("&projection=details-v1"),
          ),
        ),
      );
      expect(
        plainSnapshot.runtimeItems.filter((entry) => entry.detailsDeferred === true),
      ).toHaveLength(0);
    });

    it("defers bodies through the history-items route and rejects an unknown value", async () => {
      await dbReplaceThreadRuntimeItems("thread-1", fileChangeRows(3));
      const base = `http://host/api/threads/thread-1/history/items?reads=${CATALOG_READS_CAPABILITY}&limit=500&beforePosition=4&projection=details-v1`;
      const response = await invoke(
        handleBoundedThreadHistoryItems as unknown as (call: never) => Promise<void>,
        `${base}&deferBodies=file_change`,
      );
      expect(response.statusCode).toBe(200);
      const page = JSON.parse(response.body) as {
        items: { type: string; detailsDeferred?: true }[];
      };
      const fileChanges = page.items.filter((entry) => entry.type === "file_change");
      expect(fileChanges).toHaveLength(3);
      expect(fileChanges.every((entry) => entry.detailsDeferred === true)).toBe(true);

      await expect(
        invoke(
          handleBoundedThreadHistoryItems as unknown as (call: never) => Promise<void>,
          `${base}&deferBodies=everything`,
        ),
      ).rejects.toMatchObject({ code: "invalid_history_defer_bodies" });
    });

    it("serves the complete row through the detail route", async () => {
      await dbReplaceThreadRuntimeItems("thread-1", fileChangeRows(3));
      const response = await invoke(
        handleHistoryItemDetails as unknown as (call: never) => Promise<void>,
        "http://host/api/threads/thread-1/history/items/item-001?notices=v1",
        { threadId: "thread-1", itemId: "item-001" },
      );
      expect(response.statusCode).toBe(200);
      const detail = JSON.parse(response.body) as {
        item: { detailsDeferred?: true; payload: { args: { old_str: string } } };
      };
      expect(detail.item.detailsDeferred).toBeUndefined();
      expect(detail.item.payload.args.old_str).toHaveLength(80_000);
    });

    it("packs an idle thread's large mixed-state file_change tail group with its prompt in one read", async () => {
      dbUpsertThread({ ...testThread(), status: "idle", attention: "none" }, 0);
      const largeFile = "m".repeat(950_000);
      const rows = [
        item(0, {
          type: "user_message",
          payload: { content: [{ kind: "text", text: "Earlier prompt" }] },
        }),
        item(1, {
          type: "assistant_message",
          streams: { assistant_text: "Earlier reply" },
        }),
        item(2, {
          type: "user_message",
          payload: { content: [{ kind: "text", text: "I mean this one" }] },
        }),
        // 12 ~1.9 MB file_change edits (mix of completed and unsettled updated/started
        // states) whose 6x conservative bound (~136 MiB) far exceeds the 32 MiB hard cap.
        ...Array.from({ length: 12 }, (_, offset) =>
          item(3 + offset, {
            type: "file_change",
            state: offset < 4 ? "completed" : offset === 6 ? "started" : "updated",
            payload: {
              path: `src/renderer/locales/loc-${offset}/messages.po`,
              changeKind: "edit",
              diffSummary: { added: 1, removed: 1 },
              status: "running",
              editOldText: largeFile,
              editNewText: largeFile,
            },
          }),
        ),
      ];
      await dbReplaceThreadRuntimeItems("thread-1", rows);

      const raw = await buildBoundedThreadSnapshot(
        context(),
        "thread-1",
        negotiation("&projection=details-v1&deferBodies=file_change"),
        { targetTimelineEntryCount: 20, historyCache: {} },
      );
      const snapshot = boundedThreadSnapshotSchema.parse(JSON.parse(raw));
      expect(snapshot.runtimeItems.map((entry) => entry.id)).toEqual(rows.map((row) => row.id));
      expect(snapshot.runtimeNextCursor).toBeNull();
      const fileChanges = snapshot.runtimeItems.filter((entry) => entry.type === "file_change");
      expect(fileChanges).toHaveLength(12);
      expect(fileChanges.every((entry) => entry.detailsDeferred === true)).toBe(true);
      expect(serializedWireByteLength(raw)).toBeLessThan(64 * 1024);
      expect(snapshot.historyCache?.revision).toMatch(/^hc2\./u);
    });

    it("keeps active-turn unsettled file_change rows complete while deferring prior turns", async () => {
      dbUpsertThread({ ...testThread(), status: "working", attention: "working" }, 0);
      const largeFile = "n".repeat(400_000);
      await dbReplaceThreadRuntimeItems("thread-1", [
        item(0, {
          type: "user_message",
          payload: { content: [{ kind: "text", text: "Prior prompt" }] },
        }),
        item(1, {
          type: "file_change",
          state: "updated",
          payload: {
            path: "src/prior.ts",
            changeKind: "edit",
            diffSummary: { added: 1, removed: 1 },
            status: "running",
            editOldText: largeFile,
            editNewText: largeFile,
          },
        }),
        item(2, {
          type: "user_message",
          payload: { content: [{ kind: "text", text: "Current prompt" }] },
        }),
        item(3, {
          type: "file_change",
          state: "updated",
          payload: {
            path: "src/live.ts",
            changeKind: "edit",
            diffSummary: { added: 2, removed: 0 },
            status: "running",
            editOldText: largeFile,
            editNewText: largeFile,
          },
        }),
      ]);

      const snapshot = boundedThreadSnapshotSchema.parse(
        JSON.parse(
          await buildBoundedThreadSnapshot(
            context(),
            "thread-1",
            negotiation("&projection=details-v1&deferBodies=file_change"),
            { targetTimelineEntryCount: 20 },
          ),
        ),
      );
      const prior = snapshot.runtimeItems.find((entry) => entry.id === "item-001");
      const live = snapshot.runtimeItems.find((entry) => entry.id === "item-003");
      expect(prior?.detailsDeferred).toBe(true);
      expect(live?.detailsDeferred).toBeUndefined();
      expect((live?.payload as Record<string, unknown> | undefined)?.editOldText).toBe(largeFile);

      // An older-items page strictly before the latest user_message also defers prior-turn unsettled rows.
      const older = JSON.parse(
        await buildBoundedThreadHistoryItems(
          { threadId: "thread-1", limit: 500, beforePosition: 2 },
          negotiation("&projection=details-v1&deferBodies=file_change").caps,
          undefined,
          true,
          true,
        ),
      ) as { items: { id: string; detailsDeferred?: true }[] };
      expect(older.items.find((entry) => entry.id === "item-001")?.detailsDeferred).toBe(true);
    });

    it("continues across phase-2 batches when deferrable file_change rows exceed a single batch raw cap", async () => {
      dbUpsertThread({ ...testThread(), status: "idle", attention: "none" }, 0);
      const largeFile = "p".repeat(1_050_000);
      // 18 × ~2.1 MB (~38 MB raw > 32 MiB single-batch cap, <= 64 MiB cumulative raw cap).
      const rows = [
        item(0, {
          type: "user_message",
          payload: { content: [{ kind: "text", text: "Prompt" }] },
        }),
        ...Array.from({ length: 18 }, (_, offset) =>
          item(1 + offset, {
            type: "file_change",
            state: "completed",
            payload: {
              path: `src/locale-${offset}.po`,
              changeKind: "edit",
              diffSummary: { added: 1, removed: 1 },
              status: "completed",
              editOldText: largeFile,
              editNewText: largeFile,
            },
          }),
        ),
      ];
      await dbReplaceThreadRuntimeItems("thread-1", rows);

      const raw = await buildBoundedThreadSnapshot(
        context(),
        "thread-1",
        negotiation("&projection=details-v1&deferBodies=file_change"),
        { targetTimelineEntryCount: 20 },
      );
      const snapshot = boundedThreadSnapshotSchema.parse(JSON.parse(raw));
      expect(snapshot.runtimeItems.map((entry) => entry.id)).toEqual(rows.map((row) => row.id));
      expect(snapshot.runtimeNextCursor).toBeNull();
      expect(serializedWireByteLength(raw)).toBeLessThan(64 * 1024);
    });

    it("keeps wire budget enforcement when deferrable-looking file_change rows lack diffSummary", async () => {
      dbUpsertThread({ ...testThread(), status: "idle", attention: "none" }, 0);
      const largeFile = "q".repeat(1_000_000);
      await dbReplaceThreadRuntimeItems("thread-1", [
        item(0, {
          type: "user_message",
          payload: { content: [{ kind: "text", text: "Prompt" }] },
        }),
        ...Array.from({ length: 6 }, (_, offset) =>
          item(1 + offset, {
            type: "file_change",
            state: "completed",
            payload: {
              path: `src/no-summary-${offset}.ts`,
              changeKind: "edit",
              status: "completed",
              editOldText: largeFile,
              editNewText: largeFile,
            },
          }),
        ),
      ]);

      const raw = await buildBoundedThreadSnapshot(
        context(),
        "thread-1",
        negotiation("&projection=details-v1&deferBodies=file_change"),
        { targetTimelineEntryCount: 20 },
      );
      const snapshot = boundedThreadSnapshotSchema.parse(JSON.parse(raw));
      // Without diffSummary, rows stay ~2 MB each, so the 8 MiB latest-turn wire
      // budget admits 3-4 rows instead of dumping all 12 MB on the wire.
      expect(snapshot.runtimeItems.length).toBeGreaterThanOrEqual(1);
      expect(snapshot.runtimeItems.length).toBeLessThan(6);
      expect(snapshot.runtimeNextCursor).not.toBeNull();
      expect(serializedWireByteLength(raw)).toBeLessThanOrEqual(8 * 1024 * 1024);
    });

    it("never validates a pre-upgrade hc1 cache revision as unchanged", async () => {
      dbUpsertThread({ ...testThread(), status: "idle", attention: "none" }, 0);
      await dbReplaceThreadRuntimeItems("thread-1", fileChangeRows(3));
      const fresh = boundedThreadSnapshotSchema.parse(
        JSON.parse(
          await buildBoundedThreadSnapshot(
            context(),
            "thread-1",
            negotiation("&projection=details-v1&deferBodies=file_change"),
            { historyCache: {} },
          ),
        ),
      );
      const currentRevision = fresh.historyCache!.revision;
      expect(currentRevision).toMatch(/^hc2\./u);
      const legacyHc1Revision = currentRevision.replace(/^hc2\./u, "hc1.");

      const revalidated = boundedThreadSnapshotSchema.parse(
        JSON.parse(
          await buildBoundedThreadSnapshot(
            context(),
            "thread-1",
            negotiation("&projection=details-v1&deferBodies=file_change"),
            { historyCache: { revision: legacyHc1Revision } },
          ),
        ),
      );
      expect(revalidated.historyCache?.unchanged).toBe(false);
      expect(revalidated.historyCache?.revision).toBe(currentRevision);
      expect(revalidated.runtimeItems.length).toBeGreaterThan(0);
    });
  });

  it("accepts a 2 MiB page-of-one above the soft target and refuses it exactly under a 1 MiB declaration", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      {
        id: "two-mib",
        type: "assistant_message",
        state: "completed",
        streams: { assistant_text: "w".repeat(2 * 1024 * 1024) },
      },
    ]);

    const accepted = await buildBoundedThreadHistoryItems(
      { threadId: "thread-1", limit: 500 },
      negotiation().caps,
    );
    const acceptedBytes = serializedWireByteLength(accepted);
    expect(acceptedBytes).toBeGreaterThan(HISTORY_ITEMS_SOFT_PACK_WIRE_BYTES);
    expect(acceptedBytes).toBeLessThanOrEqual(CATALOG_HOST_WIRE_MAX_BYTES);
    expect((JSON.parse(accepted) as { items: unknown[] }).items).toHaveLength(1);

    const strictCaps = negotiation("&maxBytes=1048576").caps;
    let failure: unknown;
    try {
      await buildBoundedThreadHistoryItems({ threadId: "thread-1", limit: 500 }, strictCaps);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(HistoryItemTooLargeError);
    const refusal = (failure as HistoryItemTooLargeError).body;
    expect(refusal.readItem.measurement).toBe("serialized-exact");
    expect(refusal.readItem.wireBytes).toBeGreaterThan(refusal.readItem.maxBytes);
    expect(historyItemTooLargeBodySchema.parse(refusal).readItem.wireBytesMeaning).toBe(
      "utf8-serialized",
    );
  });

  it("keeps the existing 4,000,000-character stream inside the negotiated hard caps", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      {
        id: "long-stream",
        type: "command_execution",
        state: "completed",
        streams: { command_output: "\u0001".repeat(4_000_000) },
      },
    ]);
    const body = await buildBoundedThreadHistoryItems(
      { threadId: "thread-1", limit: 500 },
      negotiation().caps,
    );
    const parsed = JSON.parse(body) as { items: { id: string }[] };
    expect(parsed.items.map((entry) => entry.id)).toEqual(["long-stream"]);
    expect(serializedWireByteLength(body)).toBeLessThanOrEqual(CATALOG_HOST_WIRE_MAX_BYTES);
    expect(serializedDecodeByteLength(body)).toBeLessThanOrEqual(CATALOG_HOST_DECODE_MAX_BYTES);
  }, 60_000);

  it("delivers turns ascending with an exact next cursor and typed cursor errors", async () => {
    dbReplaceThreadCompletedTurns(
      "thread-1",
      Array.from({ length: 300 }, (_, index) => turn(index, index % 2 === 0 ? null : `a-${index}`)),
    );
    const caps = negotiation().caps;

    const first = buildBoundedCompletedTurnPage({ threadId: "thread-1", limit: 100, caps });
    const firstParsed = JSON.parse(first) as {
      turns: { startedAt: string; anchorItemId: string | null }[];
      completedTurnsNextCursor: string | null;
    };
    expect(firstParsed.turns[0]?.startedAt).toBe(turn(200).startedAt);
    expect(firstParsed.turns.at(-1)?.startedAt).toBe(turn(299).startedAt);
    expect(firstParsed.completedTurnsNextCursor).toBe(encodeCompletedTurnCursor(200));

    const second = buildBoundedCompletedTurnPage({
      threadId: "thread-1",
      limit: 100,
      cursorIdx: 200,
      caps,
    });
    const secondParsed = JSON.parse(second) as {
      turns: { startedAt: string }[];
      completedTurnsNextCursor: string | null;
    };
    expect(secondParsed.turns[0]?.startedAt).toBe(turn(100).startedAt);
    expect(secondParsed.turns.at(-1)?.startedAt).toBe(turn(199).startedAt);
    expect(secondParsed.completedTurnsNextCursor).toBe(encodeCompletedTurnCursor(100));

    const last = buildBoundedCompletedTurnPage({
      threadId: "thread-1",
      limit: 100,
      cursorIdx: 100,
      caps,
    });
    const lastParsed = JSON.parse(last) as { turns: unknown[]; completedTurnsNextCursor: null };
    expect(lastParsed.turns).toHaveLength(100);
    expect(lastParsed.completedTurnsNextCursor).toBeNull();

    const response = await invoke(
      handleBoundedThreadTurns as unknown as (call: never) => Promise<void>,
      `http://host/api/threads/thread-1/turns?reads=${CATALOG_READS_CAPABILITY}&limit=10&cursor=tp1.abc`,
    ).catch((error: unknown) => error as RemoteHttpError);
    expect(response).toBeInstanceOf(RemoteHttpError);
    expect((response as RemoteHttpError).code).toBe("invalid_thread_cursor");
  });

  it("maps B1 typed persistence refusals to retryable 503s", () => {
    const busy = mapHistoryPersistenceRefusal(
      new RuntimePersistenceBusyError("thread-1", "fence", 250),
    ) as RemoteHttpError;
    expect(busy).toBeInstanceOf(RemoteHttpError);
    expect(busy.code).toBe("persistence_read_refused");
    expect(busy.status).toBe(503);
    expect(busy.retryAfterMs).toBe(250);
    expect(mapHistoryPersistenceRefusal(new Error("unrelated"))).toBeInstanceOf(Error);
  });
});
