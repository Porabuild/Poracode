// Isolated main-shell chrome fixture using production Poracode renderer parts.
import { Button } from "@heroui/react";
import { ProjectAvatar } from "../../../../src/renderer/components/common/ProjectIcon";
import { WorkspaceIcon } from "../../../../src/renderer/components/workspace/WorkspaceIcon";
import { providerMarks } from "./artmarks-assets";
import { resolvedAsset } from "./filemarks";
import {
  ArrowUpDown,
  Bug,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  ChevronsDown,
  CircleCheck,
  Ellipsis,
  Globe,
  ChevronsUpDown,
  Folder,
  FolderPlus,
  GitPullRequest,
  House,
  ListFilter,
  MessageSquare,
  PanelLeft,
  PanelLeftClose,
  Plus,
  Search,
  Settings2,
  TerminalSquare,
} from "lucide-react";
import { BrandWordmark } from "../../../../src/renderer/components/common/BrandWordmark";
import { DiffStat } from "../../../../src/renderer/components/common/DiffStat";
import { FileStatusBadge } from "../../../../src/renderer/components/common/FileStatusBadge";
import { PathDisplay } from "../../../../src/renderer/components/common/PathDisplay";
import {
  SidebarButton,
  sidebarRowClass,
} from "../../../../src/renderer/components/common/SidebarButton";
import { MobilePageHeader } from "../../../../src/renderer/components/layout/MobilePageHeader";
import { UnifiedRightPanel } from "../../../../src/renderer/components/layout/UnifiedRightPanel";
import { MobileCircleButton } from "../../../../src/renderer/components/mobileComposer/MobileCircleButton";
import { ThreadActionIconButton } from "../../../../src/renderer/components/thread/ThreadActionIconButton";

const headerButtonClass = "size-6 min-w-0 text-muted hover:text-foreground";

function HeaderActionButton({ label, children }) {
  return (
    <Button isIconOnly aria-label={label} size="sm" variant="ghost" className={headerButtonClass}>
      {children}
    </Button>
  );
}

function SidebarHeader({ native }) {
  return (
    <div
      className={`poracode-overlay-header flex h-8 shrink-0 items-center gap-3 bg-[var(--sidebar-panel-background)] ${
        native ? "pl-3 pr-2 pt-0.5" : "px-2"
      }`}
    >
      <div className="flex min-h-0 min-w-0 flex-1 items-center gap-1.5">
        {native ? <div className="w-[68px] shrink-0" /> : null}
        <button
          type="button"
          aria-label="Poracode"
          className="poracode-sidebar-wordmark poracode-overlay-header__controls shrink-0 leading-none text-muted transition-colors hover:text-foreground"
        >
          <BrandWordmark className="text-sm text-foreground" />
        </button>
        <div className="poracode-overlay-header__controls flex items-center gap-1.5">
          <HeaderActionButton label="Search">
            <Search className="size-3.5" />
          </HeaderActionButton>
          <HeaderActionButton label="Add project">
            <FolderPlus className="size-3.5" />
          </HeaderActionButton>
          <HeaderActionButton label="List options">
            <ArrowUpDown className="size-3.5" />
          </HeaderActionButton>
          <HeaderActionButton label="Open browser">
            <Globe className="size-3.5" />
          </HeaderActionButton>
          {native && (
            <HeaderActionButton label="Terminal">
              <TerminalSquare className="size-3.5" />
            </HeaderActionButton>
          )}
        </div>
      </div>
    </div>
  );
}

function ThreadRow({ label, active = false }) {
  return (
    <SidebarButton
      size="xs"
      icon={<MessageSquare className="size-3.5 shrink-0" />}
      label={label}
      isActive={active}
    />
  );
}

function SectionHeading({ label, icon, expanded = true }) {
  return (
    <SidebarButton
      icon={
        expanded ? (
          <ChevronRight className="size-3.5 shrink-0 rotate-90 text-muted" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0 text-muted" />
        )
      }
      label={
        <span className="flex items-center gap-1.5">
          {icon}
          <span className="truncate text-xs font-semibold text-foreground">{label}</span>
        </span>
      }
      className="poracode-sidebar-project-nudge !pl-1"
    />
  );
}

