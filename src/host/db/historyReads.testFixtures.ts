import type Database from "@/shared/sqliteCompat";
import {
  collectInlineImageLocationsDeep,
  INLINE_IMAGE_REF_MIN_BYTES,
} from "@/shared/inlineImagePayload";
import {
  CATALOG_JSON_BOUND_FACTOR,
  CATALOG_ROW_ENVELOPE_BYTES,
  escapedUnitsLowerBound,
} from "@/shared/remote/catalogReadContract";
import { getSqlite } from "./profileConnection";
import { safeParse } from "./rowMappers";
import { readRuntimeSnapshot } from "./runtimeReadSnapshot";
import {
  measureRuntimeStreamHeadStorage,
  type RuntimeStreamHeadStorageSize,
} from "./runtimeStreamHeadRead";
import {
  measureRuntimeStreamHeadEscaped,
  readRuntimeStreamContentProbes,
} from "./runtimeStreamHeadProbes";
import {
  RUNTIME_PAGE_NAMED_TOOL_TYPES,
  chunkValues,
  classifyRuntimeTimelineEntry,
  mapRuntimeItemRows,
  placeholders,
  projectSavedCrossagentRoute,
  selectRuntimePageRows,
  TOP_LEVEL_CONVERSATION_PREDICATE,
  type RuntimeTimelineItemRow,
  type RuntimeTimelineKind,
} from "./runtimeTimelineReads";
import {
  hasDeferredHistoryStreams,
  type HistoryRuntimeItem,
} from "@/shared/remote/historyPresentation";
import {
  readRuntimePayloadProjectionInputs,
  type RuntimePayloadProjectionInput,
} from "./runtimePayloadProjection";
import {
  measureExternalizedImageSizesByItem,
  readVerifiedDisplayImageRefItems,
  type ExternalizedItemImageSize,
} from "./runtimeInlineImages";

/**
 * B4 bounded history reads: metadata-only phase 1 (classification + size
 * bounds computed in SQLite, no payload text crosses into JS) and
 * fetch-by-key phase 2 for exactly the rows the page builder packed.
 *
 * The historical page reader (`dbReadThreadRuntimeItemsPage` in
 * `runtimeItems.ts`) selects `payload` and `streams` for every candidate row
 * before any byte decision. This module reproduces the exact same candidate
 * selection (tail window, group-boundary extension, target timeline entries)
 * and classification, but phase 1 reads only:
 *
 * - `item_id, position, type, state, parent_item_id` (small metadata),
 * - `octet_length(payload/streams)` per row (record-header bytes; unlike
 *   `length(CAST(x AS BLOB))` it never walks a large value's overflow pages),
 * - variable metadata-key and head-block byte lengths for selected items,
 * - `SUM(length(CAST(text AS BLOB)))` per item for appended stream tails,
 * - narrow probes for only the rows classification genuinely needs:
 *   `NAMED_TOOL_TYPES` (`payload.name` / sub-agent / inline-image checks) and
 *   completed `reasoning` rows (`streamHasContent`).
 *
 * The classification sets and the page-boundary constants intentionally mirror
 * `runtimeItems.ts` (which owns the legacy algorithm); `historyReads.test.ts`
 * pins behavior equivalence against the legacy reader so the two cannot drift.
 * No persistence, control, fence, or mutation logic is touched here.
 *
 * Phase-1 row bound derivation (same accounting as the catalog slice): stored
 * JSON text re-serializes to at most `6 × stored UTF-8 bytes`
 * (`CATALOG_JSON_BOUND_FACTOR`). UTF-16 head blocks and appended tail text
 * also escape at at most `6 ×` their stored bytes; selected metadata keys
 * cover indexed stream names. The fixed row envelope covers punctuation and
 * small raw columns. The bound is sound, not an estimate; phase 2 re-measures
 * the assembled effective heads and tails exactly.
 */

/** Timeline row kind, shared with the legacy page reader. */
export type HistoryTimelineKind = RuntimeTimelineKind;

