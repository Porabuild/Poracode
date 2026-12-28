import { z } from "zod";
import { stripUnrecognizedThreadConfigMode } from "../contracts/config";
import { threadSchema, type Thread } from "../contracts/thread";
import { RemoteClientError } from "./clientErrors";
import { parseResponse } from "./clientParse";
import {
  CATALOG_HOST_DECODE_MAX_BYTES,
  CATALOG_HOST_WIRE_MAX_BYTES,
  CATALOG_PAGE_MAX_LIMIT,
  CATALOG_PROJECT_PAGE_DEFAULT_LIMIT,
  CATALOG_READS_CAPABILITY,
  CATALOG_THREAD_PAGE_DEFAULT_LIMIT,
  catalogMembershipResponseSchema,
  decodeCatalogInventoryCursor,
  decodeCatalogProjectPaintCursor,
  decodeCatalogThreadPaintCursor,
  type CatalogMembershipRequest,
  type CatalogMembershipResponse,
  type CatalogPaintOrder,
  type CatalogReadMode,
} from "./catalogReadContract";
import {
  boundedShellSnapshotSchema,
  boundedThreadListPageSchema,
  catalogProjectListPageSchema,
  type CatalogProjectListPage,
} from "./catalogReadSchemas";
import {
  boundedRuntimeItemsPageSchema,
  boundedThreadSnapshotSchema,
  type CachedThreadHistory,
} from "./historyReadSchemas";
import {
  HISTORY_COMPLETED_TURNS_DEFAULT_LIMIT,
  HISTORY_ITEMS_DEFAULT_LIMIT,
  decodeCompletedTurnCursor,
  historyTurnPageSchema,
  type HistoryTurnPage,
} from "./historyReadContract";
import {
  remoteProjectSchema,
  remoteRuntimeItemsPageSchema,
  remoteShellSnapshotSchema,
  remoteThreadListPageSchema,
  remoteThreadSnapshotSchema,
  remoteTimelineEntryCountSchema,
  type RemoteProject,
  type RemoteRuntimeItemsPage,
  type RemoteShellSnapshot,
  type RemoteThreadListPage,
  type RemoteThreadSnapshot,
} from "./protocol";

/**
 * B4 bounded-read client protocol (`reads=bounded-v1`).
 *
 * This module owns the client half of the frozen wire surface described in
 * `tmp/v2-production/b4-contract-host-integration.md` §1: capability echoes,
 * page/turn cursors, byte-budget labels, negotiation decisions and the typed
 * protocol errors. The API mixins stay thin request builders against it.
 *
 * Negotiation rules (ratified §6):
 *
 * - the ABSENT `reads` echo on a first response is the ONLY downgrade signal
 *   (genuine older host);
 * - an unknown/malformed echo, a missing bounded field, a missing declared
 *   route, or a cursor that does not match the requested mode/order is a
 *   protocol error, never an automatic bulk downgrade;
 * - once a bounded page has been observed, a continuation that omits the echo
 *   is a violation.
 *
 * Byte accounting (labels, not estimates): `maxBytes` is the UTF-8 byte length
 * of the serialized response body; `maxDecodeBytes` is `2 × serialized.length`
 * (UTF-16 code units × 2) — the client engine's raw frame charge. Neither is a
 * parsed-object, structured-clone, heap or RSS bound.
 */
export const REMOTE_BOUNDED_READS_CAPABILITY = CATALOG_READS_CAPABILITY;

/** Default wire budget: UTF-8 bytes of the serialized response body. */
export const REMOTE_BOUNDED_READ_DEFAULT_MAX_WIRE_BYTES = CATALOG_HOST_WIRE_MAX_BYTES;

/** Default decode budget: `2 × serialized.length` (UTF-16 code units × 2). */
export const REMOTE_BOUNDED_READ_DEFAULT_MAX_DECODE_BYTES = CATALOG_HOST_DECODE_MAX_BYTES;

