import type { ReactNode } from "react";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentStatusSchema, type Project, type Thread } from "@/shared/contracts";
import { HOME_PROJECT_ID } from "@/shared/homeScope";
import { useContinueInProviderStore } from "@/renderer/state/continueInProviderStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useThreadStickyPromptStore } from "@/renderer/state/threadStickyPromptStore";
import { useThreadTransferStore } from "@/renderer/state/threadTransferStore";
import type { RemoteServerRecord } from "@/renderer/state/remoteServers/types";
import { setConfirmThreadDelete } from "@/renderer/state/threadDeletePreference";
import { useWorktreeDeleteStore } from "@/renderer/state/worktreeDeleteStore";
import { useAppStore } from "@/renderer/state/appStore";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { CompactThreadHeader } from "./CompactThreadHeader";

const deleteThread = vi.hoisted(() =>
  vi.fn<typeof import("@/renderer/actions/threadActions").deleteThread>(),
);
vi.mock("@/renderer/actions/threadActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/actions/threadActions")>()),
  deleteThread,
}));

const transferCandidates = vi.hoisted(() =>
  vi.fn<(thread: Thread, members: readonly Project[]) => Project[]>(() => []),
);
vi.mock("@/renderer/actions/threadTransferActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/actions/threadTransferActions")>()),
  transferCandidateMembers: transferCandidates,
}));

vi.mock("@/renderer/components/mobileComposer/MobileCircleButton", () => ({
  MobileCircleButton: (props: {
    children: ReactNode;
    "aria-label": string;
    onPress?: () => void;
  }) => (
    <button type="button" aria-label={props["aria-label"]} onClick={props.onPress}>
      {props.children}
    </button>
  ),
}));

vi.mock("./ThreadHeaderStatus", () => ({
  ThreadHeaderStatusButton: () => <span data-testid="thread-status" />,
}));

const thread: Thread = {
  id: "thread-1",
  projectId: "project-1",
  title: "Casual greeting",
  agentKind: "claude",
  config: { model: "claude-sonnet-4-5" },
  status: "idle",
  attention: "none",
  canResumeWithConfig: false,
  archived: false,
  done: false,
  starred: false,
  createdAt: "2026-08-15T00:00:00.000Z",
  updatedAt: "2026-08-15T00:00:00.000Z",
};

const project = {
  id: "project-1",
  name: "Lightcode",
  location: { kind: "posix", path: "/work/lightcode" },
  remoteServerId: "desktop-1",
  remoteId: "remote-project-1",
  createdAt: "2026-08-15T00:00:00.000Z",
} as Project;