export interface HistoryPageRowMeta {
  readonly itemId: string;
  readonly position: number;
  readonly type: string;
  readonly state: string;
  readonly parentItemId: string | null;
  readonly kind: HistoryTimelineKind;
  /** Conservative serialized wire bound including the per-row envelope. */
  readonly boundWireBytes: number;
  /** Soft packing estimate after image projection. Never an oversized proof;
   * materialization remains bounded by boundWireBytes and responses are measured exactly. */
  readonly packingWireBytes: number;
  /**
   * Conservative wire bound of the stream component alone (head + appended
   * tail). Used only for packing; a stream row is refused before its payload
   * fetch only when a sound lower bound proves it oversized.
   */
  readonly boundStreamWireBytes: number;
  /**
   * Sound lower bound of the serialized wire bytes: exact escaped literal size
   * of the verbatim row columns (`item_id`, `type`) plus the exact escaped
   * content of the appended stream tail (the tail is never schema-projected,
   * and chunk texts are whole code points, so escaping them separately then
   * concatenating is the same as escaping the assembled string). The head
   * stream values are measured exactly by
   * {@link dbMeasureHistoryStreamHeadEscaped} when a pre-fetch decision needs
   * them. Never exceeds the actual row size.
   */
  readonly lowerBoundWireBytes: number;
  /** Sound lower bound of `2 × serialized.length` for the same components. */
  readonly lowerBoundDecodeBytes: number;
  /**
   * True when any stream of the item has elided characters. The assembled
   * value then snaps to line boundaries and inserts a notice
   * (`joinWithElision`), which can REMOVE head/tail characters, so neither the
   * head nor the tail may contribute to a sound lower bound; such rows are
   * resolved by the exact phase-2 measurement instead.
   */
  readonly streamsElided: boolean;
}

export interface DbHistoryPagePhase1Query {
  /** Presentation reads may omit completed command streams before size probes. */
  readonly compactDetails?: boolean;
  /** Select the same top-level message rows as the local conversation reader. */
  readonly conversationOnly?: boolean;
  readonly beforePosition?: number;
  /** Raw-row window size; mirrors the legacy reader's `limit` (1–500). */
  readonly limit: number;
  /** When set, fills the page by projected timeline entries (1–100). */
  readonly targetTimelineEntryCount?: number;
}

export interface DbHistoryPagePhase1 {
  /** Newest-first candidate rows (the legacy selection, byte-untouched). */
  readonly rows: readonly HistoryPageRowMeta[];
  /** True when a row older than the returned candidate set exists. */
  readonly moreBeyondWindow: boolean;
}

interface HistoryMetadataSqlRow {
  item_id: string;
  position: number;
  type: string;
  state: string;
  parent_item_id: string | null;
  payload_bytes: number;
  streams_bytes: number;
  base_lower_wire: number | null;
  base_lower_cps: number | null;
  elided_streams: number;
}

/** Materialized phase-2 row; identical shape to the shared timeline row. */
type HistoryMaterializedSqlRow = RuntimeTimelineItemRow;

const HISTORY_PROBE_BATCH = 400;
const HISTORY_ITEM_FETCH_BATCH = 500;
/**
 * Realistic per-row serialization overhead (keys, punctuation, small raw
 * columns) for the soft packing estimate. The 4 KiB `CATALOG_ROW_ENVELOPE_BYTES`
 * reserve stays in the hard bound; charging it here made a run of small tool
 * rows look several times larger than it serializes, so a tail group that fits
 * the soft target was cut from the initial page.
 */
const HISTORY_ROW_PACKING_ENVELOPE_BYTES = 512;

/** Stored and exact escaped/plain sizes of one item's appended stream tail. */
interface HistoryTailSize {
  readonly storedBytes: number;
  readonly escapedBytes: number;
  readonly escapedCodePoints: number;
}

/**
 * `item_id` and `type` are the only runtime-item columns the wire schema emits
 * verbatim without transformation (state is normalized, payload/streams are
 * structured). Their exact escaped literals are therefore a sound lower bound
 * contribution for every row.
 */
