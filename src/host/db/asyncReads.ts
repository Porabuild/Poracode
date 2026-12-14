import { attachVerifiedInlineImageRefs } from "./runtimeInlineImages";
import { readImagePreviewSnapshot, scheduleImagePreview } from "../remote/server/imagePreview";
import { getAsyncDatabaseWrites } from "./asyncWrites";
import { decodeDatabaseReadFailure } from "./databaseReadErrors";
import type {
  DatabaseReadArguments,
  DatabaseReadOperation,
  DatabaseReadResult,
} from "./databaseReadOperations";
import {
  DatabaseReadUnavailableError,
  databaseReadFailureSchema,
  nativeVerifiedImagesSchema,
  nativePreviewRequestsSchema,
} from "./databaseReadProtocol";

/**
 * The narrow Rust-writer surface a read needs. The live writer child owns the
 * same database connection and serializes reads and writes, so a catalog read
 * served here never boots a second 53 MB Node read-worker process.
 */
export interface RustReadWriter {
  readonly isReady: boolean;
  executeOp<T>(op: string, params: Record<string, unknown>): Promise<T>;
}

interface RustReadRoute {
  readonly op: string;
  readonly params: (args: readonly unknown[]) => Record<string, unknown>;
  readonly decode?: (result: unknown, args: readonly unknown[]) => unknown;
}

const RUST_READ_FALLBACK_KEY = "$poracodeRustReadFallback";
const RUST_READ_CURSOR_ERROR_KEY = "$poracodeCursorError";

function rustReadFallbackReason(result: unknown): string | null {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return null;
  const reason = (result as Record<string, unknown>)[RUST_READ_FALLBACK_KEY];
  return typeof reason === "string" ? reason : null;
}

/**
 * The reader owns conversation-search cursor validation; a mismatched cursor
 * comes back as a marker so the typed error keeps its class contract.
 */
function decodeConversationSearchResult(result: unknown): unknown {
  if (typeof result === "object" && result !== null && !Array.isArray(result)) {
    const message = (result as Record<string, unknown>)[RUST_READ_CURSOR_ERROR_KEY];
    if (typeof message === "string") {
      const error = new Error(message);
      error.name = "ConversationSearchCursorError";
      throw error;
    }
  }
  return result;
}

function decodeRuntimeItem(result: unknown): unknown {
  if (
    result &&
    typeof result === "object" &&
    "$poracodeVerifiedImages" in result &&
    "payload" in result
  ) {
    const { $poracodeVerifiedImages, ...item } = result;
    const refs = nativeVerifiedImagesSchema.parse($poracodeVerifiedImages);
    attachVerifiedInlineImageRefs(
      item.payload,
      new Map(
        refs.map(({ width, height, ...ref }) => [
          JSON.stringify(ref.path),
          { ...ref, ...(width !== undefined && height !== undefined ? { width, height } : {}) },
        ]),
      ),
    );
    return item;
  }
  return result;
}

function queueNativePreviews(writer: RustReadWriter, envelope: unknown): unknown {
  if (
    !envelope ||
    typeof envelope !== "object" ||
    !("$poracodePreviewRequests" in envelope) ||
    !("result" in envelope)
  )
    return envelope;
  const requests = nativePreviewRequestsSchema.parse(envelope.$poracodePreviewRequests);
  for (const { key, threadId, itemId, bytes, path, hash } of requests) {
    scheduleImagePreview(key, bytes, async () => {
      if (!writer.isReady) return null;
      const source = await writer.executeOp<{ mime: string; data: string } | null>(
        "read_thread_runtime_item",
        {
          threadId,
          itemId,
          previewSource: { path, hash, bytes },
        },
      );
      return source ? { mime: source.mime, data: Buffer.from(source.data, "base64") } : null;
    });
  }
  return envelope.result;
}

function decodeNativeReadResult(result: unknown): unknown {
  if (result && typeof result === "object" && "$poracodeReadFailure" in result) {
    throw decodeDatabaseReadFailure(databaseReadFailureSchema.parse(result.$poracodeReadFailure));
  }
  return result;
}

