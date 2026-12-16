import { describe, expect, it } from "vitest";
import type { ThreadConfig } from "@/shared/contracts";
import { buildFxArgs, buildFxLaunchEnv, fxPermissionModeFor } from "./argv";

describe("fxPermissionModeFor", () => {
  describe("maps full-bypass policies to full-access", () => {
    it.each([
      { name: "bypassPermissions", input: "bypassPermissions" },
      { name: "yolo", input: "yolo" },
      { name: "never", input: "never" },
      { name: "dontAsk", input: "dontAsk" },
      { name: "full-access", input: "full-access" },
    ])("$name", ({ input }) => {
      const policy = input;
      expect(fxPermissionModeFor(policy)).toBe("full-access");
    });
  });

  it("ask passes through", () => {
    expect(fxPermissionModeFor("ask")).toBe("ask");
  });

  it("auto passes through", () => {
    expect(fxPermissionModeFor("auto")).toBe("auto");
  });

  it("default maps to auto", () => {
    expect(fxPermissionModeFor("default")).toBe("auto");
  });

  it("absent policy maps to full-access", () => {
    expect(fxPermissionModeFor(undefined)).toBe("full-access");
  });
});

describe("buildFxLaunchEnv", () => {
  it("puts the resolved permission mode in the spawn env", () => {
    expect(buildFxLaunchEnv({ model: "", approvalPolicy: "bypassPermissions" })).toEqual({
      FX_PERMISSION_MODE: "full-access",
    });
    expect(buildFxLaunchEnv({ model: "", approvalPolicy: "ask" })).toEqual({
      FX_PERMISSION_MODE: "ask",
    });
    expect(buildFxLaunchEnv({ model: "" })).toEqual({ FX_PERMISSION_MODE: "full-access" });
  });
});

describe("buildFxArgs", () => {
  const base: ThreadConfig = { model: "spacexai/grok-4.7", effort: "auto" };

  it("puts --resume <id> last, after model/effort/fast", () => {
    expect(buildFxArgs({ ...base, fast: true }, "iHHa9odhGUbU")).toEqual([
      "--model",
      "spacexai/grok-4.7",
      "--effort",
      "auto",
      "--fast",
      "--resume",
      "iHHa9odhGUbU",
    ]);
    expect(buildFxArgs({ ...base, fast: false }, "-eSRLyehg4Kg").slice(-2)).toEqual([
      "--resume",
      "-eSRLyehg4Kg",
    ]);
  });

  it("emits --no-fast for an explicit false", () => {
    expect(buildFxArgs({ ...base, fast: false })).toEqual([
      "--model",
      "spacexai/grok-4.7",
      "--effort",
      "auto",
      "--no-fast",
    ]);
  });

  it("empty model yields no flags", () => {
    expect(buildFxArgs({ model: "" })).toEqual([]);
  });

  it("empty model and effort yield no flags", () => {
    expect(buildFxArgs({ model: "", effort: "" })).toEqual([]);
  });
});
