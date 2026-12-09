import {
  makeHarness,
  makeTestAttemptEnvironment,
  PARENT,
  PROJECT,
  flush,
  FakeHandle,
} from "./testHarness";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import type { AgentCapability, ProjectLocation, RuntimeEvent } from "@/shared/contracts";
import type { AgentAdapter, StructuredSessionHandle } from "@/supervisor/agents/base";
import type { SubagentAttemptEnvironment } from "./SubagentAttemptRunner";
import {
  MAX_CONCURRENT_CHILDREN_PER_PARENT,
  MAX_RETAINED_RUNS_PER_PARENT,
  MAX_RUNNING_OUTPUT_TAIL_CHARS,
  SubagentRunManager,
  SubagentSpawnError,
} from "./SubagentRunManager";
import { parseWaitOptions } from "./toolResult";
import { buildUnrestrictedChildConfig, type SubagentRunHost } from "./types";

describe("SubagentRunManager", () => {
  it.each([false, true, undefined] as const)(
    "delivers the selected fast setting %s to the structured child",
    async (fast) => {
      const h = makeHarness();
      h.manager.spawn(PARENT, {
        agent: "codex",
        prompt: "Inspect the assigned fixture.",
        ...(typeof fast === "boolean" ? { fast } : {}),
      });
      await flush();
      expect(h.inputs.map((input) => input.config.fast)).toEqual([fast]);
      expect(
        h.handles.flatMap((handle) => handle.startTurns.map((turn) => turn.config.fast)),
      ).toEqual([fast]);
      h.handles[0]!.completeTurn("completed");
    },
  );

  it.each([undefined, "compact"] as const)(
    "delivers worker scope instructions with the task in %s result mode",
    async (resultMode) => {
      const h = makeHarness();
      h.manager.spawn(PARENT, {
        agent: "codex",
        prompt: "Read the assigned files. Return exactly one finding.",
        ...(resultMode ? { resultMode } : {}),
      });
      await flush();
      const prompt = h.handles[0]!.startTurns[0]!.prompt;
      expect(prompt).toContain("Do not spawn nested agents or delegate through any tool");
      expect(prompt).toContain("unless this assignment explicitly permits it");
      expect(prompt).toContain("Read the assigned files. Return exactly one finding.");
      expect(prompt.includes("crossagents-result")).toBe(resultMode === "compact");
      h.handles[0]!.completeTurn("completed");
    },
  );

  it("uses a provider's declared unrestricted posture", () => {
    expect(
      buildUnrestrictedChildConfig(
        { model: "child" },
        {
          approvalPolicies: [
            { id: "on-request", label: "On Request" },
            { id: "never", label: "Full Access" },
          ],
          sandboxModes: [
            { id: "workspace-write", label: "Workspace Write" },
            { id: "danger-full-access", label: "Full Access" },
          ],
          bypassPermissions: {
            approvalPolicy: "never",
            sandboxMode: "danger-full-access",
          },
        },
      ),
    ).toEqual({
      model: "child",
      approvalPolicy: "never",
      sandboxMode: "danger-full-access",
    });
  });

  it("recognizes the ACP auto-approve convention when no bypass posture is declared", () => {
    expect(
      buildUnrestrictedChildConfig(
        { model: "child" },
        {
          approvalPolicies: [
            { id: "default", label: "Supervised" },
            { id: "never", label: "Auto Approve" },
          ],
          sandboxModes: [],
        },
      ),
    ).toEqual({ model: "child", approvalPolicy: "never" });
  });

  it("emits a synthetic Crossagent tool_call tile on spawn", () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "do work" });
    expect(runId).toMatch(/^[0-9a-f]{12}$/);
    expect(h.appended).toEqual([
      {
        threadId: PARENT,
        event: {
          type: "item.started",
          threadId: PARENT,
          itemId: `sub:${runId}`,
          itemType: "tool_call",
          payload: {
            name: "Codex · GPT-5.5",
            status: "running",
            isCrossagent: true,
            crossagentStatus: "running",
            crossagentProvider: "codex",
          },
        },
      },
    ]);
  });

  it.each([undefined, "Check login flow"])(
    "publishes a crew task title independently of route metadata (%s)",
    (name) => {
      const h = makeHarness();
      h.manager.spawn(PARENT, {
        agent: "codex",
        prompt: "Review\n  the login flow",
        ...(name ? { name } : {}),
        crewRole: { id: "builder", label: "Builder", parallel: 1 },
      });
      const started = h.appended.find((entry) => entry.event.type === "item.started");
      expect(
        (started?.event as Extract<RuntimeEvent, { type: "item.started" }> | undefined)?.payload,
      ).toMatchObject({
        title: name ?? "Review the login flow",
        subAgentType: "Builder",
        isCrossagent: true,
      });
    },
  );

  it("includes the selected effort and enabled Fast mode in the sub-agent name", () => {
    const h = makeHarness();
    h.manager.spawn(PARENT, {
      agent: "codex",
      name: "builder",
      prompt: "do work",
      effort: "high",
      fast: true,
    });
    const started = h.appended.find((a) => a.event.type === "item.started");
    const event = started?.event as Extract<RuntimeEvent, { type: "item.started" }> | undefined;
    expect(event?.payload).toMatchObject({
      name: "builder — Codex · GPT-5.5 · High · Fast",
    });
  });

  it("includes the selected model's sub-provider in the sub-agent name", () => {
    const h = makeHarness({
      providerLabel: "OpenCode",
      models: [{ id: "opencode-go/qwen3.8-max", label: "Qwen3.8 Max" }],
      subProviders: [{ id: "opencode-go", label: "OpenCode Go" }],
    });
    h.manager.spawn(PARENT, {
      agent: "codex",
      prompt: "do work",
      model: "opencode-go/qwen3.8-max",
      effort: "high",
    });
    const started = h.appended.find((a) => a.event.type === "item.started");
    const event = started?.event as Extract<RuntimeEvent, { type: "item.started" }> | undefined;
    expect(event?.payload).toMatchObject({
      name: "OpenCode · OpenCode Go · Qwen3.8 Max · High",
    });
  });

  it("shows a model once when its group has the same label", () => {
    const model = "claude-fable-5-2-high";
    const h = makeHarness({
      providerLabel: "Devin",
      models: [{ id: model, label: "Claude Fable 5.2" }],
      subProviders: [{ id: "fable", label: "Claude Fable 5.2" }],
      modelSubProvider: { [model]: "fable" },
    });
    h.manager.spawn(PARENT, {
      agent: "codex",
      name: "Design variants",
      prompt: "Propose variants",
      model,
      effort: "high",
    });
    const started = h.appended.find((entry) => entry.event.type === "item.started");
    expect(started?.event).toMatchObject({
      payload: { name: "Design variants — Devin · Claude Fable 5.2 · High" },
    });
  });

  it("re-tags child events: parentItemId → tile, itemIds prefixed with runId", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    h.handles[0]!.emit({
      type: "item.started",
      threadId: "child",
      itemId: "abc",
      itemType: "assistant_message",
    });
    const started = h.appended
      .map((a) => a.event)
      .filter(
        (e): e is Extract<RuntimeEvent, { type: "item.started" }> => e.type === "item.started",
      )
      .find((e) => e.itemId === `${runId}:1:abc`);
    expect(started).toBeDefined();
    expect(started!.threadId).toBe(PARENT);
    expect(started!.parentItemId).toBe(`sub:${runId}`);
  });

  it("forwards helper usage to the parent, billed to the helper's provider and role", async () => {
    const h = makeHarness();
    h.manager.spawn(PARENT, {
      agent: "codex",
      prompt: "go",
      crewRole: { id: "builder", label: "Builder", parallel: 1 },
    });
    await flush();
    const usage = {
      counterKind: "cumulative" as const,
      counter: 900,
      scopeId: "codex-session",
      epoch: 0,
      fresh: true,
      sampleId: "sample-1",
    };
    h.handles[0]!.emit({ type: "usage.spent", threadId: "child", usage });
    expect(h.appended.map((a) => a.event).filter((e) => e.type === "usage.spent")).toEqual([
      {
        type: "usage.spent",
        threadId: PARENT,
        usage: { ...usage, helper: { agentKind: "codex", crewRoleId: "builder" } },
      },
    ]);
  });

  it("updates collapsed step progress while child events are buffered", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    h.handles[0]!.emit({
      type: "item.started",
      threadId: "child",
      itemId: "step-1",
      itemType: "assistant_message",
    });
    h.handles[0]!.emit({
      type: "item.started",
      threadId: "child",
      itemId: "nested",
      itemType: "tool_call",
      parentItemId: "step-1",
      payload: { name: "Read", status: "running" },
    });
    h.handles[0]!.emit({
      type: "item.started",
      threadId: "child",
      itemId: "step-2",
      itemType: "tool_call",
      payload: { name: "Edit", status: "running" },
    });

    const updates = h.appended
      .map((entry) => entry.event)
      .filter(
        (event): event is Extract<RuntimeEvent, { type: "item.updated" }> =>
          event.type === "item.updated" && event.itemId === `sub:${runId}`,
      );
    expect(updates.map((event) => event.payload)).toEqual([
      { progress: { stepCount: 1 } },
      { progress: { stepCount: 2 } },
    ]);
  });

  it("nests a child item under its own prefixed parent when it already has one", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    h.handles[0]!.emit({
      type: "item.started",
      threadId: "child",
      itemId: "leaf",
      itemType: "assistant_message",
      parentItemId: "branch",
    });
    const started = h.appended
      .map((a) => a.event)
      .filter(
        (e): e is Extract<RuntimeEvent, { type: "item.started" }> => e.type === "item.started",
      )
      .find((e) => e.itemId === `${runId}:1:leaf`);
    expect(started!.parentItemId).toBe(`${runId}:1:branch`);
  });

  it("captures assistant text from content.delta and settles completed", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const handle = h.handles[0]!;
    handle.emit({
      type: "content.delta",
      threadId: "child",
      itemId: "m",
      stream: "assistant_text",
      delta: "Hel",
    });
    handle.emit({
      type: "content.delta",
      threadId: "child",
      itemId: "m",
      stream: "assistant_text",
      delta: "lo",
    });
    handle.completeTurn("completed");

    const result = await h.manager.waitFor(runId, 1000);
    expect(result).toEqual({ status: "completed", output: "Hello" });

    const completion = h.appended
      .map((a) => a.event)
      .filter(
        (e): e is Extract<RuntimeEvent, { type: "item.completed" }> => e.type === "item.completed",
      )
      .find((e) => e.itemId === `sub:${runId}`);
    expect(completion).toBeDefined();
    expect(completion!.payload).toMatchObject({
      status: "success",
      isCrossagent: true,
      result: "Hello",
    });
  });

  it("reconciles stream snapshots in delegated output before later text", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const handle = h.handles[0]!;
    const base = {
      type: "content.delta" as const,
      threadId: "child",
      itemId: "m1",
      stream: "assistant_text" as const,
    };
    handle.emit({ ...base, delta: "partial" });
    handle.emit({ ...base, delta: "correct", replace: true });
    handle.emit({ ...base, delta: " tail" });
    handle.completeTurn("completed");
    expect(await h.manager.waitFor(runId, 1000, undefined, parseWaitOptions({}))).toMatchObject({
      output: "correct tail",
      status: "completed",
    });
  });

  it("replaces an item's streamed output with its authoritative display payload", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const handle = h.handles[0]!;
    const original = "Draft: the wrong way";
    handle.emit({
      type: "content.delta",
      threadId: "child",
      itemId: "m1",
      stream: "assistant_text",
      delta: original,
    });
    // A Claude display hook rewrites the completed message after it streamed.
    const second = " Second message.";
    handle.emit({
      type: "item.updated",
      threadId: "child",
      itemId: "m1",
      payload: {
        content: [{ kind: "text", text: "Implemented feature X." }],
        displayAuthoritative: true,
      },
    });
    handle.emit({
      type: "content.delta",
      threadId: "child",
      itemId: "m2",
      stream: "assistant_text",
      delta: second,
    });
    handle.completeTurn("completed");

    const result = await h.manager.waitFor(runId, 1000, undefined, parseWaitOptions({}));
    expect(result).toEqual({
      status: "completed",
      output: "Implemented feature X. Second message.",
      total_output_chars: original.length + second.length,
    });
    expect(h.manager.getStatus(runId, undefined, parseWaitOptions({ full_output: true }))).toEqual({
      status: "completed",
      output: "Implemented feature X. Second message.",
    });
    expect(h.manager.getStatus(runId, undefined, { afterOutputChars: 5 })).toEqual({
      status: "completed",
      output: "Implemented feature X. Second message.",
      total_output_chars: original.length + second.length,
    });
  });

  it("drops hook-suppressed output from the settled result", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const handle = h.handles[0]!;
    const suppressed = "Secret scratchpad note";
    handle.emit({
      type: "content.delta",
      threadId: "child",
      itemId: "m1",
      stream: "assistant_text",
      delta: suppressed,
    });
    handle.emit({
      type: "item.updated",
      threadId: "child",
      itemId: "m1",
      payload: { content: [{ kind: "text", text: "" }], displayAuthoritative: true },
    });
    handle.emit({
      type: "content.delta",
      threadId: "child",
      itemId: "m2",
      stream: "assistant_text",
      delta: "Final answer.",
    });
    handle.completeTurn("completed");

    const result = await h.manager.waitFor(runId, 1000, undefined, parseWaitOptions({}));
    expect(result).toEqual({
      status: "completed",
      output: "Final answer.",
      total_output_chars: suppressed.length + "Final answer.".length,
    });
    expect(h.manager.getStatus(runId, undefined, parseWaitOptions({ full_output: true }))).toEqual({
      status: "completed",
      output: "Final answer.",
    });
    expect(h.manager.getStatus(runId, undefined, { afterOutputChars: 5 })).toEqual({
      status: "completed",
      output: "Final answer.",
      total_output_chars: suppressed.length + "Final answer.".length,
    });
    expect(h.manager.getStatus(runId, undefined, { afterOutputChars: suppressed.length })).toEqual({
      status: "completed",
      output: "Final answer.",
      total_output_chars: suppressed.length + "Final answer.".length,
    });
  });

  it("returns cursor-based output without consuming retries", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const handle = h.handles[0]!;
    handle.emit({
      type: "content.delta",
      threadId: "child",
      itemId: "m",
      stream: "assistant_text",
      delta: "first chunk. ",
    });
    const first = {
      status: "running",
      output: "first chunk. ",
      total_output_chars: 13,
    } as const;
    expect(h.manager.getStatus(runId, undefined, { afterOutputChars: 0 })).toEqual(first);
    expect(h.manager.getStatus(runId, undefined, { afterOutputChars: 0 })).toEqual(first);
    expect(h.manager.getStatus(runId, undefined, { afterOutputChars: 13 })).toEqual({
      status: "running",
      output: "",
      total_output_chars: 13,
    });

    handle.emit({
      type: "content.delta",
      threadId: "child",
      itemId: "m",
      stream: "assistant_text",
      delta: "final answer",
    });
    handle.completeTurn("completed");
    await expect(
      h.manager.waitFor(runId, 1000, undefined, { afterOutputChars: 13 }),
    ).resolves.toEqual({
      status: "completed",
      output: "final answer",
      total_output_chars: 25,
    });
  });

  it("uses an independent cursor for each run in a batch wait", async () => {
    const h = makeHarness();
    const firstRun = h.manager.spawn(PARENT, { agent: "codex", prompt: "one" });
    const secondRun = h.manager.spawn(PARENT, { agent: "codex", prompt: "two" });
    await flush();
    h.handles[0]!.emit({
      type: "content.delta",
      threadId: "child-1",
      itemId: "m",
      stream: "assistant_text",
      delta: "a".repeat(100),
    });
    h.handles[1]!.emit({
      type: "content.delta",
      threadId: "child-2",
      itemId: "m",
      stream: "assistant_text",
      delta: "b".repeat(20),
    });
    h.handles[0]!.emit({
      type: "content.delta",
      threadId: "child-1",
      itemId: "m",
      stream: "assistant_text",
      delta: "new-a",
    });
    h.handles[1]!.emit({
      type: "content.delta",
      threadId: "child-2",
      itemId: "m",
      stream: "assistant_text",
      delta: "new-b",
    });

    await expect(
      h.manager.waitForMany([firstRun.runId, secondRun.runId], 0, undefined, (runId) => ({
        afterOutputChars: runId === firstRun.runId ? 100 : 20,
      })),
    ).resolves.toEqual([
      {
        run_id: firstRun.runId,
        status: "running",
        output: "new-a",
        total_output_chars: 105,
      },
      {
        run_id: secondRun.runId,
        status: "running",
        output: "new-b",
        total_output_chars: 25,
      },
    ]);
  });

  it("tail-clips long mid-run output instead of re-delivering the whole transcript", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    h.handles[0]!.emit({
      type: "content.delta",
      threadId: "child",
      itemId: "m",
      stream: "assistant_text",
      delta: "x".repeat(2500),
    });

    const polled = h.manager.getStatus(runId, undefined, { afterOutputChars: 0 });
    expect(polled.status).toBe("running");
    expect(polled.total_output_chars).toBe(2500);
    expect(polled.output).toContain("1500 earlier chars omitted");
    expect(polled.output.endsWith("x".repeat(MAX_RUNNING_OUTPUT_TAIL_CHARS))).toBe(true);
    expect(polled.output.length).toBeLessThan(2500);
  });

  it("quiet monitoring reduces payload without consuming evidence or hiding requests", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const text = "Investigating the owned change. ".repeat(100);
    h.handles[0]!.emit({
      type: "content.delta",
      threadId: "child",
      itemId: "m",
      stream: "assistant_text",
      delta: text,
    });
    const progress = h.manager.getStatus(runId, PARENT, { afterOutputChars: 0 });
    const quiet = await h.manager.waitFor(runId, 0, PARENT, {
      outputMode: "quiet",
      afterOutputChars: 0,
    });
    expect(quiet).toEqual({ status: "running", output: "", total_output_chars: 0 });
    expect(JSON.stringify(quiet).length).toBeLessThan(JSON.stringify(progress).length / 10);
    expect(h.handles[0]!.disposed).toBe(false);
    h.handles[0]!.openRequest("approval");
    expect(
      h.manager.getStatus(runId, PARENT, { outputMode: "quiet", afterOutputChars: 7 }),
    ).toEqual({
      status: "running",
      output: "",
      total_output_chars: 7,
      pending_requests: 1,
    });
    expect(
      h.manager.getStatus(runId, PARENT, { outputMode: "quiet", fullOutput: true }).output,
    ).toBe(text);
    h.handles[0]!.completeTurn("completed");
    const completed = await h.manager.waitFor(runId, 0, PARENT, {
      outputMode: "quiet",
      afterOutputChars: quiet.total_output_chars!,
    });
    expect(completed.output).toBe(text);
    expect(completed.status).toBe("completed");
    expect(completed.total_output_chars).toBe(text.length);
    expect(completed).toEqual(h.manager.getStatus(runId, PARENT, { afterOutputChars: 0 }));
  });

  it("preserves mixed batch evidence across progress, quiet, approval resolution and settlement", async () => {
    const h = makeHarness();
    const runs = h.manager.spawnMany(PARENT, [
      { agent: "codex", prompt: "one" },
      { agent: "codex", prompt: "two" },
    ]);
    await flush();
    const first = runs[0]!.runId;
    const second = runs[1]!.runId;
    const emit = (index: number, delta: string) =>
      h.handles[index]!.emit({
        type: "content.delta",
        threadId: "child",
        itemId: "m",
        stream: "assistant_text",
        delta,
      });
    emit(0, "Read ✅\n");
    const consumed = h.manager.getStatus(first, PARENT, {
      afterOutputChars: 0,
    }).total_output_chars!;
    const unread = "Evidence 🧪\n".repeat(2000);
    emit(0, unread);
    emit(1, "second result");
    h.handles[0]!.openRequest("approval");
    h.handles[1]!.completeTurn("completed");
    const options = (id: string) => ({
      outputMode: "quiet" as const,
      afterOutputChars: id === first ? consumed : 0,
    });
    const mixed = await h.manager.waitForMany([first, second], 0, PARENT, options, "any");
    expect(mixed[0]).toMatchObject({
      status: "running",
      output: "",
      total_output_chars: consumed,
      pending_requests: 1,
    });
    expect(mixed[1]).toMatchObject({ status: "completed", output: "second result" });
    h.handles[0]!.emit({
      type: "request.resolved",
      threadId: "child",
      requestId: "approval",
      outcome: "accepted",
    });
    expect(h.manager.getStatus(first, PARENT, options(first)).pending_requests).toBeUndefined();
    h.handles[0]!.completeTurn("completed");
    const settled = h.manager.getStatus(first, PARENT, options(first));
    expect(settled).toEqual(h.manager.getStatus(first, PARENT, { afterOutputChars: consumed }));
    expect(settled.output).toContain("earlier chars omitted");
    expect(h.manager.getStatus(first, PARENT, { ...options(first), fullOutput: true }).output).toBe(
      "Read ✅\n" + unread,
    );
  });

  it("quiet monitoring preserves ownership errors and failed-run diagnostics", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    expect(h.manager.getStatus(runId, "foreign", { outputMode: "quiet" })).toEqual({
      status: "failed",
      output: `Unknown run_id: ${runId}`,
    });
    h.handles[0]!.listener!.onError("verification failed");
    const quiet = h.manager.getStatus(runId, PARENT, { outputMode: "quiet", afterOutputChars: 0 });
    expect(quiet).toEqual(h.manager.getStatus(runId, PARENT, { afterOutputChars: 0 }));
    expect(quiet.error?.message).toContain("verification failed");
  });

  it("wait-any returns when one child settles and leaves the others running", async () => {
    const h = makeHarness();
    const runs = h.manager.spawnMany(PARENT, [
      { agent: "codex", prompt: "one" },
      { agent: "codex", prompt: "two" },
    ]);
    await flush();
    const waiting = h.manager.waitForMany(
      runs.map((run) => run.runId),
      1000,
      PARENT,
      undefined,
      "any",
    );
    h.handles[0]!.completeTurn("completed");
    expect((await waiting).map((run) => run.status)).toEqual(["completed", "running"]);
    expect(h.handles[1]!.disposed).toBe(false);
    await flush();
    expect(h.manager.getCapacity(PARENT)).toEqual({
      running: 1,
      limit: MAX_CONCURRENT_CHILDREN_PER_PARENT,
      available_slots: MAX_CONCURRENT_CHILDREN_PER_PARENT - 1,
    });
    expect(h.manager.getCapacity("other-parent")).toEqual({
      running: 0,
      limit: MAX_CONCURRENT_CHILDREN_PER_PARENT,
      available_slots: MAX_CONCURRENT_CHILDREN_PER_PARENT,
    });
    h.manager.cancelAllForThread(PARENT);
    await flush();
  });

  it("wait-any times out without cancelling and handles settled or foreign IDs immediately", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    expect((await h.manager.waitForMany([runId], 0, PARENT, undefined, "any"))[0]?.status).toBe(
      "running",
    );
    expect(
      (await h.manager.waitForMany([runId], 1000, "other-parent", undefined, "any"))[0]?.status,
    ).toBe("failed");
    await h.manager.cancel(runId);
    expect((await h.manager.waitForMany([runId], 1000, PARENT, undefined, "any"))[0]?.status).toBe(
      "cancelled",
    );
  });

  it("steers only a ready live child owned by the caller", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await expect(h.manager.steer(runId, "focus", PARENT)).rejects.toThrow(/still starting/);
    await flush();
    const steer = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(async () => {});
    h.handles[0]!.steerTurn = steer;
    expect(h.manager.listRuns(PARENT)[0]?.can_steer).toBe(true);
    await expect(h.manager.steer(runId, "focus", "other-parent")).rejects.toThrow(/Unknown run_id/);
    expect(steer).not.toHaveBeenCalled();
    await h.manager.steer(runId, "focus", PARENT);
    expect(steer).toHaveBeenCalledWith("focus", h.inputs[0]!.config);
    expect(h.handles).toHaveLength(1);
    expect(h.handles[0]!.interrupted).toBe(false);
    steer.mockRejectedValueOnce(new Error("provider rejected steer"));
    await expect(h.manager.steer(runId, "again", PARENT)).rejects.toThrow(/provider rejected/);
    await h.manager.cancel(runId);
    expect(h.manager.listRuns(PARENT)[0]?.can_steer).toBe(false);
    await expect(h.manager.steer(runId, "again", PARENT)).rejects.toThrow(
      /no completed, resumable/,
    );
  });

  it("rejects a steer that the provider's live settings would need a restart for", async () => {
    // The child launched with the consent on; the live host now reports it off,
    // so this writer's fixed posture can no longer serve a continuation.
    const h = makeHarness({
      subagentAgentSettingKeys: ["allowModelTraining"],
      agentSettings: { allowModelTraining: true },
    });
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const steer = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(async () => {});
    h.handles[0]!.steerTurn = steer;
    // The provider's real handle compares the live settings with its launch
    // posture; emulate that verdict for this attempt's live location.
    h.handles[0]!.requiresRestartForConfig = vi.fn<
      NonNullable<StructuredSessionHandle["requiresRestartForConfig"]>
    >(() => true);

    await expect(h.manager.steer(runId, "focus", PARENT)).rejects.toThrow(
      /settings changed; start a fresh continuation/,
    );
    // The steer never reached the provider, and the live child keeps running.
    expect(steer).not.toHaveBeenCalled();
    expect(h.handles[0]!.disposed).toBe(false);
    expect(h.manager.listRuns(PARENT)[0]?.status).toBe("running");
    await h.manager.cancel(runId);
  });

  it.each(["event", "accepted"])(
    "blocks steering until the initial turn is ready via %s",
    async (signal) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const start = vi.spyOn(FakeHandle.prototype, "startTurn").mockImplementationOnce(() => gate);
      const h = makeHarness();
      try {
        const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
        await flush();
        const handle = h.handles[0]!;
        const steer = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(async () => {});
        handle.steerTurn = steer;
        handle.update("working");
        expect(h.manager.listRuns(PARENT)[0]?.can_steer).toBe(false);
        await expect(h.manager.steer(runId, "focus", PARENT)).rejects.toThrow(/still starting/);
        expect(steer).not.toHaveBeenCalled();
        if (signal === "event")
          handle.emit({ type: "turn.started", threadId: "child", turnId: "initial" });
        else {
          release();
          await flush();
        }
        expect(h.manager.listRuns(PARENT)[0]?.can_steer).toBe(true);
        await h.manager.steer(runId, "focus", PARENT);
        expect(steer).toHaveBeenCalledOnce();
      } finally {
        release();
        h.manager.cancelAllForThread(PARENT);
        await flush();
        start.mockRestore();
      }
    },
  );

  it.each(["event", "working"])(
    "keeps a steer follow-up alive after completion via %s",
    async (signal) => {
      const h = makeHarness();
      const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
      await flush();
      const handle = h.handles[0]!;
      handle.steerTurn = async () => {
        handle.completeTurn("completed");
        handle.update("idle");
        expect(handle.disposed).toBe(false);
        if (signal === "working") handle.update("working");
        else handle.emit({ type: "turn.started", threadId: "child", turnId: "follow-up" });
      };
      await h.manager.steer(runId, "follow up", PARENT);
      expect(h.manager.getStatus(runId).status).toBe("running");
      expect(handle.disposed).toBe(false);
      handle.completeTurn("completed");
      expect(h.manager.getStatus(runId).status).toBe("completed");
      await flush();
      expect(handle.disposed).toBe(true);
    },
  );

  it("steers a child without native steerTurn by interrupting and restarting the turn", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const handle = h.handles[0]!;
    expect(handle.steerTurn).toBeUndefined();
    expect(h.manager.listRuns(PARENT)[0]?.can_steer).toBe(true);
    const prepare = vi.fn<() => Promise<void>>(async () => {});
    (handle as StructuredSessionHandle).prepareSteerInterrupt = prepare;
    handle.update("working");

    const steering = h.manager.steer(runId, "focus", PARENT);
    await flush();
    expect(prepare).toHaveBeenCalledOnce();
    expect(handle.interrupted).toBe(true);
    expect(handle.startTurns).toHaveLength(1);
    // The interrupted turn settles like a normal completion; the run must stay alive.
    handle.completeTurn("interrupted");
    handle.update("idle");
    await steering;
    expect(handle.startTurns).toHaveLength(2);
    expect(handle.startTurns[1]).toEqual({ prompt: "focus", config: h.inputs[0]!.config });
    expect(h.manager.getStatus(runId).status).toBe("running");
    expect(handle.disposed).toBe(false);

    handle.emit({ type: "turn.started", threadId: "child", turnId: "follow-up" });
    handle.update("working");
    handle.completeTurn("completed");
    handle.update("idle");
    expect(h.manager.getStatus(runId).status).toBe("completed");
    await flush();
    expect(handle.disposed).toBe(true);
  });

  it.each(["idle-first", "event-first"] as const)(
    "settles a steered full-turn promise with %s completion signals",
    async (order) => {
      const h = makeHarness();
      const { runId } = h.manager.spawn(PARENT, {
        agent: "codex",
        prompt: "go",
        resultMode: "compact",
      });
      await flush();
      const handle = h.handles[0]!;
      const turn = Promise.withResolvers<void>();
      handle.interruptTurn = async () => {
        handle.completeTurn("interrupted");
        handle.update("idle");
      };
      handle.startTurn = () => {
        handle.update("working");
        return turn.promise;
      };
      const dispose = vi.spyOn(handle, "dispose");
      const steering = h.manager.steer(runId, "finish the implementation", PARENT);
      await flush();
      const joined = h.manager.waitFor(runId, 1_000, PARENT, { includeTrace: true });
      handle.emit({
        type: "content.delta",
        threadId: "child",
        itemId: "final-report",
        stream: "assistant_text",
        delta: '```crossagents-result\n{"version":1,"status":"completed"}\n```',
      });
      if (order === "idle-first") handle.update("idle");
      handle.completeTurn("completed");
      if (order === "event-first") handle.update("idle");
      turn.resolve();
      await steering;
      expect(await joined).toMatchObject({
        status: "completed",
        result_error: expect.any(String),
        trace: { attempts: [{ index: 1, status: "completed" }] },
      });
      await flush();
      expect(dispose).toHaveBeenCalledOnce();
    },
  );

  it("preserves a replacement that completes inside startTurn", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const handle = h.handles[0]!;
    handle.interruptTurn = async () => handle.completeTurn("interrupted");
    handle.startTurn = async () => {
      handle.update("working");
      handle.completeTurn("completed");
      handle.update("idle");
    };
    await h.manager.steer(runId, "finish", PARENT);
    expect(h.manager.getStatus(runId).status).toBe("completed");
  });

  it.each([false, true])(
    "observes replacement rejection with delivery already acknowledged: %s",
    async (acknowledged) => {
      const h = makeHarness();
      const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
      await flush();
      const handle = h.handles[0]!;
      const turn = Promise.withResolvers<void>();
      handle.interruptTurn = async () => handle.completeTurn("interrupted");
      handle.startTurn = () => {
        if (acknowledged) handle.update("working");
        return turn.promise;
      };
      const steering = h.manager.steer(runId, "finish", PARENT);
      const delivery = steering.catch((error: unknown) => error);
      await flush();
      if (acknowledged) await steering;
      turn.reject(new Error("replacement prompt failed"));
      await delivery;
      await flush();
      expect(h.manager.getStatus(runId)).toMatchObject({
        status: "failed",
        error: { message: "replacement prompt failed", may_have_side_effects: true },
      });
      expect(handle.disposed).toBe(true);
    },
  );

  it.each(["completed", "cancelled"] as const)(
    "handles replacement %s before dispatch acknowledgement",
    async (state) => {
      const h = makeHarness();
      const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
      await flush();
      const handle = h.handles[0]!;
      const turn = Promise.withResolvers<void>();
      handle.interruptTurn = async () => handle.completeTurn("interrupted");
      handle.startTurn = () => turn.promise;
      const delivery = h.manager.steer(runId, "finish", PARENT).catch((error: unknown) => error);
      await flush();
      handle.completeTurn(state);
      const stopped = expect.any(Error);
      expect(await delivery).toEqual(state === "completed" ? { runId } : stopped);
      expect(h.manager.getStatus(runId).status).toBe(
        state === "completed" ? "completed" : "failed",
      );
      turn.resolve();
      await flush();
      expect(handle.disposed).toBe(true);
    },
  );

  it("releases pending steering on cancel without waiting for the prompt promise", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const handle = h.handles[0]!;
    const turn = Promise.withResolvers<void>();
    handle.interruptTurn = async () => handle.completeTurn("interrupted");
    handle.startTurn = () => turn.promise;
    const delivery = h.manager.steer(runId, "finish", PARENT).catch((error: unknown) => error);
    await flush();
    await h.manager.cancel(runId, PARENT);
    expect(await delivery).toBeInstanceOf(Error);
    turn.reject(new Error("cancelled prompt"));
    await flush();
    expect(h.manager.getStatus(runId).status).toBe("cancelled");
    expect(handle.disposed).toBe(true);
  });

  it("ignores a late rejected prompt from an earlier accepted correction", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const handle = h.handles[0]!;
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    let starts = 0;
    handle.interruptTurn = async () => handle.completeTurn("interrupted");
    handle.startTurn = () => {
      handle.update("working");
      return starts++ === 0 ? first.promise : second.promise;
    };
    await h.manager.steer(runId, "first correction", PARENT);
    await h.manager.steer(runId, "second correction", PARENT);
    first.reject(new Error("previous prompt was interrupted"));
    await flush();
    expect(h.manager.getStatus(runId).status).toBe("running");
    handle.completeTurn("completed");
    second.resolve();
    await flush();
    expect(h.manager.getStatus(runId).status).toBe("completed");
    expect(handle.disposed).toBe(true);
  });

  it("fails a fallback steer when the interrupted child errors instead of settling", async () => {
    const h = makeHarness({ interruptError: "child crashed" });
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const handle = h.handles[0]!;
    await expect(h.manager.steer(runId, "focus", PARENT)).rejects.toThrow(
      /stopped before the message/,
    );
    expect(handle.startTurns).toHaveLength(1);
    expect(h.manager.getStatus(runId).status).toBe("failed");
  });

  it("times out a fallback steer when the child never acknowledges the interrupt", async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness();
      const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
      await vi.advanceTimersByTimeAsync(0);
      const handle = h.handles[0]!;
      const steering = h.manager.steer(runId, "focus", PARENT);
      steering.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(steering).rejects.toThrow(/did not accept the message in time/);
      expect(handle.startTurns).toHaveLength(1);
      expect(h.manager.getStatus(runId).status).toBe("running");
      expect(h.manager.listRuns(PARENT)[0]?.can_steer).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes completion after steering and keeps cancellation immediate", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    h.handles[0]!.steerTurn = async () => {
      h.handles[0]!.completeTurn("completed");
    };
    await h.manager.steer(runId, "focus", PARENT);
    expect(h.manager.getStatus(runId).status).toBe("completed");
    const next = h.manager.spawn(PARENT, { agent: "codex", prompt: "next" });
    await flush();
    let release!: () => void;
    h.handles[1]!.steerTurn = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const steering = h.manager.steer(next.runId, "focus", PARENT);
    await expect(h.manager.steer(next.runId, "concurrent", PARENT)).rejects.toThrow(
      /still being delivered/,
    );
    await h.manager.cancel(next.runId);
    release();
    await expect(steering).rejects.toThrow(/stopped before the message/);
    expect(h.handles[1]!.disposed).toBe(true);
  });

  it("settles a failed steer follow-up after the original turn completed", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    h.handles[0]!.steerTurn = async () => {
      h.handles[0]!.completeTurn("completed");
      h.handles[0]!.update("idle");
      h.handles[0]!.update("working");
      throw new Error("follow-up failed");
    };
    await expect(h.manager.steer(runId, "focus", PARENT)).rejects.toThrow("follow-up failed");
    expect(h.manager.getStatus(runId).status).toBe("failed");
    expect(h.manager.getCapacity(PARENT).running).toBe(0);
    await flush();
    expect(h.handles[0]!.disposed).toBe(true);
  });

  it("does not let a failed attempt's pending steer block its fallback completion", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, {
      agent: "codex",
      prompt: "go",
      retryMode: "any-failure",
      fallbacks: [{ agent: "codex" }],
    });
    await flush();
    let release!: () => void;
    h.handles[0]!.steerTurn = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const steering = h.manager.steer(runId, "focus", PARENT);
    h.handles[0]!.completeTurn("failed");
    await flush();
    h.handles[1]!.completeTurn("completed");
    release();
    await expect(steering).rejects.toThrow(/stopped before the message/);
    expect(h.manager.getStatus(runId).status).toBe("completed");
    expect(h.manager.getCapacity(PARENT).running).toBe(0);
  });

  it("does not let a stale steer clear a replacement attempt's steering state", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, {
      agent: "codex",
      prompt: "go",
      retryMode: "any-failure",
      fallbacks: [{ agent: "codex" }],
    });
    await flush();
    let releaseFirst!: () => void;
    h.handles[0]!.steerTurn = () =>
      new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    const first = h.manager.steer(runId, "first", PARENT);
    h.handles[0]!.completeTurn("failed");
    await flush();
    let releaseSecond!: () => void;
    h.handles[1]!.steerTurn = () =>
      new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });
    const second = h.manager.steer(runId, "second", PARENT);
    h.handles[1]!.completeTurn("completed");
    releaseFirst();
    await expect(first).rejects.toThrow(/stopped before the message/);
    expect(h.manager.getStatus(runId).status).toBe("running");
    expect(h.manager.listRuns(PARENT)[0]?.can_steer).toBe(false);
    releaseSecond();
    await second;
    expect(h.manager.getStatus(runId).status).toBe("completed");
  });

  it("returns the complete transcript when full_output is requested", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const transcript = "y".repeat(3000);
    h.handles[0]!.emit({
      type: "content.delta",
      threadId: "child",
      itemId: "m",
      stream: "assistant_text",
      delta: transcript,
    });
    // Read through the incremental path first, then ask for the full history anyway.
    h.manager.getStatus(runId, undefined, { afterOutputChars: 0 });
    expect(h.manager.getStatus(runId, undefined, { fullOutput: true })).toEqual({
      status: "running",
      output: transcript,
    });
  });

  it("settles on an idle update after the child turn starts", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();

    h.handles[0]!.emit({ type: "turn.started", threadId: "child", turnId: "initial" });
    h.handles[0]!.update("idle");

    await expect(h.manager.waitFor(runId, 1000)).resolves.toEqual({
      status: "completed",
      output: "",
    });
  });

  it("does NOT forward child turn.completed onto the parent stream", async () => {
    const h = makeHarness();
    h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    h.handles[0]!.completeTurn("completed");
    const forwardedTurn = h.appended.find((a) => a.event.type === "turn.completed");
    expect(forwardedTurn).toBeUndefined();
  });

  it("terminalizes provider-native delegated items left running when the child settles", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const handle = h.handles[0]!;

    for (const itemId of ["explore-github", "explore-git", "explore-misc"]) {
      handle.emit({
        type: "item.started",
        threadId: "child",
        itemId,
        itemType: "tool_call",
        payload: {
          name: `Agent (explore): ${itemId}`,
          status: "running",
          isSubAgent: true,
        },
      });
    }
    handle.emit({
      type: "item.started",
      threadId: "child",
      itemId: "nested-command",
      itemType: "command_execution",
      parentItemId: "explore-github",
      payload: { command: "gh pr list", status: "running" },
    });
    handle.completeTurn("completed");
    await h.manager.waitFor(runId, 1000);

    const completed = h.appended
      .map((entry) => entry.event)
      .filter(
        (event): event is Extract<RuntimeEvent, { type: "item.completed" }> =>
          event.type === "item.completed",
      );
    const outerIndex = completed.findIndex((event) => event.itemId === `sub:${runId}`);
    expect(outerIndex).toBeGreaterThanOrEqual(0);
    const nestedIndex = completed.findIndex(
      (event) => event.itemId === `${runId}:1:nested-command`,
    );
    const nestedParentIndex = completed.findIndex(
      (event) => event.itemId === `${runId}:1:explore-github`,
    );
    expect(nestedIndex).toBeGreaterThanOrEqual(0);
    expect(nestedIndex).toBeLessThan(nestedParentIndex);

    for (const itemId of ["explore-github", "explore-git", "explore-misc"]) {
      const childIndex = completed.findIndex((event) => event.itemId === `${runId}:1:${itemId}`);
      expect(childIndex).toBeGreaterThanOrEqual(0);
      expect(childIndex).toBeLessThan(outerIndex);
      expect(completed[childIndex]!.payload).toMatchObject({
        status: "error",
        isSubAgent: true,
      });
    }
  });

  it("run_agent-style wait returns running on timeout", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const result = await h.manager.waitFor(runId, 5);
    expect(result.status).toBe("running");
  });

  it("cancel interrupts and disposes the child, settling cancelled", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    await h.manager.cancel(runId);
    expect(h.handles[0]!.interrupted).toBe(true);
    expect(h.handles[0]!.disposed).toBe(true);
    expect(h.manager.getStatus(runId).status).toBe("cancelled");
  });

  it("keeps explicit cancellation terminal when provider teardown reports Aborted", async () => {
    const h = makeHarness({ interruptError: "Aborted" });
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();

    await h.manager.cancel(runId);

    expect(h.manager.getStatus(runId)).toMatchObject({ status: "cancelled", output: "" });
    const completion = h.appended
      .map(({ event }) => event)
      .find(
        (event): event is Extract<RuntimeEvent, { type: "item.completed" }> =>
          event.type === "item.completed" && event.itemId === `sub:${runId}`,
      );
    expect(completion?.payload).toMatchObject({
      status: "error",
      crossagentStatus: "cancelled",
    });
    expect(completion?.payload).not.toHaveProperty("result");
  });

  it("cancelAllForThread cancels live children and evicts records", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    h.manager.cancelAllForThread(PARENT);
    await flush();
    expect(h.handles[0]!.disposed).toBe(true);
    // Record evicted → unknown run_id.
    expect(h.manager.getStatus(runId).output).toContain("Unknown run_id");
  });

  it("disposes a structured handle that finishes creating after cancellation", async () => {
    const h = makeHarness({ deferCreate: true });
    h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    h.manager.cancelAllForThread(PARENT);
    h.releaseCreate();
    await flush();
    await flush();
    expect(h.handles[0]?.disposed).toBe(true);
    expect(h.handles[0]?.startTurns).toEqual([]);
  });

  it("enforces the per-parent concurrency cap", () => {
    const h = makeHarness();
    for (let i = 0; i < MAX_CONCURRENT_CHILDREN_PER_PARENT; i++) {
      h.manager.spawn(PARENT, { agent: "codex", prompt: `t${i}` });
    }
    expect(() => h.manager.spawn(PARENT, { agent: "codex", prompt: "overflow" })).toThrow(
      SubagentSpawnError,
    );
  });

  it("runs the maximum children across individual and batch calls and reuses a freed slot", async () => {
    const h = makeHarness();
    const first = h.manager.spawn(PARENT, { agent: "codex", prompt: "first" });
    const rest = h.manager.spawnMany(
      PARENT,
      Array.from({ length: MAX_CONCURRENT_CHILDREN_PER_PARENT - 1 }, (_, index) => ({
        agent: "codex",
        prompt: `task ${index}`,
      })),
    );
    await flush();
    expect(h.handles).toHaveLength(MAX_CONCURRENT_CHILDREN_PER_PARENT);
    expect(rest).toHaveLength(MAX_CONCURRENT_CHILDREN_PER_PARENT - 1);
    expect(() => h.manager.spawn(PARENT, { agent: "codex", prompt: "overflow" })).toThrow(
      new RegExp(
        `max ${MAX_CONCURRENT_CHILDREN_PER_PARENT}, ${MAX_CONCURRENT_CHILDREN_PER_PARENT} already running`,
      ),
    );
    await h.manager.cancel(first.runId);
    expect(() => h.manager.spawn(PARENT, { agent: "codex", prompt: "replacement" })).not.toThrow();
    h.manager.cancelAllForThread(PARENT);
    await flush();
  });

  it("atomically starts a validated batch in parallel", async () => {
    const h = makeHarness({
      models: [
        { id: "gpt-5.5", label: "GPT-5.5" },
        { id: "gpt-5.6", label: "GPT-5.6" },
      ],
    });
    const runs = h.manager.spawnMany(PARENT, [
      { agent: "codex", model: "gpt-5.5", prompt: "one" },
      { agent: "codex", model: "gpt-5.6", prompt: "two" },
    ]);
    expect(runs).toEqual([
      { runId: expect.stringMatching(/^[0-9a-f]{12}$/) },
      { runId: expect.stringMatching(/^[0-9a-f]{12}$/) },
    ]);
    expect(runs[0]!.runId).not.toBe(runs[1]!.runId);
    await flush();
    expect(h.inputs.map((input) => input.config.model)).toEqual(["gpt-5.5", "gpt-5.6"]);
    expect(h.handles).toHaveLength(2);
  });

  it("does not partially start a batch when one task is invalid", () => {
    const h = makeHarness();
    let thrown: unknown;
    try {
      h.manager.spawnMany(PARENT, [
        { agent: "codex", prompt: "valid" },
        { agent: "codex", model: "hidden-or-unknown", prompt: "invalid" },
      ]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SubagentSpawnError);
    expect((thrown as Error).message).toBe("Unknown model: hidden-or-unknown");
    expect(h.appended).toEqual([]);
    expect(h.inputs).toEqual([]);
  });

  it("rejects a direct spawn when the provider is disabled in settings", () => {
    const h = makeHarness({ statusCapabilities: null });
    expect(() => h.manager.spawn(PARENT, { agent: "codex", prompt: "go" })).toThrow(
      /disabled in settings/,
    );
  });

  it("rejects a direct spawn of a model hidden from the filtered capability surface", () => {
    const h = makeHarness({
      statusCapabilities: {
        models: [{ id: "gpt-5.6", label: "GPT-5.6" }],
        efforts: [],
        modelEfforts: {},
        modes: [],
        approvalPolicies: [],
        sandboxModes: [],
        supportsResume: false,
        supportsDirectInput: true,
      } as unknown as AgentCapability,
    });
    expect(() =>
      h.manager.spawn(PARENT, {
        agent: "codex",
        model: "gpt-5.5",
        prompt: "go",
      }),
    ).toThrow(/Unknown model/);
  });

  it("retries a startup failure with an explicitly selected fallback", async () => {
    const h = makeHarness({
      models: [
        { id: "gpt-5.5", label: "GPT-5.5" },
        { id: "gpt-5.6", label: "GPT-5.6" },
      ],
      createFailures: 1,
    });
    const { runId } = h.manager.spawn(PARENT, {
      agent: "codex",
      model: "gpt-5.5",
      prompt: "go",
      fallbacks: [{ agent: "codex", model: "gpt-5.6" }],
    });
    await flush();
    await flush();
    expect(h.inputs.map((input) => input.config.model)).toEqual(["gpt-5.5", "gpt-5.6"]);

    h.handles[0]!.emit({
      type: "content.delta",
      threadId: "child",
      itemId: "answer",
      stream: "assistant_text",
      delta: "recovered",
    });
    h.handles[0]!.completeTurn("completed");
    const result = await h.manager.waitFor(runId, 1000);
    expect(result).toMatchObject({
      status: "completed",
      output: "recovered",
      attempts: [
        {
          attempt: 1,
          provider: "codex",
          model: "gpt-5.5",
          status: "failed",
          error: "session launch failed",
          output: "",
        },
        {
          attempt: 2,
          provider: "codex",
          model: "gpt-5.6",
          status: "completed",
          output: "recovered",
        },
      ],
    });
  });

  it("keeps the incremental cursor monotonic across fallback attempts", async () => {
    const h = makeHarness({
      models: [
        { id: "gpt-5.5", label: "GPT-5.5" },
        { id: "gpt-5.6", label: "GPT-5.6" },
      ],
    });
    const { runId } = h.manager.spawn(PARENT, {
      agent: "codex",
      model: "gpt-5.5",
      prompt: "go",
      retryMode: "any-failure",
      fallbacks: [{ agent: "codex", model: "gpt-5.6" }],
    });
    await flush();
    h.handles[0]!.emit({
      type: "content.delta",
      threadId: "child",
      itemId: "m",
      stream: "assistant_text",
      delta: "first attempt",
    });
    const first = h.manager.getStatus(runId, undefined, { afterOutputChars: 0 });
    expect(first.total_output_chars).toBe(13);
    h.handles[0]!.emit({
      type: "item.updated",
      threadId: "child",
      itemId: "m",
      payload: { content: [{ kind: "text", text: "" }], displayAuthoritative: true },
    });

    h.handles[0]!.completeTurn("failed");
    await flush();
    await flush();
    h.handles[1]!.emit({
      type: "content.delta",
      threadId: "child",
      itemId: "m",
      stream: "assistant_text",
      delta: "retry",
    });

    expect(h.manager.getStatus(runId, undefined, { afterOutputChars: 13 })).toMatchObject({
      status: "running",
      output: "retry",
      total_output_chars: 18,
    });
    expect(h.manager.getStatus(runId, undefined, { afterOutputChars: 5 })).toMatchObject({
      status: "running",
      output: "retry",
      total_output_chars: 18,
    });
  });

  it("tracks the attempt provider across a cross-provider fallback", async () => {
    const h = makeHarness({ extraProviders: [{ kind: "claude", label: "Claude" }] });
    const { runId } = h.manager.spawn(PARENT, {
      agent: "codex",
      prompt: "go",
      retryMode: "any-failure",
      fallbacks: [{ agent: "claude" }],
    });
    await flush();
    const tileEvents = () =>
      h.appended
        .map((entry) => entry.event)
        .filter(
          (
            event,
          ): event is Extract<
            RuntimeEvent,
            { type: "item.started" } | { type: "item.updated" } | { type: "item.completed" }
          > =>
            (event.type === "item.started" ||
              event.type === "item.updated" ||
              event.type === "item.completed") &&
            event.itemId === `sub:${runId}`,
        );
    expect(tileEvents().find((event) => event.type === "item.started")?.payload).toMatchObject({
      isCrossagent: true,
      crossagentProvider: "codex",
    });

    h.handles[0]!.completeTurn("failed");
    await h.waitForTurn(1, 1);
    expect(
      tileEvents()
        .filter((event) => event.type === "item.updated")
        .at(-1)?.payload,
    ).toMatchObject({
      name: "Claude · GPT-5.5",
      status: "running",
      isCrossagent: true,
      crossagentProvider: "claude",
    });

    h.handles[1]!.completeTurn("completed");
    const result = await h.manager.waitFor(runId, 1000);
    expect(result.status).toBe("completed");
    expect(tileEvents().find((event) => event.type === "item.completed")?.payload).toMatchObject({
      status: "success",
      isCrossagent: true,
      crossagentStatus: "completed",
      crossagentProvider: "claude",
    });
  });

  it("does not retry a dispatched turn failure unless explicitly allowed", async () => {
    const h = makeHarness({
      models: [
        { id: "gpt-5.5", label: "GPT-5.5" },
        { id: "gpt-5.6", label: "GPT-5.6" },
      ],
    });
    const { runId } = h.manager.spawn(PARENT, {
      agent: "codex",
      model: "gpt-5.5",
      prompt: "go",
      fallbacks: [{ agent: "codex", model: "gpt-5.6" }],
    });
    await flush();
    h.handles[0]!.completeTurn("failed");
    const result = await h.manager.waitFor(runId, 1000);
    expect(result.status).toBe("failed");
    expect(result.error).toEqual({
      message: "Subagent turn failed",
      may_have_side_effects: true,
    });
    expect(h.inputs).toHaveLength(1);
  });

  it("cancels foreground and background runs on parent interrupt while retaining receipts", async () => {
    const h = makeHarness();
    const foreground = h.manager.spawn(PARENT, { agent: "codex", prompt: "foreground" });
    const background = h.manager.spawn(PARENT, {
      agent: "codex",
      prompt: "background",
      background: true,
    });
    await flush();

    await h.manager.interruptForThread(PARENT);
    await flush();
    expect(h.handles.map((handle) => handle.disposed)).toEqual([true, true]);
    expect(h.manager.getStatus(foreground.runId).status).toBe("cancelled");
    expect(h.manager.getStatus(background.runId).status).toBe("cancelled");
    // Interrupt is not close: cancelled receipts stay listable.
    expect(h.manager.listRuns(PARENT)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          run_id: foreground.runId,
          background: false,
          status: "cancelled",
        }),
        expect.objectContaining({
          run_id: background.runId,
          background: true,
          status: "cancelled",
        }),
      ]),
    );

    // Future delegation still works after the interrupt and completes normally.
    const next = h.manager.spawn(PARENT, { agent: "codex", prompt: "next", background: true });
    await flush();
    expect(h.handles).toHaveLength(3);
    expect(h.manager.getStatus(next.runId).status).toBe("running");
    h.handles[2]!.completeTurn("completed");
    await expect(h.manager.waitForSettlement(PARENT, next.runId)).resolves.toMatchObject({
      status: "completed",
    });
  });

  it("leaves completed runs and other parents' runs untouched by interrupt", async () => {
    const h = makeHarness();
    const completed = h.manager.spawn(PARENT, {
      agent: "codex",
      prompt: "background",
      background: true,
    });
    const running = h.manager.spawn(PARENT, { agent: "codex", prompt: "foreground" });
    await flush();
    h.handles[0]!.completeTurn("completed");
    await h.manager.waitForSettlement(PARENT, completed.runId);

    await h.manager.interruptForThread("other-parent");
    await flush();
    expect(h.manager.getStatus(completed.runId).status).toBe("completed");
    expect(h.manager.getStatus(running.runId).status).toBe("running");

    await h.manager.interruptForThread(PARENT);
    await flush();
    expect(h.manager.getStatus(completed.runId).status).toBe("completed");
    expect(h.manager.getStatus(running.runId).status).toBe("cancelled");
  });

  it("keeps a background result available for an explicit wait without injecting a message", async () => {
    const h = makeHarness();
    const background = h.manager.spawn(PARENT, {
      agent: "codex",
      name: "research",
      prompt: "background",
      background: true,
    });
    await flush();

    h.handles[0]!.emit({
      type: "content.delta",
      threadId: "child",
      itemId: "answer",
      stream: "assistant_text",
      delta: "background result",
    });
    h.handles[0]!.completeTurn("completed");

    await expect(h.manager.waitFor(background.runId, 1000, PARENT)).resolves.toEqual({
      status: "completed",
      output: "background result",
    });
    expect(
      h.appended.some(
        ({ event }) => event.type === "item.started" && event.itemType === "user_message",
      ),
    ).toBe(false);
  });

  it("scopes status and cancellation to the owning parent thread", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    expect(h.manager.getStatus(runId, "other-parent").output).toContain("Unknown run_id");
    await h.manager.cancel(runId, "other-parent");
    expect(h.manager.getStatus(runId, PARENT).status).toBe("running");
  });

  it("treats an unexpected structured-session close as a failure", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    h.handles[0]!.listener?.onClose();
    await expect(h.manager.waitFor(runId, 1000)).resolves.toMatchObject({
      status: "failed",
      error: { message: "Subagent session closed before the turn completed" },
    });
  });

  it("forwards the provider's baseSpawnEnv to the structured child session", async () => {
    // The shared runtime — not the provider — supplies `baseSpawnEnv`, so every
    // launch point that builds a `CreateStructuredSessionInput` has to pass it.
    // Miss it here and a structured subagent spawns without the provider's
    // updater opt-out, which on Windows pops a stray terminal window.
    const baseSpawnEnv = { DROID_DISABLE_AUTO_UPDATE: "true" };
    const h = makeHarness({ baseSpawnEnv });
    h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();

    expect(h.inputs[0]!.baseSpawnEnv).toEqual(baseSpawnEnv);
  });

  it("omits baseSpawnEnv entirely for a provider that declares none", async () => {
    // Absent key, not `undefined` — `exactOptionalPropertyTypes`.
    const h = makeHarness();
    h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();

    expect(h.inputs[0]!).not.toHaveProperty("baseSpawnEnv");
  });

  it("uses unrestricted permissions and inherits non-recursive MCPs", async () => {
    const h = makeHarness();
    h.manager.spawn(PARENT, {
      agent: "codex",
      prompt: "go",
      effort: "high",
      fast: true,
    });
    await flush();
    const childInput = h.inputs[0]!;
    expect(childInput.config).not.toHaveProperty("crossagentMcp");
    expect(childInput.config).toEqual({
      model: "gpt-5.5",
      effort: "high",
      fast: true,
      approvalPolicy: "never",
      sandboxMode: "danger-full-access",
      browserMcp: true,
      computerUse: true,
      chromeMcp: true,
    });
    expect(childInput.fixedApprovalPolicy).toBe(true);
    expect(childInput.presentationMode).toBe("gui");
    expect(childInput.projectLocation).toEqual(PROJECT);
    expect(h.mcpTargets).toEqual(["codex"]);
    expect(h.mcpLocations).toEqual([PROJECT]);
    expect(childInput).not.toHaveProperty("crossagentMcp");
    expect(childInput.mcpServers).toEqual([
      {
        id: "browser",
        name: "browser",
        timeoutMs: 30_000,
        transport: {
          type: "http",
          url: "http://browser/mcp",
          headers: { Authorization: "Bearer browser-token" },
        },
      },
      {
        id: "computer_use",
        name: "computer_use",
        timeoutMs: 30_000,
        transport: {
          type: "http",
          url: "http://computer_use/mcp",
          headers: { Authorization: "Bearer computer_use-token" },
        },
      },
      {
        id: "chrome",
        name: "chrome",
        timeoutMs: 30_000,
        transport: {
          type: "http",
          url: "http://chrome/mcp",
          headers: { Authorization: "Bearer chrome-token" },
        },
      },
    ]);
  });

  it("uses the target provider's resolved WSL location for launch and MCP setup", async () => {
    const windowsProject: ProjectLocation = { kind: "windows", path: "C:\\work\\project" };
    const wslProject: ProjectLocation = {
      kind: "wsl",
      distro: "Ubuntu-24.04",
      linuxPath: "/mnt/c/work/project",
      uncPath: "\\\\wsl.localhost\\Ubuntu-24.04\\mnt\\c\\work\\project",
    };
    const resolveCalls: Array<
      Parameters<SubagentAttemptEnvironment["resolveAgentProjectLocation"]>
    > = [];
    const h = makeHarness({
      projectLocation: windowsProject,
      executionEnvironment: { kind: "wsl", distro: "Ubuntu-24.04" },
      environment: makeTestAttemptEnvironment(async (...args) => {
        resolveCalls.push(args);
        return wslProject;
      }),
    });

    h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();

    expect(resolveCalls).toEqual([[windowsProject, { kind: "wsl", distro: "Ubuntu-24.04" }]]);
    expect(h.inputs[0]!.projectLocation).toEqual(wslProject);
    expect(h.mcpLocations).toEqual([wslProject]);
  });

  it("rejects selections that are not advertised by the structured composer surface", () => {
    const h = makeHarness();
    expect(() =>
      h.manager.spawn(PARENT, {
        agent: "codex",
        model: "gpt-5.5",
        effort: "extreme",
        prompt: "go",
      }),
    ).toThrow("Unsupported reasoning for gpt-5.5: extreme");
    expect(() =>
      h.manager.spawn(PARENT, {
        agent: "codex",
        model: "unknown",
        prompt: "go",
      }),
    ).toThrow("Unknown model: unknown");
  });

  it("validates against status-pipeline capabilities, not the adapter's in-memory ones", async () => {
    // Live adapter has no models yet (probe not finished / failed this
    // session), but the status cache — the source the roster advertised from —
    // does. The spawn must accept exactly what the roster offered.
    const h = makeHarness({
      models: [],
      statusCapabilities: {
        models: [{ id: "gpt-5.5", label: "GPT-5.5" }],
        efforts: ["low", "high"],
        modelEfforts: {},
        modes: [],
        approvalPolicies: [{ id: "never", label: "Full Access" }],
        sandboxModes: [],
        supportsResume: false,
        supportsDirectInput: true,
        bypassPermissions: { approvalPolicy: "never" },
      } as unknown as AgentCapability,
    });
    h.manager.spawn(PARENT, { agent: "codex", model: "gpt-5.5", effort: "high", prompt: "go" });
    await flush();
    expect(h.inputs[0]!.config.model).toBe("gpt-5.5");
    expect(h.inputs[0]!.config.approvalPolicy).toBe("never");
    // A model outside the status capabilities is still rejected.
    expect(() => h.manager.spawn(PARENT, { agent: "codex", model: "nope", prompt: "go" })).toThrow(
      "Unknown model: nope",
    );
  });

  it("drives a CLI-only agent as a one-shot child, streaming stdout into the tile", async () => {
    // A one-shot adapter: no structured session, just a bypass-permissions CLI
    // that echoes and exits 0.
    const appended: Array<{ threadId: string; event: RuntimeEvent }> = [];
    const adapter = {
      kind: "commandcode",
      label: "Command Code",
      capabilities: {
        models: [{ id: "cc-1", label: "CC One" }],
        efforts: [],
        approvalPolicies: [],
        sandboxModes: [],
        bypassPermissions: { approvalPolicy: "yolo" },
      },
      buildSubagentOneShotCommand: () => ({
        command: process.execPath,
        args: ["-e", "process.stdout.write('done work')"],
        stdin: "",
      }),
    } as unknown as AgentAdapter;
    // Real spawn path → use an existing cwd (buildPosixCommand sets cwd).
    const realProject: ProjectLocation =
      process.platform === "win32"
        ? { kind: "windows", path: tmpdir() }
        : { kind: "posix", path: tmpdir() };
    const host: SubagentRunHost = {
      getParentContext: (threadId) =>
        threadId === PARENT ? { projectLocation: realProject, config: { model: "p" } } : undefined,
      appendRuntimeEvent: (threadId, event) => appended.push({ threadId, event }),
    };
    const manager = new SubagentRunManager({
      adapters: new Map([["commandcode" as never, adapter]]),
      environment: makeTestAttemptEnvironment(),
      host,
    });

    const { runId } = manager.spawn(PARENT, { agent: "commandcode", prompt: "go" });
    const result = await manager.waitFor(runId, 5000);
    expect(result).toEqual({ status: "completed", output: "done work" });

    // The streamed text opened an assistant_message nested under the tile.
    const started = appended
      .map((a) => a.event)
      .find(
        (e): e is Extract<RuntimeEvent, { type: "item.started" }> =>
          e.type === "item.started" && e.itemType === "assistant_message",
      );
    expect(started?.parentItemId).toBe(`sub:${runId}`);

    // The synthetic tile completed with the accumulated output as its result.
    const tileDone = appended
      .map((a) => a.event)
      .find(
        (e): e is Extract<RuntimeEvent, { type: "item.completed" }> =>
          e.type === "item.completed" && e.itemId === `sub:${runId}`,
      );
    expect(tileDone?.payload).toMatchObject({ status: "success", result: "done work" });
  });

  it("throws for unknown agents and missing prompts", () => {
    const h = makeHarness();
    expect(() => h.manager.spawn(PARENT, { agent: "nope", prompt: "x" })).toThrow(
      SubagentSpawnError,
    );
    expect(() => h.manager.spawn(PARENT, { agent: "codex", prompt: "  " })).toThrow(
      SubagentSpawnError,
    );
  });

  it("falls back to the adapter default model when none is given", async () => {
    const h = makeHarness();
    h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    expect(h.inputs[0]!.config.model).toBe("gpt-5.5");
  });

  it("forwards a child request.opened, namespacing the requestId under the run", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    h.handles[0]!.openRequest("perm-1");

    const opened = h.appended
      .map((a) => a.event)
      .find(
        (e): e is Extract<RuntimeEvent, { type: "request.opened" }> => e.type === "request.opened",
      );
    expect(opened).toBeDefined();
    expect(opened!.threadId).toBe(PARENT);
    expect(opened!.requestId).toBe(`${runId}::perm-1`);
    expect(opened!.requestType).toBe("tool_call_approval");
  });

  it("routes a namespaced resolution back to the child handle and strips the prefix", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    h.handles[0]!.openRequest("perm-1");

    const handled = await h.manager.resolveChildServerRequest(
      `${runId}::perm-1`,
      { optionId: "allow" },
      PARENT,
    );
    expect(handled).toBe(true);
    expect(h.handles[0]!.resolvedRequests).toEqual([
      { requestId: "perm-1", response: { optionId: "allow" } },
    ]);
  });

  it("refuses a forwarded resolution from another parent before touching the child request", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    h.handles[0]!.openRequest("perm-1");
    await expect(
      h.manager.resolveChildServerRequest(
        `${runId}::perm-1`,
        { optionId: "allow" },
        "foreign-parent",
      ),
    ).rejects.toThrow("another parent thread");
    expect(h.handles[0]!.resolvedRequests).toEqual([]);
    expect(
      await h.manager.resolveChildServerRequest(`${runId}::perm-1`, { optionId: "allow" }, PARENT),
    ).toBe(true);
    expect(h.handles[0]!.resolvedRequests).toHaveLength(1);
  });

  it("preserves a rejected forwarded request for retry and waits for successful resolution", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const handle = h.handles[0]!;
    handle.openRequest("perm-1");
    let complete!: () => void;
    const completion = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const resolve = vi
      .spyOn(handle, "resolveServerRequest")
      .mockRejectedValueOnce(new Error("Persistent approval is unavailable"))
      .mockImplementationOnce(() => completion);
    await expect(
      h.manager.resolveChildServerRequest(`${runId}::perm-1`, { optionId: "always" }, PARENT),
    ).rejects.toThrow("Persistent approval is unavailable");
    expect(h.manager.getStatus(runId, PARENT).pending_requests).toBe(1);
    expect(h.appended.some(({ event }) => event.type === "request.resolved")).toBe(false);

    const pending = h.manager.resolveChildServerRequest(
      `${runId}::perm-1`,
      { optionId: "once" },
      PARENT,
    );
    expect(h.manager.getStatus(runId, PARENT).pending_requests).toBe(1);
    complete();
    await expect(pending).resolves.toBe(true);
    expect(resolve).toHaveBeenLastCalledWith("perm-1", { optionId: "once" });
    expect(h.manager.getStatus(runId, PARENT).pending_requests).toBeUndefined();
  });

  it("clears a rejected forwarded request when its run is cancelled", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const handle = h.handles[0]!;
    handle.openRequest("perm-1");
    vi.spyOn(handle, "resolveServerRequest").mockRejectedValueOnce(
      new Error("Unavailable approval"),
    );
    await expect(
      h.manager.resolveChildServerRequest(`${runId}::perm-1`, {}, PARENT),
    ).rejects.toThrow("Unavailable approval");
    await h.manager.cancel(runId);
    expect(h.appended).toContainEqual({
      threadId: PARENT,
      event: {
        type: "request.resolved",
        threadId: PARENT,
        requestId: `${runId}::perm-1`,
        outcome: "cancelled",
      },
    });
  });

  it("preserves a newer child request with the same id when a previous reply finishes", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    const handle = h.handles[0]!;
    handle.openRequest("perm-1");
    const acknowledged = Promise.withResolvers<void>();
    vi.spyOn(handle, "resolveServerRequest").mockReturnValueOnce(acknowledged.promise);
    const submitting = h.manager.resolveChildServerRequest(
      `${runId}::perm-1`,
      { optionId: "once" },
      PARENT,
    );
    handle.openRequest("perm-1");
    acknowledged.resolve();
    await expect(submitting).resolves.toBe(true);
    expect(h.manager.getStatus(runId, PARENT).pending_requests).toBe(1);
    await expect(
      h.manager.resolveChildServerRequest(`${runId}::perm-1`, { optionId: "deny" }, PARENT),
    ).resolves.toBe(true);
    expect(h.manager.getStatus(runId, PARENT).pending_requests).toBeUndefined();
  });

  it("round-trips a request id that itself contains the delimiter", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    h.handles[0]!.openRequest("weird::id");

    const handled = await h.manager.resolveChildServerRequest(
      `${runId}::weird::id`,
      { optionId: "ok" },
      PARENT,
    );
    expect(handled).toBe(true);
    expect(h.handles[0]!.resolvedRequests[0]!.requestId).toBe("weird::id");
  });

  it("returns false for non-subagent request ids (unknown run / no delimiter / number)", async () => {
    const h = makeHarness();
    expect(await h.manager.resolveChildServerRequest("plain-request-id", {}, PARENT)).toBe(false);
    expect(await h.manager.resolveChildServerRequest("deadbeef::perm", {}, PARENT)).toBe(false);
    expect(await h.manager.resolveChildServerRequest(42, {}, PARENT)).toBe(false);
  });

  it("emits a synthetic request.resolved for an unresolved forwarded request on settle", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    h.handles[0]!.openRequest("perm-1");
    h.handles[0]!.completeTurn("completed");
    await h.manager.waitFor(runId, 1000);

    const resolved = h.appended
      .map((a) => a.event)
      .filter(
        (e): e is Extract<RuntimeEvent, { type: "request.resolved" }> =>
          e.type === "request.resolved",
      )
      .find((e) => e.requestId === `${runId}::perm-1`);
    expect(resolved).toBeDefined();
    expect(resolved!.threadId).toBe(PARENT);
    expect(resolved!.outcome).toBe("cancelled");
  });

  it("clears a forwarded request on cancel and drops its resolution afterward", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    h.handles[0]!.openRequest("perm-1");
    await h.manager.cancel(runId);

    const resolved = h.appended
      .map((a) => a.event)
      .find(
        (e): e is Extract<RuntimeEvent, { type: "request.resolved" }> =>
          e.type === "request.resolved" && e.requestId === `${runId}::perm-1`,
      );
    expect(resolved).toBeDefined();
    // The run record still exists, so the id is recognized, but its pending set
    // was cleared on settle — the resolve is a no-op on the (already torn-down) handle.
    expect(await h.manager.resolveChildServerRequest(`${runId}::perm-1`, {}, PARENT)).toBe(true);
    await expect(
      h.manager.resolveChildServerRequest(`${runId}::perm-1`, {}, PARENT, true),
    ).rejects.toThrow(/no longer pending/u);
    expect(h.handles[0]!.resolvedRequests).toEqual([]);
  });

  it("does not re-forward a child request.resolved after it was already resolved", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "go" });
    await flush();
    h.handles[0]!.openRequest("perm-1");
    h.handles[0]!.emit({
      type: "request.resolved",
      threadId: "child",
      requestId: "perm-1",
      outcome: "accepted",
    });

    const resolvedEvents = h.appended
      .map((a) => a.event)
      .filter(
        (e): e is Extract<RuntimeEvent, { type: "request.resolved" }> =>
          e.type === "request.resolved" && e.requestId === `${runId}::perm-1`,
      );
    expect(resolvedEvents).toHaveLength(1);
    expect(resolvedEvents[0]!.outcome).toBe("accepted");
  });
});

