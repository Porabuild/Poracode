import { memo, useEffect, useId, useRef, useState } from "react";
import { Tooltip } from "@heroui/react";
import { X } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import type {
  AgentStatus,
  ProjectLocation,
  PromptSegment,
  TerminalSize,
  Thread,
  ThreadConfig,
  ThreadPresentationMode,
} from "@/shared/contracts";
import { DEFAULT_TERMINAL_SIZE as DEFAULT_HIDDEN_TERMINAL_SIZE } from "@/shared/contracts";
import { localizeCatalogMessage } from "@/shared/messages";

import { useAppStore } from "@/renderer/state/appStore";
import { isRemoteCommandOutcomeUncertainError } from "@/renderer/actions/threadCommandOutcomeActions";
import { performInitialThreadLaunch } from "@/renderer/actions/threadLaunchActions";
import {
  macosTrafficLightGutterClass,
  macosTrafficLightPadClass,
  overlayHeaderStyle,
} from "@/renderer/components/layout/sidebarChrome";
import { hasMacWindowChrome } from "@/renderer/components/layout/windowChrome";
import type { TerminalPaneHandle } from "./TerminalPane";
import type { CheckpointRevertActions } from "./ChatPane/parts/MessageList";
import { ContinueInProviderDialog, type ContinueIntent } from "./ContinueInProviderDialog";
import type { PendingLaunchProviderSwitch } from "@/renderer/state/slices/launchSlice";
import { useContinueInProviderStore } from "@/renderer/state/continueInProviderStore";
import { useThreadTransferStore } from "@/renderer/state/threadTransferStore";
import { useThreadTransferAvailable } from "@/renderer/hooks/useThreadTransferAvailable";
import { GuiThreadContent } from "./ThreadContent";
import { TerminalThreadContent } from "./TerminalThreadContent";
import { ThreadHeaderStatusButton } from "./ThreadHeaderStatus";
import { ThreadHeaderProject } from "./ThreadHeaderProject";
import { ThreadActionIconButton } from "./ThreadActionIconButton";
import { ThreadHandoffMenuButton } from "./ThreadHandoffMenuButton";
import { ThreadHeaderActions } from "./ThreadHeaderActions";
import { ThreadToolRail } from "./ThreadToolRail";
import { ThreadInfoButton } from "./ThreadInfoButton";
import { InlineRenameInput } from "@/renderer/views/MainView/parts/Sidebar/parts/InlineRenameInput";
import { renameThread } from "@/renderer/actions/threadActions";
import { PaneDragActivator } from "./PaneDragAndDrop";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { PaneVisibility } from "@/renderer/paneVisibility";

/**
 * Strip Electron's `Error invoking remote method '<channel>': Error: ` prefix
 * from IPC rejections; static supervisor catalog messages are translated.
 */
function stripIpcInvokeFraming(message: string): string {
  return localizeCatalogMessage(
    message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, ""),
  );
}

function formatLaunchError(error: unknown, fallbackMessage: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return stripIpcInvokeFraming(error.message);
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return stripIpcInvokeFraming(error);
  }
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string" &&
    error.message.trim().length > 0
  ) {
    return stripIpcInvokeFraming(error.message);
  }
  return fallbackMessage;
}

