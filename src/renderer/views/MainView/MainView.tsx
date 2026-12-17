import { Suspense, startTransition, useEffect, useState, type ReactNode } from "react";
import type { AgentStatus } from "@/shared/contracts";
import { buildPaneLayoutFromLegacy } from "@/shared/paneLayout";
import { buildWorktreeLocation } from "@/shared/worktree";
import { isRemoteSession, readBridge } from "@/renderer/bridge";
import { isBrowserClientRuntime } from "@/renderer/clientRuntime";
import { ensureHomeScopeProject } from "@/renderer/actions/projectActions";

import {
  applyPartialAgentStatuses,
  useAgentStatusesStore,
} from "@/renderer/state/agentStatusesStore";
import { useAppStore } from "@/renderer/state/appStore";
import { getProjectMap, getThreadMap } from "@/renderer/state/useThread";
import { useExperimentStore } from "@/renderer/state/experimentStore";
import { useWelcomeGateStore } from "@/renderer/state/welcomeGateStore";
import { buildWslProjectDistrosKey, parseWslProjectDistrosKey } from "@/renderer/state/projectKeys";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { AppDndProvider, CompactDndProvider } from "@/renderer/dnd";

import { useKeyboardShortcuts } from "@/renderer/hooks/useKeyboardShortcuts";
import { useGitRefresh } from "@/renderer/hooks/useGitRefresh";
import { usePrimeThreadHistoryIndex } from "@/renderer/hooks/usePrimeThreadHistoryIndex";
import { useRemoteServerConnection } from "@/renderer/hooks/useRemoteServerConnection";
import { useRightPanelThreadLock } from "@/renderer/hooks/useRightPanelThreadLock";
import { useThreadLifecycle } from "@/renderer/hooks/useThreadLifecycle";
import { useDndHandlers } from "@/renderer/hooks/useDndHandlers";
import { useBrowserSync } from "@/renderer/views/MainView/parts/RightPanel/parts/BrowserPanel/hooks/useBrowserSync";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { PaneVisibility } from "@/renderer/paneVisibility";
import { usePanelStore } from "@/renderer/state/panelStore";

import { AppOverlays } from "@/renderer/views/MainView/parts/AppOverlays";
import { WorktreeDeleteDialogs } from "@/renderer/views/MainView/parts/WorktreeDeleteDialogs";
import { PullFromSourceDialog } from "@/renderer/views/MainView/parts/PullFromSourceDialog";
import { MainPageLayout, StalePanelCleanup } from "@/renderer/views/MainView/parts/MainPageLayout";
import { BrowserConnectionPage } from "@/renderer/views/MainView/parts/BrowserConnectionPage/BrowserConnectionPage";
import { BrowserRemoteConnectionGate } from "@/renderer/views/MainView/parts/BrowserRemoteConnectionGate";
import { useCommandPaletteStore } from "@/renderer/commands/commandPaletteStore";
import { DeferredCommandPalette as PrewarmedCommandPalette } from "@/renderer/deferredFeatures";
import { ThreadLiveWorkflowTracker } from "@/renderer/components/thread/ChatPane/parts/items/ActiveSubAgentTile";
import { RendererRuntimeDiagnosticContextSync } from "@/renderer/diagnostics/runtimeContext";
import { MobileTopLevelPage } from "./parts/MobileTopLevelPage";
import { useMobilePageHistory } from "./parts/mobilePageHistory";

function findMissingWslDistro(distros: readonly string[], statuses: readonly AgentStatus[]) {
  const cachedDistros = new Set(
    statuses.flatMap((status) => (status.envDistro ? [status.envDistro] : [])),
  );
  return distros.find((distro) => !cachedDistros.has(distro));
}

