import { Download, Globe, KeyRound, Plus, X } from "lucide-react";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import {
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { useLingui } from "@lingui/react/macro";
import { useShallow } from "zustand/shallow";
import { readBridge } from "@/renderer/bridge";
import { activateBrowserTab, editBrowserPresentation } from "@/renderer/actions/browserActions";
import { useRendererActionStore } from "@/renderer/state/rendererActionStore";
import { useAppStore } from "@/renderer/state/appStore";
import { useBrowserPanelStore, browserActionKey } from "@/renderer/state/browserPanelStore";
import type { BrowserTabGroupInfo, BrowserTabInfo } from "@/shared/ipc";
import { BrowserTabGroupMenu } from "./BrowserTabGroupMenu";
import { groupColor } from "./groupColors";

const CHIP_SHAPES = {
  header: {
    collapsed: "h-full rounded-3xl border",
    expanded: "h-full rounded-l-3xl border-y border-l",
  },
  row: {
    collapsed: "h-7 rounded-4xl border",
    expanded: "h-7 rounded-l-4xl border-y border-l",
  },
} as const;

const TAB_SHAPES = {
  header: {
    standalone: "h-full rounded-3xl border",
    groupedMiddle: "h-full rounded-none border-y",
    groupedLast: "h-full rounded-r-3xl border-y border-r",
  },
  row: {
    standalone: "h-7 rounded-4xl border",
    groupedMiddle: "h-7 rounded-none border-y",
    groupedLast: "h-7 rounded-r-4xl border-y border-r",
  },
} as const;

function TabFavicon(props: {
  faviconUrl?: string;
  loading: boolean;
  internalPage?: BrowserTabInfo["internalPage"];
}) {
  if (props.loading) {
    return (
      <span className="flex size-3.5 shrink-0 items-center justify-center">
        <span className="size-2 animate-pulse rounded-full bg-accent/70" />
      </span>
    );
  }
  if (props.internalPage === "downloads") {
    return <Download className="size-3.5 shrink-0 text-foreground/60" />;
  }
  if (props.internalPage === "passwords") {
    return <KeyRound className="size-3.5 shrink-0 text-foreground/60" />;
  }
  if (props.faviconUrl) {
    return (
      <img
        src={props.faviconUrl}
        alt=""
        className="size-3.5 shrink-0 rounded-[2px]"
        loading="lazy"
        draggable={false}
        onError={(e) => {
          (e.currentTarget as HTMLImageElement).style.display = "none";
        }}
      />
    );
  }
  return <Globe className="size-3.5 shrink-0 text-foreground/50" />;
}

/**
 * Group header chip matching tab height, sitting inline at the start of its
 * tab run. When expanded, its right edge connects flush into its grouped tabs
 * to form one rounded capsule; when collapsed, it stands as a full pill.
 */
function GroupChip(props: {
  group: BrowserTabGroupInfo;
  displayTitle: string;
  count: number;
  noDrag: string;
  variant: "header" | "row";
  marginClass: string;
  onContextMenu: (e: ReactMouseEvent) => void;
}) {
  const { t } = useLingui();
  const { group, displayTitle, count, noDrag, variant, marginClass, onContextMenu } = props;
  const color = groupColor(group.color);
  const toggle = () => {
    readBridge()
      .browserSetGroupCollapsed({ groupId: group.id, collapsed: !group.collapsed })
      .catch(() => {});
  };
  const shapeClass = CHIP_SHAPES[variant][group.collapsed ? "collapsed" : "expanded"];
  return (
    <div
      role="button"
      tabIndex={0}
      data-lc-group={group.id}
      title={group.collapsed ? t`Expand group` : t`Collapse group`}
      className={`flex shrink-0 cursor-pointer select-none items-center gap-1.5 px-2.5 text-[12px] font-medium transition-colors ${shapeClass} ${marginClass} ${noDrag}`}
      style={{
        backgroundColor: `${color}1f`,
        borderColor: `${color}45`,
        color,
      }}
      onClick={toggle}
      onContextMenu={onContextMenu}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          toggle();
        }
      }}
    >
      <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />
      {displayTitle ? <span className="max-w-[120px] truncate">{displayTitle}</span> : null}
      <span className="text-[11px] tabular-nums opacity-75">{count}</span>
    </div>
  );
}

/**
 * Tab strip with an always-present "new tab" affordance and tab groups.
 *
 * `variant="row"` — standalone row below the toolbar (docked / drawer).
 * `variant="header"` — embedded into the window/fullscreen drag-region header,
 * so individual tabs opt out of the drag region (`__controls`) while empty
 * strip space stays draggable, browser-style.
 *
 * Grouped tabs are preceded by a colored {@link GroupChip}; collapsing a group
 * hides its tabs behind the chip.
 */
