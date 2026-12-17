import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/renderer/tailwind.css";
import type { Project, Thread } from "@/shared/contracts";
import { AppProvider } from "@/renderer/components/ui/provider";
import { useAppStore } from "@/renderer/state/appStore";
import { useThreadStickyPromptStore } from "@/renderer/state/threadStickyPromptStore";
import { ThreadHeaderIdentitySlot } from "./ThreadHeaderPromptTitle";

const PROJECT: Project = {
  id: "project-align",
  name: "Poracode",
  location: { kind: "windows", path: "C:\\repo" },
  createdAt: "2026-08-15T00:00:00.000Z",
  scripts: { actions: [] },
} as unknown as Project;

const THREAD: Thread = {
  id: "thread-align",
  projectId: PROJECT.id,
  title: "Reduce premature pending-sheet display",
  agentKind: "codex",
  config: { model: "gpt-5.4" },
  status: "idle",
  attention: "none",
  canResumeWithConfig: true,
  archived: false,
  done: false,
  starred: false,
  createdAt: "2026-08-15T00:00:00.000Z",
  updatedAt: "2026-08-15T00:00:00.000Z",
};

function renderHeader(renaming = false) {
  return (
    <AppProvider>
      <div className="w-[720px] p-2">
        <div className="poracode-thread-header-row flex min-h-8 min-w-0 flex-1 items-center gap-1.5 self-stretch py-1">
          <ThreadHeaderIdentitySlot
            thread={THREAD}
            agentStatus={undefined}
            menuEnabled
            paneDraggable
            dragHandleRef={() => {}}
            secondaryDragHandleRef={() => {}}
            renaming={renaming}
            onRename={vi.fn<() => void>()}
            onFinishRename={vi.fn<() => void>()}
          />
        </div>
      </div>
    </AppProvider>
  );
}

