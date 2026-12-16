import { readFile, writeFile } from "node:fs/promises";
import {
  allUsageProviderDescriptors,
  createUsageCollectorRegistry,
  type HostPort,
  type UsageCollectorRegistry,
  type UsageSnapshot,
} from "@poracode/agents-usage";
import { coalesceByKey } from "@/shared/coalesce";
import type { ProviderUsagePayload, ProviderUsageResponse } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import { defaultSharedSettings, type SharedSettings, type UsageSettings } from "@/shared/settings";
import { createUsageProfileSourceReader } from "./usageProfileRegistry";
import { UsageProfileCacheIdentities } from "./usageProfileCache";
import type { UsageProfileCollector, UsageProfileSource } from "./usageProfileTypes";
import { createLocalUsageCollectors, type LocalUsageCollector } from "./localUsageCollectors";
import { createNativeUsageHost } from "./usageHost";
import { readSupervisorSharedSettings } from "./supervisorSharedSettings";
import { withMacKeychainAuthorizationRetry } from "./macKeychain";
import { providerUsageResponse } from "./usageRingPresentation";

/**
 * Periodic/on-demand provider usage collection, modeled on AgentStatusService:
 * returns cached snapshots immediately and streams fresh ones via events
 * (`provider-usage` per provider, then a terminal `provider-usage-all`).
 *
 * Endpoints rate-limit aggressively (Claude/Codex 429), so collection is cached
 * + throttled and the auto-refresh timer is slow + settings-driven (default
 * 5 min, 2 min floor) — never a fast poll.
 */

/**
 * Bump when the cached snapshot source or shape changes so stale caches are
 * discarded. v3 relabeled Cursor's first-party window; v4 reselects the main
 * Cursor account when an SDK key is configured; v5 removes the desktop-app
 * credential fallback from the CLI-backed main tile; v6 sources OpenCode Go
 * meters from the direct API-key usage endpoint; v7 refreshes Muse snapshots
 * through the portal JSON API after the dashboard retired its Relay endpoint;
 * v8 prefers CLI quota and confines optional browser billing to the same account.
 */
// v9 scopes cached profile quota to an opaque account-source fingerprint.
// v10 rejects snapshots that could survive account retirement during enrichment
// and refreshes explicit zero/balance-only usage omitted by earlier collectors.
// v11 makes Muse browser sessions authoritative and scopes quota to the selected session/team.
// v12 refreshes Antigravity quota with the CLI User-Agent and dynamic group/cadence keys
// so stale Claude-only v11 snapshots are discarded on upgrade.
// v13 reads OpenCode 2's active native credential instead of obsolete JSON keys.
// Async cache I/O preserves the v13 shape and account-source identities.
// Optional rate-limit attempt counts preserve valid v13 snapshots and deadlines;
// older readers safely ignore them, and caches without them start at the first cooldown.
// v14 resolves Kimi's configured OAuth identity and region, so discard v13
// snapshots that may report a missing login or quota from the legacy account.
// v15 replaces legacy monthly allowance bars on unified accounts with shared weekly quota.
// v16 refreshes Devin snapshots that omitted exhausted quota windows.
// v17 refreshes Gemini snapshots that now include paidTier/credits and token refresh.
// v18 refreshes Cursor snapshots with split Cursor Models/API spend, stringified pooled limits, breakdowns, and cycle tokens.
// v19 refreshes Cursor snapshots whose API dollars or on-demand percent used combined/personal spend instead of the split API and pooled team scopes.
// v20 discards Antigravity allowances that may have come from the retired cloud collector.
// Muse quota moved to `muse usage --json` without a version bump: its source
// fingerprint gained a v1 CLI namespace, so only Muse rows retire (see usageProfiles.ts).
// Grok Build SDK uses a versioned key fingerprint to invalidate old Cursor rows
// without expiring unrelated providers. Owners are validated before cache publication.
// v21 unifies Grok Build SDK and CLI/ACP usage under canonical grok / grok:<profile> ids, discarding retired cursor / cursor:<profile> and scoped grok:<profile>@* rows.
const USAGE_CACHE_VERSION = 21;
// Ring layouts are response-only and recomputed from current descriptors and
// settings; they do not require cache invalidation.
/** The full default provider set, from the package catalog (single source of truth). */
const DEFAULT_PROVIDER_IDS: readonly string[] = allUsageProviderDescriptors().map((d) => d.id);
const REFRESH_POLICIES = new Map(allUsageProviderDescriptors().map((d) => [d.id, d.refreshPolicy]));
const MIN_REFRESH_INTERVAL_MS = 2 * 60_000;
/**
 * Fallback backoff for a provider reporting `rate-limited` without an explicit
 * `rateLimitedUntil` deadline (e.g. a 429 with no Retry-After, or a non-Claude
 * collector). Longer than the 2-min floor so a throttled endpoint is given room
 * to recover instead of being re-hit every cycle.
 */
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 5 * 60_000;

