import { remoteConnectionKey } from "@/renderer/state/remoteServers/types";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useLingui } from "@lingui/react/macro";
import { BrowserRemoteConnectionGate } from "@/renderer/views/MainView/parts/BrowserRemoteConnectionGate";
import { useProductViewTracking } from "@/renderer/analytics/useProductViewTracking";
import { isRemoteSession, isWindows } from "@/renderer/bridge";
import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { agentManagementHostForMachine } from "@/renderer/components/providers/settings/agentManagementHost";
import {
  useAgentsScopeMachines,
  useMachines,
  useSelectedMachine,
  type MachineDescriptor,
} from "@/renderer/state/machines";
import { PageLayout } from "@/renderer/components/layout/PageLayout";
import { MobileMachineToolbar } from "@/renderer/components/common/MobileMachineToolbar";
import {
  consumeTopMobileBackHandler,
  useMobileBackHandler,
} from "@/renderer/components/common/mobileSheetStack";
import { FloatingScopeBar } from "@/renderer/components/machineScope/FloatingScopeBar";
import { MachineSelect } from "@/renderer/components/machineScope/MachineSelect";
import { LOCAL_NATIVE_MACHINE_KEY, machineKey } from "@/shared/machines";
import { canonicalSettingsAgentKind } from "@/renderer/components/providers/providerManifest";
import { normalizeAnalyticsProvider } from "@/shared/analytics/posthogPrivacy";
import { ExperimentalSettings } from "./parts/ExperimentalSettings";
import { ProfileSettings } from "./parts/ProfileSettings";
import { AppearanceSettings } from "./parts/AppearanceSettings";
import { BrowserSettings } from "./parts/BrowserSettings";
import { ImportSettings } from "./parts/ImportSettings";
import { UsageSettings } from "./parts/UsageSettings";
import { AudioSettings } from "./parts/AudioSettings";
import { GeneralSettings } from "./parts/GeneralSettings";
import { GitSettings } from "./parts/GitSettings";
import { WorktreeSettings } from "./parts/WorktreeSettings";
import { NotificationSettings } from "./parts/NotificationSettings";
import { PrivacySettings } from "./parts/PrivacySettings";
import { AISettings } from "./parts/AISettings";
import { AgentsOverviewSettings } from "./parts/AgentsOverviewSettings";
import { RemoteAccessSettings } from "./parts/RemoteAccessSettings";
import { RemoteServersSettings, type RemoteServersPageProps } from "./parts/RemoteServersSettings";
import { SearchSettings } from "./parts/SearchSettings";
import { ShortcutsSettings } from "./parts/ShortcutsSettings";
import { TerminalSettings } from "./parts/TerminalSettings";
import { ThreadSettings } from "./parts/ThreadSettings";
import { ArchivedThreadsSettings } from "./parts/ArchivedThreadsSettings";
import {
  ArchivedThreadsMachinePicker,
  LOCAL_ARCHIVE_MACHINE_ID,
  type ArchivedThreadsScopeProps,
} from "./parts/ArchivedThreadsMachinePicker";
import { ChangelogSettings } from "./parts/ChangelogSettings";
import { MemorySettings } from "./parts/MemorySettings";
import { AboutSettings } from "./parts/AboutSettings";
import { DevSettings } from "./parts/DevSettings";
import { McpServersSettings } from "./parts/McpServersSettings";
import { SkillsSettings } from "./parts/SkillsSettings";
import { PluginsSettings } from "./parts/PluginsSettings";
import { CrewsSettings } from "./parts/CrewsSettings";
import { SettingsSidebar } from "./parts/SettingsSidebar";
import { useSettingsSectionLabel } from "./parts/settingsNavigation";
import { MobileSettingsIndex } from "./parts/MobileSettingsIndex";
import { WorkspacesSettings } from "./parts/WorkspacesSettings";
import { SingleAgentSettings } from "./parts/SingleAgentSettings";
import { AgentsMachineBar } from "./parts/machineScope/AgentsMachineBar";
import { SettingsHostBar, UsageHostBar } from "./parts/machineScope/SettingsHostBar";
import { isAgentsSection, type SettingsSection } from "./parts/types";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSettingsHostServer, useSettingsHostStore } from "@/renderer/state/settingsHostStore";

