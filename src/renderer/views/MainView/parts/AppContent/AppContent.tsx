import { Fragment, lazy, Suspense, type ReactNode } from "react";
import { X } from "lucide-react";
import { toast } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import type {
  Project,
  PromptSegment,
  Thread,
  ThreadConfig,
  ThreadPresentationMode,
} from "@/shared/contracts";
import { continuesInPlace } from "@/shared/continueProviderRanking";
import { friendlyError } from "@/shared/messages";
import { isDraftPaneId, parseDraftProjectId } from "@/shared/paneId";
import { buildPaneLayoutFromLegacy, findPaneAlign, findPaneSlotId } from "@/shared/paneLayout";
import { topRightPaneId } from "@/renderer/components/layout/paneLayoutGeometry";
import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { findExperimentByThreadId } from "@/renderer/state/experimentStore";
import {
  useInitialProjectDraftConfig,
  useProjectIds,
  useProjectWithoutDraftConfig,
} from "@/renderer/state/useThread";
import { materializeDraftSegments } from "@/renderer/actions/clientDraftSubmission";
import { startThreadFromDraft } from "@/renderer/actions/threadLaunchActions";
import { markThreadDone } from "@/renderer/actions/threadActions";
import {
  buildForkMentionLaunchInput,
  buildHandoffLaunchInput,
  type ProviderHandoffContext,
} from "@/renderer/actions/providerHandoff";
import {
  resolveHandoffPrompt,
  switchThreadProviderInPlace,
} from "@/renderer/actions/providerSwitchActions";
import { entityHost } from "@/renderer/state/entityHost";
import { dispatchThreadGroupIntents } from "@/renderer/state/managedRootCatalog/rootCatalogIntents";
import {
  readHostAgentStatusPools,
  selectLocationAgentStatuses,
} from "@/renderer/hooks/useHostAgentStatuses";
import type { ContinueIntent } from "@/renderer/components/thread/ContinueInProviderDialog";
import {
  resolvePaneDomKey,
  SplitPaneContainer,
  type Rect,
} from "@/renderer/components/layout/SplitPaneContainer";
import {
  macosTrafficLightPadClass,
  nativeTitlebarHeight,
  rightWindowControlsPadClass,
} from "@/renderer/components/layout/sidebarChrome";
import { ThreadDraftView } from "@/renderer/components/thread/ThreadDraftView";
import { LiveStreamCapacityAlert } from "@/renderer/components/thread/LiveStreamCapacityAlert";
import type {
  DraftStartInput,
  DraftStartResult,
} from "@/renderer/components/thread/ThreadDraftComposerArea";
import { useDraftEnvironment } from "@/renderer/hooks/uiSelectors";
import { HomeView } from "@/renderer/views/HomeView";
import { ExperimentView } from "@/renderer/views/ExperimentView/ExperimentView";
import { BrowserRemoteConnectionGate } from "@/renderer/views/MainView/parts/BrowserRemoteConnectionGate";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { remoteConnectionKey } from "@/renderer/state/remoteServers/types";
import { useSettingsHostServer, useSettingsHostStore } from "@/renderer/state/settingsHostStore";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { useAuxiliaryThreadWindows } from "@/renderer/state/auxiliaryThreadWindows";
import { ThreadPane } from "./parts/ThreadPane";
import { ThreadWindowPlaceholder } from "./parts/ThreadWindowPlaceholder";
import { DraftPane } from "./parts/DraftPane";
import { resolveResponsivePaneLayout } from "./responsivePaneLayout";

const DeferredMobileUtilityPage = lazy(() =>
  import("../MobileUtilityPage").then((module) => ({ default: module.MobileUtilityPage })),
);
const DeferredPullRequestsView = lazy(() =>
  import("@/renderer/views/PullRequestsView/PullRequestsView").then((module) => ({
    default: module.PullRequestsView,
  })),
);
const DeferredSchedulesView = lazy(() =>
  import("@/renderer/views/SchedulesView/SchedulesView").then((module) => ({
    default: module.SchedulesView,
  })),
);

function DeferredPageLoader() {
  return (
    <div className="flex h-full items-center justify-center">
      <PixelLoader size="lg" />
    </div>
  );
}

