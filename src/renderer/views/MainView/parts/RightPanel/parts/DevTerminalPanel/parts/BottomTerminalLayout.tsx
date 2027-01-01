import { ChevronDown, Columns2, Play, Plus, Terminal, Trash2 } from "lucide-react";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { useLingui } from "@lingui/react/macro";
import type { TerminalSize } from "@/shared/contracts";
import { useDevTerminalStore, type TerminalTab } from "@/renderer/state/devTerminalStore";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { ContextMenu } from "@/renderer/components/common/ContextMenu";
import { PanelHeaderProjectName } from "@/renderer/components/layout/PanelHeaderProjectName";
import {
  panelFloatingIconButtonClass,
  panelHeaderRowClass,
} from "@/renderer/components/layout/sidebarChrome";
import { handleKeyActivate } from "@/renderer/utils/a11y";
import { TerminalSurfaces } from "./TerminalSurfaces";
import { handleTerminalTabArrowKeys } from "./terminalTabKeyNav";
import {
  BOTTOM_TERMINAL_SIDEBAR_MAX_WIDTH,
  BOTTOM_TERMINAL_SIDEBAR_MIN_WIDTH,
  useBottomTerminalSidebarResize,
} from "./useBottomTerminalSidebarResize";

export function BottomTerminalLayout<T extends TerminalTab>(props: {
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
  handleCloseTab: (tab: T) => void;
  handleCloseSplit: (tab: T) => void;
  handleSelectionChange: (key: string | number) => void;
  handleSplitTab: (tab: T) => void;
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
    handleCloseTab,
    handleCloseSplit,
    handleSelectionChange,
    handleSplitTab,
    onTerminalResize,
    onTerminalExited,
    visible = true,
  } = props;
  const { sidebarRef, sidebarWidth, handleResizeStart, handleResizeKeyDown } =
    useBottomTerminalSidebarResize();
  const runningTabs = useDevTerminalStore((state) => state.runningTabs);

  // Build flat entries: primary tabs + their split children. Once a tab's main
  // shell exits, its split fills the tab and its one row shows the split.
  type TabRow = { id: string; tab: T; isSplit: boolean };
  const tabRows: TabRow[] = [];
  for (const tab of projectTabs) {
    tabRows.push({ id: tab.id, tab, isSplit: false });
    if (tab.splitId && !tab.mainExited) tabRows.push({ id: tab.splitId, tab, isSplit: true });
  }

  return (
    <div className="flex h-full min-h-0 bg-[var(--content-background)]" style={fadeStyle}>
      {/* The tab list is its own raised surface, inset to match the terminal's
          padding, so it reads as a separate level beside the terminal canvas. */}
      <ContentSurface
        ref={sidebarRef}
        className="my-2 ml-2 flex shrink-0 flex-col overflow-hidden"
        style={{ width: sidebarWidth, minWidth: sidebarWidth }}
      >
        {activeScopeLabel ? (
          <div className={panelHeaderRowClass}>
            <PanelHeaderProjectName name={activeScopeLabel} maxWidthClass="max-w-full flex-1" />
          </div>
        ) : null}
        <div
          role="tablist"
          aria-orientation="vertical"
          aria-label={t`Terminal tabs`}
          className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-1.5 pb-1.5 pt-0.5"
        >
          {tabRows.map(({ id, tab, isSplit }) => {
            const isSelected = selectedTabId === id;
            const parentSelected = selectedTabId === tab.id;
            const rowTitle = isSplit || tab.mainExited ? (tab.splitTitle ?? tab.title) : tab.title;
            const isRunningAction =
              !isSplit && Boolean(tab.runActionId) && Boolean(runningTabs[tab.id]);
            const rowIcon = isSplit ? (
              <Columns2 className="size-3.5 shrink-0 text-accent" aria-hidden />
            ) : !isSplit && tab.runActionId ? (
              isRunningAction ? (
                <PixelLoader size="xs" className="text-accent" aria-hidden />
              ) : (
                <Play className="size-3.5 shrink-0 text-accent" aria-hidden />
              )
            ) : (
              <Terminal className="size-3.5 shrink-0 opacity-70" aria-hidden />
            );
            const rowContent = (
              <div
                role="tab"
                tabIndex={isSelected ? 0 : -1}
                aria-selected={isSelected}
                {...(!isSplit && tab.runActionId
                  ? {
                      "aria-label": runningTabs[tab.id]
                        ? t`${tab.title}, Running`
                        : t`${tab.title}, Idle`,
                    }
                  : {})}
                onClick={() => handleSelectionChange(id)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  handleKeyActivate(e, () => handleSelectionChange(id));
                  handleTerminalTabArrowKeys(e, {
                    orientation: "vertical",
                    tabIds: tabRows.map((row) => row.id),
                    currentId: selectedTabId,
                    onSelect: handleSelectionChange,
                  });
                }}
                className={`group flex w-full shrink-0 cursor-default items-center gap-1.5 rounded-3xl px-2 py-1 text-left text-xs outline-none transition-colors focus-visible:focus-ring ${
                  isSelected
                    ? "bg-[var(--row-active)] text-foreground"
                    : isSplit && parentSelected
                      ? "text-foreground hover:bg-[var(--row-hover)]"
                      : "text-muted hover:bg-[var(--row-hover)] hover:text-foreground"
                }`}
              >
                {rowIcon}
                <span className="min-w-0 flex-1 truncate" title={rowTitle}>
                  {rowTitle}
                </span>
                <button
                  className="ml-auto flex size-4 shrink-0 items-center justify-center rounded-full text-muted opacity-0 transition hover:bg-[var(--row-hover)] hover:text-danger group-hover:opacity-100 focus-visible:opacity-100"
                  aria-label={t`Close tab`}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    if (isSplit) handleCloseSplit(tab);
                    else handleCloseTab(tab);
                  }}
                  tabIndex={-1}
                  type="button"
                >
                  <Trash2 className="size-3" />
                </button>
              </div>
            );

            return (
              <ContextMenu
                key={id}
                items={[
                  ...(tab.mainExited
                    ? []
                    : [
                        {
                          id: tab.splitId ? "close-split" : "split-terminal",
                          label: tab.splitId ? t`Close Split` : t`Split Terminal`,
                          icon: <Columns2 className="size-4" />,
                        },
                      ]),
                  { id: "close-tab", label: t`Close tab`, icon: <Trash2 className="size-4" /> },
                ]}
                onAction={(key) => {
                  if (key === "split-terminal") handleSplitTab(tab);
                  if (key === "close-split") handleCloseSplit(tab);
                  if (key === "close-tab") handleCloseTab(tab);
                }}
              >
                {rowContent}
              </ContextMenu>
            );
          })}
          <button
            type="button"
            role="tab"
            aria-selected={false}
            aria-label={t`New terminal`}
            title={t`New terminal`}
            onClick={() => handleSelectionChange("__add__")}
            className="flex w-full shrink-0 cursor-default items-center gap-1.5 rounded-3xl px-2 py-1 text-left text-xs text-muted outline-none transition-colors hover:bg-[var(--row-hover)] hover:text-foreground focus-visible:focus-ring"
          >
            <Plus className="size-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 truncate">{t`New`}</span>
          </button>
        </div>
      </ContentSurface>

      <div
        className="poracode-bottom-split-divider"
        onPointerDown={handleResizeStart}
        onKeyDown={handleResizeKeyDown}
        role="separator"
        tabIndex={0}
        aria-label={t`Resize sidebar`}
        aria-orientation="vertical"
        aria-valuemin={BOTTOM_TERMINAL_SIDEBAR_MIN_WIDTH}
        aria-valuemax={BOTTOM_TERMINAL_SIDEBAR_MAX_WIDTH}
        aria-valuenow={sidebarWidth}
      />

      <div className="group/terminal relative flex min-h-0 min-w-0 flex-1 p-2">
        <button
          type="button"
          // Flush with the terminal's right edge so no output peeks out beside
          // it; hidden while the terminal's find bar occupies the same corner.
          className={`${panelFloatingIconButtonClass} absolute right-2 top-2 z-10 group-has-[[data-terminal-find-bar]]/terminal:hidden`}
          aria-label={t`Collapse terminal`}
          title={t`Collapse terminal`}
          onClick={() => useDevTerminalStore.getState().closePanel()}
        >
          <ChevronDown className="size-3.5" />
        </button>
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
