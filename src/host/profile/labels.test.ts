import { describe, expect, it } from "vitest";
import { accountLabel, mcpServerLabel, modelKey, modelLabel, providerLabel } from "./labels";

describe("profile labels", () => {
  describe("providerLabel", () => {
    describe("keeps the compact profile vocabulary distinct from chat and usage labels", () => {
      it('"claude"', () => {
        expect(providerLabel("claude")).toBe("Claude");
      });

      it('"copilot"', () => {
        expect(providerLabel("copilot")).toBe("Copilot");
      });

      it('"grok"', () => {
        expect(providerLabel("grok")).toBe("Grok Build");
      });

      it('"cursor"', () => {
        expect(providerLabel("cursor")).toBe("Grok Build SDK");
      });

      it('"acp-generic"', () => {
        expect(providerLabel("acp-generic")).toBe("ACP Agent");
      });
    });

    // title-cases unknown providers and normalized MCP server ids.
    it('"my_custom-agent"', () => {
      expect(providerLabel("my_custom-agent")).toBe("My Custom Agent");
    });
  });

  describe("accountLabel", () => {
    describe("labels scoped accounts from their base provider", () => {
      it('"claude:work"', () => {
        expect(accountLabel("claude:work")).toBe("Claude - work");
      });

      it('"cursor:work"', () => {
        expect(accountLabel("cursor:work")).toBe("Grok Build SDK - work");
      });

      it('"claude:z-ai"', () => {
        expect(accountLabel("claude:z-ai")).toBe("Claude - z.ai");
      });

      it('"acp-generic:custom-agent"', () => {
        expect(accountLabel("acp-generic:custom-agent")).toBe("ACP Agent - custom-agent");
      });
    });
  });

  describe("mcpServerLabel", () => {
    // title-cases unknown providers and normalized MCP server ids.
    it('"codex_apps"', () => {
      expect(mcpServerLabel("codex_apps")).toBe("Codex Apps");
    });

    it('"plugin_example_issue_tracker"', () => {
      expect(mcpServerLabel("plugin_example_issue_tracker")).toBe("Issue Tracker");
    });
  });

  it("round-trips provider/model pairs into human labels", () => {
    expect(modelLabel(modelKey("claude:work", "opus"))).toBe("opus (Claude - work)");
    expect(modelLabel(modelKey(null, "auto"))).toBe("auto");
  });
});
