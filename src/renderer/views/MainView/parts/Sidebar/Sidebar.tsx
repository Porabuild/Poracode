import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useShallow } from "zustand/shallow";
import { Trans } from "@lingui/react/macro";
import { isHomeProject } from "@/shared/homeScope";
import {
  sidebarBodyScrollClass,
  sidebarColumnLayoutClass,
} from "@/renderer/components/layout/sidebarChrome";
import { useSidebar } from "@/renderer/views/MainView/parts/AppShell/AppShell";
import { SIDEBAR_MIN_WIDTH } from "@/renderer/views/MainView/parts/AppShell/parts/useResizablePanels";
import { SidebarProjectSection } from "@/renderer/views/MainView/parts/Sidebar/parts/SidebarProjectSection";
import { readBridge } from "@/renderer/bridge";
import { hasClientCapability } from "@/renderer/clientRuntime";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { PaneVisibility } from "@/renderer/paneVisibility";
import { ProviderUsageRail } from "@/renderer/components/providers/ProviderUsageRail";
import { useCurrentProjectId, useCurrentWorktreePath } from "@/renderer/hooks/uiSelectors";
import { useScrollFade } from "@/renderer/hooks/useScrollFade";
import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useSidebarUiStore } from "@/renderer/state/sidebarUiStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import {
  useProjectIdsHiddenByWorkspace,
  useWorkspaceProjectIds,
} from "@/renderer/state/workspaceSelectors";
import { CollapsedSidebarRail } from "./parts/CollapsedSidebarRail";
import { CompactHomeThreadList } from "./parts/CompactHomeThreadList";
import { SidebarFlatThreadList } from "./parts/SidebarFlatThreadList";
import { SidebarFooterNav } from "./parts/SidebarFooterNav";
import { SidebarHomeSection } from "./parts/SidebarHomeSection";
import { type RemoteAccessSidebarStatus } from "./parts/RemoteAccessSidebarIcon";
import { DeferredSettingsOverlay } from "@/renderer/deferredFeatures";
import { ManagedRootCatalogStatusNotice } from "@/renderer/state/managedRootCatalog/ManagedRootCatalogStatusNotice";
import { MobileHomeActions } from "./parts/MobileHomeActions";

const EXPANDED_AUTO_COMPACT_FOOTER_HEIGHT = 500;
const EXPANDED_COMPACT_USAGE_HEIGHT = 360;

function prewarmSettings(): void {
  void DeferredSettingsOverlay.preload();
}

