import type { RemoteThreadCommand } from "@/shared/contracts";

/**
 * Metadata-only thread commands. These mutate the persisted thread row and,
 * for done/archive, end the thread's supervisor session; they never touch
 * worktrees or launch providers.
 */
export type ThreadMetadataCommand = Extract<
  RemoteThreadCommand,
  {
    kind:
      | "rename"
      | "acknowledge"
      | "set-done"
      | "set-starred"
      | "set-group"
      | "clear-group"
      | "archive"
      | "unarchive";
  }
>;

/**
 * True when a metadata command owns a host lifecycle effect: marking a thread
 * done (not un-done) and archiving both end its run, so the durable apply must
 * close the supervisor session rather than assuming a renderer will.
 */
export function threadMetadataClosesSession(command: ThreadMetadataCommand): boolean {
  return (command.kind === "set-done" && command.done) || command.kind === "archive";
}

export interface ThreadEditBatch {
  threadId: string;
  commands: readonly (
    | ThreadMetadataCommand
    | Extract<RemoteThreadCommand, { kind: "set-workspace" }>
  )[];
  expectedGroupId?: string;
  ungroupAll: boolean;
  now: string;
}
