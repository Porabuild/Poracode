import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appIdFor,
  artifactPrefixFor,
  PORACODE_CHANNELS,
  productNameFor,
  updaterChannelFor,
  userDataDirNameFor,
} from "./channel";

describe("channel", () => {
  it("enumerates exactly stable and nightly", () => {
    expect(PORACODE_CHANNELS).toEqual(["stable", "nightly"]);
  });

  describe("productNameFor", () => {
    it("stable", () => {
      expect(productNameFor("stable")).toBe("Poracode");
    });

    it("nightly", () => {
      expect(productNameFor("nightly")).toBe("Poracode Nightly");
    });
  });

  describe("appIdFor", () => {
    it("stable", () => {
      expect(appIdFor("stable")).toBe("com.lightcode.app");
    });

    it("nightly", () => {
      expect(appIdFor("nightly")).toBe("com.lightcode.app.nightly");
    });
  });

  describe("userDataDirNameFor", () => {
    it("stable", () => {
      expect(userDataDirNameFor("stable")).toBe(".poracode");
    });

    it("nightly", () => {
      expect(userDataDirNameFor("nightly")).toBe(".poracode-nightly");
    });
  });

  describe("updaterChannelFor", () => {
    it("stable", () => {
      expect(updaterChannelFor("stable")).toBeUndefined();
    });

    it("nightly", () => {
      expect(updaterChannelFor("nightly")).toBe("nightly");
    });
  });

  it("returns artifact prefixes that are distinct between channels", () => {
    expect(artifactPrefixFor("stable")).toBe("Poracode");
    expect(artifactPrefixFor("nightly")).toBe("Poracode-Nightly");
    expect(artifactPrefixFor("stable")).not.toBe(artifactPrefixFor("nightly"));
  });
});

describe("resolvePoracodeChannel", () => {
  afterEach(() => {
    vi.resetModules();
  });

  it("defaults to stable when __PORACODE_CHANNEL__ is unset", async () => {
    vi.resetModules();
    const mod = await import("./channel");
    expect(mod.resolvePoracodeChannel()).toBe("stable");
  });

  it("returns nightly when the build-time constant is 'nightly'", async () => {
    vi.resetModules();
    vi.stubGlobal("__PORACODE_CHANNEL__", "nightly");
    const mod = await import("./channel");
    expect(mod.resolvePoracodeChannel()).toBe("nightly");
    vi.unstubAllGlobals();
  });

  it("falls back to stable for any unknown value", async () => {
    vi.resetModules();
    vi.stubGlobal("__PORACODE_CHANNEL__", "beta");
    const mod = await import("./channel");
    expect(mod.resolvePoracodeChannel()).toBe("stable");
    vi.unstubAllGlobals();
  });
});
