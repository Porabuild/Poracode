import "@/renderer/testUtils/clientDraftDatabase";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import { closeAllPanels } from "@/renderer/actions/panelActions";
import { AppProvider } from "@/renderer/components/ui/provider";
import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { ThreadToolRail } from "./ThreadToolRail";

const project: Project = {
  id: "project-1",
  name: "Repository",
  location: { kind: "windows", path: "C:/repo" },
  createdAt: "2026-10-19",
} as Project;

const thread: Thread = {
  id: "thread-tools",
  projectId: project.id,
  title: "Tools thread",
  agentKind: "codex",
  config: { model: "gpt-5.4" },
  status: "idle",
  attention: "none",
  canResumeWithConfig: true,
  archived: false,
  done: false,
  starred: false,
  worktreePath: "C:/repo/worktree",
  worktreeBranch: "feature",
  sessionRef: { providerSessionId: "session-one", discoveredAt: "2026-10-19" },
  createdAt: "2026-10-19",
  updatedAt: "2026-10-19",
};

const otherThread: Thread = { ...thread, id: "thread-tools-other", title: "Other tools thread" };

function renderRail() {
  return render(
    <AppProvider>
      <input aria-label="composer" />
      <ThreadToolRail threadId={thread.id} projectId={project.id} paneCount={2} />
    </AppProvider>,
  );
}

const settle = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

beforeEach(() => {
  closeAllPanels();
  usePanelStore.setState({
    rightPanelTab: "git",
    threadDocksPanelOpen: false,
    threadDocksFocus: null,
    threadDocksReturnThreadId: null,
  });
  useAppStore.setState({
    projects: [project],
    threads: [thread],
    view: { kind: "thread", panes: [thread.id] },
    focusedPaneId: thread.id,
    provisioningWorktreeThreadIds: {},
  });
});

afterEach(() => {
  delete document.documentElement.dataset.poracodeDragActive;
});

