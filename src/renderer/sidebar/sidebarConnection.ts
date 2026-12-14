import { useSyncExternalStore } from "react";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { installSidebarAutoConnect, SIDEBAR_VERSION_MISMATCH } from "./autoConnect";

export type SidebarConnectionIssue =
  | "upgradeRequired"
  | "inUseElsewhere"
  | typeof SIDEBAR_VERSION_MISMATCH
  | "connection"
  | null;

export interface SidebarConnectionState {
  /** Saved servers finished hydrating (or failed to); the connection gate may decide. */
  readonly checked: boolean;
  /** Why the sidebar is not connected, once an attempt has said so. */
  readonly issue: SidebarConnectionIssue;
}

const INITIAL_STATE: SidebarConnectionState = { checked: false, issue: null };
let state = INITIAL_STATE;
let started = false;
let stop: (() => void) | undefined;
const listeners = new Set<() => void>();

function update(next: Partial<SidebarConnectionState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

function issueFor(error: unknown): SidebarConnectionIssue {
  if (error === null) return null;
  return error === "upgradeRequired" ||
    error === "inUseElsewhere" ||
    error === SIDEBAR_VERSION_MISMATCH
    ? error
    : "connection";
}

/**
 * Starts the sidebar's connection once per page. The app calls it as soon as
 * its stores hydrate, so the pairing handshake overlaps the download of the
 * sidebar view's code instead of waiting for that view to mount.
 */
export function startSidebarConnection(): void {
  if (started) return;
  started = true;
  const begin = () => {
    if (!started) return;
    update({ checked: true });
    stop = installSidebarAutoConnect((error) => update({ issue: issueFor(error) }));
  };
  if (useRemoteServersStore.persist.hasHydrated()) begin();
  else void Promise.resolve(useRemoteServersStore.persist.rehydrate()).then(begin, begin);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSidebarConnection(): SidebarConnectionState {
  return useSyncExternalStore(subscribe, () => state);
}

/** Test seam: stops the connection and forgets that it started. */
export function resetSidebarConnectionForTests(): void {
  stop?.();
  stop = undefined;
  started = false;
  state = INITIAL_STATE;
}
