import { openNativeTestDatabase } from "@/host/db/nativeWriter.testFixtures";
import { getAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { getSqlite } from "@/host/db/connection";
import { dbUpsertProject } from "@/host/db/projectWrites.testFixtures";
import { dbUpsertThread } from "@/host/db/threadWrites.testFixtures";
import { nativeBindingEnv } from "@/host/db/runtimeItems.testFixtures";
import { countsRuntimeUsage, rememberUsageTimes } from "@/host/db/runtimeUsageClock";
import type { RuntimeEvent } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StartThreadPayload, Thread, UsageEventInputPayload } from "@/shared/contracts";
import { RuntimeUsageRecorder } from "./runtimeUsageRecorder";

beforeEach(async () => {
  if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
  const cleanup = await openNativeTestDatabase();
  dbUpsertProject(
    {
      id: "p1",
      name: "Project",
      createdAt: "2026-01-01",
      location: { kind: "posix", path: "/project" },
    },
    0,
  );
  return cleanup;
});
afterEach(() => {
  delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
});

function makeThread(id: string, agentKind: string, overrides: Partial<Thread> = {}): Thread {
  return {
    id,
    projectId: "p1",
    title: "Thread",
    agentKind,
    presentationMode: "gui",
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    config: { model: "test-model", fast: false },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function createHarness(
  threadsList: Thread[],
  initialNow = 10_000,
  appendUsageEvents?: (events: readonly UsageEventInputPayload[]) => void,
) {
  let now = initialNow;
  const threads = new Map(threadsList.map((t) => [t.id, t]));
  const getThread = vi.fn<(id: string) => Thread | null>((id) => threads.get(id) ?? null);
  const appended: UsageEventInputPayload[] = [];
  const errors: unknown[] = [];
  const launches = new RuntimeUsageRecorder({
    appendUsageEvents: appendUsageEvents ?? ((events) => appended.push(...events)),
    now: () => now,
    onError: (error) => errors.push(error),
  });
  for (const thread of threadsList) dbUpsertThread(thread, 0);
  const batches: { threadId: string; events: readonly RuntimeEvent[] }[] = [];
  function observeRuntimeEvents(threadId: string, events: readonly RuntimeEvent[]) {
    if (events.some(countsRuntimeUsage))
      rememberUsageTimes(
        events,
        events.map((e) => (countsRuntimeUsage(e) ? now : null)),
      );
    batches.push({ threadId, events });
  }
  async function flush() {
    launches.flush();
    if (!batches.length) return;
    const outcome = await getAsyncDatabaseWrites()!.writeBatches(batches.splice(0));
    if (outcome.kind !== "committed") throw outcome.error;
    const rows = getSqlite()
      .prepare(
        "SELECT ts,kind,provider,model,mode,fast,effort,name,value FROM usage_events ORDER BY id",
      )
      .all() as UsageEventInputPayload[];
    appended.splice(
      0,
      appended.length,
      ...rows.map((row) => ({ ...row, fast: Boolean(row.fast) })),
    );
  }
  return {
    recorder: {
      observeThreadLaunch: (payload: StartThreadPayload) =>
        launches.observeThreadLaunch(
          payload,
          payload.threadId ? getThread(payload.threadId) : null,
        ),
      observeRuntimeEvents,
      observeSupervisorEvent: (event: SupervisorEvent) => {
        if (event.type === "thread-runtime-event")
          observeRuntimeEvents(event.threadId, [event.event]);
        if (event.type === "thread-runtime-events")
          observeRuntimeEvents(event.threadId, event.events);
        if (event.type === "thread-runtime-events-multi")
          for (const batch of event.batches) observeRuntimeEvents(batch.threadId, batch.events);
      },
      flush,
      async dispose() {
        await flush();
        launches.dispose();
      },
    },
    getThread,
    appended,
    errors,
    setNow: (next: number) => {
      now = next;
    },
    emitted: (kind?: string) =>
      kind === undefined ? appended : appended.filter((event) => event.kind === kind),
  };
}

describe("RuntimeUsageRecorder", () => {
  it("records a skill name from the completed payload when the start was generic", async () => {
    const h = createHarness([makeThread("skill-thread", "skill-provider")]);
    h.recorder.observeRuntimeEvents("skill-thread", [
      {
        type: "item.started",
        threadId: "skill-thread",
        itemId: "skill-item",
        itemType: "dynamic_tool_call",
        payload: { name: "Skill", status: "running" },
      },
      {
        type: "item.completed",
        threadId: "skill-thread",
        itemId: "skill-item",
        payload: {
          name: "Skill",
          title: "Loaded skill: heroui-react",
          args: { name: "heroui-react" },
          status: "success",
        },
      },
    ]);

    await h.recorder.flush();
    expect(h.emitted("skill")).toMatchObject([{ name: "heroui-react" }]);
  });

  it("records the subagent type from a later payload instead of the generic label", async () => {
    const h = createHarness([makeThread("subagent-thread", "subagent-provider")]);
    h.recorder.observeRuntimeEvents("subagent-thread", [
      {
        type: "item.started",
        threadId: "subagent-thread",
        itemId: "subagent-item",
        itemType: "tool_call",
        payload: { name: "Agent", isSubAgent: true, status: "running" },
      },
      {
        type: "item.updated",
        threadId: "subagent-thread",
        itemId: "subagent-item",
        payload: {
          name: "Agent",
          isSubAgent: true,
          args: { description: "Review", subagent_type: "general-purpose" },
          status: "running",
        },
      },
      {
        type: "item.completed",
        threadId: "subagent-thread",
        itemId: "subagent-item",
        payload: {
          name: "Agent",
          isSubAgent: true,
          args: { description: "Review", subagent_type: "general-purpose" },
          status: "success",
        },
      },
    ]);

    await h.recorder.flush();
    expect(h.emitted("subagent")).toMatchObject([{ name: "general-purpose" }]);
  });

  it("does not duplicate a skill that started with a specific name", async () => {
    const h = createHarness([makeThread("specific-skill-thread", "skill-provider")]);
    h.recorder.observeRuntimeEvents("specific-skill-thread", [
      {
        type: "item.started",
        threadId: "specific-skill-thread",
        itemId: "specific-skill-item",
        itemType: "dynamic_tool_call",
        payload: {
          name: "Skill",
          args: { name: "interactive-testing" },
          status: "running",
        },
      },
      {
        type: "item.completed",
        threadId: "specific-skill-thread",
        itemId: "specific-skill-item",
        payload: {
          name: "Skill",
          args: { name: "interactive-testing" },
          status: "success",
        },
      },
    ]);

    await h.recorder.flush();
    expect(h.emitted("skill")).toMatchObject([{ name: "interactive-testing" }]);
    expect(h.emitted("skill")).toHaveLength(1);
  });

  it("captures skills, workflows, subagents, MCP servers, messages, goals, and turn durations", async () => {
    const h = createHarness([
      makeThread("t-1", "provider-a", { config: { model: "m-1", fast: true, effort: "high" } }),
    ]);

    h.recorder.observeSupervisorEvent({
      type: "thread-runtime-events",
      threadId: "t-1",
      events: [
        { type: "turn.started", threadId: "t-1", turnId: "turn-1" },
        {
          type: "item.started",
          threadId: "t-1",
          itemId: "msg-1",
          itemType: "user_message",
          payload: { text: "hello" },
        },
        {
          type: "item.started",
          threadId: "t-1",
          itemId: "goal-1",
          itemType: "goal",
          payload: { action: "set" },
        },
        {
          type: "item.started",
          threadId: "t-1",
          itemId: "skill-file",
          itemType: "dynamic_tool_call",
          payload: {
            name: "Read",
            args: { file_path: String.raw`C:\Users\dev\.agent\skills\.system\imagegen\SKILL.md` },
          },
        },
        {
          type: "item.started",
          threadId: "t-1",
          itemId: "wf-1",
          itemType: "tool_call",
          payload: { name: "Workflow", args: { description: "Run review" } },
        },
        {
          type: "item.started",
          threadId: "t-1",
          itemId: "mcp-1",
          itemType: "tool_call",
          payload: { name: "spawn_agent", serverId: "crossagents", isSubAgent: true },
        },
        {
          type: "item.started",
          threadId: "t-1",
          itemId: "generic-mcp",
          itemType: "mcp_tool_call",
          payload: { name: "Mcp" },
        },
        {
          type: "item.completed",
          threadId: "t-1",
          itemId: "generic-mcp",
          payload: { name: "Mcp" },
        },
      ],
    });

    h.setNow(13_500);
    h.recorder.observeSupervisorEvent({
      type: "thread-runtime-events",
      threadId: "t-1",
      events: [{ type: "turn.completed", threadId: "t-1", turnId: "turn-1", state: "completed" }],
    });
    await h.recorder.dispose();

    expect(h.emitted("message")).toHaveLength(1);
    expect(h.emitted("goal")).toHaveLength(1);
    expect(h.emitted("skill")).toMatchObject([{ name: "imagegen", provider: "provider-a" }]);
    expect(h.emitted("workflow")).toMatchObject([{ name: "Run review" }]);
    expect(h.emitted("mcp")).toEqual([
      expect.objectContaining({ kind: "mcp", name: "crossagents" }),
    ]);
    expect(h.emitted("subagent")).toEqual([]);
    expect(h.emitted("turn")).toMatchObject([
      {
        kind: "turn",
        provider: "provider-a",
        model: "m-1",
        mode: "chat",
        fast: true,
        effort: "high",
        value: 3500,
      },
    ]);
  });

  it("does zero thread lookups for streaming content.delta batches", async () => {
    const h = createHarness([makeThread("t-1", "provider-a")]);
    h.recorder.observeRuntimeEvents("t-1", [
      {
        type: "content.delta",
        threadId: "t-1",
        itemId: "i-1",
        stream: "assistant_text",
        delta: "abc",
      },
      {
        type: "content.delta",
        threadId: "t-1",
        itemId: "i-1",
        stream: "assistant_text",
        delta: "def",
      },
    ]);
    expect(h.getThread).not.toHaveBeenCalled();
    await h.recorder.flush();
    expect(h.appended).toEqual([]);
  });

  it("records thread_started once for fresh launches and skips resumes or already-sessioned threads", async () => {
    const h = createHarness([
      makeThread("fresh", "provider-a"),
      makeThread("imported", "provider-a", {
        sessionRef: {
          providerSessionId: "existing-session",
          discoveredAt: "2026-01-01T00:00:00.000Z",
        },
      }),
    ]);
    const baseLaunch: StartThreadPayload = {
      threadId: "fresh",
      projectLocation: { kind: "posix", path: "/repo" },
      agentKind: "provider-a",
      presentationMode: "gui",
      prompt: "hello",
      config: { model: "m-1", fast: true, effort: "medium" },
      initialSize: { cols: 80, rows: 24 },
    };

    h.recorder.observeThreadLaunch(baseLaunch);
    // Repeat launch for same thread (e.g. ensureThreadRunning) is deduplicated.
    h.recorder.observeThreadLaunch(baseLaunch);
    // Resume is skipped.
    h.recorder.observeThreadLaunch({
      ...baseLaunch,
      threadId: "resumed",
      sessionRef: {
        providerSessionId: "sess-1",
        discoveredAt: "2026-01-01T00:00:00.000Z",
      },
    });
    // Thread that already has a sessionId in DB (e.g. imported) is skipped.
    h.recorder.observeThreadLaunch({
      ...baseLaunch,
      threadId: "imported",
    });

    await h.recorder.flush();
    expect(h.emitted("thread_started")).toEqual([
      {
        ts: 10_000,
        kind: "thread_started",
        provider: "provider-a",
        model: "m-1",
        mode: "chat",
        fast: true,
        effort: "medium",
        value: 1,
      },
    ]);
  });

  it("counts a repeated turn completion once", async () => {
    const h = createHarness([makeThread("t-1", "provider-a")], 1_000);
    h.recorder.observeRuntimeEvents("t-1", [
      { type: "turn.started", threadId: "t-1", turnId: "turn-1" },
    ]);
    h.setNow(4_500);
    h.recorder.observeRuntimeEvents("t-1", [
      { type: "turn.completed", threadId: "t-1", turnId: "turn-1", state: "completed" },
    ]);
    h.recorder.observeRuntimeEvents("t-1", [
      { type: "turn.completed", threadId: "t-1", turnId: "turn-1", state: "completed" },
    ]);
    await h.recorder.flush();

    expect(h.emitted("turn")).toEqual([
      expect.objectContaining({ provider: "provider-a", value: 3_500 }),
    ]);
  });

  it("an append failure is reported and recording continues", async () => {
    const persisted: UsageEventInputPayload[] = [];
    const failure = new Error("append failed");
    let failing = true;
    const h = createHarness([makeThread("t-1", "provider-a")], 10_000, (events) => {
      if (failing) throw failure;
      persisted.push(...events);
    });

    const launch: StartThreadPayload = {
      threadId: "a",
      agentKind: "provider-a",
      projectLocation: { kind: "posix", path: "/project" },
      prompt: "",
      config: { model: "test" },
      initialSize: { cols: 80, rows: 24 },
    };
    h.recorder.observeThreadLaunch(launch);
    await h.recorder.flush();

    expect(h.errors).toEqual([failure]);
    expect(persisted).toEqual([]);

    failing = false;
    h.recorder.observeThreadLaunch({ ...launch, threadId: "b" });
    await h.recorder.flush();
    expect(persisted).toEqual([expect.objectContaining({ kind: "thread_started" })]);
  });
});

describe("RuntimeUsageRecorder runtime envelopes", () => {
  it("records a single-event envelope and keeps the turn duration", async () => {
    const h = createHarness([makeThread("t1", "codex")], 1_000);
    h.recorder.observeSupervisorEvent({
      type: "thread-runtime-event",
      threadId: "t1",
      event: { type: "turn.started", threadId: "t1", turnId: "turn-1" },
    });
    h.setNow(4_500);
    h.recorder.observeSupervisorEvent({
      type: "thread-runtime-event",
      threadId: "t1",
      event: { type: "turn.completed", threadId: "t1", turnId: "turn-1", state: "completed" },
    });
    await h.recorder.flush();

    expect(h.emitted("turn")).toEqual([
      expect.objectContaining({ provider: "codex", value: 3_500 }),
    ]);
  });

  it("records every thread in a multi-thread tick envelope", async () => {
    const h = createHarness([makeThread("a", "codex"), makeThread("b", "claude")]);
    h.recorder.observeSupervisorEvent({
      type: "thread-runtime-events-multi",
      batches: [
        {
          threadId: "a",
          events: [
            {
              type: "item.started",
              threadId: "a",
              itemId: "a-user",
              itemType: "user_message",
              payload: {},
            },
          ],
        },
        {
          threadId: "b",
          events: [
            {
              type: "item.started",
              threadId: "b",
              itemId: "b-user",
              itemType: "user_message",
              payload: {},
            },
          ],
        },
      ],
    });
    await h.recorder.flush();

    expect(
      h
        .emitted("message")
        .map((event) => event.provider)
        .sort(),
    ).toEqual(["claude", "codex"]);
  });
});
