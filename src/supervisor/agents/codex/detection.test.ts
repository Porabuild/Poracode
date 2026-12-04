import { describe, expect, it } from "vitest";
import { formatCodexPlanLabel } from "./detection";

describe("formatCodexPlanLabel", () => {
  it.each([
    ["free", "ChatGPT Free"],
    ["go", "ChatGPT Go"],
    ["plus", "ChatGPT Plus"],
    ["pro", "ChatGPT Pro 20x"],
    ["prolite", "ChatGPT Pro 5x"],
    ["team", "ChatGPT Team"],
    ["business", "ChatGPT Business"],
    ["self_serve_business_usage_based", "ChatGPT Business"],
    ["enterprise", "ChatGPT Enterprise"],
    ["enterprise_cbp_usage_based", "ChatGPT Enterprise"],
    ["edu", "ChatGPT Edu"],
    ["unknown", "ChatGPT"],
  ])("maps known plan token %s to %s", (token, label) => {
    expect(formatCodexPlanLabel(token)).toBe(label);
  });

  it("falls back to a title-cased label for unrecognised plan tokens", () => {
    expect(formatCodexPlanLabel("atlas")).toBe("Atlas");
  });
});
