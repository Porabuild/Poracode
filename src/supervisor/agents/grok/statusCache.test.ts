import { describe, expect, it } from "vitest";
import { decodeAgentStatusCache, STATUS_CACHE_VERSION } from "@/shared/agentStatusCache";
import { isAgentStatusCacheEntryCompatible } from "@/shared/agentStatusCacheRegistry";
import { agentCapabilitySchema } from "@/shared/contracts/agent";

const row = (kind: string, extra: Record<string, unknown> = {}) => ({
  kind,
  label: "Cursor",
  installed: true,
  authState: "authenticated",
  capabilities: agentCapabilitySchema.parse({
    models: [{ id: "deepseek-v41-flash-1017", label: "DeepSeek V4.1 Flash 1017" }],
    subProviders: [
      { id: "cursor", label: "Cursor Models" },
      { id: "other", label: "Other models" },
    ],
    modelSubProvider: { "deepseek-v41-flash-1017": "cursor" },
  }),
  ...extra,
});

describe("Grok Build status cache policy", () => {
  it.each(["cursor", "cursor:work", "acp-generic:cursor"])(
    "drops the retired %s entry even when loaded from a current-generation cache",
    (kind) => {
      expect(isAgentStatusCacheEntryCompatible(kind, 87)).toBe(false);
      expect(isAgentStatusCacheEntryCompatible(kind, STATUS_CACHE_VERSION)).toBe(false);
    },
  );

  it.each(["grok", "grok:work"])(
    "invalidates pre-v88 %s observations without dropping other providers",
    (kind) => {
      const native = row(kind, { label: "Grok Build" });
      const wsl = row(kind, { envKind: "wsl", envDistro: "Ubuntu" });
      const unaffected = { ...native, kind: "unaffected", label: "Unaffected" };

      const stale = decodeAgentStatusCache({
        version: 87,
        windows: [native, unaffected],
        wsl: [wsl],
      });
      expect(stale.state).toBe("available");
      expect(stale.statuses).toEqual({ windows: [unaffected], wsl: [], fromCache: false });
      expect(isAgentStatusCacheEntryCompatible(kind, 87)).toBe(false);
      expect(isAgentStatusCacheEntryCompatible(kind, 88)).toBe(true);
      expect(isAgentStatusCacheEntryCompatible("unaffected", 87)).toBe(true);

      const fresh = decodeAgentStatusCache({
        version: STATUS_CACHE_VERSION,
        windows: [native, unaffected],
        wsl: [wsl],
      });
      expect(fresh.statuses).toEqual({
        windows: [native, unaffected],
        wsl: [wsl],
        fromCache: true,
      });
    },
  );
});
