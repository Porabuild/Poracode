import "@/renderer/testUtils/clientDraftDatabase";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "@/shared/contracts";
import { closeAllPanels } from "@/renderer/actions/panelActions";
import { AppProvider } from "@/renderer/components/ui/provider";
import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { ThreadInfoButton } from "./ThreadInfoButton";
import { ThreadToolRail } from "./ThreadToolRail";

const thread: Thread = {
  id: "thread-info-a",
  projectId: "project-1",
  title: "First thread",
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

const otherThread: Thread = { ...thread, id: "thread-info-b", title: "Second thread" };

function renderInfoButton(props: Parameters<typeof ThreadInfoButton>[0]) {
  return render(
    <AppProvider>
      <ThreadInfoButton {...props} />
    </AppProvider>,
  );
}

function infoButton() {
  return screen.getByRole("button", { name: "Thread info" });
}

function tooltipTrigger() {
  const trigger = infoButton().closest('[data-slot="tooltip-trigger"]');
  if (!(trigger instanceof HTMLElement)) throw new Error("Thread info tooltip trigger missing");
  return trigger;
}

beforeEach(() => {
  closeAllPanels();
  useAppStore.setState({
    projects: [
      {
        id: "project-1",
        name: "Repository",
        location: { kind: "windows", path: "C:/repo" },
        createdAt: "2026-10-19",
      },
    ],
    threads: [thread, otherThread],
    view: { kind: "thread", panes: [thread.id, otherThread.id] },
    focusedPaneId: thread.id,
  });
  usePanelStore.setState({
    threadDocksPanelOpen: false,
    rightPanelTab: "git",
    threadDocksFocus: null,
    threadDocksReturnThreadId: null,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ThreadInfoButton", () => {
  it("previews project, branch, paths, and session on hover without opening the panel", async () => {
    renderInfoButton({ threadId: thread.id });
    fireEvent.pointerMove(document.body, { pointerType: "mouse" });
    fireEvent.pointerEnter(tooltipTrigger(), { pointerType: "mouse" });

    const tooltip = await screen.findByRole("tooltip");
    for (const text of ["Repository", "feature", "session-one", "C:/repo", "C:/repo/worktree"]) {
      expect(tooltip).toHaveTextContent(text);
    }
    expect(within(tooltip).getByText("Updated")).toBeInTheDocument();
    // A tooltip cannot be interacted with, so it carries no copy buttons.
    expect(within(tooltip).queryByRole("button")).toBeNull();
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(false);
    expect(useAppStore.getState().focusedPaneId).toBe(thread.id);
  });

  it("opens the preview on keyboard focus without moving focus or opening the panel", async () => {
    renderInfoButton({ threadId: thread.id });
    infoButton().focus();

    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("feature");
    expect(document.activeElement).toBe(infoButton());
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(false);
  });

  it("toggles Thread info for the clicked pane without replacing the split layout", () => {
    renderInfoButton({ threadId: otherThread.id });
    fireEvent.click(infoButton());

    expect(useAppStore.getState().focusedPaneId).toBe(otherThread.id);
    expect(useAppStore.getState().view).toEqual({
      kind: "thread",
      panes: [thread.id, otherThread.id],
    });
    expect(usePanelStore.getState()).toMatchObject({
      threadDocksPanelOpen: true,
      rightPanelTab: "docks",
      threadDocksFocus: null,
      threadDocksReturnThreadId: null,
    });

    fireEvent.click(infoButton());
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(false);
    expect(useAppStore.getState().focusedPaneId).toBe(otherThread.id);
  });

  it("keeps Thread info open for the pressed pane when focus moves before its click", async () => {
    const Pane = ({ id }: { id: string }) => (
      <div data-testid={id} onFocusCapture={() => useAppStore.getState().setFocusedPane(id)}>
        <ThreadInfoButton threadId={id} />
      </div>
    );
    act(() => {
      usePanelStore.setState({
        threadDocksPanelOpen: true,
        rightPanelTab: "docks",
        threadDocksFocus: null,
        threadDocksReturnThreadId: null,
      });
    });
    render(
      <AppProvider>
        <Pane id={thread.id} />
        <Pane id={otherThread.id} />
      </AppProvider>,
    );

    const button = within(screen.getByTestId(otherThread.id)).getByRole("button", {
      name: "Thread info",
    });
    expect(button).toHaveAttribute("aria-pressed", "false");

    fireEvent.pointerDown(button, { pointerType: "mouse", button: 0 });
    act(() => button.focus());
    expect(useAppStore.getState().focusedPaneId).toBe(otherThread.id);
    await waitFor(() => expect(button).toHaveAttribute("aria-pressed", "true"));
    fireEvent.pointerUp(button, { pointerType: "mouse", button: 0 });
    fireEvent.click(button);

    expect(usePanelStore.getState()).toMatchObject({
      threadDocksPanelOpen: true,
      rightPanelTab: "docks",
      threadDocksFocus: null,
      threadDocksReturnThreadId: null,
    });
    expect(useAppStore.getState().focusedPaneId).toBe(otherThread.id);
  });

  it("derives Thread info state and closes without a tool rail", async () => {
    renderInfoButton({ threadId: thread.id });
    expect(infoButton()).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(infoButton());
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(true);
    await waitFor(() => expect(infoButton()).toHaveAttribute("aria-pressed", "true"));

    fireEvent.click(infoButton());
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(false);
  });

  it("pins the preview in a detached window instead of opening the right panel", async () => {
    usePanelStore.setState({
      threadDocksPanelOpen: true,
      rightPanelTab: "docks",
    });
    renderInfoButton({ threadId: thread.id, surface: "window" });
    fireEvent.click(infoButton());

    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Repository");
    expect(infoButton()).toHaveAttribute("aria-pressed", "true");
    expect(usePanelStore.getState()).toMatchObject({
      threadDocksPanelOpen: true,
      rightPanelTab: "docks",
    });

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    expect(infoButton()).toHaveAttribute("aria-pressed", "false");
  });

  it("dismisses a pinned detached preview on an outside press", async () => {
    renderInfoButton({ threadId: thread.id, surface: "window" });
    fireEvent.click(infoButton());
    expect(await screen.findByRole("tooltip")).toBeInTheDocument();

    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(false);
  });

  it("puts Thread info last in the wide side rail without a header duplicate", async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.hasAttribute("data-poracode-thread-pane")) {
        return {
          width: 1200,
          height: 800,
          top: 0,
          right: 1200,
          bottom: 800,
          left: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return originalRect.call(this);
    });

    render(
      <AppProvider>
        <div data-poracode-thread-pane="">
          <ThreadToolRail
            threadId={thread.id}
            projectId="project-1"
            worktreePath="C:/repo/worktree"
            paneCount={1}
          />
        </div>
      </AppProvider>,
    );

    const rail = await waitFor(() => {
      const element = document.querySelector(
        '[data-poracode-thread-tool-rail][data-placement="side"]',
      );
      expect(element).not.toBeNull();
      return element as HTMLElement;
    });
    expect(rail).toHaveClass("poracode-floating-chrome");
    const headerRail = document.querySelector(
      '[data-poracode-thread-tool-rail][data-placement="header"]',
    );
    const railButtons = within(rail).getAllByRole("button");
    expect(railButtons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Git",
      "Files",
      "Terminal",
      "Notes",
      "Devices",
      "Thread info",
    ]);
    expect(headerRail).toBeNull();
    expect(screen.getAllByRole("button", { name: "Thread info" })).toHaveLength(1);
    for (const button of railButtons) expect(button).not.toHaveAttribute("title");
    expect(within(rail).getByRole("button", { name: "Devices" })).toHaveAttribute(
      "id",
      `thread-tool-devices-${thread.id}`,
    );

    const devices = within(rail).getByRole("button", { name: "Devices" });
    fireEvent.mouseEnter(devices);
    const devicesCard = await screen.findByRole("dialog", { name: "Devices" });
    expect(devicesCard).toHaveTextContent("Simulators, emulators, and devices");
    expect(devicesCard.id).toBe(devices.getAttribute("aria-controls"));
    expect(devices).toHaveAttribute("aria-expanded", "true");
    fireEvent.mouseLeave(devices);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const info = within(rail).getByRole("button", { name: "Thread info" });
    act(() => info.focus());
    const card = await screen.findByRole("dialog", { name: "Thread info" });
    expect(card).toHaveTextContent("Repository");
    expect(card).toHaveTextContent("feature");
    expect(info).toHaveFocus();
    expect(card.id).toBe(info.getAttribute("aria-controls"));
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(false);
    // The rail card is interactive: copyable rows carry a copy button.
    expect(within(card).getAllByRole("button", { name: "Copy" }).length).toBeGreaterThan(0);

    fireEvent.keyDown(info, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(info);
    expect(usePanelStore.getState()).toMatchObject({
      threadDocksPanelOpen: true,
      rightPanelTab: "docks",
    });
  });

  it("shows linked PR status without buttons in tooltips and allows opening PRs in the interactive rail card", async () => {
    useAppStore.setState({
      threads: [
        {
          ...thread,
          pullRequests: [
            {
              projectId: "project-1",
              repository: "owner/repo",
              number: 101,
              url: "https://example.test/pr/101",
              source: "created",
              title: "Queued PR one",
              state: "open",
              isDraft: false,
              isInMergeQueue: true,
              mergeQueue: { state: "awaiting-checks", position: 1 },
              stack: { kind: "native", number: 2, position: 1, size: 2, base: "main" },
              linkedAt: "2026-10-19",
              updatedAt: "2026-10-19",
            },
            {
              projectId: "project-1",
              repository: "owner/repo",
              number: 102,
              url: "https://example.test/pr/102",
              source: "manual",
              title: "Second PR",
              state: "merged",
              isDraft: false,
              linkedAt: "2026-10-19",
              updatedAt: "2026-10-19",
            },
          ],
        },
        otherThread,
      ],
    });
    const first = renderInfoButton({ threadId: thread.id });
    fireEvent.pointerMove(document.body, { pointerType: "mouse" });
    fireEvent.pointerEnter(tooltipTrigger(), { pointerType: "mouse" });
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Pull requests");
    expect(tooltip).toHaveTextContent("Queued #1");
    expect(within(tooltip).queryByRole("button")).toBeNull();
    first.unmount();

    const { ThreadInfoPreview } = await import("./ThreadInfoButton");
    render(
      <AppProvider>
        <ThreadInfoPreview threadId={thread.id} interactive />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Queued PR one/ }));
    expect(usePanelStore.getState().prReviewContext).toEqual({
      projectId: "project-1",
      prNumber: 101,
      prKey: "__review:project-1#101",
      skipLocalSync: true,
    });
  });
});
