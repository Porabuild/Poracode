import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, PromptSegment, SendThreadInputPayload, Thread } from "@/shared/contracts";
import { RemoteClientError } from "@/shared/remote/clientErrors";
import { confirmPendingThreadInput } from "@/renderer/state/pendingThreadInput";

const mocks = vi.hoisted(() => ({
  appState: {
    threads: [] as Thread[],
    projects: [] as Project[],
    applyRuntimeEvent: vi.fn<(threadId: string, event: unknown) => void>(),
    markThreadConfigSubmitted: vi.fn<(threadId: string, config: unknown) => void>(),
    finishThreadConfigSubmission: vi.fn<(...args: unknown[]) => void>(),
    updateThreadRuntime: vi.fn<(threadId: string, input: { status: string }) => void>(),
    touchThread: vi.fn<(threadId: string) => void>(),
    beginThreadConnecting: vi.fn<(threadId: string) => string>(() => "resume-token"),
    finishThreadConnecting: vi.fn<(threadId: string, token: string) => void>(),
  },
  bridge: {
    sendThreadInput: vi.fn<(payload: SendThreadInputPayload) => Promise<void>>(),
  },
  performInitialThreadLaunch: vi.fn<(input: unknown) => Promise<void>>(),
  remoteOwner: vi.fn<(entity: unknown) => { desktopId: string } | undefined>(() => undefined),
  captureFileCheckpoint: vi.fn<(input: unknown) => Promise<void>>(),
}));

vi.mock("@/renderer/state/appStore", () => ({
  useAppStore: { getState: () => mocks.appState },
}));
vi.mock("@/renderer/bridge", () => ({
  readBridge: () => mocks.bridge,
}));
vi.mock("@/renderer/state/remoteProjection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/state/remoteProjection")>();
  return {
    ...actual,
    remoteOwner: mocks.remoteOwner,
  };
});
vi.mock("@/renderer/state/fileCheckpointActions", () => ({
  captureFileCheckpoint: mocks.captureFileCheckpoint,
}));
vi.mock("@/renderer/analytics/posthog", () => ({
  captureThreadPromptSubmitted: vi.fn<(...args: unknown[]) => void>(),
  threadProductProperties: () => ({}),
}));
vi.mock("@/renderer/analytics/productAnalytics", () => ({
  captureProductEvent: vi.fn<(...args: unknown[]) => void>(),
}));
vi.mock("./threadLaunchActions", () => ({
  performInitialThreadLaunch: mocks.performInitialThreadLaunch,
}));

import { performThreadInputSubmit, submitThreadInput } from "./threadRuntimeActions";

const project: Project = {
  id: "project-1",
  name: "Repo",
  location: { kind: "posix", path: "/repo" },
  scripts: { actions: [] },
  createdAt: "2026-01-01T00:00:00.000Z",
};

function createThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-1",
    projectId: project.id,
    title: "Thread",
    agentKind: "codex",
    config: { model: "codex/model" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: true,
    sessionRef: { providerSessionId: "ses_1", discoveredAt: "2026-01-01T00:00:00.000Z" },
    archived: false,
    done: false,
    starred: false,
    presentationMode: "gui",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as Thread;
}

const segments: PromptSegment[] = [{ kind: "text", content: "hello" }];

afterEach(() => confirmPendingThreadInput(createThread().id));

function rejectingTransport(message: string) {
  return {
    sendThreadInput: vi.fn<() => Promise<void>>(() => Promise.reject(new Error(message))),
  };
}

/** The rollback write restores the pre-submit status; the optimistic one sets "working". */
function rollbackCalls(): unknown[] {
  return mocks.appState.updateThreadRuntime.mock.calls.filter(
    ([, input]) => input.status !== "working",
  );
}

