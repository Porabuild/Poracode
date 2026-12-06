import { afterEach, describe, expect, it, vi } from "vitest";
import type { Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { RuntimeEvent, SessionRef, ThreadConfig } from "@/shared/contracts";
import { msg } from "@/shared/messages";
import type { StructuredSessionUpdate } from "../base";
import { ClaudeSdkSession } from "./sdkSession";
import { createClaudeTestQuery, assistantMessage, flushSdkMessages } from "./sdkSessionTestHarness";

const sdk = vi.hoisted(() => ({
  query: vi.fn<(input: { prompt: AsyncIterable<SDKUserMessage> }) => Query>(),
}));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: sdk.query }));
vi.mock("../binaryResolver", () => ({ resolveAgentBinaryPath: () => "/test-bin/claude" }));

const config: ThreadConfig = { model: "sonnet", mode: "agent", approvalPolicy: "acceptEdits" };
const sessions: ClaudeSdkSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.dispose()));
  vi.restoreAllMocks();
});

async function createSession(sessionRef?: SessionRef) {
  const fake = createClaudeTestQuery();
  sdk.query.mockReturnValue(fake.runtime);
  const events: RuntimeEvent[] = [];
  const updates: StructuredSessionUpdate[] = [];
  const session = await ClaudeSdkSession.create({
    threadId: "claude-user-stop-background",
    projectLocation: { kind: "posix", path: process.cwd() },
    config,
    presentationMode: "gui",
  });
  sessions.push(session);
  session.setListener({
    onRuntimeEvent: (event) => events.push(event),
    onUpdate: (update) => updates.push(update),
    onError: () => {},
    onClose: () => {},
  });
  const id = await session.openThread(config, sessionRef);
  const inputs = sdk.query.mock.calls.at(-1)![0].prompt[Symbol.asyncIterator]();
  return { ...fake, session, id, inputs, events, updates };
}

function successResult(sessionId: string): SDKMessage {
  return { type: "result", subtype: "success", session_id: sessionId } as unknown as SDKMessage;
}

function backgroundChanged(
  sessionId: string,
  tasks: ReadonlyArray<{ task_id: string; task_type: string; description: string }>,
): SDKMessage {
  return {
    type: "system",
    subtype: "background_tasks_changed",
    session_id: sessionId,
    tasks,
  } as unknown as SDKMessage;
}

function taskStarted(
  sessionId: string,
  taskId: string,
  toolUseId: string,
  extra: Record<string, unknown> = {},
): SDKMessage {
  return {
    type: "system",
    subtype: "task_started",
    session_id: sessionId,
    task_id: taskId,
    tool_use_id: toolUseId,
    subagent_type: "general-purpose",
    ...extra,
  } as unknown as SDKMessage;
}

function taskNotification(sessionId: string, taskId: string): SDKMessage {
  return {
    type: "system",
    subtype: "task_notification",
    session_id: sessionId,
    task_id: taskId,
    status: "stopped",
  } as unknown as SDKMessage;
}

function activeGoal(sessionId: string): SDKMessage {
  return {
    type: "active_goal",
    session_id: sessionId,
    value: {
      condition: "all tests pass",
      iterations: 1,
      set_at: Math.floor(Date.now() / 1000) - 5,
      tokens_at_start: 0,
    },
  } as unknown as SDKMessage;
}

function lastBackgroundTasks(events: RuntimeEvent[]) {
  return [...events].reverse().find((event) => event.type === "background_tasks.changed");
}