describe("CompactThreadHeader", () => {
  beforeEach(() => {
    deleteThread.mockClear();
    useSharedSettings.setState({ colorfulProjectBadges: false });
    useContinueInProviderStore.setState({ requestedThreadId: null });
    useThreadTransferStore.setState({ sourceThreadId: null });
    useThreadStickyPromptStore.setState({ entries: {} });
    transferCandidates.mockReset();
    transferCandidates.mockReturnValue([]);
    useRemoteServersStore.setState({
      servers: [{ desktopId: "desktop-1", label: "Poracode on MacBook 16" }],
      runtime: { "desktop-1": { status: "online", projects: [], threads: [] } },
    } as never);
  });

  afterEach(() => {
    cleanup();
    useSharedSettings.setState({ colorfulProjectBadges: false });
    useThreadStickyPromptStore.setState({ entries: {} });
  });

  it("shows the project and hosting machine beneath the thread title", () => {
    const { container, getByText, queryByTestId, rerender } = render(
      <CompactThreadHeader thread={thread} project={project} />,
    );

    expect(getByText("Casual greeting")).toBeInTheDocument();
    const projectLine = getByText("Lightcode").parentElement;
    expect(projectLine).toHaveTextContent("LightcodeMacBook 16");
    expect(queryByTestId("thread-status")).not.toBeInTheDocument();

    const neutralBadge = container.querySelector("[data-project-monogram]");
    expect(neutralBadge).toHaveAttribute("data-project-monogram", "neutral");
    expect(neutralBadge).toHaveTextContent("L");
    expect(neutralBadge?.className).toContain("size-2.5");
    expect(neutralBadge?.className).toContain("rounded-[3px]");
    expect(neutralBadge?.className).toContain("text-[7px]");
    expect(neutralBadge?.className).not.toContain("rounded-[4px]");

    act(() => {
      useSharedSettings.setState({ colorfulProjectBadges: true });
    });
    rerender(<CompactThreadHeader thread={thread} project={project} />);
    const colorfulBadge = container.querySelector("[data-project-monogram]");
    expect(colorfulBadge?.getAttribute("data-project-monogram")).not.toBe("neutral");
    expect(colorfulBadge?.className).toContain("text-white");
  });

  it("asks for confirmation before deleting from the thread header", () => {
    const { closeDialog } = useWorktreeDeleteStore.getState();
    closeDialog();
    setConfirmThreadDelete(true);
    const { getByRole } = render(<CompactThreadHeader thread={thread} project={project} />);

    try {
      fireEvent.click(getByRole("button", { name: "Thread actions" }));
      fireEvent.click(getByRole("button", { name: "Delete Thread" }));

      expect(deleteThread).not.toHaveBeenCalled();
      expect(useWorktreeDeleteStore.getState().dialog).toMatchObject({
        kind: "single-thread",
        threadId: thread.id,
        projectId: project.id,
      });
    } finally {
      closeDialog();
    }
  });

  it("hands off only with an available provider and operate scope on the thread's desktop", async () => {
    const owner: RemoteServerRecord = {
      desktopId: "desktop-1",
      label: "MacBook 16",
      endpoint: "https://desktop-1.test",
      accessToken: "test-owner",
      scopes: ["session:read", "session:operate"],
    };
    const provider = (kind: string) =>
      agentStatusSchema.parse({
        kind,
        label: kind,
        installed: true,
        authState: "authenticated",
        capabilities: {},
      });
    const current = provider("claude");
    const alternative = provider("codex");
    const online = { status: "online" as const, projects: [], threads: [] };
    useRemoteServersStore.setState({
      servers: [owner, { ...owner, desktopId: "desktop-2", endpoint: "https://desktop-2.test" }],
      runtime: {
        "desktop-1": {
          ...online,
          agentStatuses: { windows: [current], wsl: [], updatedAt: thread.updatedAt },
        },
        "desktop-2": {
          ...online,
          agentStatuses: { windows: [alternative], wsl: [], updatedAt: thread.updatedAt },
        },
      },
    });
    const pairedThread = {
      ...thread,
      id: "remote:desktop-1:thread:thread-1",
      remoteServerId: "desktop-1",
    };
    const { getByRole, queryByRole } = render(
      <CompactThreadHeader thread={pairedThread} project={project} />,
    );
    fireEvent.click(getByRole("button", { name: "Thread actions" }));
    const handoff = { name: "Continue in another provider" };
    expect(queryByRole("button", handoff)).not.toBeInTheDocument();

    await act(async () => {
      useRemoteServersStore.setState((state) => ({
        servers: state.servers.map((server) =>
          server.desktopId === owner.desktopId ? { ...server, scopes: ["session:read"] } : server,
        ),
        runtime: {
          ...state.runtime,
          "desktop-1": {
            ...online,
            agentStatuses: {
              windows: [current, alternative],
              wsl: [],
              updatedAt: thread.updatedAt,
            },
          },
        },
      }));
    });
    expect(queryByRole("button", handoff)).not.toBeInTheDocument();

    await act(async () => {
      useRemoteServersStore.setState((state) => ({
        servers: state.servers.map((server) =>
          server.desktopId === owner.desktopId ? owner : server,
        ),
      }));
    });
    fireEvent.click(getByRole("button", handoff));
    expect(useContinueInProviderStore.getState().requestedThreadId).toBe(pairedThread.id);
    expect(queryByRole("dialog", { name: "Thread actions" })).not.toBeInTheDocument();
    useContinueInProviderStore.getState().clear(pairedThread.id);
  });

  it("offers Move to another machine only to a chat thread whose project reaches another host", () => {
    transferCandidates.mockReturnValue([project]);
    const { getByRole, queryByRole, unmount } = render(
      <CompactThreadHeader thread={thread} project={project} />,
    );
    fireEvent.click(getByRole("button", { name: "Thread actions" }));
    // A terminal-presentation thread cannot move, even with another machine available.
    expect(queryByRole("button", { name: "Move to another machine" })).not.toBeInTheDocument();
    unmount();

    transferCandidates.mockReturnValue([]);
    const chat = { ...thread, presentationMode: "gui" as const };
    const alone = render(<CompactThreadHeader thread={chat} project={project} />);
    fireEvent.click(alone.getByRole("button", { name: "Thread actions" }));
    expect(
      alone.queryByRole("button", { name: "Move to another machine" }),
    ).not.toBeInTheDocument();
  });

  it("requests the machine move from the thread actions sheet and closes it", () => {
    transferCandidates.mockReturnValue([project]);
    const chat = { ...thread, presentationMode: "gui" as const };
    const { getByRole, queryByRole } = render(
      <CompactThreadHeader thread={chat} project={project} />,
    );
    fireEvent.click(getByRole("button", { name: "Thread actions" }));
    fireEvent.click(getByRole("button", { name: "Move to another machine" }));
    expect(useThreadTransferStore.getState().sourceThreadId).toBe(chat.id);
    expect(queryByRole("dialog", { name: "Thread actions" })).not.toBeInTheDocument();
  });

  it("swaps the compact header title to a full-row tap target and jumps back on press", () => {
    const onScrollToPrompt = vi.fn<() => void>();
    const { container, getByRole, queryByRole } = render(
      <CompactThreadHeader thread={thread} project={project} />,
    );
    expect(container.querySelector("span div")).toBeNull();

    act(() => {
      useThreadStickyPromptStore.getState().setPrompt(thread.id, Symbol("compact"), {
        itemId: "prompt-1",
        preview: "Compact prompt preview",
        pieces: [],
        promptNumber: 1,
        totalPrompts: 5,
        onScrollToPrompt,
      });
    });

    const button = getByRole("button", { name: "Scroll to prompt: Compact prompt preview" });
    expect(button).toHaveTextContent("Compact prompt preview1/5");
    expect(button).toHaveClass("min-h-[var(--m-tap-min)]");
    expect(button.querySelector("div")).toBeNull();

    // Swapping to prompt-2 keeps the interactive button mounted instead of dropping focus/press.
    act(() => {
      useThreadStickyPromptStore.getState().setPrompt(thread.id, Symbol("compact"), {
        itemId: "prompt-2",
        preview: "Second compact prompt",
        pieces: [],
        promptNumber: 2,
        totalPrompts: 5,
        onScrollToPrompt,
      });
    });
    const updatedButton = getByRole("button", { name: "Scroll to prompt: Second compact prompt" });
    expect(updatedButton).toBe(button);
    expect(updatedButton).toHaveTextContent("Second compact prompt2/5");

    fireEvent.click(updatedButton);
    expect(onScrollToPrompt).toHaveBeenCalledOnce();

    // Opening Rename while scrolled past a prompt still opens the rename input cleanly.
    fireEvent.click(getByRole("button", { name: "Thread actions" }));
    fireEvent.click(getByRole("button", { name: "Rename" }));
    expect(getByRole("textbox", { name: "Rename thread" })).toBeInTheDocument();

    act(() => {
      useThreadStickyPromptStore.setState({ entries: {} });
    });
    expect(queryByRole("button", { name: "Scroll to prompt: Second compact prompt" })).toBeNull();
  });

  it("renders scrolled prompt without swap animation when animate is false", () => {
    const { container, getByRole } = render(
      <CompactThreadHeader thread={thread} project={project} />,
    );
    act(() => {
      useThreadStickyPromptStore.getState().setPrompt(
        thread.id,
        Symbol("compact-no-anim"),
        {
          itemId: "prompt-init",
          preview: "Initial compact prompt",
          pieces: [],
          promptNumber: 2,
          totalPrompts: 4,
          onScrollToPrompt: vi.fn<() => void>(),
        },
        { animate: false },
      );
    });
    const button = getByRole("button", { name: "Scroll to prompt: Initial compact prompt" });
    expect(button).toHaveTextContent("Initial compact prompt2/4");
    expect(container.querySelector(".poracode-header-swap-in-up")).toBeNull();
    expect(container.querySelector(".poracode-header-swap-out-up")).toBeNull();
  });

  it("disables worktree-dependent sheet actions while worktree provisioning is pending", () => {
    const launchingThread: Thread = {
      ...thread,
      status: "launching",
      presentationMode: "gui",
    };
    useAppStore.setState({
      threads: [launchingThread],
      provisioningWorktreeThreadIds: { [launchingThread.id]: true },
    });
    try {
      const { getByRole } = render(
        <CompactThreadHeader thread={launchingThread} project={project} />,
      );
      fireEvent.click(getByRole("button", { name: "Thread actions" }));
      expect(getByRole("button", { name: "Files" })).toHaveAttribute("aria-disabled", "true");
      expect(getByRole("button", { name: "Git" })).toHaveAttribute("aria-disabled", "true");
      expect(getByRole("button", { name: "Open terminal" })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      expect(getByRole("button", { name: "Move to worktree with changes" })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      expect(getByRole("button", { name: "Move to clean worktree" })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
    } finally {
      useAppStore.setState({ threads: [], provisioningWorktreeThreadIds: {} });
    }
  });

  it("exposes Files and Git destinations in compact thread actions", () => {
    const { getByRole } = render(<CompactThreadHeader thread={thread} project={project} />);

    fireEvent.click(getByRole("button", { name: "Thread actions" }));
    expect(getByRole("button", { name: "Files" })).toBeInTheDocument();
    expect(getByRole("button", { name: "Git" })).toBeInTheDocument();
  });

  it("hides Files and Git destinations for Home project threads", () => {
    const homeThread: Thread = { ...thread, projectId: HOME_PROJECT_ID };
    const homeProject: Project = { ...project, id: HOME_PROJECT_ID, name: "Home" };
    const { getByRole, queryByRole } = render(
      <CompactThreadHeader thread={homeThread} project={homeProject} />,
    );

    fireEvent.click(getByRole("button", { name: "Thread actions" }));
    expect(queryByRole("button", { name: "Files" })).toBeNull();
    expect(queryByRole("button", { name: "Git" })).toBeNull();
  });
});
