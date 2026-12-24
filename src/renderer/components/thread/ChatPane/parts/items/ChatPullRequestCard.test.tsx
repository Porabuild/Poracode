import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GhGetPrDetailsResult, PrData } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { ChatExternalLink } from "./ChatExternalLink";
import { useChatPullRequestStore } from "./chatPullRequestStore";

const bridge = vi.hoisted(() => ({
  windowKind: "main",
  ghGetPrDetails: vi.fn<(input: { prNumber: number }) => Promise<unknown>>(),
  resolveLinkMetadata: vi.fn<() => Promise<{ title: string | null; description: string | null }>>(),
}));

vi.mock("@/renderer/bridge", async (original) => ({
  ...(await original<typeof import("@/renderer/bridge")>()),
  readBridge: () => bridge,
}));

const href = "https://github.com/acme/widgets/pull/42";

function prData(overrides: Partial<PrData> = {}): PrData {
  return {
    number: 42,
    state: "open",
    title: "Speed up picker",
    url: "https://github.com/Acme/Widgets/pull/42",
    baseBranch: "main",
    isDraft: false,
    updatedAt: "2026-01-02T00:00:00Z",
    ...overrides,
  };
}

function details(pr: PrData, mergedAt?: string): GhGetPrDetailsResult {
  return {
    pr,
    details: {
      number: pr.number,
      title: pr.title,
      body: "",
      author: { login: "dev" },
      baseBranch: "main",
      headBranch: "feature",
      additions: 486,
      deletions: 44,
      changedFiles: 15,
      createdAt: "2026-01-01T00:00:00Z",
      ...(mergedAt ? { mergedAt } : {}),
      commits: [],
      comments: [],
      reviews: [],
      checks: [],
    },
  };
}

function hover(link: HTMLElement) {
  fireEvent.pointerMove(document.body, { pointerType: "mouse" });
  fireEvent.mouseEnter(link);
  fireEvent.pointerEnter(link.parentElement!, { pointerType: "mouse" });
}

function renderLink(target = href) {
  return render(
    <ChatExternalLink href={target} resolveTitle>
      {target}
    </ChatExternalLink>,
  );
}