describe("Claude explicit user Stop", () => {
  it("keeps the stream receptive for a task start after an explicit Stop with an empty roster", async () => {
    const h = await createSession();
    await h.session.startTurn("launch work", config);
    await h.inputs.next();

    expect(h.session.requiresSessionCloseForInterrupt("user-stop")).toBe(true);
    expect(h.session.requiresSessionCloseForInterrupt("steer")).toBe(false);

    h.session.forceCompleteTurn();
    const disposal = h.session.dispose();
    // The task first appears after Stop, while the short receptive window keeps
    // the stream open; it must still receive a native stop.
    h.output.write(
      backgroundChanged(h.id, [
        { task_id: "bash-late", task_type: "local_bash", description: "late" },
      ]),
    );
    await flushSdkMessages();
    expect(h.stopTask).toHaveBeenCalledWith("bash-late");

    h.output.write(taskNotification(h.id, "bash-late"));
    await flushSdkMessages();
    await disposal;

    expect(h.close).toHaveBeenCalledOnce();
    expect(h.session.requiresSessionCloseForInterrupt("user-stop")).toBe(false);
    expect(h.events).toContainEqual(
      expect.objectContaining({ type: "turn.completed", state: "interrupted" }),
    );
    expect(lastBackgroundTasks(h.events)?.tasks ?? []).toEqual([]);
  });

  it("counts a run-id-less task start that follows an empty authoritative level", async () => {
    const h = await createSession();
    await h.session.startTurn("launch work", config);
    await h.inputs.next();
    h.output.write(backgroundChanged(h.id, []));
    await flushSdkMessages();
    h.output.write(taskStarted(h.id, "new-task", "toolu_new"));
    await flushSdkMessages();

    h.session.forceCompleteTurn();
    const disposal = h.session.dispose();
    expect(h.stopTask).toHaveBeenCalledWith("new-task");

    h.output.write(taskNotification(h.id, "new-task"));
    await flushSdkMessages();
    await disposal;
    expect(h.close).toHaveBeenCalledOnce();
  });

  it("stops a run-id-less task that starts after a known roster task", async () => {
    const h = await createSession();
    await h.session.startTurn("launch work", config);
    await h.inputs.next();
    h.output.write(
      backgroundChanged(h.id, [
        { task_id: "first-task", task_type: "local_bash", description: "first" },
      ]),
    );
    await flushSdkMessages();

    h.session.forceCompleteTurn();
    const disposal = h.session.dispose();
    h.output.write(taskStarted(h.id, "late-task", "toolu_late"));
    await flushSdkMessages();
    expect(h.stopTask).toHaveBeenCalledWith("first-task");
    expect(h.stopTask).toHaveBeenCalledWith("late-task");

    h.output.write(taskNotification(h.id, "first-task"));
    h.output.write(taskNotification(h.id, "late-task"));
    await flushSdkMessages();
    await disposal;
    expect(h.close).toHaveBeenCalledOnce();
  });

  it("stops known native tasks before closing the query", async () => {
    const h = await createSession();
    await h.session.startTurn("launch background work", config);
    await h.inputs.next();
    h.output.write(
      backgroundChanged(h.id, [
        { task_id: "bash-1", task_type: "local_bash", description: "serve" },
        { task_id: "task-1", task_type: "local_agent", description: "investigate" },
      ]),
    );
    h.output.write(taskStarted(h.id, "task-1", "toolu_bg1"));
    await flushSdkMessages();

    h.session.forceCompleteTurn();
    h.output.write(taskNotification(h.id, "bash-1"));
    h.output.write(taskNotification(h.id, "task-1"));
    await flushSdkMessages();
    await h.session.dispose();

    expect(h.stopTask).toHaveBeenCalledWith("bash-1");
    expect(h.stopTask).toHaveBeenCalledWith("task-1");
    expect(h.stopTask.mock.invocationCallOrder.at(-1)).toBeLessThan(
      h.close.mock.invocationCallOrder[0]!,
    );
    expect(h.close).toHaveBeenCalledOnce();
    expect(lastBackgroundTasks(h.events)?.tasks).toEqual([]);
  });

  it("keeps the query open until native task stop is confirmed", async () => {
    const h = await createSession();
    await h.session.startTurn("launch a background server", config);
    await h.inputs.next();
    h.output.write(
      backgroundChanged(h.id, [
        { task_id: "bash-1", task_type: "local_bash", description: "serve" },
      ]),
    );
    await flushSdkMessages();

    h.session.forceCompleteTurn();
    const disposal = h.session.dispose();
    await flushSdkMessages();
    // The SDK accepted stop_task, but no terminal frame has arrived: the
    // process must stay up so a detached native task can finish stopping.
    expect(h.close).not.toHaveBeenCalled();

    h.output.write(taskNotification(h.id, "bash-1"));
    await flushSdkMessages();
    await disposal;
    expect(h.close).toHaveBeenCalledOnce();
  });

  it("keeps the query open until both stop ACK and terminal notification settle", async () => {
    const h = await createSession();
    await h.session.startTurn("launch a background server", config);
    await h.inputs.next();
    h.output.write(
      backgroundChanged(h.id, [
        { task_id: "bash-1", task_type: "local_bash", description: "serve" },
      ]),
    );
    await flushSdkMessages();

    const ack = Promise.withResolvers<void>();
    h.stopTask.mockReturnValueOnce(ack.promise);
    h.session.forceCompleteTurn();
    const disposal = h.session.dispose();
    h.output.write(taskNotification(h.id, "bash-1"));
    await flushSdkMessages();
    // The terminal frame proves the task ended, but the native stop control
    // has not acknowledged yet; closing now would abort its result.
    expect(h.close).not.toHaveBeenCalled();

    ack.resolve();
    await flushSdkMessages();
    await disposal;
    expect(h.close).toHaveBeenCalledOnce();
  });

  it("stops a task that first appears in a late roster after Stop", async () => {
    const h = await createSession();
    await h.session.startTurn("launch a background server", config);
    await h.inputs.next();
    h.output.write(
      backgroundChanged(h.id, [
        { task_id: "bash-1", task_type: "local_bash", description: "serve" },
      ]),
    );
    await flushSdkMessages();

    h.session.forceCompleteTurn();
    const disposal = h.session.dispose();
    h.output.write(
      backgroundChanged(h.id, [
        { task_id: "late-1", task_type: "local_bash", description: "appeared late" },
      ]),
    );
    await flushSdkMessages();
    expect(h.stopTask).toHaveBeenCalledWith("late-1");

    h.output.write(taskNotification(h.id, "late-1"));
    await flushSdkMessages();
    await disposal;
    expect(h.close).toHaveBeenCalledOnce();
  });

  it("stops a replaced run and ignores ambient jobs during the stop drain", async () => {
    const h = await createSession();
    await h.session.startTurn("launch a background server", config);
    await h.inputs.next();
    h.output.write(
      backgroundChanged(h.id, [
        { task_id: "bash-1", task_type: "local_bash", description: "serve" },
      ]),
    );
    h.output.write(taskStarted(h.id, "bash-1", "toolu_bg1", { run_id: "run-1" }));
    await flushSdkMessages();

    h.session.forceCompleteTurn();
    const disposal = h.session.dispose();
    h.output.write(taskStarted(h.id, "bash-1", "toolu_bg1b", { run_id: "run-2" }));
    h.output.write(taskStarted(h.id, "ambient-1", "toolu_amb", { run_id: "run-a", ambient: true }));
    await flushSdkMessages();

    const bashStops = h.stopTask.mock.calls.filter(([taskId]) => taskId === "bash-1");
    expect(bashStops).toHaveLength(2);
    expect(h.stopTask).not.toHaveBeenCalledWith("ambient-1");

    h.output.write(taskNotification(h.id, "bash-1"));
    await flushSdkMessages();
    await disposal;
    expect(h.close).toHaveBeenCalledOnce();
  });

  it("surfaces an unconfirmed native stop without failing disposal", async () => {
    const h = await createSession();
    await h.session.startTurn("launch a background server", config);
    await h.inputs.next();
    h.output.write(
      backgroundChanged(h.id, [
        { task_id: "bash-1", task_type: "local_bash", description: "serve" },
      ]),
    );
    await flushSdkMessages();

    h.session.forceCompleteTurn();
    const warning = h.session.forcedStopWarning();
    const disposal = h.session.dispose();

    // One second with no terminal frame: do not claim the task stopped, but
    // still close the process owner.
    expect(await warning).toBe(msg("thread.backgroundTaskStopUnconfirmed"));
    await disposal;
    expect(h.close).toHaveBeenCalledOnce();
  });

  it("keeps the empty late-start window open across unrelated SDK frames", async () => {
    const h = await createSession();
    await h.session.startTurn("first", config);
    await h.inputs.next();
    h.session.forceCompleteTurn();
    const disposal = h.session.dispose();

    // A non-task frame must not close the initially empty receptive window.
    h.output.write(assistantMessage(h.id, "uuid-unrelated"));
    await flushSdkMessages();
    h.output.write(taskStarted(h.id, "late-task", "toolu_late"));
    await flushSdkMessages();
    expect(h.stopTask).toHaveBeenCalledWith("late-task");

    h.output.write(taskNotification(h.id, "late-task"));
    await flushSdkMessages();
    await disposal;
    expect(h.close).toHaveBeenCalledOnce();
  });

  it("does not claim success when the stop ACK rejects after a stopped notification", async () => {
    const h = await createSession();
    await h.session.startTurn("launch a background server", config);
    await h.inputs.next();
    h.output.write(
      backgroundChanged(h.id, [
        { task_id: "bash-1", task_type: "local_bash", description: "serve" },
      ]),
    );
    await flushSdkMessages();

    h.stopTask.mockRejectedValueOnce(new Error("Query closed before response received"));
    h.session.forceCompleteTurn();
    const warning = h.session.forcedStopWarning();
    const disposal = h.session.dispose();
    h.output.write(taskNotification(h.id, "bash-1"));
    await flushSdkMessages();

    expect(await warning).toBe(msg("thread.backgroundTaskStopUnconfirmed"));
    await disposal;
    expect(h.close).toHaveBeenCalledOnce();
  });

  it("retains late-start reception while the foreground interrupt is unsettled", async () => {
    const h = await createSession();
    await h.session.startTurn("first", config);
    await h.inputs.next();
    const control = Promise.withResolvers<void>();
    h.interrupt.mockReturnValueOnce(control.promise);

    h.session.forceCompleteTurn();
    const warning = h.session.forcedStopWarning();
    const disposal = h.session.dispose();
    await new Promise((resolve) => setTimeout(resolve, 350));
    h.output.write(
      backgroundChanged(h.id, [
        { task_id: "late-bash", task_type: "local_bash", description: "late" },
      ]),
    );
    await flushSdkMessages();
    expect(h.stopTask).toHaveBeenCalledWith("late-bash");

    // The never-settled foreground control is unconfirmed, but bounded by the
    // existing stop deadline.
    expect(await warning).toBe(msg("thread.backgroundTaskStopUnconfirmed"));
    control.resolve();
    await disposal;
    expect(h.close).toHaveBeenCalledOnce();
  });

  it("retains late-start reception after known tasks settle while the foreground interrupt is unsettled", async () => {
    const h = await createSession();
    await h.session.startTurn("launch work", config);
    await h.inputs.next();
    h.output.write(
      backgroundChanged(h.id, [
        { task_id: "first", task_type: "local_bash", description: "first" },
      ]),
    );
    await flushSdkMessages();
    const control = Promise.withResolvers<void>();
    h.interrupt.mockReturnValueOnce(control.promise);

    h.session.forceCompleteTurn();
    const warning = h.session.forcedStopWarning();
    const disposal = h.session.dispose();
    h.output.write(taskNotification(h.id, "first"));
    await flushSdkMessages();
    await new Promise((resolve) => setTimeout(resolve, 25));
    h.output.write(
      backgroundChanged(h.id, [
        { task_id: "late-bash", task_type: "local_bash", description: "late" },
      ]),
    );
    await flushSdkMessages();
    expect(h.stopTask).toHaveBeenCalledWith("late-bash");

    expect(await warning).toBe(msg("thread.backgroundTaskStopUnconfirmed"));
    control.resolve();
    await disposal;
    expect(h.close).toHaveBeenCalledOnce();
  });

  it("retires a query that is still starting", async () => {
    const fake = createClaudeTestQuery();
    sdk.query.mockReturnValue(fake.runtime);
    const session = await ClaudeSdkSession.create({
      threadId: "claude-user-stop-starting",
      projectLocation: { kind: "posix", path: process.cwd() },
      config,
      presentationMode: "gui",
    });
    sessions.push(session);
    const opening = session.openThread(config);

    expect(session.requiresSessionCloseForInterrupt("user-stop")).toBe(true);
    expect(session.requiresSessionCloseForInterrupt("steer")).toBe(false);

    await opening;
    session.forceCompleteTurn();
    await session.dispose();
    expect(fake.close).toHaveBeenCalledOnce();
  });

  it("steers reuse the query and keep live background work", async () => {
    const h = await createSession();
    await h.session.startTurn("launch a background server", config);
    await h.inputs.next();
    h.output.write(
      backgroundChanged(h.id, [
        { task_id: "bash-1", task_type: "local_bash", description: "serve" },
      ]),
    );
    await flushSdkMessages();

    expect(h.session.requiresSessionCloseForInterrupt("steer")).toBe(false);
    await h.session.interruptTurn();
    h.output.write(successResult(h.id));
    await flushSdkMessages();

    expect(h.close).not.toHaveBeenCalled();
    expect(h.updates.at(-1)?.status).toBe("idle");
    expect(lastBackgroundTasks(h.events)?.tasks).toEqual([
      expect.objectContaining({ taskId: "bash-1", category: "command" }),
    ]);
  });

  it("natural completion keeps detached work and the next turn reuses the query", async () => {
    const h = await createSession();
    await h.session.startTurn("launch a background server", config);
    await h.inputs.next();
    h.output.write(
      backgroundChanged(h.id, [
        { task_id: "bash-1", task_type: "local_bash", description: "serve" },
      ]),
    );
    await flushSdkMessages();
    h.output.write(successResult(h.id));
    await flushSdkMessages();

    expect(h.updates.at(-1)?.status).toBe("idle");
    expect(h.close).not.toHaveBeenCalled();

    await h.session.startTurn("next request", config);
    expect(h.updates.at(-1)?.status).toBe("working");
    expect(sdk.query).toHaveBeenCalledOnce();
  });

  it("resumes the saved session and restores the goal dock from the provider without a turn", async () => {
    const first = await createSession();
    await first.session.startTurn("/goal all tests pass", config);
    await first.inputs.next();
    first.session.forceCompleteTurn();
    await first.session.dispose();

    const resumed = await createSession({
      providerSessionId: first.id,
      discoveredAt: new Date().toISOString(),
    });
    const launch = sdk.query.mock.calls.at(-1)![0] as unknown as {
      options?: { resume?: string };
    };
    expect(launch.options?.resume).toBe(first.id);

    resumed.output.write(activeGoal(resumed.id));
    await flushSdkMessages();

    expect(resumed.events).toContainEqual(
      expect.objectContaining({
        type: "item.started",
        itemType: "goal",
        payload: expect.objectContaining({ action: "set", objective: "all tests pass" }),
      }),
    );
    expect(resumed.events.some((event) => event.type === "turn.started")).toBe(false);
    expect(
      resumed.events.some(
        (event) => event.type === "item.started" && event.itemType === "user_message",
      ),
    ).toBe(false);
  });
});
