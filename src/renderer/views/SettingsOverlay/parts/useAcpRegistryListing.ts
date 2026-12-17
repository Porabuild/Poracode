import { useEffect, useRef, useState } from "react";
import type { AcpRegistryAgent } from "@/shared/contracts";
import type { MachineDescriptor } from "@/renderer/state/machines";
import { useAppStore } from "@/renderer/state/appStore";
import { buildWslProjectDistrosKey, parseWslProjectDistrosKey } from "@/renderer/state/projectKeys";
import {
  distrosForAgentHost,
  type AgentManagementHost,
} from "@/renderer/components/providers/settings/agentManagementHost";
import {
  loadAcpRegistryListing,
  peekAcpRegistryListing,
  resetAcpRegistryListingCache,
} from "@/renderer/components/providers/useCombinedProviderRuntimeUpdates";

function distrosForMachine(machine: MachineDescriptor): string[] {
  const projectKey = buildWslProjectDistrosKey(useAppStore.getState().projects);
  const projectDistros = parseWslProjectDistrosKey(projectKey);
  return machine.ref.host === "local" &&
    machine.wslDistro !== undefined &&
    !projectDistros.includes(machine.wslDistro)
    ? [...projectDistros, machine.wslDistro]
    : projectDistros;
}

function withoutHostError(
  prev: Readonly<Record<string, string>>,
  hostKey: string,
): Readonly<Record<string, string>> {
  if (!(hostKey in prev)) return prev;
  const next = { ...prev };
  delete next[hostKey];
  return next;
}

/**
 * Shared ACP registry listing & refresh state hoisted above the Registry panel
 * so `AgentsHeader` can drive manual refreshes while keeping panel-private
 * filtering, update probes, and mutation handlers isolated to `AcpRegistryPanel`.
 */
export function useAcpRegistryListing(options: {
  machine: MachineDescriptor;
  host: AgentManagementHost;
  active: boolean;
}) {
  const { machine, host, active } = options;
  const isMachineOnline = machine.status === "online";
  const shouldLoad = active && isMachineOnline;

  const [listingsByHost, setListingsByHost] = useState<
    Readonly<Record<string, AcpRegistryAgent[]>>
  >(() => {
    if (!shouldLoad) return {};
    const cached = peekAcpRegistryListing(host);
    return cached ? { [host.key]: cached.agents } : {};
  });
  const [errorsByHost, setErrorsByHost] = useState<Readonly<Record<string, string>>>({});
  const [loadingHostKey, setLoadingHostKey] = useState<string | undefined>(() =>
    shouldLoad && !(host.key in listingsByHost) ? host.key : undefined,
  );
  const [refreshingHostKeys, setRefreshingHostKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [refreshToken, setRefreshToken] = useState(0);
  const mountedRef = useRef(true);
  const refreshRequestIdByHostRef = useRef(new Map<string, number>());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const clearHostError = (hostKey = host.key) => {
    setErrorsByHost((prev) => withoutHostError(prev, hostKey));
  };

  const loadScope = `${active}\0${host.key}\0${isMachineOnline}`;
  const [prevLoadScope, setPrevLoadScope] = useState(loadScope);
  if (prevLoadScope !== loadScope) {
    setPrevLoadScope(loadScope);
    if (shouldLoad) {
      clearHostError(host.key);
      if (!(host.key in listingsByHost)) {
        const cached = peekAcpRegistryListing(host);
        if (cached) {
          setListingsByHost((prev) =>
            prev[host.key] === cached.agents ? prev : { ...prev, [host.key]: cached.agents },
          );
          setLoadingHostKey(undefined);
        } else {
          setLoadingHostKey(host.key);
        }
      } else {
        setLoadingHostKey(undefined);
      }
    } else {
      setLoadingHostKey(undefined);
    }
  }

  const isLoading = loadingHostKey === host.key || refreshingHostKeys.has(host.key);

  useEffect(() => {
    if (!active || !isMachineOnline) return;
    let cancelled = false;
    const targetHost = host;
    const hostKey = targetHost.key;
    // Through the shared listing loader: a direct call would race the
    // combined-runtime probe's own listing and run two supervisor
    // auto-update sweeps against the same install dirs.
    loadAcpRegistryListing(targetHost)
      .then((result) => {
        if (cancelled) return;
        setListingsByHost((prev) =>
          prev[hostKey] === result.agents ? prev : { ...prev, [hostKey]: result.agents },
        );
        setErrorsByHost((prev) => withoutHostError(prev, hostKey));
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setErrorsByHost((prev) => ({
          ...prev,
          [hostKey]: err instanceof Error ? err.message : String(err),
        }));
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingHostKey((current) => (current === hostKey ? undefined : current));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [active, host, isMachineOnline]);

  const refreshRegistry = () => {
    if (isLoading || !isMachineOnline) return;
    const targetMachine = machine;
    const targetHost = host;
    const hostKey = targetHost.key;
    const requestId = (refreshRequestIdByHostRef.current.get(hostKey) ?? 0) + 1;
    refreshRequestIdByHostRef.current.set(hostKey, requestId);
    const isCurrentRequest = () =>
      mountedRef.current && refreshRequestIdByHostRef.current.get(hostKey) === requestId;

    setRefreshingHostKeys((current) => {
      if (current.has(hostKey)) return current;
      const next = new Set(current);
      next.add(hostKey);
      return next;
    });
    setRefreshToken((current) => current + 1);
    clearHostError(hostKey);

    // An explicit refresh must bypass the shared listing's TTL, then leave the
    // fresh result in the shared cache.
    resetAcpRegistryListingCache();
    loadAcpRegistryListing(targetHost)
      .then((result) => {
        if (!isCurrentRequest()) return;
        setListingsByHost((prev) =>
          prev[hostKey] === result.agents ? prev : { ...prev, [hostKey]: result.agents },
        );
        setErrorsByHost((prev) => withoutHostError(prev, hostKey));
        const wslDistros = distrosForMachine(targetMachine);
        if (targetHost.isRemote) {
          void targetHost
            .rediscoverAgents(distrosForAgentHost(targetHost, targetMachine.ref.env, wslDistros))
            .catch(() => undefined);
        } else {
          void targetHost.refreshAgentStatuses(wslDistros).catch(() => undefined);
        }
      })
      .catch((err: unknown) => {
        if (!isCurrentRequest()) return;
        setErrorsByHost((prev) => ({
          ...prev,
          [hostKey]: err instanceof Error ? err.message : String(err),
        }));
      })
      .finally(() => {
        if (!isCurrentRequest()) return;
        setRefreshingHostKeys((current) => {
          if (!current.has(hostKey)) return current;
          const next = new Set(current);
          next.delete(hostKey);
          return next;
        });
        setLoadingHostKey((current) => (current === hostKey ? undefined : current));
      });
  };

  return {
    agents: listingsByHost[host.key] ?? [],
    isLoading,
    hostError: errorsByHost[host.key],
    refreshToken,
    clearHostError,
    refreshRegistry,
  };
}

export type AcpRegistryListing = ReturnType<typeof useAcpRegistryListing>;
