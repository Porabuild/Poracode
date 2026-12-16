import { StrictMode, useRef } from "react";
import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useMenuSearchAutofocus } from "./useMenuSearchAutofocus";

function Harness(props: { readonly isOpen: boolean; readonly mobile?: boolean }) {
  const searchRef = useRef<HTMLInputElement | null>(null);
  useMenuSearchAutofocus(props.isOpen, props.mobile ?? false, searchRef);
  return <input ref={searchRef} aria-label="Search" />;
}

describe("useMenuSearchAutofocus", () => {
  it("focuses the search input 50ms after opening on desktop, including under StrictMode", () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(
        <StrictMode>
          <Harness isOpen={false} />
        </StrictMode>,
      );
      const input = screen.getByRole("textbox", { name: "Search" });
      expect(input).not.toHaveFocus();

      rerender(
        <StrictMode>
          <Harness isOpen />
        </StrictMode>,
      );

      act(() => {
        vi.advanceTimersByTime(49);
      });
      expect(input).not.toHaveFocus();

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(input).toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels pending focus when closed or unmounted before 50ms", () => {
    vi.useFakeTimers();
    try {
      const { rerender, unmount } = render(<Harness isOpen />);
      const input = screen.getByRole("textbox", { name: "Search" });

      act(() => {
        vi.advanceTimersByTime(25);
      });
      rerender(<Harness isOpen={false} />);

      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(input).not.toHaveFocus();

      // Reopening schedules a fresh timer and unmounting cancels it cleanly.
      const spy = vi.spyOn(input, "focus");
      rerender(<Harness isOpen />);
      unmount();

      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not focus on mobile", () => {
    vi.useFakeTimers();
    try {
      render(<Harness isOpen mobile />);
      const input = screen.getByRole("textbox", { name: "Search" });

      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(input).not.toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
  });
});
