import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { RemoteClientError } from "@/shared/remote/client";
import { encodePortableCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import { makeThreadTitle } from "@/shared/threadTitle";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

const mocks = vi.hoisted(() => {
  const appState = {
    updateProjectDraftConfig: vi.fn<(projectId: string, config: unknown) => void>(),
    view: { kind: "home" } as { kind: string; panes?: string[]; activeGroupId?: string },
    projects: [] as Project[],
    threads: [] as Thread[],
    provisioningWorktreeThreadIds: {} as Record<string, true>,
    finishWorktreeProvisioning: vi.fn<(threadId: string) => void>(),
    createThread: vi.fn<(input: unknown) => Thread>(),
    queueThreadLaunch:
      vi.fn<
        (threadId: string, prompt: string, segments?: unknown[], userMessageItemId?: string) => void
      >(),
    setThreadWorktree:
      vi.fn<
        (
          threadId: string,
          worktreePath: string,
          worktreeBranch?: string,
          options?: { preserveProvisioning?: boolean },
        ) => void
      >(),
    applyRuntimeEvent: vi.fn<(threadId: string, event: unknown) => void>(),
    requestChatScrollToPrompt: vi.fn<(threadId: string) => void>(),
    markThreadConfigSubmitted: vi.fn<(threadId: string, config: unknown) => void>(),
    finishThreadConfigSubmission: vi.fn<(...args: unknown[]) => void>(),
    updateThreadRuntime: vi.fn<(threadId: string, input: unknown) => void>(),
    setThreadMcpLaunchCustomServerNames:
      vi.fn<(threadId: string, names: readonly string[]) => void>(),
  };
  const remoteClient = {
    startThread: vi.fn<(input: unknown) => Promise<{ threadId: string }>>(),
  };
  const remoteState = {
    servers: [] as Array<{
      desktopId: string;
      hostMode?: "desktop" | "helper";
      transport?: { kind: "direct" } | { kind: "ssh" };
    }>,
    runtime: {} as Record<string, { status: string }>,
    sendThreadCommand: vi.fn<(desktopId: string, command: unknown) => Promise<void>>(),
    runProjectCommand: vi.fn<(desktopId: string, command: unknown) => Promise<void>>(),
    scheduleServerRefresh: vi.fn<(desktopId: string) => void>(),
    withClient:
      vi.fn<
        (
          desktopId: string,
          invoke: (client: typeof remoteClient) => Promise<unknown>,
        ) => Promise<unknown>
      >(),
  };
  const bridge = {
    startThread: vi.fn<(input: unknown) => Promise<{ threadId: string }>>(),
    ensureThreadRunning: vi.fn<(input: unknown) => Promise<{ threadId: string }>>(),
  };
  return {
    managedHost: null as null | ((entity: { id: string }) => unknown),
    bridgeClient: null as object | null,
    managedStart:
      vi.fn<(input: unknown, options?: { commandId?: string }) => Promise<{ threadId: string }>>(),
    materializeSnapshot: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(),
    materializeDraft: null as null | ((...args: unknown[]) => Promise<unknown[]>),
    pushRecentModel: vi.fn<(...args: unknown[]) => void>(),
    appState,
    remoteState,
    remoteClient,
    bridge,
    activeWorkspaceId: "ws-work" as string | null,
    createWorktree:
      vi.fn<
        (
          project: Project,
          input: unknown,
        ) => Promise<{ path: string; changesTransferred?: boolean }>
      >(),
    primeWorktreeGitState: vi.fn<(project: Project, path: string) => Promise<void>>(),
    runWorktreeSetupScript:
      vi.fn<(project: Project, path: string, script: string) => Promise<void>>(),
    performWorktreeRemoval:
      vi.fn<(project: Project, path: string, branch?: string) => Promise<boolean>>(),
    refreshGitProject: vi.fn<(project: unknown, reason: string, scope: string) => Promise<void>>(),
    generateTitleAsync: vi.fn<(...args: unknown[]) => void>(),
    notifyThreadCommandOutcomeUncertain: vi.fn<() => void>(),
    reconcileThreadCommandOutcome: vi.fn<(thread: Thread) => Promise<boolean>>(async () => true),
  };
});

vi.mock("@/renderer/browser/remoteBridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/browser/remoteBridge")>();
  return {
    ...actual,
    getRemoteBridgeClient: () =>
      mocks.bridgeClient as ReturnType<typeof actual.getRemoteBridgeClient>,
  };
});

vi.mock("@/renderer/state/entityHost", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/state/entityHost")>();
  return {
    ...actual,
    entityHost: (entity: { id: string }) =>
      mocks.managedHost ? mocks.managedHost(entity) : actual.entityHost(entity as never),
  };
});

vi.mock("./clientDraftSubmission", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./clientDraftSubmission")>();
  return {
    ...actual,
    materializeDraftSegments: (...args: Parameters<typeof actual.materializeDraftSegments>) =>
      args[4]?.forceSnapshot
        ? mocks.materializeSnapshot(...args)
        : mocks.materializeDraft
          ? mocks.materializeDraft(...args)
          : actual.materializeDraftSegments(...args),
  };
});

vi.mock("@/renderer/state/appStore", () => ({
  useAppStore: {
    getState: () => mocks.appState,
    subscribe: () => () => {},
  },
}));

vi.mock("@/renderer/state/remoteServersStore", () => ({
  useRemoteServersStore: {
    getState: () => mocks.remoteState,
  },
}));

vi.mock("@/renderer/state/agentStatusesStore", () => ({
  useAgentStatusesStore: {
    getState: () => ({ agentStatuses: [], wslAgentStatuses: [] }),
  },
}));

vi.mock("@/renderer/state/experimentStore", () => ({
  findExperimentByGroupId: () => undefined,
  findExperimentByThreadId: () => undefined,
}));

vi.mock("@/renderer/state/gitRefresh", () => ({
  refreshGitProject: mocks.refreshGitProject,
}));

vi.mock("@/renderer/state/fileCheckpointActions", () => ({
  captureFileCheckpoint: vi.fn<(input: unknown) => Promise<void>>(),
}));

vi.mock("@/renderer/state/sharedSettingsStore", () => ({
  useSharedSettings: {
    getState: () => ({
      pushRecentModel: mocks.pushRecentModel,
      mcpServers: [],
      disabledBuiltInMcpServers: {},
      disabledBuiltInMcpTools: {},
    }),
  },
}));

vi.mock("@/renderer/state/workspaceStore", () => ({
  getActiveWorkspaceId: () => mocks.activeWorkspaceId,
}));

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => mocks.bridge,
}));

vi.mock("@/renderer/analytics/posthog", () => ({
  captureThreadPromptSubmitted: vi.fn<(...args: unknown[]) => void>(),
  captureThreadStarted: vi.fn<(...args: unknown[]) => void>(),
}));

vi.mock("@/renderer/utils/titleGen", () => ({
  generateTitleAsync: mocks.generateTitleAsync,
}));

vi.mock("./worktreeLaunchActions", () => ({
  createWorktree: mocks.createWorktree,
  primeWorktreeGitState: mocks.primeWorktreeGitState,
  runWorktreeSetupScript: mocks.runWorktreeSetupScript,
}));

vi.mock("./worktreeActions", () => ({
  performWorktreeRemoval: mocks.performWorktreeRemoval,
}));

vi.mock("./threadCommandOutcomeActions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./threadCommandOutcomeActions")>();
  return {
    ...actual,
    notifyThreadCommandOutcomeUncertain: mocks.notifyThreadCommandOutcomeUncertain,
    reconcileThreadCommandOutcome: mocks.reconcileThreadCommandOutcome,
  };
});

import { performInitialThreadLaunch, startThreadFromDraft } from "./threadLaunchActions";
import { isRemoteCommandOutcomeUncertainError } from "./threadCommandOutcomeActions";
import {
  notePendingThreadLaunch,
  peekPendingThreadLaunch,
  retainPendingThreadLaunch,
  __resetThreadLaunchIntentsForTest,
} from "@/renderer/state/threadLaunchIntents";

const localProject: Project = {
  id: "local-project",
  name: "Local",
  location: { kind: "windows", path: "C:\\repo" },
  scripts: { actions: [], setupScript: "pnpm install" },
  createdAt: "2026-01-01T00:00:00.000Z",
};

const remoteProject: Project = {
  ...localProject,
  id: "remote:d1:p1",
  name: "Remote",
  location: {
    kind: "posix",
    path: "/srv/repo",
    remoteServerId: "d1",
  },
  remoteServerId: "d1",
  remoteId: "p1",
};

const remoteHomeProject: Project = {
  ...remoteProject,
  id: `remote:d1:project:${HOME_PROJECT_ID}`,
  name: "Home",
  location: { kind: "posix", path: "/Users/me", remoteServerId: "d1" },
  remoteId: HOME_PROJECT_ID,
  disabled: true,
};

