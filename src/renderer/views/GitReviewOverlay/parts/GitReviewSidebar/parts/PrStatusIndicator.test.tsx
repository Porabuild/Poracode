// @vitest-environment jsdom
import { createContext, use, type MouseEventHandler, type ReactNode } from "react";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { PrStatusIndicator, type PrStatusIndicatorReadiness } from "./PrStatusIndicator";

vi.mock("@heroui/react", () => {
  const PopoverState = createContext<{
    isOpen: boolean;
    onOpenChange?: ((open: boolean) => void) | undefined;
  }>({ isOpen: false });

  function Popover(props: {
    children?: ReactNode;
    isOpen?: boolean;
    onOpenChange?: (open: boolean) => void;
  }) {
    const isOpen = Boolean(props.isOpen);
    return (
      <PopoverState.Provider value={{ isOpen, onOpenChange: props.onOpenChange }}>
        <div data-testid="popover-root" data-open={isOpen ? "true" : "false"}>
          {props.children}
        </div>
      </PopoverState.Provider>
    );
  }
  Popover.Trigger = (props: {
    children?: ReactNode;
    className?: string;
    "aria-label"?: string;
    onMouseEnter?: MouseEventHandler<HTMLDivElement>;
    onMouseLeave?: MouseEventHandler<HTMLDivElement>;
  }) => {
    const { isOpen, onOpenChange } = use(PopoverState);
    return (
      <div
        role="button"
        tabIndex={0}
        aria-label={props["aria-label"]}
        className={props.className}
        onClick={() => onOpenChange?.(!isOpen)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onOpenChange?.(!isOpen);
          }
        }}
        onMouseEnter={props.onMouseEnter}
        onMouseLeave={props.onMouseLeave}
      >
        {props.children}
      </div>
    );
  };
  Popover.Content = (props: { children?: ReactNode; className?: string }) => (
    <div data-testid="popover-content" className={props.className}>
      {props.children}
    </div>
  );
  Popover.Dialog = (props: { children?: ReactNode; className?: string; "aria-label"?: string }) => (
    <div role="dialog" aria-label={props["aria-label"]} className={props.className}>
      {props.children}
    </div>
  );

  return { Popover };
});

const baseReadiness: PrStatusIndicatorReadiness = {
  state: "open",
  tone: "danger",
  statusLabel: "Merging is blocked",
  isInMergeQueue: false,
  mergeQueue: undefined,
  mergeQueueRemoval: undefined,
  isPendingChecksBlock: false,
  isAwaitingReview: false,
  isBlocked: true,
  blockReason: "Required reviews, conversations, or status checks not met.",
  reviewDecision: undefined,
};

