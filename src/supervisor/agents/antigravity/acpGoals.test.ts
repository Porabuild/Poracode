import { describe, expect, it } from "vitest";
import { resolveThreadTitlePrompt } from "@/shared/threadTitle";
import { createAcpMapperState, mapAcpSessionUpdate } from "../acp/canonicalMapping";
import { createAntigravityAcpExtension } from "./acpExtension";
import { ANTIGRAVITY_GOAL_THREAD_TITLE_COMMAND, mapAntigravityGoalSlashCommand } from "./acpGoals";

describe("Antigravity /goal support", () => {
  it("titles threads from /goal <objective> while ignoring control verbs", () => {
    expect(
      resolveThreadTitlePrompt("/goal Ship Antigravity tools", [
        ANTIGRAVITY_GOAL_THREAD_TITLE_COMMAND,
      ]),
    ).toBe("Ship Antigravity tools");
    expect(resolveThreadTitlePrompt("/goal cancel", [ANTIGRAVITY_GOAL_THREAD_TITLE_COMMAND])).toBe(
      "/goal cancel",
    );
  });

  it("starts, cancels, and clears canonical goal items from /goal slash commands", () => {
    const state = createAcpMapperState("thread-goal");

    const started = mapAntigravityGoalSlashCommand("/goal Audit all ACP tools", state);
    expect(started).toHaveLength(2);
    expect(started[0]).toMatchObject({
      type: "item.started",
      itemType: "goal",
      payload: {
        action: "set",
        objective: "Audit all ACP tools",
        status: "active",
        availableActions: [],
      },
    });
    const goalItemId = (started[0] as { itemId: string }).itemId;

    const cancelled = mapAntigravityGoalSlashCommand("/goal cancel", state);
    expect(cancelled[0]).toMatchObject({
      type: "item.updated",
      itemId: goalItemId,
      payload: {
        action: "updated",
        objective: "Audit all ACP tools",
        status: "cancelled",
        availableActions: [],
      },
    });

    const cleared = mapAntigravityGoalSlashCommand("/goal clear", state);
    expect(cleared[0]).toMatchObject({
      type: "item.started",
      itemType: "goal",
      payload: {
        action: "cleared",
        availableActions: [],
      },
    });
  });

  it("strips GOAL_COMPLETE and GOAL_CANCELLED markers across chunk boundaries and updates goal status", () => {
    const extension = createAntigravityAcpExtension();
    const state = createAcpMapperState("thread-goal-stream", extension);
    const started = mapAntigravityGoalSlashCommand("/goal Finish migration", state);
    const goalItemId = (started[0] as { itemId: string }).itemId;

    const chunk1 = mapAcpSessionUpdate(
      {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "All done! <!-- GOAL_" },
        },
      },
      state,
    );
    const chunk2 = mapAcpSessionUpdate(
      {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "COMPLETE -->" },
        },
      },
      state,
    );

    const deltas = [...chunk1, ...chunk2]
      .filter((event) => event.type === "content.delta")
      .map((event) => (event as { delta: string }).delta)
      .join("");
    expect(deltas).toBe("All done! ");
    expect(chunk2).toContainEqual(
      expect.objectContaining({
        type: "item.updated",
        itemId: goalItemId,
        payload: expect.objectContaining({
          action: "updated",
          objective: "Finish migration",
          status: "complete",
          availableActions: [],
        }),
      }),
    );
  });

  it("flushes trailing HTML comment prefixes that are not goal markers at turn boundary", () => {
    const extension = createAntigravityAcpExtension();
    const state = createAcpMapperState("thread-goal-tail", extension);

    const chunk = mapAcpSessionUpdate(
      {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Note <!--" },
        },
      },
      state,
    );
    const flushed = extension.flushTurnBoundary?.(state) ?? [];
    const text = [...chunk, ...flushed]
      .filter((event) => event.type === "content.delta")
      .map((event) => (event as { delta: string }).delta)
      .join("");
    expect(text).toBe("Note <!--");
  });

  it("opens an assistant item when flushing standalone trailing prefixes and flushes before tool calls", () => {
    const extension = createAntigravityAcpExtension();
    const boundaryState = createAcpMapperState("thread-goal-standalone", extension);
    expect(
      mapAcpSessionUpdate(
        {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "<!--" },
          },
        },
        boundaryState,
      ),
    ).toEqual([]);
    const flushed = extension.flushTurnBoundary?.(boundaryState) ?? [];
    expect(flushed).toMatchObject([
      { type: "item.started", itemType: "assistant_message" },
      { type: "content.delta", stream: "assistant_text", delta: "<!--" },
    ]);

    const toolState = createAcpMapperState("thread-goal-tool", extension);
    const chunkEvents = mapAcpSessionUpdate(
      {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "x <" },
        },
      },
      toolState,
    );
    const beforeTool = mapAcpSessionUpdate(
      {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "read-1",
          title: "Read",
          kind: "read",
          status: "completed",
        },
      },
      toolState,
    );
    const deltas = [...chunkEvents, ...beforeTool]
      .filter((event) => event.type === "content.delta")
      .map((event) => (event as { delta: string }).delta)
      .join("");
    expect(deltas).toBe("x <");
  });

  it("ignores goal markers inside fenced code blocks and inline backticks while resetting on blank lines", () => {
    const extension = createAntigravityAcpExtension();
    const state = createAcpMapperState("thread-goal-code", extension);
    const started = mapAntigravityGoalSlashCommand("/goal Document markers", state);
    const goalItemId = (started[0] as { itemId: string }).itemId;

    const events = [
      ...mapAcpSessionUpdate(
        {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Example `<!-- GOAL_" },
          },
        },
        state,
      ),
      ...mapAcpSessionUpdate(
        {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "COMPLETE -->` and:\n```html\n<!-- GOAL_COMPLETE -->\n```\n~~~\n<!-- GOAL_CANCELLED -->\n~~~",
            },
          },
        },
        state,
      ),
    ];

    expect(events.some((event) => event.type === "item.updated")).toBe(false);
    const rendered = events
      .filter((event) => event.type === "content.delta")
      .map((event) => (event as { delta: string }).delta)
      .join("");
    expect(rendered).toContain("`<!-- GOAL_COMPLETE -->`");
    expect(rendered).toContain("```html\n<!-- GOAL_COMPLETE -->\n```");
    expect(rendered).toContain("~~~\n<!-- GOAL_CANCELLED -->\n~~~");

    // A blank line resets an unclosed inline backtick so a trailing marker still completes the goal.
    const afterBlank = mapAcpSessionUpdate(
      {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "\n`unclosed\n\nDone! <!-- GOAL_COMPLETE -->" },
        },
      },
      state,
    );
    expect(afterBlank).toContainEqual(
      expect.objectContaining({
        type: "item.updated",
        itemId: goalItemId,
        payload: expect.objectContaining({ status: "complete" }),
      }),
    );
  });

  it("keeps active goal state across turn resets and ignores subagent/suppressed text", () => {
    const extension = createAntigravityAcpExtension();
    const state = createAcpMapperState("thread-goal-multiturn", extension);
    const started = mapAntigravityGoalSlashCommand("/goal Multi-turn objective", state);
    const goalItemId = (started[0] as { itemId: string }).itemId;

    const subagentChunk = extension.handleAgentText?.({
      state,
      text: "<!-- GOAL_COMPLETE -->",
      parentToolCallId: "sub-1",
      suppressOutput: false,
    });
    expect(subagentChunk).toEqual({ events: [], text: "<!-- GOAL_COMPLETE -->" });

    const suppressedChunk = extension.handleAgentText?.({
      state,
      text: "<!-- GOAL_CANCELLED -->",
      parentToolCallId: undefined,
      suppressOutput: true,
    });
    expect(suppressedChunk).toEqual({ events: [], text: "" });

    extension.resetForTurnEnd?.(state);

    const turn2 = mapAcpSessionUpdate(
      {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Finished in turn 2 <!-- GOAL_COMPLETE -->" },
        },
      },
      state,
    );
    expect(turn2).toContainEqual(
      expect.objectContaining({
        type: "item.updated",
        itemId: goalItemId,
        payload: expect.objectContaining({
          objective: "Multi-turn objective",
          status: "complete",
        }),
      }),
    );
  });
});
