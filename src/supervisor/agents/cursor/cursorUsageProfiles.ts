import { createHash } from "node:crypto";
import { collectCursorFromApiKey, type HostPort, type UsageSnapshot } from "@poracode/agents-usage";
import { cursorProfileKind } from "@/shared/contracts";
import type { SharedSettings } from "@/shared/settings";
import type { UsageProfileCollector, UsageProfileSource } from "../../runtime/usageProfileTypes";
import { readCursorSdkEnvironmentKey } from "./sdkLoaderSupport";

export function createCursorUsageProfileSource(
  settings: SharedSettings,
  host: HostPort,
): UsageProfileSource {
  const savedKey = settings.agentSettings.grok?.sdkApiKey;
  const baseKey =
    (typeof savedKey === "string" && savedKey.trim()) || readCursorSdkEnvironmentKey(host.env);
  return {
    collectors: [
      sdkUsageCollector("cursor", baseKey),
      ...[...readCursorUsageProfiles(settings).values()].map(({ providerId, apiKey }) =>
        sdkUsageCollector(providerId, apiKey),
      ),
    ],
  };
}

function sdkUsageCollector(providerId: string, apiKey: string | undefined): UsageProfileCollector {
  // v1 binds SDK quota to the exact key. Legacy CLI and unbound profile rows
  // have no such identity and must not survive an upgrade or credential change.
  const identity = createHash("sha256")
    .update(JSON.stringify(["cursor-sdk-usage-v1", apiKey ?? null]))
    .digest("hex");
  return {
    providerId,
    cacheIdentity: async () => identity,
    collect: (host) =>
      apiKey
        ? collectCursorProfile({ providerId, apiKey }, host)
        : Promise.resolve({
            providerId,
            status: "auth-missing",
            windows: [],
            fetchedAt: host.now(),
          }),
  };
}

export interface CursorUsageProfile {
  providerId: string;
  apiKey: string;
}

/** Enabled Cursor profile instances as usage providers, keyed by provider id. */
export function readCursorUsageProfiles(settings: SharedSettings): Map<string, CursorUsageProfile> {
  const profiles = new Map<string, CursorUsageProfile>();
  for (const instance of Object.values(settings.agentInstances)) {
    if (instance.enabled === false || (instance.driver !== "cursor" && instance.driver !== "grok"))
      continue;
    const apiKey = readCursorSdkEnvironmentKey({
      GROK_BUILD_API_KEY: instance.environment?.GROK_BUILD_API_KEY?.value,
      CURSOR_API_KEY: instance.environment?.CURSOR_API_KEY?.value,
    });
    if (!apiKey) continue;
    profiles.set(cursorProfileKind(instance.id), {
      providerId: cursorProfileKind(instance.id),
      apiKey,
    });
  }
  return profiles;
}

/**
 * Collect usage for one Cursor profile from its User API key. Never throws
 * into the refresh — failures come back as an error / auth-missing snapshot.
 */
export async function collectCursorProfile(
  profile: CursorUsageProfile,
  host: HostPort,
): Promise<UsageSnapshot> {
  const now = host.now();
  try {
    return await collectCursorFromApiKey(host, profile.apiKey, profile.providerId);
  } catch (error) {
    return {
      providerId: profile.providerId,
      status: "error",
      windows: [],
      fetchedAt: now,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