function SidebarFooter() {
  return (
    <div className="shrink-0 space-y-1 border-t border-[var(--hairline)] pt-2 pb-2">
      <button type="button" className={sidebarRowClass()} aria-label="Switch workspace">
        <span className="flex size-4 shrink-0 items-center justify-center">
          <WorkspaceIcon icon="briefcase" className="size-4 text-muted" />
        </span>
        <div className="min-w-0">
          <span className="block truncate text-left">Work</span>
        </div>
        <span className="flex shrink-0 items-center">
          <ChevronsUpDown className="size-3.5 text-muted" />
        </span>
      </button>
      <div className="max-h-[35vh] space-y-1 overflow-y-auto">
        <SidebarButton icon={<GitPullRequest className="size-4" />} label="Pull requests" />
        <SidebarButton icon={<CalendarClock className="size-4" />} label="Automations" />
      </div>
      <div className="flex items-center gap-1">
        <div className="min-w-0 flex-1">
          <SidebarButton icon={<Settings2 className="size-4" />} label="Settings" />
        </div>
      </div>
      <div className="flex items-center gap-1">
        <div className="min-w-0 flex-1">
          <SidebarButton icon={<PanelLeftClose className="size-4" />} label="Hide sidebar" />
        </div>
        <SidebarButton iconOnly icon={<Bug className="size-4" />} label="Send feedback" />
        <SidebarButton
          iconOnly
          icon={<ChevronsDown className="size-4" />}
          label="Collapse footer"
        />
      </div>
    </div>
  );
}

function ExpandedSidebar({ native }) {
  return (
    <aside
      className="poracode-sidebar-aside relative flex shrink-0 flex-col overflow-hidden bg-[var(--sidebar-panel-background)]"
      style={{ width: 350, minWidth: 350 }}
    >
      <SidebarHeader native={native} />
      <div className="poracode-sidebar-body min-h-0 flex-1 overflow-hidden">
        <div className="poracode-main-sidebar relative h-full">
          <div
            className="flex h-full min-h-0 min-w-0 flex-col gap-3 px-2 pb-0 pt-0"
            style={{ minWidth: 240 }}
          >
            <div className="-mr-2 min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto pr-2 [scrollbar-gutter:stable]">
              <div className="space-y-4">
                <section className="space-y-0.5">
                  <SectionHeading
                    label="Home"
                    icon={<House className="size-3.5 shrink-0 text-muted" />}
                  />
                </section>
                <section className="space-y-0.5">
                  <SectionHeading
                    label="Poracode"
                    icon={<Folder className="size-3.5 shrink-0 text-muted" />}
                  />
                  <ThreadRow label="Refine shell chrome" active />
                  <ThreadRow label="Polish file rows" />
                  <ThreadRow label="Audit compact dock" />
                </section>
              </div>
            </div>
            <SidebarFooter />
          </div>
        </div>
      </div>
    </aside>
  );
}

function CollapsedRail({ native }) {
  return (
    <aside className="poracode-sidebar-aside relative flex w-12 shrink-0 flex-col overflow-hidden bg-[var(--sidebar-panel-background)]">
      {native ? <div className="h-8 shrink-0" /> : null}
      <div
        className={`flex min-h-0 flex-1 flex-col items-start gap-2 pl-2 pb-0 ${
          native ? "pt-0" : "pt-2"
        }`}
      >
        <div className="flex shrink-0 flex-col gap-0.5">
          <SidebarButton iconOnly icon={<House className="size-3.5" />} label="Home" isActive />
          <SidebarButton iconOnly icon={<Search className="size-3.5" />} label="Search" />
          <SidebarButton iconOnly icon={<Globe className="size-3.5" />} label="Browser" />
          {native && (
            <SidebarButton
              iconOnly
              icon={<TerminalSquare className="size-3.5" />}
              label="Terminal"
            />
          )}
          <SidebarButton iconOnly icon={<Plus className="size-3.5" />} label="New thread" />
        </div>
        <div className="min-h-0 w-full flex-1" />
        <div className="flex shrink-0 flex-col gap-1 border-t border-[var(--hairline)] pt-2 pb-2 pr-2">
          <SidebarButton iconOnly icon={<Settings2 className="size-4" />} label="Settings" />
          <SidebarButton iconOnly icon={<PanelLeft className="size-4" />} label="Show sidebar" />
        </div>
      </div>
    </aside>
  );
}

