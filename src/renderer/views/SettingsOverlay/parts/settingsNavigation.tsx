import {
  Archive,
  Bell,
  Bot,
  Boxes,
  Box,
  Cable,
  Download,
  FlaskConical,
  TestTubes,
  FolderGit2,
  Gauge,
  GitFork,
  Globe,
  Info,
  Keyboard,
  Layers,
  Megaphone,
  Mic,
  MessageSquare,
  Palette,
  Puzzle,
  QrCode,
  Search,
  Server,
  ShieldCheck,
  Settings2,
  Sparkles,
  Brain,
  TerminalSquare,
  UserRound,
  UsersRound,
} from "lucide-react";
import type { ReactNode } from "react";
import { useLingui } from "@lingui/react/macro";
import {
  experimentalSectionAvailable,
  useExperimentalRuntime,
} from "@/renderer/state/experimentalRuntime";
import { isDevApp, isRemoteSession } from "@/renderer/bridge";
import { hasClientCapability } from "@/renderer/clientRuntime";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";
import { isRetiredPickerKind } from "@/renderer/components/providers/providerManifest";
import { getSettingsInstalledAgents } from "@/shared/agentStatus";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import type { SettingsSection } from "./types";

export interface SettingsDestination {
  id: SettingsSection;
  icon: ReactNode;
  label: string;
}

// Sections a remote (PWA) client hides: each one changes the desktop machine
// itself (telemetry consent, its embedded browser, app updates) or drives an
// Electron-only service (the remote-access server). Every host-backed page —
// the Agents tree, Skills, MCP servers, plugins, search and thread defaults —
// reaches the paired host through the bridge, so the remote client shows it.
// Single source of truth for both the collapsed icon rail and the expanded list.
const DESKTOP_ONLY_SECTIONS = new Set<SettingsSection>([
  "privacy",
  "remoteAccess",
  "remoteServers",
  "browser",
  "about",
]);

// Subset shared with the native iOS app's home shortcuts (`DeviceSettingsDestination`,
// pinned by protocol/remote/v3/fixtures/client-home-shortcuts.json). Web/PWA
// offers every visible Settings page as a client sidebar shortcut; native apps
// adopt destinations in this list alongside their native screens.
const NATIVE_REMOTE_SHORTCUT_SECTIONS: ReadonlySet<SettingsSection> = new Set<SettingsSection>([
  "profile",
  "workspaces",
  "general",
  "appearance",
  "audio",
  "notifications",
  "terminal",
  "git",
  "worktrees",
  "archived",
  "agentsGeneral",
  "ai",
  "memory",
  "crews",
  "usage",
  "import",
  "remoteServers",
  "changelog",
]);

/** Whether this client shows `id`; the sidebar and every settings search share it. */
export function isSettingsSectionVisible(id: SettingsSection, remoteSession: boolean): boolean {
  if (id === "experimental")
    return isDevApp() || experimentalSectionAvailable(useExperimentalRuntime.getState());
  return (
    (id !== "remoteAccess" || hasClientCapability("localBackend")) &&
    (!remoteSession ||
      !DESKTOP_ONLY_SECTIONS.has(id) ||
      (id === "remoteServers" && hasClientCapability("manageRemoteEnvironments")))
  );
}

/** Whether `id` may be pinned as a sidebar shortcut on this web/desktop client. */
export function isSettingsShortcutVisible(id: SettingsSection, remoteSession: boolean): boolean {
  return isSettingsSectionVisible(id, remoteSession);
}

/** Whether `id` is part of the narrower shortcut catalog shared with native mobile apps. */
export function isNativeRemoteShortcutVisible(id: SettingsSection): boolean {
  return isSettingsSectionVisible(id, true) && NATIVE_REMOTE_SHORTCUT_SECTIONS.has(id);
}

export function useShowExperimentalSettings(devMode: boolean) {
  const available = useExperimentalRuntime(experimentalSectionAvailable);
  return devMode || available;
}

