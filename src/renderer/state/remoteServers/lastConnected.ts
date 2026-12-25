import type { StoreApi } from "zustand";
import { remoteConnectionKey, type RemoteServerRecord, type RemoteServersState } from "./types";

type LastConnectedStore = Pick<StoreApi<RemoteServersState>, "setState" | "subscribe">;

/** When each connection's host was last heard from. */
const lastHeardAt = new Map<string, number>();

export function noteConnectionHeard(connectionKey: string): void {
  lastHeardAt.set(connectionKey, Date.now());
}

/**
 * Records when each connection was last live: the moment it comes up, and on a
 * drop the last time the host was heard from. A drop is often noticed late, for
 * example after this device wakes from sleep, so its own time would be wrong.
 * Many paths move a connection between states, so this watches the outcome
 * instead of each of them.
 */
export function installLastConnectedStamp(store: LastConnectedStore): () => void {
  return store.subscribe((state, previous) => {
    if (state.runtime === previous.runtime) return;
    const crossed = new Set(
      state.servers
        .map(remoteConnectionKey)
        .filter(
          (key) =>
            (state.runtime[key]?.status === "online") !==
            (previous.runtime[key]?.status === "online"),
        ),
    );
    if (crossed.size === 0) return;
    const now = Date.now();
    const liveAt = (server: RemoteServerRecord) => {
      const key = remoteConnectionKey(server);
      return state.runtime[key]?.status === "online"
        ? now
        : Math.max(server.lastConnectedAt ?? 0, lastHeardAt.get(key) ?? 0) || now;
    };
    // Deferred so other subscribers never see this write before the one that caused it.
    queueMicrotask(() =>
      store.setState((current) => ({
        servers: current.servers.map((server) =>
          crossed.has(remoteConnectionKey(server))
            ? { ...server, lastConnectedAt: liveAt(server) }
            : server,
        ),
      })),
    );
  });
}
