import { describe, expect, it } from "vitest";
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import {
  closeOpenTurnItems,
  createAcpMapperState,
  mapAcpGoalSlashCommand,
  mapAcpPermissionRequest,
  mapAcpSessionUpdate,
  PORACODE_ACP_GOAL_META_KEY,
  PORACODE_ACP_DETACHED_SUBAGENT_ACTIVITY_META_KEY,
  PORACODE_ACP_DETACHED_SUBAGENT_META_KEY,
  PORACODE_ACP_NEW_ASSISTANT_ITEM_META_KEY,
  PORACODE_ACP_PARENT_TOOL_CALL_ID_META_KEY,
  PORACODE_ACP_TOP_LEVEL_TOOL_CALL_META_KEY,
  sealOpenPlanItem,
} from "./canonicalMapping";
import { PORACODE_ACP_USAGE_BREAKDOWN_META_KEY } from "./canonicalMapping/usageMeta";

/**
 * Smoke tests for the generic ACP → canonical RuntimeEvent mapper.
 *
 * These cover the high-value translation paths exercised by every ACP-speaking
 * adapter (Copilot today; user-registered acp-generic instances and Zed's
 * codex-acp shim by extension).
 */

const TOOL_ITEM_ID = /^tool-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SUBAGENT_ITEM_ID =
  /^subagent-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function note(update: SessionNotification["update"]): SessionNotification {
  return { sessionId: "s1", update };
}

function startedItemId(events: ReturnType<typeof mapAcpSessionUpdate>, threadId: string): string {
  const started = events.find((event) => event.type === "item.started");
  expect(started).toMatchObject({ type: "item.started", threadId });
  if (!started || started.type !== "item.started") throw new Error("Expected item.started");
  expect(started.itemId).toMatch(/\S/u);
  return started.itemId;
}

