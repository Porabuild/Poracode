import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_TASK_OUTPUT_MAX_UTF16_LENGTH, type RuntimeEvent } from "@/shared/contracts";
import { msg } from "@/shared/messages";
import type { JobInfo, OpenCodeClient, V2Event } from "./clientTypes";
import {
  OPENCODE_BACKGROUND_TASK_OUTPUT_ACTION_ID,
  OPENCODE_BACKGROUND_TASK_STOP_ACTION_ID,
  OpenCodeBackgroundTasks,
  type OpenCodeBackgroundTasksRuntime,
} from "./backgroundTasks";

function createTestClient(overrides?: {
  jobList?: ReturnType<typeof vi.fn<() => Promise<unknown[]>>>;
  jobCancel?: ReturnType<typeof vi.fn<(...args: any[]) => Promise<void>>>;
  shellOutput?: ReturnType<typeof vi.fn<(...args: any[]) => Promise<unknown>>>;
  omitCancel?: boolean;
  omitShellOutput?: boolean;
}): OpenCodeClient {
  return {
    experimental: {
      job: {
        list: overrides?.jobList ?? vi.fn<() => Promise<unknown[]>>(async () => []),
        ...(overrides?.omitCancel
          ? {}
          : {
              cancel:
                overrides?.jobCancel ??
                vi.fn<(...args: any[]) => Promise<void>>(async () => undefined),
            }),
      },
    },
    ...(overrides?.omitShellOutput
      ? {}
      : {
          shell: {
            output:
              overrides?.shellOutput ??
              vi.fn<(...args: any[]) => Promise<unknown>>(async () => ({
                location: { directory: "/repo" },
                data: { output: "", cursor: 0, size: 0, truncated: false },
              })),
          },
        }),
  } as unknown as OpenCodeClient;
}

