import { useEffect, useState } from "react";
import type { Project, PullRequestSummary } from "@/shared/contracts";
import { friendlyError } from "@/shared/messages";
import { readBridge } from "@/renderer/bridge";

export interface LinkablePullRequests {
  pullRequests: readonly PullRequestSummary[];
  loading: boolean;
  /** Why the last read failed; linking by number or URL still works. */
  error: string | null;
}

const IDLE: LinkablePullRequests = { pullRequests: [], loading: false, error: null };

/** Pull requests the "Link pull request" dialog offers, read each time it opens. */
export function useLinkablePullRequests(
  project: Project | undefined,
  enabled: boolean,
): LinkablePullRequests {
  const location = enabled ? project?.location : undefined;
  const [state, setState] = useState(IDLE);
  const [prevLocation, setPrevLocation] = useState<typeof location>(undefined);
  if (prevLocation !== location) {
    setPrevLocation(location);
    setState(location ? { ...IDLE, loading: true } : IDLE);
  }
  useEffect(() => {
    if (!location) return;
    let cancelled = false;
    void readBridge()
      .forgeListPullRequestsInState({ projectLocation: location, state: "all" })
      .then(
        (result) => {
          if (!cancelled) setState({ ...IDLE, pullRequests: result.pullRequests });
        },
        (error: unknown) => {
          if (!cancelled) setState({ ...IDLE, error: friendlyError(error) });
        },
      );
    return () => {
      cancelled = true;
    };
  }, [location]);
  return state;
}
