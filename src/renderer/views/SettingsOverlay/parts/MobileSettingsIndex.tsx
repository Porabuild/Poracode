import { Button } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import {
  Archive,
  Bell,
  Bot,
  Box,
  CalendarClock,
  ChevronRight,
  Cable,
  CircleUserRound,
  Download,
  FolderGit2,
  Gauge,
  GitFork,
  Keyboard,
  LifeBuoy,
  MessageSquare,
  MonitorCog,
  Mic,
  Palette,
  Puzzle,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  Brain,
  TerminalSquare,
  TestTubes,
  UsersRound,
  type LucideIcon,
} from "lucide-react";
import { isRemoteSession, readBridge } from "@/renderer/bridge";
import { useShowExperimentalSettings } from "./settingsNavigation";
import type { SettingsSection } from "./types";

function MobileSettingsRow(props: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly hint?: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const Icon = props.icon;

  return (
    <Button
      fullWidth
      variant="ghost"
      className="m-more-row"
      {...(props.disabled !== undefined ? { isDisabled: props.disabled } : {})}
      onPress={props.onPress}
    >
      <span className="m-more-row__icon">
        <Icon className="size-4" />
      </span>
      <span className="m-more-row__body">
        <strong>{props.label}</strong>
        {props.hint ? <span>{props.hint}</span> : null}
      </span>
      <ChevronRight className="size-4 shrink-0 text-muted" />
    </Button>
  );
}

