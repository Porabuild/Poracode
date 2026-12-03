import { describe, expect, it } from "vitest";
import { decodeAgentStatusCache, STATUS_CACHE_VERSION } from "@/shared/agentStatusCache";
import { isAgentStatusCacheEntryCompatible } from "@/shared/agentStatusCacheRegistry";
import { LEGACY_ANTIGRAVITY_ACP_KIND } from "@/shared/agents/antigravity";
import { agentCapabilitySchema } from "@/shared/contracts/agent";
import { antigravityStatusCachePolicy } from "./statusCache";

const row = (kind: string, extra: Record<string, unknown> = {}) => ({
  kind,
  label: "Antigravity",
  installed: true,
  authState: "authenticated",
  capabilities: agentCapabilitySchema.parse({ models: [] }),
  ...extra,
});

describe("antigravity status cache policy", () => {
  it("requires v87 observations and rejects the retired registry ACP kind", () => {
    expect(antigravityStatusCachePolicy).toEqual({
      kind: "antigravity",
      minimumVersion: 87,
      retiredKinds: [LEGACY_ANTIGRAVITY_ACP_KIND],
    });
  });

  it("invalidates pre-v87 rows and retired registry ACP entries without dropping other providers", () => {
    const cached = row("antigravity");
    const retired = row(LEGACY_ANTIGRAVITY_ACP_KIND, { label: "Antigravity ACP" });
    const wsl = row("antigravity", { envKind: "wsl", envDistro: "Ubuntu" });
    const unaffected = { ...cached, kind: "unaffected", label: "Unaffected" };

    const stale = decodeAgentStatusCache({
      version: 86,
      windows: [cached, retired, unaffected],
      wsl: [wsl],
    });
    expect(stale.statuses).toEqual({ windows: [unaffected], wsl: [], fromCache: false });
    expect(isAgentStatusCacheEntryCompatible("antigravity", 86)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("antigravity", 87)).toBe(true);
    expect(isAgentStatusCacheEntryCompatible(LEGACY_ANTIGRAVITY_ACP_KIND, 86)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible(LEGACY_ANTIGRAVITY_ACP_KIND, 87)).toBe(false);
    expect(isAgentStatusCacheEntryCompatible("unaffected", 86)).toBe(true);

    const fresh = decodeAgentStatusCache({
      version: STATUS_CACHE_VERSION,
      windows: [cached, retired, unaffected],
      wsl: [wsl],
    });
    expect(fresh.statuses).toEqual({
      windows: [cached, unaffected],
      wsl: [wsl],
      fromCache: false,
    });

    const cleanFresh = decodeAgentStatusCache({
      version: STATUS_CACHE_VERSION,
      windows: [cached, unaffected],
      wsl: [wsl],
    });
    expect(cleanFresh.statuses).toEqual({
      windows: [cached, unaffected],
      wsl: [wsl],
      fromCache: true,
    });
  });
});
