import { startTransition } from "react";
import { Trans } from "@lingui/react/macro";
import type {
  PromptSegment,
  Thread,
  ThreadConfig,
  ThreadPresentationMode,
} from "@/shared/contracts";
import { resolveProjectLocation } from "@/shared/worktree";
import { toggleMarkThreadDone } from "@/renderer/actions/threadActions";
import {
  canOpenThreadWindow,
  openInMainWindowFromThread,
} from "@/renderer/actions/threadWindowActions";
import type { ProviderHandoffContext } from "@/renderer/actions/providerHandoff";
import { useAppStore } from "@/renderer/state/appStore";
import { useExperimentStore } from "@/renderer/state/experimentStore";
import { resolveHostFileAccess } from "@/renderer/state/hostFileAccess";
import { useProject, useThread } from "@/renderer/state/useThread";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import type { ContinueIntent } from "@/renderer/components/thread/ContinueInProviderDialog";
import { ThreadView } from "@/renderer/components/thread/ThreadView";
import { useIsDraggingPane, usePaneDropIndicatorState } from "@/renderer/dnd";
import { usePaneDragAndDrop } from "@/renderer/components/thread/PaneDragAndDrop";
import { useThreadAgentStatuses, useThreadPendingLaunch } from "@/renderer/hooks/uiSelectors";
import { useHostAgentStatuses } from "@/renderer/hooks/useHostAgentStatuses";

// Only actions may enter React Compiler's memo cache; the whole store would
// keep obsolete transcript snapshots alive for the lifetime of this pane.
const getAppActions = () => {
  const { applyRuntimeEvent, updateThreadRuntime, consumeThreadLaunch } = useAppStore.getState();
  return { applyRuntimeEvent, updateThreadRuntime, consumeThreadLaunch };
};