describe("PrStatusIndicator", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders a single status trigger with only the dot and places details in the popover", () => {
    render(<PrStatusIndicator readiness={baseReadiness} />);

    const trigger = screen.getByRole("button", { name: "Merging is blocked" });
    expect(trigger).toHaveTextContent("");
    expect(trigger.querySelector("button")).toBeNull();
    expect(trigger.querySelector(".rounded-full")).toHaveClass("bg-danger");

    const popover = screen.getByTestId("popover-content");
    expect(popover).toHaveTextContent("Merging is blocked");
    expect(popover).toHaveTextContent("Required reviews, conversations, or status checks not met.");
  });

  it("opens as a non-focus-stealing region on hover and closes after pointer leave", async () => {
    render(<PrStatusIndicator readiness={baseReadiness} />);

    const root = screen.getByTestId("popover-root");
    expect(root).toHaveAttribute("data-open", "false");

    const trigger = screen.getByRole("button", { name: "Merging is blocked" });
    fireEvent.mouseEnter(trigger);
    await act(() => vi.advanceTimersByTimeAsync(150));
    expect(root).toHaveAttribute("data-open", "true");

    // Hover open uses a non-dialog region so focus is not stolen from active inputs.
    const region = screen.getByRole("region", { name: "Merge status" });
    expect(screen.queryByRole("dialog", { name: "Merge status" })).not.toBeInTheDocument();

    fireEvent.mouseLeave(trigger);
    fireEvent.mouseEnter(region.firstElementChild!);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(root).toHaveAttribute("data-open", "true");

    fireEvent.mouseLeave(region.firstElementChild!);
    await act(() => vi.advanceTimersByTimeAsync(150));
    expect(root).toHaveAttribute("data-open", "false");
  });

  it("keeps a click-opened dialog open when the pointer leaves the trigger", async () => {
    render(<PrStatusIndicator readiness={baseReadiness} />);

    const root = screen.getByTestId("popover-root");
    const trigger = screen.getByRole("button", { name: "Merging is blocked" });

    fireEvent.click(trigger);
    expect(root).toHaveAttribute("data-open", "true");
    expect(screen.getByRole("dialog", { name: "Merge status" })).toBeInTheDocument();

    fireEvent.mouseLeave(trigger);
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(root).toHaveAttribute("data-open", "true");
  });

  it("shows merge queue position, state, and ETA inside the popover", () => {
    render(
      <PrStatusIndicator
        readiness={{
          ...baseReadiness,
          tone: "warning",
          statusLabel: "Queued",
          isInMergeQueue: true,
          isBlocked: false,
          blockReason: undefined,
          mergeQueue: {
            position: 2,
            state: "awaiting-checks",
            estimatedTimeToMerge: 180,
          },
        }}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Queued #2" });
    expect(trigger).toHaveTextContent("");
    expect(trigger.querySelector("svg")).not.toBeNull();

    const popover = screen.getByTestId("popover-content");
    expect(popover).toHaveTextContent("Queued");
    expect(popover).toHaveTextContent("#2");
    expect(popover).toHaveTextContent("Waiting for merge queue checks.");
    expect(popover).toHaveTextContent("ETA 3m");
  });

  it("shows soft-block guidance for pending checks and awaiting review instead of the generic reason", () => {
    const view = render(
      <PrStatusIndicator
        readiness={{
          ...baseReadiness,
          tone: "warning",
          statusLabel: "Checks pending",
          isPendingChecksBlock: true,
        }}
      />,
    );

    const popover = screen.getByTestId("popover-content");
    expect(popover).toHaveTextContent("Checks pending");
    expect(popover).toHaveTextContent("Waiting for checks to finish.");
    expect(popover).not.toHaveTextContent(
      "Required reviews, conversations, or status checks not met.",
    );

    view.rerender(
      <PrStatusIndicator
        readiness={{
          ...baseReadiness,
          tone: "warning",
          statusLabel: "Awaiting review",
          isAwaitingReview: true,
        }}
      />,
    );
    expect(popover).toHaveTextContent("Awaiting review");
    expect(popover).toHaveTextContent("Awaiting a required review.");
    expect(popover).not.toHaveTextContent(
      "Required reviews, conversations, or status checks not met.",
    );
  });

  it("omits the details section and divider when no extra detail applies", () => {
    render(
      <PrStatusIndicator
        readiness={{
          ...baseReadiness,
          state: "draft",
          tone: "draft",
          statusLabel: "Draft",
          isBlocked: false,
          blockReason: undefined,
        }}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Merge status" });
    expect(dialog).toHaveTextContent("Draft");
    expect(dialog.querySelector(".border-b")).toBeNull();
  });

  it("shows merge queue removal reasons, review decisions, and stack blockers in the popover", () => {
    const view = render(
      <PrStatusIndicator
        readiness={{
          ...baseReadiness,
          blockReason: undefined,
          reviewDecision: "CHANGES_REQUESTED",
          mergeQueueRemoval: {
            id: "rem-1",
            reason: "checks-failed",
            removedAt: "2026-10-01T01:00:00.000Z",
          },
        }}
        stackBlockerMessage="Lower layers include a draft PR."
      />,
    );

    const popover = screen.getByTestId("popover-content");
    expect(popover).toHaveTextContent("Removed from merge queue: checks failed.");
    expect(popover).toHaveTextContent("Changes requested");
    expect(popover).toHaveTextContent("Lower layers include a draft PR.");

    view.rerender(
      <PrStatusIndicator
        readiness={{
          ...baseReadiness,
          tone: "success",
          statusLabel: "Checks passed",
          isBlocked: false,
          blockReason: undefined,
          reviewDecision: "APPROVED",
          mergeQueueRemoval: {
            id: "rem-2",
            reason: "merge-conflict",
            removedAt: "2026-10-01T01:05:00.000Z",
          },
        }}
      />,
    );
    expect(popover).toHaveTextContent("Removed from merge queue: merge conflict.");
    expect(popover).toHaveTextContent("Approved");

    // Approved note is omitted while another blocker still prevents merging.
    view.rerender(
      <PrStatusIndicator
        readiness={{
          ...baseReadiness,
          isBlocked: true,
          reviewDecision: "APPROVED",
        }}
      />,
    );
    expect(popover).not.toHaveTextContent("Approved");
  });
});