export interface UsageServiceOptions {
  /** Disable all collection, including explicit refreshes, for isolated QA sessions. */
  collectionEnabled?: boolean;
  emit(event: SupervisorEvent): void;
  cachePath: string;
  /** Cache dir; backs the captured-secret store read by the credential host. */
  cacheDir?: string;
  /** Shared settings file, read for the usage auto-refresh policy. Omitted in tests. */
  settingsPath?: string;
  /** Injectable for tests; defaults to the native HTTP and credential host. */
  host?: HostPort;
  /** Restrict the default provider set (tests / future config). */
  providerIds?: readonly string[];
  /** Supervisor-local collectors (opencode, antigravity); injectable in tests. */
  localCollectors?: LocalUsageCollector[];
  /** Provider-owned profile discovery; injectable for isolated host compositions. */
  profileSources?: (settings: SharedSettings, host: HostPort) => readonly UsageProfileSource[];
  /** Live WSL distros for provider-owned sources that need an environment scope. */
  activeWslDistros?: () => readonly string[];
}

interface UsageCacheFile {
  version?: number;
  snapshots?: UsageSnapshot[];
  profileIdentities?: Record<string, string>;
  rateLimitAttempts?: Record<string, number>;
}

/** Settings and discovery shared only within synchronous selection work. */
interface UsageReadScope {
  settings: SharedSettings;
  collectors: Map<string, UsageProfileCollector>;
}

function hasDisplayableUsage(snapshot: UsageSnapshot): boolean {
  return (
    snapshot.windows.length > 0 ||
    snapshot.cost !== undefined ||
    snapshot.tokens !== undefined ||
    snapshot.credits !== undefined
  );
}

function withoutEstimatedCost(snapshot: UsageSnapshot): UsageSnapshot {
  if (!snapshot.cost?.estimated) return snapshot;
  const { cost: _cost, ...rest } = snapshot;
  return rest;
}

export class UsageService {
  private readonly registry: UsageCollectorRegistry = createUsageCollectorRegistry();
  private readonly localCollectors: Map<string, LocalUsageCollector>;
  private readonly host: HostPort;
  private readonly snapshots = new Map<string, UsageSnapshot>();
  private readonly rateLimitAttempts = new Map<string, number>();
  private readonly profileCacheIdentities: UsageProfileCacheIdentities;
  private loadedFromCache = false;
  /** In-flight refreshes keyed by their sorted id-set, so identical concurrent refreshes coalesce. */
  private readonly refreshesInFlight = new Map<string, Promise<ProviderUsageResponse>>();
  /** Aborts vendor-local readers (CLI/ACP probes) when the service stops. */
  private readonly localAbort = new AbortController();
  private autoRefreshTimer: NodeJS.Timeout | undefined;
  /** Serializes best-effort cache writes so concurrent refreshes cannot tear the file. */
  private cacheWrite: Promise<void> = Promise.resolve();
  private readonly cacheLoaded: Promise<void>;
  private stopped = false;

