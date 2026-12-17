import { afterEach, describe, expect, it, vi } from "vitest";
import { getLatestRelease, getNpmLauncherVersion } from "./releases";

afterEach(() => {
  vi.unstubAllGlobals();
});

function githubRelease(assets: readonly { name: string }[]): Response {
  return new Response(
    JSON.stringify({
      tag_name: "v2.1.0",
      html_url: "https://github.com/Porabuild/Poracode/releases/tag/v2.1.0",
      assets: assets.map((asset) => ({
        ...asset,
        browser_download_url: `https://example.test/${asset.name}`,
      })),
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("getLatestRelease", () => {
  it("marks cliInstaller only when the release carries SHA256SUMS", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => githubRelease([{ name: "SHA256SUMS" }])),
    );
    expect((await getLatestRelease()).cliInstaller).toBe(true);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => githubRelease([{ name: "Poracode-2.1.0-x64.dmg" }])),
    );
    expect((await getLatestRelease()).cliInstaller).toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("oops", { status: 500 })),
    );
    const fallback = await getLatestRelease();
    expect(fallback.version).toBeNull();
    expect(fallback.cliInstaller).toBe(false);
  });

  it("matches unified stable and nightly desktop assets and ignores TUI binaries and blockmaps", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        githubRelease([
          { name: "poracode-tui-win32-x64.exe" },
          { name: "Poracode-2.1.0-x64.exe.blockmap" },
          { name: "Poracode-2.1.0-x64.exe" },
          { name: "Poracode-2.1.0-arm64.exe" },
          { name: "Poracode-2.1.0-arm64.dmg" },
          { name: "Poracode-2.1.0-x64.dmg" },
          { name: "Poracode-Linux-x86_64.AppImage" },
          { name: "Poracode-Linux-arm64.AppImage" },
          { name: "Poracode-2.1.0-arm64.deb" },
          { name: "Poracode-2.1.0-x64.pacman" },
          { name: "Poracode-2.1.0-aarch64.pacman" },
        ]),
      ),
    );
    const stable = await getLatestRelease();
    expect(stable.downloads).toEqual({
      "mac-arm64": "https://example.test/Poracode-2.1.0-arm64.dmg",
      "mac-x64": "https://example.test/Poracode-2.1.0-x64.dmg",
      "win-x64": "https://example.test/Poracode-2.1.0-x64.exe",
      "win-arm64": "https://example.test/Poracode-2.1.0-arm64.exe",
      "linux-x64": "https://example.test/Poracode-Linux-x86_64.AppImage",
      "linux-arm64": "https://example.test/Poracode-Linux-arm64.AppImage",
      "linux-pacman-x64": "https://example.test/Poracode-2.1.0-x64.pacman",
      "linux-pacman-arm64": "https://example.test/Poracode-2.1.0-aarch64.pacman",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        githubRelease([
          { name: "poracode-tui-win32-x64.exe" },
          { name: "Poracode-2.1.0-nightly.202611210000-x64.exe.blockmap" },
          { name: "Poracode-2.1.0-nightly.202611210000-x64.exe" },
          { name: "Poracode-2.1.0-nightly.202611210000-arm64.exe" },
          { name: "Poracode-2.1.0-nightly.202611210000-arm64.dmg" },
          { name: "Poracode-2.1.0-nightly.202611210000-x64.dmg" },
          { name: "Poracode-Nightly-Linux-x86_64.AppImage" },
          { name: "Poracode-Nightly-Linux-arm64.AppImage" },
          { name: "Poracode-2.1.0-nightly.202611210000-x64.pacman" },
          { name: "Poracode-2.1.0-nightly.202611210000-aarch64.pacman" },
        ]),
      ),
    );
    const nightly = await getLatestRelease();
    expect(nightly.downloads).toEqual({
      "mac-arm64": "https://example.test/Poracode-2.1.0-nightly.202611210000-arm64.dmg",
      "mac-x64": "https://example.test/Poracode-2.1.0-nightly.202611210000-x64.dmg",
      "win-x64": "https://example.test/Poracode-2.1.0-nightly.202611210000-x64.exe",
      "win-arm64": "https://example.test/Poracode-2.1.0-nightly.202611210000-arm64.exe",
      "linux-x64": "https://example.test/Poracode-Nightly-Linux-x86_64.AppImage",
      "linux-arm64": "https://example.test/Poracode-Nightly-Linux-arm64.AppImage",
      "linux-pacman-x64": "https://example.test/Poracode-2.1.0-nightly.202611210000-x64.pacman",
      "linux-pacman-arm64":
        "https://example.test/Poracode-2.1.0-nightly.202611210000-aarch64.pacman",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        githubRelease([
          { name: "Poracode-Setup-2.1.0-x64.exe" },
          { name: "Poracode-Nightly-Setup-2.1.0-nightly.202611210000-arm64.exe" },
          { name: "Poracode-Nightly-2.1.0-nightly.202611210000-x64.pacman" },
        ]),
      ),
    );
    const legacy = await getLatestRelease();
    expect(legacy.downloads["win-x64"]).toBe("https://example.test/Poracode-Setup-2.1.0-x64.exe");
    expect(legacy.downloads["win-arm64"]).toBe(
      "https://example.test/Poracode-Nightly-Setup-2.1.0-nightly.202611210000-arm64.exe",
    );
    expect(legacy.downloads["linux-pacman-x64"]).toBe(
      "https://example.test/Poracode-Nightly-2.1.0-nightly.202611210000-x64.pacman",
    );
  });
});

describe("getNpmLauncherVersion", () => {
  it("returns the published launcher version", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ version: "1.2.3" })),
    );
    expect(await getNpmLauncherVersion()).toBe("1.2.3");
  });

  it("hides the placeholder, a missing package and every failure", async () => {
    for (const body of [{ version: "0.0.0" }, { version: "nightly" }, {}]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json(body)),
      );
      expect(await getNpmLauncherVersion()).toBeNull();
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 404 })),
    );
    expect(await getNpmLauncherVersion()).toBeNull();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.reject(new TypeError("offline"))),
    );
    expect(await getNpmLauncherVersion()).toBeNull();
  });
});
