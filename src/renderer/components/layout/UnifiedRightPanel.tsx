import {
  type CSSProperties,
  type ReactNode,
  type Ref,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Dropdown, Label, Tooltip } from "@heroui/react";
import {
  ArrowLeft,
  Ellipsis,
  Lock,
  LockOpen,
  Maximize2,
  PanelRightClose,
  PictureInPicture2,
  type LucideIcon,
} from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { AgentPanelTitleRow } from "./AgentPanelTitleRow";
import { PanelHeaderProjectName } from "@/renderer/components/layout/PanelHeaderProjectName";
import { PanelDockDropZone } from "@/renderer/components/layout/PanelDock/PanelDockDropZone";
import { PanelSectionHeader } from "@/renderer/components/layout/PanelDock/PanelSectionHeader";
import { PanelTabDragButton } from "@/renderer/components/layout/PanelDock/PanelTabDragButton";
import {
  PANEL_HEADER_SINGLE_PILL_SAVING_PX,
  type PanelHeaderControlId,
  resolvePanelHeaderOverflow,
  usePanelHeaderAvailableWidth,
} from "@/renderer/components/layout/PanelDock/panelHeaderOverflow";
import {
  PANEL_TAB_ICONS,
  usePanelTabLabels,
} from "@/renderer/components/layout/PanelDock/panelTabMeta";
import { useSplitPercent } from "@/renderer/components/layout/PanelDock/useSplitPercent";
import {
  panelHeaderIconButtonClass,
  panelHeaderRowClass,
  panelHeaderTabIconButtonClass,
} from "@/renderer/components/layout/sidebarChrome";
import { DOCKABLE_PANEL_TABS, type RightPanelTab } from "@/renderer/state/panelStore";

export type { RightPanelTab };

const TAB_ORDER: readonly RightPanelTab[] = [
  "sideChat",
  "docks",
  "subagent",
  "terminal",
  "files",
  "git",
  "usage",
  "notes",
  "devices",
  "ports",
  "browser",
];

