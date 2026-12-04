import { describe, expect, it } from "vitest";
import type { ProjectLocation } from "./contracts";
import {
  getProjectFsPath,
  getWslLocationHostFsPath,
  toWslUncPath,
  wslDrvFsToWindowsPath,
  wslLinuxToHostFsPath,
} from "./wsl";

type WslLocation = Extract<ProjectLocation, { kind: "wsl" }>;

function wsl(linuxPath: string, distro = "Ubuntu"): WslLocation {
  return { kind: "wsl", distro, linuxPath, uncPath: toWslUncPath(distro, linuxPath) };
}

describe("wslDrvFsToWindowsPath", () => {
  it("unicode and spaced segments", () => {
    expect(wslDrvFsToWindowsPath("/mnt/c/Users/RUNNER~1/x y/grüße 日本語.txt")).toBe(
      "C:\\Users\\RUNNER~1\\x y\\grüße 日本語.txt",
    );
  });

  it("single segment under drive", () => {
    expect(wslDrvFsToWindowsPath("/mnt/d/x")).toBe("D:\\x");
  });

  it("bare drive mount", () => {
    expect(wslDrvFsToWindowsPath("/mnt/c")).toBe("C:\\");
  });

  it("drive mount with trailing slash", () => {
    expect(wslDrvFsToWindowsPath("/mnt/c/")).toBe("C:\\");
  });

  it("outside automount root", () => {
    expect(wslDrvFsToWindowsPath("/home/me/proj")).toBeNull();
  });

  it("non-drive mount name", () => {
    expect(wslDrvFsToWindowsPath("/mnt/wsl/shared")).toBeNull();
  });

  it("multi-letter drive name", () => {
    expect(wslDrvFsToWindowsPath("/mnt/cc/x")).toBeNull();
  });

  it("bare automount root", () => {
    expect(wslDrvFsToWindowsPath("/mnt")).toBeNull();
  });

  it("drive marker not at root", () => {
    expect(wslDrvFsToWindowsPath("/tmp/mnt/c/x")).toBeNull();
  });

  it("/mnt/C/Users/me", () => {
    expect(wslDrvFsToWindowsPath("/mnt/C/Users/me")).toBeNull();
  });

  it("/mnt/1/x", () => {
    expect(wslDrvFsToWindowsPath("/mnt/1/x")).toBeNull();
  });

  it("/mnt/_/x", () => {
    expect(wslDrvFsToWindowsPath("/mnt/_/x")).toBeNull();
  });

  describe("wslLinuxToHostFsPath", () => {
    it("Debian, /mnt/C/a", () => {
      expect(wslLinuxToHostFsPath("Debian", "/mnt/C/a")).toBe(
        "\\\\wsl.localhost\\Debian\\mnt\\C\\a",
      );
    });
  });

  it("/win/c/Users/me, /win/", () => {
    expect(wslDrvFsToWindowsPath("/win/c/Users/me", "/win/")).toBe("C:\\Users\\me");
  });

  it("/mnt/c/Users/me, /win", () => {
    expect(wslDrvFsToWindowsPath("/mnt/c/Users/me", "/win")).toBeNull();
  });
});

describe("host fs path derivation", () => {
  it("uses the native path for DrvFs projects even when a UNC loop path is persisted", () => {
    const persisted = wsl("/mnt/c/Users/me/proj");
    expect(persisted.uncPath).toBe("\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\me\\proj");
    expect(getWslLocationHostFsPath(persisted)).toBe("C:\\Users\\me\\proj");
    expect(getProjectFsPath(persisted)).toBe("C:\\Users\\me\\proj");
    expect(getProjectFsPath(wsl("/mnt/d/x"))).toBe("D:\\x");
  });

  it("keeps the UNC path for native WSL projects", () => {
    const native = wsl("/home/me/proj");
    expect(getProjectFsPath(native)).toBe(native.uncPath);
    expect(getWslLocationHostFsPath(wsl("/mnt/wsl/x"))).toBe(
      "\\\\wsl.localhost\\Ubuntu\\mnt\\wsl\\x",
    );
  });

  it("leaves windows and posix locations untouched", () => {
    expect(getProjectFsPath({ kind: "windows", path: "C:\\p" })).toBe("C:\\p");
    expect(getProjectFsPath({ kind: "posix", path: "/mnt/c/p" })).toBe("/mnt/c/p");
  });

  describe("wslLinuxToHostFsPath", () => {
    it("Debian, /mnt/c/a", () => {
      expect(wslLinuxToHostFsPath("Debian", "/mnt/c/a")).toBe("C:\\a");
    });

    it("Debian, /root/a", () => {
      expect(wslLinuxToHostFsPath("Debian", "/root/a")).toBe("\\\\wsl.localhost\\Debian\\root\\a");
    });
  });
});