type MobileSettingsScreen = "root" | "desktop" | "detail";
type MobileSettingsParent = "main" | "root" | "desktop";

// Rows of the compact "Desktop Settings" screen; a deep link into one of them
// returns to that screen instead of the device's own settings.
const DESKTOP_MOBILE_SECTIONS = new Set<SettingsSection>([
  "profile",
  "usage",
  "ai",
  "skills",
  "memory",
  "mcpServers",
  "plugins",
  "search",
  "threads",
  "acpRegistry",
  "agentsGeneral",
  "crews",
  "import",
  "worktrees",
  "git",
  "archived",
  "experimental",
]);

const SECTION_VIEWS: Partial<Record<SettingsSection, () => ReactNode>> = {
  profile: () => <ProfileSettings />,
  workspaces: () => <WorkspacesSettings />,
  general: () => <GeneralSettings />,
  audio: () => <AudioSettings />,
  appearance: () => <AppearanceSettings />,
  notifications: () => <NotificationSettings />,
  privacy: () => <PrivacySettings />,
  ai: () => <AISettings />,
  remoteAccess: () => <RemoteAccessSettings />,
  shortcuts: () => <ShortcutsSettings />,
  skills: () => <SkillsSettings />,
  memory: () => <MemorySettings />,
  browser: () => <BrowserSettings />,
  usage: () => <UsageSettings />,
  import: () => <ImportSettings />,
  changelog: () => <ChangelogSettings />,
  about: () => <AboutSettings />,
  dev: () => <DevSettings />,
};

const MACHINE_BACKED_SECTIONS = new Set<SettingsSection>([
  "archived",
  "profile",
  "agents",
  "agentsGeneral",
  "acpRegistry",
  "ai",
  "skills",
  "memory",
  "plugins",
  "usage",
  "import",
]);

/**
 * Bridge-rebound host pages on a remote client: switching hosts rebinds the
 * bridge and remounts these sections so they load the newly selected host.
 * Mixed client+host pages (Threads, Git, Terminal) receive host props directly
 * and stay mounted so client settings never reset when switching hosts.
 */
const HOST_SCOPED_SECTIONS = new Set<SettingsSection>([
  "profile",
  "ai",
  "skills",
  "memory",
  "usage",
  "import",
]);

