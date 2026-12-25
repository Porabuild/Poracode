import type { RemoteHostUpdateState, RemoteHostUpdateStatus } from "@/shared/remote";
import type { RemoteServersState } from "./types";

/** The outcome of an update check the user asked for; `pending` until the host settles it. */
export type HostUpdateCheck = "pending" | RemoteHostUpdateStatus;

const SETTLED: ReadonlySet<RemoteHostUpdateStatus["type"]> = new Set([
  "update-not-available",
  "downloaded",
  "error",
]);

/**
 * Stores a host's update status. The first settled status after a requested
 * check is kept as its outcome, so the host's own later checks are never
 * reported as the user's.
 */
export function withHostUpdate(
  state: Pick<RemoteServersState, "hostUpdates" | "hostUpdateChecks">,
  connectionKey: string,
  update: RemoteHostUpdateState,
): Pick<RemoteServersState, "hostUpdates" | "hostUpdateChecks"> {
  const { status } = update;
  const settles =
    status !== null &&
    state.hostUpdateChecks[connectionKey] === "pending" &&
    SETTLED.has(status.type);
  return {
    hostUpdates: { ...state.hostUpdates, [connectionKey]: update },
    hostUpdateChecks: settles
      ? { ...state.hostUpdateChecks, [connectionKey]: status }
      : state.hostUpdateChecks,
  };
}
