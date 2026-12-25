import { create } from "zustand";
import type { RepositorySelection } from "@/shared/contracts";
import { useAppStore } from "@/renderer/state/appStore";

/** One try at making a worktree. Sending it again continues it instead of making another. */
export interface RepositoryLaunchAttempt {
  readonly operationKey: string;
  readonly branch: string;
  readonly selections: readonly RepositorySelection[];
  readonly withChanges: boolean;
}

interface RepositoryDraft {
  /** Absent until the user changes the default. */
  readonly selected?: readonly string[];
  /** Base branches chosen for this thread, by repository. */
  readonly bases: Readonly<Record<string, string>>;
  /** Why the last launch could not make its worktree. */
  readonly failure?: { readonly message: string; readonly threadId: string };
  /** Kept only while it is unknown whether the host finished it. */
  readonly attempt?: RepositoryLaunchAttempt;
}

const EMPTY: RepositoryDraft = { bases: {} };

/**
 * What the next thread of each project will use. Kept outside the composer, so
 * a launch that fails after the composer was replaced loses nothing.
 */
export const useRepositorySelectionStore = create<{ drafts: Record<string, RepositoryDraft> }>(
  () => ({ drafts: {} }),
);

export function repositoryDraft(
  drafts: Record<string, RepositoryDraft>,
  projectId: string,
): RepositoryDraft {
  return drafts[projectId] ?? EMPTY;
}

export function updateRepositoryDraft(projectId: string, patch: Partial<RepositoryDraft>): void {
  useRepositorySelectionStore.setState((state) => ({
    drafts: { ...state.drafts, [projectId]: { ...(state.drafts[projectId] ?? EMPTY), ...patch } },
  }));
}

export function dismissRepositoryFailure(projectId: string): void {
  useRepositorySelectionStore.setState((state) => {
    const { failure: _failure, ...draft } = state.drafts[projectId] ?? EMPTY;
    return { drafts: { ...state.drafts, [projectId]: draft } };
  });
}

/** Without `attempt` the host answered that nothing was left behind, so the next try is a new one. */
export function recordRepositoryFailure(
  projectId: string,
  failure: NonNullable<RepositoryDraft["failure"]>,
  attempt?: RepositoryLaunchAttempt,
): void {
  useRepositorySelectionStore.setState((state) => {
    const { attempt: _attempt, ...draft } = state.drafts[projectId] ?? EMPTY;
    return {
      drafts: {
        ...state.drafts,
        [projectId]: { ...draft, failure, ...(attempt ? { attempt } : {}) },
      },
    };
  });
}

/** Leaves a thread that never got its worktree for the draft that kept its prompt. */
export function returnToRepositoryDraft(projectId: string): void {
  const threadId = useRepositorySelectionStore.getState().drafts[projectId]?.failure?.threadId;
  const { view, openDraft } = useAppStore.getState();
  if (!threadId || view.kind !== "thread") return;
  if (view.panes.length === 1 && view.panes[0] === threadId) openDraft(projectId);
}

/** The thread started. The host now remembers its repositories for the next one. */
export function clearRepositoryDraft(projectId: string): void {
  useRepositorySelectionStore.setState((state) => {
    const { [projectId]: _draft, ...drafts } = state.drafts;
    return { drafts };
  });
}

export function sameLaunch(
  attempt: RepositoryLaunchAttempt,
  selections: readonly RepositorySelection[],
  withChanges: boolean,
): boolean {
  return (
    attempt.withChanges === withChanges &&
    JSON.stringify(attempt.selections) === JSON.stringify(selections)
  );
}

export function __resetRepositorySelectionForTest(): void {
  useRepositorySelectionStore.setState({ drafts: {} });
}
