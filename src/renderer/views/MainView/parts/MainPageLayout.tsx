import { lazy, Suspense, type ReactNode, useEffect, useRef } from "react";
import { useDroppable } from "@dnd-kit/react";
import { getAppName } from "@/shared/appName";
import { readBridge } from "@/renderer/bridge";
import { PageLayout } from "@/renderer/components/layout/PageLayout";
import { BrandWordmark } from "@/renderer/components/common/BrandWordmark";
import { Sidebar } from "@/renderer/views/MainView/parts/Sidebar/Sidebar";
import { AgentTerminalHost } from "@/renderer/components/terminal/AgentTerminalHost";
import { AppContent } from "@/renderer/views/MainView/parts/AppContent/AppContent";
import { SidebarHeaderControls } from "@/renderer/views/MainView/parts/SidebarHeaderControls";
import { useFileEditorStore } from "@/renderer/state/fileEditorStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { getProjectMap, getThreadMap, useProjectIds } from "@/renderer/state/useThread";
import { closeAllPanels, dismissRightOverlay } from "@/renderer/actions/panelActions";
import { setMainPanelDropZoneElement, useIsMainPanelDropActive } from "@/renderer/dnd";
import { useClearDndEntityElementsOnUnmount } from "@/renderer/dndEntityCleanup";
import { DeferredFileEditorPanel } from "@/renderer/deferredFeatures";
import { useAppStore } from "@/renderer/state/appStore";
import { useLingui } from "@lingui/react/macro";
import { CompactThreadHeader } from "@/renderer/components/thread/CompactThreadHeader";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { useExperimentStore } from "@/renderer/state/experimentStore";
import { useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { useAgentDevicePanelAutoOpen } from "@/renderer/components/devices/useAgentDevicePanelAutoOpen";
import { navigateBackMobilePage } from "./mobilePageHistory";

const DeferredMainRightPanel = lazy(() =>
  import("@/renderer/views/MainView/parts/MainRightPanel").then((module) => ({
    default: module.MainRightPanel,
  })),
);
const DeferredMainGitPanel = lazy(() =>
  import("@/renderer/views/MainView/parts/MainGitPanel").then((module) => ({
    default: module.MainGitPanel,
  })),
);
const DeferredBottomDockDropStrip = lazy(() =>
  import("@/renderer/views/MainView/parts/RightPanel/parts/PanelDock/BottomDockDropStrip").then(
    (module) => ({ default: module.BottomDockDropStrip }),
  ),
);
// Header-only lazy entry keeps the virtualized transcript module out of the
// app shell until a compact Subagent page actually needs its identity.
const DeferredSubAgentHeaderText = lazy(() =>
  import("@/renderer/components/thread/ChatPane/parts/items/SubAgentOverlay").then((module) => ({
    default: module.SubAgentHeaderText,
  })),
);

export function MainPageLayout(props: { onTitleClick: () => void }) {
  const { onTitleClick } = props;
  const { t } = useLingui();
  const channel = readBridge().channel;
  const isDev = import.meta.env.DEV;
  // Keep the dev / nightly tag beside the brand wordmark (the old text header
  // rendered it inline as "(DEV)" / "Nightly").
  const channelSuffix = [channel === "nightly" ? "Nightly" : "", isDev ? "(dev)" : ""]
    .filter(Boolean)
    .join(" ");
  const view = useAppStore((state) => state.view);
  const compactLayout = useCompactLayout();
  const mobileUtilityPage = usePanelStore((state) => state.mobileUtilityPage);
  const subAgentContext = usePanelStore((state) => state.subAgentPanelContext);
  const activeMobileUtilityPage = compactLayout ? mobileUtilityPage : null;
  useAgentDevicePanelAutoOpen(!compactLayout && activeMobileUtilityPage === null);
  const compactHome = view.kind === "home" && activeMobileUtilityPage === null;
  const compactThread = useAppStore((state) => {
    if (!compactLayout || state.view.kind !== "thread") return undefined;
    const focusedId = state.focusedPaneId;
    const threadId =
      focusedId && state.view.panes.includes(focusedId) ? focusedId : state.view.panes[0];
    return getThreadMap(state.threads).get(threadId);
  });
  const compactProject = useAppStore((state) =>
    compactThread ? getProjectMap(state.projects).get(compactThread.projectId) : undefined,
  );
  const experimentTitle = useExperimentStore((state) =>
    view.kind === "experiment" ? (state.experiments[view.experimentId]?.title ?? null) : null,
  );
  const compactTitle = useAppStore((state) => {
    if (!compactLayout) return getAppName(channel, isDev);
    if (activeMobileUtilityPage === "profile") return t`Profile`;
    if (activeMobileUtilityPage === "usage") return t`Usage`;
    if (activeMobileUtilityPage === "projects") return t`Projects`;
    if (activeMobileUtilityPage === "terminal") return t`Terminal`;
    if (activeMobileUtilityPage === "browser") return t`Browser`;
    if (activeMobileUtilityPage === "ports") return t`Ports`;
    if (activeMobileUtilityPage === "notes") return t`Notes`;
    if (activeMobileUtilityPage === "pullRequests") return t`Pull requests`;
    if (activeMobileUtilityPage === "schedules") return t`Schedules`;
    if (activeMobileUtilityPage === "githubActions") return t`GitHub Actions`;
    if (activeMobileUtilityPage === "subagent") return t`Subagent`;
    if (activeMobileUtilityPage === "settings") return t`Settings`;
    if (state.view.kind === "thread") {
      const focusedId = state.focusedPaneId;
      const threadId =
        focusedId && state.view.panes.includes(focusedId) ? focusedId : state.view.panes[0];
      return getThreadMap(state.threads).get(threadId)?.title ?? getAppName(channel, isDev);
    }
    if (state.view.kind === "draft") return t`New thread`;
    if (state.view.kind === "experiment") return experimentTitle ?? t`Experiment`;
    if (state.view.kind === "pullRequests") return t`Pull requests`;
    if (state.view.kind === "schedules") return t`Schedules`;
    return getAppName(channel, isDev);
  });

  return (
    <PageLayout
      title={getAppName(channel, isDev)}
      titleNode={
        <span className="inline-flex items-baseline gap-1.5">
          <BrandWordmark className="text-sm text-foreground" />
          {channelSuffix ? (
            <span className="text-[10px] font-semibold uppercase tracking-[0.1em] text-muted">
              {channelSuffix}
            </span>
          ) : null}
        </span>
      }
      onTitleClick={onTitleClick}
      onRequestClosePanels={closeAllPanels}
      onDismissRightOverlay={dismissRightOverlay}
      compactHome={compactHome}
      compactTitle={compactTitle}
      compactHeaderChildren={
        activeMobileUtilityPage === "subagent" && subAgentContext ? (
          <Suspense fallback={null}>
            <DeferredSubAgentHeaderText
              threadId={subAgentContext.threadId}
              parentItemId={subAgentContext.parentItemId}
            />
          </Suspense>
        ) : activeMobileUtilityPage === null && compactThread && compactProject ? (
          <CompactThreadHeader thread={compactThread} project={compactProject} />
        ) : undefined
      }
      onCompactBack={() => {
        if (navigateBackMobilePage()) return;
        if (activeMobileUtilityPage !== null) {
          if (activeMobileUtilityPage === "terminal") {
            useDevTerminalStore.getState().closePanel();
          }
          usePanelStore.getState().closeMobileUtilityPage();
          return;
        }
        useAppStore.getState().openHome();
      }}
      mobileNavigation
      reclaimContentHeader
      sidebarHeaderChildren={compactLayout && !compactHome ? null : <SidebarHeaderControls />}
      sidebar={<Sidebar />}
      content={
        <MainPanelDropZone>
          <AppContent />
          <AgentTerminalHost />
          {!compactLayout ? (
            <Suspense>
              <DeferredFileEditorPanel />
            </Suspense>
          ) : null}
        </MainPanelDropZone>
      }
      rightPanel={
        !compactLayout && activeMobileUtilityPage === null ? (
          <Suspense>
            <DeferredMainRightPanel />
          </Suspense>
        ) : undefined
      }
      gitPanel={
        !compactLayout && activeMobileUtilityPage === null ? (
          <Suspense>
            <DeferredMainGitPanel />
          </Suspense>
        ) : undefined
      }
    />
  );
}

function MainPanelDropZone(props: { children: ReactNode }) {
  const compactLayout = useCompactLayout();

  if (compactLayout) {
    return <div className="relative h-full min-h-0">{props.children}</div>;
  }

  return <DesktopMainPanelDropZone>{props.children}</DesktopMainPanelDropZone>;
}

function DesktopMainPanelDropZone(props: { children: ReactNode }) {
  const elementRef = useRef<HTMLDivElement>(null);
  // The dnd-kit registration keeps the source from going into "no valid
  // target" cancellation; pointer hit-testing is done by the dnd module via
  // the element registered through `setMainPanelDropZoneElement` below.
  const droppableResult = useDroppable({
    id: "main-panel-drop-zone",
    accept: "sidebar-panel",
    data: { type: "main-panel-drop-zone" },
    element: elementRef,
  });
  useClearDndEntityElementsOnUnmount(droppableResult);
  const isActive = useIsMainPanelDropActive();

  useEffect(() => {
    setMainPanelDropZoneElement(elementRef.current);
    return () => setMainPanelDropZoneElement(null);
  }, []);

  return (
    <div ref={elementRef} className="relative h-full min-h-0">
      {props.children}
      <Suspense>
        <DeferredBottomDockDropStrip />
      </Suspense>
      {isActive ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-2 z-20 rounded border border-accent/70 bg-accent/5 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.08)]"
        />
      ) : null}
    </div>
  );
}