function areThreadViewPropsEqual(prev: ThreadViewProps, next: ThreadViewProps): boolean {
  const configAffectsLaunch =
    prev.pendingLaunchPrompt !== undefined || next.pendingLaunchPrompt !== undefined;
  return (
    prev.thread.id === next.thread.id &&
    prev.thread.projectId === next.thread.projectId &&
    prev.thread.title === next.thread.title &&
    prev.thread.agentKind === next.thread.agentKind &&
    prev.thread.agentInstanceId === next.thread.agentInstanceId &&
    prev.thread.worktreePath === next.thread.worktreePath &&
    prev.thread.presentationMode === next.thread.presentationMode &&
    prev.thread.done === next.thread.done &&
    prev.thread.canResumeWithConfig === next.thread.canResumeWithConfig &&
    prev.thread.sessionRef?.providerSessionId === next.thread.sessionRef?.providerSessionId &&
    (!configAffectsLaunch || prev.thread.config === next.thread.config) &&
    prev.agentStatus === next.agentStatus &&
    prev.projectLocation === next.projectLocation &&
    prev.projectName === next.projectName &&
    prev.pendingLaunchPrompt === next.pendingLaunchPrompt &&
    prev.pendingLaunchSegments === next.pendingLaunchSegments &&
    prev.pendingLaunchUserMessageItemId === next.pendingLaunchUserMessageItemId &&
    prev.pendingLaunchProviderSwitch === next.pendingLaunchProviderSwitch &&
    prev.pendingLaunchMentionHandoff === next.pendingLaunchMentionHandoff &&
    prev.pendingLaunchAutomaticPrompt === next.pendingLaunchAutomaticPrompt &&
    prev.isWsl === next.isWsl &&
    prev.showCloseButton === next.showCloseButton &&
    prev.chatOnly === next.chatOnly &&
    prev.surface === next.surface &&
    prev.paneAlign === next.paneAlign &&
    prev.hidden === next.hidden &&
    prev.isDragging === next.isDragging &&
    prev.dropIndicator === next.dropIndicator &&
    prev.paneCount === next.paneCount &&
    prev.headerNeedsTrafficLightPad === next.headerNeedsTrafficLightPad &&
    prev.dragHandleRef === next.dragHandleRef &&
    prev.droppableRef === next.droppableRef &&
    prev.installedAgents === next.installedAgents &&
    prev.onContinueInProvider === next.onContinueInProvider &&
    prev.onSubmitInput === next.onSubmitInput &&
    prev.onOpenProjectRelativePath === next.onOpenProjectRelativePath &&
    prev.checkpointActions === next.checkpointActions &&
    prev.pickFiles === next.pickFiles &&
    prev.importFiles === next.importFiles
  );
}

export type ThreadViewProps = {
  thread: Thread;
  agentStatus: AgentStatus | undefined;
  projectLocation: ProjectLocation;
  projectName?: string;
  pendingLaunchPrompt?: string;
  pendingLaunchSegments?: PromptSegment[];
  pendingLaunchUserMessageItemId?: string;
  pendingLaunchProviderSwitch?: PendingLaunchProviderSwitch;
  pendingLaunchMentionHandoff?: true;
  pendingLaunchAutomaticPrompt?: true;
  isWsl?: boolean;
  showCloseButton?: boolean;
  /** Embedded chat clients supply their own selector header and omit workspace tools. */
  chatOnly?: boolean;
  /** `window`: the header doubles as the title bar of the thread's own window. */
  surface?: "main" | "window";
  paneAlign?: "left" | "center" | "right";
  isDragging?: boolean;
  /** Mounted but hidden for keep-alive. */
  hidden?: boolean;
  dropIndicator?:
    | false
    | "replace"
    | "insert-left"
    | "insert-right"
    | "insert-top"
    | "insert-bottom";
  paneIndex?: number;
  paneCount?: number;
  /**
   * True when this pane sits in the top-left and there is no group header above
   * it — i.e., the pane's own header is the topmost row in the content area and
   * needs to clear the macOS traffic lights when the sidebar is collapsed. Pure
   * layout fact: stable across sidebar collapse/expand so the memo holds.
   */
  headerNeedsTrafficLightPad?: boolean | undefined;
  dragHandleRef?: (element: Element | null) => void;
  droppableRef?: React.RefObject<HTMLDivElement | null>;
  onClose?: (() => void) | undefined;
  onMarkDone?: (() => void) | undefined;
  installedAgents?: AgentStatus[];
  onContinueInProvider?:
    | ((
        targetKind: string,
        targetConfig: ThreadConfig,
        targetPresentationMode: ThreadPresentationMode,
        prompt: string,
        segments: PromptSegment[] | undefined,
        intent: ContinueIntent,
        handoffContext: import("@/renderer/actions/providerHandoff").ProviderHandoffContext,
      ) => void)
    | undefined;
  onLaunchConsumed?: (() => void) | undefined;
  onLaunchFailed?: ((message: string) => void) | undefined;
  onSubmitInput?: ((prompt: string, segments?: PromptSegment[]) => Promise<void>) | undefined;
  onOpenProjectRelativePath?: ((path: string, lineNumber?: number) => void) | undefined;
  checkpointActions?: CheckpointRevertActions | undefined;
  pickFiles?: (() => Promise<string[] | null>) | undefined;
  importFiles?: ((files: readonly File[]) => Promise<string[]>) | undefined;
};