function CompactRemotePageFrame(props: {
  readonly scrollUtility?: boolean;
  readonly children: (desktopProps: {
    readonly remoteDesktopId?: string;
    readonly onRemoteDesktopChange?: (desktopId: string | null) => void;
  }) => ReactNode;
}) {
  const firstServer = useRemoteServersStore((state) => state.servers[0]);
  const selectedServer = useSettingsHostServer() ?? firstServer;
  const chooseSettingsHost = useSettingsHostStore((state) => state.choose);
  const remoteDesktopId = selectedServer ? remoteConnectionKey(selectedServer) : undefined;
  const onRemoteDesktopChange = (desktopId: string | null) => {
    if (desktopId) chooseSettingsHost(desktopId);
  };
  const body = (
    <BrowserRemoteConnectionGate allowOffline>
      <Suspense fallback={<DeferredPageLoader />}>
        <Fragment key={remoteDesktopId ?? "local"}>
          {props.children(
            remoteDesktopId !== undefined ? { remoteDesktopId, onRemoteDesktopChange } : {},
          )}
        </Fragment>
      </Suspense>
    </BrowserRemoteConnectionGate>
  );
  if (props.scrollUtility) {
    return (
      <div className="relative flex h-full min-h-0 flex-col">
        <div className="m-utility-page min-h-0 flex-1 overflow-y-auto">{body}</div>
      </div>
    );
  }
  return <div className="relative h-full min-h-0">{body}</div>;
}

function ReclaimedPageScrollFrame(props: { children: ReactNode }) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div aria-hidden="true" className="poracode-reclaimed-page-drag-spacer" />
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-8 pt-4 [scrollbar-gutter:stable]">
        {props.children}
      </div>
    </div>
  );
}

// Non-subscribing store read for the thread branch below. Aliased at module
// scope (rather than `useAppStore.getState()` inline) so the render path never
// references the hook as a value; pane deletion always updates view.panes
// atomically, so subscribing to threads/projects here isn't worth a re-render.
const getAppState = useAppStore.getState;

