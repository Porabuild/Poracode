import { describe, expect, it } from "vitest";
import { diagnosticSecrets, redactDiagnosticText } from "./redactDiagnostics";

describe("sidecar diagnostics", () => {
  it("removes launch values, including parts of composite ones", () => {
    const secrets = diagnosticSecrets({ HEADERS: "Authorization: fixture-token-value" }, [
      { transport: { type: "stdio", command: "a", args: [], env: { KEY: "server-fixture" } } },
      {
        transport: {
          type: "http",
          url: "http://127.0.0.1/mcp",
          headers: { "x-session": "header-fixture" },
        },
      },
    ]);
    expect(
      redactDiagnosticText("got fixture-token-value, server-fixture, header-fixture", secrets),
    ).toBe("got <redacted>, <redacted>, <redacted>");
  });

  it("keeps the explanation when values are flags or counts", () => {
    const secrets = diagnosticSecrets({ DEBUG: "1", STRICT: "true", LIMIT: "20" });
    expect(redactDiagnosticText("1 of 20 checks is true", secrets)).toBe("1 of 20 checks is true");
  });

  it("removes credential shapes it was never told about", () => {
    const text = redactDiagnosticText(
      "401 from https://user:pass@proxy.test with sk-fixture-000000 and Bearer abc123",
      [],
    );
    expect(text).toBe(
      "401 from https://<redacted>@proxy.test with <redacted> and Bearer <redacted>",
    );
  });
});
