import type { MemorySettings } from "@/shared/memory";
import { defaultMemorySettings } from "@/shared/memory";

let readSettings: () => MemorySettings = () => defaultMemorySettings;

export function setMemorySettingsReader(reader: () => MemorySettings): void {
  readSettings = reader;
}

export function readMemorySettings(): MemorySettings {
  try {
    return readSettings();
  } catch (error) {
    console.error("[memory] settings read failed:", error);
    return defaultMemorySettings;
  }
}

/** Only host settings may opt the delete transaction into memory capture.
 * Always override any renderer-provided field, including when disabled. */
export function memorySpoolAt() {
  const settings = readMemorySettings();
  return settings.enabled && settings.learning && settings.deletePolicy === "spool"
    ? new Date().toISOString()
    : undefined;
}