describe("ThreadHeaderPromptTitle alignment and transition geometry", () => {
  const prevProjects = useAppStore.getState().projects;
  const prevThreads = useAppStore.getState().threads;

  beforeEach(() => {
    useAppStore.setState({ projects: [PROJECT], threads: [THREAD] });
    useThreadStickyPromptStore.setState({ entries: {} });
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState({ projects: prevProjects, threads: prevThreads });
    useThreadStickyPromptStore.setState({ entries: {} });
  });

  it("keeps the provider icon and title text aligned within 0.5px across title, prompt (initial & live), and rename", () => {
    const view = render(renderHeader(false));

    const iconAtTitle = view.container
      .querySelector<HTMLElement>("[data-poracode-thread-status]")!
      .getBoundingClientRect();
    const titleSpan = view.container.querySelector<HTMLElement>(
      ".poracode-thread-pane-title > span",
    )!;
    const titleRect = titleSpan.getBoundingClientRect();
    const titleCenterY = titleRect.top + titleRect.height / 2;

    // 1. Initial settled scrolled prompt (animate: false) skips animation and holds geometry.
    const owner = Symbol("align-owner");
    act(() => {
      useThreadStickyPromptStore.getState().setPrompt(
        THREAD.id,
        owner,
        {
          itemId: "prompt-1",
          preview: "I found out why thread header jumped",
          pieces: [],
          promptNumber: 1,
          totalPrompts: 3,
          onScrollToPrompt: vi.fn<() => void>(),
        },
        { animate: false },
      );
    });

    const promptBtn = view.container.querySelector<HTMLElement>("[data-poracode-header-prompt]")!;
    expect(promptBtn).not.toBeNull();
    expect(view.container.querySelector(".poracode-header-swap-in-up")).toBeNull();
    expect(view.container.querySelector(".poracode-header-swap-out-up")).toBeNull();

    const iconAtPrompt = view.container
      .querySelector<HTMLElement>("[data-poracode-thread-status]")!
      .getBoundingClientRect();
    const promptTextSpan = promptBtn.querySelector<HTMLElement>(":scope > span > span")!;
    const promptTextRect = promptTextSpan.getBoundingClientRect();
    const promptCenterY = promptTextRect.top + promptTextRect.height / 2;

    expect(Math.abs(iconAtPrompt.left - iconAtTitle.left)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(iconAtPrompt.top - iconAtTitle.top)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(promptTextRect.left - titleRect.left)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(promptCenterY - titleCenterY)).toBeLessThanOrEqual(0.5);

    // 2. Live prompt swap (animate: true) keeps icon stationary while entering text holds position.
    act(() => {
      useThreadStickyPromptStore.getState().setPrompt(
        THREAD.id,
        owner,
        {
          itemId: "prompt-2",
          preview: "Second prompt on live scroll",
          pieces: [],
          promptNumber: 2,
          totalPrompts: 3,
          onScrollToPrompt: vi.fn<() => void>(),
        },
        { animate: true },
      );
    });
    const iconAtLiveSwap = view.container
      .querySelector<HTMLElement>("[data-poracode-thread-status]")!
      .getBoundingClientRect();
    expect(Math.abs(iconAtLiveSwap.left - iconAtTitle.left)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(iconAtLiveSwap.top - iconAtTitle.top)).toBeLessThanOrEqual(0.5);

    // 3. Inline rename keeps icon and input aligned to the same horizontal positions.
    view.rerender(renderHeader(true));
    const iconAtRename = view.container
      .querySelector<HTMLElement>("[data-poracode-thread-status]")!
      .getBoundingClientRect();
    const renameInputRect = screen
      .getByRole("textbox", { name: "Rename thread" })
      .getBoundingClientRect();

    expect(Math.abs(iconAtRename.left - iconAtTitle.left)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(iconAtRename.top - iconAtTitle.top)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(renameInputRect.left - titleRect.left)).toBeLessThanOrEqual(0.5);
  });

  it("bridges the gap cleanly and stays open when hovering onto the popover and clicking Copy in Chromium", async () => {
    const { page, userEvent } = (await import("vitest/browser")) as unknown as {
      page: { viewport: (width: number, height: number) => Promise<void> };
      userEvent: {
        hover: (
          element: Element,
          options?: { position?: { x: number; y: number } },
        ) => Promise<void>;
        click: (element: Element) => Promise<void>;
      };
    };
    await page.viewport(900, 600);

    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    const origClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    try {
      const outside = document.createElement("div");
      outside.style.cssText = "position:fixed;right:20px;bottom:20px;width:40px;height:40px;";
      document.body.append(outside);

      const onScrollToPrompt = vi.fn<() => void>();
      render(renderHeader(false));
      const owner = Symbol("chromium-popover-owner");
      act(() => {
        useThreadStickyPromptStore.getState().setPrompt(
          THREAD.id,
          owner,
          {
            itemId: "prompt-chromium-copy",
            preview: "Line 1 Line 2",
            copyText: "Line 1\nLine 2",
            pieces: [],
            promptNumber: 2,
            totalPrompts: 5,
            onScrollToPrompt,
          },
          { animate: false },
        );
      });

      const promptBtn = document.querySelector<HTMLElement>("[data-poracode-header-prompt]")!;
      expect(promptBtn).not.toBeNull();

      await userEvent.hover(promptBtn);
      const popover = await waitFor(() => {
        const el = document.querySelector<HTMLElement>("[data-poracode-header-prompt-popover]");
        if (!el) throw new Error("HeaderPromptPopover not open yet");
        return el;
      });
      expect(popover).toHaveAttribute("role", "dialog");
      const popoverStyle = getComputedStyle(popover);
      expect(popoverStyle.borderTopWidth).toBe("0px");
      expect(popoverStyle.borderTopLeftRadius).toBe("8px");

      // The ::before bridge spans the gap between the trigger bottom and popover top without overlapping the trigger.
      const triggerRect = promptBtn.getBoundingClientRect();
      const popoverRect = popover.getBoundingClientRect();
      const gapY = Math.floor((triggerRect.bottom + popoverRect.top) / 2);
      const gapX = Math.floor(
        popoverRect.left + Math.min(24, triggerRect.width / 2, popoverRect.width / 2),
      );
      expect(gapY).toBeGreaterThan(triggerRect.bottom - 0.5);
      expect(gapY).toBeLessThan(popoverRect.top + 0.5);
      expect(document.elementFromPoint(gapX, gapY)).toBe(popover);
      const triggerHit = document.elementFromPoint(gapX, Math.floor(triggerRect.bottom - 1));
      expect(
        triggerHit === promptBtn || promptBtn.contains(triggerHit),
        `triggerHit=${triggerHit?.tagName}.${triggerHit?.className} triggerRect=${JSON.stringify(triggerRect)} popoverRect=${JSON.stringify(popoverRect)}`,
      ).toBe(true);

      // Moving cursor over the popover into the Copy button keeps it open past the 200ms close grace.
      await userEvent.hover(popover);
      await new Promise((resolve) => setTimeout(resolve, 260));
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBe(popover);

      const copyButton = screen.getByRole("button", { name: "Copy prompt" });
      await userEvent.click(copyButton);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("Line 1\nLine 2"));
      expect(onScrollToPrompt).not.toHaveBeenCalled();
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBe(popover);
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument(),
      );

      // Moving cursor outside closes it cleanly after the 200ms grace delay.
      await userEvent.hover(outside);
      await waitFor(() =>
        expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull(),
      );
      outside.remove();
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        value: origClipboard,
        configurable: true,
      });
    }
  });

  it("does not reopen HeaderPromptPopover when dismissing a right-click context menu on a focused scrolled prompt with Escape", async () => {
    const { page, userEvent } = (await import("vitest/browser")) as unknown as {
      page: { viewport: (width: number, height: number) => Promise<void> };
      userEvent: {
        tab: () => Promise<void>;
        hover: (element: Element) => Promise<void>;
        pointer: (input: { keys: string; target: Element }) => Promise<void>;
        keyboard: (text: string) => Promise<void>;
      };
    };
    await page.viewport(900, 600);

    const outside = document.createElement("div");
    outside.style.cssText = "position:fixed;right:20px;bottom:20px;width:40px;height:40px;";
    document.body.append(outside);

    try {
      render(renderHeader(false));
      const owner = Symbol("chromium-ctx-owner");
      act(() => {
        useThreadStickyPromptStore.getState().setPrompt(
          THREAD.id,
          owner,
          {
            itemId: "prompt-chromium-ctx",
            preview: "Focused context menu prompt",
            copyText: "Focused context menu prompt",
            pieces: [],
            promptNumber: 1,
            totalPrompts: 2,
            onScrollToPrompt: vi.fn<() => void>(),
          },
          { animate: false },
        );
      });

      const promptBtn = document.querySelector<HTMLElement>("[data-poracode-header-prompt]")!;
      expect(promptBtn).not.toBeNull();

      // Move keyboard focus onto the scrolled prompt so FocusScope records it as nodeToRestore.
      await userEvent.tab();
      await userEvent.tab();
      await waitFor(() => expect(document.activeElement).toBe(promptBtn));

      // Right-click opens Thread actions menu, then move pointer away so hover cannot interfere.
      await userEvent.pointer({ keys: "[MouseRight]", target: promptBtn });
      await userEvent.hover(outside);
      await waitFor(() => expect(screen.getByRole("menu")).toBeInTheDocument());

      // Pressing Escape dismisses the menu and restores focus quietly without popping the preview.
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(document.activeElement).toBe(promptBtn);
      expect(document.querySelector("[data-poracode-header-prompt-popover]")).toBeNull();
    } finally {
      outside.remove();
    }
  });
});