  constructor(private readonly options: UsageServiceOptions) {
    this.host = options.host ?? createNativeUsageHost(options.cacheDir, options.settingsPath);
    this.profileCacheIdentities = new UsageProfileCacheIdentities((id) => {
      this.snapshots.delete(id);
      this.rateLimitAttempts.delete(id);
    }, this.host);
    this.localCollectors = new Map(
      (options.localCollectors ?? createLocalUsageCollectors()).map((c) => [c.id, c]),
    );
    this.cacheLoaded = options.collectionEnabled === false ? Promise.resolve() : this.loadCache();
  }

  private defaultProviderIds(collectors: ReadonlyMap<string, UsageProfileCollector>): string[] {
    const baseIds = [...(this.options.providerIds ?? DEFAULT_PROVIDER_IDS)];
    if (this.options.providerIds) return baseIds;
    return [...new Set([...baseIds, ...collectors.keys()])];
  }

  /** Read shared settings from disk (defaults if absent). Decrypts profile keys. */
  private readSharedSettings(): SharedSettings {
    if (!this.options.settingsPath) return defaultSharedSettings;
    return readSupervisorSharedSettings(this.options.settingsPath);
  }

  /** Read the usage policy from the shared settings file (defaults if absent). */
  private readUsageSettings(): UsageSettings {
    return this.readSharedSettings().usage;
  }

  private usageProfileSources(settings = this.readSharedSettings()): readonly UsageProfileSource[] {
    return (this.options.profileSources ?? this.defaultProfileSources)(settings, this.host);
  }

  /**
   * Default discovery keeps one provider-owned source set for the lifetime of
   * this service, so provider-scoped in-memory state survives settings re-reads.
   * The live-WSL scope is passed through a generic callback.
   */
  private readonly defaultProfileSources = createUsageProfileSourceReader({
    activeWslDistros: () => this.options.activeWslDistros?.() ?? [],
  });

  private profileCollectors(
    sources = this.usageProfileSources(),
  ): Map<string, UsageProfileCollector> {
    return new Map(
      sources.flatMap((source) =>
        source.collectors.map((collector) => [collector.providerId, collector] as const),
      ),
    );
  }

  private readScope(): UsageReadScope {
    const settings = this.readSharedSettings();
    return { settings, collectors: this.profileCollectors(this.usageProfileSources(settings)) };
  }

  /** A provider id this service can collect (package registry or supervisor-local). */
  private isSupported(id: string, collectors: ReadonlyMap<string, UsageProfileCollector>): boolean {
    return this.registry.has(id) || this.localCollectors.has(id) || collectors.has(id);
  }

  /** Default providers minus the user's per-provider opt-outs, intersected with what we support. */
  private enabledProviderIds(
    disabled: readonly string[],
    collectors: ReadonlyMap<string, UsageProfileCollector>,
    candidates?: readonly string[],
  ): string[] {
    const baseIds = this.options.providerIds ?? DEFAULT_PROVIDER_IDS;
    return (candidates ?? this.defaultProviderIds(collectors)).filter(
      (id) =>
        // A targeted read cannot authorize automatic collection outside the defaults.
        (!candidates ||
          baseIds.includes(id) ||
          (!this.options.providerIds && collectors.has(id))) &&
        !disabled.includes(id) &&
        !disabled.includes(collectors.get(id)?.policyProviderId ?? id) &&
        this.isSupported(id, collectors),
    );
  }

  private resolveIds(payload: ProviderUsagePayload, scope?: UsageReadScope): string[] {
    if (payload.providerIds?.length) {
      let collectors = scope?.collectors;
      return [...new Set(payload.providerIds)].filter((id) => {
        if (this.registry.has(id) || this.localCollectors.has(id)) return true;
        // Fixed collectors need no profile discovery; otherwise discover once for this selection.
        collectors ??= this.profileCollectors();
        return collectors.has(id);
      });
    }
    const current = scope ?? this.readScope();
    return this.enabledProviderIds(current.settings.usage.disabledProviders, current.collectors);
  }

