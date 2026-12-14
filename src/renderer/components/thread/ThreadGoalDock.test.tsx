import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "@/renderer/components/ui/provider";
import { ThreadGoalDock } from "./ThreadGoalDock";

const bridgeMock = vi.hoisted(() => ({
  controlThreadGoal: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

vi.mock("@/renderer/bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/bridge")>()),
  readBridge: () => bridgeMock,
}));

// Render tooltip content inline — React Aria's hover machinery does not open
// tooltips under jsdom.
vi.mock("@heroui/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@heroui/react")>();
  const Tooltip = Object.assign((props: { children: ReactNode }) => <>{props.children}</>, {
    Trigger: (props: { children: ReactNode }) => <>{props.children}</>,
    Content: (props: { children: ReactNode }) => <div>{props.children}</div>,
  });
  return { ...actual, Tooltip };
});

class MockResizeObserver {
  static instances = new Set<MockResizeObserver>();
  private target: Element | null = null;

  constructor(private callback: ResizeObserverCallback) {
    MockResizeObserver.instances.add(this);
  }

  observe(target: Element) {
    this.target = target;
  }

  disconnect() {
    MockResizeObserver.instances.delete(this);
  }

  static notify(target: Element) {
    for (const observer of MockResizeObserver.instances) {
      if (observer.target === target) {
        observer.callback(
          [{ target } as ResizeObserverEntry],
          observer as unknown as ResizeObserver,
        );
      }
    }
  }
}

