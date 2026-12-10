import type { ReactNode } from "react";
import type { AgentStatus, Project, ProjectLocation, Thread } from "@/shared/contracts";
import { ComposerActionDocks } from "@/renderer/components/mobileComposer/ComposerActionDocks";
import { ComposerInfoChips } from "@/renderer/components/mobileComposer/ComposerInfoChips";
import { ThreadChangesBubble } from "../ThreadChangesBubble";
import type { ThreadContextUsageSummary } from "../threadContextUsage";
import type { ThreadErrorDockState } from "../threadErrorState";
import type { ThreadGoalDockState } from "../threadGoalState";
import type { ThreadTodoDockState } from "../threadTodoState";

export function ThreadComposerCompactDocks({
  thread,
  agentStatus,
  effectiveAgentStatus,
  project,
  projectLocation,
  hasContextUsage,
  contextSummary,
  todoDockState,
  goalDockState,
  errorDockStates,
  onGoalDockDismiss,
  onDismissError,
  onTodoDockRetire,
  onSubmitInput,
  onOpenProjectRelativePath,
  composerNotices,
  onRestoreComposerFocus,
  awaitingWorktree,
  branchName,
}: {
  thread: Thread;
  agentStatus: AgentStatus | undefined;
  effectiveAgentStatus: AgentStatus | undefined;
  project: Project | undefined;
  projectLocation: ProjectLocation;
  hasContextUsage: boolean;
  contextSummary: ThreadContextUsageSummary;
  todoDockState: ThreadTodoDockState | null;
  goalDockState: ThreadGoalDockState | null;
  errorDockStates: ThreadErrorDockState[];
  onGoalDockDismiss: () => void;
  onDismissError: (sourceItemId: string) => void;
  onTodoDockRetire?: (() => void) | undefined;
  onSubmitInput?: ((prompt: string) => Promise<void>) | undefined;
  onOpenProjectRelativePath?: ((path: string, lineNumber?: number) => void) | undefined;
  composerNotices: ReactNode;
  onRestoreComposerFocus: () => void;
  awaitingWorktree: boolean;
  branchName: string | undefined;
}) {
  return (
    <>
      <ComposerActionDocks
        thread={thread}
        agentStatus={agentStatus}
        notice={composerNotices}
        onRestoreComposerFocus={onRestoreComposerFocus}
        onSubmitInput={onSubmitInput}
        {...(onOpenProjectRelativePath
          ? {
              onOpenPlanFile: (path: string) => onOpenProjectRelativePath?.(path),
            }
          : {})}
      />
      <ComposerInfoChips
        threadId={thread.id}
        agentStatus={effectiveAgentStatus}
        project={project}
        projectLocation={projectLocation}
        contextSummary={hasContextUsage ? contextSummary : null}
        todoDockState={todoDockState}
        goalDockState={goalDockState}
        errorDockStates={errorDockStates}
        onGoalDockDismiss={onGoalDockDismiss}
        onDismissError={onDismissError}
        {...(onTodoDockRetire ? { onTodoDockRetire } : {})}
        hidden={false}
        leading={
          awaitingWorktree ? null : (
            <ThreadChangesBubble
              compact
              projectId={thread.projectId}
              {...(thread.worktreePath ? { worktreePath: thread.worktreePath } : {})}
              {...(branchName ? { worktreeName: branchName } : {})}
            />
          )
        }
        usageThread={thread}
      />
    </>
  );
}
