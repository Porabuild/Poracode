import {
  Globe,
  House,
  Megaphone,
  PanelLeft,
  Plus,
  Search,
  Settings2,
  TerminalSquare,
} from "lucide-react";
import { startTransition, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useLingui } from "@lingui/react/macro";
import { getAppName } from "@/shared/appName";
import {
  openRemoteAccessSettings,
  openSettings,
  toggleBrowserPanel,
} from "@/renderer/actions/panelActions";
import { toggleGlobalTerminal } from "@/renderer/actions/terminalActions";
import { openNewThread } from "@/renderer/actions/threadActions";
import { readBridge } from "@/renderer/bridge";
import { hasClientCapability } from "@/renderer/clientRuntime";
import { useCommandPaletteStore } from "@/renderer/commands/commandPaletteStore";
import { SidebarButton } from "@/renderer/components/common/SidebarButton";
import { hasMacWindowChrome } from "@/renderer/components/layout/windowChrome";
import {
  ProviderUsageRail,
  useSidebarUsageRailSummary,
} from "@/renderer/components/providers/ProviderUsageRail";
import { useAppStore } from "@/renderer/state/appStore";
import { useChangelogStore, useHasUnseenChangelog } from "@/renderer/state/changelogStore";
import { useDevTerminalStore } from "@/renderer/state/devTerminalStore";
import { useIsPanelTabVisible } from "@/renderer/state/panelDockSelectors";
import { usePanelStore } from "@/renderer/state/panelStore";
import {
  selectBrowserPanelAvailable,
  useRemoteServersStore,
} from "@/renderer/state/remoteServersStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useSidebar } from "@/renderer/views/MainView/parts/AppShell/AppShell";
import { CollapsedThreadRail, useCollapsedRailActiveThreadCount } from "./CollapsedThreadRail";
import { computeCollapsedRailBudget } from "./collapsedRailLayout";
import {
  RemoteAccessSidebarIcon,
  type RemoteAccessSidebarStatus,
  RemoteAccessSidebarTooltip,
} from "./RemoteAccessSidebarIcon";
import { SidebarOverflowMenu, type SidebarOverflowActionItem } from "./SidebarOverflowMenu";
import { useSidebarShortcuts } from "./sidebarShortcuts";
import { UpdateButtons, useUpdateEntryVisible } from "./UpdateButtons";
import { WhatsNewButton, useWhatsNewEntryVisible } from "./WhatsNewButton";

interface MiddleRailItem extends SidebarOverflowActionItem {
  renderDirect?: () => ReactNode;
}

/**
 * Icon rail shown when the main left sidebar is collapsed. Allocates vertical
 * height dynamically across active threads, usage rings, updates, and shortcuts
 * so `Settings` and `Show sidebar` stay pinned at the bottom of the viewport.
 */