export function UnifiedRightPanel(props: {
  activeTab: RightPanelTab;
  onTabChange: (tab: RightPanelTab) => void;
  terminalContent?: ReactNode;
  gitContent: ReactNode;
  filesContent: ReactNode;
  browserContent: ReactNode;
  usageContent?: ReactNode;
  notesContent?: ReactNode;
  devicesContent?: ReactNode;
  devicesThreadId?: string;
  devicesTitleRef?: Ref<HTMLDivElement>;
  devicesActionsRef?: Ref<HTMLDivElement>;
  portsContent?: ReactNode;
  docksContent?: ReactNode;
  subagentContent?: ReactNode;
  sideChatContent?: ReactNode;
  showSideChatTab?: boolean;
  conversationModel?: ReactNode;
  subagentTitle?: ReactNode;
  /** Tab-specific action buttons rendered in the header when the usage tab is active. */
  usageHeaderActions?: ReactNode;
  /** Tab-specific action buttons rendered in the header when the ports tab is active. */
  portsHeaderActions?: ReactNode;
  /** Tab-specific action buttons rendered in the header when the docks tab is active. */
  docksHeaderActions?: ReactNode;
  /** Custom leading title element rendered in the sheet header when the files tab is active. */
  filesHeaderTitle?: ReactNode;
  /** Tab-specific action buttons rendered in the header when the files tab is active. */
  filesHeaderActions?: ReactNode;
  showTerminalTab?: boolean;
  showFilesTab?: boolean;
  showGitTab?: boolean;
  showUsageTab?: boolean;
  showNotesTab?: boolean;
  showDevicesTab?: boolean;
  showPortsTab?: boolean;
  showDocksTab?: boolean;
  showSubagentTab?: boolean;
  showBrowserTab?: boolean;
  onBackSubagent?: () => void;
  projectName: string | undefined;
  onExpandGitToOverlay?: () => void;
  onExpandFilesToOverlay?: () => void;
  onExpandBrowserToOverlay?: () => void;
  onExtractBrowserToWindow?: () => void;
  onOpenGit?: () => void;
  onOpenTerminal?: () => void;
  onOpenFiles?: () => void;
  onOpenBrowser?: () => void;
  onOpenUsage?: () => void;
  onOpenNotes?: () => void;
  onOpenDevices?: () => void;
  onOpenPorts?: () => void;
  /** Whether the panel re-scopes itself to whichever thread is open. */
  followsThread?: boolean;
  onToggleFollowsThread?: () => void;
  /** Second tab rendered stacked with the active one (drag-and-drop split). */
  splitTab?: RightPanelTab;
  /** Which half of the panel the split tab occupies. */
  splitPlacement?: "top" | "bottom";
  onCloseSplit?: () => void;
  /** Tabs painted in the bottom row; their icons stay lit even though this panel skips them. */
  dockedTabs?: readonly RightPanelTab[];
  onClose: () => void;
}) {
  const {
    activeTab,
    onTabChange,
    terminalContent,
    gitContent,
    filesContent,
    browserContent,
    usageContent,
    notesContent,
    devicesContent,
    devicesThreadId,
    devicesTitleRef,
    devicesActionsRef,
    portsContent,
    docksContent,
    subagentContent,
    sideChatContent,
    showSideChatTab = false,
    conversationModel,
    subagentTitle,
    usageHeaderActions,
    portsHeaderActions,
    docksHeaderActions,
    filesHeaderTitle,
    filesHeaderActions,
    showTerminalTab = true,
    showFilesTab = true,
    showGitTab = true,
    showUsageTab = true,
    showNotesTab = true,
    showDevicesTab = false,
    showPortsTab = false,
    showDocksTab = false,
    showSubagentTab = false,
    showBrowserTab = true,
    onBackSubagent,
    projectName,
    onExpandGitToOverlay,
    onExpandFilesToOverlay,
    onExpandBrowserToOverlay,
    onExtractBrowserToWindow,
    onOpenGit,
    onOpenTerminal,
    onOpenFiles,
    onOpenBrowser,
    onOpenUsage,
    onOpenNotes,
    onOpenDevices,
    onOpenPorts,
    followsThread = false,
    onToggleFollowsThread,
    splitTab,
    splitPlacement = "bottom",
    onCloseSplit,
    dockedTabs = [],
    onClose,
  } = props;
  const { t } = useLingui();
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const splitFirstPaneRef = useRef<HTMLDivElement>(null);
  const headerRowRef = useRef<HTMLDivElement>(null);
  const headerLeadingRef = useRef<HTMLDivElement>(null);
  const headerAccessoryRef = useRef<HTMLDivElement>(null);
  const tabsPillRef = useRef<HTMLDivElement>(null);
  const hasMeasuredIndicatorRef = useRef(false);
  const [tabIndicator, setTabIndicator] = useState<{
    x: number;
    width: number;
    visible: boolean;
    animate: boolean;
  }>({ x: 0, width: 0, visible: false, animate: false });
  const headerAvailableWidth = usePanelHeaderAvailableWidth(
    headerRowRef,
    headerLeadingRef,
    headerAccessoryRef,
    `${activeTab}:${splitTab ?? ""}`,
  );
  const {
    percent: splitPercent,
    minPercent: splitMinPercent,
    maxPercent: splitMaxPercent,
    isDragging: splitDragging,
    handleResizeStart: handleSplitResizeStart,
    handleResizeKeyDown: handleSplitResizeKeyDown,
  } = useSplitPercent({
    storageKey: "poracode-right-panel-split-percent",
    orientation: "column",
    containerRef: splitContainerRef,
    paneRef: splitFirstPaneRef,
    defaultPercent: 50,
    minPercent: 20,
  });
  const hasConversationModel = conversationModel !== undefined;
  const hasSubagentTitle = activeTab === "subagent" && subagentTitle !== undefined;

  const [prevActiveTab, setPrevActiveTab] = useState(activeTab);
  const [headerMotionKey, setHeaderMotionKey] = useState<string | null>(null);
  const [tabDirection, setTabDirection] = useState<1 | -1>(1);
  if (prevActiveTab !== activeTab) {
    const prevIdx = TAB_ORDER.indexOf(prevActiveTab);
    const nextIdx = TAB_ORDER.indexOf(activeTab);
    setTabDirection(nextIdx >= prevIdx ? 1 : -1);
    setPrevActiveTab(activeTab);
    setHeaderMotionKey(activeTab);
  }

  /** Inline opacity/transition so animation is not dropped if Tailwind misses dynamic class strings. */
  const tabLayerStyle = (tab: RightPanelTab): CSSProperties => {
    const on = activeTab === tab;
    return {
      opacity: on ? 1 : 0,
      zIndex: on ? 10 : 0,
      pointerEvents: on ? "auto" : "none",
      transition: on
        ? "opacity 180ms var(--ease-out-fluid, cubic-bezier(0.22, 1, 0.36, 1))"
        : "opacity 100ms ease-out",
    };
  };

  const dragCtl = "poracode-overlay-header__controls";
  const topNavPillClass = `${dragCtl} flex h-7 shrink-0 items-center gap-0.5 rounded-4xl border border-[var(--right-panel-border)] bg-[color-mix(in_oklab,var(--foreground)_4%,transparent)] p-0.5`;
  const labels = usePanelTabLabels();
  const tabs = [
    {
      id: "sideChat",
      label: labels.sideChat,
      icon: PANEL_TAB_ICONS.sideChat,
      content: sideChatContent,
      visible: showSideChatTab,
      onOpen: undefined,
    },
    {
      id: "docks",
      label: labels.docks,
      icon: PANEL_TAB_ICONS.docks,
      content: docksContent,
      visible: showDocksTab,
      onOpen: undefined,
    },
    {
      id: "subagent",
      label: labels.subagent,
      icon: PANEL_TAB_ICONS.subagent,
      content: subagentContent,
      visible: showSubagentTab,
      onOpen: undefined,
    },
    {
      id: "terminal",
      label: labels.terminal,
      icon: PANEL_TAB_ICONS.terminal,
      content: terminalContent,
      visible: showTerminalTab,
      onOpen: onOpenTerminal,
    },
    {
      id: "files",
      label: labels.files,
      icon: PANEL_TAB_ICONS.files,
      content: filesContent,
      visible: showFilesTab,
      onOpen: onOpenFiles,
    },
    {
      id: "git",
      label: labels.git,
      icon: PANEL_TAB_ICONS.git,
      content: gitContent,
      visible: showGitTab,
      onOpen: onOpenGit,
    },
    {
      id: "usage",
      label: labels.usage,
      icon: PANEL_TAB_ICONS.usage,
      content: usageContent,
      visible: showUsageTab,
      onOpen: onOpenUsage,
    },
    {
      id: "notes",
      label: labels.notes,
      icon: PANEL_TAB_ICONS.notes,
      content: notesContent,
      visible: showNotesTab,
      onOpen: onOpenNotes,
    },
    {
      id: "devices",
      label: labels.devices,
      icon: PANEL_TAB_ICONS.devices,
      content: devicesContent,
      visible: showDevicesTab,
      onOpen: onOpenDevices,
    },
    {
      id: "ports",
      label: labels.ports,
      icon: PANEL_TAB_ICONS.ports,
      content: portsContent,
      visible: showPortsTab,
      onOpen: onOpenPorts,
    },
    {
      id: "browser",
      label: labels.browser,
      icon: PANEL_TAB_ICONS.browser,
      content: browserContent,
      visible: showBrowserTab,
      onOpen: onOpenBrowser,
    },
  ] as const;

  // The subagent page lives inside the Thread Info ("docks") slot: the strip
  // keeps one button there whose glyph, label and press target follow the live
  // subagent context instead of adding a second icon.
  type StripTab = {
    id: RightPanelTab;
    label: string;
    icon: LucideIcon;
    visible: boolean;
    onOpen?: (() => void) | undefined;
    /** Custom press action; falls back to `onOpen`, then `onTabChange(id)`. */
    onPress?: (() => void) | undefined;
    slotTabs: readonly RightPanelTab[];
  };
  const stripTabs: StripTab[] = tabs.flatMap((tab): StripTab[] => {
    if (tab.id === "subagent") return [];
    if (tab.id !== "docks") {
      return [
        {
          id: tab.id,
          label: tab.label,
          icon: tab.icon,
          visible: tab.visible,
          onOpen: tab.onOpen,
          slotTabs: [tab.id] as const,
        },
      ];
    }
    return [
      {
        id: "docks" as const,
        label: activeTab === "subagent" ? labels.subagent : labels.docks,
        icon: activeTab === "subagent" ? PANEL_TAB_ICONS.subagent : PANEL_TAB_ICONS.docks,
        visible: tab.visible || showSubagentTab,
        // While the subagent page is showing, the merged slot is a second exit:
        // it runs the same clear-and-return action as the header back arrow
        // instead of a plain tab switch that would leave stale context.
        onPress: activeTab === "subagent" ? onBackSubagent : undefined,
        slotTabs: ["docks", "subagent"] as const,
      },
    ];
  });

  const splitEntry =
    splitTab && splitTab !== activeTab
      ? tabs.find((tab) => tab.id === splitTab && tab.visible && tab.content !== undefined)
      : undefined;
  const splitId = splitEntry?.id ?? null;
  const [prevSplitId, setPrevSplitId] = useState(splitId);
  const [animateSplitIn, setAnimateSplitIn] = useState(false);
  if (prevSplitId !== splitId) {
    setPrevSplitId(splitId);
    setAnimateSplitIn(splitId !== null);
  }

  /** Painted right now: the active layer, the split section, or a bottom dock slot. */
  const isTabOnScreen = (tab: RightPanelTab) =>
    tab === activeTab || tab === splitEntry?.id || dockedTabs.includes(tab);

  const visibleTabs = stripTabs.filter((tab) => tab.visible);
  const pressTab = (tab: (typeof stripTabs)[number]) => {
    const action = tab.onPress ?? tab.onOpen;
    if (action) action();
    else onTabChange(tab.id);
  };

  // Trailing header controls in row order; the close button is pinned and the
  // rest fold into a "More" menu one by one as the panel narrows.
  const headerControls: PanelHeaderControlId[] = [
    ...visibleTabs.map((tab) => tab.id),
    ...(onToggleFollowsThread ? (["lock"] as const) : []),
    "close",
  ];
  const twoPillOverflow = resolvePanelHeaderOverflow(headerControls, headerAvailableWidth);
  const allTabsOverflowed = visibleTabs.every((tab) => twoPillOverflow.overflowed.includes(tab.id));
  const headerOverflow =
    headerAvailableWidth !== null && allTabsOverflowed && !twoPillOverflow.showTrigger
      ? resolvePanelHeaderOverflow(
          headerControls,
          headerAvailableWidth + PANEL_HEADER_SINGLE_PILL_SAVING_PX,
        )
      : twoPillOverflow;
  const overflowed = new Set(headerOverflow.overflowed);
  const overflowedTabs = visibleTabs.filter((tab) => overflowed.has(tab.id));
  const lockOverflowed = overflowed.has("lock");
  const lockLabel = followsThread
    ? t`Unlock panel from the open thread`
    : t`Lock panel to the open thread`;
  const lockHint = followsThread
    ? t`Switching threads updates this panel to the focused thread's project and worktree.`
    : t`Switching threads keeps this panel on the current project and worktree.`;
  const overflowActive =
    overflowedTabs.some((tab) => tab.slotTabs.some(isTabOnScreen)) ||
    (lockOverflowed && followsThread);

  const visibleTabSignature = visibleTabs.map((tab) => tab.id).join(",");
  const overflowKey = headerOverflow.overflowed.join(",");
  const indicatorLayoutKey = `${activeTab}:${visibleTabSignature}:${overflowKey}`;
  useLayoutEffect(() => {
    // `_layoutKey` re-runs the measurement when the active tab or pill layout shifts.
    const syncIndicator = (_layoutKey: string) => {
      const container = tabsPillRef.current;
      const activeButton =
        container?.querySelector<HTMLElement>('[data-tab-active="true"]') ?? null;
      if (!activeButton || activeButton.offsetWidth === 0) {
        hasMeasuredIndicatorRef.current = false;
        setTabIndicator((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }
      const nextX = activeButton.offsetLeft;
      const nextWidth = activeButton.offsetWidth;
      const shouldAnimate = hasMeasuredIndicatorRef.current;
      hasMeasuredIndicatorRef.current = true;
      setTabIndicator((prev) =>
        prev.visible &&
        prev.x === nextX &&
        prev.width === nextWidth &&
        prev.animate === shouldAnimate
          ? prev
          : { x: nextX, width: nextWidth, visible: true, animate: shouldAnimate },
      );
    };
    syncIndicator(indicatorLayoutKey);
  }, [indicatorLayoutKey]);

  const leadingInSheet = activeTab !== "devices" || !devicesThreadId;

  const leadingContent =
    activeTab === "devices" && devicesThreadId ? (
      <div ref={devicesTitleRef} className={`${dragCtl} flex min-w-0 flex-1 items-center gap-1`} />
    ) : hasConversationModel ? (
      <div className="flex min-w-0 flex-1 items-center">{conversationModel}</div>
    ) : activeTab === "files" && filesHeaderTitle ? (
      <div className="flex min-w-0 flex-1 items-center">{filesHeaderTitle}</div>
    ) : projectName ? (
      <PanelHeaderProjectName
        name={projectName}
        maxWidthClass={leadingInSheet ? "max-w-full" : "max-w-[120px]"}
        triggerClassName={dragCtl}
      />
    ) : null;

  const leadingElement = (
    <div
      ref={leadingInSheet ? undefined : headerLeadingRef}
      className={
        leadingInSheet
          ? "flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden"
          : "flex min-w-0 max-w-[55%] shrink-0 items-center gap-1.5 overflow-hidden"
      }
    >
      <div
        key={leadingInSheet ? (headerMotionKey ?? "initial") : "devices"}
        className={`${
          leadingInSheet && headerMotionKey ? "poracode-right-panel-title-in " : ""
        }flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden`}
      >
        {leadingContent}
      </div>
    </div>
  );

  const expandAction =
    activeTab === "git"
      ? onExpandGitToOverlay
      : activeTab === "files"
        ? onExpandFilesToOverlay
        : activeTab === "browser"
          ? onExpandBrowserToOverlay
          : undefined;
  const tabHeaderActions =
    activeTab === "usage"
      ? usageHeaderActions
      : activeTab === "ports"
        ? portsHeaderActions
        : activeTab === "docks"
          ? docksHeaderActions
          : activeTab === "files"
            ? filesHeaderActions
            : null;
  const accessoryContent = (
    <>
      {activeTab === "devices" && devicesThreadId ? (
        <div ref={devicesActionsRef} className={`${dragCtl} flex shrink-0 items-center gap-1`} />
      ) : null}
      {activeTab === "files" ? filesHeaderActions : null}
      {expandAction ? (
        <button
          type="button"
          className={`${dragCtl} ${panelHeaderIconButtonClass}`}
          title={t`Maximize`}
          onClick={expandAction}
        >
          <Maximize2 className="size-3.5" />
        </button>
      ) : null}
      {activeTab === "browser" && onExtractBrowserToWindow ? (
        <button
          type="button"
          className={`${dragCtl} ${panelHeaderIconButtonClass}`}
          title={t`Move browser to window`}
          onClick={onExtractBrowserToWindow}
        >
          <PictureInPicture2 className="size-3.5" />
        </button>
      ) : null}
      {activeTab !== "files" ? tabHeaderActions : null}
    </>
  );

  const hasSheetAccessory = Boolean(
    (activeTab === "devices" && devicesThreadId) ||
    expandAction ||
    (activeTab === "browser" && onExtractBrowserToWindow) ||
    tabHeaderActions,
  );
  const hasSheetPrimaryHeader = Boolean(leadingContent || hasSheetAccessory);

  const accessoryElement = (
    <div
      ref={leadingInSheet ? undefined : headerAccessoryRef}
      className="flex shrink-0 items-center gap-1 empty:hidden"
    >
      <div
        key={headerMotionKey ?? "initial"}
        className={`${
          headerMotionKey ? "poracode-right-panel-header-in " : ""
        }flex shrink-0 items-center gap-1 empty:hidden`}
      >
        {accessoryContent}
      </div>
    </div>
  );

  const tabButtons = visibleTabs.map((tab) => {
    if (overflowed.has(tab.id)) return null;
    const Icon = tab.icon;
    // Lit whenever the panel is painted somewhere — the active layer, the
    // split half, or a bottom dock slot. Merged slots (Thread Info hosting
    // the subagent page) light up for either of their tabs.
    const onScreen = tab.slotTabs.some(isTabOnScreen);
    const isPrimary = tab.slotTabs.includes(activeTab);
    const isSecondary = onScreen && !isPrimary;
    const buttonClass = `relative z-[1] ${panelHeaderTabIconButtonClass(
      isPrimary,
      isSecondary,
      tabIndicator.visible,
    )}`;
    if (DOCKABLE_PANEL_TABS.has(tab.id)) {
      return (
        <PanelTabDragButton
          key={tab.id}
          tab={tab.id}
          label={tab.label}
          className={buttonClass}
          aria-pressed={onScreen}
          {...(isPrimary ? { "data-tab-active": "true" as const } : {})}
          onPress={() => pressTab(tab)}
        >
          <Icon className="size-3.5" />
        </PanelTabDragButton>
      );
    }
    return (
      <button
        key={tab.id}
        type="button"
        {...(tab.id === "devices" && devicesThreadId
          ? {
              id: `panel-devices-${devicesThreadId}`,
              "aria-controls": `device-workspace-${devicesThreadId}`,
            }
          : {})}
        className={buttonClass}
        title={tab.label}
        aria-pressed={onScreen}
        {...(isPrimary ? { "data-tab-active": "true" as const } : {})}
        onClick={() => pressTab(tab)}
      >
        <Icon className="size-3.5" />
      </button>
    );
  });

  const hasVisibleTabButtons = visibleTabs.some((tab) => !overflowed.has(tab.id));
  const segmentedTabs = hasVisibleTabButtons ? (
    <div ref={tabsPillRef} className={`${topNavPillClass} relative`}>
      <span
        aria-hidden
        data-active-tab-indicator=""
        className={`poracode-right-panel-tab-indicator rounded-3xl ${
          tabIndicator.animate ? "poracode-right-panel-tab-indicator--animate" : ""
        }`}
        style={{
          transform: `translate3d(${tabIndicator.x}px, 0, 0)`,
          width: tabIndicator.width,
          opacity: tabIndicator.visible ? 1 : 0,
        }}
      />
      {tabButtons}
    </div>
  ) : null;

  const trailingMetaControls = (
    <>
      {onToggleFollowsThread && !lockOverflowed ? (
        <Tooltip delay={300}>
          <button
            type="button"
            className={panelHeaderTabIconButtonClass(followsThread)}
            aria-label={lockLabel}
            aria-pressed={followsThread}
            onClick={onToggleFollowsThread}
          >
            {followsThread ? <Lock className="size-3.5" /> : <LockOpen className="size-3.5" />}
          </button>
          <Tooltip.Content placement="bottom" className="max-w-64">
            <div className="flex flex-col gap-0.5 py-0.5 text-left">
              <p className="font-medium">{lockLabel}</p>
              <p className="text-xs text-muted">{lockHint}</p>
            </div>
          </Tooltip.Content>
        </Tooltip>
      ) : null}
      {headerOverflow.showTrigger ? (
        <Dropdown>
          <Dropdown.Trigger
            aria-label={t`More`}
            // Stands in for the icons it hides, so it carries their lit state.
            className={panelHeaderTabIconButtonClass(overflowActive)}
          >
            <Ellipsis className="size-3.5" />
          </Dropdown.Trigger>
          <Dropdown.Popover placement="bottom end">
            <Dropdown.Menu
              aria-label={t`More`}
              className="poracode-menu min-w-48"
              onAction={(key) => {
                if (key === "lock") {
                  onToggleFollowsThread?.();
                  return;
                }
                const tab = overflowedTabs.find((entry) => entry.id === String(key));
                if (tab) pressTab(tab);
              }}
            >
              {overflowedTabs.map((tab) => {
                const Icon = tab.icon;
                return (
                  <Dropdown.Item key={tab.id} id={tab.id} textValue={tab.label}>
                    <span className="flex size-4 shrink-0 items-center justify-center text-muted">
                      <Icon className="size-3.5" />
                    </span>
                    <Label>{tab.label}</Label>
                  </Dropdown.Item>
                );
              })}
              {lockOverflowed ? (
                <Dropdown.Item key="lock" id="lock" textValue={lockLabel}>
                  <span className="flex size-4 shrink-0 items-center justify-center text-muted">
                    {followsThread ? (
                      <Lock className="size-3.5" />
                    ) : (
                      <LockOpen className="size-3.5" />
                    )}
                  </span>
                  <Label>{lockLabel}</Label>
                </Dropdown.Item>
              ) : null}
            </Dropdown.Menu>
          </Dropdown.Popover>
        </Dropdown>
      ) : null}
      <button
        type="button"
        className={panelHeaderIconButtonClass}
        title={t`Hide panel`}
        onClick={onClose}
      >
        <PanelRightClose className="size-3.5" />
      </button>
    </>
  );

  const subagentBar = hasSubagentTitle ? (
    <div
      key={headerMotionKey ?? "initial"}
      className={headerMotionKey ? "poracode-right-panel-header-in" : undefined}
    >
      <AgentPanelTitleRow
        className="poracode-right-panel-subagent-meta"
        title={subagentTitle}
        leading={
          onBackSubagent ? (
            // Generous ghost hit zone: ArrowLeft reads as "back to Thread Info"
            // where a chevron would echo the panel's disclosure controls.
            <button
              type="button"
              className={`${dragCtl} flex size-7 shrink-0 items-center justify-center rounded-lg text-muted transition-[color,background-color,transform] duration-150 hover:bg-[var(--row-hover)] hover:text-foreground active:scale-[0.94] motion-reduce:active:scale-100`}
              aria-label={t`Back to Thread Info`}
              title={t`Back to Thread Info`}
              onClick={onBackSubagent}
            >
              <ArrowLeft className="size-3.5" />
            </button>
          ) : null
        }
      />
    </div>
  ) : null;

  return (
    <div
      data-poracode-panel=""
      className="relative flex h-full min-h-0 flex-col bg-[var(--content-background)] px-2 pb-2"
    >
      {/* Separate top navigation bar: segmented tab switcher on the left,
          lock/overflow/close controls on the right, floating above the sheet(s). */}
      <div
        ref={headerRowRef}
        className="poracode-overlay-header @container mb-1 flex h-10 shrink-0 items-center gap-1.5 px-0"
        data-active-tab={activeTab}
      >
        {segmentedTabs}
        {!leadingInSheet ? leadingElement : null}
        <div className="flex-1" />
        {!leadingInSheet ? accessoryElement : null}
        <div className={topNavPillClass}>{trailingMetaControls}</div>
      </div>

      {/* Content — floating inset sheet(s); the selected panel's title and
          panel-specific actions live inside the sheet header itself. */}
      <PanelDockDropZone
        zone="right-panel"
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {(() => {
          const rawLayerStack = (
            <div className="relative min-h-0 flex-1 overflow-hidden">
              {tabs.map((tab) =>
                tab.visible && tab.id !== splitEntry?.id ? (
                  <div
                    key={tab.id}
                    className={`poracode-right-panel-tab-layer absolute inset-0 flex min-h-0 flex-col overflow-hidden ${
                      activeTab === tab.id && headerMotionKey && tab.id !== "browser"
                        ? tabDirection > 0
                          ? "poracode-right-panel-tab-in-right"
                          : "poracode-right-panel-tab-in-left"
                        : ""
                    }`}
                    style={tabLayerStyle(tab.id)}
                    aria-hidden={activeTab !== tab.id}
                    inert={activeTab !== tab.id}
                  >
                    {tab.content}
                  </div>
                ) : null,
              )}
            </div>
          );

          const primarySheet = (
            <div className="poracode-right-panel-sheet flex min-h-0 flex-1 flex-col overflow-hidden">
              {leadingInSheet && hasSheetPrimaryHeader ? (
                <div data-right-panel-sheet-header="" className={panelHeaderRowClass}>
                  {leadingElement}
                  {accessoryElement}
                </div>
              ) : null}
              {subagentBar}
              {rawLayerStack}
            </div>
          );

          if (!splitEntry) return primarySheet;

          const splitSheet = (
            <div
              key={splitEntry.id}
              className={`poracode-right-panel-sheet ${
                animateSplitIn ? "poracode-right-panel-split-in " : ""
              }flex min-h-0 flex-1 flex-col overflow-hidden`}
            >
              <PanelSectionHeader
                tab={splitEntry.id}
                label={splitEntry.label}
                icon={splitEntry.icon}
                {...(onCloseSplit ? { onClose: onCloseSplit } : {})}
              />
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                {splitEntry.content}
              </div>
            </div>
          );

          return (
            <div ref={splitContainerRef} className="flex h-full min-h-0 flex-col">
              <div
                ref={splitFirstPaneRef}
                className="flex min-h-0 flex-col overflow-hidden"
                style={{ flexBasis: `${splitPercent}%`, flexGrow: 0, flexShrink: 0 }}
              >
                {splitPlacement === "top" ? splitSheet : primarySheet}
              </div>
              <div
                className="poracode-right-split-divider"
                data-dragging={splitDragging ? "true" : undefined}
                onPointerDown={handleSplitResizeStart}
                onKeyDown={handleSplitResizeKeyDown}
                role="separator"
                tabIndex={0}
                aria-orientation="horizontal"
                aria-label={t`Resize split`}
                aria-valuenow={Math.round(splitPercent)}
                aria-valuemin={splitMinPercent}
                aria-valuemax={splitMaxPercent}
              />
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                {splitPlacement === "top" ? primarySheet : splitSheet}
              </div>
            </div>
          );
        })()}
      </PanelDockDropZone>
    </div>
  );
}