function ThreadMark() {
  const { Icon } = providerMarks.find((row) => row.provider);
  return <Icon className="size-3.5" tone="inactive" />;
}

function CenterTopBar() {
  return (
    <div className="poracode-overlay-header flex h-8 shrink-0 items-center gap-2 bg-[var(--content-background)] px-2">
      <ProjectAvatar projectId="kit-project" fallbackName="Poracode" />
      <span className="text-xs text-muted">Poracode</span>
      <span className="text-xs text-muted">/</span>
      <ThreadMark />
      <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
        Refine shell chrome
      </span>
      <div className="flex shrink-0 items-center">
        <ThreadActionIconButton aria-label="Mark done" className="text-muted hover:text-foreground">
          <CircleCheck className="size-3.5" />
        </ThreadActionIconButton>
        <ThreadActionIconButton
          aria-label="Thread actions"
          className="text-muted hover:text-foreground"
        >
          <Ellipsis className="size-3.5" />
        </ThreadActionIconButton>
      </div>
    </div>
  );
}

const editorLines = [
  "export function shellChrome() {",
  "  return {",
  '    sidebar: "expanded",',
  '    rail: "collapsed",',
  '    center: "editor",',
  '    tools: "right",',
  "  };",
  "}",
];

function EditorDocument() {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--content-background)]">
      <CenterTopBar />
      <div className="min-h-0 flex-1 overflow-hidden px-4 py-3">
        <div
          className="text-xs leading-5 text-foreground"
          style={{ fontFamily: '"Geist Mono", monospace' }}
        >
          {editorLines.map((line, index) => (
            <div key={index} className="flex h-5 items-center">
              <span className="w-7 shrink-0 text-right text-muted">{index + 1}</span>
              <span className="whitespace-pre pl-3">{line}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function spokenFileLabel(path, insertions, deletions) {
  const slash = path.lastIndexOf("/");
  const base = path.slice(slash + 1);
  const dir = path.slice(0, Math.max(0, slash));
  return `${base} ${dir}${insertions > 0 ? ` +${insertions}` : ""}${deletions > 0 ? ` -${deletions}` : ""}`;
}

function FileListRow({ path, insertions, deletions, selected = false }) {
  return (
    <button
      type="button"
      aria-label={spokenFileLabel(path, insertions, deletions)}
      className={`group flex w-full cursor-default items-center gap-1.5 rounded-3xl px-2 py-1 text-left text-xs transition-colors ${
        selected
          ? "bg-[var(--row-active)] text-foreground"
          : "text-muted hover:bg-[var(--row-hover)] hover:text-foreground"
      }`}
    >
      <img alt="" className="size-4 shrink-0" src={resolvedAsset(path.split("/").at(-1), false)} />
      <PathDisplay
        path={path}
        measureOverflow={false}
        className="flex-1"
        dirClassName="text-muted"
        trailing={<FileStatusBadge status="M" />}
      />
      <span className="relative w-14 shrink-0">
        <DiffStat
          className="flex items-center justify-end gap-0.5 text-[10px] leading-4 font-medium tabular-nums"
          insertions={insertions}
          deletions={deletions}
        />
      </span>
    </button>
  );
}

function FileSheetContent({ rows, heading, count }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="min-h-0 flex-1 overflow-hidden px-2 pt-1 pb-2">
        {heading ? (
          <div className="flex min-h-7 items-center gap-1 px-2 py-1 text-xs font-medium text-muted">
            <ChevronDown className="size-3" />
            <span>{heading}</span>
            <span className="font-normal tabular-nums text-muted">{count}</span>
          </div>
        ) : null}
        <div className="flex flex-col gap-px">
          {rows.map((row) => (
            <FileListRow key={row.path} {...row} />
          ))}
        </div>
      </div>
    </div>
  );
}

const gitRows = [
  {
    path: "src/renderer/components/layout/sidebarChrome.ts",
    insertions: 7,
    deletions: 2,
    selected: false,
  },
  {
    path: "src/renderer/views/Sidebar.tsx",
    insertions: 18,
    deletions: 4,
  },
  { path: "src/renderer/styles.css", insertions: 42, deletions: 6 },
];

const fileRows = [
  {
    path: "src/renderer/components/layout/UnifiedRightPanel.tsx",
    insertions: 6,
    deletions: 1,
  },
  {
    path: "src/renderer/views/MainView/parts/MainPageLayout.tsx",
    insertions: 2,
    deletions: 0,
  },
];

function RightPanel() {
  return (
    <section
      className="flex h-full shrink-0 flex-col bg-[var(--content-background)]"
      style={{ width: 480, minWidth: 480 }}
    >
      <UnifiedRightPanel
        activeTab="git"
        splitTab="files"
        splitPlacement="bottom"
        projectName="Poracode"
        terminalContent={null}
        browserContent={null}
        usageContent={null}
        notesContent={null}
        gitContent={<FileSheetContent rows={gitRows} heading="Changes" count={3} />}
        filesContent={<FileSheetContent rows={fileRows} />}
        onTabChange={() => {}}
        onCloseSplit={() => {}}
        onClose={() => {}}
      />
    </section>
  );
}

function DesktopScene({ native }) {
  return (
    <div className="poracode-shell flex h-full min-h-0 w-full overflow-hidden bg-background text-foreground">
      <CollapsedRail native={native} />
      <ExpandedSidebar native={native} />
      <EditorDocument />
      <RightPanel />
    </div>
  );
}

function CompactRow({ title, active = false }) {
  return (
    <div className="relative w-full pb-0.5">
      <SidebarButton
        className="poracode-sidebar-thread-row"
        size="xs"
        density="compact"
        icon={<MessageSquare className="size-3.5 shrink-0" />}
        label={
          <span className="flex flex-col gap-0.5 pr-0.5">
            <span className="flex h-[18px] items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate">{title}</span>
            </span>
            <span className="flex h-[18px] items-center gap-1.5">
              <span className="flex min-w-0 flex-1 items-center gap-1 text-[10px] leading-4 text-muted">
                <ProjectAvatar projectId="kit-project" fallbackName="Poracode" size="xs" />
                <span className="truncate">Poracode</span>
              </span>
            </span>
          </span>
        }
        isActive={active}
      />
    </div>
  );
}

function CompactScene() {
  return (
    <div
      className="poracode-shell flex h-full min-h-0 w-full overflow-hidden bg-background text-foreground"
      data-compact-layout
      data-mobile-navigation
      data-mobile-home
    >
      <div className="poracode-main-sidebar relative h-full w-full">
        <div
          className="flex h-full min-h-0 min-w-0 flex-col gap-3 px-2 pb-0 pt-0"
          style={{ minWidth: 240 }}
        >
          <div className="poracode-overlay-header shrink-0">
            <MobilePageHeader
              variant="home"
              title="Poracode"
              titleNode={<BrandWordmark className="text-sm text-foreground" />}
              onTitleClick={() => {}}
              trailing={
                <MobileCircleButton aria-label="Filter threads" onPress={() => {}}>
                  <ListFilter className="size-5" />
                </MobileCircleButton>
              }
            />
          </div>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="m-home-scroll">
              <CompactRow title="Refine shell chrome" active />
              <CompactRow title="Draft hero states" />
              <CompactRow title="Tune compact dock" />
              <CompactRow title="Review split panes" />
            </div>
            <div className="m-home-compose-actions">
              <MobileCircleButton aria-label="Search" onPress={() => {}}>
                <Search className="size-5" />
              </MobileCircleButton>
              <MobileCircleButton aria-label="More" onPress={() => {}}>
                <Ellipsis className="size-5" />
              </MobileCircleButton>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function Chrome({ compact, native, disabled }) {
  return (
    <fieldset
      inert={disabled}
      disabled={disabled}
      style={{
        width: "100%",
        height: "100%",
        padding: 0,
        margin: 0,
        border: 0,
        minWidth: 0,
        minHeight: 0,
      }}
    >
      {compact ? <CompactScene /> : <DesktopScene native={native} />}
    </fieldset>
  );
}
