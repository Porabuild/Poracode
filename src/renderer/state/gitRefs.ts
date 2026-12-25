import type { ProjectLocation } from "@/shared/contracts";
import { readBridge } from "@/renderer/bridge";
import { useGitStore } from "@/renderer/state/gitStore";

/** Re-reads branches and worktrees so the menus and the sidebar see a change. */
export async function refreshGitRefs(
  projectId: string,
  projectLocation: ProjectLocation,
): Promise<void> {
  const bridge = readBridge();
  try {
    const [branches, { worktrees }] = await Promise.all([
      bridge.gitListBranches({ projectLocation, includeRemote: true }),
      bridge.gitListWorktrees({ projectLocation }),
    ]);
    const store = useGitStore.getState();
    store.setBranches(projectId, branches);
    store.setWorktrees(projectId, worktrees);
  } catch {
    // The periodic git refresh converges the same data; a miss here is not an error.
  }
}