export function useSettingsNavigation() {
  const { t } = useLingui();
  const devMode = isDevApp();
  const experimental = useShowExperimentalSettings(devMode);
  const remoteSession = isRemoteSession();
  const isSectionVisible = (id: SettingsSection) => isSettingsSectionVisible(id, remoteSession);

  // Grouped section model — single source of truth for sidebar order in both
  // the expanded list (with group headers) and the collapsed icon rail. The
  // "agents" group is special: its first row is the expandable agents tree,
  // followed by its plain sections.
  const sectionGroups: { id: string; label: string; sections: SettingsDestination[] }[] = [
    {
      id: "personal",
      label: t`Personal`,
      sections: [
        { id: "profile", icon: <UserRound className="size-4" />, label: t`Profile` },
        { id: "workspaces", icon: <Layers className="size-4" />, label: t`Workspaces` },
        { id: "general", icon: <Settings2 className="size-4" />, label: t`General` },
        { id: "appearance", icon: <Palette className="size-4" />, label: t`Appearance` },
        { id: "audio", icon: <Mic className="size-4" />, label: t`Audio` },
        { id: "notifications", icon: <Bell className="size-4" />, label: t`Notifications` },
        { id: "privacy", icon: <ShieldCheck className="size-4" />, label: t`Privacy` },
        { id: "shortcuts", icon: <Keyboard className="size-4" />, label: t`Shortcuts` },
      ],
    },
    {
      id: "workspace",
      label: t`Workspace`,
      sections: [
        { id: "terminal", icon: <TerminalSquare className="size-4" />, label: t`Terminal` },
        { id: "threads", icon: <MessageSquare className="size-4" />, label: t`Threads` },
        { id: "git", icon: <GitFork className="size-4" />, label: t`Git` },
        { id: "worktrees", icon: <FolderGit2 className="size-4" />, label: t`Worktrees` },
        { id: "search", icon: <Search className="size-4" />, label: t`Search` },
        { id: "browser", icon: <Globe className="size-4" />, label: t`Browser` },
        { id: "archived", icon: <Archive className="size-4" />, label: t`Archived Threads` },
      ],
    },
    {
      id: "agents",
      label: t`Agents`,
      sections: [
        {
          id: "ai",
          icon: <Sparkles className="size-4" />,
          label: t({
            message: "AI Helpers",
            comment:
              "Settings section: AI helper features (commit messages, thread titles, conflict resolution)",
          }),
        },
        { id: "skills", icon: <Box className="size-4" />, label: t`Skills` },
        { id: "memory", icon: <Brain className="size-4" />, label: t`Memory` },
        { id: "mcpServers", icon: <Cable className="size-4" />, label: t`MCP Servers` },
        { id: "plugins", icon: <Puzzle className="size-4" />, label: t`Plugins` },
        { id: "crews", icon: <UsersRound className="size-4" />, label: t`Crews` },
        {
          id: "usage",
          icon: <Gauge className="size-4" />,
          label: t({
            message: "Provider Usage",
            comment: "Settings section: provider usage and quota dashboard",
          }),
        },
        {
          id: "import",
          icon: <Download className="size-4" />,
          label: t({
            message: "Import",
            comment: "Settings section: import existing CLI sessions as threads",
          }),
        },
      ],
    },
    {
      id: "remote",
      label: t`Remote`,
      sections: [
        { id: "remoteAccess", icon: <QrCode className="size-4" />, label: t`Remote Access` },
        { id: "remoteServers", icon: <Server className="size-4" />, label: t`Remote Environments` },
      ],
    },
    {
      id: "about",
      label: t`About`,
      sections: [
        { id: "changelog", icon: <Megaphone className="size-4" />, label: t`Changelog` },
        { id: "about", icon: <Info className="size-4" />, label: t`About` },
        ...(experimental
          ? [
              {
                id: "experimental" as const,
                icon: <TestTubes className="size-4" />,
                label: t`Experimental`,
              },
            ]
          : []),
        ...(devMode
          ? [
              {
                id: "dev" as SettingsSection,
                icon: <FlaskConical className="size-4" />,
                label: t({ message: "Dev", comment: "Settings section: developer/debug tools" }),
              },
            ]
          : []),
      ],
    },
  ];

  return { sectionGroups, isSectionVisible };
}

/**
 * Every page the Settings area can open, in navigation order, with the Agents
 * tree pages leading their group. The one source of page icons and titles.
 */
function useSettingsDestinations(): SettingsDestination[] {
  const { t } = useLingui();
  const { sectionGroups } = useSettingsNavigation();
  const statuses = useAgentStatusesStore((state) => state.agentStatuses);
  const wslStatuses = useAgentStatusesStore((state) => state.wslAgentStatuses);
  const agentPages: SettingsDestination[] = [
    {
      id: "agentsGeneral",
      icon: <Bot className="size-4" />,
      label: t`Agents · General`,
    },
    {
      id: "acpRegistry",
      icon: <Boxes className="size-4" />,
      label: t`Agent Registry`,
    },
    ...getSettingsInstalledAgents(statuses, wslStatuses)
      .filter((agent) => !isRetiredPickerKind(agent.kind))
      .map((agent) => ({
        id: `agents:${agent.kind}` as const,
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
  return sectionGroups.flatMap((group) => [
    ...(group.id === "agents" ? agentPages : []),
    ...group.sections,
  ]);
}

/**
 * Settings pages offered as sidebar shortcuts on this desktop or web/PWA client:
 * every page visible in Settings can be pinned locally on this device.
 */
export function useSettingsShortcutDestinations(): SettingsDestination[] {
  const remoteSession = isRemoteSession();
  return useSettingsDestinations().filter((page) =>
    isSettingsShortcutVisible(page.id, remoteSession),
  );
}

/** Narrower remote Settings shortcut catalog shared with the native iOS app fixture. */
export function useNativeRemoteShortcutDestinations(): SettingsDestination[] {
  return useSettingsDestinations().filter((page) => isNativeRemoteShortcutVisible(page.id));
}

/** Title of any page the Settings overlay can open, pinned as a shortcut or not. */
export function useSettingsSectionLabel(id: SettingsSection): string | undefined {
  return useSettingsDestinations().find((page) => page.id === id)?.label;
}