const HISTORY_VERBATIM_LOWER_WIRE =
  "(length(CAST(json_quote(item_id) AS BLOB)) + length(CAST(json_quote(type) AS BLOB)))";
const HISTORY_VERBATIM_LOWER_CODE_POINTS =
  "(length(json_quote(item_id)) + length(json_quote(type)))";

function historyMetadataColumns(compactDetails: boolean): string {
  return `item_id, position, type, state, parent_item_id,
    COALESCE(octet_length(payload), 0) AS payload_bytes,
    ${compactDetails ? "CASE WHEN type = 'command_execution' AND state = 'completed' THEN 0 ELSE COALESCE(octet_length(streams), 0) END" : "COALESCE(octet_length(streams), 0)"} AS streams_bytes,
    ${HISTORY_VERBATIM_LOWER_WIRE} AS base_lower_wire,
    ${HISTORY_VERBATIM_LOWER_CODE_POINTS} AS base_lower_cps,
    (SELECT COUNT(*) FROM thread_runtime_item_stream_state s
      WHERE s.thread_id = thread_runtime_items.thread_id AND s.item_id = thread_runtime_items.item_id
        AND s.elided_chars > 0) AS elided_streams`;
}

/**
 * Classification probes and size bounds for one phase-1 window. Holds the
 * thread's parent-id set (metadata only) and lazily probes payload/streams for
 * exactly the rows classification requires. The hidden/group/item decision
 * itself is the shared `classifyRuntimeTimelineEntry`, so this reader and the
 * legacy page reader cannot drift.
 */
class HistoryTimelineClassifier {
  private readonly childParentIds: ReadonlySet<string>;
  private readonly projectionInputs = new Map<string, RuntimePayloadProjectionInput>();
  private readonly payloadById = new Map<string, unknown>();
  private readonly externalizedDisplayImageIds = new Set<string>();
  private readonly externalizedSizesById = new Map<string, ExternalizedItemImageSize>();
  private readonly reasoningContentById = new Map<string, boolean>();
  private readonly tailSizeById = new Map<string, HistoryTailSize>();
  private readonly headSizeById = new Map<string, RuntimeStreamHeadStorageSize>();

  constructor(
    private readonly sqlite: InstanceType<typeof Database>,
    private readonly threadId: string,
    private readonly compactDetails = false,
    conversationOnly = false,
  ) {
    this.childParentIds = conversationOnly
      ? new Set()
      : new Set(
          (
            sqlite
              .prepare(
                "SELECT DISTINCT parent_item_id FROM thread_runtime_items WHERE thread_id = ? AND parent_item_id IS NOT NULL",
              )
              .all(threadId) as Array<{ parent_item_id: string }>
          ).map((row) => row.parent_item_id),
        );
  }

  metadata(row: HistoryMetadataSqlRow): HistoryPageRowMeta {
    const lower = this.lowerBoundSizes(row);
    return {
      itemId: row.item_id,
      position: row.position,
      type: row.type,
      state: row.state,
      parentItemId: row.parent_item_id,
      kind: this.classify(row),
      boundWireBytes: this.boundWireBytes(row),
      packingWireBytes: this.packingWireBytes(row),
      boundStreamWireBytes: this.boundStreamWireBytes(row),
      lowerBoundWireBytes: lower.wireBytes,
      lowerBoundDecodeBytes: lower.decodeBytes,
      streamsElided: this.streamsElided(row),
    };
  }

  /** Classification alone decides which candidates belong to the window. */
  ensureClassification(rows: readonly HistoryMetadataSqlRow[]): void {
    this.ensurePayloadProbes(rows);
    this.ensureReasoningProbes(rows);
  }

