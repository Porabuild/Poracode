import { useDeferredValue, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Search, X } from "lucide-react";
import { EmptyState } from "@/renderer/components/common/EmptyState";
import {
  ResponsiveMenuSurface,
  useResponsiveMenu,
} from "@/renderer/components/common/ResponsiveMenuSurface";
import { useMenuSearchAutofocus } from "@/renderer/components/common/ProviderModelMenu/parts/useMenuSearchAutofocus";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import {
  computeTargetToggleUpdates,
  countVisibleModels,
  modelGroupCheckState,
  modelRowCheckState,
  type ProviderVisibilityGroup,
  type VisibilityListItem,
  type VisibilityModelRow,
} from "./modelVisibilityCatalog";
import type { ModelVisibilityEntry } from "./modelVisibilityGroups";
import {
  MobileFilterChip,
  ProviderRailButton,
  SurfaceTabButton,
} from "./ProviderModelVisibilityControls";
import { VisibilityCheckIndicator, type CheckStateLabels } from "./VisibilityCheckIndicator";
import {
  VIRTUALIZE_THRESHOLD,
  VirtualizedVisibilityListbox,
  VisibilityOptionEntry,
  findOptionElementById,
  type FlatVisibilityEntry,
} from "./VisibilityVirtualListbox";

function buildHiddenMap(
  hiddenIdsByKey: Readonly<Record<string, readonly string[] | undefined>>,
): Map<string, ReadonlySet<string>> {
  return new Map<string, ReadonlySet<string>>(
    Object.entries(hiddenIdsByKey).map(([key, ids]) => [key, new Set(ids ?? [])]),
  );
}

function isFocusableEntry(entry: FlatVisibilityEntry): boolean {
  return entry.kind !== "plain";
}

function buildFocusedEntries(
  scopeItems: readonly VisibilityListItem[],
  isSearching: boolean,
  showSurfaceBadges: boolean,
  formatPlainLabel: (
    label: Extract<VisibilityListItem, { type: "header-plain" }>["label"],
  ) => string,
): FlatVisibilityEntry[] {
  let activeSubRows: ReadonlySet<VisibilityModelRow> | undefined;
  return scopeItems.map((item, index) => {
    if (item.type === "header-plain") {
      activeSubRows = undefined;
      return {
        kind: "plain",
        id: item.id,
        label: formatPlainLabel(item.label),
      };
    }
    if (item.type === "header-sub") {
      activeSubRows = new Set(item.modelRows);
      const prev = scopeItems[index - 1];
      const hasTopDivider = Boolean(!isSearching && prev?.type === "model" && prev.isPrimary);
      return {
        kind: "sub",
        id: item.id,
        label: item.label,
        modelRows: item.modelRows,
        ...(hasTopDivider ? { hasTopDivider: true } : {}),
      };
    }
    const isUnderSub = Boolean(!isSearching && activeSubRows?.has(item));
    if (!isUnderSub) activeSubRows = undefined;
    return {
      kind: "model",
      id: item.id,
      row: item,
      indent: isUnderSub,
      showSubLabel: isSearching,
      showSurfaceBadges,
    };
  });
}

function buildCrossProviderEntries(
  matchingGroups: readonly {
    group: ProviderVisibilityGroup;
    matches: readonly VisibilityModelRow[];
  }[],
): FlatVisibilityEntry[] {
  const entries: FlatVisibilityEntry[] = [];
  for (const { group, matches } of matchingGroups) {
    const showSurfaceBadges = group.surfaces.length > 1;
    entries.push({
      kind: "provider",
      id: `search-provider:${group.kind}`,
      group,
      matches,
    });
    for (const row of matches) {
      entries.push({
        kind: "model",
        id: row.id,
        row,
        indent: false,
        showSubLabel: true,
        showSurfaceBadges,
      });
    }
  }
  return entries;
}

