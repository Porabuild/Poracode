import { describe, expect, it } from "vitest";
import { LEGACY_ANTIGRAVITY_ACP_KIND } from "@/shared/agents/antigravity";
import { isAgentStatusCacheEntryCompatible } from "./agentStatusCacheRegistry";

describe("isAgentStatusCacheEntryCompatible", () => {
  it("drops retired kinds and stale versions while accepting current versions", () => {
    expect(isAgentStatusCacheEntryCompatible(LEGACY_ANTIGRAVITY_ACP_KIND, 999)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible(`${LEGACY_ANTIGRAVITY_ACP_KIND}:work`, 999)).toBe(
      false,
    );
    expect(isAgentStatusCacheEntryCompatible("cursor", 999)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("acp-generic:cursor", 999)).toBe(false);

    expect(isAgentStatusCacheEntryCompatible("antigravity", 89)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("antigravity", 90)).toBe(true);
    expect(isAgentStatusCacheEntryCompatible("gemini", 80)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("gemini", 81)).toBe(true);
    expect(isAgentStatusCacheEntryCompatible("gemini:work", 81)).toBe(true);
    expect(isAgentStatusCacheEntryCompatible("devin", 90)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("devin", 91)).toBe(true);
    expect(isAgentStatusCacheEntryCompatible("grok", 88)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("grok", 89)).toBe(true);
  });
});
