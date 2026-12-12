import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";

const electronMock = vi.hoisted(() => {
  const image = { isEmpty: vi.fn<() => boolean>(() => false) };
  return {
    app: {
      isPackaged: true,
      version: "1.0.0",
      getVersion: vi.fn<() => string>(() => "1.0.0"),
      getPath: vi.fn<(name: string) => string>(() => ""),
      dock: { setIcon: vi.fn<(image: unknown) => void>() },
    },
    image,
    createFromPath: vi.fn<(path: string) => typeof image>(),
  };
});

vi.mock("electron", () => ({
  app: electronMock.app,
  nativeImage: { createFromPath: electronMock.createFromPath },
}));

import { refreshMacDockIcon } from "./macDockIcon";

const tempDirs: string[] = [];

function freshUserData(): string {
  const dir = mkdtempSync(join(tmpdir(), "poracode-dock-icon-"));
  tempDirs.push(dir);
  return dir;
}

describe("refreshMacDockIcon", () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    electronMock.app.isPackaged = true;
    electronMock.app.version = "1.0.0";
    electronMock.app.getVersion.mockImplementation(() => electronMock.app.version);
    electronMock.app.getPath.mockImplementation(() => freshUserData());
    electronMock.image.isEmpty.mockReturnValue(false);
    electronMock.createFromPath.mockReturnValue(electronMock.image);
  });

  it("sets the packaged macOS Dock icon from app resources", () => {
    refreshMacDockIcon("darwin", "/Applications/Poracode.app/Contents/Resources", {
      userDataPath: freshUserData(),
      clearDelayMs: 86_400_000,
    });

    expect(electronMock.createFromPath).toHaveBeenCalledWith(
      expect.stringMatching(/[\\/]app-icon\.png$/u),
    );
    expect(electronMock.app.dock.setIcon).toHaveBeenCalledWith(electronMock.image);
  });

  it("clears the Dock override so the pinned image buffer is released", () => {
    vi.useFakeTimers();
    const userDataPath = freshUserData();
    refreshMacDockIcon("darwin", "/resources", {
      userDataPath,
      clearDelayMs: 5_000,
    });

    expect(electronMock.app.dock.setIcon).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5_000);
    expect(electronMock.app.dock.setIcon).toHaveBeenLastCalledWith(null);
  });

  it("skips the refresh once the current app version has already applied it", () => {
    const userDataPath = freshUserData();
    refreshMacDockIcon("darwin", "/resources", {
      userDataPath,
      appVersion: "2.0.0",
      clearDelayMs: 86_400_000,
    });
    refreshMacDockIcon("darwin", "/resources", {
      userDataPath,
      appVersion: "2.0.0",
      clearDelayMs: 86_400_000,
    });

    expect(electronMock.createFromPath).toHaveBeenCalledTimes(1);
    expect(electronMock.app.dock.setIcon).toHaveBeenCalledTimes(1);
  });

  it("does nothing outside packaged macOS apps", () => {
    refreshMacDockIcon("win32", "/resources");
    electronMock.app.isPackaged = false;
    refreshMacDockIcon("darwin", "/resources");

    expect(electronMock.createFromPath).not.toHaveBeenCalled();
    expect(electronMock.app.dock.setIcon).not.toHaveBeenCalled();
  });

  it("does not set an empty image", () => {
    electronMock.image.isEmpty.mockReturnValue(true);

    refreshMacDockIcon("darwin", "/resources");

    expect(electronMock.app.dock.setIcon).not.toHaveBeenCalled();
  });

  it("ships a centered stable runtime icon inside the macOS optical safe area", async () => {
    const { data, info } = await sharp(resolve("build/icon-mac.png"))
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    let minX = info.width;
    let minY = info.height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < info.height; y += 1) {
      for (let x = 0; x < info.width; x += 1) {
        if (data[(y * info.width + x) * 4 + 3] === 0) continue;
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
    }

    expect(info).toMatchObject({ width: 1024, height: 1024 });
    expect({ minX, minY, maxX, maxY }).toEqual({
      minX: 100,
      minY: 100,
      maxX: 923,
      maxY: 923,
    });
  });
});

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
