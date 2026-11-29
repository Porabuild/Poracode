// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DESKTOP_FONT_ACCESS_PROMPT_DISMISSAL_KEY,
  declineDesktopFontAccessPrompt,
  hasDesktopFontAccessPromptBeenDeclined,
  queryDesktopFontPermission,
  supportsDesktopFontAccess,
} from "./localFontAccess";

function installLocalFonts() {
  Object.defineProperty(window, "queryLocalFonts", {
    configurable: true,
    value: vi.fn<() => Promise<Array<{ family: string }>>>(),
  });
}

function installPermissions(
  query?: (descriptor: PermissionDescriptor) => Promise<PermissionStatus>,
) {
  Object.defineProperty(window.navigator, "permissions", {
    configurable: true,
    value: query ? { query } : undefined,
  });
}

afterEach(() => {
  Reflect.deleteProperty(window, "queryLocalFonts");
  Reflect.deleteProperty(window.navigator, "permissions");
  vi.restoreAllMocks();
});

describe("localFontAccess", () => {
  it("queries the browser's persisted local-fonts decision", async () => {
    installLocalFonts();
    const query = vi
      .fn<(descriptor: PermissionDescriptor) => Promise<PermissionStatus>>()
      .mockResolvedValue({ state: "prompt" } as PermissionStatus);
    installPermissions(query);

    await expect(queryDesktopFontPermission()).resolves.toBe("prompt");
    expect(query).toHaveBeenCalledExactlyOnceWith({ name: "local-fonts" });
  });

  it("treats unsupported enumeration and permission queries as unavailable", async () => {
    expect(supportsDesktopFontAccess()).toBe(false);
    await expect(queryDesktopFontPermission()).resolves.toBeNull();

    installLocalFonts();
    installPermissions();
    await expect(queryDesktopFontPermission()).resolves.toBeNull();
  });

  it("treats an unrecognized permission name as undecided", async () => {
    installLocalFonts();
    installPermissions(() => Promise.reject(new Error("unknown permission")));

    await expect(queryDesktopFontPermission()).resolves.toBeNull();
  });

  it("persists only an exact v1 dismissal", () => {
    expect(hasDesktopFontAccessPromptBeenDeclined()).toBe(false);

    declineDesktopFontAccessPrompt();
    expect(hasDesktopFontAccessPromptBeenDeclined()).toBe(true);

    localStorage.setItem(DESKTOP_FONT_ACCESS_PROMPT_DISMISSAL_KEY, "future-shape");
    expect(hasDesktopFontAccessPromptBeenDeclined()).toBe(false);
  });
});