function expectAssistantTextStart(
  events: ReturnType<typeof mapAcpSessionUpdate>,
  threadId: string,
  delta: string,
): string {
  const itemId = startedItemId(events, threadId);
  expect(itemId).toMatch(
    /^asst-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  expect(events).toEqual([
    { type: "item.started", threadId, itemId, itemType: "assistant_message" },
    { type: "content.delta", threadId, itemId, stream: "assistant_text", delta },
  ]);
  return itemId;
}

function completedItem(
  events: ReturnType<typeof mapAcpSessionUpdate>,
  threadId: string,
  itemId: string,
) {
  const completed = events.find((event) => event.type === "item.completed");
  expect(completed).toMatchObject({ type: "item.completed", threadId, itemId });
  if (!completed || completed.type !== "item.completed") throw new Error("Expected item.completed");
  return completed;
}

describe("mapAcpSessionUpdate", () => {
  it("keeps a successful file read containing an API failure in the tool result", () => {
    const state = createAcpMapperState("quota-example");
    mapAcpSessionUpdate(
      note({ sessionUpdate: "tool_call", toolCallId: "read", title: "Read file", kind: "read" }),
      state,
    );
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "read",
        status: "completed",
        rawOutput: "Error: 429 status code (no body)",
      }),
      state,
    );
    expect(events.map((event) => event.type)).toContain("item.completed");
    expect(events.map((event) => event.type)).not.toContain("error");
  });

  it("keeps video resources alongside command-resolved output without an explicit terminal reference", () => {
    const state = createAcpMapperState("video-command-thread");
    state.resolveTerminalOutputByCommand = () => "recording finished\n";
    const resource = {
      type: "resource_link",
      uri: "file:///tmp/demo.mp4",
      mimeType: "video/mp4",
      name: "Demo",
    };
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "record",
        title: "Record demo",
        kind: "execute",
        status: "completed",
        rawInput: { command: "record demo" },
        content: [{ type: "content", content: resource }],
      } as SessionNotification["update"]),
      state,
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        payload: expect.objectContaining({
          result: { content: [resource, { type: "text", text: "recording finished\n" }] },
        }),
      }),
    );
  });

  it.each(["tool_call", "tool_call_update"] as const)(
    "preserves array-valued video rawOutput on %s",
    (sessionUpdate) => {
      const state = createAcpMapperState("video-array-thread");
      if (sessionUpdate === "tool_call_update")
        mapAcpSessionUpdate(
          note({
            sessionUpdate: "tool_call",
            toolCallId: "record",
            title: "Record demo",
            kind: "other",
            status: "in_progress",
          }),
          state,
        );
      const resource = {
        type: "resource_link",
        uri: "file:///tmp/demo.mp4",
        mimeType: "video/mp4",
        name: "Demo",
      };
      const events = mapAcpSessionUpdate(
        note({
          sessionUpdate,
          toolCallId: "record",
          title: "Record demo",
          kind: "other",
          status: "completed",
          rawOutput: [resource],
        } as SessionNotification["update"]),
        state,
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          payload: expect.objectContaining({ result: { content: [resource] } }),
        }),
      );
    },
  );
  it.each(["tool_call", "tool_call_update"] as const)(
    "preserves terminal output alongside video resources on %s",
    (sessionUpdate) => {
      const state = createAcpMapperState("video-terminal-thread");
      state.resolveTerminalOutput = () => "recording finished\n";
      if (sessionUpdate === "tool_call_update")
        mapAcpSessionUpdate(
          note({
            sessionUpdate: "tool_call",
            toolCallId: "video",
            title: "Record video",
            kind: "execute",
            status: "in_progress",
          }),
          state,
        );
      const events = mapAcpSessionUpdate(
        note({
          sessionUpdate,
          toolCallId: "video",
          title: "Record video",
          kind: "execute",
          status: "completed",
          content: [
            { type: "terminal", terminalId: "recording-terminal" },
            {
              type: "content",
              content: {
                type: "resource_link",
                uri: "file:///tmp/demo.mp4",
                mimeType: "video/mp4",
                name: "Demo",
              },
            },
          ],
        } as SessionNotification["update"]),
        state,
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "item.completed",
          payload: expect.objectContaining({
            result: {
              content: [
                {
                  type: "resource_link",
                  uri: "file:///tmp/demo.mp4",
                  mimeType: "video/mp4",
                  name: "Demo",
                },
                { type: "text", text: "recording finished\n" },
              ],
            },
          }),
        }),
      );
    },
  );
  it("retains video resource URIs and MIME types in assistant file blocks", () => {
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "resource_link",
          uri: "file:///C:/clips/my%20demo.mp4",
          name: "Demo",
          mimeType: "video/mp4",
        },
      }),
      createAcpMapperState("video-thread"),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "item.updated",
        payload: {
          content: [
            {
              kind: "file",
              path: "file:///C:/clips/my%20demo.mp4",
              name: "Demo",
              mimeType: "video/mp4",
            },
          ],
        },
      }),
    );
  });

  it.each(["tool_call", "tool_call_update"] as const)(
    "preserves standard video resources on %s",
    (sessionUpdate) => {
      const state = createAcpMapperState("video-thread");
      if (sessionUpdate === "tool_call_update")
        mapAcpSessionUpdate(
          note({
            sessionUpdate: "tool_call",
            toolCallId: "video",
            title: "record_demo",
            kind: "other",
            status: "in_progress",
          }),
          state,
        );
      const resource = {
        type: "resource_link",
        uri: "file:///tmp/demo.webm",
        name: "Demo",
        mimeType: "video/webm",
      };
      const events = mapAcpSessionUpdate(
        note({
          sessionUpdate,
          toolCallId: "video",
          title: "record_demo",
          kind: "other",
          status: "completed",
          content: [{ type: "content", content: resource }],
        } as SessionNotification["update"]),
        state,
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          payload: expect.objectContaining({ status: "success", result: { content: [resource] } }),
        }),
      );
    },
  );

  it("preserves standard MCP App resources from both opening and terminal updates", () => {
    const content = [
      {
        type: "content",
        content: {
          type: "resource",
          resource: {
            uri: "ui://fixture/chart",
            mimeType: "text/html;profile=mcp-app",
            text: "<h1>Chart</h1>",
          },
        },
      },
    ];
    const state = createAcpMapperState("app-thread");
    for (const update of [
      {
        sessionUpdate: "tool_call",
        toolCallId: "app-call",
        title: "chart",
        kind: "other",
        status: "in_progress",
        content,
      },
      { sessionUpdate: "tool_call_update", toolCallId: "app-call", status: "completed", content },
    ]) {
      const events = mapAcpSessionUpdate(note(update as SessionNotification["update"]), state);
      expect(events).toContainEqual(
        expect.objectContaining({
          payload: expect.objectContaining({ result: { content: [content[0]!.content] } }),
        }),
      );
    }
  });

  it("preserves an MCP App rawOutput on an already completed opening notification", () => {
    const rawOutput = {
      content: [
        {
          type: "resource",
          resource: {
            uri: "ui://fixture/chart",
            mimeType: "text/html;profile=mcp-app",
            text: "<h1>Chart</h1>",
          },
        },
      ],
      structuredContent: { value: 42 },
      _meta: { selection: "region" },
    };
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "chart",
        title: "chart",
        kind: "other",
        status: "completed",
        rawOutput,
      } as SessionNotification["update"]),
      createAcpMapperState("app-raw-thread"),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        payload: expect.objectContaining({ result: rawOutput, status: "success" }),
      }),
    );
  });

  it.each(["tool_call", "tool_call_update"] as const)(
    "retains MCP structured data and metadata with separate resource content on %s",
    (sessionUpdate) => {
      const state = createAcpMapperState("app-data-thread");
      if (sessionUpdate === "tool_call_update") {
        mapAcpSessionUpdate(
          note({
            sessionUpdate: "tool_call",
            toolCallId: "chart",
            title: "chart",
            kind: "other",
            status: "in_progress",
          } as SessionNotification["update"]),
          state,
        );
      }
      const resource = {
        type: "resource",
        resource: {
          uri: "ui://fixture/chart",
          mimeType: "text/html;profile=mcp-app",
          text: "<h1>Chart</h1>",
        },
      };
      const rawOutput = {
        content: [{ type: "text", text: "Chart ready" }],
        structuredContent: { value: 42 },
        _meta: { selection: "region" },
      };
      const events = mapAcpSessionUpdate(
        note({
          sessionUpdate,
          toolCallId: "chart",
          title: "chart",
          kind: "other",
          status: "completed",
          content: [{ type: "content", content: resource }],
          rawOutput,
        } as SessionNotification["update"]),
        state,
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          payload: expect.objectContaining({
            result: { ...rawOutput, content: [...rawOutput.content, resource] },
          }),
        }),
      );
    },
  );

  it("closes only the current content owner at a declared message boundary", () => {
    const state = createAcpMapperState("boundary-thread");
    state.openAssistantItemId = "root-before";
    state.subAgentContentItems.set("child", { openAssistantItemId: "child-before" });
    const events = mapAcpSessionUpdate(
      {
        sessionId: "native",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "next message" },
          _meta: { [PORACODE_ACP_NEW_ASSISTANT_ITEM_META_KEY]: "owner" },
        },
      },
      state,
    );
    const assistant = events.slice(1);
    const itemId = expectAssistantTextStart(assistant, "boundary-thread", "next message");
    expect(events[0]).toEqual({
      type: "item.completed",
      threadId: "boundary-thread",
      itemId: "root-before",
    });
    expect(itemId).toBe(state.openAssistantItemId);
    expect(state.subAgentContentItems.get("child")?.openAssistantItemId).toBe("child-before");
  });

  it("maps provider-normalized ACP goal metadata independently from empty text boundaries", () => {
    const state = createAcpMapperState("t-goal");
    const set = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "" },
        _meta: {
          [PORACODE_ACP_GOAL_META_KEY]: {
            action: "set",
            objective: "Ship ACP goal support",
            status: "active",
            availableActions: ["pause", "clear"],
            timeUsedSeconds: 0,
            updatedAt: 1_784_627_753.997,
          },
        },
      } as SessionNotification["update"]),
      state,
    );
    expect(set).toEqual([
      expect.objectContaining({
        type: "item.started",
        itemType: "goal",
        payload: expect.objectContaining({
          action: "set",
          objective: "Ship ACP goal support",
          status: "active",
          availableActions: ["pause", "clear"],
        }),
      }),
      expect.objectContaining({ type: "item.completed" }),
    ]);
    expect(state.openAssistantItemId).toBeUndefined();
    const goalItemId = state.goalItemId;
    expect(goalItemId).toBeDefined();

    const checking = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "" },
        _meta: {
          [PORACODE_ACP_GOAL_META_KEY]: {
            action: "updated",
            objective: "Ship ACP goal support",
            status: "active",
            iterations: 2,
            lastReason: "One test remains",
          },
        },
      } as SessionNotification["update"]),
      state,
    );
    expect(checking).toEqual([
      expect.objectContaining({
        type: "item.updated",
        itemId: goalItemId,
        payload: expect.objectContaining({ iterations: 2, lastReason: "One test remains" }),
      }),
      expect.objectContaining({ type: "item.completed", itemId: goalItemId }),
    ]);

    const terminal = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "" },
        _meta: {
          [PORACODE_ACP_GOAL_META_KEY]: {
            action: "updated",
            objective: "Ship ACP goal support",
            status: "failed",
            lastReason: "The provider stopped the goal",
          },
        },
      } as SessionNotification["update"]),
      state,
    );
    expect(terminal[0]).toMatchObject({
      type: "item.updated",
      itemId: goalItemId,
      payload: { status: "failed" },
    });
    expect(state.goalItemId).toBeUndefined();
  });

  it("preserves an explicitly empty lastReason to clear a stale summary", () => {
    const state = createAcpMapperState("t-goal-reason");
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "" },
        _meta: {
          [PORACODE_ACP_GOAL_META_KEY]: {
            action: "set",
            objective: "Wait for input",
            status: "paused",
            lastReason: "Waiting for a file",
          },
        },
      } as SessionNotification["update"]),
      state,
    );

    const itemId = state.goalItemId!;
    const updated = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "" },
        _meta: {
          [PORACODE_ACP_GOAL_META_KEY]: {
            action: "updated",
            objective: "Wait for input",
            status: "paused",
            lastReason: "",
          },
        },
      } as SessionNotification["update"]),
      state,
    );

    expect(updated[0]).toMatchObject({
      type: "item.updated",
      itemId,
      payload: { lastReason: "" },
    });
  });

  it("clears an active canonical ACP goal item", () => {
    const state = createAcpMapperState("t-goal-clear");
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "" },
        _meta: {
          [PORACODE_ACP_GOAL_META_KEY]: {
            action: "set",
            objective: "Temporary goal",
            status: "active",
          },
        },
      } as SessionNotification["update"]),
      state,
    );
    const goalItemId = state.goalItemId;

    const cleared = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "" },
        _meta: {
          [PORACODE_ACP_GOAL_META_KEY]: {
            action: "cleared",
            objective: "Temporary goal",
          },
        },
      } as SessionNotification["update"]),
      state,
    );
    expect(cleared[0]).toMatchObject({
      type: "item.updated",
      itemId: goalItemId,
      payload: { action: "cleared" },
    });
    expect(state.goalItemId).toBeUndefined();
  });

  it("opens an assistant_message on first agent_message_chunk and streams deltas", () => {
    const state = createAcpMapperState("t-1");

    const first = mapAcpSessionUpdate(
      note({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } }),
      state,
    );
    const second = mapAcpSessionUpdate(
      note({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " world" } }),
      state,
    );

    const itemId = expectAssistantTextStart(first, "t-1", "Hello");
    expect(second).toEqual([
      { type: "content.delta", threadId: "t-1", itemId, stream: "assistant_text", delta: " world" },
    ]);
    expect(state.openAssistantItemId).toBe(itemId);
  });

  it("drops empty agent text chunks without opening or updating an assistant item", () => {
    const state = createAcpMapperState("t-empty-agent-chunk");

    expect(
      mapAcpSessionUpdate(
        note({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } }),
        state,
      ),
    ).toEqual([]);
    expect(state.openAssistantItemId).toBeUndefined();

    const started = mapAcpSessionUpdate(
      note({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } }),
      state,
    );
    const itemId = expectAssistantTextStart(started, "t-empty-agent-chunk", "answer");

    expect(
      mapAcpSessionUpdate(
        note({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } }),
        state,
      ),
    ).toEqual([]);
    expect(state.openAssistantItemId).toBe(itemId);
  });

  it("drops whitespace-only agent text chunks but keeps whitespace inside a streaming message", () => {
    const state = createAcpMapperState("t-blank-agent-chunk");

    // Factory Droid (DeepSeek models) emits "\n\n" as a post-tool-call stream
    // boundary; it must not open a blank assistant row.
    expect(
      mapAcpSessionUpdate(
        note({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n\n" } }),
        state,
      ),
    ).toEqual([]);
    expect(state.openAssistantItemId).toBeUndefined();

    const started = mapAcpSessionUpdate(
      note({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Line" } }),
      state,
    );
    const itemId = expectAssistantTextStart(started, "t-blank-agent-chunk", "Line");

    // Once a message is streaming, whitespace is real spacing.
    expect(
      mapAcpSessionUpdate(
        note({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n\n" } }),
        state,
      ),
    ).toEqual([
      {
        type: "content.delta",
        threadId: "t-blank-agent-chunk",
        itemId,
        stream: "assistant_text",
        delta: "\n\n",
      },
    ]);
    expect(state.openAssistantItemId).toBe(itemId);
  });

  it("maps Factory Droid API failures in agent_message_chunk to runtime errors", () => {
    const state = createAcpMapperState("t-droid-limit");
    const text =
      'Error: 402 {"detail":"Usage limit reached.","status":402,"title":"Payment Required","displayToUser":true}';
    const events = mapAcpSessionUpdate(
      note({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
      state,
    );
    expect(events).toEqual([
      { type: "error", threadId: "t-droid-limit", message: "Usage limit reached." },
    ]);
    expect(state.openAssistantItemId).toBeUndefined();
  });

  it("maps plain HTTP no-body agent errors to runtime errors", () => {
    const state = createAcpMapperState("t-droid-403");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Error: 403 status code (no body)" },
      }),
      state,
    );
    expect(events).toEqual([
      {
        type: "error",
        threadId: "t-droid-403",
        message:
          "Access denied (HTTP 403). Your Factory account may lack permission for this model or workspace.",
      },
    ]);
    expect(state.openAssistantItemId).toBeUndefined();
  });

  it("drops [MODE_UPDATE] agent text echoes — mode is chosen in the launcher, not chat", () => {
    // Gemini's ACP server emits `[MODE_UPDATE] <mode>` as a fresh
    // agent_message_chunk every time a session starts (or switches) into a
    // specific approval mode. The user already picked that mode in the
    // launcher UI; replaying it as a chat message on every turn is pure
    // noise, so the mapper must drop the chunk before opening an assistant
    // item.
    const state = createAcpMapperState("t-mode");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "[MODE_UPDATE] yolo" },
      }),
      state,
    );
    expect(events).toEqual([]);
    expect(state.openAssistantItemId).toBeUndefined();
  });

  it("drops user_message_chunk echoes — supervisor/renderer own the user_message item", () => {
    // Some ACP servers (Copilot) echo the user's prompt back as
    // `user_message_chunk` updates after we send `session/prompt`. The
    // supervisor (or the renderer's optimistic push) has already emitted the
    // user_message with a stable id, so surfacing the echo would duplicate
    // the message in the chat pane with a fresh, undeduppable id.
    const state = createAcpMapperState("t-echo");
    const events = mapAcpSessionUpdate(
      note({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "hi" } }),
      state,
    );
    expect(events).toEqual([]);
    expect(state.openUserItemId).toBeUndefined();
  });

  it("brackets reasoning items independently from assistant items", () => {
    const state = createAcpMapperState("t-2");

    const started = mapAcpSessionUpdate(
      note({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } }),
      state,
    );
    const switchToReasoning = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "thinking..." },
      }),
      state,
    );

    const assistantId = expectAssistantTextStart(started, "t-2", "answer");
    const reasoningId = startedItemId(switchToReasoning, "t-2");
    expect(reasoningId).toMatch(
      /^reason-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    expect(switchToReasoning).toEqual([
      { type: "item.completed", threadId: "t-2", itemId: assistantId },
      { type: "item.started", threadId: "t-2", itemId: reasoningId, itemType: "reasoning" },
      {
        type: "content.delta",
        threadId: "t-2",
        itemId: reasoningId,
        stream: "reasoning_text",
        delta: "thinking...",
      },
    ]);
    expect(state.openAssistantItemId).toBeUndefined();
    expect(state.openReasoningItemId).toBe(reasoningId);
  });

  it("starts a tool_call item, streams updates, and seals on terminal status", () => {
    const state = createAcpMapperState("t-3");

    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "shell exec",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "pnpm run test", cwd: "C:\\repo" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const itemId = startedItemId(started, "t-3");
    expect(itemId).toMatch(TOOL_ITEM_ID);
    expect(started).toMatchObject([
      {
        type: "item.started",
        threadId: "t-3",
        itemId,
        itemType: "command_execution",
        payload: {
          name: "shell exec",
          title: "shell exec",
          kind: "execute",
          status: "running",
          args: { command: "pnpm run test", cwd: "C:\\repo" },
          command: "pnpm run test",
          cwd: "C:\\repo",
        },
      },
    ]);

    const updated = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(updated).toMatchObject([
      { type: "item.updated", threadId: "t-3", itemId, payload: { status: "running" } },
    ]);

    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "completed",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(completed).toMatchObject([
      { type: "item.completed", threadId: "t-3", itemId, payload: { status: "success" } },
    ]);
    // Item map cleared so subsequent updates with the same id are ignored.
    expect(state.toolCallItems.has("tc-1")).toBe(false);
  });

  it("a running tool without command args", () => {
    const state = createAcpMapperState("t-placeholder");

    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tool-placeholder",
        title: "Running command",
        kind: "execute",
        status: "in_progress",
        rawInput: {},
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    expect(events).toEqual([
      {
        type: "item.started",
        threadId: "t-placeholder",
        itemId: expect.stringMatching(
          /^tool-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
        ),
        itemType: "command_execution",
        payload: {
          name: "Running command",
          args: {},
          status: "running",
          title: "Running command",
          kind: "execute",
          command: "Running command",
        },
      },
    ]);
  });

  it("suppresses AskUserQuestion tool rows that are presented as ACP reply forms", () => {
    const state = createAcpMapperState("t-question");

    const started = mapAcpSessionUpdate(
      {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-question",
          title: "AskUserQuestion: Ask user 1 question",
          kind: "other",
          status: "pending",
          rawInput: {
            questions: [
              {
                header: "Scope",
                question: "Which scope?",
                options: [{ label: "Focused", description: "Keep it focused." }],
              },
            ],
          },
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0],
      state,
    );

    expect(started).toEqual([]);
    expect(state.suppressedToolCallIds.has("tc-question")).toBe(true);

    const completed = mapAcpSessionUpdate(
      {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-question",
          status: "completed",
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0],
      state,
    );
    expect(completed).toEqual([]);
    expect(state.suppressedToolCallIds.has("tc-question")).toBe(false);
  });

  it("suppresses Factory droid's bare AskUser tool rows presented as reply forms", () => {
    const state = createAcpMapperState("t-question-droid");

    const started = mapAcpSessionUpdate(
      {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-question-droid",
          title: "AskUser",
          kind: "other",
          status: "pending",
          rawInput: {
            questionnaire: [
              "1. [question] Which features do you want to enable? (multi)",
              "[topic] Features",
              "[option] Auth handling",
              "[option] Login Page",
            ].join("\n"),
          },
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0],
      state,
    );

    expect(started).toEqual([]);
    expect(state.suppressedToolCallIds.has("tc-question-droid")).toBe(true);
  });

  it("omits `name` on a bare tool_call so the renderer defers the unnamed row", () => {
    const state = createAcpMapperState("t-bare");
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-bare",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(started[0]?.type).toBe("item.started");
    const payload = (started[0] as { payload: Record<string, unknown> }).payload;
    expect(payload).not.toHaveProperty("name");
  });

  it("keeps a kind-derived name when only `kind` is present on the initial event", () => {
    const state = createAcpMapperState("t-kindname");
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-k",
        kind: "read",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect((started[0] as { payload: Record<string, unknown> }).payload.name).toBe("read");
  });

  it("falls back to a generic name when a bare tool_call completes without ever being named", () => {
    const state = createAcpMapperState("t-bare-complete");
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-x",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-x",
        status: "completed",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(completed[0]?.type).toBe("item.completed");
    expect((completed[0] as { payload: Record<string, unknown> }).payload.name).toBe("Tool");
  });

  it("names a single-shot completed bare tool_call with the generic fallback", () => {
    const state = createAcpMapperState("t-single");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-s",
        status: "completed",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(events.map((event) => event.type)).toEqual(["item.started", "item.completed"]);
    const itemId = startedItemId(events, "t-single");
    const completed = completedItem(events, "t-single", itemId);
    expect(completed.payload).toMatchObject({ name: "Tool" });
  });

  it("names an orphaned bare tool_call when the turn ends", () => {
    const state = createAcpMapperState("t-orphan");
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-o",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const closed = closeOpenTurnItems(state);
    const itemId = startedItemId(started, "t-orphan");
    expect(closed).toHaveLength(1);
    const completed = completedItem(closed, "t-orphan", itemId);
    expect(completed.payload).toMatchObject({ name: "Tool" });
  });

  it("sets the name from a kind-only update when the tool call has no name yet", () => {
    const state = createAcpMapperState("t-kindupd");
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-ku",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const updated = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-ku",
        kind: "read",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect((updated[0] as { payload: Record<string, unknown> }).payload.name).toBe("read");
    expect(state.toolCallItems.get("tc-ku")?.payload.name).toBe("read");
  });

  it("does not let a kind-only update overwrite a title-derived name", () => {
    const state = createAcpMapperState("t-merge");
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-m",
        title: "Read config",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const updated = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-m",
        kind: "read",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    // The kind-only update must not carry a name that would clobber the title.
    expect((updated[0] as { payload: Record<string, unknown> }).payload.name).toBeUndefined();
    expect(state.toolCallItems.get("tc-m")?.payload.name).toBe("Read config");
  });

  it("preserves generic ACP Skill and MCP tool names for Grok and Factory-style adapters", () => {
    const state = createAcpMapperState("t-generic-tools");

    const skill = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-skill",
        title: "Skill",
        kind: "other",
        status: "in_progress",
        rawInput: { name: "browser" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(skill[0]).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: {
        name: "Skill",
        title: "Skill",
        kind: "other",
        args: { name: "browser" },
        status: "running",
      },
    });

    const mcp = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-mcp",
        title: "mcp__browser__snapshot",
        kind: "other",
        status: "in_progress",
        rawInput: { url: "https://poracode.app" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(mcp[0]).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: {
        name: "mcp__browser__snapshot",
        title: "mcp__browser__snapshot",
        kind: "other",
        args: { url: "https://poracode.app" },
        status: "running",
      },
    });
  });

  it("preserves Qoder ACP MCP tool calls and their results", () => {
    const state = createAcpMapperState("t-qoder-mcp");
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-qoder-mcp",
        title: "echo_marker (poracode_smoke MCP Server)",
        kind: "other",
        status: "in_progress",
        rawInput: { text: "MCP_QODER_OK" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(started[0]).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: {
        name: "echo_marker (poracode_smoke MCP Server)",
        args: { text: "MCP_QODER_OK" },
        status: "running",
      },
    });

    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-qoder-mcp",
        status: "completed",
        rawOutput: "MCP_QODER_OK",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(completed).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        payload: expect.objectContaining({ status: "success", result: "MCP_QODER_OK" }),
      }),
    );
  });

  it("preserves inline image content from a tool result onto payload.images", () => {
    const state = createAcpMapperState("t-image");
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-img",
        title: "generate_image",
        kind: "other",
        status: "in_progress",
        rawInput: { prompt: "a red square" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-img",
        status: "completed",
        content: [
          {
            type: "content",
            content: { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
          },
        ],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    // A terminal tool_call_update seals the row on `item.completed`, carrying
    // the final payload. The base64 image survives onto payload.images as a
    // renderable data URL so the chat row can show it inline (the text-only
    // extractor would drop it).
    const sealed = completed.find((e) => e.type === "item.completed") as
      | { payload?: Record<string, unknown> }
      | undefined;
    expect(sealed?.payload?.images).toEqual(["data:image/png;base64,iVBORw0KGgo="]);
  });

  it("resolves a uri-only image block through the session's local image resolver", () => {
    const state = createAcpMapperState("t-image-uri");
    const requested: string[] = [];
    state.resolveLocalImage = (source) => {
      requested.push(source);
      return "data:image/png;base64,RESOLVED";
    };
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-uri",
        title: "Read shot.png",
        kind: "read",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-uri",
        status: "completed",
        content: [
          {
            type: "content",
            content: { type: "image", uri: "file:///tmp/shot.png", mimeType: "image/png" },
          },
        ],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const sealed = completed.find((e) => e.type === "item.completed") as
      | { payload?: Record<string, unknown> }
      | undefined;
    expect(requested).toEqual(["file:///tmp/shot.png"]);
    expect(sealed?.payload?.images).toEqual(["data:image/png;base64,RESOLVED"]);
  });

  it("adds no image when the resolver rejects the referenced file", () => {
    const state = createAcpMapperState("t-image-reject");
    // Missing / oversized / non-image files all surface the same way: the
    // resolver returns undefined and must never throw.
    const requested: string[] = [];
    state.resolveLocalImage = (source) => {
      requested.push(source);
      return undefined;
    };
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-reject",
        title: "Read huge.png",
        kind: "read",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-reject",
        status: "completed",
        content: [{ type: "content", content: { type: "image", uri: "file:///tmp/huge.png" } }],
        locations: [{ path: "/tmp/huge.png" }],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const itemId = startedItemId(started, "t-image-reject");
    const sealed = completedItem(completed, "t-image-reject", itemId);
    expect(sealed.payload).toMatchObject({ status: "success" });
    expect(requested).toContain("file:///tmp/huge.png");
    expect((sealed.payload as Record<string, unknown>).images).toBeUndefined();
  });

  it("resolves a completed read-kind tool call's locations when no image content is present", () => {
    const state = createAcpMapperState("t-image-locations");
    const requested: string[] = [];
    state.resolveLocalImage = (source) => {
      requested.push(source);
      return "data:image/png;base64,FROMLOCATION";
    };
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-loc",
        title: "Read",
        kind: "read",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-loc",
        status: "completed",
        locations: [{ path: "/abs/shot.png" }],
        content: [{ type: "content", content: { type: "text", text: "Read image file" } }],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const sealed = completed.find((e) => e.type === "item.completed") as
      | { payload?: Record<string, unknown> }
      | undefined;
    expect(requested).toEqual(["/abs/shot.png"]);
    expect(sealed?.payload?.images).toEqual(["data:image/png;base64,FROMLOCATION"]);
  });

  it("does not resolve locations into images for a non-read tool kind", () => {
    const state = createAcpMapperState("t-image-kind-gate");
    const requested: string[] = [];
    state.resolveLocalImage = (source) => {
      requested.push(source);
      return "data:image/png;base64,NOPE";
    };
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-search",
        title: "grep",
        kind: "search",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-search",
        status: "completed",
        locations: [{ path: "/abs/shot.png" }],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const itemId = startedItemId(started, "t-image-kind-gate");
    const sealed = completedItem(completed, "t-image-kind-gate", itemId);
    expect(sealed.payload).toMatchObject({ status: "success" });
    expect(requested).toEqual([]);
    expect((sealed.payload as Record<string, unknown>).images).toBeUndefined();
  });

  it("dedupes a uri block and a location pointing at the same file", () => {
    const state = createAcpMapperState("t-image-dedupe");
    let calls = 0;
    state.resolveLocalImage = () => {
      calls += 1;
      return "data:image/png;base64,SAME";
    };
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-dupe",
        title: "Read",
        kind: "read",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-dupe",
        status: "completed",
        locations: [{ path: "/abs/shot.png" }],
        content: [
          { type: "content", content: { type: "image", uri: "file:///abs/shot.png" } },
          { type: "content", content: { type: "image", uri: "file:///abs/shot.png" } },
        ],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const sealed = completed.find((e) => e.type === "item.completed") as
      | { payload?: Record<string, unknown> }
      | undefined;
    expect(calls).toBe(1);
    expect(sealed?.payload?.images).toEqual(["data:image/png;base64,SAME"]);
  });

  it("leaves referenced images alone when no resolver is wired (baseline behavior)", () => {
    const state = createAcpMapperState("t-image-noresolver");
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-none",
        title: "Read",
        kind: "read",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-none",
        status: "completed",
        locations: [{ path: "/abs/shot.png" }],
        content: [{ type: "content", content: { type: "image", uri: "file:///abs/shot.png" } }],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const itemId = startedItemId(started, "t-image-noresolver");
    const sealed = completedItem(completed, "t-image-noresolver", itemId);
    expect(sealed.payload).toMatchObject({ status: "success" });
    expect((sealed.payload as Record<string, unknown>).images).toBeUndefined();
  });

  it("falls back to the tool title for command_execution when rawInput.command is missing", () => {
    // Gemini's ACP run_shell_command tool emits `kind: "execute"` with the
    // command in `title` instead of `rawInput.command`. Without the fallback
    // the chat row renders `Run: (command)` because canonical `command` is
    // empty.
    const state = createAcpMapperState("t-gemini-shell");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-gemini",
        title: "git status",
        kind: "execute",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const itemId = startedItemId(events, "t-gemini-shell");
    expect(itemId).toMatch(TOOL_ITEM_ID);
    expect(events).toMatchObject([
      {
        type: "item.started",
        threadId: "t-gemini-shell",
        itemId,
        itemType: "command_execution",
        payload: {
          name: "git status",
          title: "git status",
          kind: "execute",
          status: "running",
          command: "git status",
        },
      },
    ]);
  });

  it("inlines ACP terminal output when the tool_call references a `terminal` content block", () => {
    // Gemini's shell tool spawns a client-hosted PTY via `createTerminal` and
    // references it from `content: [{ type: "terminal", terminalId }]`. The
    // session passes a resolver into the mapper state that returns the live
    // PTY output for that id; we must surface it on the canonical `result`.
    const state = createAcpMapperState("t-gemini-terminal");
    state.resolveTerminalOutput = (id) =>
      id === "acp-terminal-0" ? "On branch master\nnothing to commit" : undefined;
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-term",
        title: "git status",
        kind: "execute",
        status: "in_progress",
        content: [{ type: "terminal", terminalId: "acp-terminal-0" }],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-term",
        status: "completed",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    // Even though the completion update has no `content` array, the mapper
    // remembers the terminalId from the initial tool_call and re-snapshots
    // the PTY output via the resolver.
    const terminal = completed[0] as { type: string; payload: Record<string, unknown> };
    expect(terminal.type).toBe("item.completed");
    expect(terminal.payload.result).toBe("On branch master\nnothing to commit");
  });

  it("inlines ACP terminal output by command when terminal content is omitted", () => {
    const state = createAcpMapperState("t-gemini-terminal-by-command");
    state.resolveTerminalOutputByCommand = (command) =>
      command === "git diff --name-only HEAD"
        ? "src/main.ts\nsrc/supervisor/runtime.ts"
        : undefined;
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-term-command",
        title: "git diff --name-only HEAD",
        kind: "execute",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const itemId = (started[0] as { itemId: string }).itemId;

    const closed = closeOpenTurnItems(state);

    expect(closed).toEqual([
      {
        type: "item.completed",
        threadId: "t-gemini-terminal-by-command",
        itemId,
        payload: expect.objectContaining({
          result: "src/main.ts\nsrc/supervisor/runtime.ts",
        }),
      },
    ]);
  });

  it("completes terminal tool_call updates that arrive already terminal", () => {
    const state = createAcpMapperState("t-gemini-terminal-immediate");
    state.resolveTerminalOutputByCommand = (command) =>
      command === "git status" ? "On branch master\nnothing to commit" : undefined;
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-term-immediate",
        title: "git status",
        kind: "execute",
        status: "completed",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    const itemId = startedItemId(events, "t-gemini-terminal-immediate");
    expect(itemId).toMatch(TOOL_ITEM_ID);
    const payload = {
      name: "git status",
      title: "git status",
      kind: "execute",
      command: "git status",
      status: "success",
      result: "On branch master\nnothing to commit",
    };
    expect(events).toMatchObject([
      {
        type: "item.started",
        threadId: "t-gemini-terminal-immediate",
        itemId,
        itemType: "command_execution",
        payload,
      },
      { type: "item.completed", threadId: "t-gemini-terminal-immediate", itemId, payload },
    ]);
    expect(closeOpenTurnItems(state)).toEqual([]);
  });

  it("surfaces ACP content text on the canonical result so Gemini shell output renders", () => {
    // Gemini's ACP shell tool emits its stdout in `content: [{ type: "content",
    // content: { type: "text", text: "..." } }]` rather than `rawOutput`. The
    // chat row's accordion body reads from `payload.result`, so we must mirror
    // the content text onto `result` here.
    const state = createAcpMapperState("t-gemini-output");
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-gemini-out",
        title: "git status",
        kind: "execute",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const itemId = startedItemId(started, "t-gemini-output");
    expect(itemId).toMatch(TOOL_ITEM_ID);
    expect(started).toMatchObject([
      {
        type: "item.started",
        threadId: "t-gemini-output",
        itemId,
        itemType: "command_execution",
        payload: {
          name: "git status",
          title: "git status",
          kind: "execute",
          status: "running",
          command: "git status",
        },
      },
    ]);
    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-gemini-out",
        status: "completed",
        content: [
          {
            type: "content",
            content: { type: "text", text: "On branch master\nnothing to commit" },
          },
        ],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(completed).toMatchObject([
      {
        type: "item.completed",
        threadId: "t-gemini-output",
        itemId,
        payload: { status: "success", result: "On branch master\nnothing to commit" },
      },
    ]);
  });

  it("surfaces rawOutput on an already completed opening tool_call notification", () => {
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-completed-open",
        title: "manage_task",
        kind: "other",
        status: "completed",
        rawInput: { Action: "status" },
        rawOutput: "Task is still running",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      createAcpMapperState("t-rawoutput-open"),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        payload: expect.objectContaining({
          status: "success",
          result: "Task is still running",
        }),
      }),
    );
  });

  it("prefers rawOutput over content text when both are present", () => {
    // Copilot-style updates carry the structured payload on `rawOutput` and
    // sometimes also echo a text summary in `content`. Keep rawOutput so the
    // renderer can pretty-print JSON.
    const state = createAcpMapperState("t-rawoutput-wins");
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-mixed",
        title: "shell exec",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "ls" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const itemId = startedItemId(started, "t-rawoutput-wins");
    expect(itemId).toMatch(TOOL_ITEM_ID);
    expect(started).toMatchObject([
      {
        type: "item.started",
        threadId: "t-rawoutput-wins",
        itemId,
        itemType: "command_execution",
        payload: {
          name: "shell exec",
          title: "shell exec",
          kind: "execute",
          status: "running",
          args: { command: "ls" },
          command: "ls",
        },
      },
    ]);
    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-mixed",
        status: "completed",
        rawOutput: { stdout: "file.txt" },
        content: [{ type: "content", content: { type: "text", text: "fallback text" } }],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(completed).toMatchObject([
      {
        type: "item.completed",
        threadId: "t-rawoutput-wins",
        itemId,
        payload: { status: "success", result: { stdout: "file.txt" } },
      },
    ]);
  });

  it("does not use a generic ACP title as the command (Copilot 'shell exec')", () => {
    // If the title is just a generic descriptor like "shell exec" we'd rather
    // show the renderer's `(command)` placeholder than mis-label the row.
    const state = createAcpMapperState("t-copilot-shell-generic");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-copilot-generic",
        title: "shell exec",
        kind: "execute",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const itemId = startedItemId(events, "t-copilot-shell-generic");
    expect(itemId).toMatch(TOOL_ITEM_ID);
    expect(events).toMatchObject([
      {
        type: "item.started",
        threadId: "t-copilot-shell-generic",
        itemId,
        itemType: "command_execution",
        payload: {
          name: "shell exec",
          title: "shell exec",
          kind: "execute",
          status: "running",
          command: "",
        },
      },
    ]);
  });

  it("reuses the live item when an in-flight tool_call id is resent", () => {
    const state = createAcpMapperState("t-reuse-tool");
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-view",
        title: "Running client_view_file",
        kind: "read",
        status: "in_progress",
        rawInput: { absolute_path: "src/file.ts", start_line: 1, end_line: 40 },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const itemId = startedItemId(started, "t-reuse-tool");
    expect(itemId).toMatch(TOOL_ITEM_ID);
    expect(started).toMatchObject([
      {
        type: "item.started",
        threadId: "t-reuse-tool",
        itemId,
        itemType: "tool_call",
        payload: {
          name: "Running client_view_file",
          title: "Running client_view_file",
          kind: "read",
          status: "running",
          args: { absolute_path: "src/file.ts", start_line: 1, end_line: 40 },
        },
      },
    ]);

    const resent = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-view",
        title: "Running client_view_file",
        kind: "read",
        status: "failed",
        rawInput: { absolute_path: "src/file.ts", start_line: 1, end_line: 40 },
        rawOutput: "Tool execution failed",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    expect(resent).toEqual([
      expect.objectContaining({
        type: "item.completed",
        threadId: "t-reuse-tool",
        itemId,
        payload: expect.objectContaining({
          name: "Running client_view_file",
          status: "error",
          result: "Tool execution failed",
          args: { absolute_path: "src/file.ts", start_line: 1, end_line: 40 },
        }),
      }),
    ]);
    expect(state.toolCallItems.size).toBe(0);
  });

  it("seals orphaned tool calls at turn end", () => {
    const state = createAcpMapperState("t-stop-tool");
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-stop",
        title: "shell exec",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "pnpm run test" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const itemId = startedItemId(started, "t-stop-tool");
    expect(itemId).toMatch(TOOL_ITEM_ID);
    expect(started).toMatchObject([
      {
        type: "item.started",
        threadId: "t-stop-tool",
        itemId,
        itemType: "command_execution",
        payload: {
          name: "shell exec",
          title: "shell exec",
          kind: "execute",
          status: "running",
          args: { command: "pnpm run test" },
          command: "pnpm run test",
        },
      },
    ]);

    expect(closeOpenTurnItems(state)).toEqual([
      {
        type: "item.completed",
        threadId: "t-stop-tool",
        itemId,
        payload: expect.objectContaining({ command: "pnpm run test" }),
      },
    ]);
    expect(state.toolCallItems.size).toBe(0);
  });

  it("seals open plans at turn end without leaving active steps in progress", () => {
    const state = createAcpMapperState("t-stop-plan");
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "plan",
        entries: [
          { content: "Inspect output", status: "completed" },
          { content: "Patch UI", status: "in_progress" },
          { content: "Verify", status: "pending" },
        ],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const itemId = (started[0] as { itemId: string }).itemId;

    expect(closeOpenTurnItems(state)).toEqual([
      {
        type: "item.completed",
        threadId: "t-stop-plan",
        itemId,
        payload: {
          steps: [
            { step: "Inspect output", status: "completed" },
            { step: "Patch UI", status: "pending" },
            { step: "Verify", status: "pending" },
          ],
        },
      },
    ]);
    expect(state.openPlanItemId).toBeUndefined();
    expect(state.openPlanSteps).toBeUndefined();
  });

  it("extracts plan steps from todo_write tool_call and suppresses the tool row", () => {
    const state = createAcpMapperState("t-todo-write");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-todo-1",
        title: "todo_write",
        kind: "other",
        status: "in_progress",
        rawInput: {
          todos: [
            { content: "Read files", status: "completed" },
            { content: "Write code", status: "in_progress" },
            { content: "Run tests", status: "pending" },
          ],
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    // The tool row must NOT appear — only plan lifecycle events.
    expect(
      events.every(
        (e) => e.type !== "item.started" || (e as { itemType?: string }).itemType === "plan",
      ),
    ).toBe(true);
    const planStarted = events.find(
      (e) => e.type === "item.started" && (e as { itemType?: string }).itemType === "plan",
    ) as { itemId: string; payload: { steps: Array<{ step: string; status: string }> } };
    expect(planStarted).toBeDefined();
    expect(planStarted.payload.steps).toEqual([
      { step: "Read files", status: "completed" },
      { step: "Write code", status: "in_progress" },
      { step: "Run tests", status: "pending" },
    ]);
    expect(state.suppressedToolCallIds.has("tc-todo-1")).toBe(true);
    expect(state.suppressedTodoWriteIds.has("tc-todo-1")).toBe(true);
  });

  it("updates plan steps from todo_write tool_call_update", () => {
    const state = createAcpMapperState("t-todo-update");
    // Initial tool_call with partial input
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-todo-2",
        title: "todowrite",
        kind: "other",
        status: "in_progress",
        rawInput: {
          todos: [
            { content: "Step A", status: "in_progress" },
            { content: "Step B", status: "pending" },
          ],
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    // tool_call_update with completed steps
    const updateEvents = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-todo-2",
        status: "completed",
        rawInput: {
          todos: [
            { content: "Step A", status: "completed" },
            { content: "Step B", status: "completed" },
          ],
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    // All steps completed → plan item should be completed and cleared.
    const planCompleted = updateEvents.find((e) => e.type === "item.completed");
    expect(planCompleted).toBeDefined();
    expect(
      (planCompleted as { payload: { steps: Array<{ status: string }> } }).payload.steps.every(
        (s) => s.status === "completed",
      ),
    ).toBe(true);
    expect(state.openPlanItemId).toBeUndefined();
    expect(state.suppressedToolCallIds.has("tc-todo-2")).toBe(false);
    expect(state.suppressedTodoWriteIds.has("tc-todo-2")).toBe(false);
  });

  it("preserves open plans across closeOpenTurnItems({ preservePlan: true }) and seals idempotently via sealOpenPlanItem", () => {
    const state = createAcpMapperState("t-preserve-plan");
    const planStarted = mapAcpSessionUpdate(
      note({
        sessionUpdate: "plan",
        entries: [
          { content: "Inspect output", status: "completed" },
          { content: "Patch UI", status: "in_progress" },
          { content: "Verify", status: "pending" },
        ],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const planItemId = (planStarted[0] as { itemId: string }).itemId;

    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-open",
        title: "Read file",
        kind: "read",
        status: "in_progress",
      }),
      state,
    );
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Waiting on background task." },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    const preserved = closeOpenTurnItems(state, { preservePlan: true });
    expect(preserved.some((e) => "itemId" in e && e.itemId === planItemId)).toBe(false);
    expect(preserved.filter((e) => e.type === "item.completed")).toHaveLength(2);
    expect(state.openPlanItemId).toBe(planItemId);
    expect(state.openPlanSteps).toEqual([
      { step: "Inspect output", status: "completed" },
      { step: "Patch UI", status: "in_progress" },
      { step: "Verify", status: "pending" },
    ]);

    expect(sealOpenPlanItem(state)).toEqual([
      {
        type: "item.completed",
        threadId: "t-preserve-plan",
        itemId: planItemId,
        payload: {
          steps: [
            { step: "Inspect output", status: "completed" },
            { step: "Patch UI", status: "pending" },
            { step: "Verify", status: "pending" },
          ],
        },
      },
    ]);
    expect(state.openPlanItemId).toBeUndefined();
    expect(state.openPlanSteps).toBeUndefined();
    expect(sealOpenPlanItem(state)).toEqual([]);
  });

  it("deduplicates identical two-frame todo_write updates without spawning a second completed plan", () => {
    const state = createAcpMapperState("t-todo-dedupe");
    const todos = [
      { content: "Step A", status: "completed" },
      { content: "Step B", status: "completed" },
    ];
    const first = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-todo-dedupe",
        title: "todo_write",
        kind: "other",
        status: "completed",
        rawInput: { todos },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(first.filter((e) => e.type === "item.started")).toHaveLength(1);
    expect(first.filter((e) => e.type === "item.completed")).toHaveLength(1);
    expect(state.openPlanItemId).toBeUndefined();

    const second = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-todo-dedupe",
        title: "todo_write",
        status: "completed",
        rawInput: { todos },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(second).toEqual([]);
    expect(state.suppressedToolCallIds.has("tc-todo-dedupe")).toBe(false);
    expect(state.suppressedTodoWriteIds.has("tc-todo-dedupe")).toBe(false);
    expect(state.suppressedTodoWriteSteps.has("tc-todo-dedupe")).toBe(false);
  });

  it("skips redundant item.updated for identical in-progress two-frame todo_write calls", () => {
    const state = createAcpMapperState("t-todo-same-progress");
    const todos = [
      { content: "Step A", status: "in_progress" },
      { content: "Step B", status: "pending" },
    ];
    const first = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-todo-same",
        title: "todo_write",
        kind: "other",
        status: "in_progress",
        rawInput: { todos },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(first).toHaveLength(1);
    expect(first[0]?.type).toBe("item.started");

    const second = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-todo-same",
        status: "completed",
        rawInput: { todos },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(second).toEqual([]);
    expect(state.openPlanItemId).toBeDefined();
    expect(state.openPlanSteps).toEqual([
      { step: "Step A", status: "in_progress" },
      { step: "Step B", status: "pending" },
    ]);
  });

  it("keeps suppressing and deduplicating a two-frame todo_write call that straddles preservePlan", () => {
    const state = createAcpMapperState("t-todo-straddle");
    const todos = [
      { content: "Step A", status: "completed" },
      { content: "Step B", status: "in_progress" },
    ];
    const first = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-straddle",
        title: "todo_write",
        kind: "other",
        status: "in_progress",
        rawInput: { todos },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const planItemId = (first[0] as { itemId: string }).itemId;

    expect(closeOpenTurnItems(state, { preservePlan: true })).toEqual([]);
    expect(state.openPlanItemId).toBe(planItemId);
    expect(state.suppressedTodoWriteIds.has("tc-straddle")).toBe(true);

    const identicalFollowUp = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-straddle",
        status: "in_progress",
        rawInput: { todos },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(identicalFollowUp).toEqual([]);

    const changedFollowUp = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-straddle",
        status: "completed",
        rawInput: {
          todos: [
            { content: "Step A", status: "completed" },
            { content: "Step B", status: "completed" },
          ],
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(changedFollowUp.map((e) => e.type)).toEqual(["item.updated", "item.completed"]);
    expect(changedFollowUp.every((e) => "itemId" in e && e.itemId === planItemId)).toBe(true);
  });

  it("recovers an orphaned todo_write tool_call_update arriving after a turn reset", () => {
    const state = createAcpMapperState("t-todo-orphan");
    closeOpenTurnItems(state);
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-orphan-todo",
        title: "todo_write",
        status: "completed",
        rawInput: {
          todos: [
            { content: "Recovered step", status: "in_progress" },
            { content: "Next step", status: "pending" },
          ],
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "item.started",
      itemType: "plan",
      payload: {
        steps: [
          { step: "Recovered step", status: "in_progress" },
          { step: "Next step", status: "pending" },
        ],
      },
    });
  });

  it("does not suppress non-todo tool calls", () => {
    const state = createAcpMapperState("t-no-todo");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-regular",
        title: "read_file",
        kind: "read",
        status: "in_progress",
        rawInput: { path: "foo.ts" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(
      events.some(
        (e) => e.type === "item.started" && (e as { itemType?: string }).itemType === "tool_call",
      ),
    ).toBe(true);
    expect(state.suppressedToolCallIds.has("tc-regular")).toBe(false);
  });

  it("detects todo_write via the ACP 1.3 name field", () => {
    const state = createAcpMapperState("t-todo-name");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-todo-name",
        title: "Update task list",
        kind: "other",
        name: "todo_write",
        status: "in_progress",
        rawInput: {
          todos: [
            { content: "Alpha", status: "completed" },
            { content: "Beta", status: "pending" },
          ],
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const planStarted = events.find(
      (e) => e.type === "item.started" && (e as { itemType?: string }).itemType === "plan",
    ) as { payload: { steps: Array<{ step: string; status: string }> } };
    expect(planStarted).toBeDefined();
    expect(planStarted.payload.steps).toEqual([
      { step: "Alpha", status: "completed" },
      { step: "Beta", status: "pending" },
    ]);
    expect(state.suppressedTodoWriteIds.has("tc-todo-name")).toBe(true);
  });

  it("handles plan_update with items content", () => {
    const state = createAcpMapperState("t-plan-update-items");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "p1",
          entries: [
            { content: "Design API", status: "completed" },
            { content: "Implement", status: "in_progress" },
            { content: "Test", status: "pending" },
          ],
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const planStarted = events.find(
      (e) => e.type === "item.started" && (e as { itemType?: string }).itemType === "plan",
    ) as { payload: { steps: Array<{ step: string; status: string }> } };
    expect(planStarted).toBeDefined();
    expect(planStarted.payload.steps).toEqual([
      { step: "Design API", status: "completed" },
      { step: "Implement", status: "in_progress" },
      { step: "Test", status: "pending" },
    ]);
  });

  it("handles plan_update with markdown content", () => {
    const state = createAcpMapperState("t-plan-update-md");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "plan_update",
        plan: {
          type: "markdown",
          planId: "p2",
          content: "# Plan\n- [x] Research\n- [ ] Build\n- [ ] Ship",
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const planStarted = events.find(
      (e) => e.type === "item.started" && (e as { itemType?: string }).itemType === "plan",
    ) as { payload: { steps: Array<{ step: string; status: string }> } };
    expect(planStarted).toBeDefined();
    expect(planStarted.payload.steps).toEqual([
      { step: "Research", status: "completed" },
      { step: "Build", status: "pending" },
      { step: "Ship", status: "pending" },
    ]);
  });

  it("handles plan_removed by completing the open plan", () => {
    const state = createAcpMapperState("t-plan-removed");
    // First create a plan
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "plan",
        entries: [{ content: "Step 1", status: "in_progress" }],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(state.openPlanItemId).toBeDefined();
    // Then remove it
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "plan_removed",
        planId: "p1",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(events.some((e) => e.type === "item.completed")).toBe(true);
    expect(state.openPlanItemId).toBeUndefined();
    expect(state.openPlanSteps).toBeUndefined();
  });

  it("extracts file_change path and diff from ACP content diff blocks when rawInput is empty", () => {
    const state = createAcpMapperState("t-fc-content-diff");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-fc-content-diff",
        title: "Edit File",
        kind: "edit",
        status: "completed",
        rawInput: {},
        content: [
          {
            type: "diff",
            path: "src/renderer/App.tsx",
            oldText: "const x = 1;\n",
            newText: "const x = 2;\n",
          },
        ],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const started = events[0] as { itemType: string; payload: Record<string, unknown> };
    expect(started.itemType).toBe("file_change");
    expect(started.payload.path).toBe("src/renderer/App.tsx");
    expect(started.payload.changeKind).toBe("edit");
    expect(started.payload.diffSummary).toEqual({ added: 1, removed: 1 });
    expect(started.payload.result).toContain("diff --git a/src/renderer/App.tsx");
    expect(started.payload.result).toContain("-const x = 1;");
    expect(started.payload.result).toContain("+const x = 2;");
    expect(started.payload.editOldText).toBe("const x = 1;\n");
    expect(started.payload.editNewText).toBe("const x = 2;\n");
  });

  it("omits oversized full-file editOldText/editNewText snapshots and clears earlier small snapshots on update", () => {
    const state = createAcpMapperState("t-fc-large-diff");
    const startedEvents = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-fc-large-diff",
        title: "Editing locales/de/messages.po",
        kind: "edit",
        status: "in_progress",
        rawInput: { file_path: "locales/de/messages.po" },
        content: [
          {
            type: "diff",
            path: "locales/de/messages.po",
            oldText: 'msgid "a"\nmsgstr ""\n',
            newText: 'msgid "a"\nmsgstr "A"\n',
          },
        ],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const started = startedEvents[0] as { payload: Record<string, unknown> };
    expect(started.payload.editOldText).toBe('msgid "a"\nmsgstr ""\n');
    expect(started.payload.editNewText).toBe('msgid "a"\nmsgstr "A"\n');

    const padding = "# catalog context line\n".repeat(4_000);
    const updatedEvents = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-fc-large-diff",
        title: "Edited locales/de/messages.po",
        kind: "edit",
        status: "completed",
        content: [
          {
            type: "diff",
            path: "locales/de/messages.po",
            oldText: `${padding}msgid "final"\nmsgstr ""\n`,
            newText: `${padding}msgid "final"\nmsgstr "Ende"\n`,
          },
        ],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const completed = updatedEvents[0] as { type: string; payload: Record<string, unknown> };
    expect(completed.type).toBe("item.completed");
    expect(completed.payload.diffSummary).toEqual({ added: 1, removed: 1 });
    expect(completed.payload.result).toContain('-msgstr ""');
    expect(completed.payload.result).toContain('+msgstr "Ende"');
    // Explicitly cleared with null so shallow payload merges drop the smaller started snapshot.
    expect(completed.payload.editOldText).toBeNull();
    expect(completed.payload.editNewText).toBeNull();
    expect(JSON.stringify(completed.payload).length).toBeLessThan(4_096);
  });

  it("classifies empty-old-text ACP content diffs as creates", () => {
    const state = createAcpMapperState("t-fc-content-create");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-fc-content-create",
        title: "Edit File",
        kind: "edit",
        status: "completed",
        rawInput: {},
        content: [
          {
            type: "diff",
            path: "index.html",
            oldText: "",
            newText: "<!DOCTYPE html>\n<html></html>\n",
          },
        ],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const started = events[0] as { itemType: string; payload: Record<string, unknown> };
    expect(started.itemType).toBe("file_change");
    expect(started.payload).toMatchObject({
      path: "index.html",
      changeKind: "create",
      diffSummary: { added: 2, removed: 0 },
    });
  });

  it("drops fake removed-line counts from ACP content creates", () => {
    const state = createAcpMapperState("t-fc-content-create-blank-old");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-fc-content-create-blank-old",
        title: "Create file",
        kind: "edit",
        status: "completed",
        rawInput: {},
        content: [
          {
            type: "diff",
            path: "index.html",
            oldText: "\n",
            newText: "<!DOCTYPE html>\n<html></html>\n",
          },
        ],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const started = events[0] as { itemType: string; payload: Record<string, unknown> };
    expect(started.itemType).toBe("file_change");
    expect(started.payload).toMatchObject({
      path: "index.html",
      changeKind: "create",
      diffSummary: { added: 2, removed: 0 },
    });
  });

  it("extracts file_change path from apply_patch text args", () => {
    const state = createAcpMapperState("t-fc");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-fc",
        title: "apply_patch",
        kind: "edit",
        status: "in_progress",
        rawInput: "*** Begin Patch\n*** Update File: src/foo.ts\n@@\n-old\n+new\n*** End Patch",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const started = events[0] as { itemType: string; payload: Record<string, unknown> };
    expect(started.itemType).toBe("file_change");
    expect(started.payload.path).toBe("src/foo.ts");
    expect(started.payload.changeKind).toBe("edit");
  });

  it("classifies Droid ApplyPatch as file_change even when kind is not edit", () => {
    // Droid's ACP adapter emits `ApplyPatch` (camelCase, no underscore) as the
    // tool title/name. The word-boundary regex `\bpatch\b` does NOT match
    // "ApplyPatch" because there is no boundary between "Apply" and "Patch",
    // so the mapper must recognise the name explicitly.
    const state = createAcpMapperState("t-fc-droid-applypatch");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-fc-droid",
        title: "ApplyPatch",
        kind: "other",
        status: "in_progress",
        rawInput: {
          patch: "*** Begin Patch\n*** Update File: src/bar.ts\n@@\n-old\n+new\n*** End Patch",
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const started = events[0] as { itemType: string; payload: Record<string, unknown> };
    expect(started.itemType).toBe("file_change");
    expect(started.payload.path).toBe("src/bar.ts");
    expect(started.payload.changeKind).toBe("edit");
  });

  it("classifies ACP write content payloads as creates", () => {
    const state = createAcpMapperState("t-fc-write-create");
    const rawInput = {
      filePath: "index.html",
      content: "<!DOCTYPE html>\n<html></html>\n",
    };
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-fc-write-create",
        title: "Write `index.html`",
        kind: "edit",
        status: "completed",
        rawInput,
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const started = events[0] as { itemType: string; payload: Record<string, unknown> };
    expect(started.itemType).toBe("file_change");
    expect(started.payload).toMatchObject({
      path: "index.html",
      changeKind: "create",
      diffSummary: { added: 2, removed: 0 },
      args: rawInput,
    });
  });

  it("extracts file_change metadata from file_path and changes arrays", () => {
    const state = createAcpMapperState("t-fc-changes");
    const diff = "@@ -1 +1 @@\n-before\n+after\n";
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-fc-changes",
        title: "edit file",
        kind: "edit",
        status: "in_progress",
        rawInput: {
          changes: [
            {
              file_path: "src/foo.ts",
              kind: { type: "update", move_path: null },
              diff,
            },
          ],
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    const started = events[0] as { itemType: string; payload: Record<string, unknown> };
    expect(started.itemType).toBe("file_change");
    expect(started.payload).toMatchObject({
      path: "src/foo.ts",
      changeKind: "edit",
      diffSummary: { added: 1, removed: 1 },
      args: {
        changes: [
          {
            file_path: "src/foo.ts",
            kind: { type: "update", move_path: null },
            diff,
          },
        ],
      },
    });
  });

  it("extracts file_change path from ACP locations when rawInput.path is missing", () => {
    const state = createAcpMapperState("t-fc-loc");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-fc-loc",
        title: "edit symbol",
        kind: "edit",
        status: "in_progress",
        rawInput: { oldText: "before", newText: "after" },
        locations: [{ path: "src/renderer/notifications.ts", line: 12 }],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const started = events[0] as { itemType: string; payload: Record<string, unknown> };
    expect(started.itemType).toBe("file_change");
    expect(started.payload.path).toBe("src/renderer/notifications.ts");
    expect(started.payload.locations).toEqual([
      { path: "src/renderer/notifications.ts", line: 12 },
    ]);
  });

  it("extracts file_change path from a Gemini title when no structured path is present", () => {
    const state = createAcpMapperState("t-fc-title");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-fc-title",
        title: "src/renderer/notifications.ts: function showToast => function showToast",
        kind: "edit",
        status: "in_progress",
        rawInput: { oldText: "before", newText: "after" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const started = events[0] as { itemType: string; payload: Record<string, unknown> };
    expect(started.itemType).toBe("file_change");
    expect(started.payload.path).toBe("src/renderer/notifications.ts");
  });

  it("extracts web_search query from rawInput.query", () => {
    const state = createAcpMapperState("t-ws");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-ws",
        title: 'Searching the web for "repo:foo bar"',
        kind: "search",
        status: "in_progress",
        rawInput: { query: "repo:foo bar", page: 1 },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const started = events[0] as { itemType: string; payload: Record<string, unknown> };
    expect(started.itemType).toBe("web_search");
    expect(started.payload.query).toBe("repo:foo bar");
  });

  it("keeps explicit search and read kinds despite edit-like title words", () => {
    const state = createAcpMapperState("t-kind-precedence");
    const searchEvents = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-ws-patch",
        title: "Web search: ARC Raiders latest patch notes",
        kind: "search",
        status: "in_progress",
        rawInput: { query: "ARC Raiders latest patch notes" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(searchEvents[0]).toMatchObject({
      type: "item.started",
      itemType: "web_search",
      payload: { query: "ARC Raiders latest patch notes" },
    });

    const readEvents = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-read-edit",
        title: "View src/edit.ts and src/write.ts",
        kind: "read",
        status: "in_progress",
        rawInput: { path: "src/edit.ts" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(readEvents[0]).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: { kind: "read" },
    });
  });

  it("replaces a placeholder web_search query when a later update reveals it", () => {
    const state = createAcpMapperState("t-ws-late");
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-ws-late",
        title: "Web search",
        kind: "search",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-ws-late",
        status: "completed",
        rawInput: { query: "acp tool call update" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const completed = events.find((event) => event.type === "item.completed");
    expect((completed?.payload as Record<string, unknown> | undefined)?.query).toBe(
      "acp tool call update",
    );
  });

  it("keeps local ACP search tools as generic tool_call rows", () => {
    const state = createAcpMapperState("t-search-local");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-search-local",
        title: "'attachment' in src/renderer/**",
        kind: "search",
        status: "in_progress",
        rawInput: { query: "attachment", path: "src/renderer/**" },
        locations: [{ path: "src/renderer" }],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const started = events[0] as { itemType: string; payload: Record<string, unknown> };
    expect(started.itemType).toBe("tool_call");
    expect(started.payload.kind).toBe("search");
    expect(started.payload.locations).toEqual([{ path: "src/renderer" }]);
  });

  it("infers Copilot task tools as subagents and tags their child items", () => {
    const state = createAcpMapperState("t-subagent");
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-subagent",
        title: "Critiquing path fixes",
        status: "in_progress",
        rawInput: {
          description: "Critiquing path fixes",
          agent_type: "rubber-duck",
          name: "path-fix-duck",
          prompt: "We need to get a clean green run.",
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const parentItemId = (started[0] as { itemId: string }).itemId;
    expect((started[0] as { payload: Record<string, unknown> }).payload.isSubAgent).toBe(true);

    const child = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Looking for edge cases." },
      }),
      state,
    );
    expect(child).toMatchObject([
      {
        type: "item.started",
        threadId: "t-subagent",
        itemType: "assistant_message",
        parentItemId,
      },
      {
        type: "content.delta",
        threadId: "t-subagent",
        stream: "assistant_text",
        delta: "Looking for edge cases.",
      },
      {
        type: "item.updated",
        threadId: "t-subagent",
        itemId: parentItemId,
        payload: {
          isSubAgent: true,
          progress: { stepCount: 1 },
          status: "running",
        },
      },
    ]);
  });

  it("infers Qoder Agent tool calls as subagents and nests child output", () => {
    const state = createAcpMapperState("t-qoder-subagent");
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-qoder-agent",
        title: "Agent",
        kind: "think",
        status: "in_progress",
        rawInput: {
          description: "Use poracode-marker-agent",
          prompt: "Please run your deterministic marker response.",
          subagent_type: "poracode-marker-agent",
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const parentItemId = (started[0] as { itemId: string }).itemId;
    expect(started[0]).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: {
        name: "Agent",
        isSubAgent: true,
        args: { subagent_type: "poracode-marker-agent" },
      },
    });

    const child = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "SUBAGENT_CHILD_OK" },
      }),
      state,
    );
    expect(child).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        itemType: "assistant_message",
        parentItemId,
      }),
    );
  });

  it("keeps consecutive ACP subagent launches as parallel siblings", () => {
    const state = createAcpMapperState("t-parallel-subagents");
    const first = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-parallel-first",
        title: "First agent",
        status: "in_progress",
        rawInput: { description: "First", subagent_type: "worker", prompt: "First task" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const firstItemId = (first[0] as { itemId: string }).itemId;

    const second = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-parallel-second",
        title: "Second agent",
        status: "in_progress",
        rawInput: { description: "Second", subagent_type: "worker", prompt: "Second task" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const secondStart = second.find((event) => event.type === "item.started");
    expect(secondStart).not.toHaveProperty("parentItemId");
    const secondItemId = secondStart!.itemId;

    const firstFinished = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-parallel-first",
        status: "completed",
        rawOutput: { text: "First agent result" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(firstFinished).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        itemType: "assistant_message",
        parentItemId: firstItemId,
      }),
    );

    const secondChild = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Second agent result" },
      }),
      state,
    );
    expect(secondChild).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        itemType: "assistant_message",
        parentItemId: secondItemId,
      }),
    );
  });

  it("matches concurrent subagent child tools by their distinct input identity", () => {
    const state = createAcpMapperState("t-parallel-child-tools");
    const readmeAgent = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-readme-agent",
        title: "Inspect README.md",
        status: "in_progress",
        rawInput: {
          description: "Inspect README.md",
          subagent_type: "Explore",
          prompt: "Read README.md without modifying it",
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const readmeAgentId = (readmeAgent[0] as { itemId: string }).itemId;
    const helloAgent = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-hello-agent",
        title: "Inspect hello.txt",
        status: "in_progress",
        rawInput: {
          description: "Inspect hello.txt",
          subagent_type: "Explore",
          prompt: "Read hello.txt without modifying it",
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const helloAgentId = (helloAgent[0] as { itemId: string }).itemId;

    const readmeTool = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-readme-tool",
        title: "Read /fixture/README.md",
        kind: "read",
        status: "in_progress",
        rawInput: { file_path: "/fixture/README.md" },
        locations: [{ path: "/fixture/README.md" }],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(readmeTool.find((event) => event.type === "item.started")).toHaveProperty(
      "parentItemId",
      readmeAgentId,
    );

    const helloTool = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-hello-tool",
        title: "Read /fixture/hello.txt",
        kind: "read",
        status: "in_progress",
        rawInput: { file_path: "/fixture/hello.txt" },
        locations: [{ path: "/fixture/hello.txt" }],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(helloTool.find((event) => event.type === "item.started")).toHaveProperty(
      "parentItemId",
      helloAgentId,
    );
  });

  it("surfaces ACP subagent tool_call_update progress as title metadata and child markdown", () => {
    const state = createAcpMapperState("t-subagent-progress");
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-subagent-progress",
        title: "Explore worktree watcher",
        status: "in_progress",
        rawInput: {
          description: "Explore worktree watcher",
          subagent_type: "worker",
          model: "gemini-2.5-pro",
          prompt: "Trace watcher flow",
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const threadId = "t-subagent-progress";
    const parentItemId = startedItemId(started, threadId);
    expect(parentItemId).toMatch(TOOL_ITEM_ID);
    const args = {
      description: "Explore worktree watcher",
      subagent_type: "worker",
      model: "gemini-2.5-pro",
      prompt: "Trace watcher flow",
    };
    expect(started).toMatchObject([
      {
        type: "item.started",
        threadId,
        itemId: parentItemId,
        itemType: "tool_call",
        payload: {
          name: "Explore worktree watcher",
          args,
          status: "running",
          isSubAgent: true,
          progress: { model: "gemini-2.5-pro" },
        },
      },
    ]);
    const expectedText = "Reading README.md\n\nFound the watcher initialization path.";

    const update = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-subagent-progress",
        title: "Reading README.md",
        status: "in_progress",
        rawOutput: { text: expectedText },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    const childItemId = startedItemId(update, threadId);
    expect(childItemId).toMatch(SUBAGENT_ITEM_ID);
    const payload = {
      name: "Reading README.md",
      title: "Reading README.md",
      status: "running",
      result: { text: expectedText },
      isSubAgent: true,
      progress: {
        description: "Reading README.md",
        model: "gemini-2.5-pro",
        summary: "Reading README.md",
      },
    };
    expect(update).toMatchObject([
      { type: "item.updated", threadId, itemId: parentItemId, payload },
      {
        type: "item.started",
        threadId,
        itemId: childItemId,
        itemType: "assistant_message",
        parentItemId,
      },
      {
        type: "content.delta",
        threadId,
        itemId: childItemId,
        stream: "assistant_text",
        delta: expectedText,
      },
      {
        type: "item.updated",
        threadId,
        itemId: parentItemId,
        payload: { ...payload, args, progress: { ...payload.progress, stepCount: 1 } },
      },
    ]);
  });

  it("does not repeat an unchanged subagent status line in its child markdown", () => {
    const threadId = "t-subagent-status";
    const state = createAcpMapperState(threadId);
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-subagent-status",
        title: "Agent",
        status: "in_progress",
        rawInput: { _toolName: "task", subagent_type: "Explore" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const parentItemId = startedItemId(started, threadId);
    expect(parentItemId).toMatch(TOOL_ITEM_ID);
    expect(started).toMatchObject([
      {
        type: "item.started",
        threadId,
        itemId: parentItemId,
        itemType: "tool_call",
        payload: {
          name: "Agent",
          title: "Agent",
          args: { _toolName: "task", subagent_type: "Explore" },
          status: "running",
          isSubAgent: true,
        },
      },
    ]);
    const update = (fields: Record<string, unknown>) =>
      mapAcpSessionUpdate(
        note({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-subagent-status",
          ...fields,
        } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
        state,
      );
    // Replayed titles update the parent without repeating the child markdown.
    const first = update({ title: "Running A" });
    const childItemId = startedItemId(first, threadId);
    expect(childItemId).toMatch(SUBAGENT_ITEM_ID);
    const parentUpdate = (title: string, stepCount?: number) => ({
      type: "item.updated",
      threadId,
      itemId: parentItemId,
      payload: {
        name: title,
        title,
        status: "running",
        isSubAgent: true,
        progress: {
          description: title,
          summary: title,
          ...(stepCount === undefined ? {} : { stepCount }),
        },
      },
    });
    const childDelta = (delta: string) => ({
      type: "content.delta",
      threadId,
      itemId: childItemId,
      stream: "assistant_text",
      delta,
    });
    expect(first).toMatchObject([
      parentUpdate("Running A"),
      {
        type: "item.started",
        threadId,
        itemId: childItemId,
        itemType: "assistant_message",
        parentItemId,
      },
      childDelta("Running A"),
      parentUpdate("Running A", 1),
    ]);
    expect(update({ title: "Running A" })).toMatchObject([parentUpdate("Running A", 1)]);
    expect(update({ title: "Running B" })).toMatchObject([
      parentUpdate("Running B", 1),
      childDelta("\n\nRunning B"),
    ]);
    expect(update({ title: "Running B" })).toMatchObject([parentUpdate("Running B", 1)]);
    expect(update({ title: "Running B now" })).toMatchObject([
      parentUpdate("Running B now", 1),
      childDelta(" now"),
    ]);
    expect(update({ status: "completed", rawOutput: "Done" })).toEqual([
      childDelta("\n\nDone"),
      { type: "item.completed", threadId, itemId: childItemId },
      {
        type: "item.completed",
        threadId,
        itemId: parentItemId,
        payload: { status: "success", result: "Done", isSubAgent: true },
      },
    ]);
  });

  it("switches the inferred ACP parent for nested subagents", () => {
    const state = createAcpMapperState("t-nested-subagent");
    const outer = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-outer",
        title: "Outer review",
        status: "in_progress",
        rawInput: {
          description: "Outer review",
          agent_type: "general-purpose",
          name: "outer-agent",
          prompt: "Review the patch",
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const outerItemId = (outer[0] as { itemId: string }).itemId;

    mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Outer agent is delegating its critique." },
      }),
      state,
    );

    const inner = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-inner",
        title: "Inner critique",
        status: "in_progress",
        rawInput: {
          description: "Inner critique",
          agent_type: "rubber-duck",
          name: "inner-agent",
          prompt: "Find blind spots",
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const innerStart = inner.find(
      (event): event is Extract<(typeof inner)[number], { type: "item.started" }> =>
        event.type === "item.started",
    )!;
    expect(innerStart.parentItemId).toBe(outerItemId);
    const innerItemId = innerStart.itemId;

    const innerChild = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Inspecting the path handling." },
      }),
      state,
    );
    expect((innerChild[0] as { parentItemId?: string }).parentItemId).toBe(innerItemId);

    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-inner",
        status: "completed",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    const outerChild = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-outer-shell",
        title: "shell exec",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "pnpm run test" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const outerStart = outerChild.find(
      (event): event is Extract<(typeof outerChild)[number], { type: "item.started" }> =>
        event.type === "item.started",
    );
    expect(outerStart?.parentItemId).toBe(outerItemId);
  });

  it("keeps explicitly top-level concurrent subagents as siblings", () => {
    const state = createAcpMapperState("t-sibling-subagents");
    const first = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-sibling-a",
        title: "Sibling A",
        status: "in_progress",
        rawInput: { _toolName: "task", subagent_type: "Explore" },
        _meta: { [PORACODE_ACP_TOP_LEVEL_TOOL_CALL_META_KEY]: true },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const second = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-sibling-b",
        title: "Sibling B",
        status: "in_progress",
        rawInput: { _toolName: "task", subagent_type: "Explore" },
        _meta: { [PORACODE_ACP_TOP_LEVEL_TOOL_CALL_META_KEY]: true },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    expect(first[0]).not.toHaveProperty("parentItemId");
    expect(second[0]).not.toHaveProperty("parentItemId");
    expect(state.activeSubAgents).toHaveLength(2);
  });

  it("clears inferred ACP subagent parents at turn end", () => {
    const state = createAcpMapperState("t-subagent-reset");
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-reset",
        title: "Reset parent",
        status: "in_progress",
        rawInput: {
          description: "Reset parent",
          agent_type: "rubber-duck",
          name: "reset-agent",
          prompt: "Critique this plan",
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    closeOpenTurnItems(state);

    const nextTurn = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Fresh top-level reply." },
      }),
      state,
    );
    expect(nextTurn[0]).not.toHaveProperty("parentItemId");
  });

  it("maps opt-in ACP goal commands and normalized completion onto one goal item", () => {
    const state = createAcpMapperState("t-acp-goal");
    const started = mapAcpGoalSlashCommand("/goal set Verify Qoder rendering", state);
    const goalItemId = (started[0] as { itemId: string }).itemId;
    expect(started[0]).toMatchObject({
      type: "item.started",
      itemType: "goal",
      payload: { action: "set", objective: "Verify Qoder rendering", status: "active" },
    });

    expect(mapAcpGoalSlashCommand("/goal pause", state)[0]).toMatchObject({
      type: "item.updated",
      itemId: goalItemId,
      payload: { action: "updated", objective: "Verify Qoder rendering", status: "paused" },
    });
    expect(mapAcpGoalSlashCommand("/goal status", state)[0]).toMatchObject({
      type: "item.updated",
      itemId: goalItemId,
      payload: { action: "viewed", status: "paused" },
    });
    expect(mapAcpGoalSlashCommand("/goal resume", state)[0]).toMatchObject({
      type: "item.updated",
      itemId: goalItemId,
      payload: { action: "updated", status: "active" },
    });

    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-goal-complete",
        title: "Edit file",
        kind: "edit",
        status: "in_progress",
        rawInput: {
          status: "complete",
          _poracodeCanonicalGoal: { action: "updated", status: "complete" },
        },
        locations: [{ path: "file" }],
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(completed[0]).toMatchObject({
      type: "item.updated",
      itemId: goalItemId,
      payload: { action: "updated", objective: "Verify Qoder rendering", status: "complete" },
    });
    expect(
      completed.some((event) => event.type === "item.started" && event.itemType === "file_change"),
    ).toBe(false);

    expect(mapAcpGoalSlashCommand("/goal cancel", state)).toEqual([]);
    expect(mapAcpGoalSlashCommand("/goal clear", state)[0]).toMatchObject({
      type: "item.updated",
      itemId: goalItemId,
      payload: { action: "cleared" },
    });
  });

  it("preserves detached subagents across a foreground turn boundary", () => {
    const state = createAcpMapperState("t-detached-subagent");
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-detached",
        title: "Agent",
        status: "in_progress",
        rawInput: {
          _toolName: "task",
          subagent_type: "Explore",
          description: "Inspect mapping",
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const parentItemId = (started[0] as { itemId: string }).itemId;

    const detachedProgress = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-detached",
        title: "Launching background Explore agent: Inspect mapping",
        status: "in_progress",
        rawInput: {
          _toolName: "task",
          subagent_type: "Explore",
          description: "Inspect mapping",
          background: true,
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(detachedProgress).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        itemType: "assistant_message",
        parentItemId,
      }),
    );

    expect(closeOpenTurnItems(state)).toEqual([]);
    expect(state.toolCallItems.get("tc-detached")?.itemId).toBe(parentItemId);
    expect(state.activeSubAgents).toEqual([
      { toolCallId: "tc-detached", itemId: parentItemId, hasChildActivity: true },
    ]);

    const nextForegroundTurn = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "A separate foreground reply" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(nextForegroundTurn[0]).not.toHaveProperty("parentItemId");
    closeOpenTurnItems(state);

    const child = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Detached result" },
        _meta: { poracodeParentToolCallId: "tc-detached" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(child[0]).toMatchObject({
      type: "item.started",
      itemType: "assistant_message",
      parentItemId,
    });

    const parentReply = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Main agent summary" },
        _meta: {
          [PORACODE_ACP_NEW_ASSISTANT_ITEM_META_KEY]: true,
          [PORACODE_ACP_DETACHED_SUBAGENT_ACTIVITY_META_KEY]: "tc-detached",
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const parentReplyStart = parentReply.find((event) => event.type === "item.started");
    expect(parentReplyStart).toMatchObject({
      type: "item.started",
      itemType: "assistant_message",
    });
    expect(parentReplyStart).not.toHaveProperty("parentItemId");

    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-detached",
        status: "completed",
        rawInput: {
          _toolName: "task",
          subagent_type: "Explore",
          description: "Inspect mapping",
          background: true,
        },
        rawOutput: "Detached result",
        _meta: {
          [PORACODE_ACP_DETACHED_SUBAGENT_ACTIVITY_META_KEY]: "tc-detached",
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(completed.map((event) => event.type)).toEqual([
      "item.completed",
      "item.completed",
      "item.completed",
    ]);
    expect(
      completed.find((event) => "itemId" in event && event.itemId === parentItemId),
    ).toMatchObject({
      itemId: parentItemId,
      payload: { result: "Detached result" },
    });
    expect(state.activeSubAgents).toEqual([]);
  });

  it("uses update metadata to heal a missing file_change path", () => {
    const state = createAcpMapperState("t-fc-heal");
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-fc-heal",
        title: "edit symbol",
        kind: "edit",
        status: "in_progress",
        rawInput: { oldText: "before", newText: "after" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-fc-heal",
        title: "src/renderer/notifications.ts: function showToast => function showToast",
        kind: "edit",
        locations: [{ path: "src/renderer/notifications.ts" }],
        rawOutput: { ok: true },
        status: "completed",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const terminal = completed[0] as { type: string; payload: Record<string, unknown> };
    expect(terminal.type).toBe("item.completed");
    expect(terminal.payload.path).toBe("src/renderer/notifications.ts");
    expect(terminal.payload.result).toEqual({ ok: true });
  });

  it("uses update changes arrays to heal file_change path and diff summary", () => {
    const state = createAcpMapperState("t-fc-update-changes");
    const diff = "@@ -1 +1 @@\n-before\n+after\n";
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-fc-update-changes",
        title: "edit symbol",
        kind: "edit",
        status: "in_progress",
        rawInput: { oldText: "before", newText: "after" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-fc-update-changes",
        rawOutput: {
          changes: [
            {
              path: "src/foo.ts",
              kind: { type: "update", move_path: null },
              diff,
            },
          ],
        },
        status: "completed",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    const terminal = completed[0] as { type: string; payload: Record<string, unknown> };
    expect(terminal.type).toBe("item.completed");
    expect(terminal.payload).toMatchObject({
      path: "src/foo.ts",
      changeKind: "edit",
      diffSummary: { added: 1, removed: 1 },
      result: {
        changes: [
          {
            path: "src/foo.ts",
            kind: { type: "update", move_path: null },
            diff,
          },
        ],
      },
    });
  });

  it("keeps line removals inside an existing file as edits", () => {
    const state = createAcpMapperState("t-fc-line-delete");
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-fc-line-delete",
        title: "Delete line",
        kind: "delete",
        status: "in_progress",
        rawInput: {},
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    const diff = [
      "diff --git a/index.html b/index.html",
      "--- a/index.html",
      "+++ b/index.html",
      "@@ -51,7 +51,6 @@",
      "     <span>${task.text}</span>",
      "-    <button>bad</button>",
      "   </li>",
      "",
    ].join("\n");
    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-fc-line-delete",
        kind: "delete",
        rawOutput: diff,
        status: "completed",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    const terminal = completed[0] as { type: string; payload: Record<string, unknown> };
    expect(terminal.type).toBe("item.completed");
    expect(terminal.payload).toMatchObject({
      path: "index.html",
      changeKind: "edit",
      diffSummary: { added: 0, removed: 1 },
      result: diff,
    });
  });

  it("uses update new-file diffs to heal file_change kind", () => {
    const state = createAcpMapperState("t-fc-update-create-diff");
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-fc-update-create-diff",
        title: "Edit File",
        kind: "edit",
        status: "in_progress",
        rawInput: {},
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    const diff = [
      "diff --git a/index.html b/index.html",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/index.html",
      "@@ -0,0 +1,2 @@",
      "+<!DOCTYPE html>",
      "+<html></html>",
      "",
    ].join("\n");
    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-fc-update-create-diff",
        rawOutput: diff,
        status: "completed",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    const terminal = completed[0] as { type: string; payload: Record<string, unknown> };
    expect(terminal.type).toBe("item.completed");
    expect(terminal.payload).toMatchObject({
      path: "index.html",
      changeKind: "create",
      diffSummary: { added: 2, removed: 0 },
      result: diff,
    });
  });

  it("ignores null update locations so reducer merges keep the original file path", () => {
    const state = createAcpMapperState("t-fc-null");
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-fc-null",
        title: "src/foo.ts: function before => function after",
        kind: "edit",
        status: "in_progress",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-fc-null",
        locations: null,
        status: "completed",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const terminalPayload = (completed[0] as { payload: Record<string, unknown> }).payload;
    expect(terminalPayload).not.toHaveProperty("locations");
    expect(terminalPayload).not.toHaveProperty("path");
  });

  it("reroutes Copilot's `task_complete` tool call to an assistant_message", () => {
    // Copilot emits the end-of-turn wrap-up as a `tool_call` named
    // `task_complete`. It isn't a real tool — surface it as an assistant
    // message so it renders inline, not as a collapsed accordion. The
    // matching `tool_call_update` is suppressed (no ghost item update).
    const state = createAcpMapperState("t-tc");
    const summary = "Done. Here is what changed: ...";
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-summary",
        title: "task_complete",
        kind: "other",
        status: "in_progress",
        rawInput: { summary },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const itemId = expectAssistantTextStart(started.slice(0, 2), "t-tc", summary);
    expect(started.slice(2)).toEqual([{ type: "item.completed", threadId: "t-tc", itemId }]);
    expect(state.toolCallItems.has("tc-summary")).toBe(false);
    expect(state.suppressedToolCallIds.has("tc-summary")).toBe(true);

    const updated = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-summary",
        status: "completed",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(updated).toEqual([]);
    expect(state.suppressedToolCallIds.has("tc-summary")).toBe(false);
  });

  it("accepts a plain-string `task_complete` rawInput", () => {
    const state = createAcpMapperState("t-tc-str");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-str",
        title: "task_complete",
        rawInput: "All set.",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const itemId = expectAssistantTextStart(events.slice(0, 2), "t-tc-str", "All set.");
    expect(events.slice(2)).toEqual([{ type: "item.completed", threadId: "t-tc-str", itemId }]);
  });

  it("drops Gemini's `update_topic` tool call entirely", () => {
    // Gemini emits `update_topic` on nearly every user turn as a "think"-kind
    // meta-tool to label the current conversation topic. It produces no
    // user-facing artifact and would otherwise render as a collapsed accordion
    // sandwiched between the user message and the assistant reply, so the
    // mapper drops the `tool_call` and its terminal `tool_call_update`.
    const state = createAcpMapperState("t-topic");
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-topic",
        title: 'Update topic to: "Capabilities Overview"',
        kind: "think",
        status: "in_progress",
        rawInput: { title: "Capabilities Overview" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(started).toEqual([]);
    expect(state.toolCallItems.has("tc-topic")).toBe(false);
    expect(state.suppressedToolCallIds.has("tc-topic")).toBe(true);

    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-topic",
        status: "completed",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(completed).toEqual([]);
    expect(state.suppressedToolCallIds.has("tc-topic")).toBe(false);
  });

  it("also drops `update_topic` when the title is the raw tool name", () => {
    const state = createAcpMapperState("t-topic-raw");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-topic-raw",
        title: "update_topic",
        kind: "think",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(events).toEqual([]);
    expect(state.suppressedToolCallIds.has("tc-topic-raw")).toBe(true);
  });

  it("ignores unknown sessionUpdate kinds without throwing", () => {
    const state = createAcpMapperState("t-4");
    const events = mapAcpSessionUpdate(
      // Casting because session_info_update et al. aren't pulled from `update` lib types here.
      note({ sessionUpdate: "session_info_update" } as Parameters<
        typeof mapAcpSessionUpdate
      >[0]["update"]),
      state,
    );
    expect(events).toEqual([]);
  });

  it("maps usage_update into context usage", () => {
    const state = createAcpMapperState("t-usage");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "usage_update",
        used: 71_000,
        size: 200_000,
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    expect(events).toEqual([
      {
        type: "context.updated",
        threadId: "t-usage",
        usage: {
          usedTokens: 71_000,
          maxTokens: 200_000,
        },
      },
    ]);
  });

  it("decorates usage_update with a provider-annotated input/output breakdown", () => {
    const state = createAcpMapperState("t-usage-breakdown");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "usage_update",
        used: 12_733,
        size: 262_000,
        _meta: {
          [PORACODE_ACP_USAGE_BREAKDOWN_META_KEY]: { inputTokens: 12_659, outputTokens: 74 },
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    expect(events).toEqual([
      {
        type: "context.updated",
        threadId: "t-usage-breakdown",
        usage: {
          usedTokens: 12_733,
          maxTokens: 262_000,
          breakdown: [
            { id: "input", label: "Input", tokens: 12_659 },
            { id: "output", label: "Output", tokens: 74 },
          ],
        },
      },
    ]);
  });

  it("keeps usage_update without an annotation byte-identical to the prior shape", () => {
    const state = createAcpMapperState("t-usage-no-meta");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "usage_update",
        used: 71_000,
        size: 200_000,
        _meta: { unrelated: "value" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    expect(events).toEqual([
      {
        type: "context.updated",
        threadId: "t-usage-no-meta",
        usage: { usedTokens: 71_000, maxTokens: 200_000 },
      },
    ]);
  });

  it("drops a usage_update breakdown that does not sum to the authoritative used count", () => {
    const state = createAcpMapperState("t-usage-mismatch");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "usage_update",
        used: 12_733,
        size: 262_000,
        _meta: {
          [PORACODE_ACP_USAGE_BREAKDOWN_META_KEY]: { inputTokens: 12_000, outputTokens: 74 },
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    expect(events).toEqual([
      {
        type: "context.updated",
        threadId: "t-usage-mismatch",
        usage: { usedTokens: 12_733, maxTokens: 262_000 },
      },
    ]);
  });

  it("never lets injected breakdown metadata change occupancy", () => {
    const state = createAcpMapperState("t-usage-hostile");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "usage_update",
        // No authoritative `used`: a breakdown must not backfill it via its
        // sum. Cast through unknown: the wire can omit `used` even though the
        // SDK types require it.
        size: 262_000,
        _meta: {
          [PORACODE_ACP_USAGE_BREAKDOWN_META_KEY]: { inputTokens: 12_659, outputTokens: 74 },
        },
      } as unknown as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    expect(events).toEqual([
      {
        type: "context.updated",
        threadId: "t-usage-hostile",
        usage: { maxTokens: 262_000 },
      },
    ]);
  });

  it("maps a zero used count with an all-zero breakdown without breakdown entries", () => {
    const state = createAcpMapperState("t-usage-zero");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "usage_update",
        used: 0,
        size: 262_000,
        _meta: { [PORACODE_ACP_USAGE_BREAKDOWN_META_KEY]: { inputTokens: 0, outputTokens: 0 } },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );

    expect(events).toEqual([
      {
        type: "context.updated",
        threadId: "t-usage-zero",
        usage: { usedTokens: 0, maxTokens: 262_000 },
      },
    ]);
  });
});

describe("mapAcpPermissionRequest", () => {
  function seedToolCall(
    state: ReturnType<typeof createAcpMapperState>,
    toolCallId: string,
    rawInput: unknown,
    title = "Running command",
    kind = "execute",
  ) {
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId,
        title,
        kind,
        status: "in_progress",
        rawInput,
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
  }

  function permissionEvent(
    state: ReturnType<typeof createAcpMapperState>,
    toolCall: Record<string, unknown>,
    options: Array<{ optionId: string; name: string; kind: "allow_once" | "reject_once" }> = [
      { optionId: "allow", name: "Allow once", kind: "allow_once" },
    ],
  ) {
    return mapAcpPermissionRequest(
      {
        sessionId: "s1",
        toolCall,
        options,
      } as Parameters<typeof mapAcpPermissionRequest>[0],
      state,
      "acp-perm-meta",
    );
  }

  it("a request using same-tool command metadata", () => {
    const state = createAcpMapperState("t-perm-authoritative");
    seedToolCall(state, "tool-live", {
      command: "printf Q16_REAL > marker.txt",
      cwd: "/work",
    });
    const event = permissionEvent(state, {
      toolCallId: "tool-live",
      title: "Running command",
      kind: "execute",
    });
    expect(event).toEqual({
      type: "request.opened",
      threadId: "t-perm-authoritative",
      requestId: "acp-perm-meta",
      requestType: "command_execution_approval",
      payload: {
        summary: "Running command",
        details: {
          toolName: "execute",
          displayName: "command",
          input: {
            command: "printf Q16_REAL > marker.txt",
            cwd: "/work",
          },
        },
        options: [
          {
            optionId: "allow",
            label: "Allow once",
            description: undefined,
          },
        ],
      },
    });
  });

  it("a request with an explicit command overriding retained metadata", () => {
    const state = createAcpMapperState("t-perm-explicit");
    seedToolCall(state, "tool-live", { command: "from-state", cwd: "/state" });
    const event = permissionEvent(state, {
      toolCallId: "tool-live",
      title: "Running command",
      kind: "execute",
      rawInput: { command: "from-request" },
    });
    expect(event).toEqual({
      type: "request.opened",
      threadId: "t-perm-explicit",
      requestId: "acp-perm-meta",
      requestType: "command_execution_approval",
      payload: {
        summary: "Running command",
        details: {
          toolName: "execute",
          displayName: "command",
          input: {
            command: "from-request",
            cwd: "/state",
          },
        },
        options: [
          {
            optionId: "allow",
            label: "Allow once",
            description: undefined,
          },
        ],
      },
    });
  });

  it("a read request using the retained file path", () => {
    const state = createAcpMapperState("t-perm-path");
    seedToolCall(state, "tool-read", { file_path: "/outside/shot.png" }, "Read", "read");
    const event = permissionEvent(state, {
      toolCallId: "tool-read",
      title: "Read",
      kind: "read",
    });
    expect(event).toEqual({
      type: "request.opened",
      threadId: "t-perm-path",
      requestId: "acp-perm-meta",
      requestType: "tool_call_approval",
      payload: {
        summary: "Read",
        details: {
          toolName: "Read",
          input: {
            file_path: "/outside/shot.png",
          },
        },
        options: [
          {
            optionId: "allow",
            label: "Allow once",
            description: undefined,
          },
        ],
      },
    });
  });

  it("a command request with display text only", () => {
    const state = createAcpMapperState("t-perm-guess");
    seedToolCall(state, "tool-other", { command: "FOREIGN_COMMAND_SHOULD_NOT_APPEAR" });
    seedToolCall(state, "tool-placeholder", {});

    const guessed = permissionEvent(
      state,
      {
        toolCallId: "tool-placeholder",
        title: "Running command",
        kind: "execute",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "The user asked to run printf PRINTF_GUESS_SHOULD_NOT_APPEAR",
            },
          },
        ],
      },
      [
        {
          optionId: "allow",
          name: "Allow printf PRINTF_GUESS_SHOULD_NOT_APPEAR",
          kind: "allow_once",
        },
      ],
    );
    expect(guessed).toEqual({
      type: "request.opened",
      threadId: "t-perm-guess",
      requestId: "acp-perm-meta",
      requestType: "command_execution_approval",
      payload: {
        summary: "Running command",
        details: undefined,
        options: [
          {
            optionId: "allow",
            label: "Allow printf PRINTF_GUESS_SHOULD_NOT_APPEAR",
            description: undefined,
          },
        ],
      },
    });
  });

  it("a request with metadata only on another tool", () => {
    const state = createAcpMapperState("t-perm-guess");
    seedToolCall(state, "tool-other", { command: "FOREIGN_COMMAND_SHOULD_NOT_APPEAR" });
    seedToolCall(state, "tool-placeholder", {});

    const foreign = permissionEvent(state, {
      toolCallId: "tool-missing",
      title: "tool",
      kind: "other",
    });
    expect(foreign).toEqual({
      type: "request.opened",
      threadId: "t-perm-guess",
      requestId: "acp-perm-meta",
      requestType: "tool_call_approval",
      payload: {
        summary: "tool",
        details: {
          toolName: "tool",
          input: undefined,
        },
        options: [
          {
            optionId: "allow",
            label: "Allow once",
            description: undefined,
          },
        ],
      },
    });
  });

  it("drops background task wait text chunks without opening an assistant message", () => {
    const state = createAcpMapperState("t-wait-task");

    const events1 = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Waiting for commit background task to complete." },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(events1).toHaveLength(0);
    expect(state.openAssistantItemId).toBeUndefined();

    const events2 = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Waiting for the git commit background task to finish." },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(events2).toHaveLength(0);
    expect(state.openAssistantItemId).toBeUndefined();
  });

  it("converts <thinking> blocks inside agent_message_chunk into reasoning items", () => {
    const state = createAcpMapperState("t-thinking-msg");

    // Chunk 1: starts thinking
    const events1 = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "<thinking>I need to check the status." },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(state.inThinkingBlock).toBe(true);
    expect(state.openAssistantItemId).toBeUndefined();
    expect(state.openReasoningItemId).toBeDefined();
    expect(events1).toEqual([
      {
        type: "item.started",
        threadId: "t-thinking-msg",
        itemId: state.openReasoningItemId,
        itemType: "reasoning",
      },
      {
        type: "content.delta",
        threadId: "t-thinking-msg",
        itemId: state.openReasoningItemId,
        stream: "reasoning_text",
        delta: "I need to check the status.",
      },
    ]);

    const reasoningId = state.openReasoningItemId;
    expect(reasoningId).toMatch(
      /^reason-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );

    // Chunk 2: finishes thinking and begins assistant message
    const events2 = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "</thinking>Here is the result." },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(state.inThinkingBlock).toBe(false);
    expect(state.openReasoningItemId).toBeUndefined();
    expect(state.openAssistantItemId).toBeDefined();

    expect(events2[0]).toEqual({
      type: "item.completed",
      threadId: "t-thinking-msg",
      itemId: reasoningId,
    });
    const assistantId = expectAssistantTextStart(
      events2.slice(1),
      "t-thinking-msg",
      "Here is the result.",
    );
    expect(state.openAssistantItemId).toBe(assistantId);
  });

  it("swallows background task wait text inside <thinking> blocks without emitting reasoning or assistant items", () => {
    const state = createAcpMapperState("t-thinking-wait");

    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "<thinking>\nWaiting for commit background task to complete.\n</thinking>",
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(events).toHaveLength(0);
    expect(state.openAssistantItemId).toBeUndefined();
    expect(state.openReasoningItemId).toBeUndefined();
  });
});

