/** Type-only shapes for the retired TypeScript reservation oracle. */
export interface LegacySnapshotCharge {
  readonly threadsStoredBytes: number;
  readonly projectsStoredBytes: number;
}

export interface LegacyHistoryCharge {
  readonly itemsStoredBytes: number;
  readonly streamTailStoredBytes: number;
  readonly completedTurnsStoredBytes: number;
  readonly scrollbackStoredBytes: number;
  readonly contextUsageStoredBytes: number;
}

export interface LegacySnapshotChargeOptions {
  readonly threadListLimit?: number;
}

export interface LegacyHistoryChargeOptions {
  readonly runtimePage?: boolean;
  readonly omitScrollback?: boolean;
  readonly targetTimelineEntryCount?: number;
}
