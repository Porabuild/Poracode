import { describe, expect, it } from "vitest";
import { asStructuredElicitationDetails } from "./structuredElicitation";

describe("asStructuredElicitationDetails", () => {
  it("rejects a url-mode elicitation with a non-http(s) url", () => {
    expect(
      asStructuredElicitationDetails({
        mcpElicitation: {
          mode: "url",
          message: "Auth",
          serverName: "example",
          url: "javascript:alert(1)",
          elicitationId: "e1",
        },
      }),
    ).toBeUndefined();
  });
});