  /**
   * Epoch ms before which a snapshot should not be re-polled because the
   * provider is rate-limited: its explicit `rateLimitedUntil` (from a 429's
   * Retry-After) when present, else a default cooldown after a bare
   * `rate-limited` status. Undefined when no backoff applies.
   */
  private rateLimitDeadline(snap: UsageSnapshot): number | undefined {
    if (snap.rateLimitedUntil !== undefined) return snap.rateLimitedUntil;
    if (snap.status === "rate-limited") return snap.fetchedAt + DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    return undefined;
  }

  /** True while a provider is inside its rate-limit backoff window. */
  private isRateLimited(snap: UsageSnapshot | undefined, now: number): boolean {
    if (!snap) return false;
    const deadline = this.rateLimitDeadline(snap);
    return deadline !== undefined && deadline > now;
  }

  /** Reconcile credential/profile changes without polling any quota endpoint.
   * Publish removals immediately so paired clients stop showing another login's quota. */
  async reconcileProfileSources(): Promise<void> {
    if (this.options.collectionEnabled === false) return;
    await this.cacheLoaded;
    const collectors = this.profileCollectors();
    await this.profileCacheIdentities.synchronize(collectors, [...collectors.keys()]);
    const showEstimatedCost = this.readUsageSettings().showEstimatedCost;
    const snapshots = [...this.snapshots.values()];
    this.options.emit({
      type: "provider-usage-all",
      snapshots: showEstimatedCost ? snapshots : snapshots.map(withoutEstimatedCost),
    });
    await this.writeCache();
  }

  /** Return cache immediately; background collection follows the owning host's
   * effective provider cadences, opt-outs and rate-limit backoff. */
  async getProviderUsage(payload: ProviderUsagePayload): Promise<ProviderUsageResponse> {
    if (this.stopped || this.options.collectionEnabled === false)
      return { snapshots: [], fromCache: false };
    await this.cacheLoaded;
    const scope = this.readScope();
    const ids = this.resolveIds(payload, scope);
    await this.profileCacheIdentities.synchronize(scope.collectors, ids);
    // Identity reads can await account/settings changes. Refresh policy and discovery
    // after synchronization rather than retaining the earlier selection's authority.
    const settings = this.readSharedSettings();
    const showEstimatedCost = settings.usage.showEstimatedCost;
    const cached = ids
      .map((id) => this.snapshots.get(id))
      .filter((snap): snap is UsageSnapshot => snap !== undefined)
      .map((snap) => (showEstimatedCost ? snap : withoutEstimatedCost(snap)));

    // Refresh only the stale ids — never the whole requested set — so a single
    // stale provider doesn't drag a still-rate-limited sibling back into a 429.
    const stale = this.dueProviderIds(settings, ids);
    if (stale.length > 0) {
      void this.refreshProviderUsage({ providerIds: stale }).catch((error) => {
        // Errors surface as per-provider error snapshots; log for diagnostics.
        console.warn("[usage] background refresh failed:", error);
      });
    }

    return providerUsageResponse(
      cached,
      this.loadedFromCache && cached.length > 0,
      settings.usage.selectedRingGroups,
    );
  }

