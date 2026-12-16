import "@/host/db/nativeReads.testFixtures";
import {
  nativeBindingEnv,
  sqliteAvailable,
  testThread,
  removeReviewScopeFixtureSchema,
  removeCostSchemaForDowngrade,
  removeConversationSearchFixtureSchema,
} from "./runtimeItems.testFixtures";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, getSqlite, initDatabase } from "./connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "./migratedDatabase.testFixtures";
import { LATEST_SCHEMA_VERSION } from "./migrations";
import { dbDeleteThread, dbUpsertThread } from "./threadWrites.testFixtures";
import { dbUpsertProject } from "./projectWrites.testFixtures";
import { dbTruncateThreadRuntimeAfter } from "@/host/db/runtimeTruncation.testFixtures";
import {
  dbApplyThreadRuntimeEvents,
  dbFlushThreadRuntimeWrites,
  dbGetLatestThreadGoalItem,
  dbGetThreadConversationItemsPage,
  dbGetThreadPromptIndex,
  dbGetThreadRuntimeItems,
  dbGetThreadRuntimeItemsPage,
  dbReplaceThreadRuntimeItems,
} from "./runtimeItems";
import {
  dbGetThreadContextUsage,
  dbGetLatestThreadRuntimeAnchorItemId,
  dbReadThreadPromptIndex,
} from "./runtimeReferenceReads.testFixtures";
import { HEAD_CHARS, TAIL_CHARS } from "./runtimeStreamCap";
import { inlineVisualSearchText, splitInlineVisuals } from "@/shared/inlineVisuals";
import { readMcpAppResource, MCP_APP_MIME_TYPE } from "@/shared/mcpAppResources";