/** Exact accounting label of the wire budget (`read_item_too_large` body). */
export const REMOTE_BOUNDED_READ_WIRE_BUDGET_LABEL = "utf8-serialized" as const;

/** Exact accounting label of the decode budget (`read_item_too_large` body). */
export const REMOTE_BOUNDED_READ_DECODE_BUDGET_LABEL = "utf16-code-units-x2" as const;

export const REMOTE_BOUNDED_READ_PROTOCOL_ERROR_CODE = "bounded_read_protocol_error";
export const REMOTE_INVALID_READS_REQUEST_CODE = "invalid_reads_request";
export const REMOTE_THREAD_CONVERSATION_READS_UNSUPPORTED_CODE =
  "thread_conversation_reads_unsupported";

export function isThreadConversationReadsUnsupported(error: unknown): boolean {
  return (
    error instanceof RemoteClientError &&
    error.code === REMOTE_THREAD_CONVERSATION_READS_UNSUPPORTED_CODE
  );
}

export const REMOTE_BOUNDED_THREAD_DEFAULT_LIMIT = CATALOG_THREAD_PAGE_DEFAULT_LIMIT;
export const REMOTE_BOUNDED_PROJECT_DEFAULT_LIMIT = CATALOG_PROJECT_PAGE_DEFAULT_LIMIT;
export const REMOTE_BOUNDED_HISTORY_ITEMS_DEFAULT_LIMIT = HISTORY_ITEMS_DEFAULT_LIMIT;
export const REMOTE_BOUNDED_TURNS_DEFAULT_LIMIT = HISTORY_COMPLETED_TURNS_DEFAULT_LIMIT;
export const REMOTE_BOUNDED_MAX_LIMIT = CATALOG_PAGE_MAX_LIMIT;

export type RemoteBoundedReadViolation =
  | "reads_echo_mismatch"
  | "reads_echo_absent_after_negotiation"
  | "bounded_response_invalid"
  | "cursor_mismatch"
  | "route_unavailable"
  | "membership_response_invalid";

export class RemoteBoundedReadProtocolError extends RemoteClientError {
  readonly violation: RemoteBoundedReadViolation;

  constructor(violation: RemoteBoundedReadViolation, message: string, options?: ErrorOptions) {
    super(message, 500, REMOTE_BOUNDED_READ_PROTOCOL_ERROR_CODE, options);
    this.violation = violation;
    this.name = "RemoteBoundedReadProtocolError";
  }
}

export function isRemoteBoundedReadProtocolError(
  error: unknown,
): error is RemoteBoundedReadProtocolError {
  return (
    error instanceof RemoteBoundedReadProtocolError ||
    (error instanceof RemoteClientError && error.code === REMOTE_BOUNDED_READ_PROTOCOL_ERROR_CODE)
  );
}

export function boundedReadProtocolError(
  violation: RemoteBoundedReadViolation,
  message: string,
  cause?: unknown,
): RemoteBoundedReadProtocolError {
  return new RemoteBoundedReadProtocolError(
    violation,
    message,
    cause !== undefined ? { cause } : undefined,
  );
}

export function invalidReadsRequest(
  message: string,
  code: string = REMOTE_INVALID_READS_REQUEST_CODE,
): RemoteClientError {
  return new RemoteClientError(message, 400, code);
}

/** A bounded page proves the host echoed `reads=bounded-v1` on this route. */
export interface RemoteBoundedReadsProof {
  readonly reads: typeof CATALOG_READS_CAPABILITY;
}

export type RemoteBoundedReadFirst<TBounded extends RemoteBoundedReadsProof, TLegacy> =
  | { readonly negotiation: "bounded"; readonly page: TBounded }
  | { readonly negotiation: "legacy"; readonly page: TLegacy };

/** Wire/decode budgets; labels are exact accounting, never memory estimates. */
export interface RemoteBoundedReadByteBudget {
  /** UTF-8 bytes of the serialized response body (`maxBytes`). */
  readonly maxBytes?: number;
  /** `2 × serialized.length`, UTF-16 code units × 2 (`maxDecodeBytes`); never heap bytes. */
  readonly maxDecodeBytes?: number;
}