export function CollapsedSidebarRail(props: {
  remoteAccessStatus: RemoteAccessSidebarStatus;
  showRemoteAccess: boolean;
  onPreloadSettings: () => void;
}) {
  const { remoteAccessStatus, showRemoteAccess, onPreloadSettings } = props;
  const { t } = useLingui();
  const { expand } = useSidebar();
  const openHome = useAppStore((s) => s.openHome);
  const appViewKind = useAppStore((s) => s.view.kind);
  const appNameForHome = getAppName(readBridge().channel, import.meta.env.DEV);
  const searchOpen = useCommandPaletteStore((s) => s.isOpen);
  const openSearch = useCommandPaletteStore((s) => s.open);
  const browserPanelOpen = usePanelStore((s) => s.browserPanelOpen);
  const browserOnScreen = useIsPanelTabVisible("browser");
  const browserVisible = browserPanelOpen && browserOnScreen;
  const browserPanelAvailable = useRemoteServersStore(selectBrowserPanelAvailable);
  const globalTerminalPanelOpen = useDevTerminalStore((s) => s.isOpen && s.source === "global");
  const terminalOnScreen = useIsPanelTabVisible("terminal");
  const terminalAtBottom = useSharedSettings((s) => s.terminalPosition === "bottom");
  const globalTerminalOpen = globalTerminalPanelOpen && (terminalAtBottom || terminalOnScreen);

  const settingsOpen = usePanelStore((s) => s.settingsOpen);
  const settingsSection = usePanelStore((s) => s.settingsSection ?? s.activeSettingsSection);
  const remoteAccessSettingsActive = settingsOpen && settingsSection === "remoteAccess";
  const sidebarShortcuts = useSidebarShortcuts();
  const otherSettingsActive =
    settingsOpen &&
    !remoteAccessSettingsActive &&
    !sidebarShortcuts.some((shortcut) => shortcut.isActive);

  const hasUpdate = useUpdateEntryVisible();
  const whatsNewVisible = useWhatsNewEntryVisible();
  const hasUnseenChangelog = useHasUnseenChangelog();
  const activeThreadCount = useCollapsedRailActiveThreadCount();
  const usageSummary = useSidebarUsageRailSummary();

  const whatsNewItem: MiddleRailItem | null = whatsNewVisible
    ? {
        key: "whatsNew",
        icon: <Megaphone className="size-4" />,
        label: t`What's New`,
        isActive: false,
        hasBadge: hasUnseenChangelog,
        onPress: () => useChangelogStore.getState().openWhatsNew(),
        renderDirect: () => <WhatsNewButton key="whatsNew" iconOnly />,
      }
    : null;

  const shortcutItems: MiddleRailItem[] = sidebarShortcuts.map((shortcut) => ({
    key: shortcut.id,
    icon: shortcut.icon,
    label: shortcut.label,
    isActive: shortcut.isActive,
    onPress: shortcut.onPress,
  }));

  const remoteAccessItem: MiddleRailItem | null =
    showRemoteAccess &&
    !sidebarShortcuts.some((shortcut) => shortcut.id === "settings:remoteAccess")
      ? {
          key: "remoteAccess",
          icon: <RemoteAccessSidebarIcon status={remoteAccessStatus} />,
          label: t`Remote Access`,
          tooltip: <RemoteAccessSidebarTooltip status={remoteAccessStatus} />,
          isActive: remoteAccessSettingsActive,
          onPreload: onPreloadSettings,
          onPress: openRemoteAccessSettings,
        }
      : null;

  // Keep unseen release notes ahead of shortcuts; once seen, user-pinned
  // shortcuts outrank the changelog entry and Remote Access folds first.
  const middleItems: MiddleRailItem[] = [
    ...(whatsNewItem && hasUnseenChangelog ? [whatsNewItem] : []),
    ...shortcutItems,
    ...(whatsNewItem && !hasUnseenChangelog ? [whatsNewItem] : []),
    ...(remoteAccessItem ? [remoteAccessItem] : []),
  ];

  const middleRef = useRef<HTMLDivElement | null>(null);
  const [middleHeight, setMiddleHeight] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = middleRef.current;
    if (!el) return;
    let hasMeasured = false;
    const update = () => {
      const next = el.clientHeight;
      if (next > 0 || hasMeasured) {
        hasMeasured = true;
        setMiddleHeight((prev) => (prev === next ? prev : next));
      }
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const budget = computeCollapsedRailBudget({
    middleHeight,
    activeThreadCount,
    usageProviderCount: usageSummary.providerCount,
    hasUsageEnvPicker: usageSummary.showEnvironment,
    hasUpdate,
    middleItemsCount: middleItems.length,
  });

  const visibleMiddleItems = middleItems.slice(0, budget.visibleMiddleCount);
  const overflowedMiddleItems = middleItems.slice(budget.visibleMiddleCount);
  const hasMiddleActions =
    budget.showUpdate || visibleMiddleItems.length > 0 || overflowedMiddleItems.length > 0;

  return (
    <div
      className={`absolute inset-y-0 left-0 z-10 flex h-full min-h-0 w-12 flex-col items-start gap-2 pl-2 pb-0 ${
        // macOS keeps the rail below the hidden-inset titlebar (traffic
        // lights); elsewhere the header spacer is dropped when collapsed,
        // so the rail starts at the window top with its own inset.
        hasMacWindowChrome() ? "pt-0" : "pt-2"
      }`}
    >
      <div className="flex shrink-0 flex-col gap-0.5">
        <SidebarButton
          iconOnly
          icon={<House className="size-3.5" />}
          label={appNameForHome}
          isActive={appViewKind === "home"}
          onPress={() => startTransition(() => openHome())}
        />
        <SidebarButton
          iconOnly
          icon={<Search className="size-3.5" />}
          label={t`Search`}
          isActive={searchOpen}
          onPress={openSearch}
        />
        {browserPanelAvailable ? (
          <SidebarButton
            iconOnly
            icon={<Globe className="size-3.5" />}
            label={t`Browser`}
            isActive={browserVisible}
            onPress={toggleBrowserPanel}
          />
        ) : null}
        {hasClientCapability("localBackend") ? (
          <SidebarButton
            iconOnly
            icon={<TerminalSquare className="size-3.5" />}
            label={t`Terminal`}
            isActive={globalTerminalOpen}
            onPress={toggleGlobalTerminal}
          />
        ) : null}
        <SidebarButton
          iconOnly
          icon={<Plus className="size-3.5" />}
          label={t`New thread`}
          isActive={appViewKind === "draft"}
          onPress={() => openNewThread()}
        />
      </div>

      <div
        ref={middleRef}
        className={`flex min-h-0 w-full flex-1 flex-col pr-2 ${
          budget.needsMiddleScroll ? "overflow-y-auto" : "overflow-hidden"
        }`}
      >
        <CollapsedThreadRail maxSlots={budget.threadSlots} />

        {(usageSummary.visible || hasMiddleActions) && (
          <div className="mt-auto flex shrink-0 flex-col items-center pt-2">
            {usageSummary.visible ? (
              <div className="w-full border-t border-[var(--hairline)] pt-2">
                <ProviderUsageRail
                  orientation="column"
                  columnMaxCircles={budget.usageCircleLimit}
                  hideEnvironmentSelector={!budget.showUsageEnvPicker}
                  columnDivider={hasMiddleActions}
                />
              </div>
            ) : null}

            {hasMiddleActions ? (
              <div
                className={`flex w-full flex-col items-center gap-1 pb-2 [&>*]:shrink-0 ${
                  usageSummary.visible ? "" : "border-t border-[var(--hairline)] pt-2"
                }`}
              >
                {budget.showUpdate ? <UpdateButtons iconOnly /> : null}
                {visibleMiddleItems.map((item) =>
                  item.renderDirect ? (
                    item.renderDirect()
                  ) : (
                    <SidebarButton
                      key={item.key}
                      iconOnly
                      icon={item.icon}
                      label={item.label}
                      isActive={item.isActive}
                      isCurrentPage={item.isActive}
                      {...(item.tooltip ? { tooltip: item.tooltip } : {})}
                      {...(item.onPreload ? { onPreload: item.onPreload } : {})}
                      onPress={item.onPress}
                    />
                  ),
                )}
                {budget.needsMoreMenu && overflowedMiddleItems.length > 0 ? (
                  <SidebarOverflowMenu items={overflowedMiddleItems} placement="right bottom" />
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </div>

      <div className="flex shrink-0 flex-col gap-1 border-t border-[var(--hairline)] pt-2 pb-2 pr-2 [&>*]:shrink-0">
        <SidebarButton
          iconOnly
          icon={<Settings2 className="size-4" />}
          label={t`Settings`}
          isActive={otherSettingsActive}
          isCurrentPage={otherSettingsActive}
          onPreload={onPreloadSettings}
          onPress={openSettings}
        />
        <SidebarButton
          iconOnly
          icon={<PanelLeft className="size-4" />}
          label={t`Show sidebar`}
          onPress={expand}
        />
      </div>
    </div>
  );
}