export function MainView(props: { storeHydrated: boolean; runtimeSnapshotsReady: boolean }) {
  const { storeHydrated, runtimeSnapshotsReady } = props;
  const view = useAppStore((state) => state.view);
  const openHome = useAppStore((state) => state.openHome);
  const wslProjectDistrosKey = useAppStore((state) => buildWslProjectDistrosKey(state.projects));
  const homeScopeEnabled = useSharedSettings((state) => state.homeScopeEnabled);
  const sharedSettingsHydrated = useSharedSettings((state) => state.sharedSettingsHydrated);
  const backgroundWorkReleased = useWelcomeGateStore((state) => state.backgroundWorkReleased);
  const compactLayout = useCompactLayout();
  const mobilePage = usePanelStore((state) => state.mobileUtilityPage);
  const mobileTopLevelPage =
    compactLayout &&
    (mobilePage === "settings" ||
      mobilePage === "githubActions" ||
      mobilePage === "projectSettings" ||
      mobilePage === "workspace");

  useMobilePageHistory(compactLayout);

  useThreadLifecycle(storeHydrated && runtimeSnapshotsReady);
  useKeyboardShortcuts();
  useGitRefresh(storeHydrated && !(compactLayout && isBrowserClientRuntime()));
  useRightPanelThreadLock();
  usePrimeThreadHistoryIndex();
  useBrowserSync();

  const { checked: browserConnectionChecked } = useRemoteServerConnection();

  useEffect(() => {
    if (!storeHydrated || !sharedSettingsHydrated || !homeScopeEnabled || isRemoteSession()) {
      return;
    }

    void ensureHomeScopeProject().catch(() => undefined);
  }, [storeHydrated, sharedSettingsHydrated, homeScopeEnabled]);

  useEffect(() => {
    // Hold first-launch detection until the welcome animation has settled (or
    // the user dismissed it). `backgroundWorkReleased` is seeded true for
    // returning users, so this only defers on a genuine first launch — the
    // cold detection sweep's process spawns and `agent-detected` re-render
    // churn would otherwise starve the welcome animation's first paint.
    if (!storeHydrated || !backgroundWorkReleased) {
      return;
    }

    // Triggers detection in the supervisor. When cache is available the RPC
    // resolves immediately with the previously-detected statuses so the first
    // ThreadDraft render has real agents instead of the empty initial state.
    // Fresh detection results still arrive via events
    // (windows-agent-statuses, wsl-agent-statuses).
    const wslDistros = parseWslProjectDistrosKey(wslProjectDistrosKey);
    const discoveryStartedAt = performance.now();
    const statusesBeforeRequest = useAgentStatusesStore.getState();
    void readBridge()
      .getAgentStatuses(wslDistros)
      .then((response) => {
        if (import.meta.env.DEV) {
          performance.measure(
            `poracode:provider status request${response.fromCache ? " (cached)" : ""}`,
            {
              start: discoveryStartedAt,
            },
          );
        }
        if (response.fromCache) {
          useAgentStatusesStore.getState().hydrateFromCache({
            windows: response.windows,
            wsl: response.wsl,
          });
          const missingWslDistro = findMissingWslDistro(wslDistros, response.wsl);
          if (missingWslDistro) {
            useAgentStatusesStore
              .getState()
              .beginStartupDiscovery({ kind: "wsl", distro: missingWslDistro });
          }
          return;
        }

        // A cache upgrade or an in-flight sweep can return usable rows without
        // a complete inventory. Keep them available while discovery finishes.
        applyPartialAgentStatuses(response, statusesBeforeRequest);
        const missingWslDistro = findMissingWslDistro(wslDistros, response.wsl);
        useAgentStatusesStore
          .getState()
          .beginStartupDiscovery(
            missingWslDistro ? { kind: "wsl", distro: missingWslDistro } : undefined,
          );
      })
      .catch(() => undefined);
  }, [storeHydrated, wslProjectDistrosKey, backgroundWorkReleased]);

  const page = (
    <>
      <div
        className={mobileTopLevelPage ? "hidden" : "contents"}
        aria-hidden={mobileTopLevelPage || undefined}
        inert={mobileTopLevelPage || undefined}
      >
        <PaneVisibility value={!mobileTopLevelPage}>
          <BrowserRemoteConnectionGate
            allowOffline
            checkingConnection={!browserConnectionChecked}
            fallback={<BrowserConnectionPage />}
          >
            <MainPageLayout onTitleClick={() => startTransition(() => openHome())} />
          </BrowserRemoteConnectionGate>
        </PaneVisibility>
      </div>
      {mobileTopLevelPage ? <MobileTopLevelPage /> : null}
    </>
  );

  return (
    <>
      <RendererRuntimeDiagnosticContextSync />
      {compactLayout ? (
        <CompactDndProvider>
          {page}
          <DeferredCommandPalette />
        </CompactDndProvider>
      ) : (
        <DesktopMainDndProvider
          paneLayout={
            view.kind === "thread"
              ? (view.paneLayout ?? buildPaneLayoutFromLegacy(view.panes, view.rowLayout))
              : buildPaneLayoutFromLegacy(["__placeholder__"])
          }
        >
          {page}
          <DeferredCommandPalette />
        </DesktopMainDndProvider>
      )}
      <StalePanelCleanup />
      <AppOverlays />
      <WorktreeDeleteDialogs />
      <PullFromSourceDialog />
      <ExperimentWorkflowTrackers />
    </>
  );
}

function DesktopMainDndProvider(props: {
  children: ReactNode;
  paneLayout: ReturnType<typeof buildPaneLayoutFromLegacy>;
}) {
  const { handleSortEnd, handlePaneDrop, handleMainPanelDrop, handlePanelDockDrop } =
    useDndHandlers();

  return (
    <AppDndProvider
      onSidebarSortEnd={handleSortEnd}
      onPaneDrop={handlePaneDrop}
      onMainPanelDrop={handleMainPanelDrop}
      onPanelDockDrop={handlePanelDockDrop}
      paneLayout={props.paneLayout}
    >
      {props.children}
    </AppDndProvider>
  );
}

function ExperimentCandidateWorkflowTracker(props: { threadId: string; projectId: string }) {
  const worktreePath = useAppStore(
    (state) => getThreadMap(state.threads).get(props.threadId)?.worktreePath,
  );
  const project = useAppStore((state) => getProjectMap(state.projects).get(props.projectId));
  if (!worktreePath || !project) return null;
  return (
    <ThreadLiveWorkflowTracker
      threadId={props.threadId}
      projectLocation={buildWorktreeLocation(project.location, worktreePath)}
    />
  );
}

function ExperimentWorkflowTrackers() {
  const experiments = useExperimentStore((state) => state.experiments);
  const entries = Object.values(experiments);
  if (entries.length === 0) return null;

  return entries.flatMap((experiment) =>
    experiment.candidates.map((candidate) => (
      <ExperimentCandidateWorkflowTracker
        key={candidate.threadId}
        threadId={candidate.threadId}
        projectId={experiment.projectId}
      />
    )),
  );
}

function DeferredCommandPalette() {
  const open = useCommandPaletteStore((state) => state.isOpen);
  const [enabled, setEnabled] = useState(open);
  // Latch on first open so the lazy chunk stays mounted afterwards.
  const [prevOpen, setPrevOpen] = useState(open);
  if (prevOpen !== open) {
    setPrevOpen(open);
    if (open) setEnabled(true);
  }

  return enabled ? (
    <Suspense>
      <PrewarmedCommandPalette />
    </Suspense>
  ) : null;
}
