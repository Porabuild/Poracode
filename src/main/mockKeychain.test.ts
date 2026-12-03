import { afterEach, describe, expect, it, vi } from "vitest";
import { shouldUseMockKeychain } from "./mockKeychain";

describe("shouldUseMockKeychain", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults macOS dev launches to the mock keychain (no blocking keychain dialog)", () => {
    vi.stubEnv("PORACODE_USE_REAL_KEYCHAIN", "");
    vi.stubEnv("PORACODE_USE_MOCK_KEYCHAIN", "");
    expect(shouldUseMockKeychain({ isDev: true, platform: "darwin" })).toBe(true);
  });

  it("keeps an explicit opt-out on the real platform storage", () => {
    expect(shouldUseMockKeychain({ isDev: true, platform: "darwin", requested: "1" })).toBe(false);
  });

  it("lets an unpackaged production-mode macOS launch opt in via PORACODE_USE_MOCK_KEYCHAIN=1", () => {
    expect(shouldUseMockKeychain({ isDev: false, platform: "darwin", forced: "1" })).toBe(true);
  });

  it("never downgrades a packaged launch to the mock keychain via env", () => {
    expect(
      shouldUseMockKeychain({ isDev: false, isPackaged: true, platform: "darwin", forced: "1" }),
    ).toBe(false);
    expect(
      shouldUseMockKeychain({
        isDev: true,
        isPackaged: true,
        platform: "darwin",
        forced: "1",
      }),
    ).toBe(false);
  });

  it("real-keychain opt-out wins over a mock opt-in", () => {
    expect(
      shouldUseMockKeychain({ isDev: false, platform: "darwin", requested: "1", forced: "1" }),
    ).toBe(false);
  });

  it.each([
    {
      name: "no forced opt-in: not mocked",
      options: { isDev: false, platform: "darwin", requested: "0", forced: "" },
    },
    {
      name: "forced opt-in off: not mocked",
      options: { isDev: false, platform: "darwin", requested: "0", forced: "0" },
    },
    {
      name: "does not mock on Linux",
      options: { isDev: true, platform: "linux", requested: "0", forced: "1" },
    },
    {
      name: "does not mock on Windows",
      options: { isDev: true, platform: "win32", requested: "0", forced: "1" },
    },
  ])("$name", ({ options }) => {
    expect(shouldUseMockKeychain(options)).toBe(false);
  });
});
