import type { StartThreadPayload } from "@/shared/contracts";
import { buildWorktreeLocation } from "@/shared/worktree";
import { projectIdentityKey } from "@/shared/projectIdentity";
import { WorkspaceLaunchUnavailableError } from "@/shared/threadWorkspaceRefusal";
import { z } from "zod";
import { threadSchema } from "@/shared/contracts/thread";
import { projectSchema } from "@/shared/contracts/project";
import {
  parseSavedWorkspaceDirectories,
  workspaceGrantRevisionSchema,
} from "@/shared/workspaceDirectorySelection";
import { ownerSchema } from "../db/threadWorkspaceGrants";
import { bindNativeStorage } from "../db/nativeStorage";
import type { WorkspaceLaunchSelection } from "../supervisor/WorkspaceLaunchBridge";

const authoritySchema = z.strictObject({
  owner: ownerSchema,
  revision: workspaceGrantRevisionSchema,
  initialized: z.boolean(),
  unresolved: z.boolean(),
  directories: z.string(),
  thread: threadSchema,
  project: projectSchema,
});

/** Read committed host intent only. Never adopt a replica or a launch's optional extra fields. */
export async function readWorkspaceLaunchSelection(
  payload: StartThreadPayload,
): Promise<WorkspaceLaunchSelection | undefined> {
  try {
    return await readCommittedWorkspaceLaunchSelection(payload);
  } catch (cause) {
    if (cause instanceof WorkspaceLaunchUnavailableError) throw cause;
    throw new WorkspaceLaunchUnavailableError(
      "Saved workspace launch authorization is invalid.",
      cause,
    );
  }
}

async function readCommittedWorkspaceLaunchSelection(
  payload: StartThreadPayload,
): Promise<WorkspaceLaunchSelection | undefined> {
  if (!payload.threadId) return undefined; // A fresh supervisor-allocated id has no saved grants.
  const current = authoritySchema.parse(
    await bindNativeStorage().request("read_workspace_launch", { id: payload.threadId }),
  );
  const { thread, project } = current;
  if (thread.id !== payload.threadId || project.id !== thread.projectId)
    throw new WorkspaceLaunchUnavailableError("Workspace launch owner no longer exists.");
  const additionalDirectories = parseSavedWorkspaceDirectories(current.directories);
  if (
    (!current.initialized && additionalDirectories.length > 0) ||
    (current.initialized && current.revision === 0)
  )
    throw new WorkspaceLaunchUnavailableError("Invalid workspace grant owner metadata.");
  if (current.unresolved) {
    throw new WorkspaceLaunchUnavailableError(
      "Workspace launch requires reconciliation of the unresolved grant operation.",
    );
  }
  const hasScope = current.initialized;
  // Unscoped launches may have been queued with the original cwd while the
  // owning host was moving this thread to a worktree.
  if (!hasScope && !thread?.worktreePath) return undefined;
  const primary = thread.worktreePath
    ? buildWorktreeLocation(project.location, thread.worktreePath)
    : project.location;
  const locationKey = (location: typeof primary) =>
    projectIdentityKey({ location }, { caseInsensitivePosix: false });
  if (locationKey(primary) !== locationKey(payload.projectLocation)) {
    throw new WorkspaceLaunchUnavailableError("The saved thread checkout changed before launch.");
  }
  if (!hasScope) return undefined;
  if (
    thread.agentKind !== payload.agentKind ||
    thread.agentInstanceId !== payload.agentInstanceId ||
    thread.presentationMode !== payload.presentationMode ||
    JSON.stringify(thread.config.executionEnvironment ?? null) !==
      JSON.stringify(payload.config.executionEnvironment ?? null)
  ) {
    throw new WorkspaceLaunchUnavailableError(
      "Workspace launch does not match the committed thread owner.",
    );
  }
  return {
    owner: current.owner,
    scope: {
      primaryLocation: primary,
      additionalDirectories,
      revision: current.revision,
    },
  };
}
