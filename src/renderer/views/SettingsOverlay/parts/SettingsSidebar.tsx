import { ArrowLeft, Bot, Boxes, PanelLeft, PanelLeftClose, Search } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useLingui } from "@lingui/react/macro";
import { useFindFocusStore } from "@/renderer/state/findFocusStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useSelectedMachine } from "@/renderer/state/machines";
import { useHostSetting } from "@/renderer/state/pairedHostSettings";
import { useHostAgentStatusPools } from "@/renderer/hooks/useHostAgentStatuses";
import { agentManagementHostForMachine } from "@/renderer/components/providers/settings/agentManagementHost";
import { isRetiredPickerKind } from "@/renderer/components/providers/providerManifest";
import { agentStatusNeedsAuthAttention } from "@/shared/agentSelection";
import { getSettingsInstalledAgents } from "@/shared/agentStatus";
import {
  overlaySidebarColumnClass,
  overlaySidebarSurfaceClass,
  sidebarBodyScrollClass,
  sidebarControlStackClass,
  sidebarFooterNavClass,
  sidebarIconRailClass,
  sidebarIconRailFooterClass,
} from "@/renderer/components/layout/sidebarChrome";
import { useScrollFade } from "@/renderer/hooks/useScrollFade";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import { SidebarButton } from "@/renderer/components/common";
import { EmptyState } from "@/renderer/components/common/EmptyState";
import { useSidebar } from "@/renderer/views/MainView/parts/AppShell/AppShell";
import { SIDEBAR_MIN_WIDTH } from "@/renderer/views/MainView/parts/AppShell/parts/useResizablePanels";
import { isDevApp, isRemoteSession, isWindows } from "@/renderer/bridge";
import { useSettingsNavigation } from "./settingsNavigation";
import { searchSettings } from "./settingsSearchIndex";
import { isAgentsSection, type SettingsSection } from "./types";

type SearchRow =
  | { kind: "section"; key: string; section: SettingsSection; icon: ReactNode; label: string }
  | {
      kind: "setting";
      key: string;
      section: SettingsSection;
      anchor: string;
      icon: ReactNode;
      sectionLabel: string;
      primary: string;
    };

type SectionMeta = { id: SettingsSection; icon: ReactNode; label: string };

/**
 * Settings navigation row. The section list is long (5 groups, ~25 rows), so
 * every row here uses the compact density to keep the whole list reachable
 * without scrolling.
 */
function SettingsNavButton(props: React.ComponentProps<typeof SidebarButton>) {
  return <SidebarButton density="compact" {...props} />;
}

/**
 * A settings-search result row: a small section "eyebrow" (icon + section name)
 * above the matched setting text (its title, or a description snippet when only
 * the description matched). Clicking navigates to the section and scrolls to the
 * setting.
 */
function SettingsSearchResultRow(props: {
  icon: ReactNode;
  sectionLabel: string;
  primary: string;
  onPress: () => void;
}) {
  return (
    <button
      type="button"
      onClick={props.onPress}
      className="flex w-full flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--row-hover)]"
    >
      <span className="flex items-center gap-1.5 text-[11px] text-muted [&_svg]:size-3">
        <span className="flex size-3 shrink-0 items-center justify-center">{props.icon}</span>
        <span className="truncate">{props.sectionLabel}</span>
      </span>
      <span className="truncate text-sm text-foreground">{props.primary}</span>
    </button>
  );
}

