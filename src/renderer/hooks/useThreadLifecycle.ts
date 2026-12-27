import { useEffect } from "react";
import { useShallow } from "zustand/shallow";
import { isDraftPaneId } from "@/shared/paneId";
import { useAppStore } from "@/renderer/state/appStore";
import { getThreadMap } from "@/renderer/state/useThread";
import {
  refreshPairedHostSettings,
  refreshPairedRuntimeAvailability,
  useAnyPairedHostStaleThreadUnloadEnabled,
} from "@/renderer/state/pairedHostSettings";
import { currentRemoteServerGeneration } from "@/renderer/state/remoteServers/eventSocketRegistry";
import { remoteConnectionKey } from "@/renderer/state/remoteServers/types";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { reopenPaneThreadsIfInactive, sweepStaleThreads } from "@/renderer/actions/threadActions";
import { STALE_THREAD_SWEEP_INTERVAL_MS } from "@/renderer/utils/gitHelpers";
import { useRunningThreadRuntime } from "./useRunningThreadRuntime";
import { useRunningThreadImagePrefetch } from "./useRunningThreadImagePrefetch";

const NO_RESIDENT_PANE_IDS: readonly string[] = [];

export function useThreadLifecycle(storeHydrated: boolean) {
  useRunningThreadRuntime(storeHydrated);
  useRunningThreadImagePrefetch(storeHydrated);
  const staleThreadUnloadMinutes = useSharedSettings((s) => s.staleThreadUnloadMinutes);
  const pairedHostStaleUnloadEnabled = useAnyPairedHostStaleThreadUnloadEnabled();
  const staleUnloadEnabled = staleThreadUnloadMinutes > 0 || pairedHostStaleUnloadEnabled;
  // Paired host settings hydrate lazily for Settings pages, but the sweep needs
  // every online owner's idle policy even when the user never opens Settings.
  useEffect(() => {
    if (!storeHydrated) return;
    const attempted = new Set<string>();
    const hydrateOnlineHosts = () => {
      const state = useRemoteServersStore.getState();
      refreshPairedRuntimeAvailability();
      for (const server of state.servers) {
        const key = remoteConnectionKey(server);
        if (state.runtime[key]?.status !== "online") continue;
        const generation = currentRemoteServerGeneration(key);
        const attemptKey = `${key}:${generation}`;
        if (attempted.has(attemptKey)) continue;
        attempted.add(attemptKey);
        refreshPairedHostSettings(key, generation);
      }
    };
    hydrateOnlineHosts();
    return useRemoteServersStore.subscribe(hydrateOnlineHosts);
  }, [storeHydrated]);
  // The host catalog can arrive after the persisted panes and snapshot
  // readiness. Subscribe to row presence, not runtime status: status churn
  // must not retry a failed reconnect or restart an already owned session.
  const residentPaneIds = useAppStore(
    useShallow((state) =>
      state.view.kind === "thread"
        ? state.view.panes.filter((id) => getThreadMap(state.threads).has(id))
        : NO_RESIDENT_PANE_IDS,
    ),
  );

  useEffect(() => {
    if (!storeHydrated) return;
    reopenPaneThreadsIfInactive();
    const visibleThreadIds = residentPaneIds.filter((paneId) => !isDraftPaneId(paneId));
    if (visibleThreadIds.length > 0) {
      useAppStore.getState().markThreadsViewed(visibleThreadIds);
    }
  }, [residentPaneIds, storeHydrated]);

  useEffect(() => {
    if (!storeHydrated || !staleUnloadEnabled) {
      return;
    }

    const intervalId = setInterval(() => {
      sweepStaleThreads();
    }, STALE_THREAD_SWEEP_INTERVAL_MS);

    return () => {
      clearInterval(intervalId);
    };
  }, [storeHydrated, staleUnloadEnabled]);
}
