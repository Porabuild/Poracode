import { useEffect, useEffectEvent, useRef, useState } from "react";
import { toast } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { isNewerVersion } from "@/shared/agents/updateResolver";
import type { AcpRegistryListResult, AgentStatus, Project } from "@/shared/contracts";
import { agentEnvKey } from "@/shared/machines";
import { localizeCatalogMessage } from "@/shared/messages";
import { runAgentInstallCommand } from "@/renderer/actions/agentLoginActions";
import { scopeEnvForStatus, statusUpdateScope } from "@/renderer/utils/acpRegistryAuth";
import {
  hostScopedKey,
  LOCAL_AGENT_MANAGEMENT_HOST,
  type AgentManagementHost,
} from "./settings/agentManagementHost";
import { getCombinedRuntimeUpdates, type CombinedRuntimeUpdate } from "./providerComposer";
import { verifyRuntimeUpdates, type RuntimeUpdateTarget } from "./verifyRuntimeUpdates";

export interface CombinedProviderRuntimeVersion {
  id: string;
  label: string;
  installed: boolean;
  installedVersion: string | undefined;
  latestVersion: string | undefined;
  updateAvailable: boolean;
}

export interface CombinedProviderRuntimeUpdateEntry {
  supported: boolean;
  runtimes: readonly CombinedProviderRuntimeVersion[];
  updateAvailable: boolean;
  pending: boolean;
}

interface UpdateOptions {
  toast?: boolean;
}

function runPackageCommand(project: Project, label: string, command: string): Promise<boolean> {
  return new Promise((resolve) => {
    const started = runAgentInstallCommand({
      label,
      project,
      command,
      purpose: "update",
      onCommandComplete: (exitCode) => resolve(exitCode === 0),
    });
    if (!started) resolve(false);
  });
}

function statusKey(status: AgentStatus): string {
  const env = scopeEnvForStatus(status);
  return `${status.kind}:${env.kind}:${env.kind === "wsl" ? env.distro : ""}`;
}

function probeKey(status: AgentStatus, runtime: CombinedRuntimeUpdate, hostKey: string): string {
  if (runtime.channel.kind === "npm-package") {
    return hostScopedKey(hostKey, `npm-package:${JSON.stringify(runtime.channel.query)}`);
  }
  const key =
    runtime.channel.kind === "agent-binary"
      ? `${statusKey(status)}:agent-binary`
      : `${status.kind}:acp-registry:${runtime.channel.agentId}`;
  return hostScopedKey(hostKey, key);
}

function updateAvailable(
  runtime: CombinedRuntimeUpdate,
  installedVersion: string | undefined,
  latestVersion: string | undefined,
): boolean {
  if (runtime.channel.kind === "npm-package" && !runtime.channel.commandForVersion) return false;
  if (!runtime.installed || !installedVersion || !latestVersion) return false;
  return isNewerVersion(latestVersion, installedVersion);
}

/**
 * `listAcpRegistry` is not a cheap read: the supervisor fetches the remote
 * registry and runs the auto-update sweep for every installed generic agent.
 * The composer dock mounts once per thread view, so the listing is shared and
 * short-lived here instead of re-triggering that sweep on every mount. Each
 * machine has its own listing: a paired host's registry is not this client's.
 */
const REGISTRY_LISTING_TTL_MS = 5 * 60_000;
type CachedRegistryListing = {
  at: number;
  promise: Promise<AcpRegistryListResult>;
  result?: AcpRegistryListResult;
};
const registryListings = new Map<string, CachedRegistryListing>();

function getFreshRegistryListing(
  hostKey: string,
  now = Date.now(),
): CachedRegistryListing | undefined {
  const cached = registryListings.get(hostKey);
  return cached && now - cached.at < REGISTRY_LISTING_TTL_MS ? cached : undefined;
}

export function peekAcpRegistryListing(
  host: AgentManagementHost = LOCAL_AGENT_MANAGEMENT_HOST,
): AcpRegistryListResult | undefined {
  return getFreshRegistryListing(host.key)?.result;
}

