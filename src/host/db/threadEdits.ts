import type { ThreadEditBatch } from "@/host/remote/server/threadMetadataCommands";
import { threadSchema, type Thread, type RemoteThreadCommand } from "@/shared/contracts/thread";
import { z } from "zod";
import { writeCatalog } from "./catalogIntents";

type Metadata = Extract<
  RemoteThreadCommand,
  { kind: "rename" | "set-done" | "set-starred" | "archive" | "unarchive" | "acknowledge" }
>;
type Group = {
  kind: "group";
  threadId: string;
  expectedGroupId?: string;
  groupId?: string;
  groupName?: string;
  revision: string;
};
type Checkout = {
  threadId: string;
  projectId: string;
  worktreePath: string;
  worktreeBranch?: string;
};

function edit({
  threadId,
  ...change
}: Metadata | Group | (Checkout & { kind: "assign-worktree" | "rename-branch" })) {
  return { threadId, changes: [change], now: new Date().toISOString() };
}

export function dbEditThread(command: Metadata | Group) {
  return writeCatalog("catalog_thread_edit", edit(command), z.literal(true).nullable(), Boolean);
}

/** Session administration returns the exact projection from the edit transaction. */
export function dbUpdateThreadMetadata(
  command: Metadata,
  expectedOwner: string,
  transfer?: Pick<Thread, "updatedAt" | "sessionRef">,
) {
  return writeCatalog(
    "catalog_thread_edit",
    {
      ...edit(command),
      expectedOwner,
      ...(transfer
        ? { transfer: { updatedAt: transfer.updatedAt, sessionRef: transfer.sessionRef ?? null } }
        : {}),
    },
    threadSchema.nullable(),
    Boolean,
  );
}

export function dbArchiveThreads(threadIds: readonly string[]) {
  const requested = new Set(threadIds);
  return writeCatalog(
    "catalog_archive_threads",
    { threadIds, now: new Date().toISOString() },
    z
      .array(z.string())
      .refine((ids) => new Set(ids).size === ids.length && ids.every((id) => requested.has(id))),
    (ids) => ids.length > 0,
  );
}

export function dbAssignMainThreadWorktree(
  input: Checkout,
  kind: "assign-worktree" | "rename-branch" = "assign-worktree",
) {
  return writeCatalog(
    "catalog_thread_edit",
    edit({ ...input, kind }),
    z.literal(true).nullable(),
    Boolean,
    undefined,
    (error) =>
      console.warn("[db] thread worktree assignment committed but notification failed:", error),
  );
}

/** Apply one app-controls action atomically, including any sibling clear. */
export async function dbCommitThreadEdits(batch: ThreadEditBatch, revision?: string) {
  const { threadId, commands, expectedGroupId, ungroupAll, now } = batch;
  const siblings = commands.filter((command) => command.threadId !== threadId);
  if (siblings.some((command) => command.kind !== "set-group" || command.groupId))
    throw new Error("Invalid sibling edit.");
  const changes = commands
    .filter((command) => command.threadId === threadId)
    .map(({ threadId: _id, ...change }) => {
      switch (change.kind) {
        case "set-workspace":
          return { kind: "workspace", workspaceId: change.workspaceId };
        case "clear-group":
        case "set-group":
          return {
            kind: "group",
            revision,
            expectedGroupId,
            all: ungroupAll,
            expectedSiblings: siblings.map((row) => row.threadId),
            ...(change.kind === "set-group"
              ? { groupId: change.groupId, groupName: change.groupName }
              : {}),
          };
        default:
          return change;
      }
    });
  const applied = await writeCatalog(
    "catalog_thread_edit",
    { threadId, changes, now },
    z.literal(true).nullable(),
    Boolean,
  );
  if (!applied)
    throw new Error("The thread was removed or its group changed. Refresh before editing.");
}