describe("startThreadFromDraft host transport", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.managedHost = null;
    mocks.bridgeClient = null;
    mocks.materializeDraft = null;
    __resetThreadLaunchIntentsForTest();
    mocks.activeWorkspaceId = "ws-work";
    mocks.appState.view = { kind: "home" };
    mocks.appState.projects = [];
    mocks.appState.threads = [];
    mocks.appState.provisioningWorktreeThreadIds = {};
    mocks.appState.finishWorktreeProvisioning.mockImplementation((threadId) => {
      delete mocks.appState.provisioningWorktreeThreadIds[threadId];
    });
    mocks.appState.createThread.mockImplementation((input) => {
      const values = input as Partial<Thread> & {
        threadId?: string;
        worktreeProvisioning?: boolean;
        prompt?: string;
      };
      const thread = {
        id: values.threadId ?? "local-thread",
        projectId: values.projectId ?? localProject.id,
        agentKind: values.agentKind ?? "example",
        title: makeThreadTitle(values.prompt ?? ""),
        archived: false,
        config: values.config ?? {},
        ...(values.presentationMode ? { presentationMode: values.presentationMode } : {}),
        ...(values.remoteServerId ? { remoteServerId: values.remoteServerId } : {}),
        ...(values.remoteId ? { remoteId: values.remoteId } : {}),
      } as Thread;
      mocks.appState.threads = [thread];
      // The real createThread focuses the new thread's pane.
      mocks.appState.view = { kind: "thread", panes: [thread.id] };
      if (values.worktreeProvisioning) {
        mocks.appState.provisioningWorktreeThreadIds[thread.id] = true;
      }
      return thread;
    });
    mocks.createWorktree.mockResolvedValue({
      path: "C:\\shared-worktrees\\feature",
      changesTransferred: true,
    });
    mocks.remoteState.servers = [];
    mocks.remoteState.runtime = { d1: { status: "online" } };
    mocks.remoteState.sendThreadCommand.mockResolvedValue(undefined);
    mocks.remoteState.runProjectCommand.mockResolvedValue(undefined);
    mocks.remoteState.withClient.mockImplementation((desktopId, invoke) =>
      invoke(mocks.remoteClient),
    );
    mocks.remoteClient.startThread.mockResolvedValue({ threadId: "rt-1" });
    mocks.bridge.startThread.mockResolvedValue({ threadId: "local-thread" });
    mocks.primeWorktreeGitState.mockResolvedValue(undefined);
    mocks.runWorktreeSetupScript.mockResolvedValue(undefined);
    mocks.performWorktreeRemoval.mockResolvedValue(true);
  });

  it.each([
    "refusal",
    "uncertain",
    "replaced",
    "replaced-during-snapshot",
    "archived",
    "repeat-refusal",
  ] as const)(
    "retries an unprojected browser draft only for a current confirmed %s",
    async (outcome) => {
      mocks.bridgeClient = {};
      const mention = {
        kind: "thread" as const,
        threadId: encodePortableCrossHostThreadReference({
          sourceHostId: "mac",
          sourceThreadId: "source",
          grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
        }),
        title: "Source",
      };
      const snapshot = [{ kind: "attachment", path: "/snapshot.md", mimeType: "text/markdown" }];
      mocks.materializeSnapshot.mockReset().mockResolvedValue(snapshot);
      const refusal = new RemoteClientError("unavailable", 422, "thread_read_unavailable");
      mocks.bridge.startThread.mockReset().mockResolvedValue({ threadId: "draft-1" });
      mocks.bridge.startThread.mockImplementationOnce(async () => {
        if (outcome === "replaced") mocks.bridgeClient = {};
        if (outcome === "uncertain")
          throw new RemoteClientError("unknown", 409, "command_outcome_uncertain");
        throw refusal;
      });
      if (outcome === "repeat-refusal") mocks.bridge.startThread.mockRejectedValueOnce(refusal);
      if (outcome === "archived" || outcome === "replaced-during-snapshot") {
        mocks.materializeSnapshot.mockImplementationOnce(async () => {
          if (outcome === "archived") mocks.appState.threads[0]!.archived = true;
          else mocks.bridgeClient = {};
          return snapshot;
        });
      }
      const result = await startThreadFromDraft(localProject, {
        threadId: "draft-1",
        agentKind: "example",
        config: { model: "example" },
        prompt: "look",
        segments: [mention],
        presentationMode: "gui",
      }).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      const retried = outcome === "refusal" || outcome === "repeat-refusal";
      expect(mocks.bridge.startThread).toHaveBeenCalledTimes(retried ? 2 : 1);
      expect(mocks.materializeSnapshot).toHaveBeenCalledTimes(
        outcome === "refusal" ||
          outcome === "repeat-refusal" ||
          outcome === "archived" ||
          outcome === "replaced-during-snapshot"
          ? 1
          : 0,
      );
      const [first, second] = mocks.bridge.startThread.mock.calls;
      expect(first?.[0]).toMatchObject({ segments: [mention] });
      const retryBody = second?.[0] as
        | { threadId?: string; segments?: unknown[]; userMessageItemId?: string }
        | undefined;
      expect(retryBody?.threadId).toBe(retried ? "draft-1" : undefined);
      expect(retryBody?.segments).toEqual(retried ? snapshot : undefined);
      expect(retryBody?.userMessageItemId).toBe(
        retried ? (first![0] as { userMessageItemId: string }).userMessageItemId : undefined,
      );
      expect("value" in result ? result.value : undefined).toBe(
        outcome === "refusal" ? "accepted" : undefined,
      );
    },
  );

  it.each(["refusal", "uncertain", "available"] as const)(
    "only retries a managed draft after a confirmed %s outcome",
    async (outcome) => {
      const create = mocks.appState.createThread.getMockImplementation()!;
      mocks.appState.createThread.mockImplementation((input) => {
        const row = create(input);
        notePendingThreadLaunch(row.id, false);
        return row;
      });
      mocks.managedHost = (entity) => ({
        kind: "managed",
        hostId: entity.id,
        sharesClientWorkspaces: false,
        isCurrent: () => true,
        projectThreadRow: (id: string) => ({ threadId: id }),
        hostProjectId: (id: string) => id,
        hostThreadId: (id: string) => id,
        toHostSegments: (segments: unknown[]) => segments,
        sendThreadCommand: async () => {},
        withClient: (run: (client: unknown) => Promise<unknown>) =>
          run({ startThread: mocks.managedStart }),
      });
      const mention = {
        kind: "thread" as const,
        threadId: "remote:mac:thread:source",
        title: "Source",
      };
      const localMention = { kind: "thread" as const, threadId: "local-source", title: "Local" };
      const snapshot = [
        { kind: "attachment", path: "/snapshot.md", mimeType: "text/markdown" },
        { kind: "attachment", path: "/local.md", mimeType: "text/markdown" },
        { kind: "text", content: "@Source" },
        { kind: "text", content: "@Local" },
      ];
      mocks.materializeSnapshot.mockResolvedValue(snapshot);
      mocks.managedStart.mockReset().mockResolvedValue({ threadId: "draft-1" });
      if (outcome === "refusal")
        mocks.managedStart.mockRejectedValueOnce(
          new RemoteClientError("unavailable", 422, "thread_read_unavailable"),
        );
      if (outcome === "uncertain")
        mocks.managedStart.mockRejectedValueOnce(
          new RemoteClientError("unknown", 409, "command_outcome_uncertain"),
        );
      const launch = startThreadFromDraft(localProject, {
        threadId: "draft-1",
        agentKind: "example",
        config: { model: "example" },
        prompt: "look",
        segments: [mention, localMention],
        presentationMode: "gui",
      });
      const result = await launch.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      expect("error" in result ? (result.error as { code?: string }).code : undefined).toBe(
        outcome === "uncertain" ? "command_outcome_uncertain" : undefined,
      );
      expect("value" in result ? result.value : undefined).toBe(
        outcome === "uncertain" ? undefined : "accepted",
      );
      expect(mocks.managedStart).toHaveBeenCalledTimes(outcome === "refusal" ? 2 : 1);
      const first = mocks.managedStart.mock.calls[0]!;
      expect(first[0]).toMatchObject({ threadId: "draft-1", segments: [mention, localMention] });
      const second = mocks.managedStart.mock.calls[1];
      const secondBody = second?.[0] as
        | { threadId?: string; segments?: unknown[]; userMessageItemId?: string }
        | undefined;
      expect(secondBody?.threadId).toBe(outcome === "refusal" ? "draft-1" : undefined);
      expect(secondBody?.segments).toEqual(outcome === "refusal" ? snapshot : undefined);
      expect(secondBody?.userMessageItemId).toBe(
        outcome === "refusal"
          ? (first[0] as { userMessageItemId: string }).userMessageItemId
          : undefined,
      );
      expect(second !== undefined && second[1]?.commandId !== first[1]?.commandId).toBe(
        outcome === "refusal",
      );
      expect(mocks.materializeSnapshot).toHaveBeenCalledTimes(outcome === "refusal" ? 1 : 0);
      const starts = mocks.appState.applyRuntimeEvent.mock.calls.filter(
        ([, event]) =>
          (event as { type?: string; itemType?: string }).type === "item.started" &&
          (event as { itemType?: string }).itemType === "user_message",
      );
      expect(starts).toHaveLength(1);
    },
  );

  it("replaces a refused retained replay with the snapshot and a fresh command id", async () => {
    const originalSegments = [
      { kind: "thread" as const, threadId: "remote:mac:thread:source", title: "Source" },
      { kind: "thread" as const, threadId: "local-source", title: "Local" },
    ];
    const snapshot = [
      { kind: "attachment", path: "/source.md", mimeType: "text/markdown" },
      { kind: "attachment", path: "/local.md", mimeType: "text/markdown" },
      { kind: "text", content: "@Source" },
      { kind: "text", content: "@Local" },
    ];
    const create = mocks.appState.createThread.getMockImplementation()!;
    mocks.appState.createThread.mockImplementation((input) => {
      const row = create(input);
      retainPendingThreadLaunch(row.id, {
        isNewWorktree: false,
        commandId: "uncertain-original",
        metadataCreated: true,
        replay: {
          threadId: row.id,
          projectId: localProject.id,
          projectLocation: localProject.location,
          agentKind: "example",
          config: { model: "example" },
          prompt: "original prompt",
          segments: originalSegments,
          presentationMode: "gui",
          userMessageItemId: "user-original",
          initialSize: { cols: 80, rows: 24 },
        },
      });
      return row;
    });
    mocks.managedHost = (entity) => ({
      kind: "managed",
      hostId: entity.id,
      sharesClientWorkspaces: false,
      isCurrent: () => true,
      projectThreadRow: (id: string) => ({ threadId: id }),
      hostProjectId: (id: string) => id,
      hostThreadId: (id: string) => id,
      toHostSegments: (segments: unknown[]) => segments,
      sendThreadCommand: async () => {},
      withClient: (run: (client: unknown) => Promise<unknown>) =>
        run({ startThread: mocks.managedStart }),
    });
    mocks.materializeSnapshot.mockResolvedValue(snapshot);
    mocks.managedStart
      .mockReset()
      .mockRejectedValueOnce(new RemoteClientError("unavailable", 422, "thread_read_unavailable"))
      .mockResolvedValueOnce({ threadId: "draft-1" });
    await expect(
      startThreadFromDraft(localProject, {
        threadId: "draft-1",
        agentKind: "example",
        config: { model: "example" },
        prompt: "changed draft",
        segments: [{ kind: "thread", threadId: "other-local", title: "Other" }],
        presentationMode: "gui",
      }),
    ).resolves.toBe("accepted");
    expect(mocks.materializeSnapshot).toHaveBeenCalledExactlyOnceWith(
      localProject,
      originalSegments,
      "draft-1",
      expect.any(Function),
      { forceSnapshot: true },
    );
    expect(mocks.managedStart).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.managedStart.mock.calls;
    expect(first![0]).toMatchObject({
      prompt: "original prompt",
      segments: originalSegments,
      userMessageItemId: "user-original",
    });
    expect(first![1]?.commandId).toBe("uncertain-original");
    expect(second![0]).toMatchObject({
      prompt: "original prompt",
      segments: snapshot,
      userMessageItemId: "user-original",
    });
    expect(second![1]?.commandId).not.toBe("uncertain-original");
    const starts = mocks.appState.applyRuntimeEvent.mock.calls.filter(
      ([, event]) =>
        (event as { type?: string; itemType?: string }).type === "item.started" &&
        (event as { itemType?: string }).itemType === "user_message",
    );
    expect(starts).toHaveLength(0);
  });

  it.each([
    "refusal",
    "uncertain",
    "may-have-committed",
    "repeat-refusal",
    "replay-refusal",
  ] as const)(
    "handles a paired relay draft after %s without duplicating its prompt",
    async (outcome) => {
      const reference = encodePortableCrossHostThreadReference({
        sourceHostId: "source-host",
        sourceThreadId: "source-thread",
        grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
      });
      const foreign = { kind: "thread" as const, threadId: reference, title: "Foreign" };
      const local = { kind: "thread" as const, threadId: "remote:d1:thread:local", title: "Local" };
      const snapshot = [{ kind: "attachment", path: "/snapshot.md", mimeType: "text/markdown" }];
      const create = mocks.appState.createThread.getMockImplementation()!;
      mocks.appState.createThread.mockImplementation((input) => {
        const row = create(input);
        if (outcome === "replay-refusal") {
          retainPendingThreadLaunch(row.id, {
            isNewWorktree: false,
            commandId: "retained-command",
            metadataCreated: true,
            replay: {
              threadId: "draft-1",
              projectId: "p1",
              projectLocation: { kind: "posix", path: "/srv/repo" },
              agentKind: "example",
              config: { model: "example" },
              prompt: "original prompt",
              segments: [foreign, { ...local, threadId: "local" }],
              presentationMode: "gui",
              userMessageItemId: "original-message",
              initialSize: { cols: 80, rows: 24 },
            },
          });
        } else notePendingThreadLaunch(row.id, false);
        return row;
      });
      mocks.managedHost = (entity) => ({
        kind: "paired",
        hostId: entity.id.startsWith("remote:d1:thread:")
          ? entity.id.slice("remote:d1:thread:".length)
          : entity.id,
        sharesClientWorkspaces: false,
        isCurrent: () => true,
        projectThreadRow: (id: string) => ({
          threadId: `remote:d1:thread:${id}`,
          remoteServerId: "d1",
          remoteId: id,
        }),
        hostProjectId: () => "p1",
        hostThreadId: (id: string) => id.replace("remote:d1:thread:", ""),
        toHostSegments: (segments: Array<{ kind: string; threadId?: string }>) =>
          segments.map((segment) =>
            segment.kind === "thread" && segment.threadId?.startsWith("remote:d1:thread:")
              ? { ...segment, threadId: segment.threadId.slice("remote:d1:thread:".length) }
              : segment,
          ),
        sendThreadCommand: async () => {},
        withClient: (run: (client: unknown) => Promise<unknown>) =>
          run({ startThread: mocks.managedStart }),
      });
      mocks.materializeSnapshot.mockResolvedValue(snapshot);
      mocks.managedStart.mockReset().mockResolvedValue({ threadId: "draft-1" });
      const refusal = new RemoteClientError("unavailable", 422, "thread_read_unavailable");
      mocks.managedStart.mockRejectedValueOnce(
        outcome === "uncertain"
          ? new RemoteClientError("unknown", 409, "command_outcome_uncertain")
          : outcome === "may-have-committed"
            ? new RemoteClientError("unknown", 422, "thread_read_unavailable", {
                requestMayHaveCommitted: true,
              })
            : refusal,
      );
      if (outcome === "repeat-refusal") mocks.managedStart.mockRejectedValueOnce(refusal);
      const launch = startThreadFromDraft(remoteProject, {
        threadId: "draft-1",
        agentKind: "example",
        config: { model: "example" },
        prompt: "new prompt",
        segments: [foreign, local],
        presentationMode: "gui",
      });
      const result = await launch.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      const retried =
        outcome === "refusal" || outcome === "repeat-refusal" || outcome === "replay-refusal";
      expect(mocks.managedStart).toHaveBeenCalledTimes(retried ? 2 : 1);
      expect(mocks.materializeSnapshot).toHaveBeenCalledTimes(retried ? 1 : 0);
      const uncertain = outcome === "uncertain" || outcome === "may-have-committed";
      const retained = peekPendingThreadLaunch("remote:d1:thread:draft-1");
      expect(uncertain ? retained?.commandId : undefined).toBe(
        uncertain ? mocks.managedStart.mock.calls[0]?.[1]?.commandId : undefined,
      );
      expect(uncertain ? retained?.replay?.segments : undefined).toEqual(
        uncertain ? [foreign, { ...local, threadId: "local" }] : undefined,
      );
      const snapshotCall = mocks.materializeSnapshot.mock.calls[0];
      expect(snapshotCall?.slice(0, 3)).toEqual(
        retried ? [remoteProject, [foreign, local], "draft-1"] : undefined,
      );
      expect(typeof snapshotCall?.[3]).toBe(retried ? "function" : "undefined");
      expect(snapshotCall?.[4]).toEqual(retried ? { forceSnapshot: true } : undefined);
      const [first, second] = mocks.managedStart.mock.calls;
      expect(second !== undefined && second[1]?.commandId !== first![1]?.commandId).toBe(retried);
      const secondBody = second?.[0] as
        | { threadId?: string; prompt?: string; segments?: unknown[]; userMessageItemId?: string }
        | undefined;
      expect(secondBody?.threadId).toBe(retried ? "draft-1" : undefined);
      expect(secondBody?.prompt).toBe(
        retried ? (outcome === "replay-refusal" ? "original prompt" : "new prompt") : undefined,
      );
      expect(secondBody?.segments).toEqual(retried ? snapshot : undefined);
      expect(secondBody?.userMessageItemId).toBe(
        retried ? (first![0] as { userMessageItemId: string }).userMessageItemId : undefined,
      );
      expect("value" in result ? result.value : undefined).toBe(
        outcome === "refusal" || outcome === "replay-refusal" ? "accepted" : undefined,
      );
      const starts = mocks.appState.applyRuntimeEvent.mock.calls.filter(
        ([, event]) =>
          (event as { type?: string; itemType?: string }).type === "item.started" &&
          (event as { itemType?: string }).itemType === "user_message",
      );
      expect(starts).toHaveLength(outcome === "replay-refusal" ? 0 : 1);
    },
  );

  it("does not retry a refused draft archived during snapshot materialization", async () => {
    const create = mocks.appState.createThread.getMockImplementation()!;
    mocks.appState.createThread.mockImplementation((input) => {
      const row = create(input);
      notePendingThreadLaunch(row.id, false);
      return row;
    });
    mocks.managedHost = (entity) => ({
      kind: "managed",
      hostId: entity.id,
      sharesClientWorkspaces: false,
      isCurrent: () => true,
      projectThreadRow: (id: string) => ({ threadId: id }),
      hostProjectId: (id: string) => id,
      hostThreadId: (id: string) => id,
      toHostSegments: (segments: unknown[]) => segments,
      sendThreadCommand: async () => {},
      withClient: (run: (client: unknown) => Promise<unknown>) =>
        run({ startThread: mocks.managedStart }),
    });
    const snapshot = deferred<unknown[]>();
    mocks.materializeSnapshot.mockReturnValue(snapshot.promise);
    mocks.managedStart
      .mockReset()
      .mockRejectedValueOnce(new RemoteClientError("unavailable", 422, "thread_read_unavailable"));
    const launch = startThreadFromDraft(localProject, {
      threadId: "draft-1",
      agentKind: "example",
      config: { model: "example" },
      prompt: "look",
      segments: [{ kind: "thread", threadId: "source", title: "Source" }],
      presentationMode: "gui",
    });
    await vi.waitFor(() => expect(mocks.materializeSnapshot).toHaveBeenCalledOnce());
    mocks.appState.threads[0]!.archived = true;
    snapshot.resolve([{ kind: "attachment", path: "/snapshot.md", mimeType: "text/markdown" }]);
    await expect(launch).rejects.toMatchObject({ code: "thread_read_unavailable" });
    expect(mocks.managedStart).toHaveBeenCalledOnce();
  });

  it("preserves caller identity for an empty first turn without generating a title from silence", async () => {
    await startThreadFromDraft(localProject, {
      threadId: "audio-thread",
      agentKind: "example",
      config: { model: "example" },
      prompt: "",
      presentationMode: "gui",
    });
    expect(mocks.appState.createThread).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "audio-thread", prompt: "" }),
    );
    expect(mocks.bridge.startThread).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "audio-thread", prompt: "" }),
    );
    expect(mocks.generateTitleAsync).not.toHaveBeenCalled();
  });

  it("remembers the launched crew for the next draft and recent picker entries", async () => {
    const crew = {
      version: 1 as const,
      crewId: "ship",
      name: "Ship crew",
      policy: "crew-only" as const,
      roles: [
        { id: "builder", label: "Builder", selection: { agentKind: "example", model: "helper" } },
      ],
    };
    await startThreadFromDraft(localProject, {
      agentKind: "example",
      config: { model: "lead", crew },
      prompt: "hello",
      presentationMode: "gui",
    });
    expect(mocks.appState.updateProjectDraftConfig).toHaveBeenCalledWith(
      localProject.id,
      expect.objectContaining({ crew }),
    );
    expect(mocks.pushRecentModel).toHaveBeenCalledWith(
      "example",
      "lead",
      "gui",
      undefined,
      undefined,
      "ship",
    );
  });

  it("opens a local thread before its new worktree finishes provisioning", async () => {
    let resolveWorktree!: (result: { path: string; changesTransferred?: boolean }) => void;
    mocks.createWorktree.mockReturnValue(
      new Promise((resolve) => {
        resolveWorktree = resolve;
      }),
    );

    const launch = startThreadFromDraft(
      localProject,
      {
        agentKind: "codex",
        config: { model: "gpt-5.6" },
        prompt: "build it",
        presentationMode: "gui",
        worktreeBranch: "feature",
        worktreeIsNewBranch: true,
      },
      { replacePaneId: "draft:local-project" },
    );

    expect(mocks.appState.createThread).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: localProject.id,
        worktreeBranch: "feature",
        worktreeProvisioning: true,
        replacePaneId: "draft:local-project",
      }),
    );
    expect(mocks.appState.createThread.mock.calls[0]?.[0]).not.toHaveProperty("worktreePath");
    expect(mocks.appState.setThreadWorktree).not.toHaveBeenCalled();
    expect(mocks.appState.queueThreadLaunch).not.toHaveBeenCalled();
    expect(mocks.appState.applyRuntimeEvent).toHaveBeenCalledTimes(2);
    const optimisticStartCall = mocks.appState.applyRuntimeEvent.mock.calls[0];
    if (!optimisticStartCall) throw new Error("Expected an optimistic user message event");
    const optimisticItemId = (optimisticStartCall[1] as { itemId?: string }).itemId;
    expect(optimisticItemId).toEqual(expect.stringMatching(/^user-/));
    expect(mocks.appState.applyRuntimeEvent).toHaveBeenNthCalledWith(
      1,
      "local-thread",
      expect.objectContaining({
        type: "item.started",
        itemId: optimisticItemId,
        itemType: "user_message",
        payload: { content: [{ kind: "text", text: "build it" }], model: "gpt-5.6" },
      }),
    );
    expect(mocks.appState.updateThreadRuntime).not.toHaveBeenCalled();

    resolveWorktree({
      path: "C:\\shared-worktrees\\feature",
      changesTransferred: true,
    });
    await launch;

    expect(mocks.createWorktree).toHaveBeenCalledWith(localProject, {
      branch: "feature",
      createBranch: true,
      keepChangesInSource: false,
      transferUncommitted: false,
    });
    expect(mocks.appState.setThreadWorktree).toHaveBeenCalledWith(
      "local-thread",
      "C:\\shared-worktrees\\feature",
      "feature",
      { preserveProvisioning: true },
    );
    expect(mocks.appState.queueThreadLaunch).not.toHaveBeenCalled();
    expect(mocks.bridge.startThread).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "local-thread",
        prompt: "build it",
        projectLocation: { kind: "windows", path: "C:\\shared-worktrees\\feature" },
        userMessageItemId: optimisticItemId,
        initialSize: expect.objectContaining({ cols: expect.any(Number) }),
      }),
    );
    expect(mocks.primeWorktreeGitState).toHaveBeenCalledWith(
      localProject,
      "C:\\shared-worktrees\\feature",
    );
    expect(mocks.runWorktreeSetupScript).toHaveBeenCalledWith(
      localProject,
      "C:\\shared-worktrees\\feature",
      "pnpm install",
    );
  });

  it.each([false, true])(
    "defers a new worktree's full refresh without delaying launch or setup (project removed: %s)",
    async (removed) => {
      vi.useFakeTimers();
      try {
        mocks.appState.projects = [localProject];
        await startThreadFromDraft(localProject, {
          agentKind: "example",
          config: { model: "example/model" },
          prompt: "build it",
          presentationMode: "gui",
          worktreeBranch: "feature",
          worktreeIsNewBranch: true,
        });

        expect(mocks.bridge.startThread).toHaveBeenCalledTimes(1);
        expect(mocks.primeWorktreeGitState).toHaveBeenCalledTimes(1);
        expect(mocks.runWorktreeSetupScript).toHaveBeenCalledTimes(1);
        expect(mocks.refreshGitProject).not.toHaveBeenCalled();
        // Background refresh does not depend on the new pane remaining open.
        mocks.appState.view = { kind: "home" };
        if (removed) mocks.appState.projects = [];
        await vi.advanceTimersByTimeAsync(250);
        expect(mocks.refreshGitProject.mock.calls).toEqual(
          removed ? [] : [[localProject, "manual", "full"]],
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("refreshes an existing worktree immediately after launch", async () => {
    await startThreadFromDraft(localProject, {
      agentKind: "example",
      config: { model: "example/model" },
      prompt: "build it",
      presentationMode: "gui",
      existingWorktreePath: "C:\\shared-worktrees\\existing",
    });

    expect(mocks.refreshGitProject).toHaveBeenCalledExactlyOnceWith(
      { id: localProject.id, location: localProject.location },
      "manual",
      "full",
    );
    expect(mocks.runWorktreeSetupScript).not.toHaveBeenCalled();
  });

  it("starts title generation while the worktree is still provisioning", async () => {
    const worktree = deferred<{ path: string }>();
    const started = deferred<{ threadId: string }>();
    mocks.createWorktree.mockReturnValue(worktree.promise);
    mocks.bridge.startThread.mockReturnValue(started.promise);

    const launch = startThreadFromDraft(localProject, {
      agentKind: "example",
      config: { model: "example/model" },
      prompt: "build it",
      presentationMode: "gui",
      worktreeBranch: "feature",
      worktreeIsNewBranch: true,
    });

    expect(mocks.appState.createThread).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(mocks.createWorktree).toHaveBeenCalledTimes(1));
    expect(mocks.generateTitleAsync).toHaveBeenCalledTimes(1);
    expect(mocks.bridge.startThread).not.toHaveBeenCalled();

    worktree.resolve({ path: "C:\\shared-worktrees\\feature" });
    await vi.waitFor(() => expect(mocks.bridge.startThread).toHaveBeenCalledTimes(1));
    expect(mocks.generateTitleAsync).toHaveBeenCalledTimes(1);

    started.resolve({ threadId: "local-thread" });
    await launch;
    expect(mocks.generateTitleAsync).toHaveBeenCalledExactlyOnceWith(
      "local-thread",
      localProject.location,
      [],
      "build it",
      "build it",
    );
  });

  it("launches inline when the thread's pane was closed during worktree provisioning", async () => {
    let resolveWorktree!: (result: { path: string; changesTransferred?: boolean }) => void;
    mocks.createWorktree.mockReturnValue(
      new Promise((resolve) => {
        resolveWorktree = resolve;
      }),
    );

    const launch = startThreadFromDraft(localProject, {
      agentKind: "codex",
      config: { model: "gpt-5.6" },
      prompt: "build it",
      presentationMode: "gui",
      worktreeBranch: "feature",
      worktreeIsNewBranch: true,
    });
    const optimisticStartCall = mocks.appState.applyRuntimeEvent.mock.calls[0];
    if (!optimisticStartCall) throw new Error("Expected an optimistic user message event");
    const optimisticItemId = (optimisticStartCall[1] as { itemId?: string }).itemId;

    // The user switched to another thread while the worktree was provisioning,
    // so no mounted ThreadView will ever consume a queued launch.
    mocks.appState.view = { kind: "thread", panes: ["another-thread"] };
    resolveWorktree({ path: "C:\\shared-worktrees\\feature" });
    await launch;

    expect(mocks.appState.queueThreadLaunch).not.toHaveBeenCalled();
    expect(mocks.bridge.startThread).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "local-thread",
        prompt: "build it",
        projectLocation: { kind: "windows", path: "C:\\shared-worktrees\\feature" },
        userMessageItemId: optimisticItemId,
        initialSize: expect.objectContaining({ cols: expect.any(Number) }),
      }),
    );
    expect(mocks.runWorktreeSetupScript).toHaveBeenCalledWith(
      localProject,
      "C:\\shared-worktrees\\feature",
      "pnpm install",
    );
  });

  it("marks the thread failed when the inline launch cannot start", async () => {
    mocks.bridge.startThread.mockRejectedValue(new Error("spawn failed"));
    let resolveWorktree!: (result: { path: string; changesTransferred?: boolean }) => void;
    mocks.createWorktree.mockReturnValue(
      new Promise((resolve) => {
        resolveWorktree = resolve;
      }),
    );

    const launch = startThreadFromDraft(localProject, {
      agentKind: "codex",
      config: { model: "gpt-5.6" },
      prompt: "build it",
      presentationMode: "gui",
      worktreeBranch: "feature",
      worktreeIsNewBranch: true,
    });
    mocks.appState.view = { kind: "thread", panes: ["another-thread"] };
    resolveWorktree({ path: "C:\\shared-worktrees\\feature" });
    await expect(launch).rejects.toThrow("spawn failed");

    expect(mocks.appState.queueThreadLaunch).not.toHaveBeenCalled();
    expect(mocks.appState.applyRuntimeEvent).toHaveBeenCalledWith("local-thread", {
      type: "error",
      threadId: "local-thread",
      message: "spawn failed",
    });
    expect(mocks.appState.updateThreadRuntime).toHaveBeenCalledWith("local-thread", {
      status: "error",
      attention: "error",
      errorMessage: "spawn failed",
      canResumeWithConfig: false,
    });
    expect(mocks.performWorktreeRemoval).not.toHaveBeenCalled();
  });

  it("launches a local non-worktree thread inline over the bridge", async () => {
    await startThreadFromDraft(localProject, {
      agentKind: "codex",
      config: { model: "gpt-5.6" },
      prompt: "build it",
      presentationMode: "gui",
    });

    expect(mocks.appState.queueThreadLaunch).not.toHaveBeenCalled();
    expect(mocks.bridge.startThread).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "local-thread",
        prompt: "build it",
        projectLocation: localProject.location,
        initialSize: expect.objectContaining({ cols: expect.any(Number) }),
      }),
    );
  });

  describe("draft attachment upload", () => {
    const staged = [
      { kind: "attachment" as const, path: "poracode-draft-asset:a", mimeType: "image/png" },
    ];
    const draftInput = {
      threadId: "sub-1",
      clientSubmissionId: "sub-1",
      agentKind: "codex",
      config: { model: "gpt-5.6" },
      prompt: "look at this",
      presentationMode: "gui" as const,
      segments: staged,
    };

    it("opens the new thread before the attachment upload settles, then launches with the uploaded paths", async () => {
      const upload = deferred<unknown[]>();
      mocks.materializeDraft = vi.fn<(...args: unknown[]) => Promise<unknown[]>>(
        () => upload.promise,
      );

      const launch = startThreadFromDraft(localProject, draftInput);
      await vi.waitFor(() => expect(mocks.materializeDraft).toHaveBeenCalled());

      // The pane already switched and painted the prompt; nothing launched yet.
      expect(mocks.appState.createThread).toHaveBeenCalledOnce();
      expect(mocks.appState.view).toEqual({ kind: "thread", panes: ["sub-1"] });
      expect(mocks.appState.applyRuntimeEvent).toHaveBeenCalledWith(
        "sub-1",
        expect.objectContaining({ type: "item.started", itemType: "user_message" }),
      );
      expect(mocks.bridge.startThread).not.toHaveBeenCalled();
      // Same upload scope and guards the composer used before the switch.
      expect(mocks.materializeDraft).toHaveBeenCalledExactlyOnceWith(
        localProject,
        staged,
        "draft-sub-1",
        expect.any(Function),
        { deferReadThreadAvailability: true, targetThreadId: "sub-1" },
      );

      upload.resolve([{ kind: "attachment", path: "/host/a.png", mimeType: "image/png" }]);
      await expect(launch).resolves.toBe("accepted");

      expect(mocks.materializeDraft).toHaveBeenCalledTimes(1);
      const startedUserEvent = mocks.appState.applyRuntimeEvent.mock.calls.find(
        (call) =>
          call[0] === "sub-1" &&
          (call[1] as { type?: string; itemType?: string }).type === "item.started" &&
          (call[1] as { itemType?: string }).itemType === "user_message",
      )?.[1] as { itemId?: string } | undefined;
      expect(mocks.appState.applyRuntimeEvent).toHaveBeenCalledWith(
        "sub-1",
        expect.objectContaining({
          type: "item.updated",
          threadId: "sub-1",
          itemId: startedUserEvent?.itemId,
          payload: expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({ kind: "image", path: "/host/a.png" }),
            ]),
          }),
        }),
      );
      expect(mocks.bridge.startThread).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          threadId: "sub-1",
          segments: [{ kind: "attachment", path: "/host/a.png", mimeType: "image/png" }],
        }),
      );
    });

    it("keeps an upload failure a definite, retryable failure even when the transport was ambiguous", async () => {
      mocks.materializeDraft = vi.fn<(...args: unknown[]) => Promise<unknown[]>>(async () => {
        throw new RemoteClientError("upload timed out", 409, "command_outcome_uncertain");
      });

      const error = await startThreadFromDraft(localProject, draftInput).catch(
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(Error);
      expect(isRemoteCommandOutcomeUncertainError(error)).toBe(false);
      expect(mocks.bridge.startThread).not.toHaveBeenCalled();
      expect(mocks.appState.updateThreadRuntime).toHaveBeenCalledWith(
        "sub-1",
        expect.objectContaining({ status: "error" }),
      );
    });

    it("does not defer an upload for a submission without staged attachments", async () => {
      mocks.materializeDraft = vi.fn<(...args: unknown[]) => Promise<unknown[]>>(async () => []);
      await startThreadFromDraft(localProject, {
        ...draftInput,
        segments: [{ kind: "text", content: "plain" }],
      });
      expect(mocks.materializeDraft).not.toHaveBeenCalled();
    });
  });

  it("starts a non-worktree title before its agent launch is confirmed", async () => {
    const started = deferred<{ threadId: string }>();
    mocks.bridge.startThread.mockReturnValue(started.promise);
    const launch = startThreadFromDraft(localProject, {
      agentKind: "example",
      config: { model: "example/model" },
      prompt: "build it",
      presentationMode: "gui",
    });

    await vi.waitFor(() => expect(mocks.bridge.startThread).toHaveBeenCalledTimes(1));
    expect(mocks.generateTitleAsync).toHaveBeenCalledTimes(1);

    started.resolve({ threadId: "local-thread" });
    await launch;
    expect(mocks.generateTitleAsync).toHaveBeenCalledTimes(1);
  });

  it("tags a Home thread with the active workspace at creation", async () => {
    const homeProject: Project = {
      id: HOME_PROJECT_ID,
      name: "Home",
      location: { kind: "windows", path: "C:\\Users\\me" },
      disabled: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    await startThreadFromDraft(homeProject, {
      agentKind: "claude",
      config: { model: "sonnet" },
      prompt: "restart the service",
      presentationMode: "gui",
    });

    expect(mocks.appState.createThread).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: HOME_PROJECT_ID, workspaceId: "ws-work" }),
    );
  });

  it("leaves a Home thread untagged when no workspace is active", async () => {
    mocks.activeWorkspaceId = null;
    const homeProject: Project = {
      id: HOME_PROJECT_ID,
      name: "Home",
      location: { kind: "windows", path: "C:\\Users\\me" },
      disabled: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    await startThreadFromDraft(homeProject, {
      agentKind: "claude",
      config: { model: "sonnet" },
      prompt: "restart the service",
      presentationMode: "gui",
    });

    expect(mocks.appState.createThread.mock.calls[0]?.[0]).not.toHaveProperty("workspaceId");
  });

  it("never tags a real project's thread with a workspace", async () => {
    await startThreadFromDraft(localProject, {
      agentKind: "codex",
      config: { model: "gpt-5.6" },
      prompt: "build it",
      presentationMode: "gui",
    });

    expect(mocks.appState.createThread.mock.calls[0]?.[0]).not.toHaveProperty("workspaceId");
  });

  it("marks a local non-worktree thread failed when the bridge launch fails", async () => {
    mocks.bridge.startThread.mockRejectedValue(new Error("spawn failed"));

    await expect(
      startThreadFromDraft(localProject, {
        agentKind: "codex",
        config: { model: "gpt-5.6" },
        prompt: "build it",
        presentationMode: "gui",
      }),
    ).rejects.toThrow("spawn failed");

    expect(mocks.appState.applyRuntimeEvent).toHaveBeenCalledWith("local-thread", {
      type: "error",
      threadId: "local-thread",
      message: "spawn failed",
    });
    expect(mocks.appState.updateThreadRuntime).toHaveBeenCalledWith("local-thread", {
      status: "error",
      attention: "error",
      errorMessage: "spawn failed",
      canResumeWithConfig: false,
    });
  });

  it("preserves the host-confirmed recovery reference when the launch RPC rejects afterward", async () => {
    mocks.bridge.startThread.mockImplementation(async () => {
      const thread = mocks.appState.threads.find((row) => row.id === "local-thread")!;
      thread.sessionRef = {
        providerSessionId: "owned-pending",
        discoveredAt: "2026-10-08T00:00:00Z",
        executionIdentity: "opaque-owner",
      };
      thread.canResumeWithConfig = true;
      throw new Error("Configuration unavailable");
    });
    await expect(
      startThreadFromDraft(localProject, {
        agentKind: "codex",
        config: { model: "gpt-5.6" },
        prompt: "Never sent",
        presentationMode: "gui",
      }),
    ).rejects.toThrow("Configuration unavailable");
    expect(mocks.appState.updateThreadRuntime).toHaveBeenCalledWith(
      "local-thread",
      expect.objectContaining({
        status: "error",
        canResumeWithConfig: true,
      }),
    );
    expect(
      mocks.appState.threads.find((row) => row.id === "local-thread")?.sessionRef
        ?.providerSessionId,
    ).toBe("owned-pending");
  });

  it.each([
    { hasSessionRef: false, canResumeWithConfig: true },
    { hasSessionRef: true, canResumeWithConfig: false },
  ])("does not grant recovery from incomplete launch confirmation: %j", async (confirmation) => {
    mocks.bridge.startThread.mockImplementation(async () => {
      const thread = mocks.appState.threads.find((row) => row.id === "local-thread")!;
      if (confirmation.hasSessionRef) {
        thread.sessionRef = {
          providerSessionId: "owned-pending",
          discoveredAt: "2026-10-08T00:00:00Z",
        };
      }
      thread.canResumeWithConfig = confirmation.canResumeWithConfig;
      throw new Error("Configuration unavailable");
    });
    await expect(
      startThreadFromDraft(localProject, {
        agentKind: "example",
        config: { model: "example" },
        prompt: "Uncertain original prompt",
        presentationMode: "gui",
      }),
    ).rejects.toThrow("Configuration unavailable");
    expect(mocks.appState.updateThreadRuntime).toHaveBeenCalledWith(
      "local-thread",
      expect.objectContaining({ status: "error", canResumeWithConfig: false }),
    );
    expect(
      mocks.appState.threads.find((row) => row.id === "local-thread")?.sessionRef
        ?.providerSessionId,
    ).toBe(confirmation.hasSessionRef ? "owned-pending" : undefined);
    expect(mocks.bridge.startThread).toHaveBeenCalledTimes(1);
    expect(mocks.bridge.ensureThreadRunning).not.toHaveBeenCalled();
    expect(mocks.appState.queueThreadLaunch).not.toHaveBeenCalled();
  });

  it("shows a provisioning failure on the thread opened for a new local worktree", async () => {
    mocks.createWorktree.mockRejectedValue(new Error("Branch already exists"));

    await expect(
      startThreadFromDraft(localProject, {
        agentKind: "codex",
        config: { model: "gpt-5.6" },
        prompt: "build it",
        worktreeBranch: "feature",
        worktreeIsNewBranch: true,
      }),
    ).rejects.toThrow("Branch already exists");

    expect(mocks.appState.applyRuntimeEvent).toHaveBeenCalledWith("local-thread", {
      type: "error",
      threadId: "local-thread",
      message: "Branch already exists",
    });
    expect(mocks.appState.updateThreadRuntime).toHaveBeenCalledWith("local-thread", {
      status: "error",
      attention: "error",
      errorMessage: "Branch already exists",
      canResumeWithConfig: false,
    });
    expect(mocks.appState.queueThreadLaunch).not.toHaveBeenCalled();
  });

  it("warns when remote worktree creation may have completed without a response", async () => {
    mocks.appState.projects = [remoteProject];
    mocks.createWorktree.mockRejectedValue(
      new RemoteClientError("response lost", 0, "timeout", { requestPhase: "dispatched" }),
    );

    await expect(
      startThreadFromDraft(remoteProject, {
        agentKind: "codex",
        config: { model: "gpt-5.6" },
        prompt: "build remotely",
        worktreeBranch: "feature",
        worktreeIsNewBranch: true,
      }),
    ).rejects.toThrow("response lost");

    expect(mocks.notifyThreadCommandOutcomeUncertain).toHaveBeenCalledOnce();
    expect(mocks.appState.queueThreadLaunch).not.toHaveBeenCalled();
  });

  it("removes a new worktree if its optimistic thread was deleted while provisioning", async () => {
    let resolveWorktree!: (result: { path: string; changesTransferred?: boolean }) => void;
    mocks.createWorktree.mockReturnValue(
      new Promise((resolve) => {
        resolveWorktree = resolve;
      }),
    );

    const launch = startThreadFromDraft(localProject, {
      agentKind: "codex",
      config: { model: "gpt-5.6" },
      prompt: "build it",
      worktreeBranch: "feature",
      worktreeIsNewBranch: true,
    });
    mocks.appState.threads = [];

    resolveWorktree({ path: "C:\\shared-worktrees\\feature" });
    await launch;

    expect(mocks.performWorktreeRemoval).toHaveBeenCalledWith(
      localProject,
      "C:\\shared-worktrees\\feature",
      "feature",
    );
    expect(mocks.appState.setThreadWorktree).not.toHaveBeenCalled();
    expect(mocks.appState.queueThreadLaunch).not.toHaveBeenCalled();
    expect(mocks.runWorktreeSetupScript).not.toHaveBeenCalled();
  });

  it("keeps an archived optimistic thread stopped after worktree provisioning", async () => {
    mocks.appState.createThread.mockImplementation(() => {
      const thread = {
        id: "local-thread",
        projectId: localProject.id,
        archived: true,
      } as Thread;
      mocks.appState.threads = [thread];
      return thread;
    });

    await startThreadFromDraft(localProject, {
      agentKind: "codex",
      config: { model: "gpt-5.6" },
      prompt: "build it",
      worktreeBranch: "feature",
      worktreeIsNewBranch: true,
    });

    expect(mocks.appState.setThreadWorktree).toHaveBeenCalledWith(
      "local-thread",
      "C:\\shared-worktrees\\feature",
      "feature",
      { preserveProvisioning: true },
    );
    expect(mocks.appState.updateThreadRuntime).toHaveBeenCalledWith("local-thread", {
      status: "inactive",
      attention: "none",
      canResumeWithConfig: false,
    });
    expect(mocks.appState.queueThreadLaunch).not.toHaveBeenCalled();
  });

  it("starts a paired project's draft through the same flow as the desktop's own", async () => {
    const clientContext = {
      browserFocus: { activeTab: { tabId: 2, title: "Spec", url: "https://spec.test/" } },
    };
    mocks.appState.projects = [remoteProject];

    await startThreadFromDraft(remoteProject, {
      agentKind: "codex",
      config: { model: "gpt-5.6" },
      prompt: "review this spec",
      presentationMode: "gui",
      clientContext,
    });

    // The optimistic row carries the host's identity.
    const created = mocks.appState.createThread.mock.calls[0]![0] as {
      threadId: string;
      remoteServerId: string;
      remoteId: string;
    };
    expect(created).toMatchObject({ remoteServerId: "d1" });
    expect(created.threadId).toBe(`remote:d1:thread:${created.remoteId}`);
    // The host saves the row first, under its own ids...
    expect(mocks.remoteState.sendThreadCommand).toHaveBeenCalledWith(
      "d1",
      expect.objectContaining({ kind: "create", threadId: created.remoteId, projectId: "p1" }),
    );
    // ...then starts it with the original prompt and the draft's context.
    expect(mocks.remoteClient.startThread).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: created.remoteId,
        prompt: "review this spec",
        clientContext,
      }),
    );
    expect(mocks.generateTitleAsync).toHaveBeenCalled();
  });

  it("starts a paired Home draft with the canonical Home id and the host's home location", async () => {
    mocks.appState.projects = [remoteHomeProject];

    await startThreadFromDraft(remoteHomeProject, {
      agentKind: "codex",
      config: { model: "gpt-5.6" },
      prompt: "home on the mac",
      presentationMode: "gui",
    });

    const created = mocks.appState.createThread.mock.calls[0]![0] as {
      threadId: string;
      remoteServerId: string;
    };
    expect(created.remoteServerId).toBe("d1");
    expect(mocks.remoteState.sendThreadCommand).toHaveBeenCalledWith(
      "d1",
      expect.objectContaining({
        kind: "create",
        threadId: (created.threadId as string).slice("remote:d1:thread:".length),
        projectId: HOME_PROJECT_ID,
      }),
    );
    expect(mocks.remoteClient.startThread).toHaveBeenCalledWith(
      expect.objectContaining({
        projectLocation: { kind: "posix", path: "/Users/me" },
        prompt: "home on the mac",
      }),
    );
    expect(mocks.createWorktree).not.toHaveBeenCalled();
  });

  it("runs a paired project's new worktree setup once, from this client", async () => {
    mocks.appState.projects = [remoteProject];
    mocks.createWorktree.mockResolvedValue({
      path: "/srv/worktrees/feature",
      changesTransferred: true,
    });

    await startThreadFromDraft(remoteProject, {
      agentKind: "codex",
      config: { model: "gpt-5.6" },
      prompt: "build it",
      worktreeBranch: "feature",
      worktreeIsNewBranch: true,
    });

    expect(mocks.createWorktree).toHaveBeenCalledWith(remoteProject, {
      branch: "feature",
      createBranch: true,
      keepChangesInSource: false,
      transferUncommitted: false,
    });
    expect(mocks.remoteState.sendThreadCommand).toHaveBeenCalledWith(
      "d1",
      expect.objectContaining({ kind: "set-worktree", worktreePath: "/srv/worktrees/feature" }),
    );
    expect(mocks.remoteClient.startThread).toHaveBeenCalledOnce();
    expect(mocks.runWorktreeSetupScript).toHaveBeenCalledExactlyOnceWith(
      remoteProject,
      "/srv/worktrees/feature",
      "pnpm install",
    );
  });

  it("keeps a paired worktree and paints a definite failure when the host refuses the start", async () => {
    mocks.appState.projects = [remoteProject];
    mocks.createWorktree.mockResolvedValue({ path: "/srv/worktrees/feature" });
    mocks.remoteClient.startThread.mockRejectedValue(new Error("Host refused launch"));

    await expect(
      startThreadFromDraft(remoteProject, {
        agentKind: "codex",
        config: { model: "gpt-5.6" },
        prompt: "build remotely",
        worktreeBranch: "feature",
        worktreeIsNewBranch: true,
      }),
    ).rejects.toThrow("Host refused launch");

    expect(mocks.performWorktreeRemoval).not.toHaveBeenCalled();
    expect(mocks.appState.updateThreadRuntime).toHaveBeenLastCalledWith(expect.any(String), {
      status: "error",
      attention: "error",
      errorMessage: "Host refused launch",
      canResumeWithConfig: false,
    });
  });

  it("reads an ambiguous paired start back once and keeps its worktree", async () => {
    mocks.appState.projects = [remoteProject];
    mocks.createWorktree.mockResolvedValue({ path: "/srv/worktrees/feature" });
    // A dispatched timeout: the start may have committed, so nothing may be
    // unwound and no definite failure may be painted.
    mocks.remoteClient.startThread.mockRejectedValue(
      new RemoteClientError("timed out", 0, "timeout", {
        requestPhase: "dispatched",
        requestMayHaveCommitted: true,
      }),
    );

    await expect(
      startThreadFromDraft(remoteProject, {
        agentKind: "codex",
        config: { model: "gpt-5.6" },
        prompt: "build remotely",
        worktreeBranch: "feature",
        worktreeIsNewBranch: true,
      }),
    ).rejects.toMatchObject({ status: 0, code: "timeout" });

    expect(mocks.performWorktreeRemoval).not.toHaveBeenCalled();
    expect(mocks.notifyThreadCommandOutcomeUncertain).toHaveBeenCalledTimes(1);
    expect(mocks.reconcileThreadCommandOutcome).toHaveBeenCalledTimes(1);
    expect(mocks.appState.updateThreadRuntime).not.toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ status: "error" }),
    );
  });

  it("refuses to launch on a paired project whose host is offline", async () => {
    mocks.remoteState.runtime = { d1: { status: "offline" } };

    await expect(
      startThreadFromDraft(remoteProject, {
        agentKind: "codex",
        config: { model: "gpt-5.6" },
        prompt: "build it",
        worktreeBranch: "feature",
        worktreeIsNewBranch: true,
      }),
    ).rejects.toThrow("This project's remote server is offline. Reconnect it to start a thread.");

    // Bails before creating a worktree or a row it would have to unwind.
    expect(mocks.createWorktree).not.toHaveBeenCalled();
    expect(mocks.appState.createThread).not.toHaveBeenCalled();
  });
});

