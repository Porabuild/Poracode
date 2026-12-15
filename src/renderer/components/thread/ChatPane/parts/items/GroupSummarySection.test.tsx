import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, render } from "@testing-library/react";
import { ListChecks, Plug } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "@/renderer/components/ui/provider";
import { messages as ruMessages } from "@/renderer/locales/ru/messages.po";
import { GroupSummarySection } from "./GroupSummarySection";

function Summary({ count, running = true }: { count: number; running?: boolean }) {
  return (
    <AppProvider>
      <GroupSummarySection
        section={{
          category: "mcp",
          count,
          label: count === 1 ? "MCP" : "MCPs",
          Icon: Plug,
          hasRunning: running,
        }}
        showRunning
      />
    </AppProvider>
  );
}

describe("GroupSummarySection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("keeps the animated count outside the shimmer text mask", () => {
    const { container } = render(<Summary count={3} />);
    const code = container.querySelector("code")!;
    const counter = code.firstElementChild!;
    const label = code.querySelector(".poracode-thinking-text")!;

    expect(code.textContent).toBe("3 MCPs");
    expect(label.textContent).toBe("MCPs");
    expect(counter.closest(".poracode-thinking-text")).toBeNull();
    expect(container.querySelector("svg")).toHaveClass(
      "size-3",
      "shrink-0",
      "text-[color:var(--muted)]",
    );
  });

  it("refreshes changed label glyphs while preserving the rolling counter", () => {
    const view = render(<Summary count={1} />);
    const counter = view.container.querySelector("code")!.firstElementChild;
    const previousLabel = view.container.querySelector(".poracode-thinking-text")!;
    const previousPosition = (previousLabel as HTMLElement).style.backgroundPositionX;

    view.rerender(<Summary count={2} />);
    const nextLabel = view.container.querySelector<HTMLElement>(".poracode-thinking-text")!;
    act(() => {
      vi.advanceTimersByTime(100);
    });

    // 100ms on the shared timer → -200 × (100 / 2200) ≈ -9.1% (same convention
    // as thinkingAnimator.test.tsx). Closing on the phase proves the remounted
    // label is registered and driven, not merely left with an empty style.
    expect(parseFloat(nextLabel.style.backgroundPositionX)).toBeCloseTo(-9.1, 1);
    expect(view.container.querySelector("code")!.firstElementChild).toBe(counter);
    expect(nextLabel).not.toBe(previousLabel);
    expect(nextLabel.textContent).toBe("MCPs");
    expect(nextLabel.style.backgroundPositionX).not.toBe(previousPosition);
    expect((previousLabel as HTMLElement).style.backgroundPositionX).toBe(previousPosition);
  });

  it("keeps a stable label mounted as its count grows", () => {
    const view = render(<Summary count={2} />);
    const label = view.container.querySelector(".poracode-thinking-text");
    const counter = view.container.querySelector("code")!.firstElementChild;

    view.rerender(<Summary count={3} />);

    expect(view.container.querySelector(".poracode-thinking-text")).toBe(label);
    expect(view.container.querySelector("code")!.firstElementChild).toBe(counter);
    expect(view.container.querySelector("code")!.textContent).toBe("3 MCPs");
  });

  it("stops shimmering when the category finishes", () => {
    const view = render(<Summary count={3} />);
    const label = view.container.querySelector<HTMLElement>(".poracode-thinking-text")!;
    const paintedPosition = label.style.backgroundPositionX;

    view.rerender(<Summary count={3} running={false} />);

    expect(view.container.querySelector(".poracode-thinking-text")).toBeNull();
    expect(view.container.querySelector("code")!.textContent).toBe("3 MCPs");

    // Going inactive must unregister the label, otherwise the shared timer
    // keeps repainting an invisible span (the loop thinkingAnimator.ts exists
    // to avoid).
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(label.style.backgroundPositionX).toBe(paintedPosition);
  });

  it("renders singular and plural plan summary labels with the plan icon", () => {
    const one = render(
      <AppProvider>
        <GroupSummarySection
          section={{
            category: "plan",
            count: 1,
            label: "plan",
            Icon: ListChecks,
            hasRunning: false,
          }}
          showRunning
        />
      </AppProvider>,
    );
    expect(one.container.querySelector("code")!.textContent).toBe("1 plan");
    expect(one.container.querySelector("svg.lucide-list-checks")).not.toBeNull();
    one.unmount();

    const two = render(
      <AppProvider>
        <GroupSummarySection
          section={{
            category: "plan",
            count: 2,
            label: "plans",
            Icon: ListChecks,
            hasRunning: false,
          }}
          showRunning
        />
      </AppProvider>,
    );
    expect(two.container.querySelector("code")!.textContent).toBe("2 plans");
    expect(two.container.querySelector("svg.lucide-list-checks")).not.toBeNull();
  });

  it("remounts the shimmer label and updates metadata across localized plural forms", () => {
    const ruI18n = setupI18n({ locale: "ru", messages: { ru: ruMessages } });
    const makeSection = (count: number) => ({
      category: "plan" as const,
      count,
      label: count === 1 ? "plan" : "plans",
      Icon: ListChecks,
      hasRunning: true,
    });

    const view = render(
      <I18nProvider i18n={ruI18n}>
        <GroupSummarySection section={makeSection(2)} showRunning />
      </I18nProvider>,
    );
    const firstLabel = view.container.querySelector<HTMLElement>(".poracode-thinking-text")!;
    expect(view.container.querySelector("code")!.textContent).toBe("2 плана");
    expect(firstLabel.dataset.poracodeShimmerText).toBe("плана");

    view.rerender(
      <I18nProvider i18n={ruI18n}>
        <GroupSummarySection section={makeSection(5)} showRunning />
      </I18nProvider>,
    );
    const secondLabel = view.container.querySelector<HTMLElement>(".poracode-thinking-text")!;
    expect(view.container.querySelector("code")!.textContent).toBe("5 планов");
    expect(secondLabel.dataset.poracodeShimmerText).toBe("планов");
    expect(secondLabel).not.toBe(firstLabel);
  });
});