describe("extension lifecycle hooks", () => {
  it("lets an extension observe every update and emits its events first", () => {
    const seen: string[] = [];
    const state = createAcpMapperState("t-observe", {
      id: "test.observe",
      observeSessionUpdate({ update }) {
        seen.push(update.sessionUpdate);
        return [{ type: "item.completed", threadId: "t-observe", itemId: "settled" }];
      },
    });
    const events = mapAcpSessionUpdate(
      note({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } }),
      state,
    );
    expect(seen).toEqual(["agent_message_chunk"]);
    expect(events[0]).toEqual(
      expect.objectContaining({ type: "item.completed", itemId: "settled" }),
    );
    expect(events.some((event) => event.type === "item.started")).toBe(true);
  });
});

describe("user-attachment read image suppression", () => {
  it("omits payload.images for ACP read calls targeting Poracode attachments", () => {
    const state = createAcpMapperState("t-att-read");
    const attachmentPath = "/Users/me/.poracode/attachments/draft-abc/Image 1.png";
    state.resolveLocalImage = () => "data:image/png;base64,iVBORw0KGgo=";
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "read-att",
        title: "Read Image 1.png",
        kind: "read",
        status: "completed",
        locations: [{ path: attachmentPath }],
        content: [
          {
            type: "content",
            content: { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
          },
        ],
      }),
      state,
    );
    const started = events.find((e) => e.type === "item.started") as
      | { payload: Record<string, unknown> }
      | undefined;
    expect(started?.payload.images).toBeUndefined();
  });
});

