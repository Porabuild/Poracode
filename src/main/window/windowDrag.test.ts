import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const electronMock = vi.hoisted(() => {
  const listeners = new Map<string, (event: unknown, ...args: unknown[]) => void>();
  const senderToWindow = new Map<unknown, unknown>();
  const cursor = { x: 200, y: 20 };
  return {
    listeners,
    senderToWindow,
    cursor,
    ipcMain: {
      on: vi.fn<(channel: string, listener: (event: unknown, ...args: unknown[]) => void) => void>(
        (channel, listener) => {
          listeners.set(channel, listener);
        },
      ),
    },
    BrowserWindow: {
      fromWebContents: vi.fn<(sender: unknown) => unknown>(
        (sender) => senderToWindow.get(sender) ?? null,
      ),
    },
    screen: {
      getCursorScreenPoint: vi.fn<() => { x: number; y: number }>(() => ({ ...cursor })),
    },
  };
});

vi.mock("electron", () => ({
  BrowserWindow: electronMock.BrowserWindow,
  screen: electronMock.screen,
}));

import { IPC_WINDOW_CHANNELS } from "@/shared/ipc";
import { registerWindowDragIpc } from "./windowDrag";

function createFakeWindow(
  overrides: Partial<{
    movable: boolean;
    fullscreen: boolean;
    minimized: boolean;
    maximized: boolean;
    bounds: { x: number; y: number; width: number; height: number };
    restoredBounds: { x: number; y: number; width: number; height: number };
  }> = {},
) {
  const emitter = new EventEmitter();
  let maximized = overrides.maximized ?? false;
  let bounds = overrides.bounds ?? { x: 100, y: 50, width: 1200, height: 800 };
  const restoredBounds = overrides.restoredBounds ?? { x: 80, y: 40, width: 900, height: 700 };
  const sender = { id: Math.random() };
  const win = Object.assign(emitter, {
    isDestroyed: () => false,
    isMovable: () => overrides.movable ?? true,
    isFullScreen: () => overrides.fullscreen ?? false,
    isMinimized: () => overrides.minimized ?? false,
    isMaximized: () => maximized,
    unmaximize: vi.fn<() => void>(() => {
      maximized = false;
      bounds = { ...restoredBounds };
    }),
    getBounds: vi.fn<() => { x: number; y: number; width: number; height: number }>(() => ({
      ...bounds,
    })),
    setBounds: vi.fn<(next: { x: number; y: number; width: number; height: number }) => void>(
      (next) => {
        bounds = { ...next };
      },
    ),
  });
  electronMock.senderToWindow.set(sender, win);
  return { win, sender };
}

describe("registerWindowDragIpc", () => {
  beforeEach(() => {
    electronMock.listeners.clear();
    electronMock.senderToWindow.clear();
    electronMock.cursor.x = 200;
    electronMock.cursor.y = 20;
    registerWindowDragIpc(electronMock.ipcMain as never);
  });

  it("moves a normal window by cursor delta while keeping exact width and height", () => {
    const { win, sender } = createFakeWindow({
      bounds: { x: 100, y: 50, width: 1200, height: 800 },
    });
    const start = electronMock.listeners.get(IPC_WINDOW_CHANNELS.windowDragStart)!;
    const move = electronMock.listeners.get(IPC_WINDOW_CHANNELS.windowDragMove)!;
    const end = electronMock.listeners.get(IPC_WINDOW_CHANNELS.windowDragEnd)!;

    start({ sender });
    electronMock.cursor.x = 260;
    electronMock.cursor.y = 75;
    move({ sender });
    expect(win.setBounds).toHaveBeenCalledWith({ x: 160, y: 105, width: 1200, height: 800 }, false);

    end({ sender });
    electronMock.cursor.x = 400;
    move({ sender });
    expect(win.setBounds).toHaveBeenCalledTimes(1);
  });

  it("unmaximizes a maximized window under the cursor by horizontal grab ratio", () => {
    electronMock.cursor.x = 500;
    electronMock.cursor.y = 12;
    const { win, sender } = createFakeWindow({
      maximized: true,
      bounds: { x: 0, y: 0, width: 2000, height: 1000 },
      restoredBounds: { x: 100, y: 100, width: 1000, height: 700 },
    });

    electronMock.listeners.get(IPC_WINDOW_CHANNELS.windowDragStart)!({ sender });
    expect(win.unmaximize).toHaveBeenCalledOnce();
    // Ratio is 500/2000 = 0.25 -> x = 500 - 1000 * 0.25 = 250; grabOffsetY = 12 -> y = 0.
    expect(win.setBounds).toHaveBeenCalledWith({ x: 250, y: 0, width: 1000, height: 700 }, false);

    electronMock.cursor.x = 540;
    electronMock.cursor.y = 32;
    electronMock.listeners.get(IPC_WINDOW_CHANNELS.windowDragMove)!({ sender });
    expect(win.setBounds).toHaveBeenLastCalledWith(
      { x: 290, y: 20, width: 1000, height: 700 },
      false,
    );
  });

  it("ignores fullscreen or non-movable windows and clears active drag on blur", () => {
    const fullscreen = createFakeWindow({ fullscreen: true });
    electronMock.listeners.get(IPC_WINDOW_CHANNELS.windowDragStart)!({ sender: fullscreen.sender });
    electronMock.listeners.get(IPC_WINDOW_CHANNELS.windowDragMove)!({ sender: fullscreen.sender });
    expect(fullscreen.win.setBounds).not.toHaveBeenCalled();

    const nonMovable = createFakeWindow({ movable: false });
    electronMock.listeners.get(IPC_WINDOW_CHANNELS.windowDragStart)!({ sender: nonMovable.sender });
    electronMock.listeners.get(IPC_WINDOW_CHANNELS.windowDragMove)!({ sender: nonMovable.sender });
    expect(nonMovable.win.setBounds).not.toHaveBeenCalled();

    const normal = createFakeWindow();
    electronMock.listeners.get(IPC_WINDOW_CHANNELS.windowDragStart)!({ sender: normal.sender });
    normal.win.emit("blur");
    electronMock.cursor.x = 320;
    electronMock.listeners.get(IPC_WINDOW_CHANNELS.windowDragMove)!({ sender: normal.sender });
    expect(normal.win.setBounds).not.toHaveBeenCalled();
  });
});
