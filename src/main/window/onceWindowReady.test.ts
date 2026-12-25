import type { BrowserWindow } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onceWindowReady } from "./onceWindowReady";

function createWindow() {
  const handlers: Record<string, () => void> = {};
  const listen = (event: string, handler: () => void) => {
    handlers[event] = handler;
  };
  let destroyed = false;
  return {
    emit: (event: string) => handlers[event]?.(),
    destroy: () => {
      destroyed = true;
    },
    window: {
      once: listen,
      isDestroyed: () => destroyed,
      webContents: { on: listen },
    } as unknown as BrowserWindow,
  };
}

describe("onceWindowReady", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("reveals a loaded Linux window whose first paint is never reported", () => {
    const { window, emit } = createWindow();
    const reveal = vi.fn<() => void>();
    onceWindowReady(window, reveal, "linux");

    emit("did-finish-load");
    vi.runAllTimers();

    expect(reveal).toHaveBeenCalledOnce();
  });

  it("reveals once when Linux reports both the load and the first paint", () => {
    const { window, emit } = createWindow();
    const reveal = vi.fn<() => void>();
    onceWindowReady(window, reveal, "linux");

    emit("did-finish-load");
    emit("ready-to-show");
    vi.runAllTimers();
    emit("did-finish-load");
    vi.runAllTimers();

    expect(reveal).toHaveBeenCalledOnce();
  });

  it("leaves a window closed while it was loading alone", () => {
    const { window, emit, destroy } = createWindow();
    const reveal = vi.fn<() => void>();
    onceWindowReady(window, reveal, "linux");

    emit("did-finish-load");
    destroy();
    vi.runAllTimers();

    expect(reveal).not.toHaveBeenCalled();
  });

  it.each(["win32", "darwin"] as const)("waits for the first paint on %s", (platform) => {
    const { window, emit } = createWindow();
    const reveal = vi.fn<() => void>();
    onceWindowReady(window, reveal, platform);

    emit("did-finish-load");
    vi.runAllTimers();
    expect(reveal).not.toHaveBeenCalled();

    emit("ready-to-show");
    expect(reveal).toHaveBeenCalledOnce();
  });
});