describe("performInitialThreadLaunch host transport", () => {
  const initialSize = { cols: 120, rows: 30 };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.appState.projects = [];
    mocks.remoteState.withClient.mockImplementation((desktopId, invoke) =>
      invoke(mocks.remoteClient),
    );
    mocks.remoteClient.startThread.mockResolvedValue({ threadId: "rt-1" });
    mocks.bridge.startThread.mockResolvedValue({ threadId: "local-thread" });
    mocks.bridge.ensureThreadRunning.mockResolvedValue({ threadId: "local-thread" });
  });

  const localThread = {
    id: "local-thread",
    projectId: localProject.id,
    agentKind: "codex",
    config: { model: "" },
    presentationMode: "terminal",
    status: "launching",
  } as Thread;

  const remoteThread = {
    id: "remote:d1:thread:rt-1",
    projectId: remoteProject.id,
    remoteServerId: "d1",
    remoteId: "rt-1",
    agentKind: "codex",
    config: { model: "" },
    presentationMode: "terminal",
    status: "launching",
  } as Thread;

  it("launches a mirrored remote thread on its host without client MCP servers", async () => {
    await performInitialThreadLaunch({
      thread: remoteThread,
      projectLocation: { kind: "posix", path: "/srv/repo", remoteServerId: "d1" },
      prompt: "",
      initialSize,
    });

    expect(mocks.remoteState.withClient).toHaveBeenCalledWith("d1", expect.any(Function));
    const startInput = mocks.remoteClient.startThread.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(startInput).toMatchObject({
      threadId: "rt-1",
      // Projection marker stripped — the host receives its own native location.
      projectLocation: { kind: "posix", path: "/srv/repo" },
      agentKind: "codex",
      prompt: "",
      ensureRunning: true,
      initialSize,
    });
    // The host resolves MCP from its own settings; clients must not inject any.
    expect(startInput).not.toHaveProperty("mcpServers");
    expect(mocks.bridge.startThread).not.toHaveBeenCalled();
  });

  it("stays quiet when an automatic ensure-running reopen has an unknown outcome", async () => {
    mocks.remoteClient.startThread.mockRejectedValue(
      new RemoteClientError("Internal server error.", 500, "internal_error"),
    );
    mocks.reconcileThreadCommandOutcome.mockResolvedValue(false);

    await expect(
      performInitialThreadLaunch({
        thread: remoteThread,
        projectLocation: { kind: "posix", path: "/srv/repo", remoteServerId: "d1" },
        prompt: "",
        initialSize,
      }),
    ).rejects.toThrow("Internal server error.");

    expect(mocks.reconcileThreadCommandOutcome).toHaveBeenCalledOnce();
    expect(mocks.notifyThreadCommandOutcomeUncertain).not.toHaveBeenCalled();
  });

  it("keeps an empty launch carrying a user message on the mutation path", async () => {
    await performInitialThreadLaunch({
      thread: remoteThread,
      projectLocation: { kind: "posix", path: "/srv/repo", remoteServerId: "d1" },
      prompt: "",
      userMessageItemId: "user-existing",
      initialSize,
    });
    const input = mocks.remoteClient.startThread.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(input).not.toHaveProperty("ensureRunning");
    expect(input).toHaveProperty("userMessageItemId", "user-existing");
  });

  it("forwards providerSwitch on a switched remote launch and drops the stale session", async () => {
    const switchedRemoteThread = {
      ...remoteThread,
      presentationMode: "gui",
      sessionRef: { providerSessionId: "old-session" },
    } as Thread;

    await performInitialThreadLaunch({
      thread: switchedRemoteThread,
      projectLocation: { kind: "posix", path: "/srv/repo", remoteServerId: "d1" },
      prompt: "next step",
      initialSize,
      providerSwitch: { fromAgentKind: "claude", handoffItemId: "handoff-1" },
    });

    const startInput = mocks.remoteClient.startThread.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(startInput).toMatchObject({
      threadId: "rt-1",
      agentKind: "codex",
      providerSwitch: { fromAgentKind: "claude", handoffItemId: "handoff-1" },
    });
    // The new provider has no session to resume — the stale ref must not ship.
    expect(startInput).not.toHaveProperty("sessionRef");
    expect(startInput).not.toHaveProperty("ensureRunning");
  });

  it("lets the supervisor order a switched prompt after the handoff divider", async () => {
    const switchedThread = {
      ...localThread,
      presentationMode: "gui",
    } as Thread;

    await performInitialThreadLaunch({
      thread: switchedThread,
      projectLocation: localProject.location,
      prompt: "continue here",
      initialSize,
      providerSwitch: { fromAgentKind: "claude" },
    });

    expect(mocks.appState.applyRuntimeEvent).not.toHaveBeenCalled();
    expect(mocks.bridge.startThread).toHaveBeenCalledWith(
      expect.objectContaining({
        providerSwitch: { fromAgentKind: "claude" },
        userMessageItemId: expect.stringMatching(/^user-/),
      }),
    );
  });

  it("launches a local thread over the bridge with the MCP launch snapshot", async () => {
    await performInitialThreadLaunch({
      thread: localThread,
      projectLocation: localProject.location,
      prompt: "",
      initialSize,
    });

    expect(mocks.bridge.startThread).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "local-thread",
        projectLocation: localProject.location,
        mcpServers: [],
        disabledBuiltInMcpServerIds: [],
      }),
    );
    expect(mocks.remoteState.withClient).not.toHaveBeenCalled();
  });

  it("ensures a saved GUI session is running instead of replacing an existing host runtime", async () => {
    const thread = {
      ...localThread,
      presentationMode: "gui",
      status: "idle",
      canResumeWithConfig: true,
      sessionRef: { providerSessionId: "saved-session", discoveredAt: "2026-10-09T00:00:00Z" },
    } as Thread;
    await performInitialThreadLaunch({
      thread,
      projectLocation: localProject.location,
      prompt: "",
      initialSize,
    });
    expect(mocks.bridge.ensureThreadRunning).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        threadId: thread.id,
        sessionRef: thread.sessionRef,
        presentationMode: "gui",
        prompt: "",
        mcpServers: [],
      }),
    );
    expect(mocks.bridge.startThread).not.toHaveBeenCalled();
    expect(mocks.appState.applyRuntimeEvent).not.toHaveBeenCalled();
    expect(mocks.appState.updateThreadRuntime).not.toHaveBeenCalled();
  });

  it("reuses an optimistic user message created before provider launch", async () => {
    const thread = {
      ...localThread,
      presentationMode: "gui",
    } as Thread;

    await performInitialThreadLaunch({
      thread,
      projectLocation: localProject.location,
      prompt: "build it",
      userMessageItemId: "user-provisioning",
      initialSize,
    });

    expect(mocks.appState.applyRuntimeEvent).not.toHaveBeenCalled();
    expect(mocks.appState.updateThreadRuntime).toHaveBeenCalledWith("local-thread", {
      status: "working",
      attention: "working",
      canResumeWithConfig: undefined,
    });
    expect(mocks.bridge.startThread).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "local-thread",
        prompt: "build it",
        userMessageItemId: "user-provisioning",
      }),
    );
  });

  describe("prompts the app sends on the user's behalf", () => {
    const guiThread = { ...localThread, presentationMode: "gui" } as Thread;

    it("sends automaticPrompt for a launch that paints no row (a CLI target)", async () => {
      const cliThread = { ...localThread, presentationMode: "terminal" } as Thread;

      await performInitialThreadLaunch({
        thread: cliThread,
        projectLocation: localProject.location,
        prompt: "Continue where the previous provider left off.",
        automaticPrompt: true,
        initialSize,
      });

      expect(mocks.appState.applyRuntimeEvent).not.toHaveBeenCalled();
      expect(mocks.bridge.startThread).toHaveBeenCalledWith(
        expect.objectContaining({ automaticPrompt: true }),
      );
      expect(mocks.appState.requestChatScrollToPrompt).not.toHaveBeenCalled();
    });

    it("sends the mark alongside an already painted row", async () => {
      await performInitialThreadLaunch({
        thread: guiThread,
        projectLocation: localProject.location,
        prompt: "Continue where the previous provider left off.",
        userMessageItemId: "user-auto",
        automaticPrompt: true,
        initialSize,
      });

      expect(mocks.bridge.startThread).toHaveBeenCalledWith(
        expect.objectContaining({ userMessageItemId: "user-auto", automaticPrompt: true }),
      );
    });

    it("sends it over the host connection of a mirrored thread too", async () => {
      const remoteGui = { ...remoteThread, presentationMode: "gui" } as Thread;

      await performInitialThreadLaunch({
        thread: remoteGui,
        projectLocation: { kind: "posix", path: "/srv/repo", remoteServerId: "d1" },
        prompt: "Continue where you left off.",
        automaticPrompt: true,
        initialSize,
      });

      expect(mocks.remoteClient.startThread).toHaveBeenCalledWith(
        expect.objectContaining({ automaticPrompt: true }),
      );
    });

    it("paints its own row as automatic when the caller marks the prompt", async () => {
      await performInitialThreadLaunch({
        thread: guiThread,
        projectLocation: localProject.location,
        prompt: "Continue where you left off.",
        automaticPrompt: true,
        initialSize,
      });

      expect(mocks.appState.applyRuntimeEvent).toHaveBeenCalledWith(
        guiThread.id,
        expect.objectContaining({
          type: "item.started",
          itemType: "user_message",
          payload: expect.objectContaining({ automatic: true }),
        }),
      );
      expect(mocks.bridge.startThread).toHaveBeenCalledWith(
        expect.objectContaining({ automaticPrompt: true }),
      );
      expect(mocks.appState.requestChatScrollToPrompt).not.toHaveBeenCalled();
    });

    it("sends no mark for a typed prompt", async () => {
      await performInitialThreadLaunch({
        thread: guiThread,
        projectLocation: localProject.location,
        prompt: "build it",
        userMessageItemId: "user-typed",
        initialSize,
      });

      const sent = mocks.bridge.startThread.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(sent).not.toHaveProperty("automaticPrompt");
    });
  });
});
