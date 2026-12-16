import { fireEvent } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { pushEscapeHandler } from "./overlayEscapeStack";

describe("overlayEscapeStack", () => {
  it("falls through to the lower handler when the top handler returns false", () => {
    const lower = vi.fn<() => void>();
    const upper = vi.fn<() => boolean>(() => false);
    const removeLower = pushEscapeHandler(lower);
    const removeUpper = pushEscapeHandler(upper);
    try {
      const event = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      window.dispatchEvent(event);
      expect(upper).toHaveBeenCalledOnce();
      expect(lower).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    } finally {
      removeUpper();
      removeLower();
    }
  });

  it("ignores IME composition Escape key events", () => {
    const handler = vi.fn<() => void>();
    const remove = pushEscapeHandler(handler);
    try {
      fireEvent.keyDown(window, { key: "Escape", isComposing: true });
      fireEvent.keyDown(window, { key: "Escape", keyCode: 229 });
      expect(handler).not.toHaveBeenCalled();

      fireEvent.keyDown(window, { key: "Escape" });
      expect(handler).toHaveBeenCalledOnce();
    } finally {
      remove();
    }
  });
});
