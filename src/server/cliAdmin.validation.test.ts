import { describe, expect, it } from "vitest";
import { buildAdminCommand } from "./cliAdmin";

describe("buildAdminCommand input validation", () => {
  it("rejects an overlong auth login provider id with the generic usage error", () => {
    const input = {
      group: "auth",
      action: "login",
      id: "x".repeat(129),
      names: [],
      values: {},
      target: {},
      json: false,
    } satisfies Parameters<typeof buildAdminCommand>[0];
    let failure: unknown;
    try {
      buildAdminCommand(input);
    } catch (caught) {
      failure = caught;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({
      name: "Error",
      message:
        "Missing or invalid command arguments. Run poracode --help; provider profiles need --driver and a valid ID.",
    });
  });
});
