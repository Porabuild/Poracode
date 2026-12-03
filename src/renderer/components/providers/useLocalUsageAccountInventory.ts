import { useShallow } from "zustand/react/shallow";
import { useProviderUsageStore } from "@/renderer/state/providerUsageStore";
import { usageAccountInventory } from "./usageProviders";

export function useLocalUsageAccountInventory() {
  return useProviderUsageStore(
    useShallow((state) => usageAccountInventory(Object.values(state.snapshots))),
  );
}
