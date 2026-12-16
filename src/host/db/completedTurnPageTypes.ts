import type { PersistedCompletedTurn } from "./runtimeItems";
export interface CompletedTurnRowMeta {
  readonly idx: number;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly anchorItemId: string | null;
  readonly boundWireBytes: number;
  readonly lowerBoundWireBytes: number;
  readonly lowerBoundDecodeBytes: number;
}
export interface DbCompletedTurnPhase1Query {
  readonly limit: number;
  readonly beforeIdx?: number;
}
export interface DbCompletedTurnPhase1Page {
  readonly rows: readonly CompletedTurnRowMeta[];
  readonly moreBeyondWindow: boolean;
}
export interface MaterializedCompletedTurn extends PersistedCompletedTurn {
  readonly idx: number;
}
