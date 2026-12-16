import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import { AppProvider } from "@/renderer/components/ui/provider";
import { useAppStore } from "@/renderer/state/appStore";
import {
  useThreadStickyPromptStore,
  type ThreadStickyPrompt,
} from "@/renderer/state/threadStickyPromptStore";
import { ThreadHeaderIdentitySlot } from "./ThreadHeaderPromptTitle";

const THREAD: Thread = {
  id: "thread-header-swap",
  projectId: "project-1",
  title: "SIT-2433 review epic",
  agentKind: "opencode",
  config: { model: "opencode/big-pickle" },
  status: "idle",
  attention: "none",
  canResumeWithConfig: true,
  archived: false,
  done: false,
  starred: false,
  createdAt: "2026-08-15T00:00:00.000Z",
  updatedAt: "2026-08-15T00:00:00.000Z",
};

function publishPrompt(overrides: Partial<ThreadStickyPrompt> = {}, threadId = THREAD.id) {
  const owner = Symbol("test-owner");
  const prompt: ThreadStickyPrompt = {
    itemId: "prompt-1",
    preview: "Analyze results and check ticket",
    pieces: [],
    promptNumber: 1,
    totalPrompts: 4,
    onScrollToPrompt: vi.fn<() => void>(),
    ...overrides,
  };
  act(() => {
    useThreadStickyPromptStore.getState().setPrompt(threadId, owner, prompt);
  });
  return { owner, prompt };
}

function renderSlot(overrides: Partial<Parameters<typeof ThreadHeaderIdentitySlot>[0]> = {}) {
  return render(
    <AppProvider>
      <ThreadHeaderIdentitySlot
        thread={THREAD}
        agentStatus={undefined}
        paneDraggable={false}
        dragHandleRef={undefined}
        renaming={false}
        onFinishRename={vi.fn<() => void>()}
        {...overrides}
      />
    </AppProvider>,
  );
}