  /** Charge only selected rows; lookahead and discarded candidates are never materialized. */
  ensureSizes(rows: readonly HistoryMetadataSqlRow[]): void {
    if (rows.length === 0) return;
    for (const [id, input] of readRuntimePayloadProjectionInputs(this.sqlite, this.threadId, rows))
      this.projectionInputs.set(id, input);
    for (const [id, sizes] of measureExternalizedImageSizesByItem(
      this.sqlite,
      this.threadId,
      rows.map((row) => row.item_id),
    )) {
      this.externalizedSizesById.set(id, sizes);
    }
    const streamedRows = this.compactDetails
      ? rows.filter((row) => !hasDeferredHistoryStreams(row.type, row.state))
      : rows;
    this.ensureHeadBytes(streamedRows);
    this.ensureTailBytes(streamedRows);
  }

  private ensureHeadBytes(rows: readonly HistoryMetadataSqlRow[]): void {
    const sizes = measureRuntimeStreamHeadStorage(
      this.sqlite,
      this.threadId,
      rows.map((row) => row.item_id),
    );
    for (const [itemId, size] of sizes) this.headSizeById.set(itemId, size);
  }

  private ensureTailBytes(rows: readonly HistoryMetadataSqlRow[]): void {
    for (const chunk of chunkValues(
      rows.map((row) => row.item_id),
      HISTORY_PROBE_BATCH,
    )) {
      if (chunk.length === 0) continue;
      // `tail_bytes` keeps the historical stored-bytes term (upper-bound
      // packing and the SQL-shape guard); `tail_escaped_*` are the exact
      // escaped JSON sizes used for the sound lower bound. `json_quote` and
      // `JSON.stringify` emit identical canonical escapes for stored TEXT, and
      // chunks hold whole code points (`utf16SafeSliceEnd`), so escaping each
      // chunk and concatenating equals escaping the assembled tail. Whether a
      // stream is elided is read from `thread_runtime_item_stream_state` in the
      // metadata phase, because an elided stream is line-trimmed on assembly
      // and must not contribute to a lower bound.
      const tailRows = this.sqlite
        .prepare(
          `SELECT item_id, SUM(length(CAST(text AS BLOB))) AS tail_bytes,
                  SUM(length(CAST(json_quote(COALESCE(text, '')) AS BLOB)) - 2) AS tail_escaped_bytes,
                  SUM(length(json_quote(COALESCE(text, ''))) - 2) AS tail_escaped_code_points
           FROM thread_runtime_item_stream_chunks
           WHERE thread_id = ? AND item_id IN (${placeholders(chunk.length)})
           GROUP BY item_id`,
        )
        .all(this.threadId, ...chunk) as Array<{
        item_id: string;
        tail_bytes: number;
        tail_escaped_bytes: number;
        tail_escaped_code_points: number;
      }>;
      for (const row of tailRows) {
        this.tailSizeById.set(row.item_id, {
          storedBytes: Number(row.tail_bytes),
          escapedBytes: Number(row.tail_escaped_bytes),
          escapedCodePoints: Number(row.tail_escaped_code_points),
        });
      }
    }
  }

  private ensurePayloadProbes(rows: readonly HistoryMetadataSqlRow[]): void {
    const missing = rows
      .filter(
        (row) => RUNTIME_PAGE_NAMED_TOOL_TYPES.has(row.type) && !this.payloadById.has(row.item_id),
      )
      .map((row) => row.item_id);
    const newlyProbed: Array<{ itemId: string; payload: Record<string, unknown> }> = [];
    for (const chunk of chunkValues([...new Set(missing)], HISTORY_PROBE_BATCH)) {
      if (chunk.length === 0) continue;
      const payloadRows = this.sqlite
        .prepare(
          `SELECT item_id, payload FROM thread_runtime_items
           WHERE thread_id = ? AND item_id IN (${placeholders(chunk.length)})`,
        )
        .all(this.threadId, ...chunk) as Array<{ item_id: string; payload: string | null }>;
      for (const row of payloadRows) {
        const parsed = row.payload ? safeParse(row.payload) : undefined;
        this.payloadById.set(row.item_id, parsed);
        if (parsed && typeof parsed === "object") {
          newlyProbed.push({
            itemId: row.item_id,
            payload: parsed as Record<string, unknown>,
          });
        }
      }
      for (const itemId of chunk) {
        if (!this.payloadById.has(itemId)) this.payloadById.set(itemId, undefined);
      }
    }
    for (const itemId of readVerifiedDisplayImageRefItems(
      this.sqlite,
      this.threadId,
      newlyProbed,
    )) {
      this.externalizedDisplayImageIds.add(itemId);
    }
  }

