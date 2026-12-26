import { useLayoutEffect, useRef, useState } from "react";
import { SETTINGS_PAGE_MAX_WIDTH_CLASS } from "./SettingsForm";
import { AgentsHeader, type AgentsViewTab } from "./AgentsHeader";
import {
  AgentsInstalledActions,
  AgentsInstalledPanel,
  useAgentsInstalledController,
} from "./AgentsGeneralSettings";
import { AcpRegistryPanel, AcpRegistryRefreshButton } from "./AcpRegistrySettings";
import { RemoteMachineNotice } from "./machineScope/MachineScopeRows";
import { useAcpRegistryListing } from "./useAcpRegistryListing";

export function AgentsOverviewSettings(props: {
  activeTab: AgentsViewTab;
  onSelectTab: (tab: AgentsViewTab) => void;
  onOpenAgentSettings: (kind: string) => void;
}) {
  const [nav, setNav] = useState<{
    tab: AgentsViewTab;
    motion: "none" | "from-right" | "from-left";
  }>(() => ({ tab: props.activeTab, motion: "none" }));

  if (nav.tab !== props.activeTab) {
    setNav({
      tab: props.activeTab,
      motion: props.activeTab === "registry" ? "from-right" : "from-left",
    });
  }

  const hasVisitedInstalled = nav.motion !== "none" || props.activeTab === "installed";
  const hasVisitedRegistry = nav.motion !== "none" || props.activeTab === "registry";
  const tabMotionClass =
    nav.motion === "from-right"
      ? "poracode-tab-panel-from-right"
      : nav.motion === "from-left"
        ? "poracode-tab-panel-from-left"
        : "";

  const installed = useAgentsInstalledController();
  const isRegistryActive = props.activeTab === "registry";
  const registryListing = useAcpRegistryListing({
    machine: installed.machine,
    host: installed.host,
    active: isRegistryActive,
  });

  const pageRef = useRef<HTMLDivElement>(null);
  const installedPanelRef = useRef<HTMLDivElement>(null);
  const registryPanelRef = useRef<HTMLDivElement>(null);

  // Sync each panel's id and aria-labelledby to React Aria's tablist base id
  // so every role="tab" aria-controls points to its mounted role="tabpanel".
  useLayoutEffect(() => {
    const tablistId = pageRef.current?.querySelector<HTMLElement>('[role="tablist"]')?.id;
    if (!tablistId) return;
    const syncPanelAria = (panel: HTMLDivElement | null, key: AgentsViewTab) => {
      if (!panel) return;
      panel.id = `${tablistId}-tabpanel-${key}`;
      panel.setAttribute("aria-labelledby", `${tablistId}-tab-${key}`);
    };
    if (hasVisitedInstalled) syncPanelAria(installedPanelRef.current, "installed");
    if (hasVisitedRegistry) syncPanelAria(registryPanelRef.current, "registry");
  }, [hasVisitedInstalled, hasVisitedRegistry]);

  return (
    <div
      ref={pageRef}
      className={`settings-page mx-auto min-h-full ${SETTINGS_PAGE_MAX_WIDTH_CLASS}`}
    >
      <AgentsHeader
        activeTab={props.activeTab}
        installedCount={installed.installedCount}
        onSelectTab={props.onSelectTab}
        {...(nav.motion !== "none" ? { actionsMotionKey: props.activeTab } : {})}
        {...(installed.host.isRemote
          ? { description: <RemoteMachineNotice machine={installed.machine} /> }
          : {})}
        actions={
          isRegistryActive ? (
            <AcpRegistryRefreshButton
              isLoading={registryListing.isLoading}
              isMachineOnline={installed.machine.status === "online"}
              onRefresh={registryListing.refreshRegistry}
            />
          ) : (
            <AgentsInstalledActions
              controller={installed}
              onOpenAgentSettings={props.onOpenAgentSettings}
            />
          )
        }
      />

      <div className="overflow-x-clip">
        {hasVisitedInstalled ? (
          <div
            ref={installedPanelRef}
            role="tabpanel"
            hidden={props.activeTab !== "installed"}
            className={
              props.activeTab === "installed"
                ? `settings-page__content space-y-5 ${tabMotionClass}`.trim()
                : "hidden"
            }
          >
            <AgentsInstalledPanel
              controller={installed}
              onOpenAgentSettings={props.onOpenAgentSettings}
              onOpenRegistry={() => props.onSelectTab("registry")}
            />
          </div>
        ) : null}

        {hasVisitedRegistry ? (
          <div
            ref={registryPanelRef}
            role="tabpanel"
            hidden={!isRegistryActive}
            className={
              isRegistryActive
                ? `settings-page__content space-y-5 ${tabMotionClass}`.trim()
                : "hidden"
            }
          >
            <AcpRegistryPanel
              machine={installed.machine}
              host={installed.host}
              listing={registryListing}
              active={isRegistryActive}
              onOpenAgentSettings={props.onOpenAgentSettings}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