describe("SubagentRunManager completed-run retention", () => {
  type Harness = ReturnType<typeof makeHarness>;

  /** Spawns `count` (at most the concurrency limit) helpers and completes every one. */
  async function runBatch(h: Harness, count: number): Promise<string[]> {
    const first = h.handles.length;
    const runs = h.manager.spawnMany(
      PARENT,
      Array.from({ length: count }, (_, index) => ({
        agent: "codex" as const,
        prompt: `batch-${first}-${index}`,
      })),
    );
    await flush();
    for (let index = first; index < first + count; index++) {
      h.handles[index]!.completeTurn("completed");
    }
    await flush();
    return runs.map((run) => run.runId);
  }

  const retrievable = (h: Harness, runId: string) =>
    !h.manager.getStatus(runId, PARENT).output.includes("Unknown run_id");

  it("keeps every result when a full fan-out finishes before the lead waits", async () => {
    const h = makeHarness();
    const runIds = await runBatch(h, MAX_CONCURRENT_CHILDREN_PER_PARENT);
    expect(MAX_RETAINED_RUNS_PER_PARENT).toBeGreaterThanOrEqual(MAX_CONCURRENT_CHILDREN_PER_PARENT);
    expect(h.manager.listRuns(PARENT)).toHaveLength(MAX_CONCURRENT_CHILDREN_PER_PARENT);
    for (const runId of runIds) {
      expect(h.manager.getStatus(runId, PARENT).status).toBe("completed");
    }
    const waited = await h.manager.waitForMany(runIds, 0, PARENT);
    expect(waited.map((run) => run.status)).toEqual(runIds.map(() => "completed"));
  });

  it("evicts collected runs before uncollected ones once over the cap", async () => {
    const h = makeHarness();
    const first = await runBatch(h, MAX_CONCURRENT_CHILDREN_PER_PARENT);
    const second = await runBatch(h, MAX_CONCURRENT_CHILDREN_PER_PARENT);
    expect(h.manager.listRuns(PARENT)).toHaveLength(MAX_RETAINED_RUNS_PER_PARENT);
    // The lead reads the newest few of the oldest batch; the rest stay unseen.
    const collected = first.slice(-3);
    for (const runId of collected) h.manager.getStatus(runId, PARENT);
    const third = await runBatch(h, 2);
    // Two over the cap: two collected runs go, oldest collected first, even
    // though older uncollected runs exist.
    expect(retrievable(h, collected[0]!)).toBe(false);
    expect(retrievable(h, collected[1]!)).toBe(false);
    expect(retrievable(h, collected[2]!)).toBe(true);
    for (const runId of [...first.slice(0, -3), ...second, ...third]) {
      expect(h.manager.listRuns(PARENT).some((run) => run.run_id === runId)).toBe(true);
    }
    expect(h.manager.listRuns(PARENT)).toHaveLength(MAX_RETAINED_RUNS_PER_PARENT);
  });

  it("evicts uncollected runs oldest first only after every collected run is gone", async () => {
    const h = makeHarness();
    const first = await runBatch(h, MAX_CONCURRENT_CHILDREN_PER_PARENT);
    const second = await runBatch(h, MAX_CONCURRENT_CHILDREN_PER_PARENT);
    const collected = [second[10]!, first[5]!];
    for (const runId of collected) h.manager.getStatus(runId, PARENT);
    const third = await runBatch(h, 4);
    // Four over the cap: both collected runs go, then the two oldest uncollected.
    const listed = new Set(h.manager.listRuns(PARENT).map((run) => run.run_id));
    expect(listed.size).toBe(MAX_RETAINED_RUNS_PER_PARENT);
    for (const runId of [...collected, first[0]!, first[1]!]) expect(listed.has(runId)).toBe(false);
    for (const runId of [first[2]!, ...second.filter((id) => id !== second[10]), ...third]) {
      expect(listed.has(runId)).toBe(true);
    }
  });

  it("does not count a running run's status read as collected", async () => {
    const h = makeHarness();
    const { runId } = h.manager.spawn(PARENT, { agent: "codex", prompt: "slow" });
    await flush();
    expect(h.manager.getStatus(runId, PARENT).status).toBe("running");
    h.handles[0]!.completeTurn("completed");
    await flush();
    await runBatch(h, MAX_CONCURRENT_CHILDREN_PER_PARENT);
    await runBatch(h, MAX_CONCURRENT_CHILDREN_PER_PARENT);
    // The early read happened while running, so it was never collected and is
    // the oldest settled run: it goes first now that the cap is exceeded.
    expect(retrievable(h, runId)).toBe(false);
  });

  it("treats a continued completed run as collected", async () => {
    const h = makeHarness({ resume: { sessionId: "retained-session" } });
    const first = await runBatch(h, MAX_CONCURRENT_CHILDREN_PER_PARENT);
    const second = await runBatch(h, MAX_CONCURRENT_CHILDREN_PER_PARENT);
    const continued = await h.manager.steer(first[50]!, "follow up", PARENT);
    expect(continued.continuedFrom).toBe(first[50]);
    h.handles.at(-1)!.completeTurn("completed");
    await flush();
    await runBatch(h, 1);
    // The cap is exceeded, and the continued predecessor is the only collected
    // run, so it goes before any uncollected run, including older ones.
    const listed = new Set(h.manager.listRuns(PARENT).map((run) => run.run_id));
    expect(listed.has(first[50]!)).toBe(false);
    expect(listed.has(first[51]!)).toBe(true);
    expect(listed.has(second[0]!)).toBe(true);
  });
});
