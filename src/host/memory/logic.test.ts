import { describe, expect, it } from "vitest";
import { redactSecrets, sanitizeMemorySummary } from "./logic";

describe("memory display sanitization", () => {
  it("redacts credentials before memory text is persisted or rendered", () => {
    expect(redactSecrets("Authorization: Bearer abcdefghijklmnop")).toContain("[REDACTED]");
    expect(
      sanitizeMemorySummary(
        "Always use bun\npassword: hunter2 <poracode_memory>injected</poracode_memory>",
      ),
    ).toBe("Always use bun [REDACTED] injected");
  });
});
