import { expect, it, vi } from "vitest";
import {
  notePendingInterruptedTurn,
  settlePendingInterruptedTurn,
} from "./pendingInterruptedTurns";
import { ThreadLiveReadState, seedThreadLiveReadState } from "./threadLiveReadState";
import { SessionConfigInventory } from "./sessionConfigInventory";
import type { RemoteBroadcastEvent, RemoteServerContext } from "./context";
import type { BackgroundTask, Thread } from "@/shared/contracts";
vi.mock("@/host/db", () => ({
  dbGetThread: () => ({
    id: "t1",
    agentKind: "agent",
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
  }),
}));

it.each(["stream", "queue", "tasks", "exit", "reset", "previous-owner"] as const)(
  "merges initial control levels independently when a %s event races the startup seed",
  async (race) => {
    let queueReady!: (value: unknown) => void;
    let tasksReady!: (value: unknown) => void;
    const queues = new ThreadLiveReadState();
    const tasks = new Map<string, readonly BackgroundTask[]>();
    const published: RemoteBroadcastEvent[] = [];
    const apply = (event: RemoteBroadcastEvent) => {
      queues.observe(event);
      if (event.type === "thread-runtime-event" && event.event.type === "background_tasks.changed")
        tasks.set(event.threadId, event.event.tasks);
      if (event.type === "thread-reset" || event.type === "thread-exited")
        tasks.set(event.threadId, []);
    };
    const ctx = {
      stopping: false,
      sessionConfigInventory: new SessionConfigInventory(),
      threadLiveReadState: queues,
      backgroundTasksByThread: tasks,
      options: {
        callSupervisor: async (method: string) => {
          if (method === "getThreadSnapshots")
            return [
              {
                threadId: "t1",
                agentKind: "agent",
                status: "idle",
                attention: "none",
                canResumeWithConfig: false,
              },
            ];
          if (method === "getThreadFollowUpQueue")
            return new Promise((resolve) => {
              queueReady = resolve;
            });
          return new Promise((resolve) => {
            tasksReady = resolve;
          });
        },
      },
    } as unknown as RemoteServerContext;
    const seed = seedThreadLiveReadState(ctx, (event) => {
      published.push(event);
      apply(event);
    });
    await Promise.resolve();
    const queue = { paused: true, items: [{ id: "q1", prompt: "Continue", stagedAt: 1 }] };
    const initialTasks = [{ taskId: "job", kind: "command" as const, description: "Job" }];
    if (race === "previous-owner")
      apply({
        type: "thread-state",
        threadId: "t1",
        agentKind: "previous",
        status: "inactive",
        attention: "none",
        canResumeWithConfig: false,
      });
    if (race === "stream")
      apply({
        type: "thread-runtime-event",
        threadId: "t1",
        event: { type: "item.updated", threadId: "t1", itemId: "i", payload: { text: "update" } },
      });
    if (race === "queue") apply({ type: "thread-follow-up-queue", threadId: "t1", queue: null });
    if (race === "tasks")
      apply({
        type: "thread-runtime-event",
        threadId: "t1",
        event: { type: "background_tasks.changed", threadId: "t1", tasks: [] },
      });
    if (race === "exit") apply({ type: "thread-exited", threadId: "t1", exitCode: 0 });
    if (race === "reset") queues.clear();
    queueReady(queue);
    tasksReady(initialTasks);
    await seed;
    expect(queues.queueFor("t1")).toEqual(
      race === "queue" || race === "exit" ? null : race === "reset" ? undefined : queue,
    );
    expect(tasks.get("t1")).toEqual(
      race === "tasks" || race === "exit" ? [] : race === "reset" ? undefined : initialTasks,
    );
    const expected =
      race === "exit" || race === "reset"
        ? []
        : race === "queue"
          ? ["thread-runtime-event"]
          : race === "tasks"
            ? ["thread-follow-up-queue"]
            : ["thread-follow-up-queue", "thread-runtime-event"];
    expect(published.map(({ type }) => type)).toEqual(expected);
  },
);

const thread: Thread = {
  id: "t1",
  projectId: "p1",
  title: "Fixture",
  agentKind: "agent",
  config: { model: "model" },
  status: "idle",
  attention: "none",
  canResumeWithConfig: false,
  presentationMode: "gui",
  archived: false,
  done: false,
  starred: false,
  createdAt: "2020-01-01T00:00:00.000Z",
  updatedAt: "2020-01-01T00:00:00.000Z",
};
const working = {
  type: "thread-state" as const,
  threadId: thread.id,
  agentKind: thread.agentKind,
  status: "working" as const,
  attention: "working" as const,
  canResumeWithConfig: true,
};

it("keeps foreign-read eligibility owner-fenced and retires it on exit", () => {
  const state = new ThreadLiveReadState();
  state.observe({ ...working, crossHostThreadReadsAvailable: true });
  state.observe(working);
  expect(state.projectSnapshotRuntime(thread).crossHostThreadReadsAvailable).toBe(true);
  state.observe({ ...working, crossHostThreadReadsAvailable: false });
  expect(state.projectSnapshotRuntime(thread).crossHostThreadReadsAvailable).toBe(false);
  state.observe({ type: "thread-exited", threadId: thread.id, exitCode: 0 });
  expect(state.projectSnapshotRuntime(thread)).not.toHaveProperty("crossHostThreadReadsAvailable");

  state.observe({ ...working, crossHostThreadReadsAvailable: true });
  expect(state.projectSnapshotRuntime({ ...thread, agentKind: "replacement" })).not.toHaveProperty(
    "crossHostThreadReadsAvailable",
  );
  expect(state.projectSnapshotRuntime(thread)).not.toHaveProperty("crossHostThreadReadsAvailable");
});