function makeHarness(options?: {
  client?: OpenCodeClient;
  directory?: string;
  sessionId?: string;
  now?: () => number;
}) {
  let runtime: OpenCodeBackgroundTasksRuntime | undefined = {
    client: options?.client ?? createTestClient(),
    sessionId: options?.sessionId ?? "ses_main",
    directory: options?.directory ?? "/repo",
  };
  const emitted: RuntimeEvent[] = [];
  const tasks = new OpenCodeBackgroundTasks(
    "thread-1",
    () => runtime,
    (events) => emitted.push(...events),
    options?.now ? { now: options.now } : {},
  );
  return {
    tasks,
    emitted,
    setRuntime(next: OpenCodeBackgroundTasksRuntime | undefined) {
      runtime = next;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("OpenCodeBackgroundTasks", () => {
  it("maps non-subagent OpenCode jobs and excludes subagent jobs", () => {
    const { tasks } = makeHarness({ now: () => 5_000 });

    const subagentEvents = tasks.observe({
      kind: "subagent",
      id: "job_sub",
      sessionID: "ses_main",
      childSessionID: "ses_child",
      agent: "explore",
      description: "Search files",
      status: "running",
      time: { started: 100 },
    });
    expect(subagentEvents).toEqual([]);
    expect(tasks.getTasks()).toEqual([]);

    const shellEvents = tasks.observe(
      {
        kind: "shell",
        id: "sh_1",
        sessionID: "ses_main",
        status: "running",
        time: { started: 1_000 },
        shellID: "sh_1",
        command: "  bun run dev  ",
      },
      "/repo/sub",
    );
    expect(shellEvents).toEqual([
      {
        type: "background_tasks.changed",
        threadId: "thread-1",
        tasks: [
          expect.objectContaining({
            taskId: "sh_1",
            kind: "command",
            category: "command",
            description: "bun run dev",
            command: "bun run dev",
            startedAt: 1_000,
            stopAction: {
              id: OPENCODE_BACKGROUND_TASK_STOP_ACTION_ID,
              payload: { jobId: "sh_1", token: expect.any(String) },
            },
            outputAction: {
              id: OPENCODE_BACKGROUND_TASK_OUTPUT_ACTION_ID,
              payload: { jobId: "sh_1", token: expect.any(String) },
            },
          }),
        ],
      },
    ]);

    tasks.observe({
      kind: "codemode",
      id: "cm_1",
      sessionID: "ses_main",
      status: "running",
      time: { started: 2_000 },
    });
    tasks.observe({
      kind: "image",
      id: "img_1",
      sessionID: "ses_main",
      status: "running",
      time: { started: 3_000 },
      path: "out/banner.png",
      model: "gpt-image",
    });
    tasks.observe({
      kind: "video",
      id: "vid_1",
      sessionID: "ses_main",
      status: "running",
      time: { started: 4_000 },
      path: "out/clip.mp4",
    });
    tasks.observe({
      kind: "future_kind",
      id: "other_1",
      sessionID: "ses_main",
      status: "running",
      title: "Custom background worker",
      time: { started: Number.NaN },
    } as unknown as JobInfo);

    const list = tasks.getTasks();
    expect(list).toHaveLength(5);
    expect(list[1]).toMatchObject({
      taskId: "cm_1",
      kind: "other",
      category: "tool",
      description: "Code Mode script",
      startedAt: 2_000,
    });
    expect(list[1]?.outputAction).toBeUndefined();
    expect(list[2]).toMatchObject({
      taskId: "img_1",
      kind: "other",
      category: "tool",
      description: "Generate image: out/banner.png",
      startedAt: 3_000,
    });
    expect(list[3]).toMatchObject({
      taskId: "vid_1",
      kind: "other",
      category: "tool",
      description: "Generate video: out/clip.mp4",
      startedAt: 4_000,
    });
    expect(list[4]).toMatchObject({
      taskId: "other_1",
      kind: "other",
      category: "other",
      description: "Custom background worker",
      startedAt: 5_000,
    });

    // Deduplicates identical running updates (token stays identical).
    expect(
      tasks.observe({
        kind: "shell",
        id: "sh_1",
        sessionID: "ses_main",
        status: "running",
        time: { started: 1_000 },
        shellID: "sh_1",
        command: "  bun run dev  ",
      }),
    ).toEqual([]);

    // Ignores terminal events for unknown/foreground jobs.
    expect(
      tasks.observe({
        kind: "shell",
        id: "sh_fg",
        sessionID: "ses_main",
        status: "completed",
        time: { started: 100, completed: 200 },
        shellID: "sh_fg",
        command: "echo hi",
      }),
    ).toEqual([]);
  });

  it("drains to an empty list when tracked tasks reach terminal states", () => {
    const { tasks } = makeHarness();
    tasks.observe({
      kind: "shell",
      id: "sh_1",
      sessionID: "ses_main",
      status: "running",
      time: { started: 100 },
      shellID: "sh_1",
      command: "sleep 10",
    });
    tasks.observe({
      kind: "codemode",
      id: "cm_1",
      sessionID: "ses_main",
      status: "running",
      time: { started: 200 },
    });
    expect(
      tasks.observe({
        kind: "shell",
        id: "sh_1",
        sessionID: "ses_main",
        status: "error",
        time: { started: 100, completed: 300 },
        shellID: "sh_1",
        command: "sleep 10",
      }),
    ).toEqual([
      {
        type: "background_tasks.changed",
        threadId: "thread-1",
        tasks: [expect.objectContaining({ taskId: "cm_1" })],
      },
    ]);
    expect(
      tasks.observe({
        kind: "codemode",
        id: "cm_1",
        sessionID: "ses_main",
        status: "completed",
        time: { started: 200, completed: 400 },
      }),
    ).toEqual([{ type: "background_tasks.changed", threadId: "thread-1", tasks: [] }]);
    expect(tasks.getTasks()).toEqual([]);
  });

  it("enriches generic Code Mode labels before or after start without overriding custom titles", () => {
    const { tasks } = makeHarness();

    // Recorded before experimental.job.updated arrives.
    expect(tasks.recordJobLabel("cm_before", "\n  // Index repository\nrun()\n")).toEqual([]);
    const beforeEvents = tasks.observe({
      kind: "codemode",
      id: "cm_before",
      sessionID: "ses_main",
      status: "running",
      title: "Code Mode script",
      time: { started: 100 },
    });
    expect(beforeEvents).toEqual([
      {
        type: "background_tasks.changed",
        threadId: "thread-1",
        tasks: [
          expect.objectContaining({ taskId: "cm_before", description: "// Index repository" }),
        ],
      },
    ]);

    // Recorded after experimental.job.updated arrives.
    tasks.observe({
      kind: "codemode",
      id: "cm_after",
      sessionID: "ses_main",
      status: "running",
      time: { started: 200 },
    });
    const longLine = "a".repeat(300);
    const afterEvents = tasks.recordJobLabel("cm_after", longLine);
    expect(afterEvents).toHaveLength(1);
    const updatedTask = tasks.getTasks().find((entry) => entry.taskId === "cm_after");
    expect(updatedTask?.description).toBe("a".repeat(256));

    // Distinct custom job title is preserved over recorded code line.
    tasks.observe({
      kind: "codemode",
      id: "cm_custom",
      sessionID: "ses_main",
      status: "running",
      title: "Custom job label",
      time: { started: 300 },
    });
    expect(tasks.recordJobLabel("cm_custom", "ignoredLine()")).toEqual([]);
    expect(tasks.getTasks().find((entry) => entry.taskId === "cm_custom")?.description).toBe(
      "Custom job label",
    );

    // Bounded label cache keeps live jobs when evicting older inactive labels.
    for (let index = 0; index < 80; index += 1) {
      tasks.recordJobLabel(`cm_dead_${index}`, `line_${index}`);
    }
    tasks.observe({
      kind: "codemode",
      id: "cm_after",
      sessionID: "ses_main",
      status: "running",
      time: { started: 200 },
    });
    expect(tasks.getTasks().find((entry) => entry.taskId === "cm_after")?.description).toBe(
      "a".repeat(256),
    );
  });

  it("reconciles snapshots across reconnects while preserving tokens and live in-flight updates", () => {
    const { tasks } = makeHarness();

    tasks.observe({
      kind: "shell",
      id: "sh_keep",
      sessionID: "ses_main",
      status: "running",
      time: { started: 100 },
      shellID: "sh_keep",
      command: "pnpm dev",
    });
    const originalToken = tasks.getTasks()[0]!.stopAction!.payload.token;

    // Begin snapshot sync, then simulate concurrent SSE updates before list resolves.
    const sync = tasks.beginSync();
    tasks.observe({
      kind: "shell",
      id: "sh_ended_during_sync",
      sessionID: "ses_main",
      status: "running",
      time: { started: 200 },
      shellID: "sh_ended_during_sync",
      command: "echo fast",
    });
    tasks.observe({
      kind: "shell",
      id: "sh_ended_during_sync",
      sessionID: "ses_main",
      status: "completed",
      time: { started: 200, completed: 250 },
      shellID: "sh_ended_during_sync",
      command: "echo fast",
    });
    tasks.observe({
      kind: "shell",
      id: "sh_started_during_sync",
      sessionID: "ses_main",
      status: "running",
      time: { started: 300 },
      shellID: "sh_started_during_sync",
      command: "node watch.mjs",
    });

    // Server list still includes stale sh_ended_during_sync, omits sh_started_during_sync,
    // and recovers sh_missed_sse whose SSE start was missed.
    const events = sync.finish([
      {
        kind: "shell",
        id: "sh_keep",
        sessionID: "ses_main",
        status: "running",
        time: { started: 100 },
        shellID: "sh_keep",
        command: "pnpm dev",
      },
      {
        kind: "shell",
        id: "sh_ended_during_sync",
        sessionID: "ses_main",
        status: "running",
        time: { started: 200 },
        shellID: "sh_ended_during_sync",
        command: "echo fast",
      },
      {
        kind: "shell",
        id: "sh_missed_sse",
        sessionID: "ses_main",
        status: "running",
        time: { started: 350 },
        shellID: "sh_missed_sse",
        command: "cargo watch",
      },
      {
        kind: "subagent",
        id: "sub_ignored",
        sessionID: "ses_main",
        childSessionID: "ses_child",
        agent: "explore",
        description: "Ignored",
        status: "running",
        time: { started: 250 },
      },
    ]);

    expect(tasks.getTasks().map((task) => task.taskId)).toEqual([
      "sh_keep",
      "sh_started_during_sync",
      "sh_missed_sse",
    ]);
    expect(tasks.getTasks()[0]!.stopAction!.payload.token).toBe(originalToken);
    expect(events).toEqual([
      {
        type: "background_tasks.changed",
        threadId: "thread-1",
        tasks: tasks.getTasks(),
      },
    ]);

    // A sync invalidated by reset() cannot resurrect jobs.
    const invalidatedSync = tasks.beginSync();
    expect(tasks.reset()).toEqual([
      { type: "background_tasks.changed", threadId: "thread-1", tasks: [] },
    ]);
    expect(
      invalidatedSync.finish([
        {
          kind: "shell",
          id: "sh_keep",
          sessionID: "ses_main",
          status: "running",
          time: { started: 100 },
          shellID: "sh_keep",
          command: "pnpm dev",
        },
      ]),
    ).toEqual([]);
    expect(tasks.getTasks()).toEqual([]);
  });

  it("exposes accepts() only for already-tracked jobs", () => {
    const { tasks } = makeHarness();
    const jobEvent = {
      id: "evt-1",
      created: 1,
      type: "experimental.job.updated",
      data: {
        info: {
          kind: "shell",
          id: "sh_descendant",
          sessionID: "ses_descendant",
          status: "running",
          time: { started: 100 },
          shellID: "sh_descendant",
          command: "sleep 5",
        },
      },
    } as unknown as V2Event;
    expect(tasks.accepts(jobEvent)).toBe(false);
    tasks.observe((jobEvent.data as { info: JobInfo }).info);
    expect(tasks.accepts(jobEvent)).toBe(true);
  });

  it("advertises actions based on client capabilities and live runtime", () => {
    const { tasks, setRuntime } = makeHarness();
    expect(tasks.listActions()).toEqual([
      { id: OPENCODE_BACKGROUND_TASK_STOP_ACTION_ID },
      { id: OPENCODE_BACKGROUND_TASK_OUTPUT_ACTION_ID },
    ]);

    setRuntime({
      client: createTestClient({ omitCancel: true, omitShellOutput: true }),
      sessionId: "ses_main",
      directory: "/repo",
    });
    expect(tasks.listActions()).toEqual([]);
    tasks.observe({
      kind: "shell",
      id: "sh_1",
      sessionID: "ses_main",
      status: "running",
      time: { started: 100 },
      shellID: "sh_1",
      command: "sleep 1",
    });
    expect(tasks.getTasks()[0]?.stopAction).toBeUndefined();
    expect(tasks.getTasks()[0]?.outputAction).toBeUndefined();

    setRuntime(undefined);
    expect(tasks.listActions()).toEqual([]);
  });

  it("stops a job, deduplicates concurrent requests, and confirms via SSE", async () => {
    let resolveCancel!: () => void;
    const jobCancel = vi.fn<(...args: any[]) => Promise<void>>(
      () =>
        new Promise<void>((resolve) => {
          resolveCancel = resolve;
        }),
    );
    const { tasks } = makeHarness({ client: createTestClient({ jobCancel }) });
    tasks.observe({
      kind: "shell",
      id: "sh_1",
      sessionID: "ses_main",
      status: "running",
      time: { started: 100 },
      shellID: "sh_1",
      command: "npm run dev",
    });
    const stopAction = tasks.getTasks()[0]!.stopAction!;

    const first = tasks.invoke(stopAction.id, stopAction.payload);
    const second = tasks.invoke(stopAction.id, stopAction.payload);
    expect(jobCancel).toHaveBeenCalledTimes(1);
    expect(jobCancel).toHaveBeenCalledWith(
      { id: "sh_1" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    resolveCancel();
    tasks.observe({
      kind: "shell",
      id: "sh_1",
      sessionID: "ses_main",
      status: "cancelled",
      time: { started: 100, completed: 200 },
      shellID: "sh_1",
      command: "npm run dev",
    });

    await expect(first).resolves.toEqual({});
    await expect(second).resolves.toEqual({});
  });

  it("falls back to authoritative job.list when SSE cancel is missed and rejects unconfirmed stops", async () => {
    vi.useFakeTimers();
    const jobCancel = vi.fn<(...args: any[]) => Promise<void>>(async () => undefined);
    const jobList = vi.fn<() => Promise<unknown[]>>(async () => []);
    const { tasks, emitted } = makeHarness({
      client: createTestClient({ jobCancel, jobList }),
    });
    tasks.observe({
      kind: "shell",
      id: "sh_1",
      sessionID: "ses_main",
      status: "running",
      time: { started: 100 },
      shellID: "sh_1",
      command: "sleep 10",
    });
    const stopAction = tasks.getTasks()[0]!.stopAction!;

    const stopPromise = tasks.invoke(stopAction.id, stopAction.payload);
    await vi.advanceTimersByTimeAsync(500);
    await expect(stopPromise).resolves.toEqual({});
    expect(jobList).toHaveBeenCalledWith(
      { sessionID: "ses_main", descendants: true, status: "running" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(emitted).toContainEqual({
      type: "background_tasks.changed",
      threadId: "thread-1",
      tasks: [],
    });

    // When job.list still shows the task running, fail with unconfirmed error.
    const runningJob: JobInfo = {
      kind: "shell",
      id: "sh_stubborn",
      sessionID: "ses_main",
      status: "running",
      time: { started: 300 },
      shellID: "sh_stubborn",
      command: "sleep 999",
    };
    jobList.mockResolvedValue([runningJob]);
    tasks.observe(runningJob);
    const stubbornAction = tasks.getTasks()[0]!.stopAction!;
    await Promise.all([
      expect(tasks.invoke(stubbornAction.id, stubbornAction.payload)).rejects.toThrow(
        msg("thread.backgroundTaskStopUnconfirmed"),
      ),
      vi.advanceTimersByTimeAsync(500),
    ]);
  });

  it("rejects stale tokens, unknown actions, and in-flight stops interrupted by reset()", async () => {
    const abortSignals: AbortSignal[] = [];
    const jobCancel = vi.fn<(_input: unknown, options?: { signal?: AbortSignal }) => Promise<void>>(
      (_input, options) =>
        new Promise<void>(() => {
          if (options?.signal) abortSignals.push(options.signal);
        }),
    );
    const { tasks } = makeHarness({ client: createTestClient({ jobCancel }) });
    tasks.observe({
      kind: "shell",
      id: "sh_1",
      sessionID: "ses_main",
      status: "running",
      time: { started: 100 },
      shellID: "sh_1",
      command: "sleep 10",
    });
    const stopAction = tasks.getTasks()[0]!.stopAction!;

    await expect(tasks.invoke("unknown.action", stopAction.payload)).rejects.toThrow(
      msg("thread.sessionActionUnavailable"),
    );
    await expect(
      tasks.invoke(stopAction.id, { jobId: "sh_1", token: "wrong-token" }),
    ).rejects.toThrow(msg("thread.sessionActionUnavailable"));

    const inflight = tasks.invoke(stopAction.id, stopAction.payload);
    tasks.reset();
    await expect(inflight).rejects.toThrow(msg("thread.sessionActionUnavailable"));
    expect(abortSignals[0]?.aborted).toBe(true);
  });

  it("reads bounded shell output tails, re-seeks on growth, handles surrogates, and deduplicates", async () => {
    const maxChars = BACKGROUND_TASK_OUTPUT_MAX_UTF16_LENGTH;
    const shellOutput = vi.fn<(input: { cursor?: number }) => Promise<unknown>>(
      async ({ cursor }) => {
        if (cursor === Number.MAX_SAFE_INTEGER) {
          return {
            location: { directory: "/repo" },
            data: { output: "", cursor: 0, size: 0, truncated: false },
          };
        }
        return {
          location: { directory: "/repo" },
          data: { output: "unexpected", cursor: 0, size: 0, truncated: false },
        };
      },
    );
    const { tasks } = makeHarness({ client: createTestClient({ shellOutput }) });
    tasks.observe(
      {
        kind: "shell",
        id: "sh_1",
        sessionID: "ses_main",
        status: "running",
        time: { started: 100 },
        shellID: "sh_1",
        command: "node server.js",
      },
      "/repo/pkg",
    );
    const outputAction = tasks.getTasks()[0]!.outputAction!;

    // 1. Empty shell output short-circuits after probe.
    await expect(tasks.invoke(outputAction.id, outputAction.payload)).resolves.toEqual({
      output: "",
      totalBytes: 0,
      truncated: false,
    });
    expect(shellOutput).toHaveBeenCalledTimes(1);
    expect(shellOutput).toHaveBeenCalledWith(
      {
        id: "sh_1",
        location: { directory: "/repo/pkg" },
        cursor: Number.MAX_SAFE_INTEGER,
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    // 2. Large output seeks to max(0, size - 16384), re-seeks on growth, and trims surrogate cut.
    shellOutput.mockReset();
    let tailCall = 0;
    const seenCursors: Array<number | undefined> = [];
    shellOutput.mockImplementation(async ({ cursor }) => {
      seenCursors.push(cursor);
      if (cursor === Number.MAX_SAFE_INTEGER) {
        return {
          location: { directory: "/repo/pkg" },
          data: { output: "", cursor: 20_000, size: 20_000, truncated: false },
        };
      }
      tailCall += 1;
      if (tailCall === 1) {
        return {
          location: { directory: "/repo/pkg" },
          data: { output: "stale-chunk", cursor: 85_536, size: 100_000, truncated: false },
        };
      }
      // Create a string whose slice(-maxChars) starts on a low surrogate (\uDE80).
      const leadingLowSurrogateTail = "\uD83D\uDE80" + "z".repeat(maxChars - 1);
      return {
        location: { directory: "/repo/pkg" },
        data: {
          output: leadingLowSurrogateTail,
          cursor: 100_000,
          size: 100_000,
          truncated: false,
        },
      };
    });

    const [readA, readB] = await Promise.all([
      tasks.invoke(outputAction.id, outputAction.payload),
      tasks.invoke(outputAction.id, outputAction.payload),
    ]);
    expect(seenCursors).toEqual([Number.MAX_SAFE_INTEGER, 20_000 - maxChars, 100_000 - maxChars]);
    expect(readA).toEqual({
      output: "z".repeat(maxChars - 1),
      totalBytes: 100_000,
      truncated: true,
    });
    expect(readB).toEqual(readA);
    expect(shellOutput).toHaveBeenCalledTimes(3);
  });

  it("rejects output reads for non-shell tasks, stale tokens, or mid-read removal", async () => {
    let releaseRead!: () => void;
    const shellOutput = vi.fn<() => Promise<unknown>>(
      () =>
        new Promise((resolve) => {
          releaseRead = () =>
            resolve({
              location: { directory: "/repo" },
              data: { output: "hi", cursor: 2, size: 2, truncated: false },
            });
        }),
    );
    const { tasks } = makeHarness({ client: createTestClient({ shellOutput }) });

    tasks.observe({
      kind: "codemode",
      id: "cm_1",
      sessionID: "ses_main",
      status: "running",
      time: { started: 100 },
    });
    const cmStop = tasks.getTasks()[0]!.stopAction!;
    await expect(
      tasks.invoke(OPENCODE_BACKGROUND_TASK_OUTPUT_ACTION_ID, cmStop.payload),
    ).rejects.toThrow(msg("thread.sessionActionUnavailable"));

    tasks.observe({
      kind: "shell",
      id: "sh_1",
      sessionID: "ses_main",
      status: "running",
      time: { started: 100 },
      shellID: "sh_1",
      command: "sleep 5",
    });
    const shOutputAction = tasks.getTasks()[1]!.outputAction!;
    const pending = tasks.invoke(shOutputAction.id, shOutputAction.payload);
    tasks.observe({
      kind: "shell",
      id: "sh_1",
      sessionID: "ses_main",
      status: "completed",
      time: { started: 100, completed: 200 },
      shellID: "sh_1",
      command: "sleep 5",
    });
    releaseRead?.();
    await expect(pending).rejects.toThrow(msg("thread.sessionActionUnavailable"));
  });

  it("ignores malformed job payloads in accepts(), observe(), and sync()", async () => {
    const jobList = vi.fn<() => Promise<unknown[]>>();
    const { tasks } = makeHarness({ client: createTestClient({ jobList }) });

    tasks.observe({
      kind: "shell",
      id: "sh_valid",
      sessionID: "ses_main",
      status: "running",
      time: { started: 100 },
      shellID: "sh_valid",
      command: "echo ok",
    });

    expect(
      tasks.accepts({ type: "experimental.job.updated", data: null } as unknown as V2Event),
    ).toBe(false);
    expect(
      tasks.accepts({
        type: "experimental.job.updated",
        data: { sessionID: "ses_other", info: null },
      } as unknown as V2Event),
    ).toBe(false);
    expect(tasks.observe(null)).toEqual([]);
    expect(
      tasks.observe({ kind: "shell", id: 42, sessionID: "ses_main", status: "running" }),
    ).toEqual([]);

    const sync = tasks.beginSync();
    expect(sync.finish("not-an-array")).toEqual([]);
    const validAfterMalformed = tasks.beginSync();
    validAfterMalformed.finish([
      null,
      { kind: "shell", id: 123, status: "running" },
      {
        kind: "shell",
        id: "sh_valid",
        sessionID: "ses_main",
        status: "running",
        time: { started: 100 },
        shellID: "sh_valid",
        command: "echo ok",
      },
    ]);
    expect(tasks.getTasks().map((task) => task.taskId)).toEqual(["sh_valid"]);

    // Malformed array returned from job.list during sync() does not crash or drop valid jobs.
    jobList.mockResolvedValueOnce({ bad: true } as unknown as unknown[]);
    await expect(tasks.sync()).resolves.toBeUndefined();
    expect(tasks.getTasks().map((task) => task.taskId)).toEqual(["sh_valid"]);
  });

  it("ignores stale older sync snapshots once a newer sync commits", () => {
    const { tasks } = makeHarness();
    const runningJob: JobInfo = {
      kind: "shell",
      id: "sh_1",
      sessionID: "ses_main",
      status: "running",
      time: { started: 100 },
      shellID: "sh_1",
      command: "sleep 10",
    };
    tasks.observe(runningJob);

    const sync1 = tasks.beginSync();
    const sync2 = tasks.beginSync();

    // Newer sync commits [] (task stopped, SSE missed).
    expect(sync2.finish([])).toEqual([
      { type: "background_tasks.changed", threadId: "thread-1", tasks: [] },
    ]);
    expect(tasks.getTasks()).toEqual([]);

    // Older in-flight sync finishing later must not resurrect the stopped job.
    expect(sync1.finish([runningJob])).toEqual([]);
    expect(tasks.getTasks()).toEqual([]);
  });

  it("settles synchronous cancellation inside job.cancel even if the RPC promise stays pending", async () => {
    let observedTask!: OpenCodeBackgroundTasks;
    const jobCancel = vi.fn<() => Promise<void>>(() => {
      observedTask.observe({
        kind: "shell",
        id: "sh_sync",
        sessionID: "ses_main",
        status: "cancelled",
        time: { started: 100, completed: 200 },
        shellID: "sh_sync",
        command: "sleep 10",
      });
      return new Promise<void>(() => {});
    });
    const { tasks } = makeHarness({ client: createTestClient({ jobCancel }) });
    observedTask = tasks;

    tasks.observe({
      kind: "shell",
      id: "sh_sync",
      sessionID: "ses_main",
      status: "running",
      time: { started: 100 },
      shellID: "sh_sync",
      command: "sleep 10",
    });
    const stopAction = tasks.getTasks()[0]!.stopAction!;

    await expect(tasks.invoke(stopAction.id, stopAction.payload)).resolves.toEqual({});
    expect(tasks.getTasks()).toEqual([]);
  });

  it("rotates tokens, clears labels, and fails pending actions when a job ID is reused by a new run", async () => {
    let readSignal: AbortSignal | undefined;
    const jobCancel = vi.fn<() => Promise<void>>(() => new Promise<void>(() => {}));
    const shellOutput = vi.fn<
      (_input: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>
    >(
      (_input, options) =>
        new Promise(() => {
          readSignal = options?.signal;
        }),
    );
    const { tasks } = makeHarness({ client: createTestClient({ jobCancel, shellOutput }) });

    tasks.recordJobLabel("job_reused", "// Old run script");
    tasks.observe({
      kind: "shell",
      id: "job_reused",
      sessionID: "ses_main",
      status: "running",
      time: { started: 100 },
      shellID: "job_reused",
      command: "first",
    });
    const oldTask = tasks.getTasks()[0]!;
    const pendingStop = tasks.invoke(oldTask.stopAction!.id, oldTask.stopAction!.payload);
    const pendingOutput = tasks.invoke(oldTask.outputAction!.id, oldTask.outputAction!.payload);

    // Same job ID replaced by a different kind / newer run.
    tasks.observe({
      kind: "codemode",
      id: "job_reused",
      sessionID: "ses_main",
      status: "running",
      title: "Code Mode script",
      time: { started: 200 },
    });

    await expect(pendingStop).rejects.toThrow(msg("thread.sessionActionUnavailable"));
    await expect(pendingOutput).rejects.toThrow(msg("thread.sessionActionUnavailable"));
    expect(readSignal?.aborted).toBe(true);
    const replacement = tasks.getTasks()[0]!;
    expect(replacement.description).toBe("Code Mode script");
    expect(replacement.stopAction!.payload.token).not.toBe(oldTask.stopAction!.payload.token);
  });

  it("cancels pending output reads on reset(), normalizes timeouts, validates pages, and allows retry", async () => {
    vi.useFakeTimers();
    let seenSignal: AbortSignal | undefined;
    const shellOutput = vi.fn<
      (_input: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>
    >((_input, options) => {
      seenSignal = options?.signal;
      return new Promise(() => {});
    });
    const { tasks } = makeHarness({ client: createTestClient({ shellOutput }) });

    tasks.observe({
      kind: "shell",
      id: "sh_1",
      sessionID: "ses_main",
      status: "running",
      time: { started: 100 },
      shellID: "sh_1",
      command: "sleep 10",
    });
    const outputAction = tasks.getTasks()[0]!.outputAction!;

    // 1. Timeout normalizes both direct TimeoutError and ClientError(cause: TimeoutError), and releases slot.
    shellOutput.mockRejectedValueOnce(
      Object.assign(new Error("timed out"), { name: "TimeoutError" }),
    );
    await expect(tasks.invoke(outputAction.id, outputAction.payload)).rejects.toThrow(
      msg("thread.sessionActionFailed"),
    );

    const wrappedCause = Object.assign(new Error("signal timed out"), { name: "TimeoutError" });
    shellOutput.mockRejectedValueOnce(new Error("Transport", { cause: wrappedCause }));
    await expect(tasks.invoke(outputAction.id, outputAction.payload)).rejects.toThrow(
      msg("thread.sessionActionFailed"),
    );

    // 2. Malformed shell.output shapes are rejected cleanly.
    for (const badReply of [
      null,
      { data: null },
      { data: [] },
      { data: { output: 123, size: 0, cursor: 0, truncated: false } },
      { data: { output: "", size: -1, cursor: 0, truncated: false } },
      { data: { output: "", size: 1.5, cursor: 0, truncated: false } },
      { data: { output: "", size: 0, cursor: -1, truncated: false } },
      { data: { output: "", size: 0, cursor: 0, truncated: "no" } },
    ]) {
      shellOutput.mockResolvedValueOnce(badReply);
      await expect(tasks.invoke(outputAction.id, outputAction.payload)).rejects.toThrow(
        msg("thread.sessionActionFailed"),
      );
    }

    // 3. After errors, retrying succeeds when valid data arrives.
    shellOutput.mockResolvedValueOnce({
      location: { directory: "/repo" },
      data: { output: "", cursor: 0, size: 0, truncated: false },
    });
    await expect(tasks.invoke(outputAction.id, outputAction.payload)).resolves.toEqual({
      output: "",
      totalBytes: 0,
      truncated: false,
    });

    // 4. reset() cancels an in-flight output read and aborts its signal.
    const inflight = tasks.invoke(outputAction.id, outputAction.payload);
    tasks.reset();
    await expect(inflight).rejects.toThrow(msg("thread.sessionActionUnavailable"));
    expect(seenSignal?.aborted).toBe(true);
  });
});
