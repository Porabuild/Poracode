import { useEffect, useState } from "react";
import type { ScheduledTaskRun } from "@/shared/contracts";
import { toErrorMessage } from "@/shared/errorMessage";
import { subscribeScheduleChanges } from "@/renderer/state/remoteServers/scheduleChanges";

/** Live run history of one automation. `runs` is null until its first load. */
export function useAutomationRuns(options: {
  scope: string;
  taskId: string;
  eventHost: string | undefined;
  loadRuns: (id: string) => Promise<ScheduledTaskRun[]>;
}) {
  const { scope, taskId, eventHost, loadRuns } = options;
  const key = JSON.stringify([scope, taskId]);
  const [state, setState] = useState<{
    key: string;
    runs: ScheduledTaskRun[] | null;
    error: string;
  }>({ key, runs: null, error: "" });

  useEffect(() => {
    let cancelled = false;
    let generation = 0;
    const load = async () => {
      const request = ++generation;
      const isStale = () => cancelled || request !== generation;
      try {
        const runs = await loadRuns(taskId);
        if (!isStale()) setState({ key, runs, error: "" });
      } catch (failure) {
        if (!isStale())
          setState((current) => ({
            key,
            runs: current.key === key ? current.runs : null,
            error: toErrorMessage(failure),
          }));
      }
    };
    const unsubscribe = subscribeScheduleChanges(eventHost, load, taskId);
    void load();
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [key, taskId, eventHost, loadRuns]);

  // Never show the previous automation's runs under a new selection.
  return state.key === key ? state : { key, runs: null, error: "" };
}