describe.skipIf(!sqliteAvailable)("runtimeItems incremental persistence", () => {
  let dir: string;

  let template: ClosedDatabaseTemplate;

  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });

  beforeEach(() => {
    if (nativeBindingEnv) {
      process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    }
    dir = mkdtempSync(join(tmpdir(), "poracode-runtime-db-test-"));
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
  });

  it("reopens native/HTML source and MCP resources under their original item IDs without a new schema", async () => {
    const html = '<input id="amount" value="42"><script>window.ready=true</script>';
    const text = `Compare plans\n\`\`\`poracode-html-v1 Savings calculator\n${html}\n\`\`\``;
    const nativeSource = '{"blocks":[{"type":"outputs","items":[{"label":"Total","value":42}]}]}';
    const nativeText = `Result\n\`\`\`poracode-visual-v1 Native total\n${nativeSource}\n\`\`\``;
    const result = {
      content: [
        {
          type: "resource",
          resource: { uri: "ui://fixture/chart", mimeType: MCP_APP_MIME_TYPE, text: html },
        },
      ],
      structuredContent: { value: 42 },
      _meta: { selected: "north" },
    };
    await dbReplaceThreadRuntimeItems("thread-1", [
      {
        id: "legacy",
        type: "assistant_message",
        state: "completed",
        streams: { assistant_text: "Existing reply" },
      },
      {
        id: "visual-message",
        type: "assistant_message",
        state: "completed",
        streams: { assistant_text: text },
      },
      {
        id: "visual-tool",
        type: "mcp_tool_call",
        state: "completed",
        streams: {},
        payload: { name: "chart", title: "Revenue chart", status: "success", result },
      },
      {
        id: "native-message",
        type: "assistant_message",
        state: "completed",
        streams: { assistant_text: nativeText },
        payload: { content: [{ kind: "text", text: nativeText }] },
      },
    ]);
    await dbFlushThreadRuntimeWrites("thread-1");
    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));
    const items = await dbGetThreadRuntimeItems("thread-1");
    expect(items.map((item) => item.id)).toEqual([
      "legacy",
      "visual-message",
      "visual-tool",
      "native-message",
    ]);
    expect(items[0]?.streams.assistant_text).toBe("Existing reply");
    expect(items[1]?.streams.assistant_text).toBe(text);
    expect(splitInlineVisuals(items[1]!.streams.assistant_text!)[1]).toMatchObject({
      html: `${html}\n`,
      complete: true,
    });
    expect(inlineVisualSearchText(items[1]!.streams.assistant_text!)).toBe(
      "Compare plans\n\nSavings calculator\n",
    );
    expect(readMcpAppResource((items[2]!.payload as { result: unknown }).result)?.text).toBe(html);
    expect(items[2]?.payload).toEqual({
      name: "chart",
      title: "Revenue chart",
      status: "success",
      result,
    });
    expect(items[3]?.streams.assistant_text).toBe(nativeText);
    expect(items[3]?.payload).toEqual({ content: [{ kind: "text", text: nativeText }] });
    expect(splitInlineVisuals(items[3]!.streams.assistant_text!)[1]).toMatchObject({
      kind: "native",
      version: 1,
      title: "Native total",
      source: `${nativeSource}\n`,
      complete: true,
    });
    expect(inlineVisualSearchText(items[3]!.streams.assistant_text!)).toBe(
      "Result\n\nNative total\n",
    );
    expect(
      getSqlite().prepare("SELECT value FROM app_state WHERE key = 'schema_version'").get(),
    ).toEqual({ value: String(LATEST_SCHEMA_VERSION) });
  });

  it("replaces pre-snapshot chunked streams and preserves other streams", async () => {
    const threadId = "thread-1",
      itemId = "recovery";
    await dbReplaceThreadRuntimeItems(threadId, [
      {
        id: itemId,
        type: "assistant_message",
        state: "updated",
        streams: { assistant_text: "old".repeat(HEAD_CHARS), reasoning_text: "keep" },
      },
    ]);
    dbApplyThreadRuntimeEvents(threadId, [
      {
        type: "content.delta",
        threadId,
        itemId,
        stream: "assistant_text",
        delta: "correct",
        replace: true,
      },
      { type: "content.delta", threadId, itemId, stream: "assistant_text", delta: " tail" },
    ]);
    expect((await dbGetThreadRuntimeItems(threadId))[0]?.streams).toEqual({
      assistant_text: "correct tail",
      reasoning_text: "keep",
    });
    dbApplyThreadRuntimeEvents(threadId, [
      {
        type: "content.delta",
        threadId,
        itemId,
        stream: "assistant_text",
        delta: "",
        replace: true,
      },
    ]);
    expect((await dbGetThreadRuntimeItems(threadId))[0]?.streams.assistant_text).toBe("");
  });

  it("applies streamed item and context updates without replacing the transcript", async () => {
    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "assistant-1",
        itemType: "assistant_message",
        payload: { model: "gpt-5" },
      },
      {
        type: "content.delta",
        threadId: "thread-1",
        itemId: "assistant-1",
        stream: "assistant_text",
        delta: "hello ",
      },
      {
        type: "content.delta",
        threadId: "thread-1",
        itemId: "assistant-1",
        stream: "assistant_text",
        delta: "world",
      },
      {
        type: "item.updated",
        threadId: "thread-1",
        itemId: "assistant-1",
        payload: { finishReason: "stop" },
      },
      {
        type: "item.completed",
        threadId: "thread-1",
        itemId: "assistant-1",
      },
      {
        type: "context.updated",
        threadId: "thread-1",
        usage: { usedTokens: 125, maxTokens: 1000 },
      },
    ]);

    expect(await dbGetThreadRuntimeItems("thread-1")).toEqual([
      {
        id: "assistant-1",
        type: "assistant_message",
        state: "completed",
        payload: { model: "gpt-5", finishReason: "stop" },
        streams: { assistant_text: "hello world" },
      },
    ]);
    expect(dbGetThreadContextUsage("thread-1")).toEqual({
      usedTokens: 125,
      maxTokens: 1000,
    });
  });

  it("deduplicates repeated item starts and removes empty completed reasoning", async () => {
    const start = {
      type: "item.started" as const,
      threadId: "thread-1",
      itemId: "reasoning-1",
      itemType: "reasoning" as const,
    };
    dbApplyThreadRuntimeEvents("thread-1", [start, start]);
    expect(await dbGetThreadRuntimeItems("thread-1")).toHaveLength(1);

    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "item.completed",
        threadId: "thread-1",
        itemId: "reasoning-1",
      },
    ]);
    expect(await dbGetThreadRuntimeItems("thread-1")).toEqual([]);
  });

  it("prunes only trailing top-level reasoning after an interrupted turn", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      { id: "reasoning-before", type: "reasoning", state: "completed", streams: {} },
      { id: "assistant-1", type: "assistant_message", state: "completed", streams: {} },
      { id: "reasoning-after", type: "reasoning", state: "completed", streams: {} },
      { id: "plan-1", type: "plan", state: "completed", streams: {} },
      { id: "error-1", type: "error", state: "completed", streams: {} },
      {
        id: "child-reasoning",
        type: "reasoning",
        state: "completed",
        streams: {},
        parentItemId: "tool-1",
      },
    ]);

    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "turn.completed",
        threadId: "thread-1",
        turnId: "turn-1",
        state: "interrupted",
      },
    ]);

    expect((await dbGetThreadRuntimeItems("thread-1")).map((item) => item.id)).toEqual([
      "reasoning-before",
      "assistant-1",
      "plan-1",
      "error-1",
      "child-reasoning",
    ]);
  });

  it("persists an open request so a snapshot can recover it, then retires it on resolve", async () => {
    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "request.opened",
        threadId: "thread-1",
        requestId: "req-1",
        requestType: "tool_user_input",
        payload: { summary: "Which framework?", multiSelect: false },
      },
    ]);

    const openRequest = {
      id: "pending_request:req-1",
      type: "pending_request",
      state: "started",
      payload: {
        requestId: "req-1",
        requestType: "tool_user_input",
        payload: { summary: "Which framework?", multiSelect: false },
      },
      streams: {},
    };
    expect(await dbGetThreadRuntimeItems("thread-1")).toEqual([openRequest]);

    // The narrow PWA uses this page to recover the open request and its payload.
    const page = await dbGetThreadRuntimeItemsPage("thread-1", undefined, 500, 40);
    expect(page.items).toEqual([openRequest]);

    // Resolving the request retires the item so it is no longer recoverable.
    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "request.resolved",
        threadId: "thread-1",
        requestId: "req-1",
        outcome: "answered",
      },
    ]);
    expect((await dbGetThreadRuntimeItems("thread-1"))[0]?.state).toBe("completed");
  });

  it("does not count request items toward the narrow PWA timeline target", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      {
        id: "assistant-0",
        type: "assistant_message",
        state: "completed",
        streams: { assistant_text: "Earlier answer" },
      },
      ...Array.from({ length: 45 }, (_, index) => ({
        id: `pending_request:completed-${index}`,
        type: "pending_request",
        state: "completed" as const,
        payload: {
          requestId: `completed-${index}`,
          requestType: "tool_user_input",
          payload: { summary: "Answered question" },
        },
        streams: {},
      })),
      {
        id: "assistant-1",
        type: "assistant_message",
        state: "completed",
        streams: { assistant_text: "Latest answer" },
      },
      {
        id: "pending_request:active",
        type: "pending_request",
        state: "started",
        payload: {
          requestId: "active",
          requestType: "tool_user_input",
          payload: { summary: "Current question" },
        },
        streams: {},
      },
    ]);

    const page = await dbGetThreadRuntimeItemsPage("thread-1", undefined, 500, 40);
    expect(
      page.items.filter((item) => item.type === "assistant_message").map((item) => item.id),
    ).toEqual(["assistant-0", "assistant-1"]);
    expect(page.items.map((item) => item.id)).toContain("pending_request:active");
  });

  it("does not use a hidden request item as a completed-turn anchor", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      {
        id: "assistant-1",
        type: "assistant_message",
        state: "completed",
        streams: { assistant_text: "Visible answer" },
      },
      {
        id: "pending_request:req-1",
        type: "pending_request",
        state: "completed",
        payload: {
          requestId: "req-1",
          requestType: "tool_user_input",
          payload: { summary: "Interrupted question" },
        },
        streams: {},
      },
    ]);

    expect(dbGetLatestThreadRuntimeAnchorItemId("thread-1")).toBe("assistant-1");
  });

  it("persists a provider handoff divider and keeps it out of the turn anchor", async () => {
    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "assistant-1",
        itemType: "assistant_message",
        payload: { content: [{ kind: "text", text: "Answer from the first provider" }] },
      },
      { type: "item.completed", threadId: "thread-1", itemId: "assistant-1" },
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "handoff-1",
        itemType: "provider_handoff",
        payload: {
          fromAgentKind: "claude",
          toAgentKind: "copilot",
          at: "2026-08-29T00:00:00.000Z",
        },
      },
      { type: "item.completed", threadId: "thread-1", itemId: "handoff-1" },
    ]);

    const items = await dbGetThreadRuntimeItems("thread-1");
    expect(items.map((item) => item.type)).toEqual(["assistant_message", "provider_handoff"]);
    expect(items.at(-1)?.payload).toMatchObject({
      fromAgentKind: "claude",
      toAgentKind: "copilot",
    });
    // The divider records no work, so a completed turn must still hang off the
    // assistant row that produced it.
    expect(dbGetLatestThreadRuntimeAnchorItemId("thread-1")).toBe("assistant-1");
  });

  it("persists a model switch divider and keeps it out of the turn anchor", async () => {
    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "assistant-1",
        itemType: "assistant_message",
        payload: { content: [{ kind: "text", text: "Answer from the first model" }] },
      },
      { type: "item.completed", threadId: "thread-1", itemId: "assistant-1" },
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "switch-1",
        itemType: "model_switch",
        payload: {
          fromModel: "model-a",
          toModel: "model-b",
          at: "2026-08-29T00:00:00.000Z",
        },
      },
      { type: "item.completed", threadId: "thread-1", itemId: "switch-1" },
    ]);

    const items = await dbGetThreadRuntimeItems("thread-1");
    expect(items.map((item) => item.type)).toEqual(["assistant_message", "model_switch"]);
    expect(items.at(-1)?.payload).toMatchObject({ fromModel: "model-a", toModel: "model-b" });
    expect(dbGetLatestThreadRuntimeAnchorItemId("thread-1")).toBe("assistant-1");
  });

  it("does not use a goal item as a completed-turn anchor", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      {
        id: "assistant-1",
        type: "assistant_message",
        state: "completed",
        streams: { assistant_text: "Visible answer" },
      },
      {
        id: "goal-1",
        type: "goal",
        state: "completed",
        payload: { entries: [{ id: "1", title: "Ship it", status: "completed" }] },
        streams: {},
      },
    ]);

    expect(dbGetLatestThreadRuntimeAnchorItemId("thread-1")).toBe("assistant-1");
  });

  it("retires a still-open request item when the turn completes", async () => {
    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "request.opened",
        threadId: "thread-1",
        requestId: "req-2",
        requestType: "command_execution_approval",
        payload: { summary: "Run the command?" },
      },
    ]);
    expect((await dbGetThreadRuntimeItems("thread-1"))[0]?.state).toBe("started");

    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "turn.completed",
        threadId: "thread-1",
        turnId: "turn-1",
        state: "interrupted",
      },
    ]);
    expect((await dbGetThreadRuntimeItems("thread-1"))[0]?.state).toBe("completed");
  });

  it("pages backward from the transcript tail and truncates by item position", async () => {
    dbApplyThreadRuntimeEvents(
      "thread-1",
      Array.from({ length: 250 }, (_, index) => ({
        type: "item.started" as const,
        threadId: "thread-1",
        itemId: `item-${index}`,
        itemType: "assistant_message" as const,
      })),
    );

    const tail = await dbGetThreadRuntimeItemsPage("thread-1", undefined, 200);
    expect(tail.items[0]?.id).toBe("item-50");
    expect(tail.items.at(-1)?.id).toBe("item-249");
    expect(tail.nextCursor).toBe(50);

    const older = await dbGetThreadRuntimeItemsPage("thread-1", tail.nextCursor ?? undefined, 200);
    expect(older.items).toHaveLength(50);
    expect(older.items[0]?.id).toBe("item-0");
    expect(older.nextCursor).toBeNull();

    dbTruncateThreadRuntimeAfter("thread-1", "item-124");
    expect(await dbGetThreadRuntimeItems("thread-1")).toHaveLength(125);
    expect((await dbGetThreadRuntimeItems("thread-1")).at(-1)?.id).toBe("item-124");
  });

  it("pages exact user and assistant messages without tool activity consuming the limit", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      { id: "user-0", type: "user_message", state: "completed", streams: {} },
      { id: "tool-0", type: "tool_call", state: "completed", streams: { output: "tool" } },
      {
        id: "assistant-0",
        type: "assistant_message",
        state: "completed",
        streams: { text: "first" },
      },
      { id: "reasoning-0", type: "reasoning", state: "completed", streams: {} },
      {
        id: "assistant-child",
        type: "assistant_message",
        state: "completed",
        streams: { text: "subagent detail" },
        parentItemId: "tool-0",
      },
      { id: "user-1", type: "user_message", state: "completed", streams: {} },
      {
        id: "assistant-1",
        type: "assistant_message",
        state: "completed",
        streams: { text: "second" },
      },
    ]);

    const latest = await dbGetThreadConversationItemsPage("thread-1", undefined, 2);
    expect(latest.items.map((item) => item.id)).toEqual(["user-1", "assistant-1"]);
    expect(latest.nextCursor).not.toBeNull();

    const older = await dbGetThreadConversationItemsPage(
      "thread-1",
      latest.nextCursor ?? undefined,
      2,
    );
    expect(older.items.map((item) => item.id)).toEqual(["user-0", "assistant-0"]);
    expect(older.nextCursor).toBeNull();
  });

  it("keeps a groupable run intact when a page boundary lands inside it", async () => {
    await dbReplaceThreadRuntimeItems(
      "thread-1",
      Array.from({ length: 250 }, (_, index) => ({
        id: `item-${index}`,
        type:
          index === 50
            ? "assistant_message"
            : index >= 30 && index <= 69
              ? index % 2 === 0
                ? "tool_call"
                : "reasoning"
              : "assistant_message",
        state: "completed" as const,
        streams: {},
        ...(index === 50 ? { parentItemId: "tool-parent" } : {}),
      })),
    );

    const tail = await dbGetThreadRuntimeItemsPage("thread-1", undefined, 200);
    expect(tail.items).toHaveLength(220);
    expect(tail.items[0]?.id).toBe("item-30");
    expect(tail.items.at(-1)?.id).toBe("item-249");
    expect(tail.nextCursor).toBe(30);

    const older = await dbGetThreadRuntimeItemsPage("thread-1", tail.nextCursor ?? undefined, 200);
    expect(older.items).toHaveLength(30);
    expect(older.items[0]?.id).toBe("item-0");
    expect(older.items.at(-1)?.id).toBe("item-29");
    expect(older.nextCursor).toBeNull();
  });

  it("fills one page by projected timeline entries across dense tool runs", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      { id: "assistant-0", type: "assistant_message", state: "completed", streams: {} },
      ...Array.from({ length: 30 }, (_, index) => ({
        id: `group-a-${index}`,
        type: "command_execution" as const,
        state: "completed" as const,
        streams: {},
      })),
      { id: "assistant-1", type: "assistant_message", state: "completed", streams: {} },
      ...Array.from({ length: 30 }, (_, index) => ({
        id: `group-b-${index}`,
        type: "command_execution" as const,
        state: "completed" as const,
        streams: {},
      })),
      { id: "assistant-2", type: "assistant_message", state: "completed", streams: {} },
      ...Array.from({ length: 30 }, (_, index) => ({
        id: `group-c-${index}`,
        type: "command_execution" as const,
        state: "completed" as const,
        streams: {},
      })),
      { id: "assistant-3", type: "assistant_message", state: "completed", streams: {} },
    ]);

    const page = await dbGetThreadRuntimeItemsPage("thread-1", undefined, 10, 4);
    expect(page.items).toHaveLength(62);
    expect(page.items[0]?.id).toBe("group-b-0");
    expect(page.items.at(-1)?.id).toBe("assistant-3");
    expect(page.nextCursor).toBe(32);
  });

  it("returns exact 40-row timeline pages instead of the full raw scan batch", async () => {
    await dbReplaceThreadRuntimeItems(
      "thread-1",
      Array.from({ length: 90 }, (_, index) => ({
        id: `assistant-${index}`,
        type: "assistant_message" as const,
        state: "completed" as const,
        streams: {},
      })),
    );

    const tail = await dbGetThreadRuntimeItemsPage("thread-1", undefined, 500, 40);
    expect(tail.items).toHaveLength(40);
    expect(tail.items[0]?.id).toBe("assistant-50");
    expect(tail.items.at(-1)?.id).toBe("assistant-89");
    expect(tail.nextCursor).toBe(50);

    const older = await dbGetThreadRuntimeItemsPage(
      "thread-1",
      tail.nextCursor ?? undefined,
      500,
      40,
    );
    expect(older.items).toHaveLength(40);
    expect(older.items[0]?.id).toBe("assistant-10");
    expect(older.items.at(-1)?.id).toBe("assistant-49");
    expect(older.nextCursor).toBe(10);
  });

  it("counts subagent parents and inline images as standalone rendered rows", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      { id: "assistant-0", type: "assistant_message", state: "completed", streams: {} },
      { id: "command-0", type: "command_execution", state: "completed", streams: {} },
      { id: "command-1", type: "command_execution", state: "completed", streams: {} },
      {
        id: "subagent",
        type: "tool_call",
        state: "completed",
        payload: { name: "spawnAgent", isSubAgent: true },
        streams: {},
      },
      {
        id: "subagent-child",
        type: "assistant_message",
        state: "completed",
        streams: {},
        parentItemId: "subagent",
      },
      {
        id: "image",
        type: "image_view",
        state: "completed",
        payload: { name: "imageView", images: ["data:image/png;base64,iVBORw0KGgo="] },
        streams: {},
      },
      { id: "assistant-1", type: "assistant_message", state: "completed", streams: {} },
    ]);

    const page = await dbGetThreadRuntimeItemsPage("thread-1", undefined, 500, 4);
    expect(page.items.map((item) => item.id)).toEqual([
      "command-0",
      "command-1",
      "subagent",
      "subagent-child",
      "image",
      "assistant-1",
    ]);
    expect(page.nextCursor).toBe(1);
  });

  it("uses the parent lookup index when paging a thread", async () => {
    const plan = getSqlite()
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT DISTINCT parent_item_id
         FROM thread_runtime_items
         WHERE thread_id = ? AND parent_item_id IS NOT NULL`,
      )
      .all("thread-1") as Array<{ detail: string }>;

    expect(plan.map((row) => row.detail).join("\n")).toContain(
      "COVERING INDEX idx_runtime_items_thread_parent",
    );
  });

  it("adds the parent lookup index when upgrading schema v37", async () => {
    removeReviewScopeFixtureSchema(getSqlite());
    removeConversationSearchFixtureSchema(getSqlite());
    removeCostSchemaForDowngrade(getSqlite());
    getSqlite().exec(`
      DROP INDEX idx_runtime_items_thread_parent;
      UPDATE app_state SET value = '37' WHERE key = 'schema_version';
    `);

    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));

    const columns = getSqlite()
      .prepare("PRAGMA index_info(idx_runtime_items_thread_parent)")
      .all() as Array<{ name: string }>;
    const schemaVersion = getSqlite()
      .prepare("SELECT value FROM app_state WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(columns.map((column) => column.name)).toEqual(["thread_id", "parent_item_id"]);
    expect(schemaVersion.value).toBe(String(LATEST_SCHEMA_VERSION));
  });

  it("repairs a missing parent lookup column when upgrading a drifted schema v37", async () => {
    removeReviewScopeFixtureSchema(getSqlite());
    removeConversationSearchFixtureSchema(getSqlite());
    removeCostSchemaForDowngrade(getSqlite());
    getSqlite().exec(`
      DROP INDEX idx_runtime_items_thread_parent;
      ALTER TABLE thread_runtime_items DROP COLUMN parent_item_id;
      UPDATE app_state SET value = '37' WHERE key = 'schema_version';
    `);

    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));

    const columns = getSqlite()
      .prepare("PRAGMA index_info(idx_runtime_items_thread_parent)")
      .all() as Array<{ name: string }>;
    const schemaVersion = getSqlite()
      .prepare("SELECT value FROM app_state WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(columns.map((column) => column.name)).toEqual(["thread_id", "parent_item_id"]);
    expect(schemaVersion.value).toBe(String(LATEST_SCHEMA_VERSION));
  });

  it("repairs a missing parent lookup index at the current schema version", async () => {
    getSqlite().exec("DROP INDEX idx_runtime_items_thread_parent");

    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));

    const columns = getSqlite()
      .prepare("PRAGMA index_info(idx_runtime_items_thread_parent)")
      .all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toEqual(["thread_id", "parent_item_id"]);
  });

  it("repairs the parent lookup index from the prerelease Antigravity schema v40", async () => {
    removeReviewScopeFixtureSchema(getSqlite());
    removeConversationSearchFixtureSchema(getSqlite());
    removeCostSchemaForDowngrade(getSqlite());
    getSqlite().exec(`
      DROP INDEX idx_runtime_items_thread_parent;
      UPDATE app_state SET value = '40' WHERE key = 'schema_version';
    `);

    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));

    const columns = getSqlite()
      .prepare("PRAGMA index_info(idx_runtime_items_thread_parent)")
      .all() as Array<{ name: string }>;
    const schemaVersion = getSqlite()
      .prepare("SELECT value FROM app_state WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(columns.map((column) => column.name)).toEqual(["thread_id", "parent_item_id"]);
    expect(schemaVersion.value).toBe(String(LATEST_SCHEMA_VERSION));
  });

  it("clears pre-schema75 Antigravity prompt-consumption context snapshots while keeping valid limits and other providers", async () => {
    dbUpsertThread({ ...testThread(), id: "agy-with-limit", agentKind: "antigravity" }, 1);
    dbUpsertThread({ ...testThread(), id: "agy-without-limit", agentKind: "antigravity:work" }, 2);
    dbUpsertThread(
      { ...testThread(), id: "agy-legacy", agentKind: "acp-generic:antigravity-acp" },
      3,
    );
    dbUpsertThread({ ...testThread(), id: "agy-clean", agentKind: "antigravity" }, 4);
    dbUpsertThread({ ...testThread(), id: "codex-thread", agentKind: "codex" }, 5);

    dbApplyThreadRuntimeEvents("agy-with-limit", [
      {
        type: "context.updated",
        threadId: "agy-with-limit",
        usage: {
          usedTokens: 2_939_099,
          maxTokens: 1_000_000,
          breakdown: [
            { id: "input", label: "Input", tokens: 891_788 },
            { id: "output", label: "Output", tokens: 21_813 },
            { id: "reasoning", label: "Reasoning", tokens: 8_704 },
            { id: "cache-read", label: "Cache read", tokens: 2_016_794 },
          ],
        },
      },
    ]);
    dbApplyThreadRuntimeEvents("agy-without-limit", [
      {
        type: "context.updated",
        threadId: "agy-without-limit",
        usage: {
          usedTokens: 500_000,
          breakdown: [{ id: "input", label: "Input", tokens: 500_000 }],
        },
      },
    ]);
    dbApplyThreadRuntimeEvents("agy-legacy", [
      {
        type: "context.updated",
        threadId: "agy-legacy",
        usage: {
          usedTokens: 400_000,
          maxTokens: 1_000_000,
          breakdown: [{ id: "input", label: "Input", tokens: 400_000 }],
        },
      },
    ]);
    dbApplyThreadRuntimeEvents("agy-clean", [
      {
        type: "context.updated",
        threadId: "agy-clean",
        usage: { usedTokens: 195_000, maxTokens: 1_000_000 },
      },
    ]);
    dbApplyThreadRuntimeEvents("codex-thread", [
      {
        type: "context.updated",
        threadId: "codex-thread",
        usage: {
          usedTokens: 71_000,
          maxTokens: 200_000,
          breakdown: [{ id: "input", label: "Input", tokens: 71_000 }],
        },
      },
    ]);
    await dbFlushThreadRuntimeWrites();

    const readRevision = (threadId: string) =>
      (
        getSqlite()
          .prepare("SELECT revision FROM thread_history_revisions WHERE thread_id = ?")
          .get(threadId) as { revision: number } | undefined
      )?.revision;
    const revWithLimitBefore = readRevision("agy-with-limit")!;
    const revWithoutLimitBefore = readRevision("agy-without-limit")!;
    const revCleanBefore = readRevision("agy-clean")!;

    getSqlite().exec("UPDATE app_state SET value = '74' WHERE key = 'schema_version'");
    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));

    expect(dbGetThreadContextUsage("agy-with-limit")).toEqual({ maxTokens: 1_000_000 });
    expect(dbGetThreadContextUsage("agy-without-limit")).toBeNull();
    expect(dbGetThreadContextUsage("agy-legacy")).toEqual({ maxTokens: 1_000_000 });
    expect(dbGetThreadContextUsage("agy-clean")).toEqual({
      usedTokens: 195_000,
      maxTokens: 1_000_000,
    });
    expect(dbGetThreadContextUsage("codex-thread")).toEqual({
      usedTokens: 71_000,
      maxTokens: 200_000,
      breakdown: [{ id: "input", label: "Input", tokens: 71_000 }],
    });
    expect(readRevision("agy-with-limit")).toBeGreaterThan(revWithLimitBefore);
    expect(readRevision("agy-without-limit")).toBeGreaterThan(revWithoutLimitBefore);
    expect(readRevision("agy-clean")).toBe(revCleanBefore);
  });

  it.each([
    {
      surface: "",
      read: dbGetThreadRuntimeItems,
    },
    {
      surface: " on a page",
      read: async (threadId: string) =>
        (await dbGetThreadRuntimeItemsPage(threadId, undefined, 50, 40)).items,
    },
  ])(
    "keeps buffered stream writes readable$surface before the flush window elapses",
    async ({ read }) => {
      // Each reader must drain its own queue or hydration could serve a stale transcript.
      dbApplyThreadRuntimeEvents("thread-1", [
        {
          type: "item.started",
          threadId: "thread-1",
          itemId: "cmd-1",
          itemType: "command_execution",
          payload: { command: "pnpm test" },
        },
        {
          type: "content.delta",
          threadId: "thread-1",
          itemId: "cmd-1",
          stream: "command_output",
          delta: "line one ",
        },
      ]);
      dbApplyThreadRuntimeEvents("thread-1", [
        {
          type: "content.delta",
          threadId: "thread-1",
          itemId: "cmd-1",
          stream: "command_output",
          delta: "line two",
        },
        { type: "item.completed", threadId: "thread-1", itemId: "cmd-1" },
      ]);

      expect(await read("thread-1")).toEqual([
        {
          id: "cmd-1",
          type: "command_execution",
          state: "completed",
          payload: { command: "pnpm test" },
          streams: { command_output: "line one line two" },
        },
      ]);
    },
  );

  it("applies queued events in order across separate batches", async () => {
    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "msg-1",
        itemType: "assistant_message",
      },
      {
        type: "content.delta",
        threadId: "thread-1",
        itemId: "msg-1",
        stream: "assistant_text",
        delta: "a",
      },
    ]);
    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "content.delta",
        threadId: "thread-1",
        itemId: "msg-1",
        stream: "assistant_text",
        delta: "b",
      },
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "msg-2",
        itemType: "assistant_message",
      },
      {
        type: "content.delta",
        threadId: "thread-1",
        itemId: "msg-1",
        stream: "assistant_text",
        delta: "c",
      },
    ]);

    const items = await dbGetThreadRuntimeItems("thread-1");

    expect(items.map((item) => item.id)).toEqual(["msg-1", "msg-2"]);
    expect(items[0]!.streams.assistant_text).toBe("abc");
  });

  it("keeps a multi-megabyte stream whole while it fits the retained window", async () => {
    const megabyte = "y".repeat(1_000_000);
    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "cmd-1",
        itemType: "command_execution",
        payload: { command: "pnpm test" },
      },
    ]);
    for (let i = 0; i < 3; i += 1) {
      dbApplyThreadRuntimeEvents("thread-1", [
        {
          type: "content.delta",
          threadId: "thread-1",
          itemId: "cmd-1",
          stream: "command_output",
          delta: megabyte,
        },
      ]);
      await dbFlushThreadRuntimeWrites("thread-1");
    }

    const output = (await dbGetThreadRuntimeItems("thread-1"))[0]!.streams.command_output!;

    expect(output).toBe(megabyte.repeat(3));
    expect(output).not.toContain("poracode elided");
  });

  it("bounds a runaway command output while keeping its head and tail", async () => {
    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "cmd-1",
        itemType: "command_execution",
        payload: { command: "pnpm run dev" },
      },
      {
        type: "content.delta",
        threadId: "thread-1",
        itemId: "cmd-1",
        stream: "command_output",
        delta: "FIRST-LINE ",
      },
    ]);
    await dbFlushThreadRuntimeWrites("thread-1");
    for (let i = 0; i < 6; i += 1) {
      dbApplyThreadRuntimeEvents("thread-1", [
        {
          type: "content.delta",
          threadId: "thread-1",
          itemId: "cmd-1",
          stream: "command_output",
          delta: "x".repeat(1_000_000),
        },
      ]);
      await dbFlushThreadRuntimeWrites("thread-1");
    }
    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "content.delta",
        threadId: "thread-1",
        itemId: "cmd-1",
        stream: "command_output",
        delta: " LAST-LINE",
      },
    ]);

    const output = (await dbGetThreadRuntimeItems("thread-1"))[0]!.streams.command_output!;

    // Whole chunks are dropped, so the retained window can overshoot by at most
    // the newest chunk; it must never grow without bound.
    expect(output.length).toBeLessThanOrEqual(HEAD_CHARS + TAIL_CHARS + 600_000);
    expect(output.length).toBeGreaterThan(HEAD_CHARS + TAIL_CHARS - 600_000);
    expect(output.startsWith("FIRST-LINE ")).toBe(true);
    expect(output.endsWith(" LAST-LINE")).toBe(true);
    expect(output).toContain("poracode elided");
  });

  it("drops a completed reasoning item whose text only ever arrived as chunks", async () => {
    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "think-1",
        itemType: "reasoning",
      },
      {
        type: "content.delta",
        threadId: "thread-1",
        itemId: "think-1",
        stream: "reasoning_text",
        delta: "   ",
      },
      { type: "item.completed", threadId: "thread-1", itemId: "think-1" },
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "think-2",
        itemType: "reasoning",
      },
      {
        type: "content.delta",
        threadId: "thread-1",
        itemId: "think-2",
        stream: "reasoning_text",
        delta: "a real thought",
      },
      { type: "item.completed", threadId: "thread-1", itemId: "think-2" },
    ]);

    const items = await dbGetThreadRuntimeItems("thread-1");

    expect(items.map((item) => item.id)).toEqual(["think-2"]);
    expect(items[0]!.streams.reasoning_text).toBe("a real thought");
  });

  it("counts completed reasoning whose non-whitespace text is only in the chunk tail", async () => {
    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "think-tail",
        itemType: "reasoning",
      },
      {
        type: "content.delta",
        threadId: "thread-1",
        itemId: "think-tail",
        stream: "reasoning_text",
        delta: `${" ".repeat(HEAD_CHARS)}visible tail`,
      },
      { type: "item.completed", threadId: "thread-1", itemId: "think-tail" },
    ]);

    expect((await dbGetThreadRuntimeItemsPage("thread-1", undefined, 50, 40)).items).toHaveLength(
      1,
    );
  });

  it("removes the appended stream tail when the thread is deleted", async () => {
    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "cmd-1",
        itemType: "command_execution",
        payload: { command: "pnpm run dev" },
      },
      {
        type: "content.delta",
        threadId: "thread-1",
        itemId: "cmd-1",
        stream: "command_output",
        delta: "z".repeat(HEAD_CHARS + 50_000),
      },
    ]);
    await dbFlushThreadRuntimeWrites("thread-1");
    const chunkCount = () =>
      (
        getSqlite()
          .prepare("SELECT COUNT(*) AS n FROM thread_runtime_item_stream_chunks")
          .get() as { n: number }
      ).n;
    const stateCount = () =>
      (
        getSqlite().prepare("SELECT COUNT(*) AS n FROM thread_runtime_item_stream_state").get() as {
          n: number;
        }
      ).n;
    expect(chunkCount()).toBeGreaterThan(0);
    expect(stateCount()).toBeGreaterThan(0);

    dbDeleteThread("thread-1");

    expect(chunkCount()).toBe(0);
    expect(stateCount()).toBe(0);
  });

  it("does not resurrect queued writes for a transcript that was replaced", async () => {
    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "stale-1",
        itemType: "assistant_message",
      },
    ]);

    await dbReplaceThreadRuntimeItems("thread-1", [
      {
        id: "fresh-1",
        type: "assistant_message",
        state: "completed",
        streams: { assistant_text: "hi" },
      },
    ]);

    expect((await dbGetThreadRuntimeItems("thread-1")).map((item) => item.id)).toEqual(["fresh-1"]);
  });

  it("does not apply queued writes after a thread id is deleted and reused", async () => {
    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "stale-1",
        itemType: "assistant_message",
      },
    ]);

    dbDeleteThread("thread-1");
    dbUpsertThread(testThread(), 0);

    expect(await dbGetThreadRuntimeItems("thread-1")).toEqual([]);
  });

  it("returns the latest goal even when its position is before the tail window", async () => {
    await dbReplaceThreadRuntimeItems("thread-1", [
      {
        id: "goal-outside-tail",
        type: "goal",
        state: "updated",
        payload: { action: "set", objective: "outside-tail goal" },
        streams: {},
      },
      ...Array.from({ length: 90 }, (_, index) => ({
        id: `assistant-${index}`,
        type: "assistant_message" as const,
        state: "completed" as const,
        streams: {},
      })),
    ]);

    const tail = await dbGetThreadRuntimeItemsPage("thread-1", undefined, 500, 40);
    expect(tail.items.some((item) => item.id === "goal-outside-tail")).toBe(false);
    expect(tail.items.at(-1)?.id).toBe("assistant-89");

    expect((await dbGetLatestThreadGoalItem("thread-1"))?.id).toBe("goal-outside-tail");

    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "goal-new",
        itemType: "goal",
        payload: { action: "updated", objective: "new goal" },
      },
    ]);
    expect((await dbGetLatestThreadGoalItem("thread-1"))?.id).toBe("goal-new");
  });

  it("lists every top-level prompt in order with truncated preview text", async () => {
    const userMessage = (id: string, content: unknown[], parentItemId?: string) => ({
      id,
      type: "user_message" as const,
      state: "completed" as const,
      payload: { content },
      streams: {},
      ...(parentItemId ? { parentItemId } : {}),
    });
    await dbReplaceThreadRuntimeItems("thread-1", [
      userMessage("first", [{ kind: "text", text: "First question" }]),
      { id: "reply", type: "assistant_message", state: "completed", streams: {} },
      userMessage("with-image", [
        { kind: "image", name: "shot.png" },
        { kind: "text", text: "x".repeat(500) },
      ]),
      userMessage("sub-agent-prompt", [{ kind: "text", text: "child" }], "tool-1"),
      userMessage("image-only", [{ kind: "image", name: "only.png" }]),
    ]);

    const index = await dbGetThreadPromptIndex("thread-1");
    expect(index.truncated).toBe(false);
    expect(index.prompts.map((prompt) => prompt.itemId)).toEqual([
      "first",
      "with-image",
      "image-only",
    ]);
    expect(index.prompts[0]?.text).toBe("First question");
    expect(index.prompts[1]?.text).toBe("x".repeat(300));
    expect(index.prompts[2]?.text).toBe("");
    const positions = index.prompts.map((prompt) => prompt.position);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("mirrors the loaded preview for chip-led and attachment-only prompts", async () => {
    const userMessage = (id: string, content: unknown[]) => ({
      id,
      type: "user_message" as const,
      state: "completed" as const,
      payload: { content },
      streams: {},
    });
    await dbReplaceThreadRuntimeItems("thread-1", [
      userMessage("skill-led", [
        { kind: "skill", name: "finalize", invocation: "$finalize" },
        { kind: "text", text: " " },
      ]),
      userMessage("skill-and-text", [
        { kind: "skill", name: "finalize", invocation: "$finalize" },
        { kind: "text", text: " the release" },
      ]),
      userMessage("plugin-skill", [
        { kind: "skill", name: "x", invocation: "$x", pluginName: "plug" },
        { kind: "text", text: " now" },
      ]),
      userMessage("mentions", [
        { kind: "text", text: "see " },
        { kind: "thread", threadId: "t1", title: "Other work" },
        { kind: "mcp", name: "browser" },
        { kind: "file", path: "/src/a.ts", source: "mention" },
      ]),
      userMessage("diff-comment", [
        {
          kind: "diff_comment",
          path: "src/a.ts",
          lineNumber: 12,
          side: "new",
          staged: false,
          body: " Fix this ",
        },
      ]),
      userMessage("attachment-only", [{ kind: "image", name: "shot.png", source: "attachment" }]),
      userMessage("attachment-path-only", [
        { kind: "file", path: "/tmp/report.pdf", source: "attachment" },
      ]),
      userMessage("blank-text-attachment", [
        { kind: "text", text: " " },
        { kind: "image", name: "a.png", source: "attachment" },
      ]),
      userMessage("skill-long-text", [
        { kind: "skill", name: "finalize", invocation: "$finalize" },
        { kind: "text", text: "x".repeat(500) },
      ]),
      userMessage("nbsp-text-attachment", [
        { kind: "text", text: " " },
        { kind: "image", name: "ide.png", source: "attachment" },
      ]),
      userMessage("empty-name-then-named", [
        { kind: "image", name: "", path: "/tmp/a.png", source: "attachment" },
        { kind: "image", name: "b.png", source: "attachment" },
      ]),
      userMessage("empty-name-only", [
        { kind: "image", name: "", path: "/tmp/a.png", source: "attachment" },
      ]),
    ]);

    const index = await dbGetThreadPromptIndex("thread-1");
    expect(index.prompts.map((entry) => [entry.itemId, entry.text])).toEqual([
      ["skill-led", "$finalize "],
      ["skill-and-text", "$finalize the release"],
      ["plugin-skill", "@plug now"],
      ["mentions", "see @Other work@browser/src/a.ts"],
      ["diff-comment", "Review comment on src/a.ts:+12 (unstaged):\nFix this"],
      ["attachment-only", "shot.png"],
      ["attachment-path-only", "report.pdf"],
      ["blank-text-attachment", "a.png"],
      ["skill-long-text", `$finalize${"x".repeat(291)}`],
      ["nbsp-text-attachment", "ide.png"],
      ["empty-name-then-named", "b.png"],
      ["empty-name-only", ""],
    ]);
  });

  it("keeps the newest prompts in order and reports when older ones were left out", async () => {
    await dbReplaceThreadRuntimeItems(
      "thread-1",
      Array.from({ length: 5 }, (_, index) => ({
        id: `prompt-${index}`,
        type: "user_message" as const,
        state: "completed" as const,
        payload: { content: [{ kind: "text", text: `Prompt ${index}` }] },
        streams: {},
      })),
    );

    const index = dbReadThreadPromptIndex("thread-1", 3);
    expect(index.truncated).toBe(true);
    expect(index.prompts.map((prompt) => prompt.itemId)).toEqual([
      "prompt-2",
      "prompt-3",
      "prompt-4",
    ]);
    expect(dbReadThreadPromptIndex("thread-1", 5).truncated).toBe(false);
  });

  it("yields an empty preview, not a failed read, for content that is not an array of blocks", async () => {
    const prompt = (id: string, payload: unknown) => ({
      id,
      type: "user_message" as const,
      state: "completed" as const,
      payload,
      streams: {},
    });
    await dbReplaceThreadRuntimeItems("thread-1", [
      prompt("string-content", { content: "hello" }),
      prompt("string-blocks", { content: ["hello"] }),
      prompt("object-content", { content: { a: { kind: "text", text: "nested" } } }),
      prompt("null-content", { content: null }),
      prompt("second-block", {
        content: [
          { kind: "image", name: "a.png" },
          { kind: "text", text: "after the image" },
        ],
      }),
    ]);

    const index = await dbGetThreadPromptIndex("thread-1");
    expect(index.prompts.map((entry) => [entry.itemId, entry.text])).toEqual([
      ["string-content", ""],
      ["string-blocks", ""],
      ["object-content", ""],
      ["null-content", ""],
      ["second-block", "after the image"],
    ]);
  });

  it("leaves out prompts the app sent on the user's behalf and keeps rows without the mark", async () => {
    const prompt = (id: string, text: string, extra: Record<string, unknown> = {}) => ({
      id,
      type: "user_message" as const,
      state: "completed" as const,
      payload: { content: [{ kind: "text", text }], ...extra },
      streams: {},
    });
    await dbReplaceThreadRuntimeItems("thread-1", [
      prompt("typed", "Typed prompt"),
      prompt("automatic", "Continue where the previous provider left off.", { automatic: true }),
      prompt("marked-false", "Explicitly typed", { automatic: false }),
    ]);

    const index = await dbGetThreadPromptIndex("thread-1");
    expect(index.prompts.map((entry) => entry.itemId)).toEqual(["typed", "marked-false"]);
  });

  it("returns an empty index for a thread without prompts", async () => {
    expect(await dbGetThreadPromptIndex("thread-1")).toEqual({ prompts: [], truncated: false });
  });
});