  /** Forces a live collection of the requested providers and emits the results. */
  async refreshProviderUsage(payload: ProviderUsagePayload): Promise<ProviderUsageResponse> {
    if (this.stopped || this.options.collectionEnabled === false)
      return { snapshots: [], fromCache: false };
    await this.cacheLoaded;
    const ids = this.resolveIds(payload);
    if (ids.length === 0) {
      return { snapshots: [], fromCache: false };
    }

    // Coalesce identical concurrent refreshes by their id-set so two triggers
    // (e.g. the sidebar rail and the docked panel both calling getProviderUsage,
    // or a background tick racing a manual refresh) don't double-hit rate-limited
    // endpoints. Keyed by the sorted ids so it holds for any subset, not just the
    // full default set.
    const key = JSON.stringify([...ids].sort());
    // After a credential change the caller passes force so we never reuse an
    // in-flight collection that began with the previous secret (e.g. a
    // background tick started before the user pasted an API key).
    if (payload.force) {
      const requested = new Set(ids);
      // A subset refresh must also drain a larger background batch. Otherwise
      // provider-owned credential caches can join its old authorization result
      // before the explicit retry reaches the Keychain reader.
      while (true) {
        const pending = [...this.refreshesInFlight]
          .filter(([inFlightKey]) =>
            (JSON.parse(inFlightKey) as string[]).some((id) => requested.has(id)),
          )
          .map(([, request]) => request);
        if (pending.length === 0) break;
        await Promise.allSettled(pending);
      }
    }
    return coalesceByKey(this.refreshesInFlight, key, () =>
      payload.force
        ? withMacKeychainAuthorizationRetry(() => this.runRefresh(ids))
        : this.runRefresh(ids),
    );
  }

  private async runRefresh(ids: string[]): Promise<ProviderUsageResponse> {
    if (this.stopped) return { snapshots: [], fromCache: false };
    const sources = this.usageProfileSources();
    const profileCollectors = this.profileCollectors(sources);
    await this.profileCacheIdentities.synchronize(profileCollectors, [
      ...new Set([...ids, ...this.snapshots.keys()]),
    ]);
    // Account changes retire the old cooldown before this check. Repeated manual
    // refreshes of the same source must not keep a throttled API under pressure.
    const cooling = ids.flatMap((id) => {
      const snapshot = this.snapshots.get(id);
      return snapshot && REFRESH_POLICIES.get(id) && this.isRateLimited(snapshot, this.host.now())
        ? [snapshot]
        : [];
    });
    ids = ids.filter((id) => !cooling.some((snapshot) => snapshot.providerId === id));
    const expectedIdentities = new Map(ids.map((id) => [id, this.profileCacheIdentities.get(id)]));
    const showEstimatedCost = this.readUsageSettings().showEstimatedCost;
    const registryIds = ids.filter((id) => this.registry.has(id) && !profileCollectors.has(id));
    const localIds = ids.filter((id) => this.localCollectors.has(id) && !profileCollectors.has(id));
    const profileIds = ids.filter((id) => profileCollectors.has(id));
    // The registry HTTP batch and the supervisor-local collectors are independent
    // of each other, so run both groups concurrently rather than waiting out the
    // (rate-limited, slow) HTTP batch before starting the local scans.
    const [registrySnaps, localSnaps, profileSnaps] = await Promise.all([
      this.registry.collectAll(registryIds, this.host),
      Promise.all(localIds.map((id) => this.collectLocal(id))),
      Promise.all(
        profileIds.flatMap((id) => {
          const collector = profileCollectors.get(id);
          return collector ? [this.collectProfile(collector)] : [];
        }),
      ),
    ]);
    // Shutdown can cancel a credential dialog while collection is pending.
    // Preserve the previous cache instead of publishing that cancellation as logout.
    if (this.stopped) return { snapshots: [], fromCache: false };
    let snapshots = [...registrySnaps, ...localSnaps, ...profileSnaps].map((snap) =>
      this.preserveOnTransientFailure(snap, sources),
    );
    // Keep collector estimates cached so toggling their visibility needs no refresh.
    if (showEstimatedCost) {
      snapshots = await this.withEstimatedCost(snapshots, sources);
    }
    const committed: UsageSnapshot[] = [];
    for (const snapshot of snapshots) {
      if (profileCollectors.has(snapshot.providerId)) {
        const collector = this.profileCollectors().get(snapshot.providerId);
        const expected = expectedIdentities.get(snapshot.providerId);
        const rotated = profileCollectors.get(snapshot.providerId)?.rotatedCacheIdentity?.();
        // Optional enrichment can await unrelated providers. Re-read account
        // custody after it, with no further await between admission and commit.
        if (
          !collector ||
          !(await this.profileCacheIdentities.accepts(
            snapshot.providerId,
            collector,
            expected,
            rotated,
          ))
        )
          continue;
        // The credential read can resolve alongside reconciliation. Keep the
        // retained fingerprint and registry check synchronous with insertion.
        if (
          this.profileCacheIdentities.get(snapshot.providerId) !== (rotated ?? expected) ||
          !this.profileCollectors().has(snapshot.providerId)
        )
          continue;
      }
      const backoff = REFRESH_POLICIES.get(snapshot.providerId)?.rateLimitBackoffMs;
      if (snapshot.status === "rate-limited" && backoff?.length) {
        const attempt = Math.min(
          (this.rateLimitAttempts.get(snapshot.providerId) ?? 0) + 1,
          backoff.length,
        );
        this.rateLimitAttempts.set(snapshot.providerId, attempt);
        snapshot.rateLimitedUntil = Math.max(
          snapshot.rateLimitedUntil ?? 0,
          this.host.now() + backoff[attempt - 1]!,
        );
      } else if (snapshot.status === "ok" || snapshot.status === "auth-missing") {
        this.rateLimitAttempts.delete(snapshot.providerId);
      }
      this.snapshots.set(snapshot.providerId, snapshot);
      committed.push(snapshot);
      this.options.emit({
        type: "provider-usage",
        snapshot: showEstimatedCost ? snapshot : withoutEstimatedCost(snapshot),
      });
    }
    // A later account check may retire an earlier row while this loop awaits.
    // Do not return that retired row in the batch's final response.
    const all = [...this.snapshots.values()];
    this.options.emit({
      type: "provider-usage-all",
      snapshots: showEstimatedCost ? all : all.map(withoutEstimatedCost),
    });
    await this.writeCache();
    snapshots = [...committed, ...cooling].filter(
      (snapshot) => this.snapshots.get(snapshot.providerId) === snapshot,
    );
    return providerUsageResponse(
      showEstimatedCost ? snapshots : snapshots.map(withoutEstimatedCost),
      false,
      this.readUsageSettings().selectedRingGroups,
    );
  }

