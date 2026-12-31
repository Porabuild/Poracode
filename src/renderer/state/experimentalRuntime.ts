import { create } from "zustand";
import type { ExperimentalRuntime } from "@/shared/experimentalRuntime";

// Keep launch status out of the persisted settings snapshot. A browser or
// attached Electron only uses the bridge projection to discover the page.
// The page always reads and edits the selected host's own document.
export const useExperimentalRuntime = create<{
  local: ExperimentalRuntime | undefined;
  remoteAvailable: boolean;
  pairedAvailable: boolean;
}>(() => ({ local: undefined, remoteAvailable: false, pairedAvailable: false }));

export function offersExperiments(status: ExperimentalRuntime | undefined) {
  return Boolean(
    status?.available ||
    status?.frontendAvailable ||
    status?.fallbackReason ||
    status?.frontendFallbackReason ||
    status?.experimentalBuild,
  );
}

export function experimentalSectionAvailable(
  state: ReturnType<typeof useExperimentalRuntime.getState>,
) {
  return state.remoteAvailable || state.pairedAvailable || offersExperiments(state.local);
}
