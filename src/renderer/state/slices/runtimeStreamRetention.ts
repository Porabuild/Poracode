import {
  HEAD_CHARS,
  RUNTIME_STREAM_ELISION_NOTICE_PREFIX,
  TAIL_CHARS,
  elisionNotice,
} from "@/shared/runtimeStreamRetentionPolicy";

/**
 * Host history is an opaque string. Its one generated elision notice lies
 * entirely after at most HEAD_CHARS + 1 source units, an optional newline,
 * and before this allowance ends (including any finite JS number's spelling).
 * Protect that whole prefix without parsing notice-looking provider text.
 */
export const HYDRATED_STREAM_HEAD_CHARS = HEAD_CHARS + 128;

/**
 * Past-cap appends accumulate in `tailPending` and are joined into the flat
 * `tailText` only once this many tail units have arrived. Between compactions
 * an append only concatenates the small delta, so a provider delta never
 * rebuilds the multi-megabyte projection.
 */
const TAIL_COMPACT_CHARS = 64 * 1024;

/**
 * Item-owned, session-local offsets into the accompanying projected string.
 * Never serialize this metadata or the local projection back into history.
 * No source strings are retained here, including through helper closures.
 *
 * Past the cap the retained tail is kept as two bounded pieces: `tailText`
 * (flat, at the last compaction) and `tailPending` (deltas appended since).
 * They hold only the same bounded content the projection already shows, and
 * let an append extend the tail without copying the 4M-unit projection.
 */
export interface RuntimeStreamRetention {
  readonly headLimit: number;
  /** Source prefix length; zero until a local gap exists. */
  readonly headChars: number;
  /** Start of the retained source suffix after the local notice. */
  readonly tailStart: number;
  /** Only source units removed by this projection, excluding every notice. */
  readonly elidedChars: number;
  /** Item-local replacement epoch, including unelided replacements; absence means zero. */
  readonly replacementRevision?: number;
  /** Flat retained head reused by past-cap projections. */
  readonly headText?: string;
  /** Flat retained tail at the last compaction. */
  readonly tailText?: string;
  /** Tail units appended since `tailText`; the live tail is their concatenation. */
  readonly tailPending?: string;
}

export interface RetainedRuntimeStream {
  readonly text: string;
  readonly retention?: RuntimeStreamRetention;
}

function result(text: string, retention?: RuntimeStreamRetention): RetainedRuntimeStream {
  return { text, ...(retention ? { retention } : {}) };
}

/** Force one flat sequential string; only a reader pays for a rope of deltas. */
function flatten(text: string): string {
  return ` ${text}`.slice(1);
}

function charCodeAtAppend(text: string, delta: string, offset: number): number {
  return offset < text.length ? text.charCodeAt(offset) : delta.charCodeAt(offset - text.length);
}

