import { describe, expect, it } from "vitest";
import { parseIntegrationAccountCli } from "./cliIntegrationAccounts";

describe("parseIntegrationAccountCli", () => {
  it("MCP auth without a known operation", () => {
    expect(() => parseIntegrationAccountCli(["mcp", "auth", "id"])).toThrow(
      expect.objectContaining({
        name: "Error",
        message: "Usage: poracode mcp auth status|logout SERVER_ID [--yes (logout)] [--json].",
      }),
    );
  });
});
