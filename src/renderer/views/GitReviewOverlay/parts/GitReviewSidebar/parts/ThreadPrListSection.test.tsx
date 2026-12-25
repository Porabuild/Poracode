// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadPullRequestLink } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { usePanelStore } from "@/renderer/state/panelStore";
import { ThreadPrListSection } from "./ThreadPrListSection";

function makeLink(
  number: number,
  overrides: Partial<ThreadPullRequestLink> = {},
): ThreadPullRequestLink {
  return {
    projectId: "p1",
    repository: "owner/repo",
    number,
    url: `https://github.com/owner/repo/pull/${number}`,
    source: "manual",
    title: `PR title ${number}`,
    state: "open",
    isDraft: false,
    additions: number,
    deletions: 1,
    linkedAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("ThreadPrListSection", () => {
  beforeEach(() => {
    usePanelStore.setState({ prReviewContext: null });
  });

  it("collapses by default and expands to a scrollable rounded panel of all linked PRs", () => {
    const links = [1, 2, 3, 4, 5, 6].map((n) =>
      makeLink(
        n,
        n === 6
          ? {
              isInMergeQueue: true,
              mergeQueue: { state: "awaiting-checks", position: 1 },
              stack: { kind: "derived", position: 1, size: 3, base: "main" },
            }
          : {},
      ),
    );
    render(
      <ThreadPrListSection
        projectId="p1"
        worktreePath="/wt/a"
        pullRequests={links}
        onUnlink={vi.fn<() => Promise<void>>().mockResolvedValue(undefined)}
      />,
    );

    const toggle = screen.getByRole("button", { name: /Pull requests/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Queued #1")).toBeInTheDocument();
    expect(screen.queryByText("PR title 6")).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("1/3")).toBeInTheDocument();
    expect(screen.getByText("+6")).toBeInTheDocument();
    expect(screen.getByText("PR title 1")).toBeInTheDocument();
    const pr6Row = screen.getByRole("button", { name: /PR title 6/ });
    expect(pr6Row.className).toContain("rounded-3xl");
    expect(screen.queryByRole("button", { name: /Actions for PR/ })).toBeNull();
    const scrollContainer = pr6Row.closest(".overflow-y-auto");
    expect(scrollContainer).not.toBeNull();
    expect(scrollContainer?.className).toContain("max-h-52");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("PR title 1")).not.toBeInTheDocument();
  });

  it("invokes enqueue, dequeue, and unlink actions from the right-click context menu after expanding", async () => {
    const onUnlink = vi
      .fn<(link: ThreadPullRequestLink) => Promise<void>>()
      .mockResolvedValue(undefined);
    const onEnqueue = vi
      .fn<(link: ThreadPullRequestLink) => Promise<void>>()
      .mockResolvedValue(undefined);
    const onDequeue = vi
      .fn<(link: ThreadPullRequestLink) => Promise<void>>()
      .mockResolvedValue(undefined);

    const openLink = makeLink(10);
    const queuedLink = makeLink(11, {
      isInMergeQueue: true,
      mergeQueue: { state: "awaiting-checks", position: 2 },
    });
    const externalLink = makeLink(12, { projectId: "other-project" });
    render(
      <ThreadPrListSection
        projectId="p1"
        pullRequests={[openLink, queuedLink, externalLink]}
        supportsMergeQueue
        onUnlink={onUnlink}
        onEnqueue={onEnqueue}
        onDequeue={onDequeue}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Pull requests/ }));
    expect(screen.getByText("Queued #2")).toBeInTheDocument();

    fireEvent.contextMenu(screen.getByRole("button", { name: /PR title 10/ }), {
      clientX: 100,
      clientY: 120,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add to merge queue" }));
    await waitFor(() => expect(onEnqueue).toHaveBeenCalledWith(openLink));

    fireEvent.contextMenu(screen.getByRole("button", { name: /PR title 11/ }), {
      clientX: 100,
      clientY: 160,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from merge queue" }));
    await waitFor(() => expect(onDequeue).toHaveBeenCalledWith(queuedLink));

    fireEvent.contextMenu(screen.getByRole("button", { name: /PR title 12/ }), {
      clientX: 100,
      clientY: 200,
    });
    const openItem = await screen.findByRole("menuitem", { name: "Open review" });
    expect(openItem).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Add to merge queue" })).toBeNull();
    fireEvent.keyDown(openItem, { key: "Escape" });

    fireEvent.contextMenu(screen.getByRole("button", { name: /PR title 10/ }), {
      clientX: 100,
      clientY: 120,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Unlink from thread" }));
    await waitFor(() => expect(onUnlink).toHaveBeenCalledWith(openLink));
  });

  it("deduplicates collapsed queue label when primary matches activePrNumber and exposes Link PR button", () => {
    const onLinkPr = vi.fn<() => void>();
    render(
      <ThreadPrListSection
        projectId="p1"
        activePrNumber={6}
        onLinkPr={onLinkPr}
        pullRequests={[
          makeLink(6, {
            isInMergeQueue: true,
            mergeQueue: { state: "awaiting-checks", position: 1 },
          }),
          makeLink(5, { state: "merged" }),
        ]}
        onUnlink={vi.fn<() => Promise<void>>().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.queryByText("Queued #1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Link PR…" }));
    expect(onLinkPr).toHaveBeenCalledTimes(1);
  });

  it("exposes draft ready, close, convert to draft, update branch, and reopen actions by PR state", async () => {
    const onMarkReady = vi
      .fn<(link: ThreadPullRequestLink) => Promise<void>>()
      .mockResolvedValue(undefined);
    const onConvertToDraft = vi
      .fn<(link: ThreadPullRequestLink) => Promise<void>>()
      .mockResolvedValue(undefined);
    const onClose = vi
      .fn<(link: ThreadPullRequestLink) => Promise<void>>()
      .mockResolvedValue(undefined);
    const onReopen = vi
      .fn<(link: ThreadPullRequestLink) => Promise<void>>()
      .mockResolvedValue(undefined);
    const onUpdateBranch = vi
      .fn<(link: ThreadPullRequestLink) => Promise<void>>()
      .mockResolvedValue(undefined);

    const draftLink = makeLink(20, { state: "open", isDraft: true });
    const behindOpenLink = makeLink(21, { state: "open", mergeStateStatus: "BEHIND" });
    const closedLink = makeLink(22, { state: "closed" });

    render(
      <ThreadPrListSection
        projectId="p1"
        pullRequests={[draftLink, behindOpenLink, closedLink]}
        supportsMergeQueue
        onUnlink={vi.fn<() => Promise<void>>().mockResolvedValue(undefined)}
        onMarkReady={onMarkReady}
        onConvertToDraft={onConvertToDraft}
        onClose={onClose}
        onReopen={onReopen}
        onUpdateBranch={onUpdateBranch}
        onEnqueue={vi.fn<() => Promise<void>>().mockResolvedValue(undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Pull requests/ }));

    fireEvent.contextMenu(screen.getByRole("button", { name: /PR title 20/ }), {
      clientX: 100,
      clientY: 120,
    });
    expect(screen.queryByRole("menuitem", { name: "Add to merge queue" })).toBeNull();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Ready for review" }));
    await waitFor(() => expect(onMarkReady).toHaveBeenCalledWith(draftLink));

    fireEvent.contextMenu(screen.getByRole("button", { name: /PR title 21/ }), {
      clientX: 100,
      clientY: 160,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Update branch" }));
    await waitFor(() => expect(onUpdateBranch).toHaveBeenCalledWith(behindOpenLink));

    fireEvent.contextMenu(screen.getByRole("button", { name: /PR title 21/ }), {
      clientX: 100,
      clientY: 160,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Convert to draft" }));
    await waitFor(() => expect(onConvertToDraft).toHaveBeenCalledWith(behindOpenLink));

    fireEvent.contextMenu(screen.getByRole("button", { name: /PR title 21/ }), {
      clientX: 100,
      clientY: 160,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Close pull request" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(behindOpenLink));

    fireEvent.contextMenu(screen.getByRole("button", { name: /PR title 22/ }), {
      clientX: 100,
      clientY: 200,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reopen pull request" }));
    await waitFor(() => expect(onReopen).toHaveBeenCalledWith(closedLink));
  });

  it("handles closed draft PRs, blocks cross-repo PR controls, and opens the menu via Shift+F10", async () => {
    const onMarkReady = vi
      .fn<(link: ThreadPullRequestLink) => Promise<void>>()
      .mockResolvedValue(undefined);
    const onReopen = vi
      .fn<(link: ThreadPullRequestLink) => Promise<void>>()
      .mockResolvedValue(undefined);
    const onClose = vi
      .fn<(link: ThreadPullRequestLink) => Promise<void>>()
      .mockResolvedValue(undefined);

    const closedDraft = makeLink(30, { state: "closed", isDraft: true });
    const crossRepo = makeLink(31, {
      state: "draft",
      isDraft: true,
      repository: "other/repo",
    });

    render(
      <ThreadPrListSection
        projectId="p1"
        currentRepository="owner/repo"
        pullRequests={[closedDraft, crossRepo]}
        onUnlink={vi.fn<() => Promise<void>>().mockResolvedValue(undefined)}
        onMarkReady={onMarkReady}
        onReopen={onReopen}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Pull requests/ }));

    // Keyboard Shift+F10 opens the context menu on the closed draft row.
    const closedDraftRow = screen.getByRole("button", { name: /PR title 30/ });
    fireEvent.keyDown(closedDraftRow, { key: "F10", shiftKey: true });
    expect(
      await screen.findByRole("menuitem", { name: "Reopen pull request" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Ready for review" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Close pull request" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Reopen pull request" }));
    await waitFor(() => expect(onReopen).toHaveBeenCalledWith(closedDraft));

    // Cross-repo PR hides all mutation actions even when projectId matches, and shows its repo slug.
    expect(screen.getByText("other/repo")).toBeInTheDocument();
    fireEvent.contextMenu(screen.getByRole("button", { name: /PR title 31/ }), {
      clientX: 100,
      clientY: 160,
    });
    expect(await screen.findByRole("menuitem", { name: "Open review" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Ready for review" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Close pull request" })).toBeNull();
  });
});