describe("performThreadInputSubmit unknown-session resume", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.bridge.sendThreadInput.mockResolvedValue(undefined);
    mocks.performInitialThreadLaunch.mockResolvedValue(undefined);
    mocks.appState.threads = [];
    mocks.appState.projects = [project];
  });

  it("resumes the thread instead of dropping the prompt when the session is gone", async () => {
    const thread = createThread();
    const resumeLaunch = vi.fn<(args: unknown) => Promise<void>>().mockResolvedValue(undefined);

    await expect(
      performThreadInputSubmit({
        thread,
        prompt: "hello",
        segments,
        transport: rejectingTransport("Unknown thread session: x"),
        resumeLaunch,
      }),
    ).resolves.toBeUndefined();

    expect(resumeLaunch).toHaveBeenCalledExactlyOnceWith({
      prompt: "hello",
      segments,
      userMessageItemId: expect.stringMatching(/^user-/),
    });
    expect(rollbackCalls()).toEqual([]);
  });

  it("resumes on the host's typed 422 unknown_thread_session RemoteClientError like the plain-error cases", async () => {
    const thread = createThread();
    const resumeLaunch = vi.fn<(args: unknown) => Promise<void>>().mockResolvedValue(undefined);
    // The real HTTP-path shape: the host answers the supervisor's typed
    // missing-session refusal with a definite 422 that preserves the refusal
    // message. The exact-ref resume fires exactly once and the failed send is
    // never repeated.
    const transport = {
      sendThreadInput: vi.fn<() => Promise<void>>(() =>
        Promise.reject(
          new RemoteClientError("Unknown thread session: thread-1", 422, "unknown_thread_session"),
        ),
      ),
    };

    await expect(
      performThreadInputSubmit({
        thread,
        prompt: "hello",
        segments,
        transport,
        resumeLaunch,
      }),
    ).resolves.toBeUndefined();

    expect(resumeLaunch).toHaveBeenCalledExactlyOnceWith({
      prompt: "hello",
      segments,
      userMessageItemId: expect.stringMatching(/^user-/),
    });
    expect(transport.sendThreadInput).toHaveBeenCalledTimes(1);
    expect(rollbackCalls()).toEqual([]);
  });

  it("rolls back and rejects when the resume launch itself fails", async () => {
    const thread = createThread();

    await expect(
      performThreadInputSubmit({
        thread,
        prompt: "hello",
        transport: rejectingTransport("Unknown thread session: x"),
        resumeLaunch: () => Promise.reject(new Error("relaunch failed")),
      }),
    ).rejects.toThrow("relaunch failed");

    expect(rollbackCalls()).toHaveLength(1);
  });

  it("shows bounded connecting state while resuming an inactive GUI input", async () => {
    const thread = createThread({ status: "inactive" });
    let finish: () => void = () => {};
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const resumeLaunch = vi.fn<(args: unknown) => Promise<void>>(() => pending);
    const result = performThreadInputSubmit({
      thread,
      prompt: "hello",
      segments,
      transport: rejectingTransport("Unknown thread session: x"),
      resumeLaunch,
    });
    await vi.waitFor(() => expect(resumeLaunch).toHaveBeenCalledOnce());
    expect(mocks.appState.beginThreadConnecting).toHaveBeenCalledExactlyOnceWith(thread.id);
    expect(mocks.appState.finishThreadConnecting).not.toHaveBeenCalled();
    finish();
    await result;
    expect(mocks.appState.finishThreadConnecting).toHaveBeenCalledExactlyOnceWith(
      thread.id,
      "resume-token",
    );
    expect(rollbackCalls()).toEqual([]);
    expect(
      mocks.appState.applyRuntimeEvent.mock.calls.filter(
        ([, event]) => (event as { itemType?: string }).itemType === "user_message",
      ),
    ).toHaveLength(1);
  });

  it("leaves a failed inactive recovery in error with its resume identity intact", async () => {
    const thread = createThread({ status: "inactive" });
    await expect(
      performThreadInputSubmit({
        thread,
        prompt: "hello",
        segments,
        transport: rejectingTransport("Unknown thread session: x"),
        resumeLaunch: async () => {
          throw new Error("resume failed");
        },
      }),
    ).rejects.toThrow("resume failed");
    expect(mocks.appState.updateThreadRuntime).toHaveBeenLastCalledWith(
      thread.id,
      expect.objectContaining({
        status: "error",
        attention: "error",
        sessionRef: thread.sessionRef,
        forceCloseActiveTurn: true,
      }),
    );
    expect(mocks.appState.finishThreadConnecting).toHaveBeenCalledExactlyOnceWith(
      thread.id,
      "resume-token",
    );
  });

  it("rolls back and rejects for any other transport error", async () => {
    const thread = createThread();
    const resumeLaunch = vi.fn<(args: unknown) => Promise<void>>().mockResolvedValue(undefined);

    await expect(
      performThreadInputSubmit({
        thread,
        prompt: "hello",
        transport: rejectingTransport("boom"),
        resumeLaunch,
      }),
    ).rejects.toThrow("boom");

    expect(resumeLaunch).not.toHaveBeenCalled();
    expect(rollbackCalls()).toHaveLength(1);
  });

  it("sends an ordinary next turn after a live structured turn error without relaunching", async () => {
    const thread = createThread({ status: "error", attention: "error" });
    const resumeLaunch = vi.fn<(args: unknown) => Promise<void>>().mockResolvedValue(undefined);
    await performThreadInputSubmit({
      thread,
      prompt: "next turn",
      segments,
      transport: mocks.bridge,
      resumeLaunch,
    });
    expect(mocks.bridge.sendThreadInput).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        threadId: thread.id,
        prompt: "next turn",
        userMessageItemId: expect.stringMatching(/^user-/),
      }),
    );
    expect(resumeLaunch).not.toHaveBeenCalled();
    expect(mocks.appState.beginThreadConnecting).not.toHaveBeenCalled();
    expect(rollbackCalls()).toEqual([]);
  });

  it("keeps the old failure behavior without a resume hook or a resumable thread", async () => {
    const thread = createThread();
    await expect(
      performThreadInputSubmit({
        thread,
        prompt: "hello",
        transport: rejectingTransport("Unknown thread session: x"),
      }),
    ).rejects.toThrow("Unknown thread session: x");
    expect(rollbackCalls()).toHaveLength(1);

    vi.clearAllMocks();
    const resumeLaunch = vi.fn<(args: unknown) => Promise<void>>().mockResolvedValue(undefined);
    await expect(
      performThreadInputSubmit({
        thread: createThread({ canResumeWithConfig: false, sessionRef: undefined }),
        prompt: "hello",
        transport: rejectingTransport("Unknown thread session: x"),
        resumeLaunch,
      }),
    ).rejects.toThrow("Unknown thread session: x");
    expect(resumeLaunch).not.toHaveBeenCalled();
    expect(rollbackCalls()).toHaveLength(1);
  });
});

