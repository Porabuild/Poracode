import { beforeEach, describe, expect, it } from "vitest";
import type { PrData } from "@/shared/contracts";
import { useGitStore } from "@/renderer/state/gitStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { openPullRequestReview } from "./openPullRequestReview";

const pr = (number: number): PrData => ({
  number,
  state: "open",
  title: `PR ${number}`,
  url: `https://github.com/example/repo/pull/${number}`,
  baseBranch: "main",
  isDraft: false,
  updatedAt: "2026-12-24T00:00:00.000Z",
});

describe("openPullRequestReview", () => {
  beforeEach(() => {
    usePanelStore.setState({ prReviewContext: null });
    useGitStore.setState({ prData: { "/wt/a": pr(7) }, statuses: {} });
  });

  it("uses the checkout's row for the pull request of its branch", () => {
    openPullRequestReview({ projectId: "p1", worktreePath: "/wt/a", prNumber: 7 });

    expect(usePanelStore.getState().prReviewContext).toEqual({
      projectId: "p1",
      worktreePath: "/wt/a",
      prNumber: 7,
    });
  });

  it("gives any other pull request a row of its own and leaves the checkout alone", () => {
    openPullRequestReview({ projectId: "p1", worktreePath: "/wt/a", prNumber: 8 });

    expect(usePanelStore.getState().prReviewContext).toEqual({
      projectId: "p1",
      prNumber: 8,
      prKey: "__review:p1#8",
      skipLocalSync: true,
    });
  });
});
