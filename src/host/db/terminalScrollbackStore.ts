export const MAX_PERSISTED_TERMINAL_SCROLLBACK_CHARS = 200_000;
/** Matches schema 52's CHECK constraint. Never rewrite more than one small tail. */
export const TERMINAL_SCROLLBACK_CHUNK_CHARS = 8192;
export interface StreamCommitRef {
  executionGenerationId: string;
  streamGenerationId: string;
  scopeKey: string;
  rootId: string;
  highWaterByte: number;
}
