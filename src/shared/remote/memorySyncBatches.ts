import type { MemorySyncState } from "../memory";
import { serializedWireByteLength } from "./catalogReadContract";

// Keep ordinary batches compatible with the 1 MiB JSON limit on older peers
// and environment proxies. A single larger note must travel intact.
const batchBytes = 1024 * 1024;
const envelopeBytes = JSON.stringify({ entries: [], tombstones: [] }).length;

export function memorySyncBatches(state: MemorySyncState): MemorySyncState[] {
  let batch: MemorySyncState = { entries: [], tombstones: [] };
  // Even an empty local catalog needs one exchange to pull the peer's state.
  const batches = [batch];
  let bytes = envelopeBytes;

  function reserve(key: keyof MemorySyncState, row: unknown) {
    const size = serializedWireByteLength(JSON.stringify(row));
    const comma = batch[key].length ? 1 : 0;
    if (bytes > envelopeBytes && bytes + comma + size > batchBytes) {
      batch = { entries: [], tombstones: [] };
      batches.push(batch);
      bytes = envelopeBytes;
    } else {
      bytes += comma;
    }
    bytes += size;
    return batch;
  }

  // Match the host merge order so a stale note cannot win a summary match
  // while its deletion is still in transit.
  for (const row of state.tombstones) reserve("tombstones", row).tombstones.push(row);
  for (const row of state.entries) reserve("entries", row).entries.push(row);
  return batches;
}