  private ensureReasoningProbes(rows: readonly HistoryMetadataSqlRow[]): void {
    const missing = rows.filter(
      (row) =>
        row.type === "reasoning" &&
        row.state === "completed" &&
        !this.reasoningContentById.has(row.item_id),
    );
    for (const chunk of chunkValues(
      missing.map((row) => row.item_id),
      HISTORY_PROBE_BATCH,
    )) {
      if (chunk.length === 0) continue;
      const content = readRuntimeStreamContentProbes(
        this.sqlite,
        this.threadId,
        chunk,
        "reasoning_text",
      );
      for (const itemId of chunk) {
        this.reasoningContentById.set(itemId, content.get(itemId) === true);
      }
    }
  }

  boundWireBytes(row: HistoryMetadataSqlRow): number {
    const seedBytes =
      this.compactDetails && hasDeferredHistoryStreams(row.type, row.state) ? 0 : row.streams_bytes;
    const tailStoredBytes = this.tailSizeById.get(row.item_id)?.storedBytes ?? 0;
    const head = this.headSizeById.get(row.item_id);
    const headStoredBytes = (head?.metadataKeyBytes ?? 0) + (head?.blockBytes ?? 0);
    const ext = this.externalizedSizesById.get(row.item_id);
    // Stored JSON seed/payload, UTF-16 head blocks and appended tail text
    // re-serialize into JSON at at most `6 × stored bytes` (including control
    // and lone-surrogate escapes). Metadata keys cover indexed stream names;
    // the retained seed stays charged even when indexed heads suppress it.
    // The envelope covers punctuation, small raw columns and elision markers.
    // This upper bound only controls packing;
    // hard rejection is decided by the exact lower bound / phase-2 measurement.
    return (
      CATALOG_ROW_ENVELOPE_BYTES +
      // This is an UPPER packing reserve, never an oversized lower-bound proof.
      (this.projectionInputs.get(row.item_id)?.spec.maxWireExpansionBytes ?? 0) +
      (ext ? CATALOG_JSON_BOUND_FACTOR * ext.inlineUtf8Bytes + 2048 * ext.refCount : 0) +
      CATALOG_JSON_BOUND_FACTOR *
        (row.payload_bytes + seedBytes + headStoredBytes + tailStoredBytes)
    );
  }

  boundStreamWireBytes(row: HistoryMetadataSqlRow): number {
    const seedBytes =
      this.compactDetails && hasDeferredHistoryStreams(row.type, row.state) ? 0 : row.streams_bytes;
    const tailStoredBytes = this.tailSizeById.get(row.item_id)?.storedBytes ?? 0;
    const head = this.headSizeById.get(row.item_id);
    const headStoredBytes = (head?.metadataKeyBytes ?? 0) + (head?.blockBytes ?? 0);
    return (
      CATALOG_ROW_ENVELOPE_BYTES +
      CATALOG_JSON_BOUND_FACTOR * (seedBytes + headStoredBytes + tailStoredBytes)
    );
  }

