import { Play, Plus, Terminal, Trash2, X } from "lucide-react";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { useLingui } from "@lingui/react/macro";
import type { TerminalSize } from "@/shared/contracts";
import { useDevTerminalStore, type TerminalTab } from "@/renderer/state/devTerminalStore";
import { PanelHeaderProjectName } from "@/renderer/components/layout/PanelHeaderProjectName";
import {
  panelHeaderIconButtonClass,
  panelHeaderRowClass,
} from "@/renderer/components/layout/sidebarChrome";
import { handleKeyActivate } from "@/renderer/utils/a11y";
import { TerminalSurfaces } from "./TerminalSurfaces";
import { handleTerminalTabArrowKeys } from "./terminalTabKeyNav";

export function RightTerminalLayout<T extends TerminalTab>(props: {
  tabs: T[];
  projectTabs: T[];
  activeScopeLabel: string | undefined;
  selectedTabId: string;
  activeTab: T | undefined;
  focusRequestId: number;
  markTabActive: (tabId: string) => void;
  updateTabTitle: (tabId: string, title: string) => void;
  fadeStyle: { opacity: number; transition: string };
  emptyState: React.ReactNode;
  hideHeader: boolean | undefined;
  handleCloseTab: (tab: T) => void;
  handleSelectionChange: (key: string | number) => void;
  onTerminalResize?: (terminalId: string, size: TerminalSize) => void;
  onTerminalExited?: (terminalId: string, exitCode: number | null) => void;
  visible?: boolean;
}) {
  const { t } = useLingui();
  const {
    tabs,
    projectTabs,
    activeScopeLabel,
    selectedTabId,
    activeTab,
    focusRequestId,
    markTabActive,
    updateTabTitle,
    fadeStyle,
    emptyState,
    hideHeader,
    handleCloseTab,
    handleSelectionChange,
    onTerminalResize,
    onTerminalExited,
    visible = true,
  } = props;
  const runningTabs = useDevTerminalStore((state) => state.runningTabs);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--content-background)]" style={fadeStyle}>
      {!hideHeader && activeScopeLabel && (
        <div className={panelHeaderRowClass}>
          <PanelHeaderProjectName name={activeScopeLabel} maxWidthClass="max-w-full flex-1" />
          <button
            type="button"
            className={panelHeaderIconButtonClass}
            aria-label={t`Close terminal`}
            title={t`Close terminal`}
            onClick={() => useDevTerminalStore.getState().closePanel()}
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}
      <div
        role="tablist"
        aria-orientation="horizontal"
        aria-label={t`Terminal tabs`}
        className="flex shrink-0 items-center gap-1 overflow-x-auto px-2 pb-1 pt-1.5"
      >
        {projectTabs.map((tab) => {
          const isSelected = selectedTabId === tab.id;
          const isRunningAction = Boolean(tab.runActionId) && Boolean(runningTabs[tab.id]);
          const tabIcon = tab.runActionId ? (
            isRunningAction ? (
              <PixelLoader size="xs" className="text-accent" aria-hidden />
            ) : (
              <Play className="size-3.5 shrink-0 text-accent" aria-hidden />
            )
          ) : (
            <Terminal className="size-3.5 shrink-0 opacity-70" aria-hidden />
          );

          return (
            <div
              key={tab.id}
              role="tab"
              tabIndex={isSelected ? 0 : -1}
              aria-selected={isSelected}
              {...(tab.runActionId
                ? {
                    "aria-label": isRunningAction
                      ? t`${tab.title}, Running`
                      : t`${tab.title}, Idle`,
                  }
                : {})}
              onClick={() => handleSelectionChange(tab.id)}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                handleKeyActivate(e, () => handleSelectionChange(tab.id));
                handleTerminalTabArrowKeys(e, {
                  orientation: "horizontal",
                  tabIds: projectTabs.map((projectTab) => projectTab.id),
                  currentId: selectedTabId,
                  onSelect: handleSelectionChange,
                });
              }}
              className={`group flex max-w-[160px] shrink-0 cursor-default items-center gap-1.5 rounded-3xl px-2.5 py-1 text-left text-xs outline-none transition-colors focus-visible:focus-ring ${
                isSelected
                  ? "bg-[var(--row-active)] text-foreground"
                  : "text-muted hover:bg-[var(--row-hover)] hover:text-foreground"
              }`}
            >
              {tabIcon}
              <span className="min-w-0 flex-1 truncate" title={tab.title}>
                {tab.title}
              </span>
              <button
                className="ml-auto flex size-4 shrink-0 items-center justify-center rounded-full text-muted opacity-0 transition hover:bg-[var(--row-hover)] hover:text-danger group-hover:opacity-100 focus-visible:opacity-100"
                aria-label={t`Close tab`}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  handleCloseTab(tab);
                }}
                tabIndex={-1}
                type="button"
              >
                <Trash2 className="size-3" />
              </button>
            </div>
          );
        })}
        <button
          type="button"
          role="tab"
          aria-selected={false}
          aria-label={t`New terminal`}
          title={t`New terminal`}
          onClick={() => handleSelectionChange("__add__")}
          className="flex shrink-0 cursor-default items-center gap-1.5 rounded-3xl px-2.5 py-1 text-left text-xs text-muted outline-none transition-colors hover:bg-[var(--row-hover)] hover:text-foreground focus-visible:focus-ring"
        >
          <Plus className="size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 truncate">{t`New`}</span>
        </button>
      </div>

      <div className="relative flex min-h-0 flex-1 px-2 pb-2 pt-1">
        <div className="relative min-h-0 min-w-0 flex-1">
          <TerminalSurfaces
            tabs={tabs}
            selectedTabId={selectedTabId}
            activeTab={activeTab}
            focusRequestId={focusRequestId}
            markTabActive={markTabActive}
            updateTabTitle={updateTabTitle}
            visible={visible}
            {...(onTerminalResize ? { onTerminalResize } : {})}
            {...(onTerminalExited ? { onTerminalExited } : {})}
          />
          {emptyState}
        </div>
      </div>
    </div>
  );
}