export const ThreadView = memo(function ThreadView(props: ThreadViewProps) {
  const compactLayout = useCompactLayout();
  const {
    thread,
    agentStatus,
    projectLocation,
    projectName,
    pendingLaunchPrompt,
    pendingLaunchSegments,
    pendingLaunchUserMessageItemId,
    pendingLaunchProviderSwitch,
    pendingLaunchMentionHandoff,
    pendingLaunchAutomaticPrompt,
    isWsl,
    showCloseButton,
    paneAlign = "center",
    isDragging,
    hidden = false,
    dropIndicator,
    paneIndex: _paneIndex,
    paneCount = 1,
    headerNeedsTrafficLightPad = false,
    dragHandleRef,
    droppableRef,
    onClose,
    onMarkDone,
    installedAgents,
    onContinueInProvider,
    onLaunchConsumed,
    onLaunchFailed,
    onSubmitInput,
    onOpenProjectRelativePath,
    checkpointActions,
    pickFiles,
    importFiles,
  } = props;
  const { t } = useLingui();
  // Stable per-pane ids for the drag activator's accessible name: the localized
  // move prefix, the visible title, and the live status label rendered by the
  // child. The live status subscription stays in the child; this parent only
  // builds the references.
  const headerIdentityId = useId();
  const movePaneLabelId = `${headerIdentityId}-move-pane`;
  const titleLabelId = `${headerIdentityId}-title`;
  const statusLabelId = `${headerIdentityId}-status`;
  const [statusTooltipOpen, setStatusTooltipOpen] = useState(false);
  const terminalPaneRef = useRef<TerminalPaneHandle>(null);
  const [terminalSize, setTerminalSize] = useState<TerminalSize | null>(null);
  const [continueDialogOpen, setContinueDialogOpen] = useState(false);
  const canMoveToMachine = useThreadTransferAvailable(thread);
  const [runtimeDebugOpen, setRuntimeDebugOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const launchRequestRef = useRef<string | null>(null);
  const titleRef = useRef<HTMLSpanElement>(null);
  const [isTitleTooltipOpen, setIsTitleTooltipOpen] = useState(false);

  // Thread-level mode wins over the adapter-declared default. Existing rows
  // load from DB with `presentationMode: "terminal"` thanks to the schema
  // default, so behaviour is preserved for everything that already shipped.
  const usesTerminalPresentation =
    (thread.presentationMode ?? agentStatus?.capabilities.presentationMode ?? "terminal") ===
    "terminal";
  const awaitingWorktree = useAppStore(
    (state) =>
      state.provisioningWorktreeThreadIds[thread.id] === true && thread.status === "launching",
  );
  const launchTerminalSize = usesTerminalPresentation ? terminalSize : DEFAULT_HIDDEN_TERMINAL_SIZE;

  // Reset per-thread chrome during render on thread switch instead of
  // synchronously in a layout effect.
  const [prevPaneThreadId, setPrevPaneThreadId] = useState(thread.id);
  if (prevPaneThreadId !== thread.id) {
    setPrevPaneThreadId(thread.id);
    setContinueDialogOpen(false);
    setRuntimeDebugOpen(false);
    setRenaming(false);
    setIsTitleTooltipOpen(false);
  }

  // The sidebar's "Continue in..." entry can only open the thread; the dialog
  // lives here, so honour the request once this pane is showing that thread.
  // The request is consumed only when acted on: while agent detection is still
  // in flight the guard declines, and the request stays pending until the
  // populated list arrives rather than being silently eaten. The dialog opens
  // during render (keyed on the request plus the guard outcome); the store
  // clear stays in the effect below.
  const continueRequestedThreadId = useContinueInProviderStore((s) => s.requestedThreadId);
  const canOpenContinueDialog =
    onContinueInProvider !== undefined &&
    installedAgents?.some((a) => a.kind !== thread.agentKind) === true;
  const continueRequestKey =
    continueRequestedThreadId === thread.id && canOpenContinueDialog
      ? continueRequestedThreadId
      : null;
  const [prevContinueRequestKey, setPrevContinueRequestKey] = useState<string | null>(null);
  if (prevContinueRequestKey !== continueRequestKey) {
    setPrevContinueRequestKey(continueRequestKey);
    if (continueRequestKey !== null) setContinueDialogOpen(true);
  }
  useEffect(() => {
    if (continueRequestedThreadId !== thread.id) return;
    if (!onContinueInProvider || !installedAgents?.some((a) => a.kind !== thread.agentKind)) {
      return;
    }
    useContinueInProviderStore.getState().clear(thread.id);
  }, [
    continueRequestedThreadId,
    thread.id,
    thread.agentKind,
    onContinueInProvider,
    installedAgents,
  ]);

  useEffect(() => {
    // No thread id dep: the launch key below embeds `thread.id`, so a stale
    // key from another thread can never match — clearing on prompt removal
    // alone is sufficient hygiene.
    if (pendingLaunchPrompt === undefined) {
      launchRequestRef.current = null;
    }
  }, [pendingLaunchPrompt]);

  useEffect(() => {
    if (pendingLaunchPrompt === undefined || launchTerminalSize === null) {
      return;
    }

    const launchKey = [
      thread.id,
      // A provider switch reuses the thread id with no session ref, so name it
      // explicitly rather than letting it look like any other fresh launch.
      pendingLaunchProviderSwitch
        ? `switch:${pendingLaunchProviderSwitch.fromAgentKind}`
        : (thread.sessionRef?.providerSessionId ?? "new"),
      pendingLaunchPrompt,
      launchTerminalSize.cols,
      launchTerminalSize.rows,
    ].join(":");
    if (launchRequestRef.current === launchKey) {
      return;
    }

    launchRequestRef.current = launchKey;
    onLaunchConsumed?.();
    const connectionToken = useAppStore.getState().connectingThreadIds[thread.id];

    void (async () => {
      await performInitialThreadLaunch({
        thread,
        projectLocation,
        prompt: pendingLaunchPrompt,
        ...(pendingLaunchSegments ? { segments: pendingLaunchSegments } : {}),
        ...(pendingLaunchUserMessageItemId
          ? { userMessageItemId: pendingLaunchUserMessageItemId }
          : {}),
        ...(pendingLaunchProviderSwitch ? { providerSwitch: pendingLaunchProviderSwitch } : {}),
        ...(pendingLaunchMentionHandoff ? { mentionHandoff: true as const } : {}),
        ...(pendingLaunchAutomaticPrompt ? { automaticPrompt: true } : {}),
        initialSize: launchTerminalSize,
      });
    })()
      .catch((error) => {
        // Uncertain: the launch may have committed. The launch action already
        // reconciled once and explained it, so keep the launch key set (never
        // re-drive the same start) and paint no definite failure.
        if (isRemoteCommandOutcomeUncertainError(error)) return;
        launchRequestRef.current = null;
        onLaunchFailed?.(formatLaunchError(error, t`Thread failed to start.`));
      })
      .finally(() => {
        if (connectionToken) {
          useAppStore.getState().finishThreadConnecting(thread.id, connectionToken);
        }
      });
  }, [
    t,
    onLaunchConsumed,
    onLaunchFailed,
    pendingLaunchPrompt,
    pendingLaunchSegments,
    pendingLaunchUserMessageItemId,
    pendingLaunchProviderSwitch,
    pendingLaunchMentionHandoff,
    pendingLaunchAutomaticPrompt,
    projectLocation,
    launchTerminalSize,
    thread,
  ]);

  const windowSurface = props.surface === "window";
  // Compact layouts hide this header entirely (`CompactThreadHeader` owns their
  // controls), so the actions menu belongs only to the visible desktop header.
  const showThreadActionsMenu = !compactLayout && !hidden;
  // Inline rename withdraws the activator: the input must stay an ordinary,
  // selectable control with no draggable ancestor.
  const paneDraggable = dragHandleRef !== undefined && !renaming;
  const paneLabelledBy = paneDraggable
    ? `${movePaneLabelId} ${titleLabelId} ${statusLabelId}`
    : undefined;
  const alignClass =
    paneAlign === "right" ? "ml-auto" : paneAlign === "left" ? "mr-auto" : "mx-auto";
  const paddingClass = "px-2";
  const contentShellClass = `m-thread-content ${alignClass} relative flex min-h-0 w-full max-w-[1040px] flex-1 flex-col ${paddingClass} px-3 pb-2`;
  const contentBodyClass = `${alignClass} flex min-h-0 w-full max-w-[920px] flex-1 flex-col pt-2`;

  return (
    <PaneVisibility value={!hidden}>
      <div
        ref={droppableRef}
        data-poracode-thread-pane=""
        data-poracode-attachment-drop-target=""
        data-poracode-pane-hidden={hidden || undefined}
        className={`${usesTerminalPresentation ? "m-thread m-thread--terminal" : "m-thread"} group/pane relative flex h-full min-h-0 flex-col ${isDragging ? "opacity-50" : ""}`}
      >
        {dropIndicator === "replace" && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-20 rounded-2xl bg-accent/10 ring-1 ring-inset ring-accent/30"
          />
        )}
        {dropIndicator === "insert-left" && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-0 bottom-0 left-0 z-20 w-0.5 rounded-full bg-accent"
          />
        )}
        {dropIndicator === "insert-right" && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-0 right-0 bottom-0 z-20 w-0.5 rounded-full bg-accent"
          />
        )}
        {dropIndicator === "insert-top" && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-0 right-0 left-0 z-20 h-0.5 rounded-full bg-accent"
          />
        )}
        {dropIndicator === "insert-bottom" && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute right-0 bottom-0 left-0 z-20 h-0.5 rounded-full bg-accent"
          />
        )}

        {/* Header bar — the provider icon and title are the pane's single drag
            target; the status tooltip uses HeroUI tooltip (anchored bottom
            start). Header actions stay outside the activator. */}
        {props.chatOnly ? null : (
          <div
            data-poracode-thread-header=""
            data-compact={compactLayout || undefined}
            className={`poracode-thread-pane-header px-2 ${windowSurface ? "poracode-overlay-header flex shrink-0 items-center" : ""} ${headerNeedsTrafficLightPad ? macosTrafficLightPadClass : ""}`}
            {...(windowSurface ? { style: overlayHeaderStyle() } : {})}
          >
            {windowSurface && hasMacWindowChrome() ? (
              <span className={macosTrafficLightGutterClass} aria-hidden />
            ) : null}
            <div
              className={`${paneCount <= 1 && !renaming ? "poracode-content-over-drag-region--drag" : "poracode-content-over-drag-region"} @container ${alignClass} flex min-h-8 w-full max-w-[920px] items-center gap-2 py-1`}
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                {projectName || isWsl ? (
                  <>
                    <ThreadHeaderProject
                      projectId={thread.projectId}
                      surface={windowSurface ? "window" : "main"}
                      {...(projectName ? { projectName } : {})}
                      {...(isWsl ? { isWsl: true } : {})}
                    />
                    <span aria-hidden="true" className="select-none text-xs text-muted/35">
                      /
                    </span>
                  </>
                ) : null}
                <PaneDragActivator
                  key={paneDraggable ? "drag" : "static"}
                  handleRef={paneDraggable ? dragHandleRef : undefined}
                  labelledBy={paneLabelledBy}
                  grow={renaming}
                  {...(paneDraggable
                    ? {
                        onFocus: () => {
                          setStatusTooltipOpen(true);
                        },
                        onBlur: () => {
                          setStatusTooltipOpen(false);
                        },
                        onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => {
                          if (event.key === "Escape") setStatusTooltipOpen(false);
                        },
                      }
                    : {})}
                >
                  {paneDraggable ? (
                    <span id={movePaneLabelId} className="sr-only">
                      {t`Move pane`}:
                    </span>
                  ) : null}
                  <ThreadHeaderStatusButton
                    threadId={thread.id}
                    fallbackThread={thread}
                    fallbackAgentKind={thread.agentKind}
                    agentLabel={agentStatus?.label}
                    agentIcon={agentStatus?.icon}
                    passive={paneDraggable}
                    statusLabelId={paneDraggable ? statusLabelId : undefined}
                    tooltipOpen={paneDraggable ? statusTooltipOpen : undefined}
                    onTooltipOpenChange={setStatusTooltipOpen}
                  />
                  {renaming ? (
                    <div className="poracode-thread-pane-title min-w-0 flex-1 text-sm font-medium leading-tight text-foreground @max-[560px]:text-xs @max-[360px]:text-[11px]">
                      <InlineRenameInput
                        initialValue={thread.title}
                        onCommit={(title) => {
                          renameThread(thread.id, title);
                          setRenaming(false);
                        }}
                        onCancel={() => setRenaming(false)}
                      />
                    </div>
                  ) : (
                    <Tooltip
                      delay={500}
                      isOpen={isTitleTooltipOpen}
                      onOpenChange={(open) => {
                        if (open) {
                          const el = titleRef.current;
                          if (el && el.scrollWidth > el.clientWidth) {
                            setIsTitleTooltipOpen(true);
                          }
                        } else {
                          setIsTitleTooltipOpen(false);
                        }
                      }}
                    >
                      <Tooltip.Trigger
                        className="poracode-thread-pane-title min-w-0"
                        tabIndex={-1}
                        role="none"
                      >
                        <span
                          id={titleLabelId}
                          ref={titleRef}
                          className="block truncate text-sm font-medium leading-tight text-foreground @max-[560px]:text-xs @max-[360px]:text-[11px]"
                        >
                          {thread.title}
                        </span>
                      </Tooltip.Trigger>
                      <Tooltip.Content
                        placement="bottom"
                        className="max-w-[28rem] break-words text-xs"
                      >
                        {thread.title}
                      </Tooltip.Content>
                    </Tooltip>
                  )}
                </PaneDragActivator>
                {showThreadActionsMenu ? (
                  <ThreadHeaderActions
                    key={thread.id}
                    thread={thread}
                    surface={windowSurface ? "window" : "main"}
                    onRename={() => setRenaming(true)}
                    {...(onMarkDone ? { onMarkDone } : {})}
                    canContinueInProvider={onContinueInProvider !== undefined}
                    {...(onContinueInProvider
                      ? { onOpenContinueDialog: () => setContinueDialogOpen(true) }
                      : {})}
                    {...(import.meta.env.DEV && !usesTerminalPresentation
                      ? {
                          runtimeDebug: {
                            isOpen: runtimeDebugOpen,
                            onToggle: () => setRuntimeDebugOpen((open) => !open),
                          },
                        }
                      : {})}
                  />
                ) : null}
                <div
                  data-poracode-thread-header-controls=""
                  className="ml-auto flex shrink-0 items-center"
                >
                  {/* No `sessionRef` gate — see "continue-in" in the thread
                      action menu: no session is exactly when the transcript
                      fallback matters. */}
                  <ThreadHandoffMenuButton
                    canContinueInProvider={
                      !!onContinueInProvider &&
                      !!installedAgents &&
                      installedAgents.filter((a) => a.kind !== thread.agentKind).length > 0
                    }
                    canMoveToMachine={!windowSurface && canMoveToMachine}
                    onContinueInProvider={() => setContinueDialogOpen(true)}
                    onMoveToMachine={() => useThreadTransferStore.getState().request(thread.id)}
                  />
                  {windowSurface ? (
                    <ThreadInfoButton threadId={thread.id} surface="window" />
                  ) : awaitingWorktree ? (
                    compactLayout ? null : (
                      <ThreadInfoButton threadId={thread.id} />
                    )
                  ) : (
                    <ThreadToolRail
                      threadId={thread.id}
                      projectId={thread.projectId}
                      paneCount={paneCount}
                      {...(thread.worktreePath ? { worktreePath: thread.worktreePath } : {})}
                    />
                  )}
                  {showCloseButton ? (
                    <ThreadActionIconButton
                      data-poracode-thread-close=""
                      aria-label={t`Close pane`}
                      className="text-muted/60 hover:text-foreground"
                      onPress={() => {
                        onClose?.();
                      }}
                    >
                      <X className="size-3.5" />
                    </ThreadActionIconButton>
                  ) : null}
                </div>
              </div>
            </div>
          </div>
        )}

        <div className={contentShellClass}>
          <div className={contentBodyClass}>
            {usesTerminalPresentation ? (
              <TerminalThreadContent
                threadId={thread.id}
                fallbackThread={thread}
                agentStatus={agentStatus}
                projectLocation={projectLocation}
                paneCount={paneCount}
                terminalPaneRef={terminalPaneRef}
                onTerminalResize={setTerminalSize}
                hidden={hidden}
                {...(onSubmitInput ? { onSubmitInput } : {})}
                {...(pickFiles ? { pickFiles } : {})}
                {...(importFiles ? { importFiles } : {})}
              />
            ) : (
              <GuiThreadContent
                threadId={thread.id}
                fallbackThread={thread}
                agentStatus={agentStatus}
                projectLocation={projectLocation}
                paneCount={paneCount}
                terminalPaneRef={terminalPaneRef}
                runtimeDebugOpen={import.meta.env.DEV && runtimeDebugOpen}
                {...(props.chatOnly ? { submitOnEnter: true } : {})}
                {...(onSubmitInput ? { onSubmitInput } : {})}
                {...(onOpenProjectRelativePath ? { onOpenProjectRelativePath } : {})}
                {...(checkpointActions ? { checkpointActions } : {})}
                {...(pickFiles ? { pickFiles } : {})}
                {...(importFiles ? { importFiles } : {})}
              />
            )}
          </div>
        </div>
      </div>
      {onContinueInProvider && installedAgents && continueDialogOpen ? (
        <ContinueInProviderDialog
          isOpen
          thread={thread}
          projectLocation={projectLocation}
          installedAgents={installedAgents}
          {...(pickFiles ? { pickFiles } : {})}

          {...(() => {
            const cfg = useAppStore
              .getState()
              .projects.find((p) => p.id === thread.projectId)?.lastDraftConfig;
            return cfg ? { lastDraftConfig: cfg } : {};
          })()}
          onClose={() => setContinueDialogOpen(false)}
          onContinue={(
            targetKind,
            targetConfig,
            targetPresentationMode,
            prompt,
            segments,
            intent,
            ctx,
          ) => {
            setContinueDialogOpen(false);
            onContinueInProvider(
              targetKind,
              targetConfig,
              targetPresentationMode,
              prompt,
              segments,
              intent,
              ctx,
            );
          }}
        />
      ) : null}
    </PaneVisibility>
  );
}, areThreadViewPropsEqual);
