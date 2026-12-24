import { isDraftPaneId } from "@/shared/paneId";
import { useAppStore } from "./appStore";
import { useComposerUiStore } from "./composerUiStore";
import { useSharedSettings } from "./sharedSettingsStore";

/** Where a picked browser element is delivered for a given thread. */
export type PickDestination = "terminal" | "composer";

/**
 * Reads the live, rendered presentation + collapsed state of a thread's
 * composer (published by `ThreadComposerSection`), falling back to the stored
 * thread when no composer is mounted. Drafts have no PTY, so they never route
 * to the terminal.
 */
export function resolveTerminalRouting(threadId: string): { isCli: boolean; collapsed: boolean } {
  if (isDraftPaneId(threadId)) return { isCli: false, collapsed: false };
  const ui = useComposerUiStore.getState().byThread[threadId];
  if (ui) return { isCli: ui.presentation === "terminal", collapsed: ui.collapsed };
  const thread = useAppStore.getState().threads.find((t) => t.id === threadId);
  return { isCli: (thread?.presentationMode ?? "terminal") === "terminal", collapsed: false };
}

/**
 * Resolves where a pick, or a canvas prompt, should go for a single thread. GUI threads only have a
 * composer. For CLI threads the `cliPickerTarget` setting decides, except that a
 * collapsed composer always routes to the terminal under "ask" (the attachment
 * bar is hidden, so there is nowhere visible for it to land).
 */
export function resolvePickDestination(threadId: string): PickDestination | "ask" {
  const { isCli, collapsed } = resolveTerminalRouting(threadId);
  if (!isCli) return "composer";
  const target = useSharedSettings.getState().cliPickerTarget;
  if (target === "terminal") return "terminal";
  if (target === "composer") return "composer";
  return collapsed ? "terminal" : "ask";
}
