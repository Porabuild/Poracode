import { BrowserWindow, screen, type IpcMain, type IpcMainEvent } from "electron";
import { IPC_WINDOW_CHANNELS } from "@/shared/ipc";

interface ActiveWindowDrag {
  startCursorX: number;
  startCursorY: number;
  startBounds: Electron.Rectangle;
  cleanup: () => void;
}

const activeDrags = new WeakMap<BrowserWindow, ActiveWindowDrag>();

function clearWindowDrag(win: BrowserWindow): void {
  const existing = activeDrags.get(win);
  if (!existing) return;
  activeDrags.delete(win);
  existing.cleanup();
}

function windowForEvent(event: IpcMainEvent): BrowserWindow | null {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return null;
  return win;
}

/**
 * Registers main-process window drag handlers for pointer drags initiated over
 * interactive header controls (where native CSS `-webkit-app-region: drag`
 * cannot run without swallowing clicks).
 */
export function registerWindowDragIpc(ipcMain: IpcMain): void {
  ipcMain.on(IPC_WINDOW_CHANNELS.windowDragStart, (event) => {
    const win = windowForEvent(event);
    if (!win || !win.isMovable() || win.isFullScreen() || win.isMinimized()) return;

    clearWindowDrag(win);

    const cursor = screen.getCursorScreenPoint();
    let startBounds: Electron.Rectangle;
    if (win.isMaximized()) {
      const maxBounds = win.getBounds();
      const ratio =
        maxBounds.width > 0
          ? Math.max(0.1, Math.min(0.9, (cursor.x - maxBounds.x) / maxBounds.width))
          : 0.5;
      const grabOffsetY = Math.max(8, Math.min(24, cursor.y - maxBounds.y));
      win.unmaximize();
      const restored = win.getBounds();
      startBounds = {
        x: Math.round(cursor.x - restored.width * ratio),
        y: Math.round(cursor.y - grabOffsetY),
        width: restored.width,
        height: restored.height,
      };
      win.setBounds(startBounds, false);
    } else {
      startBounds = win.getBounds();
    }

    const onReset = () => clearWindowDrag(win);
    win.once("blur", onReset);
    win.once("closed", onReset);
    activeDrags.set(win, {
      startCursorX: cursor.x,
      startCursorY: cursor.y,
      startBounds,
      cleanup: () => {
        if (!win.isDestroyed()) {
          win.removeListener("blur", onReset);
          win.removeListener("closed", onReset);
        }
      },
    });
  });

  ipcMain.on(IPC_WINDOW_CHANNELS.windowDragMove, (event) => {
    const win = windowForEvent(event);
    if (!win) return;
    const drag = activeDrags.get(win);
    if (!drag || !win.isMovable() || win.isFullScreen() || win.isMinimized()) return;
    const cursor = screen.getCursorScreenPoint();
    // Pass explicit width/height so Windows fractional DPI scaling does not drift window size.
    win.setBounds(
      {
        x: Math.round(drag.startBounds.x + (cursor.x - drag.startCursorX)),
        y: Math.round(drag.startBounds.y + (cursor.y - drag.startCursorY)),
        width: drag.startBounds.width,
        height: drag.startBounds.height,
      },
      false,
    );
  });

  ipcMain.on(IPC_WINDOW_CHANNELS.windowDragEnd, (event) => {
    const win = windowForEvent(event);
    if (win) clearWindowDrag(win);
  });
}