export function SettingsSidebar(props: {
  activeSection: SettingsSection;
  onSectionChange: (section: SettingsSection, anchor?: string) => void;
  onClose: () => void;
}) {
  const { activeSection, onSectionChange, onClose } = props;
  const { t } = useLingui();
  const { isCollapsed, collapse, expand } = useSidebar();
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const { setScrollContainer, scrollFadeStyle } = useScrollFade<HTMLDivElement>({
    contentRef: scrollContentRef,
    maxFadePx: 10,
  });
  const isAgentsActive = isAgentsSection(activeSection);
  const selectedMachine = useSelectedMachine();
  const agentsConnectionKey = agentManagementHostForMachine(selectedMachine).connectionKey;
  const { windows: agentStatuses, wsl: wslAgentStatuses } =
    useHostAgentStatusPools(agentsConnectionKey);
  const disabledAgents = useHostSetting(agentsConnectionKey, "disabledAgents") ?? [];
  const disabledSet = new Set(disabledAgents);
  const attentionDescriptionId = useId();
  const hasAttention = [...agentStatuses, ...wslAgentStatuses].some(
    (status) =>
      !isRetiredPickerKind(status.kind) &&
      !disabledSet.has(status.kind) &&
      agentStatusNeedsAuthAttention(status),
  );
  const devMode = isDevApp();
  // A remote (PWA) session reaches its host through the bridge, so it lists the
  // same host-backed pages as the desktop: Agents, Skills, MCP servers, and
  // plugins act on the paired host. Only the pages that change the desktop
  // machine itself stay hidden (see DESKTOP_ONLY_SECTIONS).
  const remoteSession = isRemoteSession();
  const hasRemoteWindowsHost = useRemoteServersStore((state) =>
    state.servers.some((server) => server.platform === "win32"),
  );
  const hasWindowsHost = (!remoteSession && isWindows()) || hasRemoteWindowsHost;

  const openAgents = () => {
    onSectionChange("agentsGeneral");
  };

  // Section filter for the expanded sidebar (driven by the global Find command).
  const [sectionFilter, setSectionFilter] = useState("");
  const sectionFilterRef = useRef<HTMLInputElement>(null);
  const settingsFocusToken = useFindFocusStore((state) => state.settingsFocusToken);
  const lastSettingsFocusToken = useRef(settingsFocusToken);
  useEffect(() => {
    if (settingsFocusToken === lastSettingsFocusToken.current) return;
    lastSettingsFocusToken.current = settingsFocusToken;
    if (isCollapsed) expand();
    sectionFilterRef.current?.focus();
    sectionFilterRef.current?.select();
  }, [settingsFocusToken, isCollapsed, expand]);
  const { sectionGroups, isSectionVisible } = useSettingsNavigation();

  // Desktop-only sections drop out of their group on remote sessions; a group
  // whose rows are all hidden renders nothing at all, header included.
  const visibleGroups = sectionGroups
    .map((group) => ({
      ...group,
      hasAgentsLink: group.id === "agents",
      sections: group.sections.filter((section) => isSectionVisible(section.id)),
    }))
    .filter((group) => group.hasAgentsLink || group.sections.length > 0);

  // When the filter has a query, the section list is replaced by a flat results
  // list that also surfaces individual settings and installed agents/profiles.
  const query = sectionFilter.trim();
  const needle = query.toLowerCase();
  const searchRows: SearchRow[] = [];
  if (query !== "") {
    const installedAgents = getSettingsInstalledAgents(agentStatuses, wslAgentStatuses).filter(
      (agent) => !isRetiredPickerKind(agent.kind),
    );
    const agentSearchMeta: SectionMeta[] = [
      { id: "agentsGeneral", icon: <Bot className="size-4" />, label: t`Agents` },
      { id: "acpRegistry", icon: <Boxes className="size-4" />, label: t`Agent Registry` },
      ...installedAgents.map((agent) => ({
        id: `agents:${agent.kind}` as SettingsSection,
        icon: (
          <ProviderIcon
            kind={agent.kind}
            icon={agent.icon}
            fallbackLabel={agent.label}
            className="size-4"
          />
        ),
        label: agent.label,
      })),
    ];
    const sectionMetaList: SectionMeta[] = sectionGroups.flatMap((group) =>
      group.id === "agents" ? [...agentSearchMeta, ...group.sections] : group.sections,
    );
    const settingMatches = searchSettings(query, t, {
      devMode,
      remoteSession,
      windows: hasWindowsHost,
    });
    const matchesBySection = new Map<string, typeof settingMatches>();
    for (const match of settingMatches) {
      const list = matchesBySection.get(match.section) ?? [];
      list.push(match);
      matchesBySection.set(match.section, list);
    }
    for (const meta of sectionMetaList) {
      if (!isSectionVisible(meta.id)) continue;
      if (meta.label.toLowerCase().includes(needle)) {
        searchRows.push({
          kind: "section",
          key: `s:${meta.id}`,
          section: meta.id,
          icon: meta.icon,
          label: meta.label,
        });
      }
      for (const match of matchesBySection.get(meta.id) ?? []) {
        searchRows.push({
          kind: "setting",
          key: `a:${match.anchor}`,
          section: meta.id,
          anchor: match.anchor,
          icon: meta.icon,
          sectionLabel: meta.label,
          primary: match.snippet ?? match.title,
        });
      }
    }
  }

  return (
    <div className={`relative h-full ${overlaySidebarSurfaceClass}`}>
      {hasAttention ? (
        <span id={attentionDescriptionId} className="sr-only">
          {t`Agents need attention`}
        </span>
      ) : null}
      {isCollapsed && (
        <div className={sidebarIconRailClass()}>
          <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto">
            {visibleGroups.map((group, groupIndex) => (
              <div key={group.id} className={groupIndex > 0 ? "space-y-0.5 pt-2" : "space-y-0.5"}>
                {group.hasAgentsLink && (
                  <SettingsNavButton
                    iconOnly
                    icon={
                      <span className="relative flex size-4 items-center justify-center">
                        <Bot className="size-4" />
                        {hasAttention ? (
                          <span
                            aria-hidden="true"
                            className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-warning"
                          />
                        ) : null}
                      </span>
                    }
                    label={t`Agents`}
                    tooltip={hasAttention ? t`Agents need attention` : undefined}
                    ariaDescribedBy={hasAttention ? attentionDescriptionId : undefined}
                    isActive={isAgentsActive}
                    onPress={openAgents}
                  />
                )}
                {group.sections.map((section) => (
                  <SettingsNavButton
                    key={section.id}
                    iconOnly
                    icon={section.icon}
                    label={section.label}
                    isActive={activeSection === section.id}
                    onPress={() => onSectionChange(section.id)}
                  />
                ))}
              </div>
            ))}
          </div>
          <div className={sidebarIconRailFooterClass}>
            <SettingsNavButton
              iconOnly
              icon={<ArrowLeft className="size-4" />}
              label={t`Return to app`}
              onPress={onClose}
            />
            <SettingsNavButton
              iconOnly
              icon={<PanelLeft className="size-4" />}
              label={t`Show sidebar`}
              onPress={expand}
            />
          </div>
        </div>
      )}

      <div
        className={`${overlaySidebarColumnClass} transition-opacity duration-150 ${isCollapsed ? "invisible opacity-0" : "opacity-100 delay-100"}`}
        style={{ minWidth: SIDEBAR_MIN_WIDTH }}
      >
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Transparent, sidebar-item-shaped filter: no opaque fill/border so the
              translucent sidebar glass shows through; hover/focus use the same
              translucent row overlays as SidebarButton. A <label> lets a click
              anywhere (incl. icon/padding) focus the input natively. */}
          <div className={sidebarControlStackClass}>
            <label
              data-poracode-find-scope="settings"
              className="flex cursor-text items-center gap-2 rounded-3xl px-2 py-1.5 text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground focus-within:bg-[var(--row-active)] focus-within:text-foreground focus-within:focus-ring"
            >
              <Search className="size-4 shrink-0" />
              <input
                ref={sectionFilterRef}
                className="poracode-borderless-field min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted"
                placeholder={t`Search settings`}
                value={sectionFilter}
                onChange={(event) => setSectionFilter(event.target.value)}
                {...(sectionFilter ? { "data-overlay-escape-owner": "" } : {})}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && sectionFilter) {
                    event.preventDefault();
                    event.stopPropagation();
                    setSectionFilter("");
                  }
                }}
              />
            </label>
          </div>
          <div
            ref={setScrollContainer}
            className={sidebarBodyScrollClass()}
            style={scrollFadeStyle}
          >
            <div ref={scrollContentRef}>
              {query !== "" ? (
                <div className="space-y-0.5">
                  {searchRows.length === 0 ? (
                    <EmptyState density="compact">{t`No results`}</EmptyState>
                  ) : (
                    searchRows.map((row) =>
                      row.kind === "section" ? (
                        <SettingsNavButton
                          key={row.key}
                          icon={row.icon}
                          label={row.label}
                          isActive={activeSection === row.section}
                          onPress={() => onSectionChange(row.section)}
                        />
                      ) : (
                        <SettingsSearchResultRow
                          key={row.key}
                          icon={row.icon}
                          sectionLabel={row.sectionLabel}
                          primary={row.primary}
                          onPress={() => onSectionChange(row.section, row.anchor)}
                        />
                      ),
                    )
                  )}
                </div>
              ) : (
                <div className="space-y-0.5">
                  {visibleGroups.map((group, groupIndex) => (
                    <div
                      key={group.id}
                      className={groupIndex > 0 ? "space-y-0.5 pt-2.5" : "space-y-0.5"}
                    >
                      <p className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted/70">
                        {group.label}
                      </p>
                      {group.hasAgentsLink && (
                        <SettingsNavButton
                          icon={<Bot className="size-4" />}
                          label={t`Agents`}
                          ariaDescribedBy={hasAttention ? attentionDescriptionId : undefined}
                          suffix={
                            hasAttention ? (
                              <span
                                aria-hidden="true"
                                className="size-2 shrink-0 rounded-full bg-warning"
                              />
                            ) : null
                          }
                          isActive={isAgentsActive}
                          onPress={openAgents}
                        />
                      )}
                      {group.sections.map((section) => (
                        <SettingsNavButton
                          key={section.id}
                          icon={section.icon}
                          label={section.label}
                          isActive={activeSection === section.id}
                          onPress={() => onSectionChange(section.id)}
                        />
                      ))}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Footer rows keep the default density (not the compact one the section
            list uses) so they line up with the main sidebar's own 32px footer rows. */}
        <div className={sidebarFooterNavClass}>
          <SidebarButton
            icon={<ArrowLeft className="size-4" />}
            label={t`Return to app`}
            onPress={onClose}
          />
          <SidebarButton
            icon={<PanelLeftClose className="size-4" />}
            label={t`Hide sidebar`}
            onPress={collapse}
          />
        </div>
      </div>
    </div>
  );
}
