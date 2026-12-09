import { describe, expect, it } from "vitest";
import { flush, makeHarness, PARENT } from "./testHarness";

describe("SubagentRunManager", () => {
  describe("waitFor", () => {
    const tileCompleted = (runId: string, payload: Record<string, unknown>) => ({
      threadId: PARENT,
      event: {
        type: "item.completed",
        threadId: PARENT,
        itemId: `sub:${runId}`,
        payload,
      },
    });

    it("retains the provider's error when the turn fails without an onError callback", async () => {
      const h = makeHarness();
      const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
      await flush();
      h.handles[0]!.emit({
        type: "error",
        threadId: "child",
        message: "API rejected this model: subscription does not include access",
      });
      // ACP reports a runtime error and then turn.completed; it does not call onError.
      h.handles[0]!.completeTurn("failed");
      const result = await h.manager.waitFor(runId, 100, PARENT);
      expect(result).toEqual({
        status: "failed",
        output: "API rejected this model: subscription does not include access",
        error: {
          message: "API rejected this model: subscription does not include access",
          may_have_side_effects: true,
        },
      });
      expect(h.appended.filter((entry) => entry.event.type === "item.completed")).toEqual([
        tileCompleted(runId, {
          name: "Codex · GPT-5.5",
          status: "error",
          isCrossagent: true,
          crossagentStatus: "failed",
          crossagentProvider: "codex",
          result: "API rejected this model: subscription does not include access",
        }),
      ]);
    });

    it("does not fail a turn that recovers after a provider error", async () => {
      const h = makeHarness();
      const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
      await flush();
      h.handles[0]!.emit({ type: "error", threadId: "child", message: "temporary failure" });
      h.handles[0]!.completeTurn("completed");
      expect(await h.manager.waitFor(runId, 100, PARENT)).toEqual({
        status: "completed",
        output: "",
      });
    });

    it("does not carry an earlier provider's error into a fallback attempt", async () => {
      const h = makeHarness();
      const { runId } = h.manager.spawn(PARENT, {
        agent: "codex",
        prompt: "go",
        retryMode: "any-failure",
        fallbacks: [{ agent: "codex" }],
      });
      await flush();
      h.handles[0]!.emit({ type: "error", threadId: "child", message: "first provider failed" });
      h.handles[0]!.completeTurn("failed");
      await flush();
      h.handles[1]!.completeTurn("failed");
      const result = await h.manager.waitFor(runId, 100, PARENT);
      expect(result).toEqual({
        status: "failed",
        output: "Subagent turn failed",
        error: { message: "Subagent turn failed", may_have_side_effects: true },
        attempts: [
          {
            attempt: 1,
            provider: "codex",
            model: "gpt-5.5",
            status: "failed",
            output: "",
            error: "first provider failed",
            may_have_side_effects: true,
          },
          {
            attempt: 2,
            provider: "codex",
            model: "gpt-5.5",
            status: "failed",
            output: "",
            error: "Subagent turn failed",
            may_have_side_effects: true,
          },
        ],
      });
    });

    it("clears an earlier turn's diagnostic when a new turn starts", async () => {
      const h = makeHarness();
      const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
      await flush();
      h.handles[0]!.emit({ type: "error", threadId: "child", message: "recovered earlier error" });
      h.handles[0]!.emit({ type: "turn.started", threadId: "child", turnId: "next-turn" });
      h.handles[0]!.completeTurn("failed");
      expect(await h.manager.waitFor(runId, 100, PARENT)).toEqual({
        status: "failed",
        output: "Subagent turn failed",
        error: { message: "Subagent turn failed", may_have_side_effects: true },
      });
    });
  });
});