describe("late tool results and MCP classification", () => {
  it("classifies canonical MCP tool calls as tool_call despite edit-like titles", () => {
    const state = createAcpMapperState("t-mcp-classification");
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "mcp-1",
        title: "Create incident report",
        kind: "other",
        status: "in_progress",
        rawInput: { query: "x" },
        _meta: { poracodeToolName: "mcp__github__create_issue" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(events[0]).toMatchObject({
      type: "item.started",
      itemType: "tool_call",
      payload: {
        name: "mcp__github__create_issue",
        kind: "other",
        args: { query: "x" },
      },
    });
  });

  it("merges a late result onto a completed tool call without a result as item.updated", () => {
    const state = createAcpMapperState("t-late-tool-result");
    const first = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-late",
        title: "Run: pwd",
        kind: "execute",
        status: "failed",
        rawInput: { command: "pwd" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const itemId = startedItemId(first, "t-late-tool-result");
    expect(first.map((event) => event.type)).toEqual(["item.started", "item.completed"]);

    const late = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-late",
        status: "completed",
        rawOutput: "/w\n",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(late).toContainEqual(
      expect.objectContaining({
        type: "item.updated",
        itemId,
        payload: expect.objectContaining({
          status: "success",
          result: "/w\n",
        }),
      }),
    );
    expect(late.some((event) => event.type === "item.completed")).toBe(false);
  });

  it("prefers opening rawOutput over the terminal-by-command fallback", () => {
    const state = createAcpMapperState("t-open-raw-command");
    state.resolveTerminalOutputByCommand = () => "terminal output";
    const events = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-open-command",
        title: "Run: echo hi",
        kind: "execute",
        status: "completed",
        rawInput: { command: "echo hi" },
        rawOutput: "final output",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        payload: expect.objectContaining({ status: "success", result: "final output" }),
      }),
    );
  });

  it("deduplicates a resent terminal todo_write frame after the plan completed", () => {
    const state = createAcpMapperState("t-todo-resent");
    const todos = [
      { content: "Step A", status: "completed" },
      { content: "Step B", status: "completed" },
    ];
    const first = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-resent",
        title: "todo_write",
        kind: "other",
        status: "completed",
        rawInput: { todos },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(first.filter((event) => event.type === "item.started")).toHaveLength(1);
    expect(first.filter((event) => event.type === "item.completed")).toHaveLength(1);

    for (let resend = 0; resend < 2; resend += 1) {
      const event = mapAcpSessionUpdate(
        note({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-resent",
          title: "todo_write",
          status: "completed",
          rawInput: { todos },
        } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
        state,
      );
      expect(event).toEqual([]);
    }
  });

  it("keeps a detached subagent's pending child tool row across a turn boundary", () => {
    const state = createAcpMapperState("t-detached-child");
    const parent = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "parent-sub",
        title: "Subagent",
        kind: "other",
        status: "in_progress",
        rawInput: { subagent_type: "research" },
        _meta: {
          [PORACODE_ACP_TOP_LEVEL_TOOL_CALL_META_KEY]: true,
          [PORACODE_ACP_DETACHED_SUBAGENT_META_KEY]: true,
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(parent[0]).toMatchObject({ type: "item.started", itemType: "tool_call" });

    const child = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "child-read",
        title: "Read a.ts",
        kind: "read",
        status: "in_progress",
        rawInput: { path: "a.ts" },
        _meta: {
          [PORACODE_ACP_PARENT_TOOL_CALL_ID_META_KEY]: "parent-sub",
          [PORACODE_ACP_DETACHED_SUBAGENT_ACTIVITY_META_KEY]: "parent-sub",
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const childItemId = startedItemId(child, "t-detached-child");
    const closed = closeOpenTurnItems(state, { preservePlan: true });
    expect(closed.some((event) => "itemId" in event && event.itemId === childItemId)).toBe(false);

    const late = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "child-read",
        status: "completed",
        rawOutput: "1: export {};",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(late).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        itemId: childItemId,
        payload: expect.objectContaining({
          status: "success",
          result: "1: export {};",
        }),
      }),
    );
  });

  it("deduplicates a repeated terminal todo_write tool_call notification", () => {
    const state = createAcpMapperState("t-todo-repeated-tool-call");
    const payload = {
      sessionUpdate: "tool_call",
      toolCallId: "tc-repeated",
      title: "todo_write",
      kind: "other",
      status: "completed",
      rawInput: {
        todos: [
          { content: "Step A", status: "completed" },
          { content: "Step B", status: "completed" },
        ],
      },
    } as Parameters<typeof mapAcpSessionUpdate>[0]["update"];
    const first = mapAcpSessionUpdate(note(payload), state);
    expect(first.filter((event) => event.type === "item.started")).toHaveLength(1);
    expect(first.filter((event) => event.type === "item.completed")).toHaveLength(1);
    expect(mapAcpSessionUpdate(note(payload), state)).toEqual([]);
  });

  it("closes nested subagents and removes them from activeSubAgents when the parent completes", () => {
    const state = createAcpMapperState("t-nested-subagent-close");
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "parent-sub",
        title: "Parent agent",
        kind: "other",
        status: "in_progress",
        rawInput: { subagent_type: "research" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "child-sub",
        title: "Child agent",
        kind: "other",
        status: "in_progress",
        rawInput: { subagent_type: "research" },
        _meta: {
          [PORACODE_ACP_PARENT_TOOL_CALL_ID_META_KEY]: "parent-sub",
          [PORACODE_ACP_DETACHED_SUBAGENT_ACTIVITY_META_KEY]: "parent-sub",
        },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(state.activeSubAgents.map((active) => active.toolCallId)).toEqual([
      "parent-sub",
      "child-sub",
    ]);

    const completed = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "parent-sub",
        status: "completed",
        rawOutput: "done",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(completed).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        payload: expect.objectContaining({ status: "success" }),
      }),
    );
    expect(state.activeSubAgents).toEqual([]);

    const topLevel = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "later-top-level",
        title: "Read b.ts",
        kind: "read",
        status: "in_progress",
        rawInput: { path: "b.ts" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(topLevel[0]).not.toHaveProperty("parentItemId");
  });

  it("treats a settled result-bearing update without status as terminal success", () => {
    const state = createAcpMapperState("t-settled-no-status");
    const started = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call",
        toolCallId: "tc-settled-no-status",
        title: "Run: pwd",
        kind: "execute",
        status: "failed",
        rawInput: { command: "pwd" },
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    const itemId = startedItemId(started, "t-settled-no-status");
    const late = mapAcpSessionUpdate(
      note({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-settled-no-status",
        rawOutput: "/w\n",
      } as Parameters<typeof mapAcpSessionUpdate>[0]["update"]),
      state,
    );
    expect(late).toContainEqual(
      expect.objectContaining({
        type: "item.updated",
        itemId,
        payload: expect.objectContaining({ status: "success", result: "/w\n" }),
      }),
    );
    expect(state.settledToolCallItems.has("tc-settled-no-status")).toBe(false);
  });
});