describe("ThreadHeaderIdentitySlot", () => {
  beforeEach(() => {
    useThreadStickyPromptStore.setState({ entries: {} });
    delete document.documentElement.dataset.poracodeDragActive;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    useThreadStickyPromptStore.setState({ entries: {} });
    delete document.documentElement.dataset.poracodeDragActive;
    document.body.innerHTML = "";
  });

  it("renders the thread title inside the drag target by default without nested buttons", () => {
    const dragRef = vi.fn<(element: Element | null) => void>();
    const { container } = renderSlot({ paneDraggable: true, dragHandleRef: dragRef });
    const target = container.querySelector("[data-poracode-thread-drag-target]");
    expect(target).not.toBeNull();
    expect(target).not.toHaveClass("shrink-0");
    expect(target?.querySelector(".poracode-thread-pane-title")).toHaveTextContent(
      "SIT-2433 review epic",
    );
    expect(target?.querySelectorAll("button")).toHaveLength(0);
    expect(container.querySelector("[data-poracode-header-prompt]")).toBeNull();
  });

  it("swaps to a borderless header prompt button outside the drag activator with arrow and count after text", () => {
    const dragRef = vi.fn<(element: Element | null) => void>();
    const { container } = renderSlot({ paneDraggable: true, dragHandleRef: dragRef });
    const { prompt } = publishPrompt({ promptNumber: 14, totalPrompts: 18 });

    const target = container.querySelector("[data-poracode-thread-drag-target]")!;
    expect(target).toHaveClass("shrink-0");
    expect(target.querySelectorAll("button")).toHaveLength(0);

    const promptButton = screen.getByRole("button", {
      name: "Scroll to prompt: Analyze results and check ticket",
    });
    expect(target.contains(promptButton)).toBe(false);
    expect(promptButton).toHaveTextContent("Analyze results and check ticket14/18");

    fireEvent.click(promptButton);
    expect(prompt.onScrollToPrompt).toHaveBeenCalledOnce();
  });

  it("omits the count when promptNumber/totalPrompts are null", () => {
    renderSlot();
    publishPrompt({ promptNumber: null, totalPrompts: null });
    const promptButton = screen.getByRole("button", {
      name: "Scroll to prompt: Analyze results and check ticket",
    });
    expect(promptButton).toHaveTextContent("Analyze results and check ticket");
    expect(promptButton.textContent).not.toContain("/");
  });

  it("applies directional enter/exit classes, clears animation state once settled, and remounts ghosts", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const dragRef = vi.fn<(element: Element | null) => void>();
    const view = renderSlot({ paneDraggable: true, dragHandleRef: dragRef });

    publishPrompt({
      itemId: "prompt-1",
      preview: "First prompt",
      promptNumber: 1,
      totalPrompts: 3,
    });
    const firstBtn = view.container.querySelector("[data-poracode-header-prompt]")!;
    expect(firstBtn.firstElementChild).toHaveClass("poracode-header-swap-in-up");
    const firstGhost = view.container.querySelector(".poracode-header-swap-out-up")!;
    expect(firstGhost).toHaveTextContent("SIT-2433 review epic");

    // Rapid same-direction swap remounts the outgoing ghost so its exit animation restarts cleanly.
    publishPrompt({
      itemId: "prompt-2",
      preview: "Second prompt",
      promptNumber: 2,
      totalPrompts: 3,
    });
    const secondGhost = view.container.querySelector(".poracode-header-swap-out-up")!;
    expect(secondGhost).toHaveTextContent("First prompt");
    expect(secondGhost).not.toBe(firstGhost);
    expect(firstBtn.firstElementChild).toHaveClass("poracode-header-swap-in-up");

    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(view.container.querySelector(".poracode-header-swap-out-up")).toBeNull();

    // Moving backward (2 -> 1) slides down cleanly.
    publishPrompt({
      itemId: "prompt-1",
      preview: "First prompt",
      promptNumber: 1,
      totalPrompts: 3,
    });
    expect(firstBtn.firstElementChild).toHaveClass("poracode-header-swap-in-down");
    expect(view.container.querySelector(".poracode-header-swap-out-down")).toHaveTextContent(
      "Second prompt",
    );

    // Returning to thread title slides down, then clears `direction` once settled so pane remounts do not replay.
    act(() => {
      useThreadStickyPromptStore.setState({ entries: {} });
    });
    expect(view.container.querySelector("[data-poracode-header-prompt]")).toBeNull();
    const titleSpan = view.container.querySelector(".poracode-thread-pane-title > span")!;
    expect(titleSpan).toHaveClass("poracode-header-swap-in-down");
    expect(view.container.querySelector(".poracode-header-swap-out-down")).toHaveTextContent(
      "First prompt",
    );

    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(view.container.querySelector(".poracode-header-swap-out-down")).toBeNull();
    expect(view.container.querySelector(".poracode-header-swap-in-down")).toBeNull();

    view.rerender(
      <AppProvider>
        <ThreadHeaderIdentitySlot
          thread={THREAD}
          agentStatus={undefined}
          paneDraggable={false}
          dragHandleRef={dragRef}
          renaming={false}
          onFinishRename={vi.fn<() => void>()}
        />
      </AppProvider>,
    );
    expect(view.container.querySelector(".poracode-header-swap-in-down")).toBeNull();
  });

  it("links accessible dialog via aria-controls, preserves focus across swaps, and enforces hover guards", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const view = renderSlot({
      paneDraggable: true,
      dragHandleRef: vi.fn<(el: Element | null) => void>(),
    });
    publishPrompt({
      itemId: "prompt-1",
      preview: "$finalize the release",
      pieces: [
        { kind: "chip", key: "skill-0", chip: { kind: "skill", name: "finalize" } },
        { kind: "text", key: "text-1", text: " the release" },
      ],
      promptNumber: 3,
      totalPrompts: 4,
    });

    const promptButton = screen.getByRole("button", {
      name: "Scroll to prompt: $finalize the release",
    });
    expect(promptButton).toHaveClass("focus-visible:focus-ring");
    expect(promptButton).not.toHaveClass("focus-visible:ring-1");

    // Draggable activator keeps thread title in accessible name while swapped.
    const dragTarget = view.container.querySelector("[data-poracode-thread-drag-target]")!;
    const labelledBy = dragTarget.getAttribute("aria-labelledby") ?? "";
    const resolvedLabel = labelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
    expect(resolvedLabel).toContain("SIT-2433 review epic");

    // Touch and held-button pointers must not open the hover preview.
    fireEvent.pointerEnter(promptButton, { pointerType: "touch", buttons: 0 });
    fireEvent.pointerEnter(promptButton, { pointerType: "mouse", buttons: 1 });
    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull();

    // Pointer leave before 180ms cancels the pending timer.
    fireEvent.pointerEnter(promptButton, { pointerType: "mouse", buttons: 0 });
    fireEvent.pointerLeave(promptButton);
    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull();

    // Drag-active suppresses hover preview even if triggered after delay.
    document.documentElement.dataset.poracodeDragActive = "true";
    fireEvent.pointerEnter(promptButton, { pointerType: "mouse", buttons: 0 });
    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull();
    delete document.documentElement.dataset.poracodeDragActive;

    // Clamping near right viewport edge (split pane).
    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 600, configurable: true });
    const origRect = promptButton.getBoundingClientRect;
    promptButton.getBoundingClientRect = () => new DOMRect(480, 12, 100, 24);
    try {
      fireEvent.pointerEnter(promptButton, { pointerType: "mouse", buttons: 0 });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      const popover = document.querySelector<HTMLElement>("[data-poracode-header-prompt-popover]")!;
      expect(popover).not.toBeNull();
      expect(popover).toHaveAttribute("role", "dialog");
      expect(popover).toHaveAttribute("aria-labelledby");
      expect(popover.id).not.toBe("");
      expect(promptButton).toHaveAttribute("aria-haspopup", "dialog");
      expect(promptButton).toHaveAttribute("aria-expanded", "true");
      expect(promptButton).toHaveAttribute("aria-controls", popover.id);
      expect(popover).not.toHaveClass("pointer-events-none");
      expect(popover).toHaveClass("poracode-popover-surface");
      expect(popover.className).not.toMatch(/\bborder(?:-[^\s]+)?\b/);
      expect(popover.querySelector("p")).toHaveClass("break-words", "select-text");
      expect(popover).toHaveTextContent("SIT-2433 review epic");
      expect(popover).toHaveTextContent("3 / 4");
      expect(popover).toHaveTextContent("finalize the release");
      expect(popover).not.toHaveTextContent("Click to scroll to prompt");
      expect(popover).not.toHaveClass("poracode-floating-chrome");
      expect(parseFloat(popover.style.left)).toBeLessThanOrEqual(600 - 460 - 12);
    } finally {
      Object.defineProperty(window, "innerWidth", { value: origInnerWidth, configurable: true });
      promptButton.getBoundingClientRect = origRect;
    }

    // Prompt swap while hovered closes the old hover popover & cancels timers so nothing gets stuck.
    publishPrompt({
      itemId: "prompt-2",
      preview: "Short",
      promptNumber: 4,
      totalPrompts: 4,
    });
    expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull();
    expect(promptButton).not.toHaveAttribute("aria-controls");
    expect(promptButton).toHaveAttribute("aria-expanded", "false");

    // Keyboard `:focus-visible` opens linked dialog and keeps same DOM button focused across swaps.
    let latestPrompt: ReturnType<typeof publishPrompt>["prompt"];
    const matchesSpy = vi.spyOn(promptButton, "matches").mockReturnValue(true);
    try {
      promptButton.focus();
      fireEvent.focus(promptButton);
      expect(document.activeElement).toBe(promptButton);
      const focusPopover = document.querySelector("[data-poracode-header-prompt-popover]");
      expect(focusPopover).not.toBeNull();
      expect(promptButton).toHaveAttribute("aria-controls", focusPopover!.id);

      ({ prompt: latestPrompt } = publishPrompt({
        itemId: "prompt-3",
        preview: "Third prompt",
        promptNumber: 3,
        totalPrompts: 4,
      }));
      expect(document.activeElement).toBe(promptButton);
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).toHaveTextContent(
        "Third prompt",
      );

      // Pointer leave/enter while a focus popover is active preserves focus ownership across swaps.
      fireEvent.pointerLeave(promptButton, { pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(220);
      });
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).toHaveTextContent(
        "Third prompt",
      );

      fireEvent.pointerEnter(promptButton, { pointerType: "mouse", buttons: 0 });
      act(() => {
        vi.advanceTimersByTime(220);
      });
      ({ prompt: latestPrompt } = publishPrompt({
        itemId: "prompt-4",
        preview: "Fourth prompt",
        promptNumber: 4,
        totalPrompts: 4,
      }));
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).toHaveTextContent(
        "Fourth prompt",
      );

      fireEvent.blur(promptButton);
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull();
      expect(promptButton).not.toHaveAttribute("aria-controls");

      // headerVisible={false} closes open popover immediately.
      fireEvent.focus(promptButton);
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).not.toBeNull();
      view.rerender(
        <AppProvider>
          <ThreadHeaderIdentitySlot
            thread={THREAD}
            agentStatus={undefined}
            paneDraggable={false}
            dragHandleRef={undefined}
            renaming={false}
            headerVisible={false}
            onFinishRename={vi.fn<() => void>()}
          />
        </AppProvider>,
      );
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull();
    } finally {
      matchesSpy.mockRestore();
    }

    // Escape & click dismissal on restored visible header.
    view.rerender(
      <AppProvider>
        <ThreadHeaderIdentitySlot
          thread={THREAD}
          agentStatus={undefined}
          paneDraggable={false}
          dragHandleRef={undefined}
          renaming={false}
          headerVisible
          onFinishRename={vi.fn<() => void>()}
        />
      </AppProvider>,
    );
    const activeBtn = view.container.querySelector("[data-poracode-header-prompt]")!;
    fireEvent.pointerEnter(activeBtn, { pointerType: "mouse", buttons: 0 });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(document.querySelector("[data-poracode-header-prompt-popover]")).not.toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull();

    fireEvent.click(activeBtn);
    expect(latestPrompt.onScrollToPrompt).toHaveBeenCalledOnce();
  });

  it("resets open truncated-title tooltip when swapping to prompt so returning to top does not reopen it", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"],
    });
    const { container } = renderSlot();
    const titleSpan = container.querySelector<HTMLElement>(".poracode-thread-pane-title > span")!;
    Object.defineProperty(titleSpan, "scrollWidth", { value: 400, configurable: true });
    Object.defineProperty(titleSpan, "clientWidth", { value: 120, configurable: true });

    fireEvent.pointerMove(document.body, { pointerType: "mouse" });
    fireEvent.pointerEnter(titleSpan.parentElement!, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(screen.queryByRole("tooltip")).toHaveTextContent("SIT-2433 review epic");

    publishPrompt({ itemId: "prompt-1", preview: "First prompt" });
    expect(screen.queryByRole("tooltip")).toBeNull();

    act(() => {
      useThreadStickyPromptStore.setState({ entries: {} });
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("shows inline rename and clears outgoing swap animations when switching threads", async () => {
    const view = renderSlot();
    publishPrompt({
      itemId: "prompt-1",
      preview: "First prompt",
      promptNumber: 1,
      totalPrompts: 2,
    });

    view.rerender(
      <AppProvider>
        <ThreadHeaderIdentitySlot
          thread={THREAD}
          agentStatus={undefined}
          paneDraggable={false}
          dragHandleRef={undefined}
          renaming
          onFinishRename={vi.fn<() => void>()}
        />
      </AppProvider>,
    );
    expect(screen.getByRole("textbox", { name: "Rename thread" })).toBeInTheDocument();
    expect(document.querySelector("[data-poracode-header-prompt]")).toBeNull();

    // Switching threadId while not renaming starts clean with no swap animation.
    view.rerender(
      <AppProvider>
        <ThreadHeaderIdentitySlot
          thread={{ ...THREAD, id: "thread-other", title: "Other thread" }}
          agentStatus={undefined}
          paneDraggable={false}
          dragHandleRef={undefined}
          renaming={false}
          onFinishRename={vi.fn<() => void>()}
        />
      </AppProvider>,
    );
    await waitFor(() => expect(screen.getByText("Other thread")).toBeInTheDocument());
    expect(document.querySelector(".poracode-header-swap-in-down")).toBeNull();
    expect(document.querySelector(".poracode-header-swap-out-down")).toBeNull();
  });

  it("keeps Thread actions reachable in an icon-only breadcrumb pill while scrolled past a prompt", async () => {
    const prevProjects = useAppStore.getState().projects;
    const prevThreads = useAppStore.getState().threads;
    const project: Project = {
      id: THREAD.projectId,
      name: "smx-widgets",
      location: { kind: "windows", path: "C:\\repo" },
      createdAt: "2026-07-01T00:00:00.000Z",
      scripts: { actions: [] },
    } as unknown as Project;
    useAppStore.setState({ projects: [project], threads: [THREAD] });

    try {
      const dragRef = vi.fn<(element: Element | null) => void>();
      const { container } = renderSlot({
        menuEnabled: true,
        paneDraggable: true,
        dragHandleRef: dragRef,
        onRename: vi.fn<() => void>(),
      });

      const actionsTrigger = container.querySelector<HTMLElement>(
        "[data-poracode-thread-actions]",
      )!;
      expect(actionsTrigger).not.toBeNull();
      expect(actionsTrigger).toHaveAttribute("data-poracode-thread-drag-target", "");
      expect(actionsTrigger).toHaveTextContent("SIT-2433 review epic");

      fireEvent.click(actionsTrigger);
      expect(await screen.findByRole("menu")).toBeInTheDocument();
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

      // Swapping to a scrolled-past prompt keeps the exact same trigger mounted in icon-only mode.
      const { prompt } = publishPrompt({ promptNumber: 2, totalPrompts: 5 });
      expect(container.querySelector("[data-poracode-thread-actions]")).toBe(actionsTrigger);
      expect(actionsTrigger).toHaveClass("w-6", "shrink-0", "justify-center");
      expect(actionsTrigger).toHaveAccessibleName(/SIT-2433 review epic/);
      expect(actionsTrigger.querySelector(".poracode-thread-pane-title")).toBeNull();

      const promptButton = screen.getByRole("button", {
        name: "Scroll to prompt: Analyze results and check ticket",
      });
      expect(actionsTrigger.contains(promptButton)).toBe(false);
      expect(promptButton).toHaveClass("text-xs", "font-normal");

      fireEvent.click(promptButton);
      expect(prompt.onScrollToPrompt).toHaveBeenCalledOnce();
      expect(screen.queryByRole("menu")).toBeNull();

      fireEvent.click(actionsTrigger);
      expect(await screen.findByRole("menu")).toBeInTheDocument();
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

      // Clearing the sticky prompt restores the visible title with swap-in class and working menu.
      act(() => {
        useThreadStickyPromptStore.setState({ entries: {} });
      });
      expect(container.querySelector("[data-poracode-header-prompt]")).toBeNull();
      const restoredSpan = container.querySelector(".poracode-thread-pane-title > span")!;
      expect(restoredSpan).toHaveTextContent("SIT-2433 review epic");
      expect(restoredSpan).toHaveClass("poracode-header-swap-in-down");

      fireEvent.click(actionsTrigger);
      expect(await screen.findByRole("menu")).toBeInTheDocument();
    } finally {
      useAppStore.setState({ projects: prevProjects, threads: prevThreads });
    }
  });

  it("opens the Thread actions menu when right-clicking the scrolled prompt button", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const prevProjects = useAppStore.getState().projects;
    const prevThreads = useAppStore.getState().threads;
    const project: Project = {
      id: THREAD.projectId,
      name: "smx-widgets",
      location: { kind: "windows", path: "C:\\repo" },
      createdAt: "2026-07-01T00:00:00.000Z",
      scripts: { actions: [] },
    } as unknown as Project;
    useAppStore.setState({ projects: [project], threads: [THREAD] });

    try {
      renderSlot({
        menuEnabled: true,
        paneDraggable: true,
        dragHandleRef: vi.fn<(element: Element | null) => void>(),
        secondaryDragHandleRef: vi.fn<(element: Element | null) => void>(),
        onRename: vi.fn<() => void>(),
      });
      publishPrompt({ promptNumber: 2, totalPrompts: 5 });

      const promptButton = screen.getByRole("button", {
        name: "Scroll to prompt: Analyze results and check ticket",
      });
      fireEvent.pointerEnter(promptButton, { pointerType: "mouse", buttons: 0 });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).not.toBeNull();

      const matchesSpy = vi.spyOn(promptButton, "matches").mockReturnValue(true);
      try {
        fireEvent.contextMenu(promptButton, { clientX: 140, clientY: 20 });
        expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull();
        const menu = screen.getByRole("menu");
        expect(menu).toBeInTheDocument();

        // Dismissing the right-click context menu via Escape restores focus without opening the prompt popover.
        fireEvent.keyDown(menu, { key: "Escape" });
        expect(screen.queryByRole("menu")).toBeNull();
        act(() => {
          vi.advanceTimersByTime(10);
        });
        expect(document.activeElement).toBe(promptButton);
        expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull();
      } finally {
        matchesSpy.mockRestore();
      }
    } finally {
      useAppStore.setState({ projects: prevProjects, threads: prevThreads });
    }
  });

  it("attaches secondaryDragHandleRef to the scrolled prompt button and suppresses post-drag click", async () => {
    const primaryDragRef = vi.fn<(element: Element | null) => void>();
    const secondaryDragRef = vi.fn<(element: Element | null) => void>();
    const ui = (isDragging: boolean) => (
      <AppProvider>
        <ThreadHeaderIdentitySlot
          thread={THREAD}
          agentStatus={undefined}
          paneDraggable
          dragHandleRef={primaryDragRef}
          secondaryDragHandleRef={secondaryDragRef}
          isDragging={isDragging}
          renaming={false}
          onFinishRename={vi.fn<() => void>()}
        />
      </AppProvider>
    );
    const view = render(ui(false));
    const { prompt } = publishPrompt({ promptNumber: 2, totalPrompts: 5 });

    const promptButton = screen.getByRole("button", {
      name: "Scroll to prompt: Analyze results and check ticket",
    });
    expect(promptButton).toHaveAttribute("data-poracode-thread-drag-target", "");
    expect(secondaryDragRef).toHaveBeenCalledWith(promptButton);

    fireEvent.pointerDown(promptButton, { pointerType: "mouse", button: 0 });
    view.rerender(ui(true));
    expect(promptButton).toHaveClass("cursor-grabbing");
    view.rerender(ui(false));
    fireEvent.click(promptButton, { button: 0 });
    expect(prompt.onScrollToPrompt).not.toHaveBeenCalled();

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    fireEvent.pointerDown(promptButton, { pointerType: "mouse", button: 0 });
    fireEvent.click(promptButton, { button: 0 });
    expect(prompt.onScrollToPrompt).toHaveBeenCalledOnce();
  });

  it("skips swap animations when published with animate: false or while headerVisible is false", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const view = renderSlot({ headerVisible: true });
    const owner = Symbol("no-anim-owner");
    act(() => {
      useThreadStickyPromptStore.getState().setPrompt(
        THREAD.id,
        owner,
        {
          itemId: "prompt-initial",
          preview: "Initial settled prompt",
          pieces: [],
          promptNumber: 1,
          totalPrompts: 3,
          onScrollToPrompt: vi.fn<() => void>(),
        },
        { animate: false },
      );
    });
    const promptBtn = view.container.querySelector("[data-poracode-header-prompt]")!;
    expect(promptBtn).toHaveTextContent("Initial settled prompt");
    expect(promptBtn.firstElementChild).not.toHaveClass(
      "poracode-header-swap-in-up",
      "poracode-header-swap-in-down",
    );
    expect(view.container.querySelector(".poracode-header-swap-out-up")).toBeNull();
    expect(view.container.querySelector(".poracode-header-swap-out-down")).toBeNull();

    // Live update with animate: true on the same thread still animates.
    act(() => {
      useThreadStickyPromptStore.getState().setPrompt(
        THREAD.id,
        owner,
        {
          itemId: "prompt-next",
          preview: "Live scrolled prompt",
          pieces: [],
          promptNumber: 2,
          totalPrompts: 3,
          onScrollToPrompt: vi.fn<() => void>(),
        },
        { animate: true },
      );
    });
    expect(promptBtn.firstElementChild).toHaveClass("poracode-header-swap-in-up");

    act(() => {
      vi.advanceTimersByTime(220);
    });

    // Changes while headerVisible is false stay quiet even after headerVisible flips true.
    view.rerender(
      <AppProvider>
        <ThreadHeaderIdentitySlot
          thread={THREAD}
          agentStatus={undefined}
          paneDraggable={false}
          dragHandleRef={undefined}
          renaming={false}
          headerVisible={false}
          onFinishRename={vi.fn<() => void>()}
        />
      </AppProvider>,
    );
    act(() => {
      useThreadStickyPromptStore.getState().setPrompt(
        THREAD.id,
        owner,
        {
          itemId: "prompt-hidden",
          preview: "Hidden swap prompt",
          pieces: [],
          promptNumber: 3,
          totalPrompts: 3,
          onScrollToPrompt: vi.fn<() => void>(),
        },
        { animate: true },
      );
    });
    view.rerender(
      <AppProvider>
        <ThreadHeaderIdentitySlot
          thread={THREAD}
          agentStatus={undefined}
          paneDraggable={false}
          dragHandleRef={undefined}
          renaming={false}
          headerVisible
          onFinishRename={vi.fn<() => void>()}
        />
      </AppProvider>,
    );
    expect(promptBtn).toHaveTextContent("Hidden swap prompt");
    expect(promptBtn.firstElementChild).not.toHaveClass(
      "poracode-header-swap-in-up",
      "poracode-header-swap-in-down",
    );
    expect(view.container.querySelector(".poracode-header-swap-out-up")).toBeNull();
  });

  it("keeps hover popover open while moving cursor onto it and closes 200ms after leaving both", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    renderSlot();
    publishPrompt({
      itemId: "prompt-hover",
      preview: "Hoverable prompt",
      copyText: "Hoverable prompt",
    });
    const promptButton = screen.getByRole("button", { name: "Scroll to prompt: Hoverable prompt" });

    fireEvent.pointerEnter(promptButton, { pointerType: "mouse", buttons: 0 });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    const popover = document.querySelector<HTMLElement>("[data-poracode-header-prompt-popover]")!;
    expect(popover).not.toBeNull();

    // Pointer leaves trigger toward popover; entering within the 200ms grace period keeps it open.
    fireEvent.pointerLeave(promptButton, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(document.querySelector("[data-poracode-header-prompt-popover]")).not.toBeNull();

    fireEvent.pointerEnter(popover, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(document.querySelector("[data-poracode-header-prompt-popover]")).not.toBeNull();

    // Returning from popover back onto trigger also cancels close and keeps popover open.
    fireEvent.pointerLeave(popover, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(100);
    });
    fireEvent.pointerEnter(promptButton, { pointerType: "mouse", buttons: 0 });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(document.querySelector("[data-poracode-header-prompt-popover]")).not.toBeNull();

    // Leaving trigger without re-entering popover closes after 200ms.
    fireEvent.pointerLeave(promptButton, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(199);
    });
    expect(document.querySelector("[data-poracode-header-prompt-popover]")).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull();
  });

  it("copies prompt text from the popover without scrolling, falls back to preview, and omits copy when null", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const origClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    try {
      renderSlot();
      const { prompt } = publishPrompt({
        itemId: "prompt-copy",
        preview: "First line Second line",
        copyText: "First line\nSecond line",
      });
      const promptButton = screen.getByRole("button", {
        name: "Scroll to prompt: First line Second line",
      });

      fireEvent.pointerEnter(promptButton, { pointerType: "mouse", buttons: 0 });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      const popover = document.querySelector<HTMLElement>("[data-poracode-header-prompt-popover]")!;
      fireEvent.pointerLeave(promptButton, { pointerType: "mouse" });
      fireEvent.pointerEnter(popover, { pointerType: "mouse" });

      const copyButton = screen.getByRole("button", { name: "Copy prompt" });
      await act(async () => {
        fireEvent.click(copyButton);
        await Promise.resolve();
      });

      expect(writeText).toHaveBeenCalledWith("First line\nSecond line");
      expect(prompt.onScrollToPrompt).not.toHaveBeenCalled();
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).not.toBeNull();
      expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();

      // Hover-opened popover still closes after leaving even though Copy was clicked.
      fireEvent.pointerLeave(popover, { pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(220);
      });
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull();

      // Fallback to preview when copyText is omitted.
      writeText.mockClear();
      publishPrompt({ itemId: "prompt-fallback", preview: "Fallback preview" });
      const fallbackButton = screen.getByRole("button", {
        name: "Scroll to prompt: Fallback preview",
      });
      fireEvent.pointerEnter(fallbackButton, { pointerType: "mouse", buttons: 0 });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }));
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalledWith("Fallback preview");

      // Omit copy button when copyText is explicitly null (attachment-only prompt).
      publishPrompt({ itemId: "prompt-null", preview: "shot.png", copyText: null });
      const nullButton = screen.getByRole("button", { name: "Scroll to prompt: shot.png" });
      fireEvent.pointerEnter(nullButton, { pointerType: "mouse", buttons: 0 });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).toHaveTextContent(
        "shot.png",
      );
      expect(screen.queryByRole("button", { name: "Copy prompt" })).toBeNull();
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        value: origClipboard,
        configurable: true,
      });
    }
  });

  it("moves focus into Copy button on ArrowDown, steps cleanly with Tab/Shift+Tab, restores on Escape, and keeps blur-inside selectable", () => {
    render(
      <AppProvider>
        <div className="flex items-center">
          <ThreadHeaderIdentitySlot
            thread={THREAD}
            agentStatus={undefined}
            paneDraggable={false}
            dragHandleRef={undefined}
            renaming={false}
            onFinishRename={vi.fn<() => void>()}
          />
          <button type="button" data-testid="next-header-control">
            Next
          </button>
        </div>
      </AppProvider>,
    );
    publishPrompt({ itemId: "prompt-kb", preview: "Keyboard prompt", copyText: "Keyboard prompt" });
    const promptButton = screen.getByRole("button", { name: "Scroll to prompt: Keyboard prompt" });
    const nextHeaderControl = screen.getByTestId("next-header-control");
    const matchesSpy = vi.spyOn(promptButton, "matches").mockReturnValue(true);

    try {
      promptButton.focus();
      fireEvent.focus(promptButton);
      const copyButton = screen.getByRole("button", { name: "Copy prompt" });

      fireEvent.keyDown(promptButton, { key: "ArrowDown" });
      expect(document.activeElement).toBe(copyButton);
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).not.toBeNull();

      // Shift+Tab from Copy button closes popover and returns focus to promptButton without reopening.
      fireEvent.keyDown(copyButton, { key: "Tab", shiftKey: true });
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull();
      expect(document.activeElement).toBe(promptButton);

      // Reopen via focus, ArrowDown into Copy, and Tab forward to the next header control.
      fireEvent.blur(promptButton);
      fireEvent.focus(promptButton);
      fireEvent.keyDown(promptButton, { key: "ArrowDown" });
      fireEvent.keyDown(screen.getByRole("button", { name: "Copy prompt" }), { key: "Tab" });
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull();
      expect(document.activeElement).toBe(nextHeaderControl);

      // Escape while focused inside popover closes it and returns focus to trigger without reopening.
      promptButton.focus();
      fireEvent.focus(promptButton);
      fireEvent.keyDown(promptButton, { key: "ArrowDown" });
      fireEvent.keyDown(window, { key: "Escape" });
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull();
      expect(document.activeElement).toBe(promptButton);

      // Focus-opened popover stays open when selecting non-focusable text (relatedTarget === null)
      // while the pointer is inside it, then closes once pointer leaves.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      fireEvent.blur(promptButton);
      fireEvent.focus(promptButton);
      const hoveredPopover = document.querySelector<HTMLElement>(
        "[data-poracode-header-prompt-popover]",
      )!;
      expect(hoveredPopover).not.toBeNull();
      fireEvent.pointerEnter(hoveredPopover, { pointerType: "mouse" });
      fireEvent.blur(promptButton, { relatedTarget: null });
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).not.toBeNull();
      fireEvent.pointerLeave(hoveredPopover, { pointerType: "mouse" });
      act(() => {
        vi.advanceTimersByTime(220);
      });
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull();
      vi.useRealTimers();

      // Reopen via focus and verify outside pointerdown dismisses immediately.
      fireEvent.focus(promptButton);
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).not.toBeNull();

      fireEvent.pointerDown(document.body);
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull();
    } finally {
      matchesSpy.mockRestore();
    }
  });
});
