import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type { RemoteTerminalWatchResultError } from "@/shared/remote/protocol";
import { TerminalFeedStatus } from "./TerminalFeedStatus";
import { TERMINAL_FEED_STATUS_GRACE_MS } from "./terminalFeedStatusGrace";

const notFound: RemoteTerminalWatchResultError = {
  status: "error",
  code: "not-found",
  retryable: false,
};
const retrying: RemoteTerminalWatchResultError = {
  status: "error",
  code: "unavailable",
  retryable: true,
};

describe("TerminalFeedStatus", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    { name: "a shell the host has not registered yet", props: { error: notFound } },
    { name: "a retrying watch", props: { error: retrying } },
    { name: "the initial load", props: { error: null, loading: true } },
  ])("hides $name while the terminal connects", ({ props }) => {
    render(<TerminalFeedStatus {...props} />);
    expect(screen.queryByRole("status")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(TERMINAL_FEED_STATUS_GRACE_MS - 1);
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows a connecting status that outlasts the grace window", () => {
    render(<TerminalFeedStatus error={notFound} />);

    act(() => {
      vi.advanceTimersByTime(TERMINAL_FEED_STATUS_GRACE_MS);
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Terminal output is unavailable. Reconnect to try again.",
    );
  });

  it("never shows a status that clears within the grace window", () => {
    const { unmount } = render(<TerminalFeedStatus error={notFound} />);
    act(() => {
      vi.advanceTimersByTime(TERMINAL_FEED_STATUS_GRACE_MS / 2);
    });
    // The surface unmounts the status once its feed recovers.
    unmount();
    act(() => {
      vi.advanceTimersByTime(TERMINAL_FEED_STATUS_GRACE_MS);
    });
    expect(screen.queryByRole("status")).toBeNull();

    // The next status starts a fresh window.
    render(<TerminalFeedStatus error={retrying} />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it.each([
    {
      name: "denied access",
      props: { error: { status: "error", code: "forbidden", retryable: false } as const },
      text: "Terminal access denied.",
    },
    {
      name: "output unavailable after retries",
      props: { error: { status: "error", code: "unavailable", retryable: false } as const },
      text: "Terminal output is unavailable.",
    },
    { name: "failed input", props: { error: notFound, inputFailed: true }, text: "input failed" },
  ])("shows $name immediately", ({ props, text }) => {
    render(<TerminalFeedStatus {...props} />);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(text);
    // A corner system message on the shared raised surface, not a band.
    expect(status).toHaveClass("content-surface");
    expect(status.parentElement).toHaveClass("items-end", "justify-end");
  });

  it("lifts the card above the visible scroll-to-bottom button", () => {
    const failure = { status: "error", code: "forbidden", retryable: false } as const;
    const { rerender } = render(<TerminalFeedStatus error={failure} />);
    expect(screen.getByRole("status").parentElement).toHaveClass("pb-2");

    rerender(<TerminalFeedStatus error={failure} clearScrollButton />);
    expect(screen.getByRole("status").parentElement).toHaveClass("pb-14");
  });

  it("shows a real failure at once even while a connecting status was hidden", () => {
    const { rerender } = render(<TerminalFeedStatus error={notFound} />);
    expect(screen.queryByRole("status")).toBeNull();

    rerender(
      <TerminalFeedStatus error={{ status: "error", code: "forbidden", retryable: false }} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Terminal access denied.");
  });
});