/** Check across the delta boundary too: either half may have arrived alone. */
function splitsSurrogate(text: string, delta: string, offset: number): boolean {
  const before = charCodeAtAppend(text, delta, offset - 1);
  const after = charCodeAtAppend(text, delta, offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/** Select a bounded range without ever concatenating an enormous input first. */
function sliceAppend(text: string, delta: string, start: number, end: number): string {
  if (end <= text.length) return text.slice(start, end);
  if (start >= text.length) return delta.slice(start - text.length, end - text.length);
  return text.slice(start) + delta.slice(0, end - text.length);
}

function separatorAfter(head: string, elidedChars: number): string {
  return `${head.endsWith("\n") ? "" : "\n"}${elisionNotice(elidedChars)}\n`;
}

function project(
  head: string,
  tail: string,
  elidedChars: number,
  headLimit: number,
  replacementRevision: number,
): RetainedRuntimeStream {
  const separator = separatorAfter(head, elidedChars);
  // Prefixing before slicing flattens the bounded concatenation. Retaining a
  // plain substring of an enormous delta can otherwise keep that delta's
  // backing allocation alive. Metadata keeps only bounded projections.
  const text = ` ${head}${separator}${tail}`.slice(1);
  const tailStart = head.length + separator.length;
  return {
    text,
    retention: {
      headLimit,
      headChars: head.length,
      tailStart,
      elidedChars,
      replacementRevision,
      headText: text.slice(0, head.length),
      tailText: text.slice(tailStart),
      tailPending: "",
    },
  };
}

function tailCharAt(head: string, pending: string, offset: number): number {
  return offset < head.length ? head.charCodeAt(offset) : pending.charCodeAt(offset - head.length);
}

/**
 * Append one delta past the cap without rebuilding the retained projection.
 * The tail stays bounded by TAIL_CHARS; its start may split a surrogate pair
 * that arrived in two appends, so advance past both halves exactly like the
 * uncapped projection does.
 */
function appendPastCap(
  text: string,
  delta: string,
  retention: RuntimeStreamRetention,
): RetainedRuntimeStream {
  // Metadata created before the buffered form (and hand-built retention in
  // tests) lacks the pieces; recover them lazily from the projection.
  const head = retention.headText ?? text.slice(0, retention.headChars);
  let tailText = retention.tailText ?? text.slice(retention.tailStart);
  let pending = (retention.tailPending ?? "") + delta;
  let elidedChars = retention.elidedChars;

  let drop = tailText.length + pending.length - TAIL_CHARS;
  if (drop > 0) {
    if (drop >= tailText.length) {
      const fromPending = drop - tailText.length;
      if (fromPending < pending.length) {
        const before = tailCharAt(tailText, pending, drop - 1);
        const after = pending.charCodeAt(fromPending);
        const splits = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
        if (splits && fromPending + 1 <= pending.length) {
          pending = pending.slice(fromPending + 1);
          elidedChars += drop + 1;
          drop = 0;
        } else {
          pending = pending.slice(fromPending);
          elidedChars += drop;
          drop = 0;
        }
      } else {
        pending = "";
        elidedChars += drop;
        drop = 0;
      }
      tailText = "";
    } else {
      const splits = splitsSurrogate(tailText, "", drop);
      if (splits) drop += 1;
      tailText = tailText.slice(drop);
      elidedChars += drop;
    }
  }

  if (pending.length >= TAIL_COMPACT_CHARS) {
    // One copy per compaction window, never per delta.
    tailText = flatten(tailText + pending);
    pending = "";
  }
  const tail = pending.length === 0 ? tailText : tailText + pending;
  const separator = separatorAfter(head, elidedChars);
  return {
    text: head + separator + tail,
    retention: {
      headLimit: retention.headLimit,
      headChars: head.length,
      tailStart: head.length + separator.length,
      elidedChars,
      replacementRevision: retention.replacementRevision ?? 0,
      headText: head,
      tailText,
      tailPending: pending,
    },
  };
}

function retainAppend(
  text: string,
  delta: string,
  retention?: RuntimeStreamRetention,
): RetainedRuntimeStream {
  const headLimit = retention?.headLimit ?? HEAD_CHARS;
  const replacementRevision = retention?.replacementRevision ?? 0;
  if (retention && retention.elidedChars > 0) {
    return appendPastCap(text, delta, retention);
  }

  const totalChars = text.length + delta.length;
  if (totalChars <= headLimit + TAIL_CHARS) return result(text + delta, retention);
  let headChars = headLimit;
  if (splitsSurrogate(text, delta, headChars)) headChars -= 1;
  let tailStart = totalChars - TAIL_CHARS;
  if (splitsSurrogate(text, delta, tailStart)) tailStart += 1;
  return project(
    sliceAppend(text, delta, 0, headChars),
    sliceAppend(text, delta, tailStart, totalChars),
    tailStart - headChars,
    headLimit,
    replacementRevision,
  );
}

/** Append source output; an empty delta changes neither content nor metadata. */
export function appendRuntimeStream(
  text: string,
  delta: string,
  retention?: RuntimeStreamRetention,
): RetainedRuntimeStream {
  return delta.length === 0 ? result(text, retention) : retainAppend(text, delta, retention);
}

/** A replacement resets gaps/policy, but keeps a numeric epoch even below the cap. */
export function replaceRuntimeStream(
  text: string,
  previous?: RuntimeStreamRetention,
): RetainedRuntimeStream {
  return retainAppend("", text, {
    headLimit: HEAD_CHARS,
    headChars: 0,
    tailStart: 0,
    elidedChars: 0,
    replacementRevision: (previous?.replacementRevision ?? 0) + 1,
  });
}

/**
 * Force the retained projection to one flat string. The projected `text` is
 * already complete, so this only pays the copy when a reader needs a
 * sequential string (copy/export/persist) instead of the rope of deltas.
 */
export function materializeRetainedStreamText(stream: RetainedRuntimeStream): string {
  if (stream.retention?.headText === undefined) return stream.text;
  return flatten(stream.text);
}

/**
 * Read up to `maxChars` of the retained tail without materializing the head.
 * Past the cap this slices the buffered pieces, so a reader that only needs
 * the newest output never touches the multi-megabyte projection.
 */
export function readRetainedStreamTail(stream: RetainedRuntimeStream, maxChars: number): string {
  const retention = stream.retention;
  if (!retention || retention.elidedChars === 0 || retention.tailText === undefined) {
    const limit = Math.max(0, maxChars);
    return stream.text.slice(Math.max(0, stream.text.length - limit));
  }
  const pending = retention.tailPending ?? "";
  const tail = pending.length === 0 ? retention.tailText : retention.tailText + pending;
  const limit = Math.max(0, maxChars);
  return tail.slice(Math.max(0, tail.length - limit));
}

export interface LiveStreamTailCache {
  readonly length: number;
  readonly tailText: string;
  readonly hasHydratedElisionNotice: boolean;
  readonly hasInlineVisualMarker: boolean;
}

const LIVE_TAIL_CACHE_MIN_CHARS = 65_536;
const LIVE_TAIL_RETAIN_CHARS = 16_384;
const LIVE_TAIL_MAX_CHARS = 24_576;
const LIVE_TAIL_MARKER_OVERLAP_CHARS = 32;

const assistantStreamTailCache = new WeakMap<object, LiveStreamTailCache>();

function hasInlineVisualMarkerText(text: string): boolean {
  return text.includes("poracode-html-v") || text.includes("poracode-visual-v");
}

/**
 * Maintain a small flat tail window and scan flags for large live
 * `assistant_text` streams so renders never flatten multi-megabyte `ConsString`
 * chains on each incoming delta.
 */
export function recordAssistantStreamTailCache(
  prevItem: object,
  nextItem: object,
  prevText: string,
  delta: string,
  nextText: string,
  replace: boolean,
): void {
  if (nextText.length < LIVE_TAIL_CACHE_MIN_CHARS) return;
  if (!replace) {
    const prev = assistantStreamTailCache.get(prevItem);
    if (prev && prev.length === prevText.length) {
      const overlap = prev.tailText.slice(
        Math.max(0, prev.tailText.length - LIVE_TAIL_MARKER_OVERLAP_CHARS),
      );
      const hasInlineVisualMarker =
        prev.hasInlineVisualMarker || hasInlineVisualMarkerText(overlap + delta);
      let tailText = prev.tailText + delta;
      if (tailText.length > LIVE_TAIL_MAX_CHARS) {
        tailText = flatten(tailText.slice(tailText.length - LIVE_TAIL_RETAIN_CHARS));
      }
      assistantStreamTailCache.set(nextItem, {
        length: nextText.length,
        tailText,
        hasHydratedElisionNotice: prev.hasHydratedElisionNotice,
        hasInlineVisualMarker,
      });
      return;
    }
  }
  const tailText = flatten(nextText.slice(Math.max(0, nextText.length - LIVE_TAIL_RETAIN_CHARS)));
  const hasHydratedElisionNotice = nextText
    .slice(0, HYDRATED_STREAM_HEAD_CHARS)
    .includes(RUNTIME_STREAM_ELISION_NOTICE_PREFIX);
  const hasInlineVisualMarker = hasInlineVisualMarkerText(nextText);
  assistantStreamTailCache.set(nextItem, {
    length: nextText.length,
    tailText,
    hasHydratedElisionNotice,
    hasInlineVisualMarker,
  });
}

/** Return cached live tail metadata when it matches the item's active text length. */
export function getAssistantStreamTailCache(
  item: object,
  textLength: number,
): LiveStreamTailCache | undefined {
  const entry = assistantStreamTailCache.get(item);
  return entry && entry.length === textLength ? entry : undefined;
}

/**
 * Preserve the host's serialized prefix, including its preexisting notice.
 * Local clipping adds a separate gap with its own truthful count; it never
 * guesses or combines the host's count. Unlike the durable formatter, local
 * projection does not discard partial lines around either gap.
 *
 * Remount/prepend of an item with its metadata is idempotent. Real hydration
 * comes from host history, not from a serialized local renderer projection.
 */
export function hydrateRuntimeStream(
  text: string,
  retention?: RuntimeStreamRetention,
): RetainedRuntimeStream {
  if (retention) return result(text, retention);
  return retainAppend("", text, {
    headLimit: HYDRATED_STREAM_HEAD_CHARS,
    headChars: 0,
    tailStart: 0,
    elidedChars: 0,
  });
}