export type RemoteBoundedShellSnapshotPage = z.infer<typeof boundedShellSnapshotSchema>;
export type RemoteBoundedThreadListPage = z.infer<typeof boundedThreadListPageSchema>;
export type RemoteBoundedProjectListPage = CatalogProjectListPage;
export type RemoteBoundedThreadHistoryPage = z.infer<typeof boundedThreadSnapshotSchema>;
export type RemoteBoundedHistoryItemsPage = z.infer<typeof boundedRuntimeItemsPageSchema>;
export type RemoteBoundedTurnsPage = HistoryTurnPage;

export type RemoteBoundedShellSnapshotResult = RemoteBoundedReadFirst<
  RemoteBoundedShellSnapshotPage,
  RemoteShellSnapshot
>;
export type RemoteBoundedThreadListResult = RemoteBoundedReadFirst<
  RemoteBoundedThreadListPage,
  RemoteThreadListPage
>;
export type RemoteBoundedThreadHistoryResult = RemoteBoundedReadFirst<
  RemoteBoundedThreadHistoryPage,
  RemoteThreadSnapshot
>;
export type RemoteBoundedHistoryItemsResult = RemoteBoundedReadFirst<
  RemoteBoundedHistoryItemsPage,
  RemoteRuntimeItemsPage
>;

export interface RemoteBoundedShellSnapshotOptions extends RemoteBoundedReadByteBudget {
  readonly order?: CatalogPaintOrder;
  readonly threadLimit?: number;
  readonly projectLimit?: number;
  readonly summaries?: boolean;
  readonly signal?: AbortSignal;
}

export type RemoteBoundedThreadPageOptions = RemoteBoundedReadByteBudget & {
  readonly inventoryIds?: boolean;
  readonly mode?: CatalogReadMode;
  readonly order?: CatalogPaintOrder;
  readonly limit?: number;
  readonly summaries?: boolean;
  readonly signal?: AbortSignal;
} & (
    | { readonly cursor: string; readonly after: RemoteBoundedReadsProof }
    | { readonly cursor?: undefined; readonly after?: RemoteBoundedReadsProof }
  );

export interface RemoteBoundedProjectPageOptions extends RemoteBoundedReadByteBudget {
  readonly mode?: CatalogReadMode;
  readonly projectLimit?: number;
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}

export interface RemoteBoundedThreadHistoryOptions extends RemoteBoundedReadByteBudget {
  /** Opt in to durable validation; the cached payload stays private until the host confirms it. */
  readonly historyCache?: true | CachedThreadHistory;
  /**
   * Requires the host's advertised historyDetails v1 capability. Also asks the
   * host to defer completed file-change bodies (`deferBodies`), so a reader that
   * sets it must load a `detailsDeferred` row through the item-detail route.
   */
  readonly compactDetails?: boolean;
  readonly completedTurnsLimit?: number;
  readonly targetTimelineEntryCount?: number;
  readonly omitScrollback?: boolean;
  /** B1: declare `notices=v1` (only with a real notice UI installed). */
  readonly noticesCapable?: boolean;
  readonly signal?: AbortSignal;
}

type BoundedPositionCursor =
  | {
      readonly beforePosition: number;
      readonly after: RemoteBoundedReadsProof;
      readonly requireBounded?: never;
    }
  | { readonly beforePosition: number; readonly requireBounded: true; readonly after?: never }
  | {
      readonly beforePosition?: undefined;
      readonly after?: RemoteBoundedReadsProof;
      readonly requireBounded?: never;
    };

export type RemoteBoundedHistoryItemsInput = RemoteBoundedReadByteBudget & {
  readonly compactDetails?: boolean;
  readonly threadId: string;
  readonly limit?: number;
  readonly targetTimelineEntryCount?: number;
  /** B1: declare `notices=v1` (only with a real notice UI installed). */
  readonly noticesCapable?: boolean;
  readonly signal?: AbortSignal;
} & BoundedPositionCursor;

