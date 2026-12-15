import { describe, expect, it } from "vitest";
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import {
  createAcpMapperState,
  mapAcpSessionUpdate,
  PORACODE_ACP_PARENT_TOOL_CALL_ID_META_KEY,
} from "../acp/canonicalMapping";
import {
  createAntigravityPlanToolCallTransform,
  transformAntigravityPlanToolCall,
} from "./acpPlanSteps";
import { transformAntigravitySessionUpdate } from "./acp";

function updateStepsNotification(
  steps: Array<{ title: string; status: string }>,
  overrides: Record<string, unknown> = {},
): SessionNotification {
  return {
    sessionId: "sess-1",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "call_1",
      name: "update_steps",
      title: "Run update_steps",
      kind: "other",
      status: "completed",
      rawInput: { steps },
      ...overrides,
    },
  } as unknown as SessionNotification;
}

describe("transformAntigravityPlanToolCall", () => {
  it("translates agy acp update_steps tool calls into canonical todo_write updates", () => {
    const transform = createAntigravityPlanToolCallTransform();
    const transformed = transform(
      updateStepsNotification(
        [
          { title: "Check Windows agy usage behavior", status: "done" },
          { title: "Fix Windows Antigravity usage scanner", status: "in_progress" },
          { title: "Skip optional step", status: "skipped" },
          { title: "Run focused verification checks", status: "pending" },
          { title: "Retry failed step", status: "failed" },
        ],
        {
          _meta: { [PORACODE_ACP_PARENT_TOOL_CALL_ID_META_KEY]: "sub-1" },
        },
      ),
    );

    expect(transformed.update).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "call_1",
      name: "todo_write",
      title: "todo_write",
      _meta: { [PORACODE_ACP_PARENT_TOOL_CALL_ID_META_KEY]: "sub-1" },
      rawInput: {
        todos: [
          { content: "Check Windows agy usage behavior", status: "completed" },
          { content: "Fix Windows Antigravity usage scanner", status: "in_progress" },
          { content: "Skip optional step", status: "completed" },
          { content: "Run focused verification checks", status: "pending" },
          { content: "Retry failed step", status: "pending" },
        ],
      },
    });
  });

  it("populates and completes the shared ACP plan item without emitting a raw tool row", () => {
    const state = createAcpMapperState("thread-1");

    const started = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        updateStepsNotification(
          [
            { title: "Step one", status: "in_progress" },
            { title: "Step two", status: "pending" },
          ],
          { status: "in_progress" },
        ),
      ),
      state,
    );
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      type: "item.started",
      itemType: "plan",
      payload: {
        steps: [
          { step: "Step one", status: "in_progress" },
          { step: "Step two", status: "pending" },
        ],
      },
    });

    const completed = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        updateStepsNotification(
          [
            { title: "Step one", status: "done" },
            { title: "Step two", status: "done" },
          ],
          {
            sessionUpdate: "tool_call_update",
            name: undefined,
            title: undefined,
            status: "completed",
          },
        ),
      ),
      state,
    );
    expect(completed.map((event) => event.type)).toEqual(["item.updated", "item.completed"]);
    expect(completed[1]).toMatchObject({
      type: "item.completed",
      payload: {
        steps: [
          { step: "Step one", status: "completed" },
          { step: "Step two", status: "completed" },
        ],
      },
    });
  });

  it("tracks multi-frame update_steps calls from empty opening tool_call to bare tool_call_update", () => {
    const state = createAcpMapperState("thread-multi");

    const openingEvents = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate({
        sessionId: "sess-multi",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call_empty_open",
          name: "update_steps",
          title: "Run update_steps",
          kind: "other",
          status: "in_progress",
          rawInput: {},
        },
      } as unknown as SessionNotification),
      state,
    );
    expect(openingEvents).toEqual([]);
    expect(state.toolCallItems.size).toBe(0);

    const followUpEvents = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate({
        sessionId: "sess-multi",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call_empty_open",
          status: "completed",
          rawInput: {
            steps: [
              { title: "Inspect protocol", status: "done" },
              { title: "Run tests", status: "in_progress" },
            ],
          },
        },
      } as unknown as SessionNotification),
      state,
    );

    expect(
      followUpEvents.some((event) => "itemType" in event && event.itemType === "tool_call"),
    ).toBe(false);
    expect(followUpEvents).toHaveLength(1);
    expect(followUpEvents[0]).toMatchObject({
      type: "item.started",
      itemType: "plan",
      payload: {
        steps: [
          { step: "Inspect protocol", status: "completed" },
          { step: "Run tests", status: "in_progress" },
        ],
      },
    });
  });

  it("handles Run update_steps?, Running update_steps, stringified steps, and in-progress spelling", () => {
    const state = createAcpMapperState("thread-variants");

    const promptForm = transformAntigravitySessionUpdate({
      sessionId: "sess-variants",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_prompt_form",
        title: "Run update_steps?",
        kind: "other",
        status: "in_progress",
        rawInput: {
          steps: JSON.stringify([
            { title: "Step 1", status: "in-progress" },
            { title: "Step 2", status: "pending" },
          ]),
        },
      },
    } as unknown as SessionNotification);
    const started = mapAcpSessionUpdate(promptForm, state);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      type: "item.started",
      itemType: "plan",
      payload: {
        steps: [
          { step: "Step 1", status: "in_progress" },
          { step: "Step 2", status: "pending" },
        ],
      },
    });

    const runningForm = transformAntigravitySessionUpdate({
      sessionId: "sess-variants",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_running_form",
        title: "Running update_steps",
        kind: "other",
        status: "completed",
        rawInput: {
          steps: [
            { title: "Step 1", status: "done" },
            { title: "Step 2", status: "inprogress" },
          ],
        },
      },
    } as unknown as SessionNotification);
    const updated = mapAcpSessionUpdate(runningForm, state);
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({
      type: "item.updated",
      itemId: (started[0] as { itemId: string }).itemId,
      payload: {
        steps: [
          { step: "Step 1", status: "completed" },
          { step: "Step 2", status: "in_progress" },
        ],
      },
    });
  });

  it("emits a single completed plan when two-frame all-done update_steps carries identical steps", () => {
    const state = createAcpMapperState("thread-dedupe");

    const frame1 = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        updateStepsNotification(
          [
            { title: "Step one", status: "done" },
            { title: "Step two", status: "done" },
          ],
          {
            toolCallId: "call_done_1",
            status: "completed",
          },
        ),
      ),
      state,
    );
    expect(frame1.map((event) => event.type)).toEqual(["item.started", "item.completed"]);

    const frame2 = mapAcpSessionUpdate(
      transformAntigravitySessionUpdate(
        updateStepsNotification(
          [
            { title: "Step one", status: "done" },
            { title: "Step two", status: "done" },
          ],
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "call_done_1",
            status: "completed",
          },
        ),
      ),
      state,
    );
    expect(frame2).toEqual([]);
  });

  it("leaves unrelated tool calls untouched and suppresses empty update_steps frames", () => {
    const other: SessionNotification = {
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_2",
        title: "Read file",
        kind: "read",
        status: "in_progress",
      },
    };
    expect(transformAntigravityPlanToolCall(other)).toBe(other);

    const empty = updateStepsNotification([], { toolCallId: "call_empty", status: "completed" });
    const transformed = transformAntigravityPlanToolCall(empty);
    expect(transformed.update).toMatchObject({
      name: "todo_write",
      title: "todo_write",
      rawInput: { todos: [] },
    });
    const state = createAcpMapperState("thread-empty");
    expect(mapAcpSessionUpdate(transformed, state)).toEqual([]);
  });
});