function ProviderModelVisibilityPanel(props: {
  groups: readonly ProviderVisibilityGroup[];
  hiddenByKey: ReadonlyMap<string, ReadonlySet<string>>;
  onHiddenIdsChange: (updates: ReadonlyMap<string, string[]>) => void;
  listAriaLabel: string;
  mobile: boolean;
  onClose: () => void;
}) {
  const { groups, hiddenByKey, onHiddenIdsChange, listAriaLabel, mobile, onClose } = props;
  const { t } = useLingui();
  const [search, setSearch] = useState("");
  const [selectedKind, setSelectedKind] = useState<string | null>(groups[0]?.kind ?? null);
  const [searchScopeKind, setSearchScopeKind] = useState<string | null>(null);
  const [surfaceByKind, setSurfaceByKind] = useState<Record<string, string>>({});
  const [focusedOptionId, setFocusedOptionId] = useState<string | null>(null);
  const deferredSearch = useDeferredValue(search);
  const searchRef = useRef<HTMLInputElement>(null);
  const listboxRef = useRef<HTMLDivElement>(null);
  const scrollToIndexRef = useRef<((index: number) => void) | null>(null);
  const focusFrameRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (focusFrameRef.current !== null) {
        cancelAnimationFrame(focusFrameRef.current);
        focusFrameRef.current = null;
      }
    };
  }, []);

  useMenuSearchAutofocus(true, mobile, searchRef);

  const checkStateLabels: CheckStateLabels = {
    all: t`Checked`,
    some: t`Partially checked`,
    none: t`Unchecked`,
  };
  const fastModeLabel = t`Supports Fast mode`;
  const allFilterLabel = t({
    message: "All",
    context: "modelVisibilityFilter",
    comment: "Filter chip showing all providers or all model surfaces",
  });

  const activeKind =
    selectedKind && groups.some((group) => group.kind === selectedKind)
      ? selectedKind
      : (groups[0]?.kind ?? null);

  const multiProvider = groups.length > 1;
  const query = deferredSearch.trim().toLowerCase();
  const isSearching = query.length > 0;

  const matchingGroups = isSearching
    ? groups.flatMap((group) => {
        const providerHit = group.searchText.includes(query);
        const matches = providerHit
          ? group.unifiedModels
          : group.unifiedModels.filter((model) => model.searchText.includes(query));
        return matches.length > 0 ? [{ group, matches }] : [];
      })
    : [];

  const effectiveSearchScope =
    multiProvider &&
    isSearching &&
    searchScopeKind !== null &&
    matchingGroups.some(({ group }) => group.kind === searchScopeKind)
      ? searchScopeKind
      : null;

  const showCrossProviderSearch = multiProvider && isSearching && effectiveSearchScope === null;

  const focusedGroup =
    multiProvider && isSearching
      ? matchingGroups.find(({ group }) => group.kind === effectiveSearchScope)?.group
      : groups.find((group) => group.kind === activeKind);

  const rawSurfaceId = focusedGroup ? (surfaceByKind[focusedGroup.kind] ?? "all") : "all";
  const effectiveSurface =
    focusedGroup && rawSurfaceId !== "all"
      ? focusedGroup.surfaces.find((surface) => surface.id === rawSurfaceId)
      : undefined;
  const activeSurfaceId = effectiveSurface?.id ?? "all";
  const providerQueryHit = Boolean(
    focusedGroup && isSearching && focusedGroup.searchText.includes(query),
  );

  const focusedScopeModels: readonly VisibilityModelRow[] = focusedGroup
    ? isSearching && !providerQueryHit
      ? (effectiveSurface ? effectiveSurface.models : focusedGroup.unifiedModels).filter((model) =>
          model.searchText.includes(query),
        )
      : effectiveSurface
        ? effectiveSurface.models
        : focusedGroup.unifiedModels
    : [];
  const focusedScopeItems: readonly VisibilityListItem[] = focusedGroup
    ? isSearching
      ? focusedScopeModels
      : effectiveSurface
        ? effectiveSurface.items
        : focusedGroup.unifiedItems
    : [];

  const activeScopeModels: readonly VisibilityModelRow[] = showCrossProviderSearch
    ? matchingGroups.flatMap(({ matches }) => matches)
    : focusedGroup
      ? focusedScopeModels
      : [];
  const scopeLabel =
    !showCrossProviderSearch && focusedGroup
      ? multiProvider
        ? effectiveSurface
          ? `${focusedGroup.label} · ${effectiveSurface.label}`
          : focusedGroup.label
        : effectiveSurface?.label
      : undefined;

  const visibleCount = countVisibleModels(activeScopeModels, hiddenByKey);
  const totalCount = activeScopeModels.length;

  function toggleTargets(targets: readonly ModelVisibilityEntry[], nextHidden: boolean) {
    const updates = computeTargetToggleUpdates(targets, nextHidden, hiddenByKey);
    if (updates.size > 0) onHiddenIdsChange(updates);
  }

  function toggleRow(row: VisibilityModelRow) {
    const state = modelRowCheckState(row, hiddenByKey);
    toggleTargets(row.targets, state === "all");
  }

  function toggleRows(rows: readonly VisibilityModelRow[]) {
    if (rows.length === 0) return;
    const state = modelGroupCheckState(rows, hiddenByKey);
    toggleTargets(
      rows.flatMap((row) => row.targets),
      state === "all",
    );
  }

  function setScopeHidden(hideAll: boolean) {
    if (activeScopeModels.length === 0) return;
    toggleTargets(
      activeScopeModels.flatMap((row) => row.targets),
      hideAll,
    );
  }

  function focusEntry(
    entries: readonly FlatVisibilityEntry[],
    index: number,
    direction: 1 | -1 = 1,
  ): boolean {
    if (focusFrameRef.current !== null) {
      cancelAnimationFrame(focusFrameRef.current);
      focusFrameRef.current = null;
    }
    if (entries.length === 0 || index < 0 || index >= entries.length) return false;
    let cursor = index;
    while (cursor >= 0 && cursor < entries.length) {
      const candidate = entries[cursor];
      if (candidate && isFocusableEntry(candidate)) {
        setFocusedOptionId(candidate.id);
        if (entries.length > VIRTUALIZE_THRESHOLD && scrollToIndexRef.current) {
          scrollToIndexRef.current(cursor);
        }
        const existing = findOptionElementById(listboxRef.current, candidate.id);
        if (existing) {
          existing.focus();
          return true;
        }
        focusFrameRef.current = requestAnimationFrame(() => {
          focusFrameRef.current = null;
          findOptionElementById(listboxRef.current, candidate.id)?.focus();
        });
        return true;
      }
      cursor += direction;
    }
    return false;
  }

  const scrollScopeKey = `${activeKind ?? ""}\0${activeSurfaceId}\0${effectiveSearchScope ?? ""}\0${query}`;
  const prevScrollScopeRef = useRef(scrollScopeKey);
  useEffect(() => {
    if (prevScrollScopeRef.current === scrollScopeKey) return;
    prevScrollScopeRef.current = scrollScopeKey;
    if (listboxRef.current) listboxRef.current.scrollTop = 0;
  }, [listboxRef, scrollScopeKey]);

  function handleOptionNavigationKey(
    event: KeyboardEvent<HTMLElement>,
    entries: readonly FlatVisibilityEntry[],
    currentIdx: number,
  ) {
    if (entries.length === 0 || currentIdx < 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusEntry(entries, currentIdx + 1, 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!focusEntry(entries, currentIdx - 1, -1)) searchRef.current?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      focusEntry(entries, 0, 1);
    } else if (event.key === "End") {
      event.preventDefault();
      focusEntry(entries, entries.length - 1, -1);
    }
  }

  const showSurfaceBadges = activeSurfaceId === "all" && (focusedGroup?.surfaces.length ?? 0) > 1;
  const activeEntries = showCrossProviderSearch
    ? buildCrossProviderEntries(matchingGroups)
    : focusedGroup
      ? buildFocusedEntries(focusedScopeItems, isSearching, showSurfaceBadges, (label) => t(label))
      : [];

  function renderFocusedPane(group: ProviderVisibilityGroup) {
    const scopeVisible = countVisibleModels(focusedScopeModels, hiddenByKey);
    const scopeTotal = focusedScopeModels.length;
    const scopeState = modelGroupCheckState(focusedScopeModels, hiddenByKey);
    const activeTabIndexId =
      focusedOptionId &&
      activeEntries.some((item) => item.id === focusedOptionId && isFocusableEntry(item))
        ? focusedOptionId
        : activeEntries.find(isFocusableEntry)?.id;

    const surfaceTabIds = ["all", ...group.surfaces.map((surface) => surface.id)];

    function handleSurfaceTabKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
      const idx = surfaceTabIds.indexOf(activeSurfaceId);
      if (idx < 0) return;
      let nextIdx = -1;
      if (event.key === "ArrowRight") nextIdx = (idx + 1) % surfaceTabIds.length;
      else if (event.key === "ArrowLeft")
        nextIdx = (idx - 1 + surfaceTabIds.length) % surfaceTabIds.length;
      else if (event.key === "Home") nextIdx = 0;
      else if (event.key === "End") nextIdx = surfaceTabIds.length - 1;
      if (nextIdx < 0) return;
      event.preventDefault();
      const nextId = surfaceTabIds[nextIdx]!;
      setSurfaceByKind((prev) => ({ ...prev, [group.kind]: nextId }));
      const tabs = event.currentTarget
        .closest('[role="tablist"]')
        ?.querySelectorAll<HTMLElement>('[role="tab"]');
      tabs?.[nextIdx]?.focus();
    }

    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <button
          type="button"
          role="checkbox"
          aria-checked={scopeState === "all" ? "true" : scopeState === "none" ? "false" : "mixed"}
          aria-label={effectiveSurface ? `${group.label} · ${effectiveSurface.label}` : group.label}
          disabled={scopeTotal === 0}
          onClick={() => toggleRows(focusedScopeModels)}
          className="group flex shrink-0 items-center gap-2 border-b border-border/40 bg-overlay px-3 py-2 text-left transition-colors hover:bg-[var(--row-hover)] disabled:opacity-50"
        >
          <VisibilityCheckIndicator state={scopeState} />
          <ProviderIcon
            kind={group.kind}
            {...(group.icon ? { icon: group.icon } : {})}
            fallbackLabel={group.label}
            tone="active"
            className="size-3.5 shrink-0"
          />
          <span className="min-w-0 truncate text-xs font-semibold text-foreground">
            {effectiveSurface ? `${group.label} · ${effectiveSurface.label}` : group.label}
          </span>
          <span className="ml-auto shrink-0 tabular-nums text-[11px] text-muted">
            {scopeVisible} / {scopeTotal}
          </span>
        </button>

        {group.surfaces.length > 1 ? (
          <div
            role="tablist"
            aria-label={t`Model surface`}
            className="no-scrollbar flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/40 bg-surface-secondary/25 px-2.5 py-1.5"
          >
            <SurfaceTabButton
              isSelected={activeSurfaceId === "all"}
              label={allFilterLabel}
              count={
                isSearching && !providerQueryHit
                  ? group.unifiedModels.filter((m) => m.searchText.includes(query)).length
                  : group.unifiedModels.length
              }
              onKeyDown={handleSurfaceTabKeyDown}
              onSelect={() => setSurfaceByKind((prev) => ({ ...prev, [group.kind]: "all" }))}
            />
            {group.surfaces.map((surface) => {
              const count =
                isSearching && !providerQueryHit
                  ? surface.models.filter((m) => m.searchText.includes(query)).length
                  : surface.models.length;
              return (
                <SurfaceTabButton
                  key={surface.id}
                  isSelected={activeSurfaceId === surface.id}
                  label={surface.label}
                  count={count}
                  onKeyDown={handleSurfaceTabKeyDown}
                  onSelect={() =>
                    setSurfaceByKind((prev) => ({ ...prev, [group.kind]: surface.id }))
                  }
                />
              );
            })}
          </div>
        ) : null}

        {activeEntries.length === 0 ? (
          <EmptyState density="compact">
            <Trans>No models found</Trans>
          </EmptyState>
        ) : activeEntries.length > VIRTUALIZE_THRESHOLD ? (
          <VirtualizedVisibilityListbox
            entries={activeEntries}
            listboxRef={listboxRef}
            scrollToIndexRef={scrollToIndexRef}
            listAriaLabel={listAriaLabel}
            mobile={mobile}
            hiddenByKey={hiddenByKey}
            activeTabIndexId={activeTabIndexId}
            fastModeLabel={fastModeLabel}
            checkStateLabels={checkStateLabels}
            onFocusOption={setFocusedOptionId}
            onNavigateKey={(event, index) => handleOptionNavigationKey(event, activeEntries, index)}
            onToggleRow={toggleRow}
            onToggleRows={toggleRows}
          />
        ) : (
          <div
            ref={listboxRef}
            role="listbox"
            aria-label={listAriaLabel}
            aria-multiselectable="true"
            className={`poracode-menu no-scrollbar min-h-0 flex-1 overflow-y-auto py-1${
              mobile ? " m-sheet-list" : ""
            }`}
          >
            {activeEntries.map((entry, index) => (
              <VisibilityOptionEntry
                key={entry.id}
                entry={entry}
                index={index}
                hiddenByKey={hiddenByKey}
                activeTabIndexId={activeTabIndexId}
                fastModeLabel={fastModeLabel}
                checkStateLabels={checkStateLabels}
                mobile={mobile}
                onFocusOption={setFocusedOptionId}
                onNavigateKey={(event, idx) => handleOptionNavigationKey(event, activeEntries, idx)}
                onToggleRow={toggleRow}
                onToggleRows={toggleRows}
              />
            ))}
          </div>
        )}
      </div>
    );
  }

  function renderCrossProviderSearchPane() {
    if (matchingGroups.length === 0) {
      return (
        <EmptyState density="compact" className="min-h-0 flex-1">
          <Trans>No models found</Trans>
        </EmptyState>
      );
    }

    const activeTabIndexId =
      focusedOptionId &&
      activeEntries.some((entry) => entry.id === focusedOptionId && isFocusableEntry(entry))
        ? focusedOptionId
        : activeEntries.find(isFocusableEntry)?.id;

    if (activeEntries.length > VIRTUALIZE_THRESHOLD) {
      return (
        <VirtualizedVisibilityListbox
          entries={activeEntries}
          listboxRef={listboxRef}
          scrollToIndexRef={scrollToIndexRef}
          listAriaLabel={listAriaLabel}
          mobile={mobile}
          hiddenByKey={hiddenByKey}
          activeTabIndexId={activeTabIndexId}
          fastModeLabel={fastModeLabel}
          checkStateLabels={checkStateLabels}
          onFocusOption={setFocusedOptionId}
          onNavigateKey={(event, index) => handleOptionNavigationKey(event, activeEntries, index)}
          onToggleRow={toggleRow}
          onToggleRows={toggleRows}
        />
      );
    }

    const groupedEntrySections: {
      group: ProviderVisibilityGroup;
      headerIndex: number;
      rowIndices: number[];
    }[] = [];
    let runningIndex = 0;
    for (const { group, matches } of matchingGroups) {
      const headerIndex = runningIndex;
      runningIndex += 1;
      const rowIndices: number[] = [];
      for (let i = 0; i < matches.length; i += 1) {
        rowIndices.push(runningIndex);
        runningIndex += 1;
      }
      groupedEntrySections.push({ group, headerIndex, rowIndices });
    }

    return (
      <div
        ref={listboxRef}
        role="listbox"
        aria-label={listAriaLabel}
        aria-multiselectable="true"
        className={`poracode-menu no-scrollbar min-h-0 flex-1 overflow-y-auto py-1${
          mobile ? " m-sheet-list" : ""
        }`}
      >
        {groupedEntrySections.map(({ group, headerIndex, rowIndices }) => {
          const headerEntry = activeEntries[headerIndex]!;
          return (
            <div key={group.kind} role="group" aria-label={group.label} className="mb-1 last:mb-0">
              <VisibilityOptionEntry
                entry={headerEntry}
                index={headerIndex}
                hiddenByKey={hiddenByKey}
                activeTabIndexId={activeTabIndexId}
                fastModeLabel={fastModeLabel}
                checkStateLabels={checkStateLabels}
                mobile={mobile}
                onFocusOption={setFocusedOptionId}
                onNavigateKey={(event, idx) => handleOptionNavigationKey(event, activeEntries, idx)}
                onToggleRow={toggleRow}
                onToggleRows={toggleRows}
              />
              {rowIndices.map((entryIndex) => {
                const entry = activeEntries[entryIndex]!;
                return (
                  <VisibilityOptionEntry
                    key={entry.id}
                    entry={entry}
                    index={entryIndex}
                    hiddenByKey={hiddenByKey}
                    activeTabIndexId={activeTabIndexId}
                    fastModeLabel={fastModeLabel}
                    checkStateLabels={checkStateLabels}
                    mobile={mobile}
                    onFocusOption={setFocusedOptionId}
                    onNavigateKey={(event, idx) =>
                      handleOptionNavigationKey(event, activeEntries, idx)
                    }
                    onToggleRow={toggleRow}
                    onToggleRows={toggleRows}
                  />
                );
              })}
            </div>
          );
        })}
      </div>
    );
  }

  function renderDesktopRail() {
    if (!multiProvider) return null;

    if (isSearching) {
      if (matchingGroups.length === 0) return null;
      const allMatchModels = matchingGroups.flatMap(({ matches }) => matches);
      const allMatchVisible = countVisibleModels(allMatchModels, hiddenByKey);
      return (
        <div
          role="group"
          aria-label={t`Providers`}
          className="no-scrollbar flex w-52 shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-border/60 bg-surface-secondary/20 p-1.5"
        >
          <button
            type="button"
            aria-current={effectiveSearchScope === null ? "true" : undefined}
            onClick={() => setSearchScopeKind(null)}
            className={`flex h-8 w-full shrink-0 items-center gap-2 rounded-2xl px-2 text-left text-xs transition-colors ${
              effectiveSearchScope === null
                ? "bg-[var(--row-active)] font-medium text-foreground"
                : "text-foreground/80 hover:bg-[var(--row-hover)] hover:text-foreground"
            }`}
          >
            <span className="min-w-0 flex-1 truncate">{allFilterLabel}</span>
            <span className="shrink-0 tabular-nums text-[10px] text-muted">
              {allMatchVisible}/{allMatchModels.length}
            </span>
          </button>
          <div className="my-0.5 border-t border-border/40" />
          {matchingGroups.map(({ group, matches }) => {
            const isSelected = effectiveSearchScope === group.kind;
            const matchVisible = countVisibleModels(matches, hiddenByKey);
            return (
              <ProviderRailButton
                key={group.kind}
                group={group}
                isSelected={isSelected}
                visible={matchVisible}
                total={matches.length}
                onSelect={() => {
                  setSelectedKind(group.kind);
                  setSearchScopeKind(group.kind);
                  setSurfaceByKind((prev) => ({ ...prev, [group.kind]: "all" }));
                }}
              />
            );
          })}
        </div>
      );
    }

    return (
      <div
        role="group"
        aria-label={t`Providers`}
        className="no-scrollbar flex w-52 shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-border/60 bg-surface-secondary/20 p-1.5"
      >
        {groups.map((group) => {
          const isSelected = group.kind === activeKind;
          const groupVisible = countVisibleModels(group.unifiedModels, hiddenByKey);
          return (
            <ProviderRailButton
              key={group.kind}
              group={group}
              isSelected={isSelected}
              visible={groupVisible}
              total={group.unifiedModels.length}
              onSelect={() => setSelectedKind(group.kind)}
            />
          );
        })}
      </div>
    );
  }

  function renderMobileProviderStrip() {
    if (!multiProvider) return null;

    if (isSearching) {
      if (matchingGroups.length <= 1) return null;
      const allMatchModels = matchingGroups.flatMap(({ matches }) => matches);
      return (
        <div
          role="group"
          aria-label={t`Providers`}
          className="no-scrollbar flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/40 px-2.5 py-1.5"
        >
          <MobileFilterChip
            isSelected={effectiveSearchScope === null}
            label={allFilterLabel}
            count={`${allMatchModels.length}`}
            onSelect={() => setSearchScopeKind(null)}
          />
          {matchingGroups.map(({ group, matches }) => (
            <MobileFilterChip
              key={group.kind}
              isSelected={effectiveSearchScope === group.kind}
              label={group.label}
              count={`${matches.length}`}
              onSelect={() => {
                setSelectedKind(group.kind);
                setSearchScopeKind(group.kind);
                setSurfaceByKind((prev) => ({ ...prev, [group.kind]: "all" }));
              }}
            />
          ))}
        </div>
      );
    }

    return (
      <div
        role="group"
        aria-label={t`Providers`}
        className="no-scrollbar flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/40 px-2.5 py-1.5"
      >
        {groups.map((group) => {
          const groupVisible = countVisibleModels(group.unifiedModels, hiddenByKey);
          const isSelected = group.kind === activeKind;
          return (
            <MobileFilterChip
              key={group.kind}
              isSelected={isSelected}
              label={group.label}
              count={`${groupVisible}/${group.unifiedModels.length}`}
              icon={
                <ProviderIcon
                  kind={group.kind}
                  {...(group.icon ? { icon: group.icon } : {})}
                  fallbackLabel={group.label}
                  tone={isSelected ? "active" : "inactive"}
                  className="size-3 shrink-0"
                />
              }
              onSelect={() => setSelectedKind(group.kind)}
            />
          );
        })}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <Search className="size-3.5 shrink-0 text-muted" />
        <input
          ref={searchRef}
          aria-label={t`Search models`}
          className="min-w-0 flex-1 bg-transparent text-sm text-foreground placeholder:text-muted outline-none"
          placeholder={t`Search models...`}
          value={search}
          onChange={(event) => {
            const nextValue = event.target.value;
            setSearch(nextValue);
            if (nextValue.trim() === "") setSearchScopeKind(null);
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "ArrowDown") {
              event.preventDefault();
              focusEntry(activeEntries, 0);
              return;
            }
            if (event.key === "Escape") {
              if (search) {
                event.preventDefault();
                setSearch("");
                setSearchScopeKind(null);
              } else {
                onClose();
              }
            }
          }}
        />
        {search ? (
          <button
            type="button"
            aria-label={t`Clear search`}
            onClick={() => {
              setSearch("");
              setSearchScopeKind(null);
              searchRef.current?.focus();
            }}
            className="flex size-5 shrink-0 items-center justify-center rounded-xl text-muted transition-colors hover:bg-foreground/10 hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/40 px-3 py-1.5 text-[10px] uppercase tracking-wider text-muted/80">
        <span className="min-w-0 truncate tabular-nums">
          {scopeLabel ? `${scopeLabel} · ` : null}
          <Trans>
            {visibleCount} of {totalCount} visible
          </Trans>
        </span>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            disabled={totalCount === 0}
            className="text-foreground/70 transition-colors hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
            onClick={() => setScopeHidden(false)}
          >
            <Trans>Show all</Trans>
          </button>
          <span className="text-muted/40">·</span>
          <button
            type="button"
            disabled={totalCount === 0}
            className="text-foreground/70 transition-colors hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
            onClick={() => setScopeHidden(true)}
          >
            <Trans>Hide all</Trans>
          </button>
        </div>
      </div>

      {mobile ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {renderMobileProviderStrip()}
          {showCrossProviderSearch
            ? renderCrossProviderSearchPane()
            : focusedGroup
              ? renderFocusedPane(focusedGroup)
              : renderCrossProviderSearchPane()}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          {renderDesktopRail()}
          {showCrossProviderSearch
            ? renderCrossProviderSearchPane()
            : focusedGroup
              ? renderFocusedPane(focusedGroup)
              : renderCrossProviderSearchPane()}
        </div>
      )}
    </div>
  );
}

