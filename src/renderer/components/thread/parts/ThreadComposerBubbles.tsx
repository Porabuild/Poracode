import type { Thread } from "@/shared/contracts";
import { ComposerBubbleRow } from "../ComposerBubbleRow";
import { SideChatBubble } from "../SideChat/SideChatBubble";
import { ThreadChangesBubble } from "../ThreadChangesBubble";
import { ThreadBackgroundTasksBubble, ThreadDockBubbles } from "../ThreadDockBubbles";
import { ThreadImagesBubble } from "../ThreadImagesBubble";
import type { ThreadDocksSummary } from "../useThreadDocksSummary";

export function ThreadComposerBubbles({
  thread,
  branchName,
  showDockBubbles,
  docksSummary,
  hideInfoDocks,
  canShowRuntimeChrome,
  docksInComposer,
  awaitingWorktree,
}: {
  thread: Thread;
  branchName: string | undefined;
  showDockBubbles: boolean;
  docksSummary: ThreadDocksSummary;
  hideInfoDocks?: boolean | undefined;
  canShowRuntimeChrome: boolean;
  docksInComposer: boolean;
  awaitingWorktree: boolean;
}) {
  return (
    <ComposerBubbleRow threadId={thread.id}>
      <SideChatBubble threadId={thread.id} />
      {showDockBubbles ? <ThreadDockBubbles summary={docksSummary} threadId={thread.id} /> : null}
      {!hideInfoDocks && canShowRuntimeChrome && docksInComposer ? (
        <>
          {/* A hidden composer task dock keeps only its recovery bubble. */}
          <ThreadBackgroundTasksBubble threadId={thread.id} placement="composer" />
          <ThreadImagesBubble threadId={thread.id} />
        </>
      ) : null}
      {awaitingWorktree ? null : (
        <ThreadChangesBubble
          threadId={thread.id}
          projectId={thread.projectId}
          {...(thread.worktreePath ? { worktreePath: thread.worktreePath } : {})}
          {...(thread.worktreePath && branchName ? { worktreeName: branchName } : {})}
        />
      )}
    </ComposerBubbleRow>
  );
}
