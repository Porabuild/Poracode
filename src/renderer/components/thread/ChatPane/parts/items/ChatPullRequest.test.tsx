import { fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { EditContextMenuHost } from "@/renderer/components/common/EditContextMenuHost";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { setOpenChatPullRequests } from "@/renderer/state/chatPullRequestPreference";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import * as clientSurface from "@/renderer/clientSurface";
import * as clientRuntime from "@/renderer/clientRuntime";
import { ChatExternalLink } from "./ChatExternalLink";

const bridge = vi.hoisted(() => ({
  windowKind: "main",
  openExternal: vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined),
  openExternalNative: vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined),
  resolveLinkMetadata: vi
    .fn<() => Promise<{ title: null; description: null }>>()
    .mockResolvedValue({ title: null, description: null }),
}));

vi.mock("@/renderer/bridge", async (original) => ({
  ...(await original<typeof import("@/renderer/bridge")>()),
  readBridge: () => bridge,
}));

const pr = "https://github.com/acme/widgets/pull/42";
function link(href = pr) {
  render(
    <>
      <ChatExternalLink href={href}>See PR</ChatExternalLink>
      <EditContextMenuHost />
    </>,
  );
  return screen.getByRole("link", { name: "See PR" });
}

describe("GitHub links in chat", () => {
  beforeEach(() => {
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
      ghAvailable: {},
    });
  });
  afterEach(() => {
    bridge.windowKind = "main";
    vi.restoreAllMocks();
    vi.clearAllMocks();
    usePanelStore.getState().closePullRequestsOverlay();
    useAppStore.setState({ projects: [] });
    useGitStore.setState({ statuses: {}, ghAvailable: {} });
    useRemoteServersStore.setState({ runtime: {} });
    localStorage.clear();
  });

  it("opens an unlisted PR by number without targeting the checked-out branch", () => {
    fireEvent.click(link(pr + "/?ref=chat"));
    expect(usePanelStore.getState().prReviewContext).toEqual({
      projectId: "p",
      prNumber: 42,
      prKey: expect.stringContaining("#42"),
      skipLocalSync: true,
    });
    expect(bridge.openExternal).not.toHaveBeenCalled();
  });

  it.each([
    pr + "/files",
    pr + "#issuecomment-1",
    pr + "0.patch",
    pr.replace("42", "0"),
    pr.replace("42", "9007199254740992"),
    pr.replace("/pull/", "/issues/"),
    pr.replace("acme", "elsewhere"),
    pr.replace("github.com", "github.com.example"),
    pr.replace("github.com", "github.com:9090"),
    pr.replace("github.com", "user@github.com"),
  ])("preserves the normal destination for %s", (href) => {
    fireEvent.click(link(href));
    expect(bridge.openExternal).toHaveBeenCalledWith(href);
    expect(usePanelStore.getState().prReviewContext).toBeNull();
  });

  it("matches a paired project only while its host is reachable", () => {
    useAppStore.setState({
      projects: [{ ...useAppStore.getState().projects[0]!, remoteServerId: "remote" }],
    });
    const anchor = link();
    fireEvent.click(anchor);
    expect(bridge.openExternal).toHaveBeenCalledWith(pr);
    useRemoteServersStore.setState({
      runtime: { remote: { status: "online", projects: [], threads: [] } },
    });
    fireEvent.click(anchor);
    expect(usePanelStore.getState().prReviewContext?.projectId).toBe("p");
    expect(bridge.openExternal).toHaveBeenCalledTimes(1);
  });

  it.each(["thread", "sideChat", "sidebar"])(
    "keeps links usable without a review overlay in %s",
    (surface) => {
      if (surface === "sidebar")
        vi.spyOn(clientSurface, "isChatSidebarSurface").mockReturnValue(true);
      else bridge.windowKind = surface;
      const anchor = link();
      fireEvent.click(anchor);
      expect(bridge.openExternal).toHaveBeenCalledWith(pr);
      expect(usePanelStore.getState().prReviewContext).toBeNull();
      fireEvent.contextMenu(anchor);
      expect(screen.queryByRole("menuitem", { name: "Review PR" })).toBeNull();
    },
  );

  it("falls back when GitHub is unavailable", () => {
    useGitStore.setState({ ghAvailable: { p: false } });
    fireEvent.click(link());
    expect(bridge.openExternal).toHaveBeenCalledWith(pr);
  });

  it("keeps one-off review, browser and copy actions even after opting out", async () => {
    vi.spyOn(clientRuntime, "hasAnyClientBridge").mockReturnValue(true);
    vi.spyOn(clientRuntime, "hasClientCapability").mockReturnValue(true);
    vi.spyOn(clientRuntime, "isBrowserClientRuntime").mockReturnValue(false);
    const anchor = link();
    setOpenChatPullRequests(false);
    fireEvent.click(anchor);
    expect(bridge.openExternal).toHaveBeenCalledWith(pr);
    fireEvent.contextMenu(screen.getByText("See PR"));
    expect(await screen.findByRole("menuitem", { name: "Copy link" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Open in Poracode browser" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in system browser" }));
    expect(bridge.openExternalNative).toHaveBeenCalledWith(pr);
    expect(usePanelStore.getState().prReviewContext).toBeNull();
    fireEvent.contextMenu(anchor);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Review PR" }));
    expect(usePanelStore.getState().prReviewContext?.prNumber).toBe(42);
  });
});