  /**
   * On a transient failure (rate-limit / error) keep the last-known usage
   * snapshot instead of flushing the UI to empty.
   *
   * Provider-declared auth-miss preservation matches the stale-while-revalidate
   * behavior of comparable usage tools for auth-missing after a prior
   * successful read. First-time auth-missing still renders as not signed in.
   */
  private preserveOnTransientFailure(
    snap: UsageSnapshot,
    sources: readonly UsageProfileSource[],
  ): UsageSnapshot {
    const preserveAuthMiss = sources.some((source) => source.preserveAuthMiss?.(snap));
    if (snap.status !== "rate-limited" && snap.status !== "error" && !preserveAuthMiss) {
      return snap;
    }
    const prev = this.snapshots.get(snap.providerId);
    if (!prev || !hasDisplayableUsage(prev)) return snap;
    const preserved = { ...prev, status: snap.status };
    delete preserved.error;
    delete preserved.rateLimitedUntil;
    if (snap.error) preserved.error = snap.error;
    // Keep the reading's timestamp while carrying the failed attempt's backoff.
    if (snap.status === "rate-limited") {
      preserved.rateLimitedUntil =
        snap.rateLimitedUntil ?? snap.fetchedAt + DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    }
    return preserved;
  }

  /** Collect a supervisor-local (SQLite/process-backed) provider; never throws into the refresh. */
  private async collectLocal(id: string): Promise<UsageSnapshot> {
    const now = this.host.now();
    try {
      const collector = this.localCollectors.get(id);
      if (collector) return await collector.collect(now, this.host, this.localAbort.signal);
    } catch {
      // fall through to an error snapshot
    }
    return { providerId: id, status: "error", windows: [], fetchedAt: now };
  }

