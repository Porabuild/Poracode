import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

  it("links accessible tooltip via aria-describedby, preserves focus across swaps, and enforces hover guards", () => {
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
      expect(popover).toHaveAttribute("role", "tooltip");
      expect(popover.id).not.toBe("");
      expect(promptButton).toHaveAttribute("aria-describedby", popover.id);
      expect(popover).toHaveClass("rounded-4xl");
      expect(popover.querySelector("p")).toHaveClass("break-words");
      expect(popover).toHaveTextContent("SIT-2433 review epic");
      expect(popover).toHaveTextContent("3 / 4");
      expect(popover).toHaveTextContent("finalize the release");
      expect(popover).toHaveTextContent("Click to scroll to prompt");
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
    expect(promptButton).not.toHaveAttribute("aria-describedby");

    // Keyboard `:focus-visible` opens linked tooltip and keeps same DOM button focused across swaps.
    let latestPrompt: ReturnType<typeof publishPrompt>["prompt"];
    const matchesSpy = vi.spyOn(promptButton, "matches").mockReturnValue(true);
    try {
      promptButton.focus();
      fireEvent.focus(promptButton);
      expect(document.activeElement).toBe(promptButton);
      const focusPopover = document.querySelector("[data-poracode-header-prompt-popover]");
      expect(focusPopover).not.toBeNull();
      expect(promptButton).toHaveAttribute("aria-describedby", focusPopover!.id);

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
      expect(promptButton).not.toHaveAttribute("aria-describedby");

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
});
