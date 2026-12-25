import { create } from "zustand";
import type { WorktreeAtRisk } from "./projectRepositories/worktreeRemoval";

export type WorktreeDeleteDialogState =
  | {
      kind: "single-thread";
      threadId: string;
      projectId?: string;
      // Set only when deleting this thread also removes the worktree directory,
      // so the confirmation never promises a removal that will not happen.
      worktreePath?: string;
      worktreeBranch?: string;
      anchorPosition: { x: number; y: number };
      returnFocusElement?: HTMLElement;
    }
  | {
      /** A worktree with several repositories, whose unpushed work is listed first. */
      kind: "worktree";
      projectId: string;
      worktreePath: string;
      worktreeBranch: string;
      threadIds: string[];
      /** The host refused because of such work, whatever this client knows. */
      hasWorkAtRisk?: true;
    }
  | {
      /** Several threads whose worktrees hold work that would be lost. */
      kind: "threads";
      threadIds: string[];
      worktrees: readonly WorktreeAtRisk[];
      /** All of their folders stay, also those of worktrees that are not listed. */
      keepsAll?: true;
    }
  | {
      kind: "branch-unmerged";
      projectId: string;
      worktreeBranch: string;
      error: string;
    }
  | null;

interface WorktreeDeleteStore {
  dialog: WorktreeDeleteDialogState;
  setDialog: (dialog: WorktreeDeleteDialogState) => void;
  closeDialog: () => void;
}

export const useWorktreeDeleteStore = create<WorktreeDeleteStore>()((set) => ({
  dialog: null,
  setDialog: (dialog) => set({ dialog }),
  closeDialog: () => set({ dialog: null }),
}));