function renderSection(
  activeSection: SettingsSection,
  onSectionChange: (section: SettingsSection) => void,
  onBackToAgents: () => void,
  onOpenDesktopSettings: (desktopId: string) => void,
  archiveScope: ArchivedThreadsScopeProps,
  mcpMachine: MachineDescriptor | undefined,
  hasMultipleHosts: boolean,
  remoteServerPage: RemoteServersPageProps,
): ReactNode {
  let section: ReactNode;
  // A paired host is reached through its own client; this client's bridge host
  // (including a remote client's host) answers the local path.
  const machineConnectionKey =
    mcpMachine?.ref.host === "remote" ? mcpMachine.ref.desktopId : undefined;
  const hostKey = mcpMachine?.desktopId ?? mcpMachine?.id ?? "local";
  const hostLabel =
    mcpMachine?.desktopId || (!isRemoteSession() && hasMultipleHosts)
      ? mcpMachine?.label
      : undefined;
  if (isAgentsOverviewSection(activeSection)) {
    section = (
      <AgentsOverviewSettings
        activeTab={activeSection === "acpRegistry" ? "registry" : "installed"}
        onSelectTab={(tab) => onSectionChange(tab === "registry" ? "acpRegistry" : "agentsGeneral")}
        onOpenAgentSettings={(kind) => onSectionChange(`agents:${kind}`)}
      />
    );
  } else if (activeSection.startsWith("agents:")) {
    section = (
      <SingleAgentSettings
        agentKind={activeSection.slice(7)}
        onOpenProfile={(kind) => onSectionChange(`agents:${kind}`)}
        onBackToAgents={onBackToAgents}
        onSelectAgent={(kind) => onSectionChange(`agents:${kind}`)}
      />
    );
  } else if (activeSection === "archived") {
    section = <ArchivedThreadsSettings {...archiveScope} />;
  } else if (activeSection === "plugins") {
    section = (
      <PluginsSettings
        key={hostKey}
        {...(machineConnectionKey ? { connectionKey: machineConnectionKey } : {})}
        {...(mcpMachine?.platform ? { hostPlatform: mcpMachine.platform } : {})}
      />
    );
  } else if (activeSection === "skills" && !isRemoteSession()) {
    section = (
      <SkillsSettings
        key={hostKey}
        {...(machineConnectionKey ? { connectionKey: machineConnectionKey } : {})}
        {...(mcpMachine?.platform ? { hostPlatform: mcpMachine.platform } : {})}
      />
    );
  } else if (activeSection === "ai" && !isRemoteSession()) {
    section = (
      <AISettings
        key={hostKey}
        {...(mcpMachine?.desktopId ? { connectionKey: mcpMachine.desktopId } : {})}
      />
    );
  } else if (activeSection === "import" && !isRemoteSession()) {
    section = (
      <ImportSettings
        key={hostKey}
        {...(machineConnectionKey ? { connectionKey: machineConnectionKey } : {})}
      />
    );
  } else if (activeSection === "mcpServers") {
    section = (
      <McpServersSettings
        key={hostKey}
        local={mcpMachine?.kind === "local" && !isRemoteSession()}
        {...(mcpMachine?.desktopId ? { connectionKey: mcpMachine.desktopId } : {})}
      />
    );
  } else if (activeSection === "terminal") {
    const target = mcpMachine?.desktopId
      ? { connectionKey: mcpMachine.desktopId }
      : { unavailable: mcpMachine?.kind !== "local" || isRemoteSession() };
    section = (
      <TerminalSettings
        {...target}
        {...(hostLabel ? { hostLabel } : {})}
        {...(mcpMachine?.platform ? { hostPlatform: mcpMachine.platform } : {})}
      />
    );
  } else if (activeSection === "git" || activeSection === "threads") {
    const target = mcpMachine?.desktopId
      ? { connectionKey: mcpMachine.desktopId }
      : { unavailable: mcpMachine?.kind !== "local" || isRemoteSession() };
    const Page = activeSection === "git" ? GitSettings : ThreadSettings;
    section = <Page {...target} {...(hostLabel ? { hostLabel } : {})} />;
  } else if (
    activeSection === "worktrees" ||
    activeSection === "search" ||
    activeSection === "experimental"
  ) {
    const target = mcpMachine?.desktopId
      ? { connectionKey: mcpMachine.desktopId }
      : { unavailable: mcpMachine?.kind !== "local" || isRemoteSession() };
    const Page =
      activeSection === "experimental"
        ? ExperimentalSettings
        : activeSection === "worktrees"
          ? WorktreeSettings
          : SearchSettings;
    section = <Page key={hostKey} {...target} />;
  } else if (activeSection === "memory" && !isRemoteSession()) {
    const target = mcpMachine?.desktopId
      ? { connectionKey: mcpMachine.desktopId }
      : mcpMachine && mcpMachine.kind !== "local"
        ? { unavailable: true }
        : {};
    section = <MemorySettings key={hostKey} {...target} />;
  } else if (activeSection === "crews") {
    const key = mcpMachine?.desktopId
      ? machineKey({ host: "remote", desktopId: mcpMachine.desktopId, env: mcpMachine.ref.env })
      : (mcpMachine?.id ?? "unavailable");
    section = <CrewsSettings key={key} machineKey={key} />;
  } else if (activeSection === "remoteServers") {
    section = (
      <RemoteServersSettings {...remoteServerPage} onOpenDesktopSettings={onOpenDesktopSettings} />
    );
  } else {
    section = SECTION_VIEWS[activeSection]?.() ?? null;
  }

  return MACHINE_BACKED_SECTIONS.has(activeSection) || activeSection.startsWith("agents:") ? (
    <BrowserRemoteConnectionGate
      allowOffline={activeSection === "profile" || activeSection === "archived"}
    >
      {section}
    </BrowserRemoteConnectionGate>
  ) : (
    section
  );
}