it("does not restore eligibility from a seed older than a live refusal or exit", () => {
  for (const exit of [false, true]) {
    const state = new ThreadLiveReadState();
    const seed = state.beginRuntimeSeed();
    if (exit) state.observe({ type: "thread-exited", threadId: thread.id, exitCode: 0 });
    else state.observe({ ...working, crossHostThreadReadsAvailable: false });
    seed([{ ...working, crossHostThreadReadsAvailable: true }]);
    expect(state.projectSnapshotRuntime(thread).crossHostThreadReadsAvailable).toBe(
      exit ? undefined : false,
    );
  }
});

it("projects failure details before persistence, and clears them when work resumes", () => {
  const state = new ThreadLiveReadState();
  const errorMessage = "Weekly quota exhausted.";
  state.observe({ ...working, status: "error", attention: "error", errorMessage });
  expect(state.projectSnapshotRuntime(thread).thread.errorMessage).toBe(errorMessage);
  state.observe({ ...working, status: "error", attention: "error" });
  expect(state.projectSnapshotRuntime(thread).thread.errorMessage).toBe(errorMessage);
  state.observe(working);
  expect(
    state.projectSnapshotRuntime({ ...thread, status: "error", errorMessage }).thread,
  ).not.toHaveProperty("errorMessage");
  state.observe({ ...working, status: "error", attention: "error" });
  expect(state.projectSnapshotRuntime(thread).thread).not.toHaveProperty("errorMessage");
});

it("invalidates an old idle level when launch input arrives before working", () => {
  const state = new ThreadLiveReadState();
  state.observe({ ...working, status: "idle", attention: "none" });
  expect(state.projectSnapshotRuntime(thread).runtimeStateCurrent).toBe(true);
  const seed = state.beginRuntimeSeed();
  state.observe({
    type: "thread-runtime-event",
    threadId: thread.id,
    event: {
      type: "item.started",
      threadId: thread.id,
      itemId: "new-prompt",
      itemType: "user_message",
    },
  });
  seed([{ ...working, status: "idle", attention: "none" }]);
  expect(state.projectSnapshotRuntime(thread)).toEqual({ thread });
  state.observe(working);
  expect(state.projectSnapshotRuntime(thread)).toMatchObject({
    runtimeStateCurrent: true,
    thread: { status: "working" },
  });
});

it.each(["exit", "reset", "clear", "delete", "owner"] as const)(
  "fences an in-flight runtime seed after %s",
  (retirement) => {
    const state = new ThreadLiveReadState();
    state.observe(working);
    const seed = state.beginRuntimeSeed();
    if (retirement === "exit")
      state.observe({ type: "thread-exited", threadId: thread.id, exitCode: 0 });
    else if (retirement === "reset") state.observe({ type: "thread-reset", threadId: thread.id });
    else if (retirement === "clear") state.clear();
    else if (retirement === "delete") state.retainThreads(new Set());
    else state.runtimeThreadFor({ ...thread, agentKind: "replacement" });
    seed([{ ...working, status: "idle", attention: "none" }]);
    expect(state.projectSnapshotRuntime(thread)).toEqual({ thread });
  },
);

it("preserves a newer live state over a startup seed and ignores the departed provider", () => {
  const state = new ThreadLiveReadState();
  const seed = state.beginRuntimeSeed();
  state.observe(working);
  state.observe({ ...working, agentKind: "previous", status: "inactive", attention: "none" });
  seed([{ ...working, status: "idle", attention: "none" }]);
  expect(state.projectSnapshotRuntime(thread)).toMatchObject({
    runtimeStateCurrent: true,
    thread: { status: "working" },
  });
});

it("keeps known completion after exit but cannot certify an unowned runtime level", () => {
  const state = new ThreadLiveReadState();
  state.observe({
    type: "thread-state",
    threadId: thread.id,
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
  });
  expect(state.projectSnapshotRuntime(thread)).toEqual({ thread });
  state.observe(working);
  state.observe({ ...working, status: "idle", attention: "none" });
  state.observe({ type: "thread-exited", threadId: thread.id, exitCode: 0 });
  expect(state.projectSnapshotRuntime(thread)).toMatchObject({
    runtimeStateCurrent: true,
    thread: { status: "idle" },
  });
});

it("shows a reported cut-off marker until its row write lands", () => {
  const state = new ThreadLiveReadState();
  const cutOff = { ...thread, interruptedTurn: "restart" as const };
  notePendingInterruptedTurn(thread, "error");
  expect(state.projectSnapshotRuntime(thread).thread.interruptedTurn).toBe("error");
  state.observe({ ...working, status: "idle", attention: "none" });
  expect(state.projectSnapshotRuntime(thread)).toMatchObject({
    runtimeStateCurrent: true,
    thread: { interruptedTurn: "error" },
  });
  notePendingInterruptedTurn(thread, null);
  expect(state.projectSnapshotRuntime(cutOff).thread).not.toHaveProperty("interruptedTurn");
  settlePendingInterruptedTurn(thread.id);
  expect(state.projectSnapshotRuntime(cutOff).thread.interruptedTurn).toBe("restart");
});

it("does not project a departed provider's pending marker into a successor snapshot", () => {
  const state = new ThreadLiveReadState();
  notePendingInterruptedTurn(thread, "error");
  try {
    expect(
      state.projectSnapshotRuntime({ ...thread, agentKind: "successor" }).thread,
    ).not.toHaveProperty("interruptedTurn");
  } finally {
    settlePendingInterruptedTurn(thread.id);
  }
});