describe("pull request badge and hover card", () => {
  beforeEach(() => {
    bridge.ghGetPrDetails.mockReset();
    bridge.resolveLinkMetadata.mockReset().mockResolvedValue({ title: null, description: null });
    useChatPullRequestStore.setState({ entries: {} });
    useAppStore.setState({
      projects: [
        {
          id: "p",
          name: "checkout",
          location: { kind: "posix", path: "/repo" },
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    });
    useGitStore.setState({
      prData: {},
      ghAvailable: {},
      statuses: {
        p: {
          isRepo: true,
          branch: "main",
          tracking: "",
          hasRemote: true,
          ahead: 0,
          behind: 0,
          staged: [],
          unstaged: [],
          totalInsertions: 0,
          totalDeletions: 0,
          remoteInfo: {
            platform: "github",
            owner: "Acme",
            repo: "Widgets",
            url: "https://github.com/Acme/Widgets.git",
          },
        },
      },
    });
  });
  afterEach(() => {
    // Unmount first: a badge that loses its project falls back to the cached page request.
    cleanup();
    useAppStore.setState({ projects: [] });
    useGitStore.setState({ statuses: {}, prData: {}, ghAvailable: {} });
    useRemoteServersStore.setState({ runtime: {} });
  });

  it("shows live state, author and size without reading the page", async () => {
    bridge.ghGetPrDetails.mockResolvedValue(
      details(prData({ state: "merged" }), "2026-01-02T00:00:00Z"),
    );
    const { container } = renderLink();

    const link = await screen.findByRole("link", { name: /#42 Speed up picker$/ });
    expect(link).toHaveAccessibleName("Merged #42 Speed up picker");
    expect(container.querySelector(".lucide-git-merge")).toBeInTheDocument();
    hover(link);
    expect(await screen.findByText("Merged")).toBeInTheDocument();
    expect(screen.getByText("acme/widgets #42")).toBeInTheDocument();
    expect(screen.getByText("dev")).toBeInTheDocument();
    expect(screen.getByText("+486")).toBeInTheDocument();
    expect(screen.getByText("-44")).toBeInTheDocument();
    expect(screen.getByText("15 files")).toBeInTheDocument();
    expect(bridge.resolveLinkMetadata).not.toHaveBeenCalled();
    // A merged pull request is final, so previewing it asks for nothing more.
    expect(bridge.ghGetPrDetails).toHaveBeenCalledTimes(1);
  });

  it("asks once for a pull request linked several times", async () => {
    bridge.ghGetPrDetails.mockResolvedValue(details(prData()));
    render(
      <>
        <ChatExternalLink href={href}>First</ChatExternalLink>
        <ChatExternalLink href={`${href}/files`}>Second</ChatExternalLink>
      </>,
    );
    await waitFor(() =>
      expect(document.querySelectorAll(".lucide-git-pull-request.text-success")).toHaveLength(2),
    );
    expect(bridge.ghGetPrDetails).toHaveBeenCalledTimes(1);
  });

  it("skips queued requests for badges that left the screen", async () => {
    const answers: Array<() => void> = [];
    bridge.ghGetPrDetails.mockImplementation(
      () => new Promise((_, reject) => answers.push(() => reject(new Error("offline")))),
    );
    const { unmount } = render(
      <>
        {[1, 2, 3, 4, 5].map((number) => (
          <ChatExternalLink key={number} href={`https://github.com/acme/widgets/pull/${number}`}>
            {number}
          </ChatExternalLink>
        ))}
      </>,
    );
    expect(bridge.ghGetPrDetails).toHaveBeenCalledTimes(2);
    unmount();
    await act(async () => answers.forEach((answer) => answer()));
    expect(bridge.ghGetPrDetails).toHaveBeenCalledTimes(2);

    // Scrolling back asks again.
    bridge.ghGetPrDetails.mockResolvedValue(
      details(prData({ number: 3, url: href.replace("42", "3") })),
    );
    renderLink(href.replace("42", "3"));
    expect(await screen.findByRole("link", { name: /#3 Speed up picker$/ })).toBeInTheDocument();
  });

  it("follows a merge the app observed after the badge loaded", async () => {
    bridge.ghGetPrDetails.mockResolvedValue(details(prData()));
    const { container } = renderLink();
    await screen.findByRole("link", { name: /#42 Speed up picker$/ });
    expect(container.querySelector(".lucide-git-merge")).toBeNull();
    act(() => useGitStore.getState().setPrData("/worktree", prData({ state: "merged" })));
    expect(container.querySelector(".lucide-git-merge")).toBeInTheDocument();
  });

  it("rejects an answer for another repository and uses the page instead", async () => {
    bridge.ghGetPrDetails.mockResolvedValue(
      details(prData({ title: "Wrong", url: "https://github.com/upstream/widgets/pull/42" })),
    );
    bridge.resolveLinkMetadata.mockResolvedValue({
      title: "Right by dev · Pull Request #42 · acme/widgets",
      description: "What it changes",
    });
    renderLink(`${href}?case=fork`);
    const link = await screen.findByRole("link", { name: "#42 Right" });
    hover(link);
    expect(await screen.findByText("What it changes")).toBeInTheDocument();
    expect(screen.getByText("dev")).toBeInTheDocument();
    expect(screen.queryByText("Open")).toBeNull();
  });

  it.each([
    ["the request fails", () => Promise.reject(new Error("gh is missing"))],
    [
      "an older host leaves out the core state",
      () => Promise.resolve({ details: details(prData()).details }),
    ],
  ])("uses the page when %s", async (_name, answer) => {
    bridge.ghGetPrDetails.mockImplementation(answer);
    bridge.resolveLinkMetadata.mockResolvedValue({ title: "Plain title", description: null });
    renderLink(`${href}?case=${_name.length}`);
    expect(await screen.findByRole("link", { name: "#42 Plain title" })).toBeInTheDocument();
  });

  it("prefers whichever side changed last when only the checks moved", async () => {
    act(() => useGitStore.getState().setPrData("/worktree", prData({ checksStatus: "PENDING" })));
    bridge.ghGetPrDetails.mockResolvedValue(details(prData({ checksStatus: "SUCCESS" })));
    renderLink();
    expect(screen.getByRole("link")).toHaveAccessibleName(/^Checks pending/);
    await waitFor(() => expect(screen.getByRole("link")).toHaveAccessibleName(/^Checks passed/));
    act(() => useGitStore.getState().setPrData("/worktree", prData({ checksStatus: "FAILURE" })));
    expect(screen.getByRole("link")).toHaveAccessibleName(/^Checks failed/);
  });

  it("loads once the project's remote is known and keeps the result when it goes away", async () => {
    const { statuses } = useGitStore.getState();
    act(() => useGitStore.setState({ statuses: {} }));
    bridge.ghGetPrDetails.mockResolvedValue(details(prData()));
    renderLink();
    expect(bridge.ghGetPrDetails).not.toHaveBeenCalled();
    await act(async () => useGitStore.setState({ statuses }));
    await screen.findByRole("link", { name: /#42 Speed up picker$/ });
    act(() => useGitStore.setState({ ghAvailable: { p: false } }));
    expect(screen.getByRole("link", { name: /^Open #42 Speed up picker$/ })).toBeInTheDocument();
  });

  it("loads when the paired host comes online", async () => {
    const [project] = useAppStore.getState().projects;
    useAppStore.setState({ projects: [{ ...project!, remoteServerId: "remote" }] });
    bridge.ghGetPrDetails.mockResolvedValue(details(prData()));
    renderLink();
    expect(bridge.ghGetPrDetails).not.toHaveBeenCalled();
    await act(async () => {
      useRemoteServersStore.setState({
        runtime: { remote: { status: "online", projects: [], threads: [] } },
      });
    });
    expect(await screen.findByRole("link", { name: /#42 Speed up picker$/ })).toBeInTheDocument();
  });

  it("uses the page for a repository that is not a project", async () => {
    bridge.resolveLinkMetadata.mockResolvedValue({
      title: "Elsewhere by dev · Pull Request #7 · other/repo",
      description: null,
    });
    renderLink("https://github.com/other/repo/pull/7");
    expect(await screen.findByRole("link", { name: "#7 Elsewhere" })).toBeInTheDocument();
    expect(bridge.ghGetPrDetails).not.toHaveBeenCalled();
  });
});