describe("ThreadGoalDock", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    MockResizeObserver.instances.clear();
    bridgeMock.controlThreadGoal.mockClear();
  });

  it("renders goal details with the shared dock chrome", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-12T10:00:10Z"));
    const onDismiss = vi.fn<() => void>();

    render(
      <AppProvider>
        <ThreadGoalDock
          threadId="thread-1"
          state={{
            sourceItemId: "goal-1",
            itemState: "completed",
            objective: "Ship goal dock",
            status: "active",
            action: "set",
            tokenBudget: 1000,
            tokensUsed: 120,
            timeUsedSeconds: 5,
            updatedAt: Date.parse("2026-05-12T10:00:10Z") / 1000,
          }}
          placement="composer"
          onDismiss={onDismiss}
        />
      </AppProvider>,
    );

    expect(screen.getByLabelText("Thread goal dock")).toHaveAttribute("data-placement", "composer");
    expect(screen.getByText("Goal")).toBeInTheDocument();
    expect(screen.getByText("Ship goal dock")).toBeInTheDocument();
    expect(screen.getByText("120/1K tokens")).toBeInTheDocument();
    expect(screen.getByText("5s")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Close goal" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("renders the right-panel goal as a collapsible card with readable objective body", () => {
    render(
      <AppProvider>
        <ThreadGoalDock
          threadId="thread-1"
          state={{
            sourceItemId: "goal-1",
            itemState: "completed",
            objective: "Ship goal dock",
            status: "active",
            action: "set",
            tokensUsed: 120,
            lastReason: "Waiting for checks",
          }}
          placement="right"
        />
      </AppProvider>,
    );

    const section = screen.getByLabelText("Thread goal dock");
    expect(section).toHaveAttribute("data-placement", "right");
    expect(section).toHaveClass("content-surface");
    expect(screen.getByText("Ship goal dock")).toBeInTheDocument();
    expect(screen.getByText(/Waiting for checks/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Collapse Goal" }));
    expect(section).toHaveAttribute("data-collapsed", "true");
    expect(screen.queryByText(/Waiting for checks/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Goal" })).toHaveTextContent("Ship goal dock");
  });

  it("does not offer an evaluation toggle when the text fits", () => {
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    render(
      <AppProvider>
        <ThreadGoalDock
          threadId="thread-1"
          state={{
            sourceItemId: "goal-1",
            itemState: "completed",
            objective: "Ship goal dock",
            status: "active",
            action: "set",
            lastReason: "Waiting for checks",
          }}
          placement="right"
        />
      </AppProvider>,
    );

    const evaluation = screen.getByText(/Waiting for checks/);
    Object.defineProperties(evaluation, {
      scrollHeight: { configurable: true, value: 48 },
      clientHeight: { configurable: true, value: 48 },
    });
    act(() => MockResizeObserver.notify(evaluation));

    expect(evaluation).toHaveClass("line-clamp-4");
    expect(screen.queryByRole("button", { name: /Show (more|less)/ })).not.toBeInTheDocument();
  });

  it.each([true, false])(
    "remeasures after fonts load with ResizeObserver available: %s",
    (hasResizeObserver) => {
      vi.stubGlobal("ResizeObserver", hasResizeObserver ? MockResizeObserver : undefined);
      const fonts = new EventTarget();
      const addListener = vi.spyOn(fonts, "addEventListener");
      const removeListener = vi.spyOn(fonts, "removeEventListener");
      const originalFonts = Object.getOwnPropertyDescriptor(document, "fonts");
      Object.defineProperty(document, "fonts", { configurable: true, value: fonts });

      try {
        const { unmount } = render(
          <AppProvider>
            <ThreadGoalDock
              threadId="thread-1"
              state={{
                sourceItemId: "goal-1",
                itemState: "completed",
                objective: "Ship goal dock",
                status: "active",
                action: "set",
                lastReason: "Waiting for checks",
              }}
              placement="right"
            />
          </AppProvider>,
        );

        const evaluation = screen.getByText(/Waiting for checks/);
        let fullHeight = 64;
        Object.defineProperties(evaluation, {
          scrollHeight: { configurable: true, get: () => fullHeight },
          clientHeight: { configurable: true, value: 64 },
        });
        if (hasResizeObserver) act(() => MockResizeObserver.notify(evaluation));
        expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();

        fullHeight = 96;
        act(() => {
          fonts.dispatchEvent(new Event("loadingdone"));
        });
        expect(screen.getByRole("button", { name: "Show more" })).toHaveAttribute(
          "aria-expanded",
          "false",
        );

        const listener = addListener.mock.calls.find(([type]) => type === "loadingdone")?.[1];
        expect(listener).toBeDefined();
        unmount();
        expect(removeListener).toHaveBeenCalledWith("loadingdone", listener);
      } finally {
        if (originalFonts) Object.defineProperty(document, "fonts", originalFonts);
        else Reflect.deleteProperty(document, "fonts");
      }
    },
  );

  it("toggles overflowing evaluations and resets when the reason changes", () => {
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    const renderDock = (lastReason: string) => (
      <AppProvider>
        <ThreadGoalDock
          threadId="thread-1"
          state={{
            sourceItemId: "goal-1",
            itemState: "completed",
            objective: "Ship goal dock",
            status: "active",
            action: "set",
            lastReason,
          }}
          placement="right"
        />
      </AppProvider>
    );
    const { rerender } = render(renderDock("The first long evaluation"));
    let fullHeight = 96;
    const mockHeight = (element: HTMLElement) => {
      Object.defineProperties(element, {
        scrollHeight: { configurable: true, get: () => fullHeight },
        clientHeight: {
          configurable: true,
          get: () =>
            element.classList.contains("line-clamp-4") ? Math.min(fullHeight, 64) : fullHeight,
        },
      });
    };
    const evaluation = screen.getByText(/The first long evaluation/);
    mockHeight(evaluation);
    act(() => MockResizeObserver.notify(evaluation));

    const showMore = screen.getByRole("button", { name: "Show more" });
    expect(showMore).toHaveAttribute("aria-expanded", "false");
    expect(showMore).toHaveAttribute("aria-controls", evaluation.id);
    expect(evaluation).toHaveClass("line-clamp-4");
    expect(evaluation.parentElement).not.toHaveClass("overflow-y-auto");
    expect(evaluation.parentElement).not.toHaveAttribute("tabindex");

    fireEvent.click(showMore);
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(evaluation).not.toHaveClass("line-clamp-4");
    expect(evaluation.parentElement).toHaveClass(
      "max-h-[min(12rem,32vh)]",
      "overflow-y-auto",
      "focus-visible:focus-ring",
    );
    expect(evaluation.parentElement).toHaveAttribute("tabindex", "0");
    act(() => MockResizeObserver.notify(evaluation));
    expect(screen.getByRole("button", { name: "Show less" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(screen.getByRole("button", { name: "Show more" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(evaluation).toHaveClass("line-clamp-4");
    expect(evaluation.parentElement).not.toHaveClass("overflow-y-auto");
    expect(evaluation.parentElement).not.toHaveAttribute("tabindex");

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    fullHeight = 48;
    act(() => MockResizeObserver.notify(evaluation));
    expect(screen.queryByRole("button", { name: /Show (more|less)/ })).not.toBeInTheDocument();
    expect(evaluation).toHaveClass("line-clamp-4");
    fullHeight = 96;
    act(() => MockResizeObserver.notify(evaluation));
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));

    rerender(renderDock("A different long evaluation"));
    const nextEvaluation = screen.getByText(/A different long evaluation/);
    expect(nextEvaluation).toHaveClass("line-clamp-4");
    mockHeight(nextEvaluation);
    act(() => MockResizeObserver.notify(nextEvaluation));
    expect(screen.getByRole("button", { name: "Show more" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("toggles overflowing goal main text, preserves expansion across metadata updates, and resets when objective changes", () => {
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    const renderDock = (objective: string, iterations = 2) => (
      <AppProvider>
        <ThreadGoalDock
          threadId="thread-1"
          state={{
            sourceItemId: "goal-1",
            itemState: "completed",
            objective,
            status: "active",
            action: "updated",
            iterations,
          }}
          placement="right"
        />
      </AppProvider>
    );
    const { rerender } = render(renderDock("A long multi-line goal objective that overflows"));
    let fullHeight = 112;
    const mockHeight = (element: HTMLElement) => {
      Object.defineProperties(element, {
        scrollHeight: { configurable: true, get: () => fullHeight },
        clientHeight: {
          configurable: true,
          get: () =>
            element.classList.contains("line-clamp-4") ? Math.min(fullHeight, 78) : fullHeight,
        },
      });
    };

    const objectiveEl = screen.getByText("A long multi-line goal objective that overflows");
    mockHeight(objectiveEl);
    act(() => MockResizeObserver.notify(objectiveEl));

    const showMore = screen.getByRole("button", { name: "Show more" });
    expect(showMore).toHaveAttribute("aria-expanded", "false");
    expect(showMore).toHaveAttribute("aria-controls", objectiveEl.id);
    expect(objectiveEl).toHaveClass("line-clamp-4");
    expect(objectiveEl.parentElement).not.toHaveClass("overflow-y-auto");

    fireEvent.click(showMore);
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(objectiveEl).not.toHaveClass("line-clamp-4");
    expect(objectiveEl.parentElement).toHaveClass(
      "max-h-[min(12rem,32vh)]",
      "overflow-y-auto",
      "focus-visible:focus-ring",
    );
    expect(objectiveEl.parentElement).toHaveAttribute("tabindex", "0");

    // Unrelated metadata updates keep the expanded goal open.
    rerender(renderDock("A long multi-line goal objective that overflows", 3));
    expect(screen.getByText("3 checks")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(screen.getByRole("button", { name: "Show more" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(objectiveEl).toHaveClass("line-clamp-4");

    // Expanding then changing the objective resets back to collapsed.
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    rerender(renderDock("An updated long goal objective that also overflows", 3));
    const nextObjectiveEl = screen.getByText("An updated long goal objective that also overflows");
    expect(nextObjectiveEl).toHaveClass("line-clamp-4");
    mockHeight(nextObjectiveEl);
    act(() => MockResizeObserver.notify(nextObjectiveEl));
    expect(screen.getByRole("button", { name: "Show more" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("toggles overflowing goal main text and evaluation independently", () => {
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    render(
      <AppProvider>
        <ThreadGoalDock
          threadId="thread-1"
          state={{
            sourceItemId: "goal-1",
            itemState: "completed",
            objective: "Long objective text",
            status: "active",
            action: "updated",
            iterations: 8,
            lastReason: "Long evaluation text",
          }}
          placement="right"
        />
      </AppProvider>,
    );

    const objectiveEl = screen.getByText("Long objective text");
    const evaluationEl = screen.getByText(/Long evaluation text/);
    for (const el of [objectiveEl, evaluationEl]) {
      Object.defineProperties(el, {
        scrollHeight: { configurable: true, value: 96 },
        clientHeight: {
          configurable: true,
          get: () => (el.classList.contains("line-clamp-4") ? 64 : 96),
        },
      });
      act(() => MockResizeObserver.notify(el));
    }

    const buttons = screen.getAllByRole("button", { name: "Show more" });
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toHaveAttribute("aria-controls", objectiveEl.id);
    expect(buttons[1]).toHaveAttribute("aria-controls", evaluationEl.id);

    fireEvent.click(buttons[0]!);
    expect(objectiveEl).not.toHaveClass("line-clamp-4");
    expect(evaluationEl).toHaveClass("line-clamp-4");
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
      "aria-controls",
      objectiveEl.id,
    );
    expect(screen.getByRole("button", { name: "Show more" })).toHaveAttribute(
      "aria-controls",
      evaluationEl.id,
    );
  });

  it("offers Codex edit, pause, and clear controls and sends direct goal actions", async () => {
    render(
      <AppProvider>
        <ThreadGoalDock
          threadId="thread-1"
          state={{
            sourceItemId: "goal-1",
            itemState: "completed",
            objective: "Ship goal dock",
            status: "active",
            action: "set",
            availableActions: ["edit", "pause", "clear"],
          }}
          placement="composer"
          onDismiss={() => undefined}
        />
      </AppProvider>,
    );

    expect(screen.getByRole("button", { name: "Edit goal" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pause goal" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clear goal" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close goal" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Pause goal" }));
    await waitFor(() =>
      expect(bridgeMock.controlThreadGoal).toHaveBeenCalledWith({
        threadId: "thread-1",
        action: "pause",
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit goal" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Goal objective" }), {
      target: { value: "Ship edited goal" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(bridgeMock.controlThreadGoal).toHaveBeenCalledWith({
        threadId: "thread-1",
        action: "edit",
        objective: "Ship edited goal",
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Clear goal" }));
    await waitFor(() =>
      expect(bridgeMock.controlThreadGoal).toHaveBeenCalledWith({
        threadId: "thread-1",
        action: "clear",
      }),
    );
  });

  it("offers resume for a paused Codex goal", () => {
    render(
      <AppProvider>
        <ThreadGoalDock
          threadId="thread-1"
          state={{
            sourceItemId: "goal-1",
            itemState: "completed",
            objective: "Ship goal dock",
            status: "paused",
            action: "updated",
            availableActions: ["edit", "resume", "clear"],
          }}
          placement="composer"
          onDismiss={() => undefined}
        />
      </AppProvider>,
    );

    expect(screen.getByRole("button", { name: "Resume goal" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pause goal" })).not.toBeInTheDocument();
  });

  it("abbreviates five-digit token counts", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-12T10:00:10Z"));

    render(
      <AppProvider>
        <ThreadGoalDock
          threadId="thread-1"
          state={{
            sourceItemId: "goal-1",
            itemState: "completed",
            objective: "Ship goal dock",
            status: "complete",
            action: "updated",
            tokenBudget: null,
            tokensUsed: 11_199,
            timeUsedSeconds: 621,
            updatedAt: Date.parse("2026-05-12T10:00:10Z") / 1000,
          }}
          placement="composer"
          onDismiss={() => undefined}
        />
      </AppProvider>,
    );

    expect(screen.getByText("Complete · 11K tokens")).toBeInTheDocument();
    expect(screen.getByText("10m 21s")).toBeInTheDocument();
  });

  it("shows evaluator check count and surfaces the last evaluation reason in the objective tooltip", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-12T10:00:10Z"));

    render(
      <AppProvider>
        <ThreadGoalDock
          threadId="thread-1"
          state={{
            sourceItemId: "goal-1",
            itemState: "completed",
            objective: "All auth tests pass",
            status: "active",
            action: "updated",
            tokensUsed: 5000,
            timeUsedSeconds: 60,
            iterations: 3,
            lastReason: "login.test.ts still failing",
            updatedAt: Date.parse("2026-05-12T10:00:10Z") / 1000,
          }}
          placement="composer"
          onDismiss={() => undefined}
        />
      </AppProvider>,
    );

    expect(screen.getByText("3 checks")).toBeInTheDocument();

    expect(screen.getByText(/login\.test\.ts still failing/)).toBeInTheDocument();
  });

  it("swaps the dock icon to the achieved indicator when the goal completes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-12T10:00:10Z"));

    const { container, rerender } = render(
      <AppProvider>
        <ThreadGoalDock
          threadId="thread-1"
          state={{
            sourceItemId: "goal-1",
            itemState: "completed",
            objective: "Ship goal dock",
            status: "active",
            action: "set",
          }}
          placement="composer"
          onDismiss={() => undefined}
        />
      </AppProvider>,
    );

    const dock = screen.getByLabelText("Thread goal dock");
    const activeIcon = dock.querySelector("svg.lucide-target");
    expect(activeIcon).not.toBeNull();
    expect(dock.querySelector("svg.lucide-circle-check-big")).toBeNull();

    rerender(
      <AppProvider>
        <ThreadGoalDock
          threadId="thread-1"
          state={{
            sourceItemId: "goal-1",
            itemState: "completed",
            objective: "Ship goal dock",
            status: "complete",
            action: "updated",
            tokensUsed: 1200,
            timeUsedSeconds: 90,
          }}
          placement="composer"
          onDismiss={() => undefined}
        />
      </AppProvider>,
    );

    const completeIcon = container.querySelector("svg.lucide-circle-check-big");
    expect(completeIcon).not.toBeNull();
    expect(completeIcon?.classList.contains("text-success")).toBe(true);
    expect(container.querySelector("svg.lucide-target")).toBeNull();
  });

  it.each([
    ["failed", "Failed", "lucide-circle-x"],
    ["cancelled", "Cancelled", "lucide-circle-stop"],
  ] as const)("renders a %s terminal goal outcome", (status, label, iconClass) => {
    render(
      <AppProvider>
        <ThreadGoalDock
          threadId="thread-1"
          state={{
            sourceItemId: `goal-${status}`,
            itemState: "completed",
            objective: "Ship goal dock",
            status,
            action: "updated",
            lastReason: `${label} by provider`,
          }}
          placement="composer"
          onDismiss={() => undefined}
        />
      </AppProvider>,
    );

    expect(screen.getByText(label)).toBeInTheDocument();
    expect(document.querySelector(`svg.${iconClass}`)).not.toBeNull();
    expect(screen.getByText(new RegExp(`${label} by provider`))).toBeInTheDocument();
  });

  it("advances active goal elapsed time locally between server updates", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-12T10:00:10Z"));

    render(
      <AppProvider>
        <ThreadGoalDock
          threadId="thread-1"
          state={{
            sourceItemId: "goal-1",
            itemState: "completed",
            objective: "Ship goal dock",
            status: "active",
            action: "updated",
            timeUsedSeconds: 10,
            updatedAt: Date.parse("2026-05-12T10:00:10Z") / 1000,
          }}
          placement="composer"
          onDismiss={() => undefined}
        />
      </AppProvider>,
    );

    expect(screen.getByText("10s")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(3000);
    });

    expect(screen.getByText("13s")).toBeInTheDocument();
  });

  it("keeps active goal elapsed time across dock remounts without a server timestamp", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-12T10:00:00Z"));
    const state = {
      sourceItemId: "goal-remount-no-timestamp",
      itemState: "completed" as const,
      objective: "Ship goal dock",
      status: "active" as const,
      action: "set" as const,
      timeUsedSeconds: 0,
    };

    const first = render(
      <AppProvider>
        <ThreadGoalDock
          threadId="thread-1"
          state={state}
          placement="composer"
          onDismiss={() => undefined}
        />
      </AppProvider>,
    );

    vi.setSystemTime(new Date("2026-05-12T10:01:10Z"));
    first.unmount();

    render(
      <AppProvider>
        <ThreadGoalDock
          threadId="thread-1"
          state={state}
          placement="composer"
          onDismiss={() => undefined}
        />
      </AppProvider>,
    );

    expect(screen.getByText("1m 10s")).toBeInTheDocument();
  });
});
