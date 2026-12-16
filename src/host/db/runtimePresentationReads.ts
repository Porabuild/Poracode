export type RuntimePresentationSource =
  | { status: "ready"; type: string; state: string; payload: unknown; sourceBytes: number }
  | { status: "unavailable"; reason: "missing" | "unsupported" | "too_large" };

/** Type-only contract for payload projections served by the native host. */
export type RuntimePresentationSourceReader = (
  threadId: string,
  itemId: string,
  maxSourceBytes: number,
  acceptedTypes?: readonly string[],
) => RuntimePresentationSource;
