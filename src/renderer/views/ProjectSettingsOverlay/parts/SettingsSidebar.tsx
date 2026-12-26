import {
  ArrowLeft,
  Brain,
  Cable,
  Box,
  FolderGit2,
  GitFork,
  PanelLeft,
  PanelLeftClose,
  Play,
  Puzzle,
  Search,
  Settings2,
} from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import {
  overlaySidebarColumnClass,
  overlaySidebarSurfaceClass,
  sidebarBodyScrollClass,
  sidebarFooterNavClass,
  sidebarIconRailClass,
  sidebarIconRailFooterClass,
} from "@/renderer/components/layout/sidebarChrome";
import { SidebarButton } from "@/renderer/components/common";
import { useScrollFade } from "@/renderer/hooks/useScrollFade";
import { useSidebar } from "@/renderer/views/MainView/parts/AppShell/AppShell";
import { SIDEBAR_MIN_WIDTH } from "@/renderer/views/MainView/parts/AppShell/parts/useResizablePanels";
import type { ProjectSettingsSection } from "./types";

export function SettingsSidebar(props: {
  activeSection: ProjectSettingsSection;
  onSectionChange: (section: ProjectSettingsSection) => void;
  /** The project has repositories besides its own. */
  hasRepositories: boolean;
  onClose: () => void;
}) {
  const { activeSection, onSectionChange, onClose } = props;
  const { t } = useLingui();
  const { isCollapsed, collapse, expand } = useSidebar();
  const { setScrollContainer, scrollFadeStyle } = useScrollFade<HTMLDivElement>({
    maxFadePx: 10,
  });

  const sections: { id: ProjectSettingsSection; icon: React.ReactNode; label: string }[] = [
    { id: "general", icon: <Settings2 className="size-4" />, label: t`General` },
    ...(props.hasRepositories
      ? [
          {
            id: "repositories" as const,
            icon: <FolderGit2 className="size-4" />,
            label: t`Repositories`,
          },
        ]
      : []),
    { id: "worktrees", icon: <GitFork className="size-4" />, label: t`Worktrees` },
    { id: "actions", icon: <Play className="size-4" />, label: t`Actions` },
    { id: "skills", icon: <Box className="size-4" />, label: t`Skills` },
    { id: "memory", icon: <Brain className="size-4" />, label: t`Memory` },
    { id: "mcp", icon: <Cable className="size-4" />, label: t`MCP Servers` },
    { id: "plugins", icon: <Puzzle className="size-4" />, label: t`Plugins` },
    { id: "search", icon: <Search className="size-4" />, label: t`Search` },
  ];

  return (
    <div className={`relative h-full ${overlaySidebarSurfaceClass}`}>
      {isCollapsed && (
        <div className={sidebarIconRailClass()}>
          <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto">
            {sections.map((s) => (
              <SidebarButton
                key={s.id}
                iconOnly
                icon={s.icon}
                label={s.label}
                isActive={activeSection === s.id}
                onPress={() => onSectionChange(s.id)}
              />
            ))}
          </div>
          <div className={sidebarIconRailFooterClass}>
            <SidebarButton
              iconOnly
              icon={<ArrowLeft className="size-4" />}
              label={t`Return to app`}
              onPress={onClose}
            />
            <SidebarButton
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
        <div ref={setScrollContainer} className={sidebarBodyScrollClass()} style={scrollFadeStyle}>
          <div className="space-y-0.5">
            {sections.map((s) => (
              <SidebarButton
                key={s.id}
                icon={s.icon}
                label={s.label}
                isActive={activeSection === s.id}
                onPress={() => onSectionChange(s.id)}
              />
            ))}
          </div>
        </div>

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
