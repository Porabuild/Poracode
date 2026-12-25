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

    expect(isAgentStatusCacheEntryCompatible("antigravity", 92)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("antigravity", 93)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("antigravity", 94)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("antigravity", 98)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("antigravity", 99)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("antigravity", 100)).toBe(true);
    expect(isAgentStatusCacheEntryCompatible("gemini", 92)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("gemini", 93)).toBe(true);
    expect(isAgentStatusCacheEntryCompatible("gemini:work", 93)).toBe(true);
    expect(isAgentStatusCacheEntryCompatible("devin", 92)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("devin", 93)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("devin", 94)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("devin", 95)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("devin", 96)).toBe(true);
    expect(isAgentStatusCacheEntryCompatible("devin:work", 95)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("devin:work", 96)).toBe(true);
    expect(isAgentStatusCacheEntryCompatible("grok", 92)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("grok", 93)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("grok", 94)).toBe(false);
    for (const kind of ["grok", "grok:work", "qwen", "qwen:work"]) {
      expect(isAgentStatusCacheEntryCompatible(kind, 96)).toBe(false);
      expect(isAgentStatusCacheEntryCompatible(kind, 97)).toBe(true);
    }
    expect(isAgentStatusCacheEntryCompatible("opencode", 92)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("opencode", 93)).toBe(true);
    expect(isAgentStatusCacheEntryCompatible("copilot", 92)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("copilot", 93)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("copilot", 94)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("copilot", 95)).toBe(true);
    expect(isAgentStatusCacheEntryCompatible("muse", 92)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("muse", 93)).toBe(true);
    expect(isAgentStatusCacheEntryCompatible("pi", 92)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("pi", 93)).toBe(true);
    expect(isAgentStatusCacheEntryCompatible("fx", 92)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("fx", 93)).toBe(true);
  });
});
