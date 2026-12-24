// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Project, PullRequestSummary, ThreadPullRequestLink } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { LinkPrModal } from "./LinkPrModal";

const project: Project = {
  id: "p1",
  name: "Poracode",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-10-01T00:00:00.000Z",
};

const sampleSummary: PullRequestSummary = {
  repository: "owner/repo",
  headBranch: "feat/queue",
  reviewRequested: false,
  additions: 10,
  deletions: 2,
  pr: {
    number: 123,
    title: "Queue status support",
    url: "https://github.com/owner/repo/pull/123",
    state: "open",
    isDraft: false,
    baseBranch: "main",
    updatedAt: "2026-10-01T00:00:00.000Z",
  },
};

describe("LinkPrModal", () => {
  it("accepts a leading #, submits on Enter, supports GitLab/Bitbucket URLs, and shows empty search copy", async () => {
    const onLink = vi
      .fn<(link: ThreadPullRequestLink) => Promise<void>>()
      .mockResolvedValue(undefined);
    const onOpenChange = vi.fn<(open: boolean) => void>();

    const { unmount } = render(
      <LinkPrModal
        isOpen
        onOpenChange={onOpenChange}
        project={project}
        repository="owner/repo"
        linkable={{ pullRequests: [sampleSummary], loading: false, error: null }}
        linkedNumbers={new Set()}
        onLink={onLink}
      />,
    );

    const row = screen.getByRole("button", { name: /Queue status support/ });
    expect(row.className).toContain("rounded-3xl");
    expect(row).toHaveTextContent("feat/queue");

    const search = screen.getByPlaceholderText("Filter by #number, title, or branch");
    fireEvent.change(search, { target: { value: "does-not-exist" } });
    expect(screen.getByText("No matching pull requests.")).toBeInTheDocument();

    const manualInput = screen.getByPlaceholderText(
      "#123 or https://github.com/owner/repo/pull/123",
    );
    fireEvent.change(manualInput, { target: { value: "#123" } });
    fireEvent.keyDown(manualInput, { key: "Enter" });
    await waitFor(() =>
      expect(onLink).toHaveBeenCalledWith(
        expect.objectContaining({ number: 123, source: "manual" }),
      ),
    );
    unmount();

    onLink.mockClear();
    render(
      <LinkPrModal
        isOpen
        onOpenChange={onOpenChange}
        project={project}
        repository="owner/repo"
        linkable={{ pullRequests: [], loading: false, error: null }}
        linkedNumbers={new Set()}
        onLink={onLink}
      />,
    );

    const urlInput = screen.getByPlaceholderText("#123 or https://github.com/owner/repo/pull/123");
    fireEvent.change(urlInput, {
      target: { value: "https://gitlab.example.com/group/sub/repo/-/merge_requests/45" },
    });
    fireEvent.keyDown(urlInput, { key: "Enter" });
    await waitFor(() =>
      expect(onLink).toHaveBeenCalledWith(
        expect.objectContaining({
          repository: "group/sub/repo",
          number: 45,
          source: "manual",
        }),
      ),
    );

    onLink.mockClear();
    fireEvent.change(urlInput, {
      target: { value: "https://bitbucket.org/team/repo/pull-requests/78" },
    });
    fireEvent.keyDown(urlInput, { key: "Enter" });
    await waitFor(() =>
      expect(onLink).toHaveBeenCalledWith(
        expect.objectContaining({
          repository: "team/repo",
          number: 78,
          source: "manual",
        }),
      ),
    );
  });
});
