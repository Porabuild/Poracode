import type { RuntimeTimelineKind } from "./runtimeTimelineReads";
export type HistoryTimelineKind = RuntimeTimelineKind;
export interface HistoryPageRowMeta {
  readonly itemId: string;
  readonly position: number;
  readonly type: string;
  readonly state: string;
  readonly parentItemId: string | null;
  readonly kind: HistoryTimelineKind;
  readonly boundWireBytes: number;
  readonly packingWireBytes: number;
  readonly boundStreamWireBytes: number;
  readonly lowerBoundWireBytes: number;
  readonly lowerBoundDecodeBytes: number;
  readonly streamsElided: boolean;
}
export interface DbHistoryPagePhase1Query {
  readonly compactDetails?: boolean;
  readonly conversationOnly?: boolean;
  readonly beforePosition?: number;
  readonly limit: number;
  readonly targetTimelineEntryCount?: number;
}
export interface DbHistoryPagePhase1 {
  readonly rows: readonly HistoryPageRowMeta[];
  readonly moreBeyondWindow: boolean;
}
export interface HistoryStreamHeadEscapedSizes {
  readonly wireBytes: number;
  readonly decodeBytes: number;
}
