import type { RuntimeEvent } from "@/shared/contracts";

// The queue already owns admission timestamps. Keep them outside provider
// payloads and replay bytes, including for events rematerialized from spill.
const clocks = new WeakMap<readonly RuntimeEvent[], readonly (number | null)[]>();
export function rememberUsageTimes(
  events: readonly RuntimeEvent[],
  times: readonly (number | null)[],
) {
  clocks.set(events, times);
}
export function usageTimes(events: readonly RuntimeEvent[]) {
  return clocks.get(events);
}
export function countsRuntimeUsage(event: RuntimeEvent) {
  switch (event.type) {
    case "turn.started":
    case "turn.completed":
    case "item.started":
    case "item.updated":
    case "item.completed":
      return true;
    default:
      return false;
  }
}