export function MobileSettingsIndex(props: {
  readonly screen: "device" | "desktop";
  readonly hasDesktop: boolean;
  readonly showArchived: boolean;
  readonly onOpenDesktop: () => void;
  readonly onOpenSchedules: () => void;
  readonly onOpenSection: (section: SettingsSection) => void;
}) {
  const { t } = useLingui();
  // Skills, MCP servers, plugins, search and thread defaults belong to the host
  // that runs the agents, so like Crews and Git they live with the paired
  // host's pages. Keybindings act on this device's keyboard and stay local.
  const remote = isRemoteSession();
  const showExperimental = useShowExperimentalSettings(readBridge()?.isDev === true);

  if (props.screen === "desktop") {
    const rows: Array<{
      key: string;
      icon: LucideIcon;
      label: string;
      hint?: string;
      onPress: () => void;
    }> = [
      {
        key: "profile",
        icon: CircleUserRound,
        label: t`Profile`,
        hint: t`Identity and usage stats`,
        onPress: () => props.onOpenSection("profile"),
      },
      {
        key: "usage",
        icon: Gauge,
        label: t`Provider Usage`,
        hint: t`Tracking and display`,
        onPress: () => props.onOpenSection("usage"),
      },
      {
        key: "schedules",
        icon: CalendarClock,
        label: t`Automations`,
        hint: t`Automated tasks on this desktop`,
        onPress: props.onOpenSchedules,
      },
      {
        key: "ai",
        icon: Sparkles,
        label: t`AI Helpers`,
        hint: t`Title, commit, and conflict models`,
        onPress: () => props.onOpenSection("ai"),
      },
      {
        key: "skills",
        icon: Box,
        label: t`Skills`,
        hint: t`Shared skills across agents`,
        onPress: () => props.onOpenSection("skills"),
      },
      {
        key: "memory",
        icon: Brain,
        label: t`Memory`,
        hint: t`Shared notes across providers`,
        onPress: () => props.onOpenSection("memory"),
      },
      {
        key: "mcpServers",
        icon: Cable,
        label: t`MCP Servers`,
        hint: t`Configured MCP servers`,
        onPress: () => props.onOpenSection("mcpServers"),
      },
      {
        key: "plugins",
        icon: Puzzle,
        label: t`Plugins`,
        hint: t`Skill and MCP bundles`,
        onPress: () => props.onOpenSection("plugins"),
      },
      {
        key: "agentsGeneral",
        icon: Bot,
        label: t`Agents`,
        hint: t`Installed agents, registry, and model order`,
        onPress: () => props.onOpenSection("agentsGeneral"),
      },
      {
        key: "crews",
        icon: UsersRound,
        label: t`Crews`,
        hint: t`Saved crews for the model picker`,
        onPress: () => props.onOpenSection("crews"),
      },
      {
        key: "import",
        icon: Download,
        label: t`Import sessions`,
        onPress: () => props.onOpenSection("import"),
      },
    ];

    if (remote) {
      rows.push({
        key: "git",
        icon: GitFork,
        label: t`Git`,
        hint: t`Pull request defaults`,
        onPress: () => props.onOpenSection("git"),
      });
    }

    rows.push(
      {
        key: "worktrees",
        icon: FolderGit2,
        label: t`Worktrees`,
        hint: t`Storage location and base folder`,
        onPress: () => props.onOpenSection("worktrees"),
      },
      {
        key: "threads",
        icon: MessageSquare,
        label: t`Threads`,
        hint: t`Follow-up and archive behavior`,
        onPress: () => props.onOpenSection("threads"),
      },
      {
        key: "search",
        icon: Search,
        label: t`Search`,
        hint: t`File search exclusions`,
        onPress: () => props.onOpenSection("search"),
      },
    );

    if (showExperimental) {
      rows.push({
        key: "experimental",
        icon: TestTubes,
        label: t`Experimental`,
        onPress: () => props.onOpenSection("experimental"),
      });
    }
    if (props.showArchived) {
      rows.push({
        key: "archived",
        icon: Archive,
        label: t`Archived Threads`,
        hint: t`Restore or delete`,
        onPress: () => props.onOpenSection("archived"),
      });
    }

    return (
      <div className="m-page">
        <div className="m-settings-group">
          <div className="m-settings-group__head">
            <span>{t`Edits the paired desktop and syncs back to it.`}</span>
          </div>
          <div className="m-more-list">
            {rows.map((row) => (
              <MobileSettingsRow
                key={row.key}
                icon={row.icon}
                label={row.label}
                {...(row.hint !== undefined ? { hint: row.hint } : {})}
                onPress={row.onPress}
              />
            ))}
          </div>
        </div>
      </div>
    );
  }

  const sections: Array<{
    section: SettingsSection;
    icon: LucideIcon;
    label: string;
    hint: string;
  }> = [
    {
      section: "general",
      icon: Settings2,
      label: t`General`,
      hint: remote ? t`Language, home scope, and shortcuts` : t`Thread defaults and home scope`,
    },
    {
      section: "appearance",
      icon: Palette,
      label: t`Appearance`,
      hint: t`Theme and chat font size`,
    },
    {
      section: "audio",
      icon: Mic,
      label: t`Audio`,
      hint: t`Microphone and voice input backend`,
    },
    {
      section: "notifications",
      icon: Bell,
      label: t`Notifications`,
      hint: t`Alerts when threads need you`,
    },
    {
      section: "terminal",
      icon: TerminalSquare,
      label: t`Terminal`,
      hint: t`Fonts and scrolling`,
    },
    {
      section: "shortcuts",
      icon: Keyboard,
      label: t`Shortcuts`,
      hint: t`Keyboard shortcuts on this device`,
    },
    ...(remote
      ? []
      : [
          {
            section: "git" as const,
            icon: GitFork,
            label: t`Git`,
            hint: t`Review presentation`,
          },
        ]),
  ];

  return (
    <div className="m-page">
      <div className="m-settings-group">
        <div className="m-settings-group__head">
          <span>{t`Stored on this device; the desktop keeps its own values.`}</span>
        </div>
        <div className="m-more-list">
          {sections.map((section) => (
            <MobileSettingsRow
              key={section.section}
              icon={section.icon}
              label={section.label}
              hint={section.hint}
              onPress={() => props.onOpenSection(section.section)}
            />
          ))}
          {/* The hint is one truncated line on a phone; the index it opens names the host. */}
          <MobileSettingsRow
            icon={MonitorCog}
            label={t`Desktop Settings`}
            hint={
              remote
                ? t`Agents, skills, MCP, plugins, usage, and more`
                : t`Automations, agents, skills, MCP, plugins, and more`
            }
            disabled={!props.hasDesktop}
            onPress={props.onOpenDesktop}
          />
          <MobileSettingsRow
            icon={ShieldCheck}
            label={t`Privacy Policy`}
            onPress={() => void readBridge().openExternal("https://poracode.com/privacy")}
          />
          <MobileSettingsRow
            icon={LifeBuoy}
            label={t`Support`}
            onPress={() => void readBridge().openExternal("https://poracode.com/support")}
          />
        </div>
      </div>
    </div>
  );
}
