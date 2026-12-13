import type { HostPort, UsageSnapshot } from "@poracode/agents-usage";

/** A provider-owned collector may also replace its base account's collector. */
export interface UsageProfileCollector {
  providerId: string;
  /** Inherit the profile's polling policy when an environment has its own usage ID. */
  policyProviderId?: string;
  /** `signal` aborts vendor-local CLI reads when the service stops. */
  collect(host: HostPort, options?: { signal?: AbortSignal }): Promise<UsageSnapshot>;
  /** Opaque source fingerprint, re-read before cached display and after collection.
   * A login/config change invalidates quota instead of showing another account. */
  cacheIdentity?(host: HostPort): Promise<string>;
  /** Fingerprint of credentials rotated and persisted by this collection, verified against a fresh read. */
  rotatedCacheIdentity?(): string | undefined;
}

/** Provider-specific profile discovery and accounting stay behind this registration. */
export interface UsageProfileSource {
  collectors: readonly UsageProfileCollector[];
  enrichSnapshot?(snapshot: UsageSnapshot, now: number): Promise<UsageSnapshot>;
  preserveAuthMiss?(snapshot: UsageSnapshot): boolean;
}
