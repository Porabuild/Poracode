import { describe, expect, it } from "vitest";
import {
  createCursorSdkMapperState,
  mapCursorSdkInteractionUpdate,
  mapCursorSdkMessage,
  startCursorSdkTurn,
} from "./sdkCanonicalMapping";
import type { CursorSdkInteractionUpdate, CursorSdkMessage } from "./sdkProtocol";

const CURSOR_TOOL_ITEM_ID =
  /^cursor-tool-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const CURSOR_ASSISTANT_ITEM_ID =
  /^asst-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

describe("Cursor SDK 1.0.32–1.0.37 stream compatibility", () => {
  it("keeps a tool running after enumeration completes", () => {
    const state = createCursorSdkMapperState("thread");
    expect(startCursorSdkTurn(state, "turn")).toEqual([
      { type: "turn.started", threadId: "thread", turnId: "turn" },
    ]);
    const started = mapCursorSdkInteractionUpdate(
      {
        type: "tool-call-started",
        callId: "read-1",
        modelCallId: "model-read",
        toolCall: { type: "read", args: { path: "file" } },
      },
      state,
    );
    const startedEvent = started[0];
    if (startedEvent?.type !== "item.started") {
      throw new Error("expected tool-call-started to open item.started first");
    }
    expect(startedEvent.itemId).toMatch(CURSOR_TOOL_ITEM_ID);
    const itemId = startedEvent.itemId;
    expect(started).toEqual([
      {
        type: "item.started",
        threadId: "thread",
        itemId,
        itemType: "dynamic_tool_call",
        payload: {
          name: "read",
          kind: "read",
          locations: [{ path: "file" }],
          args: { path: "file" },
          status: "running",
        },
      },
      {
        type: "item.updated",
        threadId: "thread",
        itemId,
        payload: {
          name: "read",
          kind: "read",
          locations: [{ path: "file" }],
          args: { path: "file" },
          status: "running",
        },
      },
    ]);
    expect(
      mapCursorSdkInteractionUpdate({ type: "tool-requests-listed", callCount: 1 }, state),
    ).toEqual([]);
    expect(state.toolItems.size).toBe(1);
    const completed = mapCursorSdkInteractionUpdate(
      {
        type: "tool-call-completed",
        callId: "read-1",
        modelCallId: "model-read",
        toolCall: { type: "read", result: { success: { content: "done" } } },
      },
      state,
    );
    expect(completed).toEqual([
      {
        type: "item.updated",
        threadId: "thread",
        itemId,
        payload: {
          name: "read",
          kind: "read",
          locations: [{ path: "file" }],
          args: { path: "file" },
          result: { success: { content: "done" } },
          status: "success",
        },
      },
      {
        type: "item.completed",
        threadId: "thread",
        itemId,
        payload: {
          name: "read",
          kind: "read",
          locations: [{ path: "file" }],
          args: { path: "file" },
          result: { success: { content: "done" } },
          status: "success",
        },
      },
    ]);
  });

  it("does not synthesize a parent task for a nested enumeration notification", () => {
    const state = createCursorSdkMapperState("thread");
    expect(
      mapCursorSdkInteractionUpdate(
        {
          type: "tool-call-delta",
          callId: "task-1",
          modelCallId: "model-1",
          taskUpdate: { type: "tool-requests-listed", callCount: 2 },
        },
        state,
      ),
    ).toEqual([]);
    expect(state.toolItems.size).toBe(0);
  });

  it("tolerates future informational message types without breaking the stream", () => {
    const state = createCursorSdkMapperState("thread");
    expect(
      mapCursorSdkInteractionUpdate(
        { type: "future-update" } as unknown as CursorSdkInteractionUpdate,
        state,
      ),
    ).toEqual([]);
    expect(
      mapCursorSdkMessage(
        { type: "future-message", agent_id: "agent", run_id: "run" } as unknown as CursorSdkMessage,
        state,
      ),
    ).toEqual([]);
    const streamed = mapCursorSdkInteractionUpdate(
      { type: "text-delta", text: "still works" },
      state,
    );
    const opened = streamed[0];
    if (opened?.type !== "item.started") {
      throw new Error("expected text-delta to open the assistant message first");
    }
    expect(opened.itemId).toMatch(CURSOR_ASSISTANT_ITEM_ID);
    const itemId = opened.itemId;
    expect(streamed).toEqual([
      {
        type: "item.started",
        threadId: "thread",
        itemId,
        itemType: "assistant_message",
      },
      {
        type: "content.delta",
        threadId: "thread",
        itemId,
        stream: "assistant_text",
        delta: "still works",
      },
    ]);
  });
});
