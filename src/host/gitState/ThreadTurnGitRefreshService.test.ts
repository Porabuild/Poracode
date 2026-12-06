import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadAttention, ThreadStatus } from "@/shared/contracts";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import type { SupervisorEvent } from "@/shared/ipc";
import {
  MAX_CONCURRENT_TURN_REFRESHES,
  THREAD_TURN_GIT_REFRESH_QUIET_MS,
  TURN_REFRESH_TARGET_COOLDOWN_MS,
  ThreadTurnGitRefreshService,
  type ThreadTurnGitRefreshOptions,
} from "./ThreadTurnGitRefreshService";

type FixtureThread = NonNullable<ReturnType<ThreadTurnGitRefreshOptions["getThread"]>>;
type RefreshAfterTurnMock = ReturnType<
  typeof vi.fn<ThreadTurnGitRefreshOptions["refreshAfterTurn"]>
>;

const worktreeThread: FixtureThread = { projectId: "p1", worktreePath: "/wt/a" };

function state(
  threadId: string,
  status: ThreadStatus,
  attention: ThreadAttention = "none",
): SupervisorEvent {
  return { type: "thread-state", threadId, status, attention, canResumeWithConfig: false };
}

function createService(
  options: {
    threads?: ReadonlyMap<string, FixtureThread>;
    refreshAfterTurn?: RefreshAfterTurnMock;
    quietMs?: number;
  } = {},
) {
  const threads = options.threads ?? new Map<string, FixtureThread>([["t1", worktreeThread]]);
  const refreshAfterTurn =
    options.refreshAfterTurn ??
    vi.fn<ThreadTurnGitRefreshOptions["refreshAfterTurn"]>(async () => {});
  const onError = vi.fn<NonNullable<ThreadTurnGitRefreshOptions["onError"]>>();
  const service = new ThreadTurnGitRefreshService({
    getThread: (threadId) => threads.get(threadId),
    refreshAfterTurn,
    onError,
    ...(options.quietMs === undefined ? {} : { quietMs: options.quietMs }),
  });
  return { service, refreshAfterTurn, onError };
}

