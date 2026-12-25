import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ForgeRepository,
  PrData,
  PrDetails,
  ProjectLocation,
  Thread,
} from "@/shared/contracts";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import {
  executeThreadPrAction,
  resolveMatchingForgeSource,
  resolveThreadPrCapabilities,
} from "./threadPrControlActions";

const readyMock = vi.hoisted(() => vi.fn<() => Promise<void>>().mockResolvedValue(undefined));
const closeMock = vi.hoisted(() => vi.fn<() => Promise<void>>().mockResolvedValue(undefined));
const reopenMock = vi.hoisted(() => vi.fn<() => Promise<void>>().mockResolvedValue(undefined));
const enqueueMock = vi.hoisted(() => vi.fn<() => Promise<void>>().mockResolvedValue(undefined));
const dequeueMock = vi.hoisted(() => vi.fn<() => Promise<void>>().mockResolvedValue(undefined));
const updateBranchMock = vi.hoisted(() =>
  vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
);
const mergeMock = vi.hoisted(() => vi.fn<() => Promise<void>>().mockResolvedValue(undefined));
const detailsMock = vi.hoisted(() =>
  vi.fn<() => Promise<{ pr: PrData; details: PrDetails } | undefined>>(),
);
const convertToDraftMock = vi.hoisted(() =>
  vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
);
const syncMergedPrBaseMock = vi.hoisted(() =>
  vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
);
const editPairedHostSettingsMock = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined),
);
const toastDangerMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => void>());
const toastInfoMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => void>());

vi.mock("@heroui/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@heroui/react")>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      danger: toastDangerMock,
      info: toastInfoMock,
    },
  };
});

vi.mock("@/renderer/utils/forgeReviews", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/utils/forgeReviews")>();
  return {
    ...actual,
    reviewClient: () => ({
      ready: readyMock,
      close: closeMock,
      reopen: reopenMock,
      enqueue: enqueueMock,
      dequeue: dequeueMock,
      updateBranch: updateBranchMock,
      merge: mergeMock,
      details: detailsMock,
    }),
    scopedReviewClient: () => ({
      convertToDraft: convertToDraftMock,
    }),
  };
});

vi.mock("@/renderer/state/prMergeBaseSync", () => ({
  syncMergedPrBase: syncMergedPrBaseMock,
}));

vi.mock("@/renderer/state/pairedHostSettings", () => ({
  editPairedHostSettings: editPairedHostSettingsMock,
}));

const projectLocation: ProjectLocation = { kind: "posix", path: "/repo" };

const githubSource: ForgeRepository = {
  forge: "github",
  host: "https://github.com",
  repository: "owner/repo",
  remote: "origin",
  account: { forge: "github", host: "https://github.com", login: "alice" },
  capabilities: {
    mergeMethods: ["squash", "merge", "rebase"],
    reviewDecisions: ["approve", "request-changes", "comment"],
    draft: true,
    reopen: true,
    updateBranch: true,
    rebaseBranch: true,
    edit: true,
    checks: true,
    reviewThreads: true,
    expectedHeadMerge: true,
    autoMerge: true,
    autoFix: true,
    adminMerge: true,
    convertToDraft: true,
    mergeQueue: true,
  },
};

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "t1",
    projectId: "p1",
    title: "PR control thread",
    agentKind: "codex",
    config: { model: "test" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    presentationMode: "gui",
    archived: false,
    done: false,
    starred: false,
    worktreePath: "/repo/wt-1",
    worktreeBranch: "feat/pr-controls",
    pullRequests: [
      {
        projectId: "p1",
        repository: "owner/repo",
        number: 1861,
        url: "https://github.com/owner/repo/pull/1861",
        source: "branch",
        title: "Draft PR",
        state: "draft",
        isDraft: true,
        linkedAt: "2026-10-19",
        updatedAt: "2026-10-19",
      },
    ],
    createdAt: "2026-10-19",
    updatedAt: "2026-10-19",
    ...overrides,
  };
}