/** A new managed database read must have a native implementation. */
export const RUST_READ_ROUTES: Record<DatabaseReadOperation, RustReadRoute> = {
  traySnapshot: { op: "read_tray_snapshot", params: () => ({}) },
  threadContext: { op: "read_thread_context", params: ([id, projectId]) => ({ id, projectId }) },
  worktreeThreads: { op: "read_worktree_threads", params: ([projectId]) => ({ projectId }) },
  thread: { op: "read_thread", params: ([id]) => ({ id }) },
  project: { op: "read_project", params: ([id]) => ({ id }) },
  historyRevision: { op: "read_history_revision", params: ([threadId]) => ({ threadId }) },
  wslDistros: { op: "read_wsl_distros", params: () => ({}) },
  catalogMembership: {
    op: "read_catalog_membership",
    params: ([request]) => request as Record<string, unknown>,
  },
  projects: { op: "read_projects", params: ([limit]) => (limit === undefined ? {} : { limit }) },
  experimentAuthority: {
    op: "read_experiment_authority",
    params: ([checkouts, threadId]) => ({ checkouts, threadId }),
  },
  notificationInfo: { op: "read_notification_info", params: ([id]) => ({ id }) },
  projectThreadIds: {
    op: "read_project_thread_ids",
    params: ([projectId, workingOnly]) => ({ projectId, workingOnly }),
  },
  projectByLocation: { op: "read_project_by_location", params: ([location]) => ({ location }) },
  locationRegistry: { op: "read_location_registry", params: ([kind]) => ({ kind }) },
  threads: { op: "read_threads", params: () => ({}) },
  threadsPage: { op: "read_threads_page", params: (args) => ({ query: args[0] }) },
  legacyThreadCatalog: {
    op: "read_legacy_thread_catalog",
    params: (args) => ({ query: args[0] }),
  },
  legacyShellCatalog: {
    op: "read_legacy_shell_catalog",
    params: (args) => ({ query: args[0] }),
    decode: decodeNativeReadResult,
  },
  catalogThreadPage: {
    op: "read_catalog_thread_page",
    params: (args) => ({
      projection: args[0],
      negotiation: args[1],
      ...(args[2] !== undefined ? { cursor: args[2] } : {}),
    }),
    decode: decodeNativeReadResult,
  },
  catalogProjectPage: {
    op: "read_catalog_project_page",
    params: (args) => ({
      negotiation: args[0],
      ...(args[1] !== undefined ? { cursor: args[1] } : {}),
    }),
    decode: decodeNativeReadResult,
  },
  catalogProjectPhase1: {
    op: "read_catalog_project_phase1",
    params: ([query]) => ({ query }),
    decode: decodeNativeReadResult,
  },
  catalogProjectSummaries: {
    op: "read_catalog_project_summaries",
    params: ([ids]) => ({ ids }),
  },
  catalogShell: {
    op: "read_catalog_shell",
    params: (args) => ({ projection: args[0], negotiation: args[1] }),
    decode: decodeNativeReadResult,
  },
  imageReference: {
    op: "read_image_reference",
    params: ([input]) => input as Record<string, unknown>,
  },
  historyDetail: {
    op: "read_history_detail",
    params: ([threadId, itemId, caps]) => ({ threadId, itemId, caps }),
    decode: decodeNativeReadResult,
  },
  historyResume: {
    op: "read_history_resume",
    params: ([threadId, limit, caps]) => ({ threadId, limit, caps }),
    decode: decodeNativeReadResult,
  },
  presentationSources: {
    op: "read_presentation_sources",
    params: ([threadId, itemIds, commands]) => ({ threadId, itemIds, commands }),
  },
  boundedSnapshot: {
    decode: decodeNativeReadResult,
    op: "read_bounded_snapshot",
    params: (args) => ({ threadId: args[0], input: args[1] }),
  },
  boundedItems: {
    decode: decodeNativeReadResult,
    op: "read_bounded_history_items",
    params: (args) => ({
      input: args[0],
      caps: args[1],
      ...(args[2] !== undefined ? { runtimeNotice: args[2] } : {}),
      compactDetails: args[3],
      ...(args[4] !== undefined ? { deferFileChangeBodies: args[4] } : {}),
      ...(args[5] !== undefined ? { threadTurnActive: args[5] } : {}),
    }),
  },
  completedTurnPage: {
    decode: decodeNativeReadResult,
    op: "read_completed_turn_page",
    params: (args) => ({ input: args[0] }),
  },
  state: {
    op: "read_state_keys",
    params: (args) => ({ keys: [args[0]] }),
    decode: (result, args) => {
      const key = args[0];
      if (typeof key !== "string") throw new Error("State reads require a string key.");
      if (typeof result !== "object" || result === null || Array.isArray(result)) {
        throw new Error("Database writer returned an invalid state read.");
      }
      const value = (result as Record<string, unknown>)[key];
      return typeof value === "string" ? value : null;
    },
  },
  runtimeCursor: { op: "read_thread_runtime_cursor", params: (args) => ({ threadId: args[0] }) },
  completedTurns: { op: "read_completed_turns", params: (args) => ({ threadId: args[0] }) },
  contextUsage: { op: "read_context_usage", params: (args) => ({ threadId: args[0] }) },
  tokenUsage: { op: "read_token_usage", params: (args) => ({ threadId: args[0] }) },
  promptIndex: {
    op: "read_prompt_index",
    params: (args) => ({
      threadId: args[0],
      ...(typeof args[1] === "number" ? { maxPrompts: args[1] } : {}),
    }),
  },
  openRequestItems: {
    op: "read_thread_open_request_items",
    params: (args) => ({ threadId: args[0] }),
  },
  runtimeItems: {
    op: "read_thread_runtime_items",
    params: (args) => ({ threadId: args[0] }),
  },
  runtimeItemsAfter: {
    op: "read_thread_runtime_items_after",
    params: (args) => ({ threadId: args[0], cursor: args[1] }),
  },
  runtimeItem: {
    op: "read_thread_runtime_item",
    decode: decodeRuntimeItem,
    params: (args) => ({
      threadId: args[0],
      itemId: args[1],
      ...(args[2] !== undefined ? { options: args[2] } : {}),
    }),
  },
  latestGoal: {
    op: "read_latest_thread_goal",
    params: (args) => ({ threadId: args[0] }),
  },
  conversationPage: {
    op: "read_thread_conversation_page",
    params: (args) => ({
      threadId: args[0],
      ...(typeof args[1] === "number" ? { beforePosition: args[1] } : {}),
      limit: args[2],
    }),
  },
  runtimePage: {
    op: "read_thread_runtime_page",
    params: (args) => ({
      threadId: args[0],
      ...(typeof args[1] === "number" ? { beforePosition: args[1] } : {}),
      limit: args[2],
      ...(typeof args[3] === "number" ? { targetTimelineEntryCount: args[3] } : {}),
    }),
  },
  runtimeSnapshot: {
    op: "read_committed_runtime_snapshot",
    decode: decodeNativeReadResult,
    params: (args) => ({ threadId: args[0], options: args[1] ?? {} }),
  },
  conversationSearch: {
    op: "read_conversation_search",
    params: (args) => ({ query: args[0] }),
    decode: decodeConversationSearchResult,
  },
  profileCoreStats: {
    op: "read_profile_core_stats",
    params: ([offset, todayIndex, windowDays, provider]) => ({
      offset,
      todayIndex,
      ...(windowDays !== undefined ? { windowDays } : {}),
      ...(provider !== undefined ? { provider } : {}),
    }),
  },
  profileTokenStats: {
    op: "read_profile_token_stats",
    params: ([offset, todayIndex, windowDays, provider, nowMs]) => ({
      offset,
      todayIndex,
      ...(windowDays !== undefined ? { windowDays } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(nowMs !== undefined ? { nowMs } : {}),
    }),
  },
};

export async function readThroughRustWriter<K extends DatabaseReadOperation>(
  writer: RustReadWriter,
  operation: K,
  args: DatabaseReadArguments<K>,
  imagePreviews = false,
  assertCurrent?: () => void,
): Promise<DatabaseReadResult<K>> {
  const route = RUST_READ_ROUTES[operation];
  const params = route.params(args);
  const withPreviews =
    imagePreviews &&
    (operation === "historyDetail" ||
      operation === "boundedSnapshot" ||
      operation === "boundedItems");
  if (withPreviews) {
    const threadId =
      operation === "boundedSnapshot" || operation === "historyDetail"
        ? (args[0] as string)
        : (args[0] as { threadId: string }).threadId;
    params.imagePreviews = readImagePreviewSnapshot(threadId);
  }
  const response = await writer.executeOp<unknown>(route.op, params);
  assertCurrent?.();
  const result = withPreviews ? queueNativePreviews(writer, response) : response;
  // Older writers may still request a worker. Never re-read the database
  // through a different owner. State keys are arbitrary user data.
  if (operation !== "state" && rustReadFallbackReason(result) !== null) {
    throw new DatabaseReadUnavailableError(
      "Native reader cannot serve this operation. Update the host.",
    );
  }
  return (route.decode ? route.decode(result, args) : result) as DatabaseReadResult<K>;
}

/** A managed read cannot outlive, replace or bypass the native profile owner. */
export async function readDatabaseAsync<K extends DatabaseReadOperation>(
  operation: K,
  args: DatabaseReadArguments<K>,
): Promise<DatabaseReadResult<K>> {
  const owner = getAsyncDatabaseWrites();
  if (!owner?.isReady)
    throw new DatabaseReadUnavailableError("Native database reader is unavailable.");
  return readThroughRustWriter(owner, operation, args, owner.imagePreviews, () => {
    if (!owner.isReady || getAsyncDatabaseWrites() !== owner)
      throw new DatabaseReadUnavailableError("The database owner changed during a read.");
  });
}
