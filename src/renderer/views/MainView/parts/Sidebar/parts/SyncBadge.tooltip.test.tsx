import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type { GitStatusResult } from "@/shared/contracts";
import { useGitStore } from "@/renderer/state/gitStore";
import { resetGitReviewActionStore } from "@/renderer/state/gitReviewActionStore";
import { SyncBadge } from "./SyncBadge";

// Unlike SyncBadge.test.tsx this file renders the real HeroUI Tooltip, whose
// trigger defaults to role="button"; the mocked trigger there hides that.
vi.mock("@/renderer/bridge", () => ({ readBridge: () => ({}) }));

const REMOTE_PROBLEM = { remote: "origin", message: "unable to access", failedAt: "2026-06-01" };

function setStatus(overrides: Partial<GitStatusResult>) {
  const status: GitStatusResult = {
    isRepo: true,
    branch: "main",
    tracking: "origin/main",
    hasRemote: true,
    remoteInfo: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    totalInsertions: 0,
    totalDeletions: 0,
    ...overrides,
  };
  useGitStore.setState({ statuses: { "project-1": status }, worktreeStatuses: {} });
}

describe("SyncBadge with the real Tooltip", () => {
  beforeEach(() => {
    resetGitReviewActionStore();
  });

  it("exposes the icon-only fetch warning as a named image, not a button", () => {
    setStatus({ remoteFetchProblem: REMOTE_PROBLEM });
    render(<SyncBadge projectId="project-1" showFetchProblemWhenSynced />);

    expect(screen.queryByRole("button")).toBeNull();
    expect(
      screen.getByRole("img", {
        name: "Couldn't fetch from origin; ahead and behind counts may be out of date.",
      }),
    ).toBeInTheDocument();
  });

  it("keeps the counted badge a sync button", () => {
    setStatus({ ahead: 2, remoteFetchProblem: REMOTE_PROBLEM });
    render(<SyncBadge projectId="project-1" showFetchProblemWhenSynced />);

    expect(screen.getByRole("button", { name: /^Push ↑2/ })).toBeInTheDocument();
  });
});