export function loadAcpRegistryListing(
  host: AgentManagementHost = LOCAL_AGENT_MANAGEMENT_HOST,
): Promise<AcpRegistryListResult> {
  const now = Date.now();
  const cached = getFreshRegistryListing(host.key, now);
  if (cached) {
    return cached.promise;
  }
  const entry: CachedRegistryListing = {
    at: now,
    promise: host
      .listAcpRegistry()
      .then((result) => {
        if (registryListings.get(host.key) === entry) {
          entry.result = result;
        }
        return result;
      })
      .catch((error: unknown) => {
        if (registryListings.get(host.key) === entry) {
          registryListings.delete(host.key);
        }
        throw error;
      }),
  };
  registryListings.set(host.key, entry);
  return entry.promise;
}

/** Dropped after an install/update, and by tests so one never inherits another's registry. */
export function resetAcpRegistryListingCache(): void {
  registryListings.clear();
}

async function probeLatestVersion(
  status: AgentStatus,
  runtime: CombinedRuntimeUpdate,
  host: AgentManagementHost,
): Promise<string | undefined> {
  if (runtime.channel.kind === "agent-binary") {
    const { wslDistro } = statusUpdateScope(status);
    return (
      await host.getLatestAgentVersion({
        agentKind: status.kind,
        ...(wslDistro ? { wslDistro } : {}),
      })
    ).version;
  }
  if (runtime.channel.kind === "npm-package") {
    return (
      await host.getLatestAgentVersion({
        agentKind: status.kind,
        npmPackage: runtime.channel.query,
      })
    ).version;
  }
  const registryAgentId = runtime.channel.agentId;
  const registry = await loadAcpRegistryListing(host);
  return registry.agents.find((agent) => agent.id === registryAgentId)?.version;
}

/**
 * Provider-registered, independently versioned runtimes exposed as one update
 * action. The hook owns probing, native/WSL routing, sequential updates and
 * post-update version verification so composer and settings stay in sync.
 */