  packingWireBytes(row: HistoryMetadataSqlRow): number {
    const seedBytes =
      this.compactDetails && hasDeferredHistoryStreams(row.type, row.state) ? 0 : row.streams_bytes;
    const head = this.headSizeById.get(row.item_id);
    let payloadBytes = row.payload_bytes;
    const ext = this.externalizedSizesById.get(row.item_id);
    if (ext) {
      payloadBytes += 512 * ext.refCount;
    }
    // Named-tool payloads are already probed for timeline classification. Use
    // that same payload to account for images as references before packing,
    // without materializing any additional candidate payloads.
    for (const image of collectInlineImageLocationsDeep(this.payloadById.get(row.item_id))) {
      const bytes = Buffer.byteLength(image.value, "utf8");
      if (bytes < INLINE_IMAGE_REF_MIN_BYTES) continue;
      const refEstimate = 512 + Buffer.byteLength(JSON.stringify(image.path), "utf8");
      payloadBytes += refEstimate - bytes;
    }
    return (
      HISTORY_ROW_PACKING_ENVELOPE_BYTES +
      (this.projectionInputs.get(row.item_id)?.spec.maxWireExpansionBytes ?? 0) +
      Math.max(0, payloadBytes) +
      seedBytes +
      (head?.metadataKeyBytes ?? 0) +
      (head?.blockBytes ?? 0) +
      (this.tailSizeById.get(row.item_id)?.storedBytes ?? 0)
    );
  }

  /**
   * Sound lower bound of the serialized row: the exact escaped literals of
   * `item_id`/`type` (emitted verbatim by the wire schema) plus the exact
   * escaped content of the appended stream tail. The streams head is NOT
   * included; only {@link dbMeasureHistoryStreamHeadEscaped} adds it, exactly,
   * when a pre-fetch decision needs it.
   */
  lowerBoundSizes(row: HistoryMetadataSqlRow): { wireBytes: number; decodeBytes: number } {
    const baseWire = Number(row.base_lower_wire ?? 0);
    const baseCodePoints = Number(row.base_lower_cps ?? 0);
    const tail = this.tailSizeById.get(row.item_id) ?? {
      storedBytes: 0,
      escapedBytes: 0,
      escapedCodePoints: 0,
    };
    // An elided stream is assembled through `joinWithElision`, which can drop
    // the head's trailing partial line and the tail's leading partial line, so
    // neither component is a sound lower bound; the base literals still are.
    const streamsLowerBound = Number(row.elided_streams) > 0;
    const wireBytes = baseWire + (streamsLowerBound ? 0 : tail.escapedBytes);
    const codePoints = baseCodePoints + (streamsLowerBound ? 0 : tail.escapedCodePoints);
    return {
      wireBytes,
      decodeBytes: escapedUnitsLowerBound(codePoints, wireBytes) * 2,
    };
  }

  streamsElided(row: HistoryMetadataSqlRow): boolean {
    return Number(row.elided_streams) > 0;
  }

  /**
   * The shared hidden/group/item decision driven by metadata-only probes:
   * `payloadById` holds parsed payloads for named tool types only, and
   * `reasoningContentById` is only read for a completed `reasoning` row.
   */
  classify(row: HistoryMetadataSqlRow): HistoryTimelineKind {
    return classifyRuntimeTimelineEntry({
      itemId: row.item_id,
      type: row.type,
      state: row.state,
      parentItemId: row.parent_item_id,
      childParentIds: this.childParentIds,
      payload: () => {
        const parsed = this.payloadById.get(row.item_id);
        return parsed && typeof parsed === "object"
          ? (parsed as Record<string, unknown>)
          : undefined;
      },
      hasExternalizedDisplayImage: () => this.externalizedDisplayImageIds.has(row.item_id),
      reasoningHasContent: () => this.reasoningContentById.get(row.item_id) === true,
    });
  }
}

function assertPhase1Query(query: DbHistoryPagePhase1Query): void {
  if (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > 500) {
    throw new Error("History page limit must be an integer between 1 and 500.");
  }
  if (
    query.targetTimelineEntryCount !== undefined &&
    (!Number.isSafeInteger(query.targetTimelineEntryCount) ||
      query.targetTimelineEntryCount < 1 ||
      query.targetTimelineEntryCount > 100)
  ) {
    throw new Error("targetTimelineEntryCount must be an integer between 1 and 100.");
  }
}