export function ProviderModelVisibilityPopover(props: {
  groups: readonly ProviderVisibilityGroup[];
  hiddenIdsByKey: Readonly<Record<string, readonly string[] | undefined>>;
  onHiddenIdsChange: (updates: ReadonlyMap<string, string[]>) => void;
  listAriaLabel: string;
  triggerClassName?: string;
  isDisabled?: boolean;
}) {
  const { groups, hiddenIdsByKey, onHiddenIdsChange, listAriaLabel } = props;
  const { mobile } = useResponsiveMenu();
  const [isOpen, setIsOpen] = useState(false);

  const hiddenByKey = buildHiddenMap(hiddenIdsByKey);
  const allTotalCount = groups.reduce((sum, group) => sum + group.unifiedModels.length, 0);
  const allVisibleCount = groups.reduce(
    (sum, group) => sum + countVisibleModels(group.unifiedModels, hiddenByKey),
    0,
  );
  const multiProvider = groups.length > 1;
  const isDisabled = props.isDisabled === true;
  const open = isOpen && !isDisabled;

  const trigger = (
    <Button
      variant="secondary"
      size="sm"
      aria-label={listAriaLabel}
      isDisabled={isDisabled}
      className={props.triggerClassName ?? "tabular-nums"}
      {...(mobile
        ? {
            onPress: () => {
              if (!isDisabled) setIsOpen(true);
            },
          }
        : {})}
    >
      <span className="tabular-nums">{`${allVisibleCount} / ${allTotalCount}`}</span>
    </Button>
  );

  return (
    <ResponsiveMenuSurface
      isOpen={open}
      onOpenChange={(nextOpen) => setIsOpen(nextOpen && !isDisabled)}
      label={listAriaLabel}
      trigger={trigger}
      placement="bottom end"
      maxHeight={448}
      contentClassName={
        multiProvider
          ? "w-[36rem] max-w-[calc(100vw-2rem)] p-0"
          : "w-96 max-w-[calc(100vw-2rem)] p-0"
      }
      dialogClassName={
        multiProvider
          ? "flex h-[28rem] max-h-[inherit] flex-col overflow-hidden !p-0"
          : "flex max-h-[inherit] flex-col overflow-hidden !p-0"
      }
    >
      {open ? (
        <ProviderModelVisibilityPanel
          groups={groups}
          hiddenByKey={hiddenByKey}
          onHiddenIdsChange={onHiddenIdsChange}
          listAriaLabel={listAriaLabel}
          mobile={mobile}
          onClose={() => setIsOpen(false)}
        />
      ) : null}
    </ResponsiveMenuSurface>
  );
}