describe("ThreadToolRail header menu", () => {
  it("opens on hover as a nonmodal popover without moving composer focus", async () => {
    renderRail();
    const input = screen.getByRole("textbox", { name: "composer" });
    const launcher = screen.getByRole("button", { name: "Show thread tools" });
    input.focus();

    fireEvent.pointerEnter(launcher, { pointerType: "mouse" });

    const menu = await screen.findByRole("menu");
    expect(input).toHaveFocus();
    expect(screen.queryByTestId("underlay")).toBeNull();
    expect(menu).toBeInTheDocument();
  });

  it("moves focus into the menu for an explicit keyboard open", async () => {
    renderRail();
    const launcher = screen.getByRole("button", { name: "Show thread tools" });
    launcher.focus();

    fireEvent.keyDown(launcher, { key: "Enter", code: "Enter" });

    const menu = await screen.findByRole("menu");
    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
  });

  it("does not hover-open for touch pointers or during a pane drag", async () => {
    renderRail();
    const launcher = screen.getByRole("button", { name: "Show thread tools" });

    fireEvent.pointerEnter(launcher, { pointerType: "touch" });
    fireEvent.mouseEnter(launcher);
    await settle(300);
    expect(screen.queryByRole("menu")).toBeNull();

    document.documentElement.dataset.poracodeDragActive = "true";
    fireEvent.pointerEnter(launcher, { pointerType: "mouse" });
    fireEvent.mouseEnter(launcher);
    await settle(300);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("lets a hover-open menu preview Thread info without opening the panel", async () => {
    renderRail();
    const input = screen.getByRole("textbox", { name: "composer" });
    const launcher = screen.getByRole("button", { name: "Show thread tools" });
    input.focus();

    fireEvent.pointerEnter(launcher, { pointerType: "mouse" });
    const menu = await screen.findByRole("menu");
    expect(screen.queryByTestId("underlay")).toBeNull();

    const info = within(menu).getByRole("menuitem", { name: "Thread info" });
    expect(within(info).queryByRole("button")).toBeNull();
    fireEvent.pointerMove(document.body, { pointerType: "mouse" });
    fireEvent.pointerEnter(info, { pointerType: "mouse" });

    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Repository");
    expect(tooltip).toHaveTextContent("feature");
    expect(info).toHaveFocus();
    expect(info).toHaveAccessibleDescription(/Repository/);
    expect(within(tooltip).queryByRole("button")).toBeNull();
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(false);

    fireEvent.click(info);

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(usePanelStore.getState()).toMatchObject({
      threadDocksPanelOpen: true,
      rightPanelTab: "docks",
    });
  });

  it("closes a hover-opened Thread info preview with the menu on Escape", async () => {
    renderRail();
    const launcher = screen.getByRole("button", { name: "Show thread tools" });

    fireEvent.pointerEnter(launcher, { pointerType: "mouse" });
    const menu = await screen.findByRole("menu");
    const info = within(menu).getByRole("menuitem", { name: "Thread info" });
    fireEvent.pointerMove(document.body, { pointerType: "mouse" });
    fireEvent.pointerEnter(info, { pointerType: "mouse" });
    const tooltip = await screen.findByRole("tooltip");
    expect(info).toHaveFocus();
    expect(info).toHaveAccessibleDescription(/Repository/);
    expect(tooltip.id).toBe(info.getAttribute("aria-describedby"));

    fireEvent.keyDown(info, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("leaves every split pane without a launcher while the right panel is open", () => {
    useAppStore.setState({
      threads: [thread, otherThread],
      view: { kind: "thread", panes: [thread.id, otherThread.id] },
      focusedPaneId: thread.id,
    });
    render(
      <AppProvider>
        <ThreadToolRail threadId={thread.id} projectId={project.id} paneCount={2} />
        <ThreadToolRail threadId={otherThread.id} projectId={project.id} paneCount={2} />
      </AppProvider>,
    );
    expect(screen.getAllByRole("button", { name: "Show thread tools" })).toHaveLength(2);

    act(() => usePanelStore.setState({ threadDocksPanelOpen: true, rightPanelTab: "docks" }));
    expect(screen.queryByRole("button", { name: "Show thread tools" })).toBeNull();

    act(() => closeAllPanels());
    expect(screen.getAllByRole("button", { name: "Show thread tools" })).toHaveLength(2);
  });

  it("moves focus to the opened panel after a keyboard menu action", async () => {
    render(
      <AppProvider>
        <ThreadToolRail threadId={thread.id} projectId={project.id} paneCount={2} />
        <div data-panel-tabs="">
          <button type="button" data-tab-active="true">
            Active tab
          </button>
        </div>
      </AppProvider>,
    );
    const launcher = screen.getByRole("button", { name: "Show thread tools" });
    launcher.focus();
    fireEvent.keyDown(launcher, { key: "Enter", code: "Enter" });
    const info = await screen.findByRole("menuitem", { name: "Thread info" });
    act(() => info.focus());
    fireEvent.keyDown(info, { key: "Enter" });

    await waitFor(() => expect(screen.getByRole("button", { name: "Active tab" })).toHaveFocus());
    expect(screen.queryByRole("button", { name: "Show thread tools" })).toBeNull();
  });

  it("opens Thread info for the menu's pane on keyboard activation", async () => {
    useAppStore.setState({
      threads: [thread, otherThread],
      view: { kind: "thread", panes: [otherThread.id, thread.id] },
      focusedPaneId: otherThread.id,
    });
    renderRail();
    fireEvent.click(screen.getByRole("button", { name: "Show thread tools" }));
    const info = await screen.findByRole("menuitem", { name: "Thread info" });

    act(() => info.focus());
    const tooltip = await screen.findByRole("tooltip");
    expect(info).toHaveFocus();
    expect(info).toHaveAccessibleDescription(/Repository/);
    expect(tooltip.id).toBe(info.getAttribute("aria-describedby"));
    fireEvent.keyDown(info, { key: "Enter" });

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(useAppStore.getState().focusedPaneId).toBe(thread.id);
    expect(usePanelStore.getState()).toMatchObject({
      threadDocksPanelOpen: true,
      rightPanelTab: "docks",
      threadDocksFocus: null,
      threadDocksReturnThreadId: null,
    });
  });

  it("dismisses a keyboard-opened Thread info preview with Escape", async () => {
    renderRail();
    const launcher = screen.getByRole("button", { name: "Show thread tools" });
    launcher.focus();
    fireEvent.keyDown(launcher, { key: "Enter", code: "Enter" });
    const menu = await screen.findByRole("menu");
    const info = within(menu).getByRole("menuitem", { name: "Thread info" });

    act(() => info.focus());
    const tooltip = await screen.findByRole("tooltip");
    expect(info).toHaveAccessibleDescription(/Repository/);
    expect(tooltip.id).toBe(info.getAttribute("aria-describedby"));

    fireEvent.keyDown(info, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("closes a hover-open menu on Escape or a trigger click", async () => {
    renderRail();
    const input = screen.getByRole("textbox", { name: "composer" });
    const launcher = screen.getByRole("button", { name: "Show thread tools" });
    input.focus();

    fireEvent.pointerEnter(launcher, { pointerType: "mouse" });
    await screen.findByRole("menu");
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(input).toHaveFocus();

    fireEvent.pointerEnter(launcher, { pointerType: "mouse" });
    await screen.findByRole("menu");
    fireEvent.click(launcher);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("keeps a clicked menu open after the pointer leaves", async () => {
    renderRail();
    const launcher = screen.getByRole("button", { name: "Show thread tools" });

    fireEvent.click(launcher);
    const menu = await screen.findByRole("menu");
    fireEvent.pointerEnter(launcher, { pointerType: "mouse" });
    fireEvent.mouseEnter(launcher);
    fireEvent.pointerLeave(launcher, { pointerType: "mouse" });
    fireEvent.mouseLeave(launcher);
    fireEvent.mouseLeave(menu);

    await settle(300);
    expect(screen.getByRole("menu")).toBe(menu);

    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("reopens explicitly after a hover-opened menu closes on leave", async () => {
    renderRail();
    const launcher = screen.getByRole("button", { name: "Show thread tools" });

    fireEvent.pointerEnter(launcher, { pointerType: "mouse" });
    fireEvent.mouseEnter(launcher);
    await screen.findByRole("menu");
    fireEvent.pointerLeave(launcher, { pointerType: "mouse" });
    fireEvent.mouseLeave(launcher);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    launcher.focus();
    fireEvent.keyDown(launcher, { key: "Enter", code: "Enter" });
    const reopened = await screen.findByRole("menu");
    await waitFor(() => expect(reopened.contains(document.activeElement)).toBe(true));

    fireEvent.pointerEnter(launcher, { pointerType: "mouse" });
    fireEvent.mouseEnter(launcher);
    fireEvent.pointerLeave(launcher, { pointerType: "mouse" });
    fireEvent.mouseLeave(launcher);
    fireEvent.mouseLeave(reopened);

    await settle(300);
    expect(screen.getByRole("menu")).toBe(reopened);
  });

  it("hides the always-open side rail in full chat width and raises the threshold for wide chat", () => {
    useSharedSettings.setState({ chatWidth: "wide" });
    try {
      const { rerender } = render(
        <AppProvider>
          <div data-poracode-thread-pane="" style={{ width: 1200, height: 800 }}>
            <ThreadToolRail threadId={thread.id} projectId={project.id} paneCount={1} />
          </div>
        </AppProvider>,
      );
      const pane = document.querySelector<HTMLElement>("[data-poracode-thread-pane]")!;
      pane.getBoundingClientRect = () =>
        ({
          width: 1200,
          height: 800,
          top: 0,
          left: 0,
          right: 1200,
          bottom: 800,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;
      rerender(
        <AppProvider>
          <div data-poracode-thread-pane="" style={{ width: 1200, height: 800 }}>
            <ThreadToolRail threadId={thread.id} projectId={project.id} paneCount={1} />
          </div>
        </AppProvider>,
      );
      // 1200 < 1160 + 88, so wide chat falls back to the header menu button.
      expect(screen.getByRole("button", { name: "Show thread tools" })).toBeInTheDocument();

      act(() => useSharedSettings.setState({ chatWidth: "full" }));
      expect(screen.getByRole("button", { name: "Show thread tools" })).toBeInTheDocument();
    } finally {
      useSharedSettings.setState({ chatWidth: "standard" });
    }
  });
});