  private async collectProfile(collector: UsageProfileCollector): Promise<UsageSnapshot> {
    try {
      return {
        ...(await collector.collect(this.host, { signal: this.localAbort.signal })),
        providerId: collector.providerId,
      };
    } catch {
      return {
        providerId: collector.providerId,
        status: "error",
        windows: [],
        fetchedAt: this.host.now(),
      };
    }
  }

  /**
   * Apply provider-owned cost enrichment. Sources preserve unrelated snapshots.
   */
  private async withEstimatedCost(
    snapshots: UsageSnapshot[],
    sources: readonly UsageProfileSource[],
  ): Promise<UsageSnapshot[]> {
    return Promise.all(
      snapshots.map(async (snapshot) => {
        let enriched = snapshot;
        for (const source of sources) {
          try {
            if (source.enrichSnapshot)
              enriched = await source.enrichSnapshot(enriched, this.host.now());
          } catch {
            // Optional enrichment cannot discard the authoritative quota snapshot.
          }
        }
        return enriched;
      }),
    );
  }

  /**
   * Start the background auto-refresh loop. The cadence + enabled providers are
   * re-read from settings on every tick, so changing them in the UI takes
   * effect on the next cycle without a restart. The timer is `unref`'d so it
   * never keeps the process alive, and ticks are serialized (the next is
   * scheduled only after the current completes).
   */
  startAutoRefresh(): void {
    if (this.options.collectionEnabled === false || this.autoRefreshTimer || this.stopped) return;
    this.scheduleNextTick(this.nextTickDelayMs(this.readSharedSettings()));
  }

  stop(): void {
    this.stopped = true;
    this.localAbort.abort();
    if (this.autoRefreshTimer) clearTimeout(this.autoRefreshTimer);
    this.autoRefreshTimer = undefined;
  }

  /** Global default cadence (minutes → ms), floored at the rate-limit minimum. */
  private intervalMs(settings: UsageSettings): number {
    return Math.max(MIN_REFRESH_INTERVAL_MS, settings.refreshIntervalMinutes * 60_000);
  }

  /**
   * A single provider's effective cadence: its own `providerRefreshIntervals`
   * override when present, otherwise the slower global/provider default. Floored at the 2-minute
   * rate-limit minimum either way.
   */
  private effectiveIntervalMs(
    settings: UsageSettings,
    providerId: string,
    policyProviderId = providerId,
  ): number | undefined {
    const override =
      settings.providerRefreshIntervals[providerId] ??
      settings.providerRefreshIntervals[policyProviderId];
    if (!settings.autoRefresh) return undefined;
    const minutes =
      override ??
      Math.max(
        settings.refreshIntervalMinutes,
        REFRESH_POLICIES.get(providerId)?.defaultIntervalMinutes ?? 0,
      );
    return Math.max(MIN_REFRESH_INTERVAL_MS, minutes * 60_000);
  }

  /**
   * Enabled providers whose own cadence has elapsed since their last fetch (or
   * that have never been fetched). Each provider runs on its own clock derived
   * from the snapshot's `fetchedAt`, so one tick can refresh a fast provider
   * while leaving a slow one untouched.
   */
  private dueProviderIds(settings: SharedSettings, candidates?: readonly string[]): string[] {
    const usage = settings.usage;
    if (!usage.autoRefresh) return [];
    const collectors = this.profileCollectors(this.usageProfileSources(settings));
    const now = this.host.now();
    return this.enabledProviderIds(usage.disabledProviders, collectors, candidates).filter((id) => {
      const interval = this.effectiveIntervalMs(usage, id, collectors.get(id)?.policyProviderId);
      if (interval === undefined) return false;
      const snap = this.snapshots.get(id);
      if (!snap) return true;
      // Skip providers inside their rate-limit backoff so the auto-refresh tick
      // doesn't re-hit a throttled endpoint before its Retry-After clears.
      if (this.isRateLimited(snap, now)) return false;
      return now - snap.fetchedAt >= interval;
    });
  }