export function Sidebar() {
  // Only the active workspace's projects; Home is handled separately below and
  // belongs to every workspace.
  const projectIds = useWorkspaceProjectIds();
  const hiddenProjectCount = useProjectIdsHiddenByWorkspace().size;
  // Desktop has its own Home; a browser client mirrors one per paired machine.
  const homeProjects = useAppStore(useShallow((state) => state.projects.filter(isHomeProject)));
  const homeScopeEnabled = useSharedSettings((s) => s.homeScopeEnabled);
  const remoteAccessEnabled = useSharedSettings((s) => s.remoteAccessEnabled);
  const showRemoteAccess = hasClientCapability("localBackend");
  const currentProjectId = useCurrentProjectId();
  const currentWorktreePath = useCurrentWorktreePath();
  const sortMode = usePanelStore((s) => s.threadSortMode);
  const listLayout = usePanelStore((s) => s.threadListLayout);
  const compactLayout = useCompactLayout();
  const setProjectCollapsed = useSidebarUiStore((s) => s.setProjectCollapsed);
  const setWorktreeCollapsed = useSidebarUiStore((s) => s.setWorktreeCollapsed);
  const { isCollapsed } = useSidebar();
  const visible = useContext(PaneVisibility);
  const [remoteAccessStatus, setRemoteAccessStatus] = useState<RemoteAccessSidebarStatus>(
    remoteAccessEnabled ? "starting" : "off",
  );
  // Status resets derive from `remoteAccessEnabled`, so adjust during render
  // (including the "starting" placeholder while the probe below runs); the
  // polling loop itself stays in the effect.
  const [prevRemoteAccessEnabled, setPrevRemoteAccessEnabled] = useState(remoteAccessEnabled);
  if (prevRemoteAccessEnabled !== remoteAccessEnabled) {
    setPrevRemoteAccessEnabled(remoteAccessEnabled);
    if (!remoteAccessEnabled) {
      setRemoteAccessStatus("off");
    } else {
      setRemoteAccessStatus((current) => (current === "online" ? current : "starting"));
    }
  }
  const { setScrollContainer, scrollFadeStyle } = useScrollFade<HTMLDivElement>({
    maxFadePx: 10,
  });
  const expandedRef = useRef<HTMLDivElement | null>(null);
  const [autoCompactFooter, setAutoCompactFooter] = useState(false);
  const [compactUsageRow, setCompactUsageRow] = useState(false);

  useLayoutEffect(() => {
    if (isCollapsed || compactLayout) return;
    const el = expandedRef.current;
    if (!el) return;
    const update = () => {
      const h = el.clientHeight;
      if (h <= 0) return;
      const nextCompactFooter = h < EXPANDED_AUTO_COMPACT_FOOTER_HEIGHT;
      const nextCompactUsage = h < EXPANDED_COMPACT_USAGE_HEIGHT;
      setAutoCompactFooter((prev) => (prev === nextCompactFooter ? prev : nextCompactFooter));
      setCompactUsageRow((prev) => (prev === nextCompactUsage ? prev : nextCompactUsage));
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [compactLayout, isCollapsed]);

  const effectiveAutoCompactFooter = !isCollapsed && !compactLayout && autoCompactFooter;
  const effectiveCompactUsageRow = !isCollapsed && !compactLayout && compactUsageRow;

  useEffect(() => {
    if (currentProjectId) {
      setProjectCollapsed(currentProjectId, false);
    }
  }, [currentProjectId, setProjectCollapsed]);

  useEffect(() => {
    if (currentWorktreePath) {
      setWorktreeCollapsed(currentWorktreePath, false);
    }
  }, [currentWorktreePath, setWorktreeCollapsed]);

  // Losing the capability or the opt-in drops the status during render so the
  // icon never paints a stale online state; the polling loop below stays in
  // the effect.
  if ((!showRemoteAccess || !remoteAccessEnabled) && remoteAccessStatus !== "off") {
    setRemoteAccessStatus("off");
  }

  useEffect(() => {
    if (!showRemoteAccess || !remoteAccessEnabled) {
      return;
    }

    let cancelled = false;
    const readRemoteStatus = async () => {
      try {
        const info = await readBridge().getRemoteAccessPairing();
        if (cancelled) return;
        setRemoteAccessStatus(
          info.status === "ready" ? "online" : info.status === "starting" ? "starting" : "off",
        );
      } catch {
        if (!cancelled) {
          setRemoteAccessStatus("off");
        }
      }
    };

    void readRemoteStatus();
    const interval = window.setInterval(() => {
      void readRemoteStatus();
    }, 5000);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [remoteAccessEnabled, showRemoteAccess]);

  return (
    <div className="poracode-main-sidebar relative h-full">
      {isCollapsed && (
        <CollapsedSidebarRail
          remoteAccessStatus={remoteAccessStatus}
          showRemoteAccess={showRemoteAccess}
          onPreloadSettings={prewarmSettings}
        />
      )}

      <PaneVisibility value={visible && !isCollapsed}>
        <div
          ref={expandedRef}
          className={`${sidebarColumnLayoutClass} ${isCollapsed ? "invisible" : ""}`}
          style={{ minWidth: SIDEBAR_MIN_WIDTH }}
        >
          {projectIds.length === 0 && !(homeScopeEnabled && homeProjects.length > 0) ? (
            <div
              ref={setScrollContainer}
              className={`${sidebarBodyScrollClass()} flex items-center justify-center`}
              style={scrollFadeStyle}
            >
              <ManagedRootCatalogStatusNotice
                fallback={
                  <p className="text-center text-sm text-muted">
                    {hiddenProjectCount > 0 ? (
                      // Distinguish "you own no projects" from "this workspace is
                      // empty but others aren't" — otherwise the sidebar looks broken.
                      <Trans>No projects in this workspace</Trans>
                    ) : (
                      <Trans>Add a project to start</Trans>
                    )}
                  </p>
                }
              />
            </div>
          ) : compactLayout ? (
            // The compact home is one active-only list whose scroller fills the
            // page under the transparent header and dock.
            <CompactHomeThreadList sortMode={sortMode} />
          ) : listLayout === "flat" ? (
            // The flat list pins its filter/new-thread head above the thread
            // rows, so it renders its own scroll container instead of this one.
            <SidebarFlatThreadList sortMode={sortMode} />
          ) : (
            <div
              ref={setScrollContainer}
              className={sidebarBodyScrollClass()}
              style={scrollFadeStyle}
            >
              <div className="space-y-4">
                {homeScopeEnabled
                  ? homeProjects.map((project) => (
                      <SidebarHomeSection key={project.id} project={project} sortMode={sortMode} />
                    ))
                  : null}
                {projectIds.map((projectId, projectIndex) => (
                  <SidebarProjectSection
                    key={projectId}
                    projectId={projectId}
                    projectIndex={projectIndex}
                    sortMode={sortMode}
                  />
                ))}
              </div>
            </div>
          )}

          {compactLayout ? null : (
            <ProviderUsageRail orientation="row" compactRow={effectiveCompactUsageRow} />
          )}
          {compactLayout ? (
            <MobileHomeActions />
          ) : (
            <SidebarFooterNav
              remoteAccessStatus={remoteAccessStatus}
              showRemoteAccess={showRemoteAccess}
              forceCollapsed={effectiveAutoCompactFooter}
            />
          )}
        </div>
      </PaneVisibility>
    </div>
  );
}
