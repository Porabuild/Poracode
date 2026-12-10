import { useEffect, useLayoutEffect, useState } from "react";
import { isBrowserClientRuntime } from "@/renderer/clientRuntime";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { installRemoteServerLifecycle } from "@/renderer/state/remoteServers/lifecycle";
import { installRemoteConnectionWatchdog } from "@/renderer/state/remoteServers/connectionWatchdog";

export type RemoteServerConnectionState = {
  /** Saved servers finished hydrating (or failed to) and the first connect pass started. */
  checked: boolean;
  /** That first connect pass has settled. */
  initialConnectSettled: boolean;
};

/**
 * Hydrates saved remote servers, connects them once, and re-verifies them
 * when the page resumes: a tab or window switch probes live sockets, a
 * network change probes them and re-establishes non-live hosts on the new
 * network, and a back/forward-cache restore replaces every transport.
 * Desktop starts `checked` because it never shows the browser connection gate.
 */
export function useRemoteServerConnection({
  autoConnect = true,
}: { autoConnect?: boolean } = {}): RemoteServerConnectionState {
  const connectAll = useRemoteServersStore((state) => state.connectAll);
  const verifyConnections = useRemoteServersStore((state) => state.verifyConnections);
  const [checked, setChecked] = useState(() => !isBrowserClientRuntime());
  const [initialConnectSettled, setInitialConnectSettled] = useState(false);

  // Layout effect so an already-hydrated store opens the gate before paint.
  useLayoutEffect(() => {
    let active = true;
    const finishHydration = () => {
      if (!active) return;
      setChecked(true);
      const finishConnection = () => {
        if (active) setInitialConnectSettled(true);
      };
      if (autoConnect) void connectAll().then(finishConnection, finishConnection);
      else finishConnection();
    };
    if (useRemoteServersStore.persist.hasHydrated()) {
      finishHydration();
    } else {
      void Promise.resolve(useRemoteServersStore.persist.rehydrate()).then(
        finishHydration,
        finishHydration,
      );
    }
    return () => {
      active = false;
    };
  }, [connectAll, autoConnect]);

  useEffect(
    () =>
      autoConnect
        ? installRemoteServerLifecycle(({ reason }) =>
            reason === "bfcache"
              ? connectAll({ forceTransportReconnect: true })
              : verifyConnections({ forceNonLiveReconnect: reason === "online" }),
          )
        : undefined,
    [connectAll, verifyConnections, autoConnect],
  );

  // The status invariant's safety net: no host stays "connecting" without an
  // attempt that can still settle it.
  useEffect(
    () => (autoConnect ? installRemoteConnectionWatchdog(useRemoteServersStore) : undefined),
    [autoConnect],
  );

  return { checked, initialConnectSettled };
}