export function StalePanelCleanup() {
  const projectIds = useProjectIds();
  const fileEditorRootContext = useFileEditorStore((state) => state.rootContext);
  const clearFileEditorSession = useFileEditorStore((state) => state.clearSession);
  const gitReviewContext = usePanelStore((s) => s.gitReviewContext);
  const gitOverlayOpen = usePanelStore((s) => s.gitOverlayOpen);
  const filesPanelContext = usePanelStore((s) => s.filesPanelContext);

  useEffect(() => {
    const projectIdSet = new Set(projectIds);
    const panelStore = usePanelStore.getState();

    if (gitReviewContext && !projectIdSet.has(gitReviewContext.projectId)) {
      panelStore.setGitOverlayOpen(false);
      panelStore.setGitReviewContext(null);
    } else if (!gitReviewContext && gitOverlayOpen) {
      panelStore.setGitOverlayOpen(false);
    }

    if (filesPanelContext && !projectIdSet.has(filesPanelContext.projectId)) {
      panelStore.setFilesPanelContext(null);
    }

    if (fileEditorRootContext && !projectIdSet.has(fileEditorRootContext.projectId)) {
      clearFileEditorSession();
    }
  }, [
    clearFileEditorSession,
    fileEditorRootContext,
    filesPanelContext,
    gitOverlayOpen,
    gitReviewContext,
    projectIds,
  ]);

  return null;
}
