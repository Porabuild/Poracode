import { useEffect, useRef, useState, type ReactNode } from "react";
import { TextField } from "@heroui/react";
import { Input } from "@/renderer/components/common/Input";
import {
  ChevronsUpDown,
  ChevronDown,
  ChevronRight,
  GitPullRequest,
  ListFilter,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { useMobileBackHandler } from "@/renderer/components/common/mobileSheetStack";
import { EmptyState } from "@/renderer/components/common/EmptyState";
import { InlineAlert } from "@/renderer/components/common/InlineAlert";
import { PixelLoader } from "@/renderer/components/common/PixelLoader";
import { sidebarRowClass } from "@/renderer/components/common/SidebarButton";
import { MobilePageHeaderActions } from "@/renderer/components/layout/MobilePageHeaderActions";
import { MobileCircleButton } from "@/renderer/components/mobileComposer/MobileCircleButton";
import {
  sidebarBodyScrollClass,
  sidebarControlStackClass,
  sidebarGroupHeaderButtonClass,
  sidebarGroupHeaderRowClass,
} from "@/renderer/components/layout/sidebarChrome";
import { useScrollFade } from "@/renderer/hooks/useScrollFade";
import { useBrowserReviewOnline } from "@/renderer/browser/offlineReviewCache";
import { resolvePrStacks, isolatePrStack } from "@/shared/prStacks";
import { PrListRow } from "./PrListRow";
import { PrCompactListBar } from "./PrCompactListBar";
import { PrFilterMenu } from "./PrListMenus";
import {
  filterAndSortEntries,
  findReferencedEntry,
  groupEntries,
  pullRequestEntryKey,
  type PullRequestEntry,
} from "./prListModel";
import { usePrListController, type PrListController } from "./usePrListController";

type GroupId = "authored" | "reviewing" | "others";

type PrListPanelProps = {
  remoteDesktopId?: string | undefined;
  /**
   * Compact layout only: with `remoteDesktopId`, the bottom row shows the machine
   * picker between the filter and refresh actions. Without both, it has no picker.
   */
  onRemoteDesktopChange?: ((desktopId: string | null) => void) | undefined;
  selectedKey: string | null;
  onOpen: (entry: PullRequestEntry) => void;
  hideTitle?: boolean;
  /** True when mounted inside a `px-2` overlay sidebar column (no duplicate outer inset). */
  inSidebar?: boolean;
  controller?: PrListController;
};

/**
 * The review list: search (with `label:`, `author:` and `is:draft`), sort,
 * filters and the authored / review-requested / other groups. Used as the
 * overlay sidebar and as the compact list page.
 */
export function PrListPanel(props: PrListPanelProps) {
  return props.controller ? (
    <PrListPanelView {...props} controller={props.controller} />
  ) : (
    <PrListPanelWithController {...props} />
  );
}

function PrListPanelWithController(props: PrListPanelProps) {
  const controller = usePrListController({ remoteDesktopId: props.remoteDesktopId });
  return <PrListPanelView {...props} controller={controller} />;
}

function PrListPanelView(props: PrListPanelProps & { controller: PrListController }) {
  const { t } = useLingui();
  const compact = useCompactLayout();
  const browserOnline = useBrowserReviewOnline();
  const { controller } = props;
  const { data, filterControls, filterCount, clearFilters } = controller;
  const { filters, sort, state } = controller;
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<GroupId>>(() => new Set());
  const [referenceMiss, setReferenceMiss] = useState(false);
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const { setScrollContainer, scrollFadeStyle } = useScrollFade<HTMLDivElement>({
    contentRef: scrollContentRef,
    maxFadePx: 10,
  });
  const desktopInset = props.inSidebar ? "" : "px-2";

  const compactSearchVisible = !compact || searchOpen || query.length > 0 || referenceMiss;

  const closeCompactSearch = () => {
    setSearchOpen(false);
    setQuery("");
    setReferenceMiss(false);
  };

  useMobileBackHandler(compact && compactSearchVisible, closeCompactSearch);

  useEffect(() => {
    if (!compact || !searchOpen) return;
    const frame = requestAnimationFrame(() => searchInputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [compact, searchOpen]);

  const visible = filterAndSortEntries(data.entries, {
    query,
    filters,
    sort,
    accountKey: data.accountKey,
  });
  const groups = groupEntries(visible);
  const repositories = new Set(data.entries.map((entry) => entry.summary.repository));
  const stackPositions = new Map<string, { position: number; size: number }>();
  const entriesByRepo = new Map<string, PullRequestEntry[]>();
  for (const entry of data.entries) {
    if (entry.summary.pr.stack && entry.summary.pr.stack.size > 1) {
      stackPositions.set(pullRequestEntryKey(entry), {
        position: entry.summary.pr.stack.position,
        size: entry.summary.pr.stack.size,
      });
    }
    const repoKey = `${entry.project.id}\0${entry.summary.repository}`;
    const list = entriesByRepo.get(repoKey);
    if (list) list.push(entry);
    else entriesByRepo.set(repoKey, [entry]);
  }
  for (const repoEntries of entriesByRepo.values()) {
    const stacks = resolvePrStacks(
      repoEntries.map((entry) => ({
        repository: entry.summary.repository,
        number: entry.summary.pr.number,
        title: entry.summary.pr.title,
        url: entry.summary.pr.url,
        state: entry.summary.pr.state,
        isDraft: entry.summary.pr.isDraft,
        headBranch: entry.summary.headBranch,
        baseBranch: entry.summary.pr.baseBranch,
        ...(entry.summary.pr.headSha ? { headSha: entry.summary.pr.headSha } : {}),
        ...(entry.summary.pr.isInMergeQueue !== undefined
          ? { isInMergeQueue: entry.summary.pr.isInMergeQueue }
          : {}),
        ...(entry.summary.pr.stack ? { stack: entry.summary.pr.stack } : {}),
      })),
    );
    for (const chain of stacks) {
      for (const layer of chain.layers) {
        const stack = isolatePrStack(chain, layer.number);
        if (!stack) continue;
        const entry = repoEntries.find((item) => item.summary.pr.number === layer.number);
        if (entry) {
          const entryKey = pullRequestEntryKey(entry);
          const existing = stackPositions.get(entryKey);
          if (!existing || stack.layers.length > existing.size) {
            stackPositions.set(entryKey, {
              position: stack.layers.indexOf(layer) + 1,
              size: stack.layers.length,
            });
          }
        }
      }
    }
  }

  function submitSearch() {
    const referenced = findReferencedEntry(query, data.entries);
    if (referenced && referenced !== "ambiguous") {
      setQuery("");
      props.onOpen(referenced);
      return;
    }
    setReferenceMiss(/^#\d+$/.test(query.trim()) || /^https?:\/\//i.test(query.trim()));
  }

  function toggleGroup(id: GroupId) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const sections: { id: GroupId; title: ReactNode; entries: PullRequestEntry[] }[] = [
    { id: "authored", title: <Trans>Authored by me</Trans>, entries: groups.authored },
    { id: "reviewing", title: <Trans>Needs my review</Trans>, entries: groups.reviewing },
    { id: "others", title: <Trans>Others</Trans>, entries: groups.others },
  ];

  const filterSummary =
    state === "open"
      ? t`Open pull requests`
      : state === "merged"
        ? t`Merged pull requests`
        : state === "closed"
          ? t`Closed`
          : t`All pull requests`;
  const filterCountLabel = filterCount === 1 ? t`1 filter` : t`${filterCount} filters`;

  const searchField = (
    <>
      <div className="relative">
        <Search
          aria-hidden
          className={`pointer-events-none absolute top-1/2 z-10 size-3.5 -translate-y-1/2 text-muted ${
            compact ? "left-3" : "left-2.5"
          }`}
        />
        <TextField
          aria-label={t`Search or paste a pull request link`}
          value={query}
          onChange={(value) => {
            setQuery(value);
            setReferenceMiss(false);
          }}
        >
          <Input
            ref={searchInputRef}
            className={compact ? "h-10 pl-9 pr-9 text-sm" : "h-8 pl-8 text-xs"}
            placeholder={t`Search or paste a PR link`}
            onKeyDown={(event) => {
              if (event.key === "Enter") submitSearch();
              if (event.key === "Escape") {
                if (query) {
                  event.stopPropagation();
                  setQuery("");
                } else if (compact) {
                  event.stopPropagation();
                  closeCompactSearch();
                }
              }
            }}
          />
        </TextField>
        {compact ? (
          <button
            type="button"
            aria-label={t`Close search`}
            onClick={closeCompactSearch}
            className="absolute right-2.5 top-1/2 z-10 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-full text-muted hover:text-foreground"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        ) : null}
      </div>
      {referenceMiss ? (
        <p
          role="status"
          className={`text-[11px] text-muted ${compact ? "px-1 pt-1" : "px-2 pt-0.5"}`}
        >
          <Trans>That pull request is not in this list. Try another state filter.</Trans>
        </p>
      ) : null}
    </>
  );

  return (
    <div className={`relative flex h-full min-h-0 flex-col${compact ? " m-pr-list-page" : ""}`}>
      {compact ? (
        <MobilePageHeaderActions>
          <MobileCircleButton
            surface="header"
            aria-label={t`Refresh`}
            isDisabled={data.loading}
            onPress={data.refresh}
          >
            <RefreshCw className={`size-4 ${data.loading ? "animate-spin" : ""}`} />
          </MobileCircleButton>
        </MobilePageHeaderActions>
      ) : null}
      {compact || props.hideTitle ? null : (
        <div className={`flex shrink-0 items-center gap-1 pb-2 pt-1 ${desktopInset}`}>
          <h2 className="min-w-0 flex-1 truncate px-1 text-sm font-semibold text-foreground">
            <Trans>Pull requests</Trans>
          </h2>
        </div>
      )}
      {compact ? (
        compactSearchVisible ? (
          <div className="m-pr-list-search relative shrink-0 px-[var(--m-page-inline)] pb-2">
            {searchField}
          </div>
        ) : null
      ) : (
        <div className={`${sidebarControlStackClass} ${desktopInset}`.trim()}>
          <PrFilterMenu
            {...filterControls}
            onClearFilters={clearFilters}
            triggerClassName={`${sidebarRowClass({ size: "xs" })} h-8`}
            triggerLabel={
              filterCount > 0 ? `${filterSummary} · ${filterCountLabel}` : filterSummary
            }
            trigger={
              <>
                <ListFilter className="size-3.5 shrink-0 text-muted" aria-hidden />
                <span className="min-w-0 flex-1 truncate text-left">
                  {filterSummary}
                  {filterCount > 0 ? (
                    <span className="text-muted/70">
                      {" · "}
                      {filterCountLabel}
                    </span>
                  ) : null}
                </span>
                <ChevronsUpDown className="size-3.5 shrink-0 text-muted" aria-hidden />
              </>
            }
          />
          {searchField}
        </div>
      )}
      {!browserOnline ? (
        <p
          role="status"
          className={`shrink-0 pb-1.5 text-[11px] text-muted ${compact ? "px-[var(--m-page-inline)]" : props.inSidebar ? "px-2" : "px-3"}`}
        >
          <Trans>Offline</Trans>
        </p>
      ) : null}
      <div
        {...(compact ? {} : { ref: setScrollContainer, style: scrollFadeStyle })}
        className={
          compact
            ? `m-pr-list-scroll min-h-0 flex-1 overflow-y-auto px-[var(--m-page-inline)] pb-[calc(var(--m-floating-control-height)+2rem+env(safe-area-inset-bottom))]${
                compactSearchVisible ? " m-pr-list-scroll--with-search" : ""
              }`
            : props.inSidebar
              ? `${sidebarBodyScrollClass()} pb-2`
              : "min-h-0 flex-1 overflow-y-auto px-2 pb-3"
        }
      >
        <div {...(compact ? {} : { ref: scrollContentRef })}>
          {data.failures.map((failure) => (
            <InlineAlert
              key={failure.project.id}
              tone="danger"
              density="compact"
              className="mb-2 text-[11px]"
              title={<Trans>Could not load pull requests for {failure.project.name}.</Trans>}
            >
              <p className="mt-0.5 text-muted">{failure.message}</p>
            </InlineAlert>
          ))}
          {visible.length > 0 ? (
            sections.map((section) =>
              section.entries.length === 0 ? null : (
                <section key={section.id} className="mb-2">
                  <div className={`${sidebarGroupHeaderRowClass} ${compact ? "" : "py-1"}`}>
                    <button
                      type="button"
                      aria-expanded={!collapsed.has(section.id)}
                      className={`${sidebarGroupHeaderButtonClass} ${
                        compact
                          ? "poracode-sidebar-touch-row min-h-9"
                          : "transition-colors hover:text-foreground"
                      }`}
                      onClick={() => toggleGroup(section.id)}
                    >
                      {collapsed.has(section.id) ? (
                        <ChevronRight className="size-3.5 shrink-0" aria-hidden />
                      ) : (
                        <ChevronDown className="size-3.5 shrink-0" aria-hidden />
                      )}
                      {section.title}
                      <span className="font-normal tabular-nums text-muted/70">
                        {section.entries.length}
                      </span>
                    </button>
                  </div>
                  {collapsed.has(section.id) ? null : (
                    <div className={compact ? "space-y-1.5" : "space-y-0.5"}>
                      {section.entries.map((entry) => {
                        const key = pullRequestEntryKey(entry);
                        return (
                          <PrListRow
                            key={key}
                            entry={entry}
                            selected={props.selectedKey === key}
                            showRepository={repositories.size > 1}
                            stackPosition={stackPositions.get(key)}
                            onOpen={() => props.onOpen(entry)}
                          />
                        );
                      })}
                    </div>
                  )}
                </section>
              ),
            )
          ) : data.loadingRows ? (
            <div
              role="status"
              aria-label={t`Loading pull requests`}
              className="flex justify-center py-10"
            >
              <PixelLoader size="md" />
            </div>
          ) : (
            <EmptyState
              icon={<GitPullRequest className="size-6" />}
              title={
                <span className="text-xs">
                  {data.projects.length === 0 ? (
                    data.hasProjects ? (
                      <Trans>No reachable projects in this workspace.</Trans>
                    ) : (
                      <Trans>Add a project to see pull requests.</Trans>
                    )
                  ) : data.entries.length === 0 && data.failures.length > 0 ? (
                    <Trans>Could not load pull requests.</Trans>
                  ) : data.entries.length === 0 && data.failures.length === 0 ? (
                    <Trans>No pull requests found.</Trans>
                  ) : (
                    <Trans>No matching pull requests.</Trans>
                  )}
                </span>
              }
            />
          )}
          {data.loadingRows && visible.length > 0 ? (
            <div
              role="status"
              aria-label={t`Loading pull requests`}
              className="flex justify-center py-2"
            >
              <PixelLoader size="xs" />
            </div>
          ) : null}
        </div>
      </div>
      {compact ? (
        <PrCompactListBar
          sort={sort}
          onSortChange={controller.setSort}
          filterControls={filterControls}
          searchOpen={compactSearchVisible}
          onToggleSearch={() => {
            if (compactSearchVisible) closeCompactSearch();
            else setSearchOpen(true);
          }}
          onClearFilters={clearFilters}
          desktopId={props.remoteDesktopId}
          onDesktopChange={props.onRemoteDesktopChange}
        />
      ) : null}
    </div>
  );
}
