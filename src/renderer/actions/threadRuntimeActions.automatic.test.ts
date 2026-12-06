import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, SendThreadInputPayload, Thread } from "@/shared/contracts";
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
  captureFileCheckpoint: vi.fn<(input: unknown) => Promise<void>>(),
}));

vi.mock("@/renderer/state/appStore", () => ({
  useAppStore: { getState: () => mocks.appState },
}));
vi.mock("@/renderer/bridge", () => ({
  readBridge: () => mocks.bridge,
}));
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

function paintedUserMessage(): { payload: Record<string, unknown> } {
  const call = mocks.appState.applyRuntimeEvent.mock.calls.find(
    ([, event]) =>
      (event as { type?: string; itemType?: string }).type === "item.started" &&
      (event as { itemType?: string }).itemType === "user_message",
  );
  return call?.[1] as { payload: Record<string, unknown> };
}

afterEach(() => confirmPendingThreadInput(createThread().id));

describe("automatic prompts sent on the user's behalf", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.bridge.sendThreadInput.mockResolvedValue(undefined);
    mocks.performInitialThreadLaunch.mockResolvedValue(undefined);
    mocks.appState.threads = [];
    mocks.appState.projects = [project];
  });

  it("paints the optimistic message as automatic and sends the mark with the input", async () => {
    const transport = { sendThreadInput: vi.fn<() => Promise<void>>().mockResolvedValue() };

    await performThreadInputSubmit({
      thread: createThread(),
      prompt: "Continue where you left off.",
      automaticPrompt: true,
      transport,
    });

    expect(paintedUserMessage().payload).toMatchObject({ automatic: true });
    expect(transport.sendThreadInput).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        prompt: "Continue where you left off.",
        automaticPrompt: true,
        userMessageItemId: expect.stringMatching(/^user-/),
      }),
    );
  });

  it("adds no field for a typed prompt", async () => {
    const transport = { sendThreadInput: vi.fn<() => Promise<void>>().mockResolvedValue() };

    await performThreadInputSubmit({
      thread: createThread(),
      prompt: "carry on",
      transport,
    });

    expect(paintedUserMessage().payload).not.toHaveProperty("automatic");
    expect(transport.sendThreadInput.mock.calls[0]).toEqual([
      expect.not.objectContaining({ automaticPrompt: expect.anything() }),
    ]);
  });

  it("keeps the mark when the session is gone and the prompt resumes through a launch", async () => {
    const resumeLaunch = vi.fn<(args: unknown) => Promise<void>>().mockResolvedValue(undefined);

    await performThreadInputSubmit({
      thread: createThread(),
      prompt: "Continue where you left off.",
      automaticPrompt: true,
      transport: {
        sendThreadInput: vi.fn<() => Promise<void>>(() =>
          Promise.reject(new Error("Unknown thread session: x")),
        ),
      },
      resumeLaunch,
    });

    expect(resumeLaunch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ automaticPrompt: true }),
    );
  });

  it("forwards the mark from submitThreadInput through the bridge", async () => {
    mocks.appState.threads = [createThread()];

    await submitThreadInput("thread-1", "Continue where you left off.", undefined, {
      automaticPrompt: true,
    });

    expect(mocks.bridge.sendThreadInput).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ automaticPrompt: true }),
    );
  });

  it("forwards the mark into the relaunch of a thread the host no longer runs", async () => {
    mocks.appState.threads = [createThread()];
    mocks.bridge.sendThreadInput.mockRejectedValueOnce(new Error("Unknown thread session: x"));

    await submitThreadInput("thread-1", "Continue where you left off.", undefined, {
      automaticPrompt: true,
    });

    expect(mocks.performInitialThreadLaunch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        prompt: "Continue where you left off.",
        automaticPrompt: true,
        userMessageItemId: expect.stringMatching(/^user-/),
      }),
    );
  });
});
