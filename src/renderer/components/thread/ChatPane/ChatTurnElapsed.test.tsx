import { I18nProvider } from "@lingui/react";
import { act, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/renderer/i18n/i18n";
import { ChatTurnElapsedFooter, ChatTurnStatus } from "./ChatTurnElapsed";

describe("ChatTurnElapsedFooter", () => {
  afterEach(() => vi.useRealTimers());

  it("renders a live label before effects run", () => {
    const markup = renderToStaticMarkup(
      <I18nProvider i18n={i18n}>
        <ChatTurnElapsedFooter turn={{ startedAt: 1_000, endedAt: null }} />
      </I18nProvider>,
    );

    expect(markup).toContain("Working…");
  });

  it("keeps a label while a new turn pauses before its first timer tick", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const view = (isPaused: boolean) => (
      <I18nProvider i18n={i18n}>
        <ChatTurnElapsedFooter turn={{ startedAt: 1_000, endedAt: null }} isPaused={isPaused} />
      </I18nProvider>
    );
    const { rerender } = render(view(false));
    expect(screen.getByText("Working…")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(200);
    });
    rerender(view(true));
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText("Working…")).toHaveClass("text-muted");

    rerender(view(false));
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.getByText("Working for 1s")).toBeInTheDocument();
  });

  it("renders a completed duration in the same commit", () => {
    const markup = renderToStaticMarkup(
      <I18nProvider i18n={i18n}>
        <ChatTurnElapsedFooter turn={{ startedAt: 1_000, endedAt: 215_000 }} />
      </I18nProvider>,
    );

    expect(markup).toContain("Worked for 3m 34s");
  });

  describe("compact ChatTurnStatus", () => {
    it("renders icon and elapsed duration without visible Working wording", () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000);
      const view = (isPaused: boolean) => (
        <I18nProvider i18n={i18n}>
          <ChatTurnStatus turn={{ startedAt: 1_000, endedAt: null }} isPaused={isPaused} compact />
        </I18nProvider>
      );
      const { container, rerender } = render(view(false));
      const status = screen.getByRole("status", { name: "Working…" });
      expect(status).toHaveTextContent("0s");
      expect(container.querySelector(".poracode-turn-active-icon")).not.toBeNull();
      expect(screen.queryByText(/Working/)).toBeNull();

      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(status).toHaveTextContent("1s");
      expect(status).toHaveAttribute("aria-label", "Working for 1s");

      act(() => {
        vi.advanceTimersByTime(69_000);
      });
      expect(status).toHaveTextContent("1m 10s");
      expect(status).toHaveAttribute("aria-label", "Working for 1m 10s");

      act(() => {
        vi.advanceTimersByTime(7_130_000);
      });
      expect(status).toHaveTextContent("2h");
      expect(status).toHaveAttribute("aria-label", "Working for 2h");
      expect(screen.queryByText(/Working/)).toBeNull();

      rerender(view(true));
      expect(container.querySelector(".poracode-turn-active-icon")).toBeNull();
      expect(screen.getByText("2h")).toHaveClass("text-muted");

      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(status).toHaveTextContent("2h");

      rerender(view(false));
      expect(container.querySelector(".poracode-turn-active-icon")).not.toBeNull();
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(status).toHaveTextContent("2h 1m");
      expect(status).toHaveAttribute("aria-label", "Working for 2h 1m");
    });
  });
});
