// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { Thread } from "@/shared/contracts";
import type { AppStoreState } from "@/renderer/state/appStore";
import { applyRuntimeEventsToState } from "@/renderer/state/slices/runtimeEventReducer";
import {
  readRuntimeStructuralChangeHint,
  recordRuntimeStructuralChangeHint,
} from "@/renderer/state/runtimeStructuralChanges";
import {
  __terminalSubAgentIndexScanCountForTest,
  selectActiveNativeSubAgentThreadIds,
  selectActiveSubAgentParentItemIds,
  selectTerminalSubAgentParentItemIds,
  selectTerminalSubAgentParentItemsInView,
  selectThreadHasActiveNativeSubAgent,
} from "@/renderer/state/subAgentSelectors";
import { runtimeHistoryBoundary } from "@/renderer/state/runtimeHistoryBoundary";
import type { ThreadHistoryIndexEntry } from "@/renderer/state/threadHistoryIndexStore";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import {
  clearRuntimeItemStoreSelectorCacheForThread,
  selectAssistantTurnRowState,
  selectChatScrollAnchor,
  selectChildTimelineEntries,
  selectCompletedTurnsByAnchorItem,
  selectMostRecentDisplayableCompletedTurn,
  selectThreadUserAttachmentImagePaths,
  selectVisibleThreadRuntimeItemIds,
  selectVisibleThreadTimelineEntries,
} from "./chatPaneSelectors";

