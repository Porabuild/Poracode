import { create } from "zustand";

interface MoveThreadRequest {
  readonly threadId: string;
  readonly withChanges: boolean;
}

/** The thread whose move to a worktree is being confirmed, repository by repository. */
export const useMoveThreadDialogStore = create<{ request: MoveThreadRequest | null }>(() => ({
  request: null,
}));

export function closeMoveThreadDialog(): void {
  useMoveThreadDialogStore.setState({ request: null });
}
