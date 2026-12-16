import type { Thread } from "@/shared/contracts";
import type { ThreadEditBatch, ThreadMetadataCommand } from "./threadMetadataCommands";
import { clearThreadGroupFields } from "@/shared/threadGroups";

/** Independent renderer projection for tool and supervisor fixtures. */
export function projectEditsForTest(write: (id: string, mutate: (row: Thread) => Thread) => void) {
  return async ({ threadId, commands, now }: ThreadEditBatch) => {
    for (const command of commands)
      if (command.threadId !== threadId) write(command.threadId, clearThreadGroupFields);
    write(threadId, (initial) =>
      commands.reduce((thread, command) => {
        if (command.threadId !== threadId) return thread;
        if (command.kind === "set-workspace") {
          const { workspaceId: _previous, ...rest } = thread;
          return {
            ...rest,
            ...(command.workspaceId ? { workspaceId: command.workspaceId } : {}),
            updatedAt: now,
          };
        }
        if (command.kind === "set-group" && !command.groupId) return clearThreadGroupFields(thread);
        return applyThreadMetadataCommand(thread, command, now);
      }, initial),
    );
  };
}

export function applyThreadMetadataCommand(
  thread: Thread,
  command: ThreadMetadataCommand,
  now = new Date().toISOString(),
): Thread {
  switch (command.kind) {
    case "rename":
      return { ...thread, title: command.title };
    case "acknowledge":
      // Acknowledging only clears a finished thread's completion marker.
      return thread.status === "finished" ? { ...thread, status: "idle" } : thread;
    case "set-done":
      return command.done
        ? { ...thread, done: true, doneAt: now, starred: false }
        : { ...thread, done: false, doneAt: undefined };
    case "set-starred":
      return { ...thread, starred: command.starred };
    case "set-group":
      return { ...thread, groupId: command.groupId, groupName: command.groupName };
    case "clear-group": {
      const { groupId: _groupId, groupName: _groupName, ...ungrouped } = thread;
      return ungrouped;
    }
    case "archive":
      return { ...thread, archived: true, archivedAt: now, updatedAt: now };
    case "unarchive":
      return { ...thread, archived: false, archivedAt: undefined, updatedAt: now };
  }
}
