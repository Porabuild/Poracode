import { useThreadRepositories } from "@/renderer/hooks/useThreadRepositories";
import { MultiRepositoryGitPanel } from "./repositories/MultiRepositoryGitPanel";
import { RepositoryGitPanel, type GitPanelProps } from "./RepositoryGitPanel";

/** The Git panel of a thread or project, in the dock and on phones. */
export function GitReviewPanel(props: GitPanelProps) {
  const threadRepositories = useThreadRepositories(props.project.id, props.worktreePath);
  if (threadRepositories.isMulti) {
    return <MultiRepositoryGitPanel {...props} repositories={threadRepositories.repositories} />;
  }
  return <RepositoryGitPanel {...props} repositoryLookup={threadRepositories} />;
}