  /**
   * Delay until the next tick: the shortest effective cadence among enabled
   * providers (so a provider on a 2-minute interval is honored even when others
   * are slower). Falls back to the global default when nothing is enabled, which
   * keeps the loop alive so re-enabling resumes without a restart.
   */
  private nextTickDelayMs(settings: SharedSettings): number {
    const usage = settings.usage;
    if (!usage.autoRefresh) return this.intervalMs(usage);
    const collectors = this.profileCollectors(this.usageProfileSources(settings));
    let min = Infinity;
    for (const id of this.enabledProviderIds(usage.disabledProviders, collectors)) {
      const interval = this.effectiveIntervalMs(usage, id, collectors.get(id)?.policyProviderId);
      if (interval !== undefined) min = Math.min(min, interval);
    }
    return Number.isFinite(min) ? min : this.intervalMs(usage);
  }

  /**
   * Refresh every provider whose per-provider cadence has elapsed. Exposed
   * (beyond the private tick) so the timer behavior is unit-testable without
   * driving real `setTimeout`s. Returns the ids that were refreshed.
   */
  async refreshDueProviders(): Promise<string[]> {
    if (this.options.collectionEnabled === false || this.stopped) return [];
    await this.cacheLoaded;
    const settings = this.readSharedSettings();
    const ids = this.dueProviderIds(settings);
    if (ids.length === 0) return [];
    try {
      await this.refreshProviderUsage({ providerIds: ids });
    } catch {
      // Per-provider errors are already captured as error snapshots.
    }
    return ids;
  }

  private scheduleNextTick(delayMs: number): void {
    if (this.stopped) return;
    this.autoRefreshTimer = setTimeout(() => {
      void this.tick();
    }, delayMs);
    if (typeof this.autoRefreshTimer.unref === "function") this.autoRefreshTimer.unref();
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    await this.refreshDueProviders();
    // Keep the loop alive even when auto-refresh is off so re-enabling (or an
    // interval change) resumes without a restart.
    this.scheduleNextTick(this.nextTickDelayMs(this.readSharedSettings()));
  }

  private async loadCache(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.options.cachePath, "utf8")) as UsageCacheFile;
      if (parsed.version !== USAGE_CACHE_VERSION || !Array.isArray(parsed.snapshots)) return;
      this.profileCacheIdentities.load(parsed.profileIdentities);
      for (const [id, attempts] of Object.entries(parsed.rateLimitAttempts ?? {})) {
        if (Number.isSafeInteger(attempts) && attempts > 0)
          this.rateLimitAttempts.set(id, attempts);
      }
      for (const snapshot of parsed.snapshots) {
        if (snapshot && typeof snapshot.providerId === "string") {
          this.snapshots.set(snapshot.providerId, snapshot);
        }
      }
      this.loadedFromCache = this.snapshots.size > 0;
    } catch {
      // best-effort cache
    }
  }

  private writeCache(): Promise<void> {
    const contents = JSON.stringify({
      version: USAGE_CACHE_VERSION,
      snapshots: [...this.snapshots.values()],
      profileIdentities: this.profileCacheIdentities.serialize(),
      rateLimitAttempts: Object.fromEntries(this.rateLimitAttempts),
      savedAt: new Date().toISOString(),
    });
    // Best-effort cache: write off the event loop, serialized against itself.
    // Callers in refresh paths await this so an immediately following cache
    // read (here or in a new process) never sees a torn file.
    this.cacheWrite = this.cacheWrite
      .then(() => writeFile(this.options.cachePath, contents, "utf8"))
      .catch(() => {});
    return this.cacheWrite;
  }
}