describe("threadPrControlActions", () => {
  beforeEach(() => {
    readyMock.mockReset().mockResolvedValue(undefined);
    closeMock.mockReset().mockResolvedValue(undefined);
    reopenMock.mockReset().mockResolvedValue(undefined);
    enqueueMock.mockReset().mockResolvedValue(undefined);
    dequeueMock.mockReset().mockResolvedValue(undefined);
    updateBranchMock.mockReset().mockResolvedValue(undefined);
    mergeMock.mockReset().mockResolvedValue(undefined);
    detailsMock.mockReset().mockResolvedValue(undefined);
    convertToDraftMock.mockReset().mockResolvedValue(undefined);
    syncMergedPrBaseMock.mockReset().mockResolvedValue(undefined);
    editPairedHostSettingsMock.mockReset().mockResolvedValue(undefined);
    toastDangerMock.mockReset();
    toastInfoMock.mockReset();

    useAppStore.setState({ threads: [makeThread()] });
    useGitStore.setState({
      prData: {
        "/repo/wt-1": {
          number: 1861,
          state: "draft",
          title: "Draft PR",
          url: "https://github.com/owner/repo/pull/1861",
          baseBranch: "main",
          headSha: "abc1234",
          isDraft: true,
          source: githubSource,
          updatedAt: "2026-10-19",
        },
      },
      prDetails: {},
    });
  });

  it("derives capabilities from forge source and matches repository case-insensitively", () => {
    expect(resolveThreadPrCapabilities(undefined)).toEqual({
      canMarkReady: true,
      canConvertToDraft: false,
      canReopen: true,
      canUpdateBranch: true,
      updateBranchWithRebase: false,
      mergeMethods: ["squash", "merge", "rebase"],
      canAdminMerge: true,
      supportsMergeQueue: false,
    });
    expect(resolveThreadPrCapabilities(githubSource)).toEqual({
      canMarkReady: true,
      canConvertToDraft: true,
      canReopen: true,
      canUpdateBranch: true,
      updateBranchWithRebase: false,
      mergeMethods: ["squash", "merge", "rebase"],
      canAdminMerge: true,
      supportsMergeQueue: true,
    });
    const { mergeQueue: _omitQueue, ...baseCaps } = githubSource.capabilities;
    const gitlabRebaseOnly: ForgeRepository = {
      ...githubSource,
      forge: "gitlab",
      capabilities: {
        ...baseCaps,
        updateBranch: false,
        rebaseBranch: true,
        reopen: false,
      },
    };
    expect(resolveThreadPrCapabilities(gitlabRebaseOnly)).toMatchObject({
      canUpdateBranch: true,
      updateBranchWithRebase: true,
      canReopen: false,
      supportsMergeQueue: false,
    });
    expect(resolveMatchingForgeSource("Owner/Repo", githubSource)).toBe(githubSource);
    expect(resolveMatchingForgeSource("other/repo", githubSource)).toBeUndefined();
  });

  it("marks a draft PR ready for review, updates both prData and thread links, and fetches details", async () => {
    const onAfterAction = vi.fn<(action: string) => void>();
    await executeThreadPrAction({
      projectId: "p1",
      projectLocation,
      prNumber: 1861,
      repository: "owner/repo",
      prKey: "/repo/wt-1",
      source: githubSource,
      action: { kind: "ready" },
      onAfterAction,
    });

    expect(readyMock).toHaveBeenCalledWith({ projectLocation, prNumber: 1861 });
    expect(detailsMock).toHaveBeenCalledWith({ projectLocation, prNumber: 1861 });
    expect(useGitStore.getState().prData["/repo/wt-1"]).toMatchObject({
      state: "open",
      isDraft: false,
    });
    expect(useAppStore.getState().threads[0]?.pullRequests?.[0]).toMatchObject({
      state: "open",
      isDraft: false,
    });
    expect(onAfterAction).toHaveBeenCalledWith("ready");
  });

  it("converts an open PR to draft via scopedReviewClient and updates local stores", async () => {
    await executeThreadPrAction({
      projectId: "p1",
      projectLocation,
      prNumber: 1861,
      repository: "owner/repo",
      prKey: "/repo/wt-1",
      source: githubSource,
      action: { kind: "draft" },
    });

    expect(convertToDraftMock).toHaveBeenCalledWith({ projectLocation, prNumber: 1861 });
    expect(useGitStore.getState().prData["/repo/wt-1"]).toMatchObject({
      state: "draft",
      isDraft: true,
    });
    expect(useAppStore.getState().threads[0]?.pullRequests?.[0]).toMatchObject({
      state: "draft",
      isDraft: true,
    });
  });

  it("closes, reopens, and updates a PR branch", async () => {
    await executeThreadPrAction({
      projectId: "p1",
      projectLocation,
      prNumber: 1861,
      repository: "owner/repo",
      prKey: "/repo/wt-1",
      source: githubSource,
      action: { kind: "close" },
    });
    expect(closeMock).toHaveBeenCalledWith({ projectLocation, prNumber: 1861 });
    expect(useAppStore.getState().threads[0]?.pullRequests?.[0]?.state).toBe("closed");

    await executeThreadPrAction({
      projectId: "p1",
      projectLocation,
      prNumber: 1861,
      repository: "owner/repo",
      prKey: "/repo/wt-1",
      source: githubSource,
      action: { kind: "reopen" },
    });
    expect(reopenMock).toHaveBeenCalledWith({ projectLocation, prNumber: 1861 });
    expect(useAppStore.getState().threads[0]?.pullRequests?.[0]?.state).toBe("open");

    await executeThreadPrAction({
      projectId: "p1",
      projectLocation,
      prNumber: 1861,
      repository: "owner/repo",
      prKey: "/repo/wt-1",
      source: githubSource,
      action: { kind: "update-branch", rebase: true },
    });
    expect(updateBranchMock).toHaveBeenCalledWith({
      projectLocation,
      prNumber: 1861,
      rebase: true,
    });
  });

  it("merges with expectedHeadSha, syncs merged base, and offers admin retry when blocked by branch protection", async () => {
    mergeMock.mockRejectedValueOnce(new Error("base branch policy requires review"));

    await executeThreadPrAction({
      projectId: "p1",
      projectLocation,
      prNumber: 1861,
      repository: "owner/repo",
      prKey: "/repo/wt-1",
      headSha: "abc1234",
      source: githubSource,
      action: { kind: "merge", method: "squash" },
    });

    expect(mergeMock).toHaveBeenCalledWith(
      { projectLocation, prNumber: 1861, method: "squash", admin: false },
      "abc1234",
    );
    expect(toastDangerMock).toHaveBeenCalledWith(
      "base branch policy requires review",
      expect.objectContaining({
        timeout: 0,
        actionProps: expect.objectContaining({ children: "Retry with admin" }),
      }),
    );

    const mergedPr: PrData = {
      number: 1861,
      state: "merged",
      title: "Draft PR",
      url: "https://github.com/owner/repo/pull/1861",
      baseBranch: "main",
      isDraft: false,
      source: githubSource,
      updatedAt: "2026-10-19",
    };
    mergeMock.mockResolvedValueOnce(undefined);
    detailsMock.mockResolvedValueOnce({
      pr: mergedPr,
      details: { additions: 10, deletions: 2 } as PrDetails,
    });

    await executeThreadPrAction({
      projectId: "p1",
      projectLocation,
      prNumber: 1861,
      repository: "owner/repo",
      prKey: "/repo/wt-1",
      headSha: "abc1234",
      source: githubSource,
      action: { kind: "merge", method: "squash", admin: true },
    });

    expect(syncMergedPrBaseMock).toHaveBeenCalledWith("p1", mergedPr);
    expect(useAppStore.getState().threads[0]?.pullRequests?.[0]?.state).toBe("merged");
  });

  it("refuses cross-repo mutations, forwards expectedHeadSha on enqueue, clears mergeQueue, persists remote merge method, and toasts errors", async () => {
    // Cross-repo mismatch fails closed without calling forge API.
    await executeThreadPrAction({
      projectId: "p1",
      projectLocation,
      prNumber: 1861,
      repository: "other/repo",
      projectRepository: "owner/repo",
      prKey: "/repo/wt-1",
      action: { kind: "close" },
    });
    expect(closeMock).not.toHaveBeenCalled();

    // Enqueue forwards expectedHeadSha; dequeue clears mergeQueue cleanly.
    useAppStore.setState({
      threads: [
        makeThread({
          pullRequests: [
            {
              ...makeThread().pullRequests![0]!,
              state: "open",
              isDraft: false,
              isInMergeQueue: true,
              mergeQueue: { state: "awaiting-checks", position: 1 },
            },
          ],
        }),
      ],
    });
    await executeThreadPrAction({
      projectId: "p1",
      projectLocation,
      prNumber: 1861,
      repository: "owner/repo",
      prKey: "/repo/wt-1",
      headSha: "deadbeef",
      source: githubSource,
      action: { kind: "enqueue" },
    });
    expect(enqueueMock).toHaveBeenCalledWith({
      projectLocation,
      prNumber: 1861,
      expectedHeadSha: "deadbeef",
    });

    await executeThreadPrAction({
      projectId: "p1",
      projectLocation,
      prNumber: 1861,
      repository: "owner/repo",
      prKey: "/repo/wt-1",
      source: githubSource,
      action: { kind: "dequeue" },
    });
    expect(useAppStore.getState().threads[0]?.pullRequests?.[0]?.isInMergeQueue).toBe(false);
    expect(useAppStore.getState().threads[0]?.pullRequests?.[0]?.mergeQueue).toBeUndefined();

    // Remote host merge persists preferred merge method via editPairedHostSettings.
    const remoteLocation: ProjectLocation = {
      kind: "posix",
      path: "/remote/repo",
      remoteServerId: "srv-1",
    };
    await executeThreadPrAction({
      projectId: "p1",
      projectLocation: remoteLocation,
      prNumber: 1861,
      repository: "owner/repo",
      source: githubSource,
      action: { kind: "merge", method: "rebase" },
    });
    expect(editPairedHostSettingsMock).toHaveBeenCalledWith("srv-1", expect.any(Function));

    // Non-merge errors surface via toast.danger.
    closeMock.mockRejectedValueOnce(new Error("permission denied"));
    await executeThreadPrAction({
      projectId: "p1",
      projectLocation,
      prNumber: 1861,
      repository: "owner/repo",
      source: githubSource,
      action: { kind: "close" },
    });
    expect(toastDangerMock).toHaveBeenCalledWith("permission denied");
  });
});
