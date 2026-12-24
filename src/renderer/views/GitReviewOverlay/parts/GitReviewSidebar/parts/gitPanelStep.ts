export type GitPanelStep = "commit" | "sync" | "push" | "push-pr" | "pull-request" | "create-pr";

export interface GitPanelStepInput {
  hasAnyChanges: boolean;
  hasRemote: boolean;
  hasTracking: boolean;
  ahead: number;
  behind: number;
  /** Commits the branch has beyond its source branch. */
  commitsAhead: number;
  /** A pull request can be opened from this branch and none is active. */
  prEligible: boolean;
  hasActivePr: boolean;
}

/**
 * The single next step the Git panel's footer offers. Everything else stays
 * reachable from the branch row, the pull request row, or the step's own menu.
 */
export function resolveGitPanelStep(input: GitPanelStepInput): GitPanelStep | null {
  const { hasTracking, ahead, behind, commitsAhead, prEligible } = input;
  if (input.hasAnyChanges) return "commit";
  if (!input.hasRemote) return null;
  if (hasTracking && ahead > 0 && behind > 0) return "sync";
  if (ahead > 0 || (!hasTracking && commitsAhead > 0)) {
    return prEligible && commitsAhead > 0 ? "push-pr" : "push";
  }
  if (input.hasActivePr) return "pull-request";
  if (prEligible && hasTracking && commitsAhead > 0) return "create-pr";
  return behind > 0 ? "sync" : null;
}