export function useCombinedProviderRuntimeUpdates(
  statuses: readonly AgentStatus[],
  registryVersions: Readonly<Record<string, string>> = {},
  host: AgentManagementHost = LOCAL_AGENT_MANAGEMENT_HOST,
  providerList?: {
    resolveProject?: (status: AgentStatus) => Project | undefined;
    /** A detail page can own a subset of the runtimes exposed in the provider list. */
    runtimeIds?: readonly string[];
    /** Incrementing triggers a fresh upstream version probe pass. */
    probeRefreshToken?: number;
    /** Gate network probing on connectivity (defaults to true). */
    probeEnabled?: boolean;
    /** Track settled probes to drive an `isChecking` indicator (defaults to false). */
    trackChecking?: boolean;
  },
) {
  const { t } = useLingui();
  const [latestByProbe, setLatestByProbe] = useState<Readonly<Record<string, string>>>({});
  const [settledProbes, setSettledProbes] = useState<{
    epoch: number;
    ids: Readonly<Record<string, true>>;
  }>(() => ({ epoch: 0, ids: {} }));
  const [verifiedVersions, setVerifiedVersions] = useState<
    Readonly<Record<string, { version: string; snapshot?: AgentStatus }>>
  >({});
  const [pendingStatusKeys, setPendingStatusKeys] = useState<ReadonlySet<string>>(() => new Set());
  const packageJobs = useRef(new Map<string, Promise<Map<string, string>>>());
  // Bulk workers can hold status snapshots from before a sibling updated the same package.
  const verifiedPackageSnapshots = useRef(new WeakMap<AgentStatus, Map<string, string>>());

  function resolveRuntimes(status: AgentStatus) {
    return getCombinedRuntimeUpdates(status.kind, providerList ? "provider-list" : undefined);
  }

  function runtimesFor(status: AgentStatus) {
    const runtimes = resolveRuntimes(status)?.({ agentStatus: status }) ?? [];
    const runtimeIds = providerList?.runtimeIds;
    return runtimeIds ? runtimes.filter((runtime) => runtimeIds.includes(runtime.id)) : runtimes;
  }

  function installedVersionFor(status: AgentStatus, runtime: CombinedRuntimeUpdate) {
    const key = hostScopedKey(host.key, statusKey(status));
    const verified = verifiedVersions[`${key}:${runtime.id}`];
    return verified && (!verified.snapshot || verified.snapshot === status)
      ? verified.version
      : runtime.installedVersion;
  }

  function probeSignature(key: string, runtime: CombinedRuntimeUpdate): string {
    return `${key}:${runtime.installed ? "installed" : "missing"}:${runtime.installedVersion ?? ""}`;
  }

  const probes = new Map<string, { status: AgentStatus; runtime: CombinedRuntimeUpdate }>();
  for (const status of statuses) {
    for (const runtime of runtimesFor(status)) {
      if (
        runtime.channel.kind === "npm-package" &&
        (!runtime.installed || !runtime.channel.commandForVersion)
      )
        continue;
      if (runtime.channel.kind === "acp-registry" && registryVersions[runtime.channel.agentId]) {
        continue;
      }
      probes.set(probeKey(status, runtime, host.key), { status, runtime });
    }
  }
  const probeEnabled = providerList?.probeEnabled ?? true;
  const trackChecking = providerList?.trackChecking === true;
  const refreshEpoch = providerList?.probeRefreshToken ?? 0;
  const probeEntries = [...probes.entries()];
  const probesKey = probeEntries
    .map(([key, { runtime }]) => probeSignature(key, runtime))
    .toSorted()
    .join("\0");
  const isChecking =
    trackChecking &&
    probeEnabled &&
    probeEntries.some(
      ([key, { runtime }]) =>
        settledProbes.epoch !== refreshEpoch || !settledProbes.ids[probeSignature(key, runtime)],
    );

  const probeRuntimeUpdates = useEffectEvent(
    (key: string, currentHost: typeof host, epoch: number, enabled: boolean, track: boolean) => {
      if (!enabled || !key) return undefined;
      let cancelled = false;
      for (const [probeEntryKey, probe] of probes) {
        const sig = probeSignature(probeEntryKey, probe.runtime);
        void probeLatestVersion(probe.status, probe.runtime, currentHost)
          .then((version) => {
            if (cancelled || !version) return;
            setLatestByProbe((current) =>
              current[probeEntryKey] === version
                ? current
                : { ...current, [probeEntryKey]: version },
            );
          })
          .catch((error) => {
            console.warn(
              `[combined-runtime-updates] probe failed for ${probeEntryKey}:`,
              error instanceof Error ? error.message : error,
            );
          })
          .finally(() => {
            if (cancelled || !track) return;
            setSettledProbes((current) => {
              const ids = current.epoch === epoch ? current.ids : {};
              if (ids[sig]) return current;
              return { epoch, ids: { ...ids, [sig]: true } };
            });
          });
      }
      return () => {
        cancelled = true;
      };
    },
  );
  useEffect(
    () => probeRuntimeUpdates(probesKey, host, refreshEpoch, probeEnabled, trackChecking),
    [probesKey, host, refreshEpoch, probeEnabled, trackChecking],
  );

  function entryFor(status: AgentStatus): CombinedProviderRuntimeUpdateEntry {
    const resolver = resolveRuntimes(status);
    if (!resolver) {
      return { supported: false, runtimes: [], updateAvailable: false, pending: false };
    }
    const key = hostScopedKey(host.key, statusKey(status));
    const runtimes = runtimesFor(status).map((runtime) => {
      const installedVersion = installedVersionFor(status, runtime);
      const probedLatestVersion =
        (runtime.channel.kind === "acp-registry"
          ? registryVersions[runtime.channel.agentId]
          : undefined) ?? latestByProbe[probeKey(status, runtime, host.key)];
      const latestVersion =
        installedVersion &&
        probedLatestVersion &&
        isNewerVersion(installedVersion, probedLatestVersion)
          ? installedVersion
          : probedLatestVersion;
      return {
        id: runtime.id,
        label: t(runtime.label),
        installed: runtime.installed,
        installedVersion,
        latestVersion,
        updateAvailable: updateAvailable(runtime, installedVersion, latestVersion),
      };
    });
    return {
      supported: true,
      runtimes,
      updateAvailable: runtimes.some((runtime) => runtime.updateAvailable),
      pending: pendingStatusKeys.has(key),
    };
  }

  async function updatePackage(
    status: AgentStatus,
    runtime: CombinedRuntimeUpdate,
    version: string,
  ): Promise<void> {
    const channel = runtime.channel;
    if (channel.kind !== "npm-package") return;
    const { commandForVersion, query, reservePackage } = channel;
    const env = scopeEnvForStatus(status);
    const envKey = agentEnvKey(env);
    const jobKey = hostScopedKey(host.key, JSON.stringify([envKey, query.name]));
    const updateLabel = t(runtime.label);
    function versionVerified() {
      const verified = verifiedPackageSnapshots.current.get(status)?.get(jobKey);
      return verified !== undefined && !isNewerVersion(version, verified);
    }

    function recordVerifiedSnapshot(targetStatus: AgentStatus, detectedVersion: string) {
      const versions = verifiedPackageSnapshots.current.get(targetStatus) ?? new Map();
      versions.set(jobKey, detectedVersion);
      verifiedPackageSnapshots.current.set(targetStatus, versions);
    }

    async function installAndRediscover(): Promise<Map<string, string>> {
      const project = providerList?.resolveProject?.(status);
      if (!project) throw new Error(t`Add a project before updating an agent.`);
      const command = commandForVersion?.(project, version);
      if (!command || !(await runPackageCommand(project, updateLabel, command))) {
        throw new Error(t`Unable to update ${updateLabel}.`);
      }

      const related = statuses.flatMap((candidate) =>
        runtimesFor(candidate)
          .filter(
            (entry) =>
              entry.channel.kind === "npm-package" &&
              entry.installed &&
              entry.channel.commandForVersion &&
              entry.channel.query.name === query.name &&
              agentEnvKey(scopeEnvForStatus(candidate)) === envKey,
          )
          .map((entry) => ({ status: candidate, runtime: entry, version })),
      );
      if (!related.some((entry) => entry.status === status && entry.runtime.id === runtime.id)) {
        related.push({ status, runtime, version });
      }
      const verifiedUpdates: Record<string, { version: string; snapshot: AgentStatus }> = {};
      const verifiedByKey = new Map<string, string>();
      for (const [entry, detectedVersion] of await verifyRuntimeUpdates(
        host,
        related,
        runtimesFor,
      )) {
        const entryStatusKey = statusKey(entry.status);
        const key = hostScopedKey(host.key, entryStatusKey);
        verifiedUpdates[`${key}:${entry.runtime.id}`] = {
          version: detectedVersion,
          snapshot: entry.status,
        };
        verifiedByKey.set(`${entryStatusKey}:${entry.runtime.id}`, detectedVersion);
        recordVerifiedSnapshot(entry.status, detectedVersion);
      }
      setVerifiedVersions((current) => ({ ...current, ...verifiedUpdates }));
      return verifiedByKey;
    }
    if (versionVerified()) return;
    const pending = packageJobs.current.get(jobKey);
    let verifiedByKey: Map<string, string>;
    if (pending) {
      verifiedByKey = await pending;
    } else {
      const releasePackage = reservePackage?.(host.key);
      if (reservePackage && !releasePackage) throw new Error(t`Unable to update ${updateLabel}.`);
      const job = installAndRediscover().finally(releasePackage);
      packageJobs.current.set(jobKey, job);
      try {
        verifiedByKey = await job;
      } finally {
        packageJobs.current.delete(jobKey);
      }
    }
    const verifiedForStatus = verifiedByKey.get(`${statusKey(status)}:${runtime.id}`);
    if (verifiedForStatus && !isNewerVersion(version, verifiedForStatus)) {
      recordVerifiedSnapshot(status, verifiedForStatus);
    }
    if (!versionVerified()) throw new Error(t`Unable to update ${updateLabel}.`);
  }

  async function updateStatus(status: AgentStatus, options: UpdateOptions = {}): Promise<void> {
    const runtimes = runtimesFor(status);
    if (runtimes.length === 0) return;
    const key = hostScopedKey(host.key, statusKey(status));
    try {
      const resolved = await Promise.all(
        runtimes.map(async (runtime) => {
          const installedVersion = installedVersionFor(status, runtime);
          if (
            runtime.channel.kind === "npm-package" &&
            (!runtime.installed || !runtime.channel.commandForVersion)
          ) {
            return { runtime, latestVersion: undefined, installedVersion };
          }
          const latestVersion =
            (runtime.channel.kind === "acp-registry"
              ? registryVersions[runtime.channel.agentId]
              : undefined) ??
            latestByProbe[probeKey(status, runtime, host.key)] ??
            (await probeLatestVersion(status, runtime, host));
          return { runtime, latestVersion, installedVersion };
        }),
      );
      const outdated = resolved.filter(({ runtime, latestVersion, installedVersion }) =>
        updateAvailable(runtime, installedVersion, latestVersion),
      );
      if (outdated.length === 0) return;

      setPendingStatusKeys((current) => new Set(current).add(key));
      let failure: Error | undefined;
      const expected: RuntimeUpdateTarget[] = [];
      try {
        for (const { runtime, latestVersion } of outdated) {
          if (!latestVersion) continue;
          let expectedVersion = latestVersion;
          try {
            if (runtime.channel.kind === "npm-package") {
              await updatePackage(status, runtime, latestVersion);
              continue;
            }
            if (runtime.channel.kind === "agent-binary") {
              const scope = statusUpdateScope(status);
              const result = await host.updateAgentBinary({
                agentKind: status.kind,
                envKind: scope.envKind,
                ...(scope.wslDistro ? { wslDistro: scope.wslDistro } : {}),
              });
              if (!result.ok) {
                throw new Error(
                  localizeCatalogMessage(result.output?.trim() ?? "") ||
                    t`Unable to update ${status.label}.`,
                );
              }
            } else {
              const target = scopeEnvForStatus(status);
              const registryAgentId = runtime.channel.agentId;
              const result = await host.updateAcpRegistryAgent({
                agentId: registryAgentId,
                target,
              });
              host.recordRegistryInstalls(result.installed, [registryAgentId]);
              resetAcpRegistryListingCache();
              const record = result.installed.find((installed) => installed.id === registryAgentId);
              expectedVersion =
                (target.kind === "wsl"
                  ? record?.installations?.wsl?.[target.distro]?.version
                  : record?.installations?.native?.version) ??
                record?.version ??
                latestVersion;
            }
            expected.push({ status, runtime, version: expectedVersion });
          } catch (error) {
            failure ??=
              error instanceof Error ? error : new Error(t`Unable to update ${status.label}.`);
          }
        }

        const verified = await verifyRuntimeUpdates(host, expected, runtimesFor);
        for (const target of expected) {
          const detectedVersion = verified.get(target);
          if (!detectedVersion) {
            failure ??= new Error(t`Unable to refresh ${status.label} status.`);
            continue;
          }
          setVerifiedVersions((current) => ({
            ...current,
            [`${key}:${target.runtime.id}`]: { version: detectedVersion },
          }));
          setLatestByProbe((current) => ({
            ...current,
            [probeKey(status, target.runtime, host.key)]: detectedVersion,
          }));
        }
        if (failure) throw failure;
        if (options.toast !== false) toast.success(t`${status.label} updated.`);
      } finally {
        setPendingStatusKeys((current) => {
          const next = new Set(current);
          next.delete(key);
          return next;
        });
      }
    } catch (error) {
      const resolvedError =
        error instanceof Error ? error : new Error(t`Unable to update ${status.label}.`);
      if (options.toast !== false) {
        toast.danger(resolvedError.message);
        return;
      }
      throw resolvedError;
    }
  }

  return { entryFor, updateStatus, isChecking };
}
