import type { Project, ProjectLocation } from "@/shared/contracts";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { useThreadRepositories } from "@/renderer/hooks/useThreadRepositories";
import { CompactGitReviewOverlay } from "./CompactGitReviewOverlay";
import { DesktopGitReview } from "./DesktopGitReview";
import { MultiRepositoryGitOverlay } from "./parts/repositories/MultiRepositoryGitOverlay";

export interface GitReviewOverlayProps {
  project: Project;
  locationOverride?: ProjectLocation;
  statusKey?: string;
  worktreeBranch?: string | undefined;
  worktreePath?: string | undefined;
  onMergeAndRemove?: (() => void) | undefined;
  onClose: () => void;
  threadId?: string | undefined;
}

export function GitReviewOverlay(props: GitReviewOverlayProps) {
  const compactLayout = useCompactLayout();
  return compactLayout ? (
    <CompactGitReviewOverlay {...props} />
  ) : (
    <DesktopGitReviewOverlay {...props} />
  );
}

function DesktopGitReviewOverlay(props: GitReviewOverlayProps) {
  const threadRepositories = useThreadRepositories(props.project.id, props.worktreePath);
  if (threadRepositories.isMulti) {
    return <MultiRepositoryGitOverlay {...props} repositories={threadRepositories.repositories} />;
  }
  return <DesktopGitReview {...props} repositoryLookup={threadRepositories} />;
}