/** One keyed scalar-bounds read for detail admission, never an entire timeline scan. */
export function dbReadThreadHistoryItemMetadata(
  threadId: string,
  itemId: string,
): HistoryPageRowMeta | null {
  const sqlite = getSqlite();
  return readRuntimeSnapshot(sqlite, () => {
    const row = sqlite
      .prepare(
        `SELECT ${historyMetadataColumns(false)} FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?`,
      )
      .get(threadId, itemId) as HistoryMetadataSqlRow | undefined;
    if (!row) return null;
    const classifier = new HistoryTimelineClassifier(sqlite, threadId);
    classifier.ensureClassification([row]);
    classifier.ensureSizes([row]);
    return classifier.metadata(row);
  });
}

/**
 * Phase 1 for one history page. Returns the legacy candidate selection as
 * metadata rows (newest first) with classification and conservative wire
 * bounds. The caller packs these rows against its soft target and then fetches
 * only the packed ids through {@link dbReadThreadHistoryPhase2}.
 */
export function dbReadThreadHistoryPagePhase1(
  threadId: string,
  query: DbHistoryPagePhase1Query,
): DbHistoryPagePhase1 {
  assertPhase1Query(query);
  const sqlite = getSqlite();
  return readRuntimeSnapshot(sqlite, () => readHistoryPhase1InSnapshot(sqlite, threadId, query));
}

function readHistoryPhase1InSnapshot(
  sqlite: InstanceType<typeof Database>,
  threadId: string,
  query: DbHistoryPagePhase1Query,
): DbHistoryPagePhase1 {
  const classifier = new HistoryTimelineClassifier(
    sqlite,
    threadId,
    query.compactDetails,
    query.conversationOnly,
  );
  const conversationPredicate = query.conversationOnly
    ? ` AND ${TOP_LEVEL_CONVERSATION_PREDICATE}`
    : "";
  const readTailRows = sqlite.prepare(
    `SELECT ${historyMetadataColumns(query.compactDetails === true)}
     FROM thread_runtime_items
     WHERE thread_id = ?${conversationPredicate}
     ORDER BY position DESC
     LIMIT ?`,
  );
  const readOlderRows = sqlite.prepare(
    `SELECT ${historyMetadataColumns(query.compactDetails === true)}
     FROM thread_runtime_items
     WHERE thread_id = ? AND position < ?${conversationPredicate}
     ORDER BY position DESC
     LIMIT ?`,
  );
  const readRows = (cursor: number | undefined, rowLimit: number): HistoryMetadataSqlRow[] => {
    const rows = (
      cursor === undefined
        ? readTailRows.all(threadId, rowLimit)
        : readOlderRows.all(threadId, cursor, rowLimit)
    ) as HistoryMetadataSqlRow[];
    classifier.ensureClassification(rows);
    return rows;
  };

  if (query.conversationOnly) {
    const candidates = readRows(query.beforePosition, query.limit + 1);
    const rows = candidates.slice(0, query.limit);
    classifier.ensureSizes(rows);
    return {
      rows: rows.map((row) => classifier.metadata(row)),
      moreBeyondWindow: candidates.length > query.limit,
    };
  }

  const selection = selectRuntimePageRows({
    readRows,
    isTimelineGroup: (row) => classifier.classify(row) !== "item",
    classify: (row) => classifier.classify(row),
    ...(query.beforePosition !== undefined ? { beforePosition: query.beforePosition } : {}),
    limit: query.limit,
    ...(query.targetTimelineEntryCount !== undefined
      ? { targetTimelineEntryCount: query.targetTimelineEntryCount }
      : {}),
  });

  classifier.ensureSizes(selection.rows);
  return {
    rows: selection.rows.map((row) => classifier.metadata(row)),
    moreBeyondWindow: selection.hasMore,
  };
}

/**
 * Phase 2: fetch exactly the packed item ids (chunk-bounded `IN (...)`),
 * materialize with appended stream tails, and restore the requested key order.
 * Missing ids (removed between phase 1 and phase 2) are skipped, never
 * fabricated.
 */
