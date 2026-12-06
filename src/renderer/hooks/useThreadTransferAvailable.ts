import type { Thread } from "@/shared/contracts";
import { transferCandidateMembers } from "@/renderer/actions/threadTransferActions";
import { useProjectGroup } from "@/renderer/state/projectGroups/useProjectGroups";

/**
 * Whether "Move to another machine" applies to a thread. It tracks the thread's
 * logical project: the entry appears once another machine's member joins the
 * group and leaves when the last one does, and the group subscription keeps it
 * current while a menu showing it is open. Only chat (GUI) threads move.
 */
export function useThreadTransferAvailable(thread: Thread): boolean {
  const projectGroup = useProjectGroup(thread.projectId);
  return (
    thread.presentationMode === "gui" &&
    transferCandidateMembers(thread, projectGroup?.members ?? []).length > 0
  );
}