export function ThreadPane(props: {
  threadId: string;
  paneCount: number;
  chatOnly?: boolean;
  /** `window`: the pane is the whole content of a thread window. */
  surface?: "main" | "window";
  hidden?: boolean;
  paneAlign: "left" | "center" | "right";
  headerNeedsTrafficLightPad?: boolean;
  onClose: () => void;
  onContinueInProvider?: (
    sourceThread: Thread,
    targetKind: string,
    targetConfig: ThreadConfig,
    targetPresentationMode: ThreadPresentationMode,
    prompt: string,
    segments: PromptSegment[] | undefined,
    intent: ContinueIntent,
    handoffContext: ProviderHandoffContext,
  ) => void;
}) {
  const thread = useThread(props.threadId);
  const experiment = useExperimentStore((state) =>
    thread?.groupId ? state.experiments[thread.groupId] : undefined,
  );
  const project = useProject(thread?.projectId);
  const installedAgents = useThreadAgentStatuses({
    remoteServerId: thread?.remoteServerId,
    projectLocation: project?.location,
  });
  const hostAgentStatuses = useHostAgentStatuses(thread?.remoteServerId, project?.location);
  const agentStatus = hostAgentStatuses.find((status) => status.kind === thread?.agentKind);
  const compactLayout = useCompactLayout();
  const {
    prompt: pendingLaunchPrompt,
    segments: pendingLaunchSegments,
    userMessageItemId: pendingLaunchUserMessageItemId,
    providerSwitch: pendingLaunchProviderSwitch,
    mentionHandoff: pendingLaunchMentionHandoff,
    automaticPrompt: pendingLaunchAutomaticPrompt,
  } = useThreadPendingLaunch(props.threadId);
  const { applyRuntimeEvent, updateThreadRuntime, consumeThreadLaunch } = getAppActions();

  // Multi-pane headers keep their reorder target everywhere. A lone pane gets
  // one only where dragging it outside can physically detach it: main desktop
  // (not compact, not a detached window/side chat, not a kept-alive hidden
  // pane). Without the target the header stays a native window drag region.
  const singlePaneDrag =
    props.paneCount === 1 &&
    !compactLayout &&
    props.surface !== "window" &&
    props.chatOnly !== true &&
    props.hidden !== true &&
    canOpenThreadWindow();
  const handleRendered =
    (props.paneCount > 1 || singlePaneDrag) && !(experiment && !thread?.worktreePath);

  const { paneElementRef, dragHandleRef, secondaryDragHandleRef } = usePaneDragAndDrop({
    paneId: props.threadId,
    // The unavailable-worktree placeholder below renders no pane header, so it
    // has no drag target to attach.
    handleRendered,
    tearOffDisabled: props.hidden === true || props.chatOnly === true || props.surface === "window",
  });

  const isDragging = useIsDraggingPane(props.threadId);
  const dropIndicator = usePaneDropIndicatorState(props.threadId);
  // Import picked files on this client; explicit submission uploads to the owner.
  const { saveClipboardImage: _captureAdapter, ...fileAccess } = resolveHostFileAccess(thread);
  if (!thread) return null;
  if (!project) return null;
  if (experiment && !thread.worktreePath) {
    return (
      <div
        ref={paneElementRef}
        className="flex h-full min-w-0 flex-1 items-center justify-center px-6 text-center text-sm text-foreground-muted"
      >
        <Trans>The experiment candidate worktree is unavailable.</Trans>
      </div>
    );
  }
  const projectLocation = resolveProjectLocation(project.location, thread.worktreePath);
  return (
    <ThreadView
      thread={thread}
      projectName={project.name}
      agentStatus={agentStatus}
      isWsl={project.location.kind === "wsl"}
      {...(props.chatOnly ? { chatOnly: true } : {})}
      {...(props.surface === "window" ? { surface: "window" as const } : { showCloseButton: true })}
      {...(props.surface === "window"
        ? {
            onOpenProjectRelativePath: (path: string, lineNumber?: number) => {
              openInMainWindowFromThread({
                kind: "file",
                path,
                ...(lineNumber !== undefined ? { lineNumber } : {}),
              });
            },
          }
        : {})}
      paneAlign={props.paneAlign}
      isDragging={isDragging}
      dropIndicator={dropIndicator}
      paneCount={props.paneCount}
      headerNeedsTrafficLightPad={props.headerNeedsTrafficLightPad}
      {...(handleRendered ? { dragHandleRef, secondaryDragHandleRef } : {})}
      droppableRef={paneElementRef}
      onClose={props.onClose}
      {...(!experiment
        ? {
            onMarkDone: () => {
              toggleMarkThreadDone(props.threadId);
            },
          }
        : {})}
      projectLocation={projectLocation}
      {...(props.hidden ? { hidden: true } : {})}
      onLaunchConsumed={() => consumeThreadLaunch(thread.id)}
      onLaunchFailed={(message) => {
        startTransition(() => {
          applyRuntimeEvent(thread.id, {
            type: "error",
            threadId: thread.id,
            message,
          });
          updateThreadRuntime(thread.id, {
            status: "error",
            attention: "error",
            ...(thread.sessionRef ? { sessionRef: thread.sessionRef } : {}),
            canResumeWithConfig: thread.canResumeWithConfig || thread.sessionRef !== undefined,
          });
        });
      }}
      {...(pendingLaunchPrompt !== undefined ? { pendingLaunchPrompt } : {})}
      {...(pendingLaunchSegments ? { pendingLaunchSegments } : {})}
      {...(pendingLaunchUserMessageItemId ? { pendingLaunchUserMessageItemId } : {})}
      {...(pendingLaunchProviderSwitch ? { pendingLaunchProviderSwitch } : {})}
      {...(pendingLaunchMentionHandoff ? { pendingLaunchMentionHandoff: true } : {})}
      {...(pendingLaunchAutomaticPrompt ? { pendingLaunchAutomaticPrompt: true } : {})}
      installedAgents={installedAgents}
      {...fileAccess}
      onContinueInProvider={
        props.onContinueInProvider
          ? (targetKind, tConfig, targetPresentationMode, prompt, segments, intent, ctx) => {
              props.onContinueInProvider?.(
                thread,
                targetKind,
                tConfig,
                targetPresentationMode,
                prompt,
                segments,
                intent,
                ctx,
              );
            }
          : undefined
      }
    />
  );
}
