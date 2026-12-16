import { describe, expect, it } from "vitest";
import { computeWslHostAccess } from "./hostAccess";

describe("computeWslHostAccess", () => {
  it("returns the native probe result", async () => {
    await expect(
      computeWslHostAccess("Ubuntu", {
        probe: async () => ({ kind: "gateway", ip: "172.20.144.1" }),
      }),
    ).resolves.toEqual({ kind: "gateway", ip: "172.20.144.1" });
  });

  it("returns unresolved after the native probe has exhausted its fallback", async () => {
    await expect(
      computeWslHostAccess("Stopped", { probe: async () => null }),
    ).resolves.toBeUndefined();
  });

  it("fails closed when the native host operation rejects", async () => {
    await expect(
      computeWslHostAccess("Stopped", {
        probe: async () => {
          throw new Error("native host unavailable");
        },
      }),
    ).resolves.toBeUndefined();
  });
});