export function AppContent() {
  const { t } = useLingui();
  const view = useAppStore((state) => state.view);
  const projectIds = useProjectIds();
  const draftProjectId = view.kind === "draft" ? view.projectId : undefined;
  const draftProject = useProjectWithoutDraftConfig(draftProjectId);
  const draftLastDraftConfig = useInitialProjectDraftConfig(draftProjectId);
  const queueThreadLaunch = useAppStore((state) => state.queueThreadLaunch);
  const focusedPaneId = useAppStore((state) => state.focusedPaneId);
  const ownWindowThreadIds = useAuxiliaryThreadWindows((state) => state.ownWindowThreadIds);
  const compactLayout = useCompactLayout();
  const mobileUtilityPage = usePanelStore((state) => state.mobileUtilityPage);
  const activeGroupName = useAppStore((s) => {
    const v = s.view;
    if (v.kind !== "thread" || !v.activeGroupId) return undefined;
    const match = s.threads.find((thread) => thread.groupId === v.activeGroupId);
    return match?.groupName ?? match?.title ?? t`Group`;
  });
  async function handleContinueInProvider(
    sourceThread: Thread,
    targetAgentKind: string,
    targetConfig: ThreadConfig,
    targetPresentationMode: ThreadPresentationMode,
    prompt: string,
    segments: PromptSegment[] | undefined,
    intent: ContinueIntent,
    handoffContext: ProviderHandoffContext,
  ) {
    if (findExperimentByThreadId(sourceThread.id)) return;
    const storeProjects = useAppStore.getState().projects;
    const project = storeProjects.find((p) => p.id === sourceThread.projectId);
    if (!project) return;

    // The agents live on the project's own host: its statuses carry the
    // labels and capabilities, whichever host that is.
    const agents = selectLocationAgentStatuses(
      readHostAgentStatusPools(project.remoteServerId),
      project.location,
    );
    const statusSource = agents.find((a) => a.kind === sourceThread.agentKind);
    const targetLabel = agents.find((a) => a.kind === targetAgentKind)?.label ?? targetAgentKind;

    // Switching in place keeps the whole thread — id, title, and transcript —
    // and only changes which agent answers next; see `continuesInPlace`.
    // Resolved from the same agent population the dialog used, so the caption
    // it showed and the path taken here cannot disagree.
    const sourcePresentationMode =
      sourceThread.presentationMode ?? statusSource?.capabilities.presentationMode ?? "terminal";
    const switchesInPlace =
      intent === "switch" && continuesInPlace(sourcePresentationMode, targetPresentationMode);
    if (switchesInPlace) {
      try {
        const materializedSegments = segments
          ? await materializeDraftSegments(
              sourceThread,
              segments,
              entityHost(sourceThread)?.hostId ?? sourceThread.id,
            )
          : undefined;
        await switchThreadProviderInPlace({
          thread: sourceThread,
          targetAgentKind,
          targetConfig,
          prompt,
          segments: materializedSegments,
          handoffContext,
          targetLabel,
        });
      } catch (error) {
        toast.danger(friendlyError(error));
      }
      return;
    }

    // A fork on the transcript route reads its source thread through a thread
    // mention; every other replacement thread carries a context file (possibly
    // none). A replacement terminal thread never gets the transcript route —
    // the dialog only picks it for a chat target.
    const extractedContext =
      handoffContext.strategy === "context-file" ? handoffContext.extracted : null;
    const isFork = intent === "fork";
    const readsSourceThread = isFork && handoffContext.strategy === "thread-transcript";
    // No note and no attachment: the strategy's default prompt goes to the new
    // agent on the user's behalf and is not shown as a chat bubble.
    const { prompt: launchPrompt, automatic: automaticPrompt } = resolveHandoffPrompt({
      prompt,
      segments,
      strategy: handoffContext.strategy,
    });
    const hostThreadId = crypto.randomUUID();
    const rowIdentity = entityHost(project)?.projectThreadRow(hostThreadId) ?? {
      threadId: hostThreadId,
    };
    let materializedSegments: PromptSegment[] | undefined;
    try {
      materializedSegments = segments
        ? await materializeDraftSegments(project, segments, hostThreadId)
        : undefined;
    } catch (error) {
      toast.danger(friendlyError(error));
      return;
    }

    // The title is the user's own label for the task, and the task is what
    // carries over — so inherit it instead of generating a new one. A fork is
    // marked because it sits beside the original in the same group, but forking
    // a fork keeps one marker rather than stacking them.
    // Formatting with an empty title yields the localized marker on its own,
    // so the "already forked" check works in every locale.
    const forkMarker = t`${""} (fork)`;
    const title =
      isFork && !sourceThread.title.endsWith(forkMarker)
        ? t`${sourceThread.title} (fork)`
        : sourceThread.title;

    let groupId: string | undefined;
    let groupName: string | undefined;
    if (isFork) {
      groupId = sourceThread.groupId ?? crypto.randomUUID();
      groupName = sourceThread.groupName ?? sourceThread.title;
      if (!sourceThread.groupId) {
        useAppStore.setState((state) => ({
          threads: state.threads.map((thread) =>
            thread.id === sourceThread.id ? { ...thread, groupId, groupName } : thread,
          ),
        }));
        // The source's host owns its group, so the assignment persists there.
        dispatchThreadGroupIntents([{ threadId: sourceThread.id, groupId, groupName }]);
      }
    }

    // The replacement is created and launched on the source project's host,
    // like any new thread there (its rows carry that host's identity).
    const thread = useAppStore.getState().createThread({
      ...rowIdentity,
      projectId: project.id,
      agentKind: targetAgentKind,
      config: targetConfig,
      prompt: launchPrompt,
      title,
      presentationMode: targetPresentationMode,
      ...(sourceThread.worktreePath ? { worktreePath: sourceThread.worktreePath } : {}),
      ...(sourceThread.worktreeBranch ? { worktreeBranch: sourceThread.worktreeBranch } : {}),
      ...(groupId ? { groupId } : {}),
      ...(groupName ? { groupName } : {}),
    });

    const launch = readsSourceThread
      ? buildForkMentionLaunchInput({
          sourceThread,
          prompt: launchPrompt,
          segments: materializedSegments,
        })
      : await buildHandoffLaunchInput({
          threadId: thread.id,
          prompt: launchPrompt,
          segments: materializedSegments,
          extractedContext,
        });
    queueThreadLaunch(thread.id, launch.prompt, launch.segments, undefined, {
      // The mention is this fork's whole context. If the target session cannot
      // resolve `read_thread`, the supervisor starts without it and says so
      // instead of failing the launch.
      ...(readsSourceThread ? { mentionHandoff: true as const } : {}),
      // The default prompt goes to the new agent on the user's behalf. The
      // launch marks it automatic, so no client shows it as a chat bubble.
      ...(automaticPrompt ? { automaticPrompt: true as const } : {}),
    });

    if (isFork) {
      useAppStore.getState().openThreadSideBySide(thread.id);
    } else {
      const store = useAppStore.getState();
      const sourceVisible =
        store.view.kind === "thread" && store.view.panes.includes(sourceThread.id);
      if (sourceVisible) {
        store.replacePaneId(sourceThread.id, thread.id);
      } else {
        store.openThread(thread.id);
      }
      markThreadDone(sourceThread.id);
    }

    toast.success(
      extractedContext || readsSourceThread
        ? t`Context transferred to ${targetLabel}`
        : t`Started ${targetLabel} thread`,
    );
  }

  if (compactLayout && mobileUtilityPage) {
    return (
      <Suspense fallback={<DeferredPageLoader />}>
        <DeferredMobileUtilityPage />
      </Suspense>
    );
  }

  if (view.kind === "experiment") {
    return <ExperimentView experimentId={view.experimentId} />;
  }

  if (view.kind === "schedules") {
    return compactLayout ? (
      <CompactRemotePageFrame scrollUtility>
        {(remoteProps) => <DeferredSchedulesView {...remoteProps} />}
      </CompactRemotePageFrame>
    ) : (
      <ReclaimedPageScrollFrame>
        <BrowserRemoteConnectionGate>
          <Suspense fallback={<DeferredPageLoader />}>
            <DeferredSchedulesView />
          </Suspense>
        </BrowserRemoteConnectionGate>
      </ReclaimedPageScrollFrame>
    );
  }

  if (view.kind === "pullRequests") {
    return compactLayout ? (
      <CompactRemotePageFrame>
        {(remoteProps) => <DeferredPullRequestsView {...remoteProps} />}
      </CompactRemotePageFrame>
    ) : (
      <ReclaimedPageScrollFrame>
        <BrowserRemoteConnectionGate>
          <Suspense fallback={<DeferredPageLoader />}>
            <DeferredPullRequestsView />
          </Suspense>
        </BrowserRemoteConnectionGate>
      </ReclaimedPageScrollFrame>
    );
  }

  if (view.kind === "draft") {
    if (!draftProject) {
      return <HomeView />;
    }
    return (
      <div className="h-full">
        <DraftViewContent
          key={draftProject.id}
          project={draftProject}
          lastDraftConfig={draftLastDraftConfig}
          onStart={(input) => startThreadFromDraft(draftProject, input)}
        />
      </div>
    );
  }

  if (view.kind === "thread") {
    const closePane = getAppState().closePane;
    const fullPaneLayout = view.paneLayout ?? buildPaneLayoutFromLegacy(view.panes, view.rowLayout);
    const { paneLayout, visiblePaneIds, hiddenCurrentPaneIds } = resolveResponsivePaneLayout({
      fullPaneLayout,
      panes: view.panes,
      focusedPaneId,
      compactLayout,
    });
    const paneCount = visiblePaneIds.length;
    const fullPaneCount = view.panes.length;
    // Non-subscribing read: threads / projects array identity isn't worth
    // a re-render here — pane deletion always updates view.panes atomically.
    const storeThreads = getAppState().threads;
    const hasValidPanes = view.panes.some((id) =>
      isDraftPaneId(id)
        ? projectIds.includes(parseDraftProjectId(id) ?? "")
        : storeThreads.some((thread) => thread.id === id),
    );

    if (!hasValidPanes) {
      return (
        <div className="h-full">
          <HomeView />
        </div>
      );
    }
    const activeGroupId = view.activeGroupId;
    const hasGroupHeader = !!(activeGroupId && activeGroupName);
    const rightChromePaneId = hasGroupHeader ? null : topRightPaneId(paneLayout);
    function getPaneDomKey(paneId: string) {
      return resolvePaneDomKey({
        paneId,
        paneSlotId: findPaneSlotId(fullPaneLayout, paneId) ?? paneId,
        presentationMode: storeThreads.find((thread) => thread.id === paneId)?.presentationMode,
      });
    }

    const hiddenPaneIds = hiddenCurrentPaneIds;
    function renderPane(paneId: string, rect: Rect, hidden = false) {
      const paneDraftProjectId = parseDraftProjectId(paneId);
      const paneAlign = findPaneAlign(paneLayout, paneId);
      // Only the top-left pane's own header is the topmost row in the content
      // area when there's no group header — that's when it needs traffic-light
      // padding on macOS. Pure layout fact: doesn't change on collapse/expand.
      const headerNeedsTrafficLightPad = rect.left === 0 && rect.top === 0 && !hasGroupHeader;
      const headerNeedsWindowControlsPad = !hidden && paneId === rightChromePaneId;
      const headerInTopRow = !hasGroupHeader && !hidden && rect.top === 0;
      const paneContent = paneDraftProjectId ? (
        <DraftPane
          paneId={paneId}
          projectId={paneDraftProjectId}
          paneCount={hidden ? fullPaneCount : paneCount}
          paneAlign={paneAlign}
          headerNeedsTrafficLightPad={headerNeedsTrafficLightPad}
          onClose={() => closePane(paneId)}
          onStart={(project, input) =>
            startThreadFromDraft(project, input, { replacePaneId: paneId })
          }
        />
      ) : ownWindowThreadIds.has(paneId) ? (
        <ThreadWindowPlaceholder threadId={paneId} onClose={() => closePane(paneId)} />
      ) : (
        <ThreadPane
          threadId={paneId}
          hidden={hidden}
          paneCount={paneCount}
          paneAlign={paneAlign}
          headerNeedsTrafficLightPad={headerNeedsTrafficLightPad}
          onClose={() => closePane(paneId)}
          {...(!findExperimentByThreadId(paneId)
            ? {
                onContinueInProvider: (...args: Parameters<typeof handleContinueInProvider>) => {
                  void handleContinueInProvider(...args);
                },
              }
            : {})}
        />
      );
      return (
        <div
          className="h-full outline-none"
          data-pane-top-row={headerInTopRow || undefined}
          data-pane-top-right={headerNeedsWindowControlsPad || undefined}
          tabIndex={-1}
          onFocusCapture={() => useAppStore.getState().setFocusedPane(paneId)}
        >
          {paneContent}
        </div>
      );
    }

    return (
      <div className="flex h-full flex-col">
        {activeGroupId && activeGroupName && (
          <div
            className={`poracode-content-over-drag-region--drag poracode-top-row-drag ${macosTrafficLightPadClass} ${rightWindowControlsPadClass} flex shrink-0 items-center gap-1 border-b border-[var(--hairline)] px-2`}
            style={{ height: nativeTitlebarHeight() }}
          >
            <span className="truncate text-xs font-medium text-muted">{activeGroupName}</span>
            <button
              type="button"
              aria-label={t`Close group`}
              className="poracode-overlay-header__controls shrink-0 rounded p-0.5 text-muted/60 transition-colors hover:bg-[var(--row-hover)] hover:text-foreground"
              onClick={() => useAppStore.getState().closeGroupView()}
            >
              <X className="size-3.5" />
            </button>
          </div>
        )}
        <LiveStreamCapacityAlert />
        <div className="min-h-0 flex-1">
          <SplitPaneContainer
            layout={paneLayout}
            renderPane={renderPane}
            getPaneDomKey={getPaneDomKey}
            hiddenPaneIds={hiddenPaneIds}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="relative h-full">
      <HomeView />
    </div>
  );
}

/**
 * Draft view for the full-screen "draft" app view (no thread panes yet).
 * Subscribes to the agent statuses store so the composer re-renders when
 * detection finishes — previously the parent used a non-subscribing read and
 * the "No supported agents" message could persist after statuses arrived.
 */
function DraftViewContent(props: {
  project: Project;
  lastDraftConfig?: Project["lastDraftConfig"];
  onStart: (input: DraftStartInput) => DraftStartResult | Promise<DraftStartResult>;
}) {
  const { project, lastDraftConfig, onStart } = props;
  const draftEnvironment = useDraftEnvironment(project);
  return (
    <ThreadDraftView
      project={project}
      agentStatuses={draftEnvironment.agentStatuses}
      isDetectingAgents={draftEnvironment.isDetectingAgents}
      {...(draftEnvironment.pickFiles ? { pickFiles: draftEnvironment.pickFiles } : {})}
      {...(draftEnvironment.importFiles ? { importFiles: draftEnvironment.importFiles } : {})}

      {...(lastDraftConfig ? { lastDraftConfig } : {})}
      onStart={onStart}
    />
  );
}