function isAgentsOverviewSection(section: SettingsSection): boolean {
  return section === "agentsGeneral" || section === "agents" || section === "acpRegistry";
}

function primarySettingsSection(section: SettingsSection): SettingsSection {
  if (section === "agents") return "agentsGeneral";
  return section.startsWith("agents:")
    ? `agents:${canonicalSettingsAgentKind(section.slice(7))}`
    : section;
}

export function settingsSectionProductProperties(activeSection: SettingsSection) {
  if (activeSection.startsWith("agents:")) {
    const provider = normalizeAnalyticsProvider(activeSection.slice(7));
    return {
      key: `settings:agent:${provider}`,
      properties: {
        provider,
        settings_section: "agent",
        settings_scope: "application",
      },
    };
  }
  return {
    key: `settings:${activeSection}`,
    properties: { settings_section: activeSection, settings_scope: "application" },
  };
}

export function SettingsOverlay(props: { onClose: () => void; onBack?: () => void }) {
  const { onClose, onBack = onClose } = props;
  const { t } = useLingui();
  const compactLayout = useCompactLayout();
  const requestedSection = usePanelStore((s) => s.settingsSection);
  const requestedAnchor = usePanelStore((s) => s.settingsAnchor);
  const requestedMachineId = usePanelStore((s) => s.settingsMachineId);
  const clearSettingsSection = usePanelStore((s) => s.clearSettingsSection);
  const setActiveSettingsSection = usePanelStore((s) => s.setActiveSettingsSection);
  const [activeSection, setActiveSection] = useState<SettingsSection>(
    primarySettingsSection((requestedSection as SettingsSection | null) ?? "general"),
  );
  const settingsSectionLabel = useSettingsSectionLabel(activeSection);
  // The token re-fires scrolling when the same setting is picked twice, after
  // the target section has mounted. Only this overlay owns the pending scroll.
  const [scrollTarget, setScrollTarget] = useState<{ anchor: string; token: number } | null>(
    requestedAnchor ? { anchor: requestedAnchor, token: 0 } : null,
  );
  const [mobileScreen, setMobileScreen] = useState<MobileSettingsScreen>(
    requestedSection === null ? "root" : "detail",
  );
  const [mobileDetailParent, setMobileDetailParent] = useState<MobileSettingsParent>(
    requestedSection === null ? "root" : "main",
  );
  const [mobileDesktopParent, setMobileDesktopParent] = useState<"root" | "connections">("root");
  const [mobileConnectionsParent, setMobileConnectionsParent] =
    useState<MobileSettingsParent>("root");
  const [archiveMachineId, setArchiveMachineId] = useState(LOCAL_ARCHIVE_MACHINE_ID);
  const remoteSession = isRemoteSession();
  const [mcpMachineId, setMcpMachineId] = useState(LOCAL_NATIVE_MACHINE_KEY);
  // The connection whose page is open under Remote Environments. Any section
  // navigation, including to Remote Environments itself, returns to the list.
  const [openServerKey, setOpenServerKey] = useState<string | null>(null);
  const [crewsMachineId, setCrewsMachineId] = useState(
    requestedSection === "crews" && requestedMachineId
      ? requestedMachineId
      : LOCAL_NATIVE_MACHINE_KEY,
  );
  const firstServer = useRemoteServersStore((state) => state.servers[0]);
  const chooseSettingsHost = useSettingsHostStore((state) => state.choose);
  const selectedDesktop = useSettingsHostServer() ?? firstServer;
  const archiveScope = remoteSession
    ? {
        machineId: selectedDesktop ? remoteConnectionKey(selectedDesktop) : "",
        onMachineChange: chooseSettingsHost,
      }
    : { machineId: archiveMachineId, onMachineChange: setArchiveMachineId };
  useProductViewTracking(
    {
      ...settingsSectionProductProperties(activeSection),
      seenEvent: "settings.section_seen",
      durationEvent: "settings.section_duration",
    },
    "settings",
  );
  // Apply a deep-link request (e.g. clicking a sidebar usage circle) and clear
  // it so it doesn't re-fire on the next open. The section switch derives
  // from the request, so it adjusts during render; clearing the request is a
  // store write and stays in the effect. Whether this is the launch-time
  // request selects the mobile parent — tracked in state (not a ref) so the
  // render phase can read it.
  const [prevRequestedSection, setPrevRequestedSection] = useState(requestedSection);
  const [prevRequestedAnchor, setPrevRequestedAnchor] = useState(requestedAnchor);
  const [prevRequestedMachineId, setPrevRequestedMachineId] = useState(requestedMachineId);
  const [hadInitialRequest, setHadInitialRequest] = useState(requestedSection !== null);
  if (
    prevRequestedSection !== requestedSection ||
    prevRequestedAnchor !== requestedAnchor ||
    prevRequestedMachineId !== requestedMachineId
  ) {
    setPrevRequestedSection(requestedSection);
    setPrevRequestedAnchor(requestedAnchor);
    setPrevRequestedMachineId(requestedMachineId);
    if (requestedSection) {
      if (requestedMachineId) {
        if (requestedSection === "crews") setCrewsMachineId(requestedMachineId);
        else setMcpMachineId(requestedMachineId);
      }
      setScrollTarget((prev) =>
        requestedAnchor ? { anchor: requestedAnchor, token: (prev?.token ?? 0) + 1 } : null,
      );
      const nextSection = primarySettingsSection(requestedSection as SettingsSection);
      setActiveSection(nextSection);
      setOpenServerKey(null);
      setMobileDetailParent(
        hadInitialRequest
          ? "main"
          : DESKTOP_MOBILE_SECTIONS.has(nextSection) || isAgentsSection(nextSection)
            ? "desktop"
            : "root",
      );
      setHadInitialRequest(false);
      setMobileScreen("detail");
    }
  }

  const changeMobileDesktop = (desktopId: string | null) => {
    if (desktopId) chooseSettingsHost(desktopId);
  };

  const isMachineScopedSection = isAgentsSection(activeSection);
  const selectedMachine = useSelectedMachine();
  const agentsScopeKey = `${agentManagementHostForMachine(selectedMachine).connectionKey ?? ""}:${selectedMachine.id}`;

  const detailScrollAreaRef = useRef<HTMLDivElement>(null);
  const agentsListScrollTopRef = useRef(0);
  const prevSectionForScrollRef = useRef<SettingsSection>(activeSection);
  const prevScopeForScrollRef = useRef(agentsScopeKey);

  useEffect(() => {
    setActiveSettingsSection(activeSection);
    if (requestedSection || requestedAnchor) clearSettingsSection();
  }, [
    activeSection,
    requestedSection,
    requestedAnchor,
    clearSettingsSection,
    setActiveSettingsSection,
  ]);

  useLayoutEffect(() => {
    const prev = prevSectionForScrollRef.current;
    const prevScope = prevScopeForScrollRef.current;
    prevSectionForScrollRef.current = activeSection;
    prevScopeForScrollRef.current = agentsScopeKey;
    if (prevScope !== agentsScopeKey || mobileScreen !== "detail") {
      agentsListScrollTopRef.current = 0;
      if (detailScrollAreaRef.current && prevScope !== agentsScopeKey) {
        detailScrollAreaRef.current.scrollTop = 0;
      }
    } else if (
      isAgentsOverviewSection(prev) &&
      isAgentsOverviewSection(activeSection) &&
      prev !== activeSection
    ) {
      agentsListScrollTopRef.current = 0;
      if (
        !scrollTarget &&
        detailScrollAreaRef.current &&
        detailScrollAreaRef.current.scrollTop > 48
      ) {
        detailScrollAreaRef.current.scrollTop = 0;
      }
    } else if (activeSection === "agentsGeneral" || activeSection === "agents") {
      if (prev.startsWith("agents:") && !scrollTarget && detailScrollAreaRef.current) {
        detailScrollAreaRef.current.scrollTop = agentsListScrollTopRef.current;
      }
    } else if (!activeSection.startsWith("agents:")) {
      agentsListScrollTopRef.current = 0;
    }
  }, [activeSection, agentsScopeKey, mobileScreen, scrollTarget]);

  const navigateToSection = useCallback(
    (section: SettingsSection, anchor?: string, parent: MobileSettingsParent = "root") => {
      const next = primarySettingsSection(section);
      setActiveSection(next);
      setOpenServerKey(null);
      setMobileDetailParent(parent);
      setMobileScreen("detail");
      if (anchor) {
        // Functional update mints the re-fire token without a ref, keeping this
        // callback ref-free so it can be passed down during render.
        setScrollTarget((prev) => ({ anchor, token: (prev?.token ?? 0) + 1 }));
      }
    },
    [],
  );

  // The list and a connection's page share one scroll area; each opens at its top.
  const prevOpenServerKeyRef = useRef(openServerKey);
  useLayoutEffect(() => {
    if (prevOpenServerKeyRef.current === openServerKey) return;
    prevOpenServerKeyRef.current = openServerKey;
    if (detailScrollAreaRef.current) detailScrollAreaRef.current.scrollTop = 0;
  }, [openServerKey]);

  const handleBackToAgents = useCallback(
    () => navigateToSection("agentsGeneral", undefined, mobileDetailParent),
    [navigateToSection, mobileDetailParent],
  );

  // After the target section mounts, scroll its anchor into view and flash it.
  // Runs on rAF (with a short retry) so the freshly-remounted row is in the DOM.
  useEffect(() => {
    if (!scrollTarget) return;
    const { anchor } = scrollTarget;
    let frames = 0;
    let raf = requestAnimationFrame(function tryScroll() {
      const el = document.querySelector<HTMLElement>(`[data-settings-anchor="${anchor}"]`);
      if (el) {
        if (typeof el.scrollIntoView === "function") {
          el.scrollIntoView({ behavior: "smooth", block: "start" });
        }
        el.classList.add("poracode-setting-highlight");
        el.addEventListener(
          "animationend",
          () => el.classList.remove("poracode-setting-highlight"),
          { once: true },
        );
        setScrollTarget(null);
        return;
      }
      if (frames++ < 4) {
        raf = requestAnimationFrame(tryScroll);
      } else {
        setScrollTarget(null);
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [scrollTarget]);

  const machines = useMachines();
  const projectMachines = useAgentsScopeMachines(machines);
  const crewsMachines = useAgentsScopeMachines(machines, crewsMachineId);
  const hosts = machines.filter((machine) => machine.ref.env.kind === "native");
  const hasWindowsHost =
    hosts.some((machine) => machine.platform === "win32") || (!remoteSession && isWindows());
  const crewScope = activeSection === "crews";
  const scopedMachines = crewScope ? crewsMachines : hosts;
  // On a remote session, the bridge host always occupies LOCAL_NATIVE_MACHINE_KEY;
  // keeping non-Crew host sections bound to it shares selection with SettingsHostBar
  // and avoids stale "remote:<id>" state after switching hosts elsewhere.
  const scopedMachineId = crewScope
    ? crewsMachineId
    : remoteSession
      ? LOCAL_NATIVE_MACHINE_KEY
      : mcpMachineId;
  const mcpMachine = scopedMachines.find((machine) => machine.id === scopedMachineId);
  const showMcpHostBar =
    (activeSection === "mcpServers" ||
      activeSection === "plugins" ||
      crewScope ||
      activeSection === "git" ||
      activeSection === "worktrees" ||
      activeSection === "search" ||
      activeSection === "experimental" ||
      activeSection === "threads" ||
      (activeSection === "terminal" && hasWindowsHost) ||
      (!remoteSession &&
        (activeSection === "memory" ||
          activeSection === "skills" ||
          activeSection === "ai" ||
          activeSection === "import"))) &&
    (scopedMachines.length > 1 || (scopedMachines.length === 1 && !mcpMachine));
  const scopeBar =
    activeSection === "archived" ? (
      <FloatingScopeBar>
        <ArchivedThreadsMachinePicker {...archiveScope} />
      </FloatingScopeBar>
    ) : isMachineScopedSection ? (
      <AgentsMachineBar />
    ) : showMcpHostBar ? (
      <FloatingScopeBar>
        <MachineSelect
          machines={scopedMachines}
          value={scopedMachineId}
          onChange={(machine) => {
            if (crewScope) {
              setCrewsMachineId(machine.id);
            } else if (remoteSession) {
              if (machine.ref.host === "remote") chooseSettingsHost(machine.ref.desktopId);
            } else {
              setMcpMachineId(machine.id);
            }
          }}
        />
      </FloatingScopeBar>
    ) : remoteSession && HOST_SCOPED_SECTIONS.has(activeSection) ? (
      <SettingsHostBar />
    ) : !remoteSession && activeSection === "usage" ? (
      <UsageHostBar />
    ) : null;
  // Mirrors the bars' own render condition: a floating pill only appears once
  // there is a second machine (or host) to pick, and only then does the scroll
  // area need to reserve room so its last rows are not covered by it.
  const showsScopeBar =
    scopeBar !== null &&
    (isMachineScopedSection ? projectMachines.length > 1 : showMcpHostBar || hosts.length > 1);
  const remountsOnRemoteHostChange =
    HOST_SCOPED_SECTIONS.has(activeSection) ||
    activeSection === "archived" ||
    isMachineScopedSection;
  const section = renderSection(
    activeSection,
    (nextSection) => navigateToSection(nextSection, undefined, mobileDetailParent),
    handleBackToAgents,
    (desktopId) => {
      changeMobileDesktop(desktopId);
      setMobileConnectionsParent(mobileDetailParent);
      setMobileDesktopParent("connections");
      setMobileScreen("desktop");
    },
    archiveScope,
    mcpMachine,
    hosts.length > 1,
    {
      openServerKey,
      onOpenServer: setOpenServerKey,
    },
  );
  const showMobileDesktopPicker =
    compactLayout && remoteSession && selectedDesktop !== undefined && mobileScreen === "desktop";
  const openSchedules = useAppStore((state) => state.openSchedules);
  const connectionsBackDepth =
    mobileConnectionsParent === "main" ? 0 : mobileConnectionsParent === "desktop" ? 2 : 1;
  const internalMobileBackDepth = !compactLayout
    ? 0
    : mobileScreen === "desktop"
      ? mobileDesktopParent === "connections"
        ? connectionsBackDepth + 1
        : 1
      : mobileScreen === "detail" && mobileDetailParent !== "main"
        ? (mobileDetailParent === "desktop"
            ? mobileDesktopParent === "connections"
              ? connectionsBackDepth + 2
              : 2
            : 1) + (activeSection.startsWith("agents:") || activeSection === "acpRegistry" ? 1 : 0)
        : 0;
  const stepInternalSettingsBack = () => {
    if (mobileScreen === "desktop") {
      if (mobileDesktopParent === "connections") {
        setActiveSection("remoteServers");
        setMobileDetailParent(mobileConnectionsParent);
        setMobileDesktopParent("root");
        setMobileScreen("detail");
      } else {
        setMobileScreen("root");
      }
      return;
    }
    if (mobileScreen === "detail" && mobileDetailParent !== "main") {
      if (activeSection.startsWith("agents:") || activeSection === "acpRegistry") {
        navigateToSection("agentsGeneral", undefined, mobileDetailParent);
      } else {
        setMobileScreen(mobileDetailParent);
      }
    }
  };
  useMobileBackHandler(
    internalMobileBackDepth > 0,
    stepInternalSettingsBack,
    internalMobileBackDepth,
  );
  const detailTitle = (() => {
    if (isAgentsOverviewSection(activeSection)) {
      return t`Agents`;
    }
    if (activeSection === "remoteServers") return t`Connections`;
    return settingsSectionLabel ?? t`Settings`;
  })();
  const compactTitle =
    mobileScreen === "root"
      ? t`Settings`
      : mobileScreen === "desktop"
        ? t`Desktop Settings`
        : detailTitle;

  const mobileIndex = (
    <MobileSettingsIndex
      screen={mobileScreen === "desktop" ? "desktop" : "device"}
      hasDesktop={!remoteSession || selectedDesktop !== undefined}
      showArchived={!remoteSession || selectedDesktop !== undefined}
      onOpenDesktop={() => {
        setMobileDesktopParent("root");
        setMobileScreen("desktop");
      }}
      onOpenSchedules={() => {
        onClose();
        openSchedules();
      }}
      onOpenSection={(nextSection) =>
        navigateToSection(nextSection, undefined, mobileScreen === "desktop" ? "desktop" : "root")
      }
    />
  );

  const saveAgentsListScroll =
    activeSection === "agentsGeneral" || activeSection === "agents"
      ? (event: React.SyntheticEvent<HTMLDivElement>) => {
          agentsListScrollTopRef.current = event.currentTarget.scrollTop;
        }
      : undefined;

  const scrollSectionKey = isAgentsOverviewSection(activeSection)
    ? "agentsOverview"
    : activeSection;

  const detailContent = compactLayout ? (
    <div className="relative flex h-full min-h-0 flex-col">
      <div
        ref={detailScrollAreaRef}
        key={
          remoteSession && selectedDesktop && remountsOnRemoteHostChange
            ? `${scrollSectionKey}:${remoteConnectionKey(selectedDesktop)}`
            : scrollSectionKey
        }
        data-settings-scroll-area="true"
        onScroll={saveAgentsListScroll}
        onPointerDownCapture={saveAgentsListScroll}
        className={`m-settings__body relative${
          showsScopeBar
            ? showMobileDesktopPicker
              ? " m-settings__body--with-double-bar"
              : " m-settings__body--with-scope"
            : ""
        }`}
      >
        {section}
      </div>
      {showsScopeBar ? (
        <div
          className={
            showMobileDesktopPicker
              ? "m-settings__scope m-settings__scope--lifted"
              : "m-settings__scope"
          }
        >
          {scopeBar}
        </div>
      ) : null}
    </div>
  ) : (
    <div className="relative flex h-full min-h-0 flex-col">
      <div
        ref={detailScrollAreaRef}
        // Bridge-rebound host pages remount when the remote host changes so
        // they read the newly bound host; client-only and mixed pages stay
        // mounted so client controls do not reset when switching hosts.
        key={
          remoteSession && selectedDesktop && remountsOnRemoteHostChange
            ? `${scrollSectionKey}:${remoteConnectionKey(selectedDesktop)}`
            : scrollSectionKey
        }
        data-settings-scroll-area="true"
        onScroll={saveAgentsListScroll}
        onPointerDownCapture={saveAgentsListScroll}
        className={`relative min-h-0 flex-1 overflow-y-auto px-6 pt-4 [overflow-anchor:none] [scrollbar-gutter:stable] ${
          showsScopeBar ? "pb-20" : "pb-8"
        }`}
      >
        {section}
      </div>
      {/* Floats over the scroll area rather than living in the section's
          flow, so it keeps its position and state across section remounts. */}
      {scopeBar}
    </div>
  );

  const pageContent = compactLayout && mobileScreen !== "detail" ? mobileIndex : detailContent;
  const scopedPageContent =
    showMobileDesktopPicker && selectedDesktop ? (
      <div className="m-machine-scoped-content relative h-full min-h-0">
        {/* The index page (`.m-page`) takes its height from this flex column and
            scrolls inside it, clear of the floating host toolbar. In a block
            wrapper it grows past the viewport and its last rows get clipped. */}
        <div key={remoteConnectionKey(selectedDesktop)} className="flex h-full min-h-0 flex-col">
          {pageContent}
        </div>
        <MobileMachineToolbar
          desktopId={remoteConnectionKey(selectedDesktop)}
          onDesktopChange={changeMobileDesktop}
        />
      </div>
    ) : (
      pageContent
    );

  return (
    <PageLayout
      title={t`Settings`}
      compactHome={false}
      compactTitle={compactTitle}
      onCompactBack={() => {
        if (internalMobileBackDepth > 0 && consumeTopMobileBackHandler()) return;
        onBack();
      }}
      mobileNavigation
      sidebar={
        <SettingsSidebar
          activeSection={activeSection}
          onSectionChange={navigateToSection}
          onClose={onClose}
        />
      }
      content={scopedPageContent}
    />
  );
}
