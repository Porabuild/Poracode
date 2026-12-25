import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reloadBalance } from "./reloadBalance";

function setup() {
  const page = Object.assign(new EventEmitter(), {
    getURL: () => "https://example.org/billing",
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    reload: vi.fn<() => void>(),
  });
  const controller = new AbortController();
  const read = vi.fn<() => Promise<number | undefined>>().mockResolvedValue(1);
  const result = reloadBalance(page as unknown as WebContents, controller.signal, read);
  return { page, controller, read, result };
}

describe("session billing reload", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for a new document and its delayed payment widget", async () => {
    vi.useFakeTimers();
    const { page, read, result } = setup();
    read.mockResolvedValueOnce(undefined);
    expect(page.reload).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    page.emit("did-finish-load");
    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toBe(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(page.eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["abort", "destroyed", "redirect", "navigation", "timeout", "failure"])(
    "stops on %s without reading the old document",
    async (reason) => {
      vi.useFakeTimers();
      const { page, controller, read, result } = setup();
      const preventDefault = vi.fn<() => void>();
      page.emit("will-redirect", { isMainFrame: false, preventDefault });
      expect(preventDefault).not.toHaveBeenCalled();
      switch (reason) {
        case "abort":
          controller.abort();
          break;
        case "destroyed":
          page.emit("destroyed");
          break;
        case "navigation":
        case "redirect":
          page.emit(reason === "redirect" ? "will-redirect" : "will-navigate", {
            isMainFrame: true,
            preventDefault,
          });
          break;
        case "timeout":
          await vi.advanceTimersByTimeAsync(30_000);
          break;
        case "failure":
          page.emit("did-fail-load", {}, -1, "", "", true);
          break;
      }
      page.emit("did-finish-load");
      expect(preventDefault).toHaveBeenCalledTimes(
        ["redirect", "navigation"].includes(reason) ? 1 : 0,
      );
      await expect(result).resolves.toBeUndefined();
      expect(read).not.toHaveBeenCalled();
      expect(page.eventNames()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