export type RemoteBoundedConversationItemsInput = RemoteBoundedReadByteBudget & {
  readonly threadId: string;
  readonly limit?: number;
  readonly noticesCapable?: boolean;
  readonly signal?: AbortSignal;
} & BoundedPositionCursor;

export interface RemoteBoundedTurnsInput extends RemoteBoundedReadByteBudget {
  readonly threadId: string;
  readonly cursor?: string;
  readonly limit?: number;
  /** B1: declare `notices=v1` (only with a real notice UI installed). */
  readonly noticesCapable?: boolean;
  readonly signal?: AbortSignal;
}

interface ReadsEcho {
  readonly present: boolean;
  readonly value: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapRecordField(
  raw: unknown,
  key: string,
  transform: (value: unknown) => unknown,
): unknown {
  if (!isRecord(raw) || !Object.prototype.hasOwnProperty.call(raw, key)) return raw;
  const next = transform(raw[key]);
  return next === raw[key] ? raw : { ...raw, [key]: next };
}

function readsEchoOf(body: unknown): ReadsEcho {
  if (!isRecord(body) || !Object.prototype.hasOwnProperty.call(body, "reads")) {
    return { present: false, value: undefined };
  }
  return { present: true, value: body.reads };
}

const boundedThreadListEnvelopeSchema = boundedThreadListPageSchema.extend({
  threads: z.array(z.unknown()),
});
const legacyThreadListEnvelopeSchema = remoteThreadListPageSchema.extend({
  threads: z.array(z.unknown()),
});
const boundedShellSnapshotEnvelopeSchema = boundedShellSnapshotSchema.extend({
  threads: z.array(z.unknown()),
  projects: z.array(z.unknown()),
});
const legacyShellSnapshotEnvelopeSchema = remoteShellSnapshotSchema.extend({
  threads: z.array(z.unknown()),
  projects: z.array(z.unknown()),
});
const boundedProjectListEnvelopeSchema = catalogProjectListPageSchema.extend({
  projects: z.array(z.unknown()),
});

function formatZodFailureSummary(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "schema validation failed";
  const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
  return `${path}${issue.message}`;
}

function normalizeInboundThreadRecord(raw: unknown): unknown {
  return mapRecordField(raw, "config", stripUnrecognizedThreadConfigMode);
}

function normalizeInboundProjectRecord(raw: unknown): unknown {
  return mapRecordField(raw, "lastDraftConfig", stripUnrecognizedThreadConfigMode);
}

export function normalizeInboundThreadSnapshotBody(body: unknown): unknown {
  return mapRecordField(body, "thread", normalizeInboundThreadRecord);
}

export function normalizeInboundHistoryResumeBody(body: unknown): unknown {
  if (!isRecord(body)) return body;
  if (body.kind === "snapshot") {
    return mapRecordField(body, "snapshot", normalizeInboundThreadSnapshotBody);
  }
  if (body.kind === "events") {
    return mapRecordField(body, "thread", normalizeInboundThreadRecord);
  }
  return body;
}

export function normalizeInboundProjectCommandBody(body: unknown): unknown {
  if (!isRecord(body)) return body;
  let current: unknown = mapRecordField(body, "project", normalizeInboundProjectRecord);
  current = mapRecordField(current, "projects", (projects) => {
    if (!Array.isArray(projects)) return projects;
    let changed = false;
    const mapped = projects.map((project) => {
      const next = normalizeInboundProjectRecord(project);
      if (next !== project) changed = true;
      return next;
    });
    return changed ? mapped : projects;
  });
  return current;
}

function parseCatalogRows<T>(
  rawRows: readonly unknown[],
  schema: z.ZodType<T>,
  normalize: (raw: unknown) => unknown,
  kind: "thread" | "project",
  what: string,
): T[] {
  const rows: T[] = [];
  let skipped = 0;
  let firstId = "unknown";
  let firstReason = "";
  for (const raw of rawRows) {
    const parsed = schema.safeParse(normalize(raw));
    if (parsed.success) {
      rows.push(parsed.data);
      continue;
    }
    if (skipped === 0) {
      firstId = isRecord(raw) && typeof raw.id === "string" ? raw.id : "unknown";
      firstReason = formatZodFailureSummary(parsed.error);
    }
    skipped += 1;
  }
  if (skipped > 0) {
    const plural = skipped === 1 ? "" : "s";
    console.warn(
      `[remote] Skipped ${skipped} incompatible ${kind} row${plural} in ${what} (first: ${firstId}: ${firstReason})`,
    );
  }
  return rows;
}

function parseThreadRows(rawRows: readonly unknown[], what: string): Thread[] {
  return parseCatalogRows(rawRows, threadSchema, normalizeInboundThreadRecord, "thread", what);
}

function parseProjectRows(rawRows: readonly unknown[], what: string): RemoteProject[] {
  return parseCatalogRows(
    rawRows,
    remoteProjectSchema,
    normalizeInboundProjectRecord,
    "project",
    what,
  );
}

/**
 * Strict bounded parse: the echo must be present and exactly `bounded-v1`, and
 * the response must satisfy the route's strict bounded schema. Any deviation is
 * a protocol error (negative cases are never treated as a downgrade).
 */
export function parseStrictBoundedRead<TBounded>(
  body: unknown,
  schema: z.ZodType<TBounded>,
  what: string,
): TBounded {
  const echo = readsEchoOf(body);
  if (!echo.present) {
    throw boundedReadProtocolError(
      "reads_echo_absent_after_negotiation",
      `The host omitted the bounded reads echo on a ${what} response after negotiation.`,
    );
  }
  if (echo.value !== REMOTE_BOUNDED_READS_CAPABILITY) {
    throw boundedReadProtocolError(
      "reads_echo_mismatch",
      `The host echoed an unknown reads capability ("${String(echo.value)}") on a ${what} response.`,
    );
  }
  const result = schema.safeParse(body);
  if (!result.success) {
    throw boundedReadProtocolError(
      "bounded_response_invalid",
      `The host echoed ${REMOTE_BOUNDED_READS_CAPABILITY} but sent an invalid ${what} response (${formatZodFailureSummary(result.error)}).`,
      result.error,
    );
  }
  return result.data;
}

/**
 * First negotiation: only an ABSENT echo means a genuine older host. A present
 * echo that is unknown or malformed is a protocol error.
 */
export function parseFirstBoundedRead<TBounded extends RemoteBoundedReadsProof, TLegacy>(
  body: unknown,
  boundedSchema: z.ZodType<TBounded>,
  legacySchema: z.ZodType<TLegacy>,
  what: string,
): RemoteBoundedReadFirst<TBounded, TLegacy> {
  if (!readsEchoOf(body).present) {
    return { negotiation: "legacy", page: parseResponse(legacySchema, body, what) };
  }
  return { negotiation: "bounded", page: parseStrictBoundedRead(body, boundedSchema, what) };
}

/** Request preflight: a cursor can only match the mode/order it was minted for. */
export function assertRemoteBoundedThreadCursor(
  cursor: string,
  mode: CatalogReadMode,
  order: CatalogPaintOrder,
): void {
  try {
    if (mode === "inventory") {
      decodeCatalogInventoryCursor(cursor, "thread");
      return;
    }
    if (decodeCatalogThreadPaintCursor(cursor).order !== order) {
      throw new Error("paint cursor order mismatch");
    }
  } catch (cause) {
    throw boundedReadProtocolError(
      "cursor_mismatch",
      `The thread-list cursor does not match mode=${mode} order=${order}; restart the bounded walk.`,
      cause,
    );
  }
}

/** Request preflight for the project route. */
export function assertRemoteBoundedProjectCursor(cursor: string, mode: CatalogReadMode): void {
  try {
    if (mode === "inventory") {
      decodeCatalogInventoryCursor(cursor, "project");
      return;
    }
    decodeCatalogProjectPaintCursor(cursor);
  } catch (cause) {
    throw boundedReadProtocolError(
      "cursor_mismatch",
      `The project-list cursor does not match mode=${mode}; restart the bounded walk.`,
      cause,
    );
  }
}

/** Request/response preflight for the `ct1.` completed-turn cursor. */
export function assertRemoteBoundedCompletedTurnCursor(cursor: string): void {
  try {
    decodeCompletedTurnCursor(cursor);
  } catch (cause) {
    throw boundedReadProtocolError(
      "cursor_mismatch",
      "The completed-turn cursor is not a recognized ct1. cursor; restart the bounded walk.",
      cause,
    );
  }
}

function assertThreadInventoryFrontier(
  page: {
    readonly inventoryIds?: readonly string[] | undefined;
    readonly nextCursor: string | null;
    readonly inventoryFrontier?: string | undefined;
  },
  rawThreadCount: number,
  mode: CatalogReadMode,
  cursorProvided: boolean,
): void {
  if (mode !== "inventory" || cursorProvided) return;
  const itemCount = page.inventoryIds !== undefined ? page.inventoryIds.length : rawThreadCount;
  if (itemCount > 0 && page.inventoryFrontier === undefined) {
    throw boundedReadProtocolError(
      "bounded_response_invalid",
      "The first bounded thread inventory page omitted its inventoryFrontier.",
    );
  }
  if (page.nextCursor !== null && page.inventoryFrontier !== undefined) {
    const decoded = decodeCatalogInventoryCursor(page.nextCursor, "thread");
    if (decoded.frontier !== page.inventoryFrontier) {
      throw boundedReadProtocolError(
        "bounded_response_invalid",
        "The bounded thread inventory cursor frontier disagrees with inventoryFrontier.",
      );
    }
  }
}

function assertProjectInventoryFrontier(
  page: {
    readonly projectsNextCursor: string | null;
    readonly inventoryFrontier?: string | undefined;
  },
  rawProjectCount: number,
  mode: CatalogReadMode,
  cursorProvided: boolean,
): void {
  if (mode !== "inventory" || cursorProvided) return;
  if (rawProjectCount > 0 && page.inventoryFrontier === undefined) {
    throw boundedReadProtocolError(
      "bounded_response_invalid",
      "The first bounded project inventory page omitted its inventoryFrontier.",
    );
  }
  if (page.projectsNextCursor !== null && page.inventoryFrontier !== undefined) {
    const decoded = decodeCatalogInventoryCursor(page.projectsNextCursor, "project");
    if (decoded.frontier !== page.inventoryFrontier) {
      throw boundedReadProtocolError(
        "bounded_response_invalid",
        "The bounded project inventory cursor frontier disagrees with inventoryFrontier.",
      );
    }
  }
}

function assertCompletedTurnsCursor(cursor: string | null): void {
  if (cursor !== null) assertRemoteBoundedCompletedTurnCursor(cursor);
}

export function parseLegacyShellSnapshot(body: unknown): RemoteShellSnapshot {
  const envelope = parseResponse(legacyShellSnapshotEnvelopeSchema, body, "snapshot");
  return {
    ...envelope,
    projects: parseProjectRows(envelope.projects, "snapshot"),
    threads: parseThreadRows(envelope.threads, "snapshot"),
  };
}

export function parseLegacyThreadListPage(body: unknown): RemoteThreadListPage {
  const envelope = parseResponse(legacyThreadListEnvelopeSchema, body, "thread list page");
  return {
    ...envelope,
    threads: parseThreadRows(envelope.threads, "thread list page"),
  };
}

export function parseBoundedShellSnapshot(body: unknown): RemoteBoundedShellSnapshotResult {
  const outcome = parseFirstBoundedRead(
    body,
    boundedShellSnapshotEnvelopeSchema,
    legacyShellSnapshotEnvelopeSchema,
    "shell snapshot",
  );
  const projects = parseProjectRows(outcome.page.projects, "shell snapshot");
  const threads = parseThreadRows(outcome.page.threads, "shell snapshot");
  if (outcome.negotiation === "bounded") {
    return {
      negotiation: "bounded",
      page: { ...outcome.page, projects, threads },
    };
  }
  return {
    negotiation: "legacy",
    page: { ...outcome.page, projects, threads },
  };
}

export function parseBoundedThreadListPage(
  body: unknown,
  context: {
    readonly inventoryIds?: boolean;
    readonly mode: CatalogReadMode;
    readonly order: CatalogPaintOrder;
    readonly cursorProvided: boolean;
    readonly strict: boolean;
  },
): RemoteBoundedThreadListResult {
  const outcome = context.strict
    ? {
        negotiation: "bounded" as const,
        page: parseStrictBoundedRead(body, boundedThreadListEnvelopeSchema, "thread list page"),
      }
    : parseFirstBoundedRead(
        body,
        boundedThreadListEnvelopeSchema,
        legacyThreadListEnvelopeSchema,
        "thread list page",
      );
  const rawThreadCount = outcome.page.threads.length;
  if (outcome.negotiation === "bounded") {
    const ids = outcome.page.inventoryIds;
    if (
      ids &&
      (!context.inventoryIds ||
        context.mode !== "inventory" ||
        rawThreadCount !== 0 ||
        new Set(ids).size !== ids.length)
    ) {
      throw boundedReadProtocolError("bounded_response_invalid", "Invalid inventory id page.");
    }
    if (outcome.page.nextCursor !== null) {
      assertRemoteBoundedThreadCursor(outcome.page.nextCursor, context.mode, context.order);
    }
    assertThreadInventoryFrontier(
      outcome.page,
      rawThreadCount,
      context.mode,
      context.cursorProvided,
    );
    return {
      negotiation: "bounded",
      page: { ...outcome.page, threads: parseThreadRows(outcome.page.threads, "thread list page") },
    };
  }
  return {
    negotiation: "legacy",
    page: { ...outcome.page, threads: parseThreadRows(outcome.page.threads, "thread list page") },
  };
}

export function parseBoundedProjectListPage(
  body: unknown,
  context: { readonly mode: CatalogReadMode; readonly cursorProvided: boolean },
): RemoteBoundedProjectListPage {
  const envelope = parseStrictBoundedRead(
    body,
    boundedProjectListEnvelopeSchema,
    "project list page",
  );
  const rawProjectCount = envelope.projects.length;
  if (envelope.projectsNextCursor !== null) {
    assertRemoteBoundedProjectCursor(envelope.projectsNextCursor, context.mode);
  }
  assertProjectInventoryFrontier(envelope, rawProjectCount, context.mode, context.cursorProvided);
  return { ...envelope, projects: parseProjectRows(envelope.projects, "project list page") };
}

export function parseBoundedThreadHistoryPage(body: unknown): RemoteBoundedThreadHistoryResult {
  const outcome = parseFirstBoundedRead(
    normalizeInboundThreadSnapshotBody(body),
    boundedThreadSnapshotSchema,
    remoteThreadSnapshotSchema,
    "thread history",
  );
  if (outcome.negotiation === "bounded") {
    assertCompletedTurnsCursor(outcome.page.completedTurnsNextCursor);
  }
  return outcome;
}

export function parseBoundedHistoryItemsPage(
  body: unknown,
  strict: boolean,
): RemoteBoundedHistoryItemsResult {
  return strict
    ? {
        negotiation: "bounded",
        page: parseStrictBoundedRead(
          body,
          boundedRuntimeItemsPageSchema,
          "thread history items page",
        ),
      }
    : parseFirstBoundedRead(
        body,
        boundedRuntimeItemsPageSchema,
        remoteRuntimeItemsPageSchema,
        "thread history items page",
      );
}

export function parseBoundedTurnsPage(body: unknown): RemoteBoundedTurnsPage {
  const page = parseStrictBoundedRead(body, historyTurnPageSchema, "completed turns page");
  assertCompletedTurnsCursor(page.completedTurnsNextCursor);
  return page;
}

function assertMembershipSubset(
  returned: readonly string[],
  requested: readonly string[] | undefined,
  field: string,
): void {
  const requestedSet = new Set(requested ?? []);
  const seen = new Set<string>();
  for (const id of returned) {
    if (!requestedSet.has(id) || seen.has(id)) {
      throw boundedReadProtocolError(
        "membership_response_invalid",
        `The catalog membership answer returned ${field} ids that were not requested once.`,
      );
    }
    seen.add(id);
  }
}

export function parseBoundedMembershipResponse(
  body: unknown,
  request: CatalogMembershipRequest,
): CatalogMembershipResponse {
  const result = catalogMembershipResponseSchema.safeParse(body);
  if (!result.success) {
    throw boundedReadProtocolError(
      "bounded_response_invalid",
      "The catalog membership answer is missing required fields.",
      result.error,
    );
  }
  assertMembershipSubset(result.data.existingThreadIds, request.threadIds, "existingThreadIds");
  assertMembershipSubset(result.data.existingProjectIds, request.projectIds, "existingProjectIds");
  return result.data;
}

function boundedBudgetValue(declared: number | undefined, fallback: number, label: string): number {
  if (declared === undefined) return fallback;
  if (!Number.isSafeInteger(declared) || declared < 1) {
    throw invalidReadsRequest(`${label} must be a positive integer byte budget.`);
  }
  return declared;
}

/** Appends the two hard-budget params with honest default labels. */
export function appendRemoteBoundedReadBudget(
  search: URLSearchParams,
  budget: RemoteBoundedReadByteBudget,
): void {
  search.set(
    "maxBytes",
    String(
      boundedBudgetValue(budget.maxBytes, REMOTE_BOUNDED_READ_DEFAULT_MAX_WIRE_BYTES, "maxBytes"),
    ),
  );
  search.set(
    "maxDecodeBytes",
    String(
      boundedBudgetValue(
        budget.maxDecodeBytes,
        REMOTE_BOUNDED_READ_DEFAULT_MAX_DECODE_BYTES,
        "maxDecodeBytes",
      ),
    ),
  );
}

export function boundedReadLimit(
  value: number | undefined,
  fallback: number,
  maximum: number,
  label: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw invalidReadsRequest(`${label} must be an integer between 1 and ${maximum}.`);
  }
  return value;
}

