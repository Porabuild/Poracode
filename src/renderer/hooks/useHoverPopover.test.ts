// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHoverPopover } from "./useHoverPopover";

describe("useHoverPopover", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens after the hover delay and closes after leaving unless pointer enters content", async () => {
    const { result } = renderHook(() => useHoverPopover());

    expect(result.current.isOpen).toBe(false);
    expect(result.current.openedByHover).toBe(false);

    act(() => result.current.handleMouseEnterTrigger());
    await act(() => vi.advanceTimersByTimeAsync(149));
    expect(result.current.isOpen).toBe(false);

    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(result.current.isOpen).toBe(true);
    expect(result.current.openedByHover).toBe(true);

    act(() => {
      result.current.handleMouseLeave();
      result.current.handleMouseEnterContent();
    });
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(result.current.isOpen).toBe(true);

    act(() => result.current.handleMouseLeave());
    await act(() => vi.advanceTimersByTimeAsync(150));
    expect(result.current.isOpen).toBe(false);
    expect(result.current.openedByHover).toBe(false);
  });

  it("keeps an explicitly opened popover open across mouse leave", async () => {
    const { result } = renderHook(() => useHoverPopover());

    act(() => result.current.handleOpenChange(true));
    expect(result.current.isOpen).toBe(true);
    expect(result.current.openedByHover).toBe(false);

    act(() => result.current.handleMouseLeave());
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(result.current.isOpen).toBe(true);
    expect(result.current.openedByHover).toBe(false);

    act(() => result.current.handleOpenChange(false));
    expect(result.current.isOpen).toBe(false);
  });

  it("cancels pending hover open when mouse leaves early or hook unmounts", async () => {
    const { result, unmount } = renderHook(() => useHoverPopover());

    act(() => {
      result.current.handleMouseEnterTrigger();
      result.current.handleMouseLeave();
    });
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(result.current.isOpen).toBe(false);

    act(() => result.current.handleMouseEnterTrigger());
    unmount();
    await act(() => vi.advanceTimersByTimeAsync(300));
  });
});
