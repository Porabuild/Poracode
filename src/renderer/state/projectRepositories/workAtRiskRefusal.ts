import { toast } from "@heroui/react";
import { errorDetail } from "@/shared/messages";
import { RemoteClientError } from "@/shared/remote/clientErrors";
import {
  useWorktreeDeleteStore,
  type WorktreeDeleteDialogState,
} from "@/renderer/state/worktreeDeleteStore";

/** The host found work that nobody has agreed to lose, so it removed nothing. */
export function isWorkAtRiskRefusal(error: unknown): boolean {
  return (
    error instanceof RemoteClientError &&
    error.status === 409 &&
    error.code === "repository_work_at_risk"
  );
}

/** Asks again with what is at risk now. A question already on screen is not replaced. */
export function askAfterRefusal(
  dialog: NonNullable<WorktreeDeleteDialogState>,
  error: unknown,
): void {
  const { dialog: open, setDialog } = useWorktreeDeleteStore.getState();
  if (open) toast.danger(errorDetail(error));
  else setDialog(dialog);
}
