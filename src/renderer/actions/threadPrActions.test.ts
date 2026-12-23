// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrData, Thread, ThreadPullRequestLink } from "@/shared/contracts";
import { useAppStore } from "@/renderer/state/appStore";
import {
  autoLinkBranchPullRequest,
  linkThreadPullRequest,
  unlinkThreadPullRequest,
} from "./threadPrActions";

const sendThreadCommandMock = vi.hoisted(() => vi.fn<(cmd: unknown) => Promise<void>>());

vi.mock("@/renderer/state/entityHost", () => ({
  entityHost: () => ({
    hostThreadId: (id: string) => id,
    hostProjectId: (id: string) => id,
    sendThreadCommand: sendThreadCommandMock,
  }),
}));

function makeThread(pullRequests?: ThreadPullRequestLink[]): Thread {
  return {
    id: "t1",
    projectId: "p1",
    title: "Test thread",
    agentKind: "codex",
    config: { model: "default" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: true,
    archived: false,
    done: false,
    starred: false,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    ...(pullRequests ? { pullRequests } : {}),
  };
}

const baseLink: ThreadPullRequestLink = {
  projectId: "p1",
  repository: "Owner/Repo",
  number: 12,
  url: "https://github.com/Owner/Repo/pull/12",
  source: "manual",
  title: "Add feature",
  state: "open",
  isDraft: false,
  linkedAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
};

describe("threadPrActions", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sendThreadCommandMock.mockResolvedValue(undefined);
    useAppStore.setState({ threads: [makeThread()] });
  });

  it("links a PR optimistically, normalizes repository, and rolls back on error", async () => {
    const held = Promise.withResolvers<void>();
    sendThreadCommandMock.mockReturnValueOnce(held.promise);

    const pending = linkThreadPullRequest("t1", baseLink, { force: true });
    expect(useAppStore.getState().threads[0]?.pullRequests).toHaveLength(1);
    expect(useAppStore.getState().threads[0]?.pullRequests?.[0]?.repository).toBe("owner/repo");
    expect(sendThreadCommandMock).toHaveBeenCalledWith({
      kind: "link-pull-request",
      threadId: "t1",
      link: { ...baseLink, repository: "owner/repo" },
      force: true,
    });

    held.reject(new Error("link failed"));
    await expect(pending).rejects.toThrow("link failed");
    expect(useAppStore.getState().threads[0]?.pullRequests).toBeUndefined();
  });

  it("unlinks a PR optimistically and restores on error", async () => {
    const existing: ThreadPullRequestLink = { ...baseLink, repository: "owner/repo" };
    useAppStore.setState({ threads: [makeThread([existing])] });
    sendThreadCommandMock.mockRejectedValueOnce(new Error("unlink failed"));

    await expect(
      unlinkThreadPullRequest({
        threadId: "t1",
        projectId: "p1",
        repository: "Owner/Repo",
        prNumber: 12,
      }),
    ).rejects.toThrow("unlink failed");

    expect(sendThreadCommandMock).toHaveBeenCalledWith({
      kind: "unlink-pull-request",
      threadId: "t1",
      projectId: "p1",
      repository: "owner/repo",
      prNumber: 12,
    });
    expect(useAppStore.getState().threads[0]?.pullRequests).toEqual([existing]);
  });

  it("dedupes auto-link attempts, skips already-linked PRs, and retries after rejection", async () => {
    const pr: PrData = {
      number: 55,
      state: "open",
      title: "Branch PR",
      url: "https://github.com/owner/repo/pull/55",
      baseBranch: "main",
      isDraft: false,
      updatedAt: "2026-10-01T00:00:00.000Z",
      source: {
        forge: "github",
        host: "https://github.com",
        repository: "owner/repo",
        remote: "origin",
        capabilities: {
          mergeMethods: ["squash"],
          reviewDecisions: ["approve"],
          draft: true,
          reopen: true,
          updateBranch: true,
          rebaseBranch: false,
          edit: true,
          checks: true,
          reviewThreads: true,
          expectedHeadMerge: true,
          autoMerge: true,
          autoFix: true,
          adminMerge: true,
        },
      },
    };

    sendThreadCommandMock.mockRejectedValueOnce(new Error("transient"));
    autoLinkBranchPullRequest(makeThread(), pr, "feat/branch");
    autoLinkBranchPullRequest(makeThread(), pr, "feat/branch");
    expect(sendThreadCommandMock).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => {
      sendThreadCommandMock.mockResolvedValueOnce(undefined);
      autoLinkBranchPullRequest(makeThread(), pr, "feat/branch");
      expect(sendThreadCommandMock).toHaveBeenCalledTimes(2);
    });

    autoLinkBranchPullRequest(
      makeThread([{ ...baseLink, repository: "owner/repo", number: 56 }]),
      { ...pr, number: 56 },
      "feat/branch-2",
    );
    expect(sendThreadCommandMock).toHaveBeenCalledTimes(2);
  });
});
