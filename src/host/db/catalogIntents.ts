import { z } from "zod";
import type { ProjectDraftConfig } from "@/shared/contracts";
import type { CatalogReorderPlacement } from "@/shared/catalogOrder";
import { getAsyncDatabaseWrites } from "./asyncWrites";
import { notifyProjectThreadDataChanged } from "./projectThreadChanges";
import { UnconfirmedDatabaseWrite } from "./unconfirmedDatabaseWrite";

/** Fires exactly once after a confirmed mutation, before any observer can throw. */
export type CatalogIntentCommittedSignal = () => void;

const common = [
  z.strictObject({ status: z.literal("applied"), changed: z.int().positive() }),
  z.strictObject({ status: z.literal("noop") }),
  z.strictObject({ status: z.literal("project_missing") }),
] as const;
const projectReceipt = z.discriminatedUnion("status", [
  ...common,
  z.strictObject({ status: z.literal("target_missing") }),
]);
const threadReceipt = z.discriminatedUnion("status", [
  ...common,
  z.strictObject({ status: z.literal("block_duplicate") }),
  z.strictObject({ status: z.literal("anchor_mismatch") }),
  z.strictObject({ status: z.literal("thread_missing"), threadIds: z.array(z.string()).min(1) }),
  z.strictObject({ status: z.literal("project_mismatch"), threadIds: z.array(z.string()).min(1) }),
]);

export type DbProjectReorderOutcome = z.infer<typeof projectReceipt>;
export type DbThreadReorderOutcome = z.infer<typeof threadReceipt>;

export async function writeCatalog<T>(
  op: string,
  intent: Record<string, unknown>,
  schema: z.ZodType<T>,
  committed: (outcome: T) => boolean,
  onCommitted?: CatalogIntentCommittedSignal,
  onObserverError?: (error: unknown) => void,
): Promise<T> {
  const data = await requestCatalogWrite(op, intent, schema);
  if (committed(data)) {
    onCommitted?.();
    try {
      notifyProjectThreadDataChanged();
    } catch (error) {
      if (!onObserverError) throw error;
      onObserverError(error);
    }
  }
  return data;
}

export async function requestCatalogWrite<T>(
  op: string,
  intent: Record<string, unknown>,
  schema: z.ZodType<T>,
): Promise<T> {
  const writer = getAsyncDatabaseWrites();
  if (!writer) throw new Error("Native host unavailable for catalog edit.");
  const result = await writer.executeOp(op, intent, (cause) => new UnconfirmedDatabaseWrite(cause));
  const receipt = schema.safeParse(result);
  if (!receipt.success) throw new UnconfirmedDatabaseWrite(receipt.error);
  try {
    if (writer !== getAsyncDatabaseWrites()) throw new Error("Catalog profile changed.");
  } catch (error) {
    throw new UnconfirmedDatabaseWrite(error);
  }
  return receipt.data;
}

function apply<T extends boolean | DbProjectReorderOutcome | DbThreadReorderOutcome>(
  intent: Record<string, unknown>,
  schema: z.ZodType<T>,
  onCommitted?: CatalogIntentCommittedSignal,
): Promise<T> {
  return writeCatalog(
    "catalog_intent_v2",
    intent,
    schema,
    (outcome) => (typeof outcome === "boolean" ? outcome : outcome.status === "applied"),
    onCommitted,
  );
}

/** Settle PR merges without changing catalog order, status or ownership. */
export function dbSetThreadsDone(threadIds: readonly string[], doneAt: string): Promise<number> {
  if (!threadIds.length) return Promise.resolve(0);
  return writeCatalog(
    "set_threads_done",
    { threadIds, doneAt },
    z.int().nonnegative().max(threadIds.length),
    (count) => count > 0,
  );
}

export function dbTouchThreadUpdatedAt(threadId: string, updatedAt: string): Promise<boolean> {
  return writeCatalog(
    "touch_thread_updated_at",
    { threadId, updatedAt },
    z.boolean(),
    (changed) => changed,
  );
}

export async function dbSetThreadGroup(
  threadId: string,
  groupId: string,
  groupName: string,
): Promise<void> {
  await writeCatalog("set_thread_group", { threadId, groupId, groupName }, z.null(), () => true);
}

export function dbReorderProjectRelative(
  input: {
    readonly projectId: string;
    readonly targetProjectId: string;
    readonly placement: CatalogReorderPlacement;
  },
  onCommitted?: CatalogIntentCommittedSignal,
): Promise<DbProjectReorderOutcome> {
  return apply({ ...input, kind: "reorder-project" }, projectReceipt, onCommitted);
}

export function dbReorderThreadBlockRelative(
  input: {
    readonly projectId: string;
    readonly anchorThreadId: string;
    readonly threadIds: readonly string[];
    readonly targetThreadId: string;
    readonly placement: CatalogReorderPlacement;
    readonly scope?: "project" | "catalog";
  },
  onCommitted?: CatalogIntentCommittedSignal,
): Promise<DbThreadReorderOutcome> {
  return apply({ ...input, kind: "reorder-threads" }, threadReceipt, onCommitted);
}

export function dbSetProjectWorkspace(
  projectId: string,
  workspaceId: string | null,
  onCommitted?: CatalogIntentCommittedSignal,
): Promise<boolean> {
  return apply({ kind: "project-workspace", projectId, workspaceId }, z.boolean(), onCommitted);
}

export function dbSetThreadWorkspace(
  threadId: string,
  workspaceId: string | null,
  onCommitted?: CatalogIntentCommittedSignal,
): Promise<boolean> {
  return apply({ kind: "thread-workspace", threadId, workspaceId }, z.boolean(), onCommitted);
}

export function dbSetProjectLastDraftConfig(
  projectId: string,
  lastDraftConfig: ProjectDraftConfig | null,
  onCommitted?: CatalogIntentCommittedSignal,
): Promise<boolean> {
  return apply({ kind: "project-draft", projectId, lastDraftConfig }, z.boolean(), onCommitted);
}
