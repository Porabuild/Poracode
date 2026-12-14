import { bindNativeStorage } from "./nativeStorage";
import { threadSchema } from "@/shared/contracts/thread";
/** Host-internal authority. Deliberately absent from database.ts/databaseRpc exports. */
import { z } from "zod";
import {
  parseSavedWorkspaceDirectories,
  workspaceDirectorySelectionSchema,
  workspaceGrantRevisionSchema,
} from "@/shared/workspaceDirectorySelection";
import {
  MAX_WORKSPACE_GRANT_OWNER_CHARS,
  MAX_WORKSPACE_GRANT_TOKEN_CHARS,
} from "./threadWorkspaceGrantsSchema";

export type WorkspaceGrantOperationState =
  | "pending"
  | "dispatched"
  | "committed"
  | "ambiguous"
  | "failed";
export interface WorkspaceGrantOperation {
  threadId: string;
  operationToken: string;
  expectedRevision: number;
  /** Exact database owner snapshot, not a caller-supplied primary path. */
  owner: string;
  candidate: z.infer<typeof workspaceDirectorySelectionSchema>;
  state: WorkspaceGrantOperationState;
}
export const tokenSchema = z
  .string()
  .min(1)
  .max(MAX_WORKSPACE_GRANT_TOKEN_CHARS)
  .regex(/^[A-Za-z0-9._:-]+$/);
export const ownerSchema = z.string().min(1).max(MAX_WORKSPACE_GRANT_OWNER_CHARS);

const savedSessionSchema = z.strictObject({
  owner: ownerSchema,
  revision: workspaceGrantRevisionSchema,
  initialized: z.boolean(),
  directories: z.string(),
  unsupported: z.boolean(),
  // Validate the shape without stripping unknown saved config keys. The
  // resume path must refuse future data before probing a provider.
  thread: z.custom<z.infer<typeof threadSchema>>((value) => threadSchema.safeParse(value).success),
});

/** Read session identity and the persisted selection under one native snapshot. */
export function bindSavedSession() {
  const storage = bindNativeStorage();
  return async (id: string) => {
    const snapshot = savedSessionSchema
      .nullable()
      .parse(await storage.request("read_saved_session", { id }));
    if (!snapshot) return null;
    const directories = parseSavedWorkspaceDirectories(snapshot.directories);
    if (
      snapshot.thread.id !== id ||
      (!snapshot.initialized && directories.length > 0) ||
      (snapshot.initialized && snapshot.revision === 0)
    )
      throw new Error("Invalid workspace grant owner metadata");
    return snapshot;
  };
}