export function dbReadThreadHistoryPhase2(
  threadId: string,
  itemIds: readonly string[],
  options: {
    readonly compactDetails?: boolean;
    readonly preserveExternalizedImageStubs?: boolean;
  } = {},
): HistoryRuntimeItem[] {
  if (itemIds.length === 0) return [];
  const sqlite = getSqlite();
  return readRuntimeSnapshot(sqlite, () => {
    const inlineImageOptions =
      options.preserveExternalizedImageStubs !== undefined
        ? { preserveExternalizedImageStubs: options.preserveExternalizedImageStubs }
        : {};
    const byId = new Map<string, HistoryMaterializedSqlRow & { details_deferred?: number }>();
    for (const chunk of chunkValues(itemIds, HISTORY_ITEM_FETCH_BATCH)) {
      const rows = sqlite
        .prepare(
          `SELECT item_id, type, state, payload, ${
            options.compactDetails
              ? `CASE WHEN type = 'command_execution' AND state = 'completed' THEN NULL ELSE streams END AS streams,
            CASE WHEN type = 'command_execution' AND state = 'completed' AND (
              COALESCE(streams, '{}') NOT IN ('{}','null') OR
              EXISTS(SELECT 1 FROM thread_runtime_item_stream_heads h WHERE h.thread_id = thread_runtime_items.thread_id AND h.item_id = thread_runtime_items.item_id AND h.head_chars > 0) OR
              EXISTS(SELECT 1 FROM thread_runtime_item_stream_chunks c WHERE c.thread_id = thread_runtime_items.thread_id AND c.item_id = thread_runtime_items.item_id AND c.chars > 0)
            ) THEN 1 ELSE 0 END AS details_deferred,`
              : "streams,"
          }
            parent_item_id
         FROM thread_runtime_items
         WHERE thread_id = ? AND item_id IN (${placeholders(chunk.length)})`,
        )
        .all(threadId, ...chunk) as HistoryMaterializedSqlRow[];
      for (const row of rows) byId.set(row.item_id, row);
    }
    const ordered = itemIds.flatMap((itemId) => {
      const row = byId.get(itemId);
      return row ? [row] : [];
    });
    if (!options.compactDetails) {
      return mapRuntimeItemRows(sqlite, threadId, ordered, inlineImageOptions).map(
        projectSavedCrossagentRoute,
      );
    }
    const deferred = ordered.filter((row) => hasDeferredHistoryStreams(row.type, row.state));
    const ordinary = ordered.filter((row) => !hasDeferredHistoryStreams(row.type, row.state));
    const items = new Map(
      [
        ...mapRuntimeItemRows(sqlite, threadId, ordinary, inlineImageOptions),
        ...mapRuntimeItemRows(sqlite, threadId, deferred, {
          includeStreams: false,
          ...inlineImageOptions,
        }),
      ].map((item) => [item.id, item]),
    );
    return ordered.map((row) => ({
      ...projectSavedCrossagentRoute(items.get(row.item_id)!),
      ...(row.details_deferred ? { detailsDeferred: true as const } : {}),
    }));
  });
}

/** Exact escaped size of one runtime item's streams-head values. */
export interface HistoryStreamHeadEscapedSizes {
  /** Exact escaped content bytes of the head values (`JSON.stringify` charge). */
  readonly wireBytes: number;
  /** Sound lower bound of `2 × serialized.length` for the same values. */
  readonly decodeBytes: number;
}

/**
 * Indexed heads use authoritative escaped byte and UTF-16-unit counters.
 * Metadata-absent seeds retain the legacy JSON1 probe: `json_each` walks valid
 * seed JSON, `json_quote` measures escaped bytes, and code-point counts give
 * a sound decoded-size lower bound. Only numeric sums return to JS; no head,
 * block or payload text is loaded to decide a pre-fetch refusal.
 *
 * The caller adds these values to the tail lower bound only for non-elided
 * rows. Elision assembly can trim both components, so an elided row requires
 * exact phase-2 measurement instead.
 */
export function dbMeasureHistoryStreamHeadEscaped(
  threadId: string,
  itemId: string,
): HistoryStreamHeadEscapedSizes {
  return measureRuntimeStreamHeadEscaped(getSqlite(), threadId, itemId);
}