export function boundedTimelineEntryCount(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = remoteTimelineEntryCountSchema.safeParse(value);
  if (!parsed.success) {
    throw invalidReadsRequest("targetTimelineEntryCount must be an integer between 1 and 100.");
  }
  return parsed.data;
}

/**
 * Maps a definite host refusal on a declared bounded route to the matching
 * protocol error; every other failure is returned unchanged.
 */
export function mapBoundedReadRouteError(
  error: unknown,
  context: { readonly what: string; readonly declaredOnly: boolean },
): unknown {
  if (error instanceof RemoteClientError) {
    if (error.status === 400 && error.code === "invalid_reads_capability") {
      return boundedReadProtocolError(
        "route_unavailable",
        `The host does not serve the bounded ${context.what} route.`,
        error,
      );
    }
    if (
      error.status === 400 &&
      (error.code === "invalid_thread_cursor" || error.code === "invalid_project_cursor")
    ) {
      return boundedReadProtocolError(
        "cursor_mismatch",
        `The host rejected the bounded ${context.what} cursor; restart the bounded walk.`,
        error,
      );
    }
    if (context.declaredOnly && error.status === 404) {
      return boundedReadProtocolError(
        "route_unavailable",
        `The host predates the bounded ${context.what} route.`,
        error,
      );
    }
  }
  return error;
}

export async function performRemoteBoundedRead<T>(input: {
  readonly what: string;
  readonly declaredOnly: boolean;
  readonly send: () => Promise<unknown>;
  readonly parse: (body: unknown) => T;
}): Promise<T> {
  let body: unknown;
  try {
    body = await input.send();
  } catch (error) {
    throw mapBoundedReadRouteError(error, input);
  }
  return input.parse(body);
}
