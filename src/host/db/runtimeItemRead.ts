import type { PersistedRuntimeItem } from "./runtimeItems";

export interface RuntimeItemReadOptions {
  /** Include stored stream heads and tails. Defaults to true. */
  includeStreams?: boolean;
  /** Rehydrate externalized inline image stubs. Defaults to true. */
  rehydrateInlineImages?: boolean;
  /** Preserve verified image stubs without loading raw bytes. */
  preserveExternalizedImageStubs?: boolean;
}

/** Type-only compatibility contract; production reads are owned by Rust. */
export type RuntimeItemRead = (
  threadId: string,
  itemId: string,
  options?: RuntimeItemReadOptions,
) => PersistedRuntimeItem | null;
