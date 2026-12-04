import { ZodError } from "zod";
import { describe, expect, it } from "vitest";
import { hostAdminCommandSchema } from "./hostAdminProtocol";

describe("hostAdminCommandSchema WSL distro target", () => {
  it("rejects a providers-list wslDistro above the 200-character bound", () => {
    let failure: unknown;
    try {
      hostAdminCommandSchema.parse({ action: "providers-list", wslDistro: "x".repeat(201) });
    } catch (caught) {
      failure = caught;
    }
    expect(failure).toBeInstanceOf(ZodError);
    expect((failure as ZodError).issues).toEqual([
      expect.objectContaining({
        origin: "string",
        code: "too_big",
        path: ["wslDistro"],
        maximum: 200,
      }),
    ]);
  });

  it("accepts a providers-list wslDistro at the exact 200-character bound", () => {
    const wslDistro = "x".repeat(200);
    expect(hostAdminCommandSchema.parse({ action: "providers-list", wslDistro })).toEqual({
      action: "providers-list",
      wslDistro,
    });
  });
});