describe("chatPaneSelectors", () => {
  it("keeps a child timeline stable for sibling arrivals, but updates child membership and grouping", () => {
    const threadId = "child-isolation";
    let state = {
      runtimeStructuralVersionByThread: { [threadId]: 1 },
      runtimeItemIdsByThread: { [threadId]: ["child"] },
      runtimeItemsByIdByThread: {
        [threadId]: {
          child: {
            id: "child",
            parentItemId: "parent",
            type: "command_execution",
            state: "completed",
            payload: { command: "echo test" },
            streams: {},
          },
        },
      },
    } as unknown as AppStoreState;
    const first = selectChildTimelineEntries(state, threadId, "parent");
    state = {
      ...state,
      ...applyRuntimeEventsToState(state, threadId, [
        {
          type: "item.started",
          threadId,
          itemId: "sibling",
          itemType: "command_execution",
          payload: { command: "echo sibling" },
        },
      ]),
    };
    expect(selectChildTimelineEntries(state, threadId, "parent")).toBe(first);
    state = {
      ...state,
      ...applyRuntimeEventsToState(state, threadId, [
        {
          type: "item.started",
          threadId,
          itemId: "child-2",
          parentItemId: "parent",
          itemType: "command_execution",
          payload: { command: "echo child" },
        },
      ]),
    };
    const appended = selectChildTimelineEntries(state, threadId, "parent");
    expect(appended).not.toBe(first);
    expect(appended).toEqual([
      { kind: "tool_call_group", id: "tool-call-group:child", itemIds: ["child", "child-2"] },
    ]);
  });

  it("promotes a completed MCP App out of a tool group without changing its item ID", () => {
    const threadId = "visual-group";
    let state = {
      threads: [],
      runtimeRequestsByThread: {},
      runtimeContextByThread: {},
      runtimeCompletedTurnsByThread: {},
      runtimeOpenTurnByThread: {},
      runtimeStructuralVersionByThread: { [threadId]: 0 },
      runtimeItemIdsByThread: { [threadId]: ["read", "chart"] },
      runtimeItemsByIdByThread: {
        [threadId]: {
          read: {
            id: "read",
            type: "tool_call",
            state: "completed",
            payload: { name: "read", status: "success" },
            streams: {},
          },
          chart: {
            id: "chart",
            type: "mcp_tool_call",
            state: "started",
            payload: { name: "chart", status: "running" },
            streams: {},
          },
        },
      },
    } as unknown as AppStoreState;
    expect(selectVisibleThreadTimelineEntries(state, threadId)[0]?.kind).toBe("tool_call_group");
    state = {
      ...state,
      ...applyRuntimeEventsToState(state, threadId, [
        {
          type: "item.completed",
          threadId,
          itemId: "chart",
          payload: {
            status: "success",
            result: {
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
            },
          },
        },
      ]),
    };
    expect(selectVisibleThreadTimelineEntries(state, threadId)).toEqual([
      { kind: "item", id: "read" },
      { kind: "item", id: "chart" },
    ]);
  });

  it("parses subagent children with the same visibility and grouping rules as the main thread", () => {
    const state = {
      runtimeItemIdsByThread: {
        t1: ["parent", "command-1", "plan", "command-2", "error", "assistant", "other"],
      },
      runtimeItemsByIdByThread: {
        t1: {
          parent: {
            id: "parent",
            type: "tool_call",
            state: "started",
            payload: { name: "Task", status: "running", isSubAgent: true },
            streams: {},
          },
          "command-1": {
            id: "command-1",
            parentItemId: "parent",
            type: "command_execution",
            state: "completed",
            payload: { command: "pnpm run typecheck" },
            streams: {},
          },
          plan: {
            id: "plan",
            parentItemId: "parent",
            type: "plan",
            state: "completed",
            streams: { plan_text: "internal plan" },
          },
          "command-2": {
            id: "command-2",
            parentItemId: "parent",
            type: "command_execution",
            state: "completed",
            payload: { command: "pnpm run lint" },
            streams: {},
          },
          error: {
            id: "error",
            parentItemId: "parent",
            type: "error",
            state: "completed",
            payload: { message: "hidden error row" },
            streams: {},
          },
          assistant: {
            id: "assistant",
            parentItemId: "parent",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "Child result" },
          },
          other: {
            id: "other",
            parentItemId: "different-parent",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "Unrelated" },
          },
        },
      },
      runtimeStructuralVersionByThread: { t1: 1 },
    } as unknown as AppStoreState;

    expect(selectChildTimelineEntries(state, "t1", "parent")).toEqual([
      {
        kind: "tool_call_group",
        id: "tool-call-group:command-1",
        itemIds: ["command-1", "command-2"],
      },
      { kind: "item", id: "assistant" },
    ]);
  });

  it("hides persisted open-request items from the visible transcript", () => {
    const state = {
      runtimeItemIdsByThread: { t1: ["assistant", "pending_request:req-1"] },
      runtimeItemsByIdByThread: {
        t1: {
          assistant: {
            id: "assistant",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "Let me ask you something" },
          },
          "pending_request:req-1": {
            id: "pending_request:req-1",
            type: "pending_request",
            state: "started",
            payload: {
              requestId: "req-1",
              requestType: "tool_user_input",
              payload: { summary: "Which framework?" },
            },
            streams: {},
          },
        },
      },
      runtimeStructuralVersionByThread: { t1: 1 },
    } as unknown as AppStoreState;

    expect(selectVisibleThreadTimelineEntries(state, "t1")).toEqual([
      { kind: "item", id: "assistant" },
    ]);
  });

  it("anchors the main chat to its visible tail instead of a hidden subagent child", () => {
    const state = {
      runtimeItemIdsByThread: { t1: ["parent", "assistant", "child"] },
      runtimeItemsByIdByThread: {
        t1: {
          parent: {
            id: "parent",
            type: "tool_call",
            state: "completed",
            payload: { name: "spawnAgent", status: "success", isSubAgent: true },
            streams: {},
          },
          assistant: {
            id: "assistant",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "Parent result" },
          },
          child: {
            id: "child",
            parentItemId: "parent",
            type: "assistant_message",
            state: "updated",
            streams: { assistant_text: "Hidden child output" },
          },
        },
      },
    } as unknown as AppStoreState;

    expect(selectChatScrollAnchor(state, "t1")).toBe("assistant:13:completed");
  });

  it("keeps completed reasoning items in the transcript so the user can expand them later", () => {
    // The `Reasoning` component renders a collapsed "Thought" disclosure for
    // completed items with text. Filtering them out here would erase that
    // affordance entirely.
    const state = {
      runtimeItemIdsByThread: {
        t1: ["user-1", "reasoning-1", "assistant-1"],
      },
      runtimeItemsByIdByThread: {
        t1: {
          "user-1": {
            id: "user-1",
            type: "user_message",
            state: "completed",
            streams: {},
          },
          "reasoning-1": {
            id: "reasoning-1",
            type: "reasoning",
            state: "completed",
            streams: { reasoning_text: "thinking" },
          },
          "assistant-1": {
            id: "assistant-1",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "done" },
          },
        },
      },
    } as unknown as AppStoreState;

    expect(selectVisibleThreadRuntimeItemIds(state, "t1")).toEqual([
      "user-1",
      "reasoning-1",
      "assistant-1",
    ]);
  });

  it("hides completed assistant messages with no renderable content", () => {
    const state = {
      runtimeItemIdsByThread: {
        t1: [
          "empty",
          "whitespace",
          "payload-whitespace",
          "payload-empty-with-stream",
          "streaming",
          "stream-text",
          "payload-text",
          "payload-image",
          "unflagged-whitespace-payload-with-stream",
        ],
      },
      runtimeItemsByIdByThread: {
        t1: {
          empty: {
            id: "empty",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "" },
          },
          // Factory Droid persists "\n\n" stream-boundary chunks as assistant rows.
          whitespace: {
            id: "whitespace",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "\n\n" },
          },
          "payload-whitespace": {
            id: "payload-whitespace",
            type: "assistant_message",
            state: "completed",
            payload: { content: [{ kind: "text", text: "\n" }] },
            streams: {},
          },
          "payload-empty-with-stream": {
            id: "payload-empty-with-stream",
            type: "assistant_message",
            state: "completed",
            payload: { content: [{ kind: "text", text: "" }], displayAuthoritative: true },
            streams: { assistant_text: "suppressed original" },
          },
          streaming: {
            id: "streaming",
            type: "assistant_message",
            state: "started",
            streams: {},
          },
          "stream-text": {
            id: "stream-text",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "answer" },
          },
          "payload-text": {
            id: "payload-text",
            type: "assistant_message",
            state: "completed",
            payload: { content: [{ kind: "text", text: "payload answer" }] },
            streams: {},
          },
          "payload-image": {
            id: "payload-image",
            type: "assistant_message",
            state: "completed",
            payload: {
              content: [
                { kind: "image", mimeType: "image/png", dataUrl: "data:image/png;base64,eA==" },
              ],
            },
            streams: {},
          },
          // Without the authoritative flag a whitespace-only payload must not
          // hide real streamed text (stream-first providers).
          "unflagged-whitespace-payload-with-stream": {
            id: "unflagged-whitespace-payload-with-stream",
            type: "assistant_message",
            state: "completed",
            payload: { content: [{ kind: "text", text: "\n\n" }] },
            streams: { assistant_text: "real streamed answer" },
          },
        },
      },
    } as unknown as AppStoreState;

    expect(selectVisibleThreadRuntimeItemIds(state, "t1")).toEqual([
      "streaming",
      "stream-text",
      "payload-text",
      "payload-image",
      "unflagged-whitespace-payload-with-stream",
    ]);
  });

  it("keeps plan and goal runtime items out of the inline transcript", () => {
    const state = {
      runtimeItemIdsByThread: {
        t1: ["assistant-1", "plan-1", "goal-1", "plan-2", "assistant-2"],
      },
      runtimeItemsByIdByThread: {
        t1: {
          "assistant-1": {
            id: "assistant-1",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "before" },
          },
          "plan-1": {
            id: "plan-1",
            type: "plan",
            state: "updated",
            streams: { plan_text: "- [ ] Build dock" },
          },
          "goal-1": {
            id: "goal-1",
            type: "goal",
            state: "completed",
            payload: { action: "set", objective: "Ship goal dock", status: "active" },
            streams: {},
          },
          "plan-2": {
            id: "plan-2",
            type: "plan",
            state: "updated",
            streams: { plan_text: "- [ ] Keep dock only" },
          },
          "assistant-2": {
            id: "assistant-2",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "after" },
          },
        },
      },
    } as unknown as AppStoreState;

    expect(selectVisibleThreadRuntimeItemIds(state, "t1")).toEqual(["assistant-1", "assistant-2"]);
  });

  it("defers unnamed tool calls until an update provides a display name", () => {
    const itemIds = ["assistant-1", "tool-1"];
    const unnamedItems = {
      "assistant-1": {
        id: "assistant-1",
        type: "assistant_message",
        state: "completed",
        streams: { assistant_text: "before" },
      },
      "tool-1": {
        id: "tool-1",
        type: "tool_call",
        state: "started",
        payload: { status: "running" },
        streams: {},
      },
    };
    const unnamedState = {
      runtimeItemIdsByThread: { deferred: itemIds },
      runtimeItemsByIdByThread: { deferred: unnamedItems },
      runtimeStructuralVersionByThread: { deferred: 1 },
    } as unknown as AppStoreState;
    const namedState = {
      ...unnamedState,
      runtimeItemsByIdByThread: {
        deferred: {
          ...unnamedItems,
          "tool-1": {
            ...unnamedItems["tool-1"],
            state: "updated",
            payload: { name: "Read", status: "running" },
          },
        },
      },
      runtimeStructuralVersionByThread: { deferred: 2 },
    } as unknown as AppStoreState;

    expect(selectVisibleThreadRuntimeItemIds(unnamedState, "deferred")).toEqual(["assistant-1"]);
    expect(selectVisibleThreadTimelineEntries(unnamedState, "deferred")).toEqual([
      { kind: "item", id: "assistant-1" },
    ]);
    expect(selectVisibleThreadRuntimeItemIds(namedState, "deferred")).toEqual(itemIds);
    expect(selectVisibleThreadTimelineEntries(namedState, "deferred")).toEqual([
      { kind: "item", id: "assistant-1" },
      { kind: "item", id: "tool-1" },
    ]);
  });

  it.each([
    { name: "AskUserQuestion", title: "AskUserQuestion" },
    { name: "AskUser", title: "AskUser" },
  ])("hides $name tool rows after a late ACP name update", ({ name, title }) => {
    const itemIds = ["assistant-1", "tool-question", "answer-1"];
    const state = {
      runtimeItemIdsByThread: { question: itemIds },
      runtimeItemsByIdByThread: {
        question: {
          "assistant-1": {
            id: "assistant-1",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "Choose one" },
          },
          "tool-question": {
            id: "tool-question",
            type: "tool_call",
            state: "completed",
            payload: { name, title, status: "success" },
            streams: {},
          },
          "answer-1": {
            id: "answer-1",
            type: "question_answer",
            state: "completed",
            payload: { questions: [] },
            streams: {},
          },
        },
      },
      runtimeStructuralVersionByThread: { question: 1 },
    } as unknown as AppStoreState;

    expect(selectVisibleThreadRuntimeItemIds(state, "question")).toEqual([
      "assistant-1",
      "answer-1",
    ]);
    expect(selectVisibleThreadTimelineEntries(state, "question")).toEqual([
      { kind: "item", id: "assistant-1" },
      { kind: "item", id: "answer-1" },
    ]);
  });

  it("groups adjacent tool calls into one timeline entry", () => {
    const state = {
      runtimeItemIdsByThread: {
        t1: ["assistant-1", "tool-1", "mcp-1", "image-1", "command-1", "assistant-2", "tool-3"],
      },
      runtimeItemsByIdByThread: {
        t1: {
          "assistant-1": {
            id: "assistant-1",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "before" },
          },
          "tool-1": {
            id: "tool-1",
            type: "tool_call",
            state: "completed",
            payload: { name: "Viewing src/a.ts", status: "success" },
            streams: {},
          },
          "mcp-1": {
            id: "mcp-1",
            type: "mcp_tool_call",
            state: "completed",
            payload: { name: "mcp__github__search", status: "success" },
            streams: {},
          },
          "image-1": {
            id: "image-1",
            type: "image_view",
            state: "completed",
            payload: { name: "ViewImage", status: "success", args: { path: "screen.png" } },
            streams: {},
          },
          "command-1": {
            id: "command-1",
            type: "command_execution",
            state: "completed",
            payload: { command: "pnpm run lint" },
            streams: {},
          },
          "assistant-2": {
            id: "assistant-2",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "after" },
          },
          "tool-3": {
            id: "tool-3",
            type: "tool_call",
            state: "completed",
            payload: { name: "Viewing src/b.ts", status: "success" },
            streams: {},
          },
        },
      },
    } as unknown as AppStoreState;

    expect(selectVisibleThreadTimelineEntries(state, "t1")).toEqual([
      { kind: "item", id: "assistant-1" },
      {
        kind: "tool_call_group",
        id: "tool-call-group:tool-1",
        itemIds: ["tool-1", "mcp-1", "image-1", "command-1"],
      },
      { kind: "item", id: "assistant-2" },
      { kind: "item", id: "tool-3" },
    ]);
  });

  it("rebuilds only the live timeline tail across an item lifecycle", () => {
    const threadId = "incremental-tail";
    const itemIds = Array.from({ length: 256 }, (_, index) => `assistant-${index}`);
    const items = Object.fromEntries(
      itemIds.map((id) => [
        id,
        {
          id,
          type: "assistant_message",
          state: "completed",
          streams: { assistant_text: id },
        },
      ]),
    );
    let state = {
      runtimeItemIdsByThread: { [threadId]: itemIds },
      runtimeItemsByIdByThread: { [threadId]: items },
      runtimeRequestsByThread: {},
      runtimeContextByThread: {},
      runtimeStructuralVersionByThread: { [threadId]: 1 },
      runtimeCompletedTurnsByThread: {},
      runtimeOpenTurnByThread: {},
      threads: [],
    } as unknown as AppStoreState;
    const initial = selectVisibleThreadTimelineEntries(state, threadId);

    state = {
      ...state,
      ...applyRuntimeEventsToState(state, threadId, [
        {
          type: "item.started",
          threadId,
          itemId: "tool-live",
          itemType: "tool_call",
          payload: { name: "Read", status: "running" },
        },
      ]),
    } as AppStoreState;
    const started = selectVisibleThreadTimelineEntries(state, threadId);
    expect(started[0]).toBe(initial[0]);
    expect(started.at(-1)).toEqual({ kind: "item", id: "tool-live" });

    state = {
      ...state,
      ...applyRuntimeEventsToState(state, threadId, [
        {
          type: "item.updated",
          threadId,
          itemId: "tool-live",
          payload: { name: "Read src/app.ts", status: "running" },
        },
      ]),
    } as AppStoreState;
    const updated = selectVisibleThreadTimelineEntries(state, threadId);
    expect(updated[0]).toBe(initial[0]);
    expect(updated.at(-1)).toEqual({ kind: "item", id: "tool-live" });

    state = {
      ...state,
      ...applyRuntimeEventsToState(state, threadId, [
        {
          type: "item.completed",
          threadId,
          itemId: "tool-live",
          payload: { status: "success" },
        },
      ]),
    } as AppStoreState;
    const completed = selectVisibleThreadTimelineEntries(state, threadId);
    expect(completed[0]).toBe(initial[0]);
    expect(completed.at(-1)).toEqual({ kind: "item", id: "tool-live" });
  });

  it("rebuilds a live parent row when an appended subagent child nests under it", () => {
    const threadId = "incremental-child";
    let state = {
      runtimeItemIdsByThread: { [threadId]: ["tool-1", "parent"] },
      runtimeItemsByIdByThread: {
        [threadId]: {
          "tool-1": {
            id: "tool-1",
            type: "tool_call",
            state: "completed",
            payload: { name: "Read", status: "success" },
            streams: {},
          },
          parent: {
            id: "parent",
            type: "tool_call",
            state: "started",
            payload: { name: "Custom tool", status: "running" },
            streams: {},
          },
        },
      },
      runtimeRequestsByThread: {},
      runtimeContextByThread: {},
      runtimeStructuralVersionByThread: { [threadId]: 1 },
      runtimeCompletedTurnsByThread: {},
      runtimeOpenTurnByThread: {},
      threads: [],
    } as unknown as AppStoreState;
    expect(selectVisibleThreadTimelineEntries(state, threadId)).toEqual([
      {
        kind: "tool_call_group",
        id: "tool-call-group:tool-1",
        itemIds: ["tool-1", "parent"],
      },
    ]);

    state = {
      ...state,
      ...applyRuntimeEventsToState(state, threadId, [
        {
          type: "item.started",
          threadId,
          itemId: "child",
          itemType: "assistant_message",
          parentItemId: "parent",
        },
      ]),
    } as AppStoreState;

    expect(selectVisibleThreadTimelineEntries(state, threadId)).toEqual([
      { kind: "item", id: "tool-1" },
      { kind: "item", id: "parent" },
    ]);
  });

  it("falls back to a full projection after skipping structural versions", () => {
    const threadId = "skipped-versions";
    const itemIds = Array.from({ length: 256 }, (_, index) => `assistant-${index}`);
    const items = Object.fromEntries(
      itemIds.map((id, index) => [
        id,
        {
          id,
          type: "assistant_message",
          state: "completed",
          streams: { assistant_text: index === 0 ? "" : id },
        },
      ]),
    );
    let state = {
      runtimeItemIdsByThread: { [threadId]: itemIds },
      runtimeItemsByIdByThread: { [threadId]: items },
      runtimeRequestsByThread: {},
      runtimeContextByThread: {},
      runtimeStructuralVersionByThread: { [threadId]: 1 },
      runtimeCompletedTurnsByThread: {},
      runtimeOpenTurnByThread: {},
      threads: [],
    } as unknown as AppStoreState;
    expect(selectVisibleThreadRuntimeItemIds(state, threadId)).not.toContain("assistant-0");

    for (const [itemId, text] of [
      ["assistant-0", "now visible"],
      ["assistant-255", "tail changed"],
    ] as const) {
      state = {
        ...state,
        ...applyRuntimeEventsToState(state, threadId, [
          {
            type: "item.updated",
            threadId,
            itemId,
            payload: { content: [{ kind: "text", text }] },
          },
        ]),
      } as AppStoreState;
    }

    expect(selectVisibleThreadRuntimeItemIds(state, threadId)).toContain("assistant-0");
  });

  it("recomputes child parents when an empty child is removed", () => {
    const threadId = "removed-child";
    let state = {
      runtimeItemIdsByThread: { [threadId]: ["tool-1", "parent"] },
      runtimeItemsByIdByThread: {
        [threadId]: {
          "tool-1": {
            id: "tool-1",
            type: "tool_call",
            state: "completed",
            payload: { name: "Read", status: "success" },
            streams: {},
          },
          parent: {
            id: "parent",
            type: "tool_call",
            state: "completed",
            payload: { name: "Custom tool", status: "success" },
            streams: {},
          },
        },
      },
      runtimeRequestsByThread: {},
      runtimeContextByThread: {},
      runtimeStructuralVersionByThread: { [threadId]: 1 },
      runtimeCompletedTurnsByThread: {},
      runtimeOpenTurnByThread: {},
      threads: [],
    } as unknown as AppStoreState;
    state = {
      ...state,
      ...applyRuntimeEventsToState(state, threadId, [
        {
          type: "item.started",
          threadId,
          itemId: "child",
          itemType: "reasoning",
          parentItemId: "parent",
        },
      ]),
    } as AppStoreState;
    expect(selectVisibleThreadTimelineEntries(state, threadId)).toEqual([
      { kind: "item", id: "tool-1" },
      { kind: "item", id: "parent" },
    ]);

    state = {
      ...state,
      ...applyRuntimeEventsToState(state, threadId, [
        { type: "item.completed", threadId, itemId: "child" },
      ]),
    } as AppStoreState;
    expect(state.runtimeItemIdsByThread[threadId]).not.toContain("child");
    expect(state.runtimeItemsByIdByThread[threadId]?.child).toBeUndefined();
    expect(state.runtimeStructuralVersionByThread[threadId]).toBe(3);
    expect(readRuntimeStructuralChangeHint(threadId, 3)?.itemIds).toBeNull();
    expect(selectVisibleThreadTimelineEntries(state, threadId)).toEqual([
      {
        kind: "tool_call_group",
        id: "tool-call-group:tool-1",
        itemIds: ["tool-1", "parent"],
      },
    ]);
  });

  it("folds reasoning into adjacent tool-call groups as glue", () => {
    const state = {
      runtimeItemIdsByThread: {
        t1: ["reasoning-1", "tool-1", "command-1", "assistant-1", "reasoning-2"],
      },
      runtimeItemsByIdByThread: {
        t1: {
          "reasoning-1": {
            id: "reasoning-1",
            type: "reasoning",
            state: "completed",
            streams: { reasoning_text: "planning the change" },
          },
          "tool-1": {
            id: "tool-1",
            type: "tool_call",
            state: "completed",
            payload: { name: "Viewing src/a.ts", status: "success" },
            streams: {},
          },
          "command-1": {
            id: "command-1",
            type: "command_execution",
            state: "completed",
            payload: { command: "pnpm run lint" },
            streams: {},
          },
          "assistant-1": {
            id: "assistant-1",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "done" },
          },
          "reasoning-2": {
            id: "reasoning-2",
            type: "reasoning",
            state: "updated",
            streams: { reasoning_text: "wrapping up" },
          },
        },
      },
    } as unknown as AppStoreState;

    // Providers emit a Thought before nearly every tool call; treating them as
    // run breakers would disable grouping outright.
    expect(selectVisibleThreadTimelineEntries(state, "t1")).toEqual([
      {
        kind: "tool_call_group",
        id: "tool-call-group:reasoning-1",
        itemIds: ["reasoning-1", "tool-1", "command-1"],
      },
      { kind: "item", id: "assistant-1" },
      { kind: "item", id: "reasoning-2" },
    ]);
  });

  it("groups a lone tool call together with its surrounding thoughts", () => {
    const state = {
      runtimeItemIdsByThread: {
        t1: ["reasoning-1", "tool-1", "reasoning-2", "assistant-1"],
      },
      runtimeItemsByIdByThread: {
        t1: {
          "reasoning-1": {
            id: "reasoning-1",
            type: "reasoning",
            state: "completed",
            streams: { reasoning_text: "planning" },
          },
          "tool-1": {
            id: "tool-1",
            type: "tool_call",
            state: "completed",
            payload: { name: "Viewing src/a.ts", status: "success" },
            streams: {},
          },
          "reasoning-2": {
            id: "reasoning-2",
            type: "reasoning",
            state: "completed",
            streams: { reasoning_text: "reviewing" },
          },
          "assistant-1": {
            id: "assistant-1",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "done" },
          },
        },
      },
    } as unknown as AppStoreState;

    // Thoughts are group members like any other tool row, so `thought → tool
    // → thought` is a group of three.
    expect(selectVisibleThreadTimelineEntries(state, "t1")).toEqual([
      {
        kind: "tool_call_group",
        id: "tool-call-group:reasoning-1",
        itemIds: ["reasoning-1", "tool-1", "reasoning-2"],
      },
      { kind: "item", id: "assistant-1" },
    ]);
  });

  it("groups same-file edits even when thoughts sit between them", () => {
    const state = {
      runtimeItemIdsByThread: {
        t1: ["edit-1", "reasoning-1", "edit-2", "reasoning-2", "edit-3", "assistant-1"],
      },
      runtimeItemsByIdByThread: {
        t1: {
          "edit-1": {
            id: "edit-1",
            type: "file_change",
            state: "completed",
            payload: {
              path: "src/ComposerAddMenu.tsx",
              changeKind: "edit",
              diffSummary: { added: 10, removed: 2 },
            },
            streams: {},
          },
          "reasoning-1": {
            id: "reasoning-1",
            type: "reasoning",
            state: "completed",
            streams: { reasoning_text: "Now update the mobile section." },
          },
          "edit-2": {
            id: "edit-2",
            type: "file_change",
            state: "completed",
            payload: {
              path: "src/ComposerAddMenu.tsx",
              changeKind: "edit",
              diffSummary: { added: 20, removed: 4 },
            },
            streams: {},
          },
          "reasoning-2": {
            id: "reasoning-2",
            type: "reasoning",
            state: "completed",
            streams: { reasoning_text: "Now update the desktop submenu." },
          },
          "edit-3": {
            id: "edit-3",
            type: "file_change",
            state: "completed",
            payload: {
              path: "src/ComposerAddMenu.tsx",
              changeKind: "edit",
              diffSummary: { added: 5, removed: 1 },
            },
            streams: {},
          },
          "assistant-1": {
            id: "assistant-1",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "done" },
          },
        },
      },
    } as unknown as AppStoreState;

    // Thoughts are glue: the run still collapses into one group, and the
    // group body merges the consecutive same-file edits into one edit row.
    expect(selectVisibleThreadTimelineEntries(state, "t1")).toEqual([
      {
        kind: "tool_call_group",
        id: "tool-call-group:edit-1",
        itemIds: ["edit-1", "reasoning-1", "edit-2", "reasoning-2", "edit-3"],
      },
      { kind: "item", id: "assistant-1" },
    ]);
  });

  it("still groups consecutive same-file edits with no intervening items", () => {
    const state = {
      runtimeItemIdsByThread: {
        t1: ["edit-1", "edit-2", "edit-3", "assistant-1"],
      },
      runtimeItemsByIdByThread: {
        t1: {
          "edit-1": {
            id: "edit-1",
            type: "file_change",
            state: "completed",
            payload: {
              path: "src/ComposerAddMenu.tsx",
              changeKind: "edit",
              diffSummary: { added: 10, removed: 2 },
            },
            streams: {},
          },
          "edit-2": {
            id: "edit-2",
            type: "file_change",
            state: "completed",
            payload: {
              path: "src/ComposerAddMenu.tsx",
              changeKind: "edit",
              diffSummary: { added: 20, removed: 4 },
            },
            streams: {},
          },
          "edit-3": {
            id: "edit-3",
            type: "file_change",
            state: "completed",
            payload: {
              path: "src/ComposerAddMenu.tsx",
              changeKind: "edit",
              diffSummary: { added: 5, removed: 1 },
            },
            streams: {},
          },
          "assistant-1": {
            id: "assistant-1",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "done" },
          },
        },
      },
    } as unknown as AppStoreState;

    expect(selectVisibleThreadTimelineEntries(state, "t1")).toEqual([
      {
        kind: "tool_call_group",
        id: "tool-call-group:edit-1",
        itemIds: ["edit-1", "edit-2", "edit-3"],
      },
      { kind: "item", id: "assistant-1" },
    ]);
  });

  it("keeps active Workflow tool calls as standalone background items", () => {
    const state = {
      runtimeItemIdsByThread: {
        t1: ["tool-1", "workflow-1", "tool-2"],
      },
      runtimeItemsByIdByThread: {
        t1: {
          "tool-1": {
            id: "tool-1",
            type: "tool_call",
            state: "completed",
            payload: { name: "Read", status: "success" },
            streams: {},
          },
          "workflow-1": {
            id: "workflow-1",
            type: "tool_call",
            state: "started",
            payload: { name: "Workflow", status: "running" },
            streams: {},
            observedLive: true,
          },
          "tool-2": {
            id: "tool-2",
            type: "tool_call",
            state: "completed",
            payload: { name: "Glob", status: "success" },
            streams: {},
          },
        },
      },
    } as unknown as AppStoreState;

    expect(selectActiveSubAgentParentItemIds(state, "t1")).toEqual(["workflow-1"]);
    expect(selectThreadHasActiveNativeSubAgent(state, "t1")).toBe(false);
    expect(selectVisibleThreadTimelineEntries(state, "t1")).toEqual([
      { kind: "item", id: "tool-1" },
      { kind: "item", id: "workflow-1" },
      { kind: "item", id: "tool-2" },
    ]);
  });

  it("drops workflows hydrated from history (not observed live this session)", () => {
    const state = {
      runtimeItemIdsByThread: { t1: ["workflow-replayed"] },
      runtimeItemsByIdByThread: {
        t1: {
          "workflow-replayed": {
            id: "workflow-replayed",
            type: "tool_call",
            state: "completed",
            payload: { name: "Workflow", status: "success" },
            streams: {},
            // No observedLive — seeded from the DB on thread reopen. The
            // launching process is gone; the composer dock must stay empty.
          },
        },
      },
      runtimeStructuralVersionByThread: { t1: 1 },
    } as unknown as AppStoreState;

    expect(selectActiveSubAgentParentItemIds(state, "t1")).toEqual([]);
  });

  it("tracks running native Agent calls without retaining completed ones", () => {
    const itemIds = ["agent-running", "agent-completed", "workflow-completed"];
    const items = {
      "agent-running": {
        id: "agent-running",
        type: "tool_call",
        state: "started",
        payload: {
          name: "Agent",
          status: "running",
          args: { subagent_type: "Explore" },
        },
        streams: {},
      },
      "agent-completed": {
        id: "agent-completed",
        type: "tool_call",
        state: "completed",
        payload: {
          name: "Agent",
          status: "success",
          args: { subagent_type: "Explore" },
        },
        streams: {},
      },
      "workflow-completed": {
        id: "workflow-completed",
        type: "tool_call",
        state: "completed",
        payload: { name: "Workflow", status: "success" },
        streams: {},
        observedLive: true,
      },
    };
    const activeState = {
      runtimeItemIdsByThread: { t1: itemIds },
      runtimeItemsByIdByThread: { t1: items },
      runtimeStructuralVersionByThread: { t1: 1 },
    } as unknown as AppStoreState;
    const settledState = {
      runtimeItemIdsByThread: { t1: itemIds },
      runtimeItemsByIdByThread: {
        t1: {
          ...items,
          "agent-running": {
            ...items["agent-running"],
            state: "completed",
            payload: { ...items["agent-running"].payload },
          },
        },
      },
      runtimeStructuralVersionByThread: { t1: 2 },
    } as unknown as AppStoreState;

    expect(selectActiveSubAgentParentItemIds(activeState, "t1")).toEqual([
      "agent-running",
      "workflow-completed",
    ]);
    expect(selectThreadHasActiveNativeSubAgent(activeState, "t1")).toBe(true);
    expect(selectActiveSubAgentParentItemIds(settledState, "t1")).toEqual(["workflow-completed"]);
    expect(selectThreadHasActiveNativeSubAgent(settledState, "t1")).toBe(false);

    const projectThreads = [{ id: "t1" }] as Thread[];
    expect(selectActiveNativeSubAgentThreadIds(activeState, projectThreads)).toEqual(["t1"]);
    const settledThreadIds = selectActiveNativeSubAgentThreadIds(settledState, projectThreads);
    expect(settledThreadIds).toEqual([]);
    expect(selectActiveNativeSubAgentThreadIds(settledState, projectThreads)).toBe(
      settledThreadIds,
    );
  });

  it("hides Crossagents spawn calls and only treats the synthetic tile as an agent", () => {
    const state = {
      runtimeItemIdsByThread: {
        t1: ["tool-1", "raw-run", "failed-run", "list-1", "sub:run-1", "raw-spawn"],
      },
      runtimeItemsByIdByThread: {
        t1: {
          "tool-1": {
            id: "tool-1",
            type: "tool_call",
            state: "completed",
            payload: { name: "Viewing src/a.ts", status: "success" },
            streams: {},
          },
          "raw-run": {
            id: "raw-run",
            type: "mcp_tool_call",
            state: "started",
            payload: { name: "mcp__crossagents__run_agent", status: "running" },
            streams: {},
          },
          "failed-run": {
            id: "failed-run",
            type: "mcp_tool_call",
            state: "completed",
            payload: { name: "mcp__crossagents__run_agent", status: "error" },
            streams: {},
          },
          "list-1": {
            id: "list-1",
            type: "mcp_tool_call",
            state: "completed",
            payload: { name: "mcp__crossagents__list_agents", status: "success" },
            streams: {},
          },
          "sub:run-1": {
            id: "sub:run-1",
            type: "tool_call",
            state: "started",
            payload: {
              name: "Codex · GPT-5.5",
              status: "running",
              isCrossagent: true,
            },
            streams: {},
          },
          "raw-spawn": {
            id: "raw-spawn",
            type: "tool_call",
            state: "completed",
            payload: { name: "spawn_agent", serverId: "crossagents", status: "success" },
            streams: {},
          },
        },
      },
    } as unknown as AppStoreState;

    expect(selectVisibleThreadRuntimeItemIds(state, "t1")).toEqual([
      "tool-1",
      "failed-run",
      "list-1",
      "sub:run-1",
    ]);
    expect(selectVisibleThreadTimelineEntries(state, "t1")).toEqual([
      {
        kind: "tool_call_group",
        id: "tool-call-group:tool-1",
        itemIds: ["tool-1", "failed-run", "list-1"],
      },
      { kind: "item", id: "sub:run-1" },
    ]);
    // The synthetic tile still drives the active sub-agent strip.
    expect(selectActiveSubAgentParentItemIds(state, "t1")).toEqual(["sub:run-1"]);
  });

  it("keeps provider-native subagents nested inside their Crossagent", () => {
    const parentItemId = "sub:run-1";
    const nestedItemIds = ["explore-github", "explore-git", "explore-misc"];
    const state = {
      runtimeItemIdsByThread: {
        t1: [parentItemId, ...nestedItemIds],
      },
      runtimeItemsByIdByThread: {
        t1: {
          [parentItemId]: {
            id: parentItemId,
            type: "tool_call",
            state: "completed",
            payload: {
              name: "Kimi · K2.5",
              status: "error",
              isCrossagent: true,
            },
            streams: {},
          },
          ...Object.fromEntries(
            nestedItemIds.map((id) => [
              id,
              {
                id,
                type: "tool_call",
                state: "started",
                parentItemId,
                payload: {
                  name: `Agent (explore): ${id}`,
                  status: "running",
                  isSubAgent: true,
                },
                streams: {},
              },
            ]),
          ),
        },
      },
      runtimeStructuralVersionByThread: { t1: 1 },
    } as unknown as AppStoreState;

    // The parent thread has no active Agent dock/sidebar state after the
    // Crossagent itself settles, even if an inner provider omitted completion.
    expect(selectActiveSubAgentParentItemIds(state, "t1")).toEqual([]);
    expect(selectThreadHasActiveNativeSubAgent(state, "t1")).toBe(false);
    expect(selectActiveNativeSubAgentThreadIds(state, [{ id: "t1" }] as Thread[])).toEqual([]);

    // Internal rows remain available in the Crossagent overlay.
    expect(selectChildTimelineEntries(state, "t1", parentItemId)).toEqual(
      nestedItemIds.map((id) => ({ kind: "item", id })),
    );
  });

  it("collects settled delegated-agent rows newest-first for the Older disclosure", () => {
    const state = {
      runtimeItemIdsByThread: {
        t1: [
          "sub:old",
          "sub:live",
          "sub:running-payload",
          "wf:done",
          "nested:child",
          "plain:tool",
          "sub:new",
        ],
      },
      runtimeItemsByIdByThread: {
        t1: {
          "sub:old": {
            id: "sub:old",
            type: "tool_call",
            state: "completed",
            payload: {
              name: "Task",
              status: "success",
              args: { description: "Audit the dock", subagent_type: "Explore" },
            },
            streams: {},
          },
          "sub:live": {
            id: "sub:live",
            type: "tool_call",
            state: "started",
            payload: {
              name: "Task",
              status: "running",
              args: { subagent_type: "Explore" },
            },
            streams: {},
          },
          "sub:running-payload": {
            id: "sub:running-payload",
            type: "tool_call",
            state: "completed",
            payload: {
              name: "Task",
              status: "running",
              args: { subagent_type: "Explore" },
            },
            streams: {},
          },
          "wf:done": {
            id: "wf:done",
            type: "tool_call",
            state: "completed",
            payload: { name: "Workflow", status: "success" },
            streams: {},
            observedLive: true,
          },
          "nested:child": {
            id: "nested:child",
            type: "tool_call",
            state: "completed",
            parentItemId: "sub:old",
            payload: { name: "Task", status: "success", isSubAgent: true },
            streams: {},
          },
          "plain:tool": {
            id: "plain:tool",
            type: "tool_call",
            state: "completed",
            payload: { name: "Read", status: "success" },
            streams: {},
          },
          "sub:new": {
            id: "sub:new",
            type: "tool_call",
            state: "completed",
            payload: {
              name: "Codex · GPT-5.5",
              status: "success",
              isCrossagent: true,
            },
            streams: {},
          },
        },
      },
      runtimeStructuralVersionByThread: { t1: 1 },
    } as unknown as AppStoreState;

    // "sub:live" is still running, "sub:running-payload" settled its item but
    // its payload still reports running, "wf:done" is a workflow, "nested:child"
    // belongs to its parent row, and "plain:tool" is not a delegated agent.
    const first = selectTerminalSubAgentParentItemIds(state, "t1");
    expect(first).toEqual(["sub:new", "sub:old"]);
    // The structural-version cache returns the same array on repeat reads.
    expect(selectTerminalSubAgentParentItemIds(state, "t1")).toBe(first);

    // An unrelated structural bump with identical membership reuses the
    // prior array instead of reallocating for subscribers.
    const bumped = {
      ...state,
      runtimeStructuralVersionByThread: { t1: 2 },
    } as unknown as AppStoreState;
    expect(selectTerminalSubAgentParentItemIds(bumped, "t1")).toBe(first);
  });

  function terminalToolItem(
    id: string,
    overrides?: { isCrossagent?: boolean; status?: string },
  ): RuntimeChatItem {
    return {
      id,
      type: "tool_call",
      state: "completed",
      payload: {
        name: overrides?.isCrossagent ? "Codex · GPT-5.5" : "Task",
        status: overrides?.status ?? "success",
        ...(overrides?.isCrossagent ? { isCrossagent: true } : {}),
        args: { subagent_type: "Explore" },
      },
      streams: {},
    };
  }

  function historyIndexEntry(
    threadId: string,
    items: readonly RuntimeChatItem[],
    options?: { staleGeneration?: boolean },
  ): ThreadHistoryIndexEntry {
    const boundary = runtimeHistoryBoundary(threadId);
    return {
      status: "complete",
      items,
      boundary,
      generation: options?.staleGeneration ? {} : boundary.generation,
    };
  }

  it("selects terminal agent rows with dock kinds over the runtime view", () => {
    const itemsById: Record<string, RuntimeChatItem> = {
      "sub:a": terminalToolItem("sub:a"),
      "xa:b": terminalToolItem("xa:b", { isCrossagent: true }),
      "sub:live": {
        id: "sub:live",
        type: "tool_call",
        state: "started",
        payload: {
          name: "Task",
          status: "running",
          args: { subagent_type: "Explore" },
        },
        streams: {},
      },
    };
    const itemIds = ["sub:a", "xa:b", "sub:live"];

    const first = selectTerminalSubAgentParentItemsInView(
      "t-view",
      itemIds,
      itemsById,
      1,
      undefined,
    );
    // Newest-first across the merged order; kinds classify each row for its
    // dock section (crossagent payloads land under Crossagents).
    expect(first.itemIds).toEqual(["xa:b", "sub:a"]);
    expect(first.kinds).toEqual(["crossagent", "subagent"]);
    // Cache hits return the same selection on repeat reads.
    expect(
      selectTerminalSubAgentParentItemsInView("t-view", itemIds, itemsById, 1, undefined),
    ).toBe(first);

    // A grown window (older page paged in) rescans but reuses the selection
    // when terminal membership is unchanged.
    const grownIds = ["msg:older", ...itemIds];
    const grown = selectTerminalSubAgentParentItemsInView(
      "t-view",
      grownIds,
      itemsById,
      2,
      undefined,
    );
    expect(grown.itemIds).toEqual(["xa:b", "sub:a"]);
    expect(grown).toBe(first);
  });

  it("merges window and history-index terminal rows newest-first with window dedupe", () => {
    const windowItems: Record<string, RuntimeChatItem> = {
      "sub:window": terminalToolItem("sub:window"),
      // Present in both views at the paging boundary — the window copy wins.
      "sub:overlap": terminalToolItem("sub:overlap"),
    };
    const windowIds = ["sub:overlap", "sub:window"];
    const entry = historyIndexEntry("t-merge", [
      terminalToolItem("sub:indexed-old"),
      terminalToolItem("sub:overlap"),
      terminalToolItem("xa:indexed-xa", { isCrossagent: true }),
    ]);

    const selection = selectTerminalSubAgentParentItemsInView(
      "t-merge",
      windowIds,
      windowItems,
      1,
      entry,
    );
    // Window terminals first (all newer), then index-only terminals; the
    // overlap id appears once with the window side's position/kind.
    expect(selection.itemIds).toEqual([
      "sub:window",
      "sub:overlap",
      "xa:indexed-xa",
      "sub:indexed-old",
    ]);
    expect(selection.kinds).toEqual(["subagent", "subagent", "crossagent", "subagent"]);
  });

  it("flags failed settled runs across the merged view with window precedence", () => {
    const windowItems: Record<string, RuntimeChatItem> = {
      "sub:window-failed": terminalToolItem("sub:window-failed", { status: "error" }),
      // Terminal in both views: the window copy succeeded, the stale index
      // copy failed — the window outcome wins and nothing double-counts.
      "sub:overlap": terminalToolItem("sub:overlap"),
    };
    const windowIds = ["sub:overlap", "sub:window-failed"];
    const entry = historyIndexEntry("t-failed", [
      terminalToolItem("sub:indexed-failed", { status: "error" }),
      terminalToolItem("sub:overlap", { status: "error" }),
      terminalToolItem("sub:indexed-ok"),
    ]);

    const selection = selectTerminalSubAgentParentItemsInView(
      "t-failed",
      windowIds,
      windowItems,
      1,
      entry,
    );
    // Newest-first merged order (index rows scan oldest→newest backwards);
    // `failed` stays parallel to itemIds and covers index-only rows the
    // hydrated window cannot see.
    expect(selection.itemIds).toEqual([
      "sub:window-failed",
      "sub:overlap",
      "sub:indexed-ok",
      "sub:indexed-failed",
    ]);
    expect(selection.failed).toEqual([true, false, false, true]);
  });

  it("lets any live window copy shadow a stale terminal index copy of the same run", () => {
    const windowItems: Record<string, RuntimeChatItem> = {
      // Running in the window — never terminal, so absent from the window
      // selection, but still an overlap the index copy must yield to.
      "sub:running": {
        id: "sub:running",
        type: "tool_call",
        state: "started",
        payload: {
          name: "Task",
          status: "running",
          args: { subagent_type: "Explore" },
        },
        streams: {},
      },
      "sub:both": terminalToolItem("sub:both"),
    };
    const windowIds = ["sub:running", "sub:both"];
    const entry = historyIndexEntry("t-shadow", [
      terminalToolItem("sub:running"),
      terminalToolItem("sub:both"),
      terminalToolItem("sub:indexed"),
    ]);

    const selection = selectTerminalSubAgentParentItemsInView(
      "t-shadow",
      windowIds,
      windowItems,
      1,
      entry,
    );
    // "sub:running" appears only in the active selection, never in Older;
    // "sub:both" (terminal in both views) dedupes to its single window slot.
    expect(selection.itemIds).toEqual(["sub:both", "sub:indexed"]);
    const activeState = {
      runtimeItemIdsByThread: { "t-shadow": windowIds },
      runtimeItemsByIdByThread: { "t-shadow": windowItems },
      runtimeStructuralVersionByThread: { "t-shadow": 1 },
    } as unknown as AppStoreState;
    expect(selectActiveSubAgentParentItemIds(activeState, "t-shadow")).toContain("sub:running");
  });

  it("ignores a stale history-index boundary for terminal rows", () => {
    const windowItems: Record<string, RuntimeChatItem> = {
      "sub:window": terminalToolItem("sub:window"),
    };
    const entry = historyIndexEntry("t-stale", [terminalToolItem("sub:indexed")], {
      staleGeneration: true,
    });
    const selection = selectTerminalSubAgentParentItemsInView(
      "t-stale",
      ["sub:window"],
      windowItems,
      1,
      entry,
    );
    expect(selection.itemIds).toEqual(["sub:window"]);
  });

  it("does not rescan the history index for content-only window deltas", () => {
    const threadId = "t-delta";
    const windowIds = ["msg:1", "sub:live"];
    const windowItemsV1: Record<string, RuntimeChatItem> = {
      "msg:1": {
        id: "msg:1",
        type: "assistant_message",
        state: "started",
        streams: { assistant_text: "hel" },
      },
      "sub:live": {
        id: "sub:live",
        type: "tool_call",
        state: "started",
        payload: { name: "Task", status: "running", args: { subagent_type: "Explore" } },
        streams: {},
      },
    };
    const entry = historyIndexEntry(threadId, [
      terminalToolItem("sub:indexed-1"),
      terminalToolItem("sub:indexed-2", { isCrossagent: true }),
    ]);

    const scansBefore = __terminalSubAgentIndexScanCountForTest();
    const first = selectTerminalSubAgentParentItemsInView(
      threadId,
      windowIds,
      windowItemsV1,
      1,
      entry,
    );
    expect(__terminalSubAgentIndexScanCountForTest()).toBe(scansBefore + 1);
    expect(first.itemIds).toEqual(["sub:indexed-2", "sub:indexed-1"]);

    // A content.delta replaces itemsById but keeps ids and the structural
    // version: both side caches hit, so the index scan does not re-run and
    // the merged selection keeps its identity.
    const windowItemsV2: Record<string, RuntimeChatItem> = {
      ...windowItemsV1,
      "msg:1": {
        ...windowItemsV1["msg:1"]!,
        streams: { assistant_text: "hello world" },
      },
    };
    const afterDelta = selectTerminalSubAgentParentItemsInView(
      threadId,
      windowIds,
      windowItemsV2,
      1,
      entry,
    );
    expect(__terminalSubAgentIndexScanCountForTest()).toBe(scansBefore + 1);
    expect(afterDelta).toBe(first);

    // A new index publish (pagination progress) does rescan — once.
    const grownEntry = historyIndexEntry(threadId, [
      ...entry.items,
      terminalToolItem("sub:indexed-3"),
    ]);
    const afterPublish = selectTerminalSubAgentParentItemsInView(
      threadId,
      windowIds,
      windowItemsV2,
      1,
      grownEntry,
    );
    expect(__terminalSubAgentIndexScanCountForTest()).toBe(scansBefore + 2);
    expect(afterPublish.itemIds).toEqual(["sub:indexed-3", "sub:indexed-2", "sub:indexed-1"]);
  });

  it("bounds terminal view-cache retention with an insertion-order LRU", () => {
    // Ten distinct threads overflow the 8-entry view LRU; re-reading the
    // oldest must rescan the index side and rebuild the merged selection —
    // the old size-200 clear-all would have kept it.
    const entries = new Map<string, ThreadHistoryIndexEntry>();
    const selectionFor = (threadId: string) => {
      // entry.items identity keys the index-side cache — keep one array per
      // thread so repeat reads exercise the cache instead of rescanning.
      let entry = entries.get(threadId);
      if (!entry) {
        entry = historyIndexEntry(threadId, [terminalToolItem(`${threadId}:indexed`)]);
        entries.set(threadId, entry);
      }
      const item = terminalToolItem(`${threadId}:sub`);
      return selectTerminalSubAgentParentItemsInView(
        threadId,
        [`${threadId}:sub`],
        { [`${threadId}:sub`]: item },
        1,
        entry,
      );
    };
    const first = selectionFor("t-lru-1");
    for (let index = 2; index <= 10; index += 1) selectionFor(`t-lru-${index}`);

    const scansBefore = __terminalSubAgentIndexScanCountForTest();
    const again = selectionFor("t-lru-1");
    expect(__terminalSubAgentIndexScanCountForTest()).toBe(scansBefore + 1);
    expect(again).not.toBe(first);

    // The most recent entries are still retained: no rescan, same selection.
    const recent = selectionFor("t-lru-10");
    const scansBeforeRecent = __terminalSubAgentIndexScanCountForTest();
    expect(selectionFor("t-lru-10")).toBe(recent);
    expect(__terminalSubAgentIndexScanCountForTest()).toBe(scansBeforeRecent);
  });

  it("returns no terminal agent rows for threads without settled delegated items", () => {
    const state = {
      runtimeItemIdsByThread: { t1: ["tool-1"] },
      runtimeItemsByIdByThread: {
        t1: {
          "tool-1": {
            id: "tool-1",
            type: "tool_call",
            state: "completed",
            payload: { name: "Read", status: "success" },
            streams: {},
          },
        },
      },
      runtimeStructuralVersionByThread: { t1: 1 },
    } as unknown as AppStoreState;

    expect(selectTerminalSubAgentParentItemIds(state, "t1")).toEqual([]);
    expect(selectTerminalSubAgentParentItemIds(state, "missing")).toEqual([]);
  });

  it("groups adjacent edits with the rest of the tool-call run", () => {
    const state = {
      runtimeItemIdsByThread: {
        t1: [
          "assistant-1",
          "edit-1",
          "edit-2",
          "command-1",
          "command-2",
          "assistant-2",
          "edit-3",
          "edit-4",
        ],
      },
      runtimeItemsByIdByThread: {
        t1: {
          "assistant-1": {
            id: "assistant-1",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "before" },
          },
          "edit-1": {
            id: "edit-1",
            type: "file_change",
            state: "completed",
            payload: {
              path: "src/renderer/components/thread/ThreadComposer.tsx",
              changeKind: "edit",
            },
            streams: {},
          },
          "edit-2": {
            id: "edit-2",
            type: "file_change",
            state: "completed",
            payload: {
              path: "src/renderer/components/thread/ThreadComposer.tsx",
              changeKind: "edit",
            },
            streams: {},
          },
          "command-1": {
            id: "command-1",
            type: "command_execution",
            state: "completed",
            payload: { command: "pnpm run typecheck" },
            streams: {},
          },
          "command-2": {
            id: "command-2",
            type: "command_execution",
            state: "completed",
            payload: { command: "pnpm run lint" },
            streams: {},
          },
          "assistant-2": {
            id: "assistant-2",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "after" },
          },
          "edit-3": {
            id: "edit-3",
            type: "file_change",
            state: "completed",
            payload: {
              path: "src/renderer/components/thread/ThreadSlashCommands.tsx",
              changeKind: "edit",
            },
            streams: {},
          },
          "edit-4": {
            id: "edit-4",
            type: "file_change",
            state: "completed",
            payload: {
              path: "src/renderer/components/thread/ThreadComposer.tsx",
              changeKind: "edit",
            },
            streams: {},
          },
        },
      },
    } as unknown as AppStoreState;

    expect(selectVisibleThreadTimelineEntries(state, "t1")).toEqual([
      { kind: "item", id: "assistant-1" },
      {
        kind: "tool_call_group",
        id: "tool-call-group:edit-1",
        itemIds: ["edit-1", "edit-2", "command-1", "command-2"],
      },
      { kind: "item", id: "assistant-2" },
      {
        kind: "tool_call_group",
        id: "tool-call-group:edit-3",
        itemIds: ["edit-3", "edit-4"],
      },
    ]);
  });

  it("groups generic edit tool calls with adjacent tools", () => {
    const state = {
      runtimeItemIdsByThread: {
        t1: ["tool-edit-1", "tool-edit-2", "tool-read-1", "tool-edit-3"],
      },
      runtimeItemsByIdByThread: {
        t1: {
          "tool-edit-1": {
            id: "tool-edit-1",
            type: "tool_call",
            state: "completed",
            payload: {
              name: "Edit",
              kind: "edit",
              status: "success",
              locations: [{ path: "src/foo.ts" }],
            },
            streams: {},
          },
          "tool-edit-2": {
            id: "tool-edit-2",
            type: "tool_call",
            state: "completed",
            payload: {
              name: "Edit",
              kind: "edit",
              status: "success",
              locations: [{ path: "src/foo.ts" }],
            },
            streams: {},
          },
          "tool-read-1": {
            id: "tool-read-1",
            type: "tool_call",
            state: "completed",
            payload: { name: "Read", kind: "read", status: "success" },
            streams: {},
          },
          "tool-edit-3": {
            id: "tool-edit-3",
            type: "tool_call",
            state: "completed",
            payload: {
              name: "Edit",
              kind: "edit",
              status: "success",
              locations: [{ path: "src/bar.ts" }],
            },
            streams: {},
          },
        },
      },
    } as unknown as AppStoreState;

    expect(selectVisibleThreadTimelineEntries(state, "t1")).toEqual([
      {
        kind: "tool_call_group",
        id: "tool-call-group:tool-edit-1",
        itemIds: ["tool-edit-1", "tool-edit-2", "tool-read-1", "tool-edit-3"],
      },
    ]);
  });

  describe("completed turn anchors", () => {
    function stateWithGoalTail(
      records: ReadonlyArray<{ startedAt: number; endedAt: number; anchorItemId: string | null }>,
    ): AppStoreState {
      return {
        runtimeItemIdsByThread: { t1: ["user-1", "assistant-1", "goal-1"] },
        runtimeItemsByIdByThread: {
          t1: {
            "user-1": { id: "user-1", type: "user_message", state: "completed", streams: {} },
            "assistant-1": {
              id: "assistant-1",
              type: "assistant_message",
              state: "completed",
              streams: { assistant_text: "Done." },
            },
            "goal-1": { id: "goal-1", type: "goal", state: "completed", streams: {} },
          },
        },
        runtimeStructuralVersionByThread: { t1: 1 },
        runtimeCompletedTurnsByThread: { t1: records },
      } as unknown as AppStoreState;
    }

    it("resolves an anchor on an unrendered goal item back to the last rendered row", () => {
      const state = stateWithGoalTail([
        { startedAt: 1_000, endedAt: 76_000, anchorItemId: "goal-1" },
      ]);

      expect([...selectCompletedTurnsByAnchorItem(state, "t1").keys()]).toEqual(["assistant-1"]);
      expect(selectMostRecentDisplayableCompletedTurn(state, "t1")).toMatchObject({
        anchorItemId: "assistant-1",
        endedAt: 76_000,
      });
    });

    it("does not let a later turn steal the row an earlier turn ends on", () => {
      const state = stateWithGoalTail([
        { startedAt: 1_000, endedAt: 76_000, anchorItemId: "assistant-1" },
        { startedAt: 90_000, endedAt: 100_000, anchorItemId: "goal-1" },
      ]);

      expect(selectCompletedTurnsByAnchorItem(state, "t1").get("assistant-1")).toMatchObject({
        endedAt: 76_000,
      });
      // The goal-only turn has no row of its own; the tail footer shows it
      // only when that last row is not already hosting an earlier duration.
      expect(selectMostRecentDisplayableCompletedTurn(state, "t1")).toMatchObject({
        anchorItemId: null,
        endedAt: 100_000,
      });
    });

    it("collapses the same timing window stored under two anchors into one record", () => {
      const state = stateWithGoalTail([
        { startedAt: 1_000, endedAt: 23_000, anchorItemId: "assistant-1" },
        { startedAt: 1_000, endedAt: 23_000, anchorItemId: "goal-1" },
      ]);

      expect([...selectCompletedTurnsByAnchorItem(state, "t1").keys()]).toEqual(["assistant-1"]);
      expect(selectMostRecentDisplayableCompletedTurn(state, "t1")).toMatchObject({
        startedAt: 1_000,
        endedAt: 23_000,
        anchorItemId: "assistant-1",
      });
    });

    it("preserves a sub-second turn's fork anchor without showing an elapsed label", () => {
      const state = stateWithGoalTail([
        { startedAt: 1_000, endedAt: 1_400, anchorItemId: "assistant-1" },
        { startedAt: 2_000, endedAt: 62_000, anchorItemId: "goal-1" },
      ]);

      expect(selectCompletedTurnsByAnchorItem(state, "t1").get("assistant-1")).toMatchObject({
        endedAt: 1_400,
      });
      expect(selectMostRecentDisplayableCompletedTurn(state, "t1")).toMatchObject({
        anchorItemId: null,
        endedAt: 62_000,
      });
    });

    it("never anchors a turn onto a user message row", () => {
      const state = {
        runtimeItemIdsByThread: { t1: ["user-1", "goal-1"] },
        runtimeItemsByIdByThread: {
          t1: {
            "user-1": { id: "user-1", type: "user_message", state: "completed", streams: {} },
            "goal-1": { id: "goal-1", type: "goal", state: "completed", streams: {} },
          },
        },
        runtimeStructuralVersionByThread: { t1: 1 },
        runtimeCompletedTurnsByThread: {
          t1: [{ startedAt: 1_000, endedAt: 76_000, anchorItemId: "goal-1" }],
        },
      } as unknown as AppStoreState;

      expect(selectCompletedTurnsByAnchorItem(state, "t1").size).toBe(0);
      expect(selectMostRecentDisplayableCompletedTurn(state, "t1")).toMatchObject({
        anchorItemId: null,
      });
    });
  });

  describe("assistant turn row state", () => {
    const threadId = "t1";

    function assistantItem(
      id: string,
      state: RuntimeChatItem["state"] = "completed",
      parentItemId?: string,
    ): RuntimeChatItem {
      return {
        id,
        type: "assistant_message",
        state,
        payload: { content: [{ kind: "text", text: id }] },
        streams: {},
        ...(parentItemId ? { parentItemId } : {}),
      };
    }

    function userItem(id: string): RuntimeChatItem {
      return { id, type: "user_message", state: "completed", streams: {} };
    }

    function toolItem(id: string): RuntimeChatItem {
      return {
        id,
        type: "tool_call",
        state: "completed",
        payload: { name: "Read", status: "success" },
        streams: {},
      };
    }

    function goalItem(id: string): RuntimeChatItem {
      return { id, type: "goal", state: "completed", streams: {} };
    }

    function errorItem(id: string): RuntimeChatItem {
      return {
        id,
        type: "error",
        state: "completed",
        payload: { message: "failed" },
        streams: {},
      };
    }

    function stateWith(
      items: Record<string, RuntimeChatItem>,
      turns: ReadonlyArray<{ startedAt: number; endedAt: number; anchorItemId: string }> = [],
    ): AppStoreState {
      return {
        runtimeItemIdsByThread: { [threadId]: Object.keys(items) },
        runtimeItemsByIdByThread: { [threadId]: items },
        runtimeStructuralVersionByThread: { [threadId]: 1 },
        runtimeCompletedTurnsByThread: { [threadId]: turns },
      } as unknown as AppStoreState;
    }

    function rowState(state: AppStoreState, item: RuntimeChatItem, active = false) {
      return selectAssistantTurnRowState(state, threadId, item, active);
    }

    function countingItems(items: Record<string, RuntimeChatItem>): {
      items: Record<string, RuntimeChatItem>;
      counts: { gets: number };
    } {
      const counts = { gets: 0 };
      const proxy = new Proxy(items, {
        get(target, property, receiver) {
          counts.gets += 1;
          return Reflect.get(target, property, receiver);
        },
      });
      return { items: proxy, counts };
    }

    it("derives confirmed, none and tail statuses in one reverse walk", () => {
      const answer1 = assistantItem("answer-1");
      const answer2 = assistantItem("answer-2");
      const answer3 = assistantItem("answer-3");
      const child = assistantItem("child-1", "completed", "answer-2");
      const confirmed = stateWith({
        "user-1": userItem("user-1"),
        "answer-1": answer1,
        "user-2": userItem("user-2"),
      });
      expect(rowState(confirmed, answer1)).toMatchObject({
        finalAnswerStatus: "confirmed",
        latestCompletedAnswerId: undefined,
        completedTurnStartedAt: undefined,
      });

      const trailingTool = stateWith({
        "user-1": userItem("user-1"),
        "answer-2": answer2,
        "tool-1": toolItem("tool-1"),
      });
      expect(rowState(trailingTool, answer2).finalAnswerStatus).toBe("none");

      const trailingGoal = stateWith({
        "user-1": userItem("user-1"),
        "answer-3": answer3,
        "goal-1": goalItem("goal-1"),
      });
      expect(rowState(trailingGoal, answer3).finalAnswerStatus).toBe("none");

      const trailingError = stateWith({
        "user-1": userItem("user-1"),
        "answer-3": answer3,
        "error-1": errorItem("error-1"),
      });
      expect(rowState(trailingError, answer3).finalAnswerStatus).toBe("none");

      const nestedOnly = stateWith({
        "user-1": userItem("user-1"),
        "answer-2": answer2,
        "child-1": child,
      });
      expect(rowState(nestedOnly, answer2, true).finalAnswerStatus).toBe("candidate");
      expect(rowState(nestedOnly, answer2, false).finalAnswerStatus).toBe("confirmed");
      expect(rowState(nestedOnly, child, false)).toMatchObject({
        finalAnswerStatus: "none",
        completedTurnStartedAt: undefined,
        completedTurnEndedAt: undefined,
      });
    });

    it("keeps the existing latest completed answer and timestamp behavior", () => {
      const answer1 = assistantItem("answer-1");
      const answer2 = assistantItem("answer-2");
      const items = {
        "user-1": userItem("user-1"),
        "answer-1": answer1,
        "user-2": userItem("user-2"),
        "answer-2": answer2,
      };
      const turns = [
        { startedAt: 1_000, endedAt: 2_000, anchorItemId: "answer-1" },
        { startedAt: 3_000, endedAt: 4_000, anchorItemId: "answer-2" },
      ];
      const state = stateWith(items, turns);
      expect(rowState(state, answer1)).toMatchObject({
        completedTurnStartedAt: 1_000,
        completedTurnEndedAt: 2_000,
        latestCompletedAnswerId: "answer-2",
      });
      expect(rowState(state, answer2).latestCompletedAnswerId).toBe("answer-2");

      const secondAnswerPending = {
        ...state,
        runtimeItemsByIdByThread: {
          [threadId]: { ...items, "answer-2": assistantItem("answer-2", "started") },
        },
        runtimeStructuralVersionByThread: { [threadId]: 2 },
      } as AppStoreState;
      expect(rowState(secondAnswerPending, answer1).latestCompletedAnswerId).toBe("answer-1");

      const nonAssistantLatest = {
        ...state,
        runtimeCompletedTurnsByThread: {
          [threadId]: [turns[0]!, { startedAt: 5_000, endedAt: 6_000, anchorItemId: "tool-1" }],
        },
      } as AppStoreState;
      expect(rowState(nonAssistantLatest, answer1).latestCompletedAnswerId).toBe("answer-1");
    });

    it("derives once for many rows and skips content and unrelated canonical commits", () => {
      const source = Object.fromEntries(
        Array.from({ length: 20 }, (_, index) => {
          const item = assistantItem(`answer-${index}`);
          return [item.id, item] as const;
        }),
      );
      const { items, counts } = countingItems(source);
      const state = stateWith(items);
      const firstRow = source["answer-0"]!;
      expect(rowState(state, firstRow).finalAnswerStatus).toBe("none");

      const afterFirst = counts.gets;
      expect(afterFirst).toBe(20);
      for (const item of Object.values(source)) rowState(state, item);
      expect(counts.gets).toBe(afterFirst);

      const contentDelta = {
        ...state,
        ...applyRuntimeEventsToState(state, threadId, [
          {
            type: "content.delta",
            threadId,
            itemId: "answer-0",
            stream: "assistant_text",
            delta: " more",
          },
        ]),
      } as AppStoreState;
      const beforeContentRead = counts.gets;
      expect(rowState(contentDelta, firstRow).finalAnswerStatus).toBe("none");
      expect(counts.gets).toBe(beforeContentRead);

      const unrelatedCommit = {
        ...contentDelta,
        ...applyRuntimeEventsToState(contentDelta, "other", [
          {
            type: "item.started",
            threadId: "other",
            itemId: "answer-other",
            itemType: "assistant_message",
          },
        ]),
      } as AppStoreState;
      const beforeUnrelatedRead = counts.gets;
      expect(rowState(unrelatedCommit, firstRow).finalAnswerStatus).toBe("none");
      expect(counts.gets).toBe(beforeUnrelatedRead);
    });

    it("rebuilds on own structural/turn-only changes, unhinted recovery and missed predecessors", () => {
      const answer = assistantItem("answer-1");
      const source = {
        "user-1": userItem("user-1"),
        "answer-1": answer,
        "user-2": userItem("user-2"),
      };
      const { items, counts } = countingItems(source);
      const state = stateWith(items);
      expect(rowState(state, answer).finalAnswerStatus).toBe("confirmed");
      const initialReads = counts.gets;

      const structural = {
        ...state,
        ...applyRuntimeEventsToState(state, threadId, [
          {
            type: "item.updated",
            threadId,
            itemId: "answer-1",
            payload: { content: [{ kind: "text", text: "edited" }] },
          },
        ]),
      } as AppStoreState;
      rowState(structural, answer);
      expect(counts.gets).toBeGreaterThan(initialReads);

      const turnOnly = {
        ...structural,
        runtimeCompletedTurnsByThread: {
          [threadId]: [{ startedAt: 1_000, endedAt: 2_000, anchorItemId: "answer-1" }],
        },
      } as AppStoreState;
      const beforeTurnRead = counts.gets;
      expect(rowState(turnOnly, answer)).toMatchObject({
        completedTurnStartedAt: 1_000,
        completedTurnEndedAt: 2_000,
        latestCompletedAnswerId: "answer-1",
      });
      expect(counts.gets).toBeGreaterThan(beforeTurnRead);

      const recovery = {
        ...turnOnly,
        runtimeItemsByIdByThread: { ...turnOnly.runtimeItemsByIdByThread },
      } as AppStoreState;
      const beforeRecoveryRead = counts.gets;
      rowState(recovery, answer);
      expect(counts.gets).toBeGreaterThan(beforeRecoveryRead);

      const firstDelta = {
        ...recovery,
        ...applyRuntimeEventsToState(recovery, threadId, [
          {
            type: "content.delta",
            threadId,
            itemId: "answer-1",
            stream: "assistant_text",
            delta: " one",
          },
        ]),
      } as AppStoreState;
      const secondDelta = {
        ...firstDelta,
        ...applyRuntimeEventsToState(firstDelta, threadId, [
          {
            type: "content.delta",
            threadId,
            itemId: "answer-1",
            stream: "assistant_text",
            delta: " two",
          },
        ]),
      } as AppStoreState;
      const beforeMissedPredecessorRead = counts.gets;
      rowState(secondDelta, answer);
      expect(counts.gets).toBeGreaterThan(beforeMissedPredecessorRead);

      const beforeClearedRead = counts.gets;
      clearRuntimeItemStoreSelectorCacheForThread(threadId);
      rowState(secondDelta, answer);
      expect(counts.gets).toBeGreaterThan(beforeClearedRead);
    });
  });

  describe("user-attachment read grouping and sequential image mosaics", () => {
    const PNG_DATA =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    it("keeps tool calls reading user-attached images inside the tool group", () => {
      const threadId = "user-attachment-read-group";
      const attachedPath = "/Users/me/Desktop/bug.png";
      const managedPath =
        "/Users/me/.poracode-nightly.host-v1/attachments/draft-6c9670/Image 1.png";
      const state = {
        runtimeItemIdsByThread: {
          [threadId]: ["u1", "t1", "read-managed", "read-desktop", "t2"],
        },
        runtimeItemsByIdByThread: {
          [threadId]: {
            u1: {
              id: "u1",
              type: "user_message",
              state: "completed",
              payload: {
                content: [
                  { kind: "image", source: "attachment", path: attachedPath, name: "bug.png" },
                  { kind: "text", text: "investigate" },
                ],
              },
              streams: {},
            },
            t1: {
              id: "t1",
              type: "tool_call",
              state: "completed",
              payload: { name: "search", kind: "search", status: "success" },
              streams: {},
            },
            "read-managed": {
              id: "read-managed",
              type: "tool_call",
              state: "completed",
              payload: {
                name: "read_file",
                kind: "read",
                args: { path: managedPath },
                status: "success",
                images: [PNG_DATA],
              },
              streams: {},
            },
            "read-desktop": {
              id: "read-desktop",
              type: "tool_call",
              state: "completed",
              payload: {
                name: "Read",
                args: { file_path: attachedPath },
                status: "success",
                images: [PNG_DATA],
              },
              streams: {},
            },
            t2: {
              id: "t2",
              type: "command_execution",
              state: "completed",
              payload: { command: "git status", status: "success" },
              streams: {},
            },
          },
        },
        runtimeStructuralVersionByThread: { [threadId]: 1 },
      } as unknown as AppStoreState;

      expect(selectVisibleThreadTimelineEntries(state, threadId)).toEqual([
        { kind: "item", id: "u1" },
        {
          kind: "tool_call_group",
          id: "tool-call-group:t1",
          itemIds: ["t1", "read-managed", "read-desktop", "t2"],
        },
      ]);
    });

    it("groups consecutive standalone image tool calls into an image_group mosaic", () => {
      const threadId = "sequential-image-mosaic";
      const imageTool = (id: string, path: string): RuntimeChatItem => ({
        id,
        type: "tool_call",
        state: "completed",
        payload: {
          name: "read_file",
          kind: "read",
          args: { path },
          status: "success",
          images: [PNG_DATA],
        },
        streams: {},
      });
      const state = {
        runtimeItemIdsByThread: {
          [threadId]: ["t1", "img1", "img2", "img3", "a1", "img4"],
        },
        runtimeItemsByIdByThread: {
          [threadId]: {
            t1: {
              id: "t1",
              type: "command_execution",
              state: "completed",
              payload: { command: "take screenshots", status: "success" },
              streams: {},
            },
            img1: imageTool("img1", "/tmp/step-1.png"),
            img2: imageTool("img2", "/tmp/step-2.png"),
            img3: imageTool("img3", "/tmp/step-3.png"),
            a1: {
              id: "a1",
              type: "assistant_message",
              state: "completed",
              payload: { content: [{ kind: "text", text: "Looks good" }] },
              streams: {},
            },
            img4: imageTool("img4", "/tmp/final.png"),
          },
        },
        runtimeStructuralVersionByThread: { [threadId]: 1 },
      } as unknown as AppStoreState;

      expect(selectVisibleThreadTimelineEntries(state, threadId)).toEqual([
        { kind: "item", id: "t1" },
        {
          kind: "image_group",
          id: "image-group:img1",
          itemIds: ["img1", "img2", "img3"],
        },
        { kind: "item", id: "a1" },
        { kind: "image_group", id: "image-group:img4", itemIds: ["img4"] },
      ]);
    });

    it("regroups into image_group on incremental tail updates and drops removed user attachments", () => {
      const threadId = "incremental-image-group-and-attachment-removal";
      const attachedPath = "/Users/me/Desktop/bug.png";
      let state = {
        runtimeItemIdsByThread: { [threadId]: ["u1", "img1"] },
        runtimeItemsByIdByThread: {
          [threadId]: {
            u1: {
              id: "u1",
              type: "user_message",
              state: "completed",
              payload: {
                content: [
                  { kind: "image", source: "attachment", path: attachedPath, name: "bug.png" },
                ],
              },
              streams: {},
            },
            img1: {
              id: "img1",
              type: "tool_call",
              state: "completed",
              payload: {
                name: "read_file",
                kind: "read",
                args: { path: "/tmp/shot-1.png" },
                status: "success",
                images: [PNG_DATA],
              },
              streams: {},
            },
          },
        },
        runtimeStructuralVersionByThread: { [threadId]: 1 },
      } as unknown as AppStoreState;

      expect(selectVisibleThreadTimelineEntries(state, threadId)).toEqual([
        { kind: "item", id: "u1" },
        { kind: "image_group", id: "image-group:img1", itemIds: ["img1"] },
      ]);

      // Incremental structural update +1 appending a 2nd standalone image regroups into image_group
      const nextIds = ["u1", "img1", "img2"];
      state = {
        ...state,
        runtimeItemIdsByThread: { [threadId]: nextIds },
        runtimeItemsByIdByThread: {
          [threadId]: {
            ...state.runtimeItemsByIdByThread[threadId],
            img2: {
              id: "img2",
              type: "tool_call",
              state: "completed",
              payload: {
                name: "read_file",
                kind: "read",
                args: { path: "/tmp/shot-2.png" },
                status: "success",
                images: [PNG_DATA],
              },
              streams: {},
            },
          },
        },
        runtimeStructuralVersionByThread: { [threadId]: 2 },
      } as unknown as AppStoreState;
      recordRuntimeStructuralChangeHint(threadId, 2, new Set(["img2"]));

      expect(selectVisibleThreadTimelineEntries(state, threadId)).toEqual([
        { kind: "item", id: "u1" },
        { kind: "image_group", id: "image-group:img1", itemIds: ["img1", "img2"] },
      ]);

      // Removing the attachment from u1 under an incremental hint drops the path from the set
      state = {
        ...state,
        runtimeItemsByIdByThread: {
          [threadId]: {
            ...state.runtimeItemsByIdByThread[threadId],
            u1: {
              id: "u1",
              type: "user_message",
              state: "completed",
              payload: { content: [{ kind: "text", text: "text only" }] },
              streams: {},
            },
          },
        },
        runtimeStructuralVersionByThread: { [threadId]: 3 },
      } as unknown as AppStoreState;
      recordRuntimeStructuralChangeHint(threadId, 3, new Set(["u1"]));

      expect(selectThreadUserAttachmentImagePaths(state, threadId).size).toBe(0);
    });

    it("folds adjacent in-progress image_view calls into the preceding image_group without folding lone pending calls", () => {
      const threadId = "pending-image-group-follower";
      const baseState = {
        runtimeItemIdsByThread: {
          [threadId]: ["pending-lone", "a1", "img1", "img2-pending"],
        },
        runtimeItemsByIdByThread: {
          [threadId]: {
            "pending-lone": {
              id: "pending-lone",
              type: "image_view",
              state: "started",
              payload: { name: "imageGeneration", status: "running" },
              streams: {},
            },
            a1: {
              id: "a1",
              type: "assistant_message",
              state: "completed",
              payload: { content: [{ kind: "text", text: "Generating..." }] },
              streams: {},
            },
            img1: {
              id: "img1",
              type: "image_view",
              state: "completed",
              payload: {
                name: "imageGeneration",
                status: "success",
                images: [PNG_DATA],
              },
              streams: {},
            },
            "img2-pending": {
              id: "img2-pending",
              type: "image_view",
              state: "started",
              payload: { name: "imageGeneration", status: "running" },
              streams: {},
            },
          },
        },
        runtimeStructuralVersionByThread: { [threadId]: 1 },
      } as unknown as AppStoreState;

      expect(selectVisibleThreadTimelineEntries(baseState, threadId)).toEqual([
        { kind: "item", id: "pending-lone" },
        { kind: "item", id: "a1" },
        {
          kind: "image_group",
          id: "image-group:img1",
          itemIds: ["img1", "img2-pending"],
        },
      ]);
    });
  });
});
// @vitest-environment node