describe("submitThreadInput resume wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.remoteOwner.mockReturnValue(undefined);
    mocks.performInitialThreadLaunch.mockResolvedValue(undefined);
    mocks.appState.projects = [project];
    mocks.appState.threads = [createThread()];
  });

  it("paints and sends an attachment-only message", async () => {
    const thread = createThread();
    const attachmentOnly: PromptSegment[] = [{ kind: "attachment", path: "/tmp/shot.png" }];

    await expect(
      performThreadInputSubmit({
        thread,
        prompt: "",
        segments: attachmentOnly,
        transport: mocks.bridge,
      }),
    ).resolves.toBeUndefined();

    // The screenshot shows in the chat right away, like typed text would.
    expect(mocks.appState.applyRuntimeEvent).toHaveBeenCalledWith(
      "thread-1",
      expect.objectContaining({ type: "item.started", itemType: "user_message" }),
    );
    expect(mocks.bridge.sendThreadInput).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: "", segments: attachmentOnly }),
    );
  });

  it.each([
    ["managed", undefined],
    ["paired", { desktopId: "desktop-1" }],
  ])("captures a file checkpoint for a %s host's thread", async (_host, owner) => {
    mocks.remoteOwner.mockReturnValue(owner);

    await submitThreadInput("thread-1", "hello", segments);

    expect(mocks.captureFileCheckpoint).toHaveBeenCalledExactlyOnceWith({
      threadId: "thread-1",
      checkpointItemId: expect.stringMatching(/^user-/),
      projectLocation: { kind: "posix", path: "/repo" },
    });
  });

  it("relaunches with the freshest thread snapshot and the optimistic item id", async () => {
    mocks.bridge.sendThreadInput.mockRejectedValueOnce(
      new Error("Unknown thread session: thread-1"),
    );
    // The store snapshot moved on since the submit started; the relaunch must
    // carry the newly discovered session ref, not the stale one.
    mocks.appState.threads = [
      createThread({
        sessionRef: { providerSessionId: "ses_2", discoveredAt: "2026-01-02T00:00:00.000Z" },
      }),
    ];

    await expect(submitThreadInput("thread-1", "hello", segments)).resolves.toBeUndefined();

    expect(mocks.performInitialThreadLaunch).toHaveBeenCalledExactlyOnceWith({
      thread: expect.objectContaining({
        sessionRef: expect.objectContaining({ providerSessionId: "ses_2" }),
      }),
      projectLocation: { kind: "posix", path: "/repo" },
      prompt: "hello",
      segments,
      userMessageItemId: expect.stringMatching(/^user-/),
      initialSize: { cols: 120, rows: 30 },
    });
    expect(rollbackCalls()).toEqual([]);
  });

  it("sends client context with the input but paints only the user's text", async () => {
    const clientContext = {
      browserFocus: { activeTab: { tabId: 4, title: "Page", url: "https://p.test/" } },
    };
    await submitThreadInput("thread-1", "hello", segments, { clientContext });

    expect(mocks.bridge.sendThreadInput).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: "hello", segments, clientContext }),
    );
    const painted = mocks.appState.applyRuntimeEvent.mock.calls.find(
      ([, event]) => (event as { itemType?: string }).itemType === "user_message",
    )?.[1];
    expect(painted).toMatchObject({ payload: { content: [{ kind: "text", text: "hello" }] } });
    expect(JSON.stringify(painted)).not.toContain("p.test");
  });

  it("relaunches a gone session with the context the user sent", async () => {
    mocks.bridge.sendThreadInput.mockRejectedValueOnce(
      new Error("Unknown thread session: thread-1"),
    );
    const clientContext = { browserFocus: {} };
    await submitThreadInput("thread-1", "hello", segments, { clientContext });
    expect(mocks.performInitialThreadLaunch).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: "hello", clientContext }),
    );
  });

  it("does not relaunch a thread that disappeared between send and resume", async () => {
    mocks.bridge.sendThreadInput.mockRejectedValueOnce(
      new Error("Unknown thread session: thread-1"),
    );
    mocks.appState.threads = [];

    await expect(submitThreadInput("thread-1", "hello", segments)).rejects.toThrow(
      "Thread not found.",
    );

    expect(mocks.performInitialThreadLaunch).not.toHaveBeenCalled();
  });
});