export function BrowserTabStrip(props: { onCreateTab: () => void; variant?: "row" | "header" }) {
  const { t } = useLingui();
  const variant = props.variant ?? "row";
  const tabs = useBrowserPanelStore((s) => s.tabs);
  const ownerRevision = useBrowserPanelStore((s) => s.ownerRevision);
  const pending = useRendererActionStore(
    useShallow((state) =>
      Object.fromEntries([
        ["browser:create", state.pending[browserActionKey("browser:create", ownerRevision)]],
        ...tabs.flatMap((tab) => [
          [
            `browser:navigate:${tab.tabId}`,
            state.pending[browserActionKey(`browser:navigate:${tab.tabId}`, ownerRevision)],
          ],
          [
            `browser:close:${tab.tabId}`,
            state.pending[browserActionKey(`browser:close:${tab.tabId}`, ownerRevision)],
          ],
        ]),
      ]),
    ),
  );
  const groups = useBrowserPanelStore((s) => s.groups);
  const activeTabId = useBrowserPanelStore((s) => s.activeTabId);
  const attentionTabId = useBrowserPanelStore((s) => s.attentionTabId);
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ group: BrowserTabGroupInfo; x: number; y: number } | null>(
    null,
  );

  // Thread-owned groups display the thread's LIVE task title (which updates as
  // AI title generation completes), falling back to the stored label. Keep this
  // subscription above the empty-state return so the component always calls the
  // same hooks when the first browser tab arrives.
  const threadTitles = useAppStore(
    useShallow((s) => {
      const map: Record<string, string> = {};
      for (const g of groups) {
        if (!g.threadId) continue;
        const thread = s.threads.find((th) => th.id === g.threadId);
        if (thread) map[g.threadId] = thread.title;
      }
      return map;
    }),
  );

  if (tabs.length === 0) {
    return null;
  }

  const isHeader = variant === "header";
  const noDrag = isHeader ? "poracode-overlay-header__controls" : "";
  const containerClass = isHeader
    ? // Stretch tabs to the full titlebar height so their hit area reaches the
      // very top pixel: in fullscreen the cursor can slam to the top edge and
      // still land on a tab (Fitts's law). Empty strip space stays a window-drag
      // region; tabs themselves opt out via `__controls`.
      "flex h-full min-w-0 flex-1 items-stretch overflow-x-auto"
    : "poracode-browser-tab-strip flex items-center overflow-x-auto bg-[var(--content-background)] px-2 pt-0.5 pb-1.5";

  const groupById = new Map(groups.map((g) => [g.id, g]));
  const countByGroup = new Map<string, number>();
  for (const tab of tabs) {
    if (tab.groupId) countByGroup.set(tab.groupId, (countByGroup.get(tab.groupId) ?? 0) + 1);
  }

  const titleFor = (g: BrowserTabGroupInfo) =>
    (g.threadId ? threadTitles[g.threadId] : undefined) ?? g.title;

  const renderTab = (
    tab: BrowserTabInfo,
    opts: { grouped: boolean; isLastInGroup?: boolean; color?: string; marginClass: string },
  ) => {
    const active = tab.tabId === activeTabId;
    const attention = !active && tab.tabId === attentionTabId;
    const displayTitle =
      tab.internalPage === "downloads"
        ? t`Download history`
        : tab.internalPage === "passwords"
          ? t`Password manager`
          : tab.title || tab.url || t`New tab`;
    const activate = () => {
      if (!active) {
        activateBrowserTab(tab.tabId);
      }
    };
    const shapeKey = opts.grouped
      ? opts.isLastInGroup
        ? "groupedLast"
        : "groupedMiddle"
      : "standalone";
    const shapeClass = TAB_SHAPES[variant][shapeKey];
    const groupedStyle: CSSProperties | undefined =
      opts.grouped && opts.color
        ? ({
            borderColor: `${opts.color}45`,
            "--tab-group-bg": `${opts.color}0d`,
            "--tab-group-hover": `${opts.color}1c`,
          } as CSSProperties)
        : undefined;
    return (
      <div
        key={tab.tabId}
        role="button"
        tabIndex={0}
        draggable
        className={`poracode-browser-tab group relative flex w-40 min-w-[48px] shrink cursor-pointer items-center gap-1.5 overflow-hidden px-2.5 text-left text-[12px] transition-colors ${shapeClass} ${opts.marginClass} ${noDrag} ${
          active
            ? opts.grouped
              ? "bg-[var(--browser-tab-active,var(--row-active))] font-medium text-foreground"
              : "border-[var(--right-panel-tab-border)] bg-[var(--browser-tab-active,var(--row-active))] font-medium text-foreground shadow-2xs"
            : opts.grouped
              ? "bg-[var(--tab-group-bg)] text-muted hover:bg-[var(--tab-group-hover)] hover:text-foreground"
              : "border-transparent bg-transparent text-muted hover:bg-[var(--row-hover)] hover:text-foreground"
        } ${attention ? "ring-1 ring-amber-400/60" : ""} ${draggingTabId === tab.tabId ? "opacity-50" : ""}`}
        style={groupedStyle}
        onDragStart={(e) => {
          setDraggingTabId(tab.tabId);
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", tab.tabId);
        }}
        onDragEnd={() => setDraggingTabId(null)}
        onDragOver={(e) => {
          if (!draggingTabId || draggingTabId === tab.tabId) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
        }}
        onDrop={(e) => {
          const sourceTabId = e.dataTransfer.getData("text/plain") || draggingTabId;
          setDraggingTabId(null);
          if (!sourceTabId || sourceTabId === tab.tabId) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const position = e.clientX > rect.left + rect.width / 2 ? "after" : "before";
          readBridge()
            .browserMoveTab({ tabId: sourceTabId, targetTabId: tab.tabId, position })
            .catch(() => {});
        }}
        onClick={activate}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            activate();
          }
        }}
        title={tab.url}
      >
        {opts.grouped && opts.color ? (
          <span
            aria-hidden
            className="pointer-events-none absolute inset-y-0 left-0 w-px"
            style={{ backgroundColor: `${opts.color}24` }}
          />
        ) : null}
        <TabFavicon
          loading={
            tab.loading ||
            !!pending[`browser:navigate:${tab.tabId}`] ||
            !!pending[`browser:close:${tab.tabId}`]
          }
          {...(tab.faviconUrl ? { faviconUrl: tab.faviconUrl } : {})}
          {...(tab.internalPage ? { internalPage: tab.internalPage } : {})}
        />
        <span className="min-w-0 flex-1 truncate">{displayTitle}</span>
        <button
          type="button"
          aria-label={t`Close tab`}
          className="poracode-browser-tab-close hidden h-4 w-4 shrink-0 items-center justify-center rounded text-foreground/50 hover:bg-[var(--row-hover)] hover:text-foreground group-hover:flex group-focus-within:flex"
          title={t`Close tab`}
          disabled={!!pending[`browser:close:${tab.tabId}`]}
          onClick={(e) => {
            e.stopPropagation();
            editBrowserPresentation({ kind: "close", tabId: tab.tabId }, () =>
              readBridge().browserCloseTab({ tabId: tab.tabId }),
            );
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              e.stopPropagation();
              editBrowserPresentation({ kind: "close", tabId: tab.tabId }, () =>
                readBridge().browserCloseTab({ tabId: tab.tabId }),
              );
            }
          }}
        >
          <X className="size-3" />
        </button>
      </div>
    );
  };

  // All tabs + group chips render FLAT (direct flex children) so grouped tabs
  // size exactly like normal tabs. Spacing is per-item (`ml-1.5`) instead of a
  // container gap, and members of the same group render FLUSH (no left margin)
  // with a continuous tinted border spanning the chip and its tabs.
  const nodes: ReactNode[] = [];
  let prevGid: string | undefined;
  const marginFor = (flush: boolean) => (nodes.length === 0 || flush ? "" : "ml-1.5");
  for (let i = 0; i < tabs.length; i += 1) {
    const tab = tabs[i]!;
    const gid = tab.groupId;
    const group = gid ? groupById.get(gid) : undefined;
    const color = group ? groupColor(group.color) : undefined;
    if (gid && group && gid !== prevGid) {
      const g = group;
      nodes.push(
        <GroupChip
          key={`g-${gid}`}
          group={g}
          displayTitle={titleFor(g)}
          count={countByGroup.get(gid) ?? 0}
          noDrag={noDrag}
          variant={variant}
          marginClass={marginFor(false)}
          onContextMenu={(e) => {
            e.preventDefault();
            setMenu({ group: g, x: e.clientX, y: e.clientY });
          }}
        />,
      );
      prevGid = gid;
    }
    if (group?.collapsed) {
      prevGid = gid;
      continue;
    }
    const nextTab = tabs[i + 1];
    const isLastInGroup = !!group && nextTab?.groupId !== gid;
    // Groups are contiguous, so a rendered grouped tab is always flush with the
    // chip/previous member before it.
    nodes.push(
      renderTab(tab, {
        grouped: !!group,
        isLastInGroup,
        marginClass: marginFor(!!group),
        ...(color ? { color } : {}),
      }),
    );
    prevGid = gid;
  }

  return (
    <>
      <div className={containerClass}>
        {nodes}
        <button
          type="button"
          aria-label={t`New tab`}
          title={t`New tab`}
          className={`ml-1.5 flex size-6 shrink-0 self-center items-center justify-center rounded-3xl text-muted transition-colors hover:bg-[var(--row-hover)] hover:text-foreground ${noDrag}`}
          onClick={props.onCreateTab}
          disabled={!!pending["browser:create"]}
          aria-busy={!!pending["browser:create"]}
        >
          {pending["browser:create"] ? (
            <PixelLoader size="xs" aria-hidden />
          ) : (
            <Plus className="size-3.5" />
          )}
        </button>
      </div>
      {menu ? (
        <BrowserTabGroupMenu
          group={menu.group}
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
        />
      ) : null}
    </>
  );
}