describe("ThreadTurnGitRefreshService", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("refreshes the thread's worktree once it stays quiet after a turn ends", () => {
    const { service, refreshAfterTurn } = createService();

    service.observeSupervisorEvent(state("t1", "working", "working"));
    service.observeSupervisorEvent(state("t1", "idle"));

    vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS - 1);
    expect(refreshAfterTurn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(refreshAfterTurn).toHaveBeenCalledTimes(1);
    expect(refreshAfterTurn).toHaveBeenCalledWith({ projectId: "p1", worktreePath: "/wt/a" });

    vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS * 4);
    expect(refreshAfterTurn).toHaveBeenCalledTimes(1);
  });

  it.each<ThreadStatus>(["needs_approval", "needs_reply"])(
    "treats %s as part of an active turn",
    (activeStatus) => {
      const { service, refreshAfterTurn } = createService();

      service.observeSupervisorEvent(state("t1", activeStatus));
      service.observeSupervisorEvent(state("t1", "finished"));
      vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS);

      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);
    },
  );

  it("ignores an inactive state with no preceding active turn", () => {
    const { service, refreshAfterTurn } = createService();

    service.observeSupervisorEvent(state("t1", "idle"));
    service.observeSupervisorEvent(state("t1", "inactive"));
    vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS * 2);

    expect(refreshAfterTurn).not.toHaveBeenCalled();
  });

  it("ignores events that are not thread-state", () => {
    const { service, refreshAfterTurn } = createService();

    service.observeSupervisorEvent({ type: "thread-pending-steer", threadId: "t1", pending: null });
    vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS * 2);

    expect(refreshAfterTurn).not.toHaveBeenCalled();
  });

  it("cancels the refresh when the thread starts another turn inside the quiet window", () => {
    const { service, refreshAfterTurn } = createService();

    service.observeSupervisorEvent(state("t1", "working"));
    service.observeSupervisorEvent(state("t1", "idle"));
    vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS - 1);
    service.observeSupervisorEvent(state("t1", "working"));
    vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS * 2);
    expect(refreshAfterTurn).not.toHaveBeenCalled();

    service.observeSupervisorEvent(state("t1", "idle"));
    vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS - 1);
    expect(refreshAfterTurn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(refreshAfterTurn).toHaveBeenCalledTimes(1);
  });

  it("restarts the quiet window on every further state change (trailing debounce)", () => {
    const { service, refreshAfterTurn } = createService();

    service.observeSupervisorEvent(state("t1", "working"));
    service.observeSupervisorEvent(state("t1", "idle"));
    vi.advanceTimersByTime(3_000);
    service.observeSupervisorEvent(state("t1", "idle", "error"));
    vi.advanceTimersByTime(3_000);
    service.observeSupervisorEvent(state("t1", "idle"));
    vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS - 1);
    expect(refreshAfterTurn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(refreshAfterTurn).toHaveBeenCalledTimes(1);
  });

  it("debounces each thread independently", () => {
    const { service, refreshAfterTurn } = createService({
      threads: new Map<string, FixtureThread>([
        ["t1", worktreeThread],
        ["t2", { projectId: "p2", worktreePath: "/wt/b" }],
      ]),
    });

    service.observeSupervisorEvent(state("t1", "working"));
    service.observeSupervisorEvent(state("t2", "working"));
    service.observeSupervisorEvent(state("t1", "idle"));
    vi.advanceTimersByTime(2_000);
    service.observeSupervisorEvent(state("t2", "idle"));
    vi.advanceTimersByTime(3_000);
    expect(refreshAfterTurn).toHaveBeenCalledTimes(1);
    expect(refreshAfterTurn).toHaveBeenLastCalledWith({ projectId: "p1", worktreePath: "/wt/a" });

    vi.advanceTimersByTime(2_000);
    expect(refreshAfterTurn).toHaveBeenCalledTimes(2);
    expect(refreshAfterTurn).toHaveBeenLastCalledWith({ projectId: "p2", worktreePath: "/wt/b" });
  });

  it.each<[string, ReadonlyMap<string, FixtureThread>]>([
    ["a home-scope thread", new Map([["t1", { projectId: HOME_PROJECT_ID }]])],
    ["a thread that no longer exists", new Map()],
    [
      "a thread owned by a remote server",
      new Map([["t1", { ...worktreeThread, remoteServerId: "srv" }]]),
    ],
    [
      "a thread with a remote id",
      new Map([["t1", { ...worktreeThread, remoteId: "remote-thread" }]]),
    ],
  ])("does not refresh %s", (_label, threads) => {
    const { service, refreshAfterTurn } = createService({ threads });

    service.observeSupervisorEvent(state("t1", "working"));
    service.observeSupervisorEvent(state("t1", "idle"));
    vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS * 2);

    expect(refreshAfterTurn).not.toHaveBeenCalled();
  });

  it("refreshes the project root for a thread without a worktree", () => {
    const { service, refreshAfterTurn } = createService({
      threads: new Map<string, FixtureThread>([["t1", { projectId: "p1" }]]),
    });

    service.observeSupervisorEvent(state("t1", "working"));
    service.observeSupervisorEvent(state("t1", "finished"));
    vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS);

    expect(refreshAfterTurn).toHaveBeenCalledWith({ projectId: "p1" });
    expect(refreshAfterTurn.mock.calls[0]?.[0]).not.toHaveProperty("worktreePath");
  });

  it("reports a rejected refresh to onError without an unhandled rejection", async () => {
    const failure = new Error("git unavailable");
    const refreshAfterTurn = vi.fn<ThreadTurnGitRefreshOptions["refreshAfterTurn"]>(() =>
      Promise.reject(failure),
    );
    const { service, onError } = createService({ refreshAfterTurn });
    const unhandled = vi.fn<(reason: unknown) => void>();
    process.on("unhandledRejection", unhandled);
    try {
      service.observeSupervisorEvent(state("t1", "working"));
      service.observeSupervisorEvent(state("t1", "idle"));
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      process.off("unhandledRejection", unhandled);
    }

    expect(onError).toHaveBeenCalledWith({ threadId: "t1", error: failure });
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("reports a thread lookup that throws, and keeps observing later turns", () => {
    const refreshAfterTurn = vi.fn<ThreadTurnGitRefreshOptions["refreshAfterTurn"]>(async () => {});
    const onError = vi.fn<NonNullable<ThreadTurnGitRefreshOptions["onError"]>>();
    const lookupFailure = new Error("database closed");
    let failLookup = true;
    const service = new ThreadTurnGitRefreshService({
      getThread: () => {
        if (failLookup) throw lookupFailure;
        return worktreeThread;
      },
      refreshAfterTurn,
      onError,
    });

    service.observeSupervisorEvent(state("t1", "working"));
    service.observeSupervisorEvent(state("t1", "idle"));
    vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS);
    expect(onError).toHaveBeenCalledWith({ threadId: "t1", error: lookupFailure });
    expect(refreshAfterTurn).not.toHaveBeenCalled();

    failLookup = false;
    service.observeSupervisorEvent(state("t1", "working"));
    service.observeSupervisorEvent(state("t1", "idle"));
    vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS);
    expect(refreshAfterTurn).toHaveBeenCalledTimes(1);
  });

  it("clears pending timers on dispose and ignores later events", () => {
    const { service, refreshAfterTurn } = createService();

    service.observeSupervisorEvent(state("t1", "working"));
    service.observeSupervisorEvent(state("t1", "idle"));
    expect(vi.getTimerCount()).toBe(1);

    service.dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS * 2);
    expect(refreshAfterTurn).not.toHaveBeenCalled();

    service.observeSupervisorEvent(state("t1", "working"));
    service.observeSupervisorEvent(state("t1", "idle"));
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS * 2);
    expect(refreshAfterTurn).not.toHaveBeenCalled();
  });

  describe("launching is not a turn", () => {
    it("does not refresh a restored thread that only goes launching then idle", () => {
      const { service, refreshAfterTurn } = createService();

      service.observeSupervisorEvent(state("t1", "launching"));
      service.observeSupervisorEvent(state("t1", "idle"));
      vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS * 4);

      expect(refreshAfterTurn).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("refreshes once when a real turn is followed by a relaunch inside the quiet window", () => {
      const { service, refreshAfterTurn } = createService();

      service.observeSupervisorEvent(state("t1", "working"));
      service.observeSupervisorEvent(state("t1", "idle"));
      vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS - 1_000);
      service.observeSupervisorEvent(state("t1", "launching"));
      vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS * 2);
      expect(refreshAfterTurn).not.toHaveBeenCalled();

      service.observeSupervisorEvent(state("t1", "idle"));
      vi.advanceTimersByTime(THREAD_TURN_GIT_REFRESH_QUIET_MS);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);
    });
  });

  describe("coalescing scheduler", () => {
    function deferred() {
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    function endTurn(service: ThreadTurnGitRefreshService, threadId: string) {
      service.observeSupervisorEvent(state(threadId, "working"));
      service.observeSupervisorEvent(state(threadId, "idle"));
    }

    it("never runs more than the concurrency limit and refreshes each of 50 worktrees once", async () => {
      const threads = new Map<string, FixtureThread>();
      for (let i = 0; i < 50; i += 1) {
        threads.set(`t${i}`, { projectId: "p1", worktreePath: `/wt/${i}` });
      }
      let inFlight = 0;
      let maxInFlight = 0;
      const started: string[] = [];
      const refreshAfterTurn = vi.fn<ThreadTurnGitRefreshOptions["refreshAfterTurn"]>(
        async (target) => {
          started.push(target.worktreePath ?? "");
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
          inFlight -= 1;
        },
      );
      const { service } = createService({ threads, refreshAfterTurn });

      for (const id of threads.keys()) endTurn(service, id);
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);
      expect(inFlight).toBe(MAX_CONCURRENT_TURN_REFRESHES);
      await vi.advanceTimersByTimeAsync(50 * 100);

      expect(maxInFlight).toBe(MAX_CONCURRENT_TURN_REFRESHES);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(50);
      expect(new Set(started).size).toBe(50);
      await vi.advanceTimersByTimeAsync(TURN_REFRESH_TARGET_COOLDOWN_MS * 4);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(50);
    });

    it("refreshes once for ten threads on the same worktree", async () => {
      const threads = new Map<string, FixtureThread>();
      for (let i = 0; i < 10; i += 1) threads.set(`t${i}`, worktreeThread);
      const { service, refreshAfterTurn } = createService({ threads });

      for (const id of threads.keys()) endTurn(service, id);
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS * 4);

      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);
      expect(refreshAfterTurn).toHaveBeenCalledWith({ projectId: "p1", worktreePath: "/wt/a" });
    });

    it("keeps a project root and a worktree of the same project as separate targets", async () => {
      const { service, refreshAfterTurn } = createService({
        threads: new Map<string, FixtureThread>([
          ["t1", { projectId: "p1" }],
          ["t2", worktreeThread],
        ]),
      });

      endTurn(service, "t1");
      endTurn(service, "t2");
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);

      expect(refreshAfterTurn).toHaveBeenCalledTimes(2);
    });

    it("starts a repeated target again only at the cooldown end, once for any number of requests", async () => {
      const quiet = 1_000;
      const { service, refreshAfterTurn } = createService({ quietMs: quiet });

      endTurn(service, "t1");
      await vi.advanceTimersByTimeAsync(quiet);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);

      // Three more turn ends land inside the cooldown that began at the first start (t=1s).
      for (let i = 0; i < 3; i += 1) {
        endTurn(service, "t1");
        await vi.advanceTimersByTimeAsync(quiet);
      }
      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);

      // Now at t=4s; the single delayed refresh is due at 1s + cooldown.
      await vi.advanceTimersByTimeAsync(TURN_REFRESH_TARGET_COOLDOWN_MS - 3 * quiet - 1);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(TURN_REFRESH_TARGET_COOLDOWN_MS * 4);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(2);
    });

    it("reruns exactly once after a running refresh finishes, honoring the cooldown", async () => {
      const first = deferred();
      const refreshAfterTurn = vi
        .fn<ThreadTurnGitRefreshOptions["refreshAfterTurn"]>(async () => {})
        .mockImplementationOnce(() => first.promise);
      const { service } = createService({ refreshAfterTurn });

      endTurn(service, "t1");
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);

      // Two further turn ends while the first refresh is still running.
      endTurn(service, "t1");
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);
      endTurn(service, "t1");
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);

      // It finishes 2 * quiet after the cooldown began; the rerun waits for the rest.
      first.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(
        TURN_REFRESH_TARGET_COOLDOWN_MS - 2 * THREAD_TURN_GIT_REFRESH_QUIET_MS - 1,
      );
      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(TURN_REFRESH_TARGET_COOLDOWN_MS * 4);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(2);
    });

    it("runs the rerun immediately when the cooldown already passed during the refresh", async () => {
      const first = deferred();
      const refreshAfterTurn = vi
        .fn<ThreadTurnGitRefreshOptions["refreshAfterTurn"]>(async () => {})
        .mockImplementationOnce(() => first.promise);
      const { service } = createService({ refreshAfterTurn });

      endTurn(service, "t1");
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);
      endTurn(service, "t1");
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);
      await vi.advanceTimersByTimeAsync(TURN_REFRESH_TARGET_COOLDOWN_MS);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);

      first.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(2);
    });

    it("reports a rejection to onError and still runs the next queued target", async () => {
      const failure = new Error("gh unavailable");
      const refreshAfterTurn = vi
        .fn<ThreadTurnGitRefreshOptions["refreshAfterTurn"]>(async () => {})
        .mockRejectedValueOnce(failure);
      const threads = new Map<string, FixtureThread>();
      for (let i = 0; i < 4; i += 1) {
        threads.set(`t${i}`, { projectId: "p1", worktreePath: `/wt/${i}` });
      }
      const { service, onError } = createService({ threads, refreshAfterTurn });

      for (const id of threads.keys()) endTurn(service, id);
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);

      expect(onError).toHaveBeenCalledWith({ threadId: "t0", error: failure });
      expect(refreshAfterTurn).toHaveBeenCalledTimes(4);
    });

    it("reruns once after the cooldown when the refresh covering two threads fails while running", async () => {
      const first = deferred();
      const refreshAfterTurn = vi
        .fn<ThreadTurnGitRefreshOptions["refreshAfterTurn"]>(async () => {})
        .mockImplementationOnce(() => first.promise);
      const threads = new Map<string, FixtureThread>([
        ["t1", worktreeThread],
        ["t2", worktreeThread],
      ]);
      const { service, onError } = createService({ threads, refreshAfterTurn });

      endTurn(service, "t1");
      endTurn(service, "t2");
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);

      const failure = new Error("gh unavailable");
      first.reject(failure);
      await vi.advanceTimersByTimeAsync(0);
      expect(onError).toHaveBeenCalledWith({ threadId: "t1", error: failure });
      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(TURN_REFRESH_TARGET_COOLDOWN_MS - 1);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(TURN_REFRESH_TARGET_COOLDOWN_MS * 4);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(2);
    });

    it("keeps a request that arrives after its covering refresh already failed", async () => {
      const refreshAfterTurn = vi
        .fn<ThreadTurnGitRefreshOptions["refreshAfterTurn"]>(async () => {})
        .mockRejectedValueOnce(new Error("offline"));
      const quiet = 1_000;
      const threads = new Map<string, FixtureThread>([
        ["t1", worktreeThread],
        ["t2", worktreeThread],
      ]);
      const { service } = createService({ threads, refreshAfterTurn, quietMs: quiet });

      endTurn(service, "t1");
      await vi.advanceTimersByTimeAsync(quiet / 2);
      endTurn(service, "t2");
      // t1's quiet window ends at 1s (refresh starts and rejects); t2's turn ended
      // before that start, so only the failure keeps its request alive.
      await vi.advanceTimersByTimeAsync(quiet);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(TURN_REFRESH_TARGET_COOLDOWN_MS);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(TURN_REFRESH_TARGET_COOLDOWN_MS * 4);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(2);
    });

    it("drops a covered request when the covering refresh succeeded", async () => {
      const first = deferred();
      const refreshAfterTurn = vi
        .fn<ThreadTurnGitRefreshOptions["refreshAfterTurn"]>(async () => {})
        .mockImplementationOnce(() => first.promise);
      const threads = new Map<string, FixtureThread>([
        ["t1", worktreeThread],
        ["t2", worktreeThread],
      ]);
      const { service } = createService({ threads, refreshAfterTurn });

      endTurn(service, "t1");
      endTurn(service, "t2");
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);
      first.resolve();
      await vi.advanceTimersByTimeAsync(TURN_REFRESH_TARGET_COOLDOWN_MS * 4);

      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);
    });

    it("reports a synchronous throw from the refresh and keeps the queue moving", async () => {
      const failure = new Error("sync boom");
      const refreshAfterTurn = vi
        .fn<ThreadTurnGitRefreshOptions["refreshAfterTurn"]>(async () => {})
        .mockImplementationOnce(() => {
          throw failure;
        });
      const threads = new Map<string, FixtureThread>([
        ["t0", { projectId: "p1", worktreePath: "/wt/0" }],
        ["t1", { projectId: "p1", worktreePath: "/wt/1" }],
      ]);
      const { service, onError } = createService({ threads, refreshAfterTurn });

      for (const id of threads.keys()) endTurn(service, id);
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);

      expect(onError).toHaveBeenCalledWith({ threadId: "t0", error: failure });
      expect(refreshAfterTurn).toHaveBeenCalledTimes(2);
    });

    it("cancels queued and delayed work on dispose", async () => {
      const gate = deferred();
      const refreshAfterTurn = vi.fn<ThreadTurnGitRefreshOptions["refreshAfterTurn"]>(
        () => gate.promise,
      );
      const threads = new Map<string, FixtureThread>();
      for (let i = 0; i < 4; i += 1) {
        threads.set(`t${i}`, { projectId: "p1", worktreePath: `/wt/${i}` });
      }
      const { service } = createService({ threads, refreshAfterTurn });

      for (const id of threads.keys()) endTurn(service, id);
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);
      // Two run, two are queued; a repeat of a running target is marked for rerun.
      expect(refreshAfterTurn).toHaveBeenCalledTimes(MAX_CONCURRENT_TURN_REFRESHES);
      endTurn(service, "t0");
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);

      service.dispose();
      expect(vi.getTimerCount()).toBe(0);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(TURN_REFRESH_TARGET_COOLDOWN_MS * 4);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(MAX_CONCURRENT_TURN_REFRESHES);
    });

    it("cancels a delayed cooldown refresh on dispose", async () => {
      const { service, refreshAfterTurn } = createService();

      endTurn(service, "t1");
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);
      endTurn(service, "t1");
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);
      expect(vi.getTimerCount()).toBe(1);

      service.dispose();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(TURN_REFRESH_TARGET_COOLDOWN_MS * 4);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);
    });

    it("keeps the cooldown clock injectable", async () => {
      let clock = 1_000_000;
      const refreshAfterTurn = vi.fn<ThreadTurnGitRefreshOptions["refreshAfterTurn"]>(
        async () => {},
      );
      const service = new ThreadTurnGitRefreshService({
        getThread: () => worktreeThread,
        refreshAfterTurn,
        now: () => clock,
      });

      endTurn(service, "t1");
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(1);

      // The injected clock says the cooldown is long over, so no delay is applied.
      clock += TURN_REFRESH_TARGET_COOLDOWN_MS;
      endTurn(service, "t1");
      await vi.advanceTimersByTimeAsync(THREAD_TURN_GIT_REFRESH_QUIET_MS);
      expect(refreshAfterTurn).toHaveBeenCalledTimes(2);
    });
  });
});
