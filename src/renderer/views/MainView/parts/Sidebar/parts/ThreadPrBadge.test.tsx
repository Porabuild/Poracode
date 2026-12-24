// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadPullRequestLink } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { usePanelStore } from "@/renderer/state/panelStore";
import { ThreadPrBadge } from "./ThreadPrBadge";

function makeLink(overrides: Partial<ThreadPullRequestLink> = {}): ThreadPullRequestLink {
  return {
    projectId: "p1",
    repository: "owner/repo",
    number: 10,
    url: "https://github.com/owner/repo/pull/10",
    source: "manual",
    title: "First PR",
    state: "open",
    isDraft: false,
    additions: 12,
    deletions: 3,
    linkedAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("ThreadPrBadge", () => {
  beforeEach(() => {
    usePanelStore.setState({ prReviewContext: null });
  });

  it("renders a single queued PR badge in amber warning tone", () => {
    const onPress = vi.fn<() => void>();
    render(
      <ThreadPrBadge
        projectId="p1"
        pullRequests={[
          makeLink({ isInMergeQueue: true, mergeQueue: { state: "QUEUED", position: 1 } }),
        ]}
        onPress={onPress}
      />,
    );

    const badge = screen.getByRole("button", { name: "Linked pull request #10" });
    expect(badge).toHaveClass("text-warning");
    expect(badge).not.toHaveTextContent("1");
    fireEvent.click(badge);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("opens the multi-PR popover and navigates to a same-project review", async () => {
    render(
      <ThreadPrBadge
        projectId="p1"
        worktreePath="/wt/feature"
        pullRequests={[
          makeLink({ number: 10, title: "Merged PR", state: "merged" }),
          makeLink({
            number: 11,
            title: "Queued PR",
            state: "open",
            isInMergeQueue: true,
            mergeQueue: { state: "awaiting-checks", position: 1 },
          }),
        ]}
      />,
    );

    const badge = screen.getByRole("button", { name: "2 linked pull requests" });
    expect(badge).toHaveTextContent("2");
    expect(badge).toHaveClass("text-warning");
    fireEvent.click(badge);

    const rows = await screen.findAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("Queued PR");
    expect(rows[0]).toHaveTextContent("Queued #1");
    expect(rows[0]!.querySelector(".text-warning")).not.toBeNull();
    expect(rows[1]).toHaveTextContent("Merged PR");

    fireEvent.click(rows[0]!.querySelector("button")!);
    expect(usePanelStore.getState().prReviewContext).toEqual({
      projectId: "p1",
      prNumber: 11,
      prKey: "__review:p1#11",
      skipLocalSync: true,
    });
  });
});
