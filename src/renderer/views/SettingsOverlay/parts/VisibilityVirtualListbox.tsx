import { useEffect, type KeyboardEvent, type RefObject } from "react";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import {
  countVisibleModels,
  modelGroupCheckState,
  modelRowCheckState,
  type ProviderVisibilityGroup,
  type VisibilityModelRow,
} from "./modelVisibilityCatalog";
import { ModelOptionRow } from "./ProviderModelVisibilityControls";
import {
  CheckStateHint,
  VisibilityCheckIndicator,
  type CheckStateLabels,
} from "./VisibilityCheckIndicator";

export const VIRTUALIZE_THRESHOLD = 80;

export type FlatVisibilityEntry =
  | {
      readonly kind: "plain";
      readonly id: string;
      readonly label: string;
    }
  | {
      readonly kind: "sub";
      readonly id: string;
      readonly label: string;
      readonly modelRows: readonly VisibilityModelRow[];
      readonly hasTopDivider?: boolean;
    }
  | {
      readonly kind: "provider";
      readonly id: string;
      readonly group: ProviderVisibilityGroup;
      readonly matches: readonly VisibilityModelRow[];
    }
  | {
      readonly kind: "model";
      readonly id: string;
      readonly row: VisibilityModelRow;
      readonly indent: boolean;
      readonly showSubLabel: boolean;
      readonly showSurfaceBadges: boolean;
    };

function estimateEntrySize(entry: FlatVisibilityEntry, mobile: boolean): number {
  if (mobile) {
    if (entry.kind === "plain") return 28;
    if (entry.kind === "sub" && entry.hasTopDivider) return 52;
    return 44;
  }
  if (entry.kind === "provider") return 34;
  if (entry.kind === "sub" && entry.hasTopDivider) return 36;
  return 28;
}

export function findOptionElementById(
  container: HTMLElement | null,
  optionId: string,
): HTMLElement | null {
  if (!container) return null;
  const options = container.querySelectorAll<HTMLElement>('[role="option"]');
  for (const el of options) {
    if (el.dataset.optionId === optionId) return el;
  }
  return null;
}

export function VisibilityOptionEntry(props: {
  entry: FlatVisibilityEntry;
  hiddenByKey: ReadonlyMap<string, ReadonlySet<string>>;
  activeTabIndexId: string | undefined;
  fastModeLabel: string;
  checkStateLabels: CheckStateLabels;
  mobile: boolean;
  onFocusOption: (id: string) => void;
  onNavigateKey: (event: KeyboardEvent<HTMLElement>, index: number) => void;
  onToggleRow: (row: VisibilityModelRow) => void;
  onToggleRows: (rows: readonly VisibilityModelRow[]) => void;
  index: number;
}) {
  const {
    entry,
    hiddenByKey,
    activeTabIndexId,
    fastModeLabel,
    checkStateLabels,
    mobile,
    onFocusOption,
    onNavigateKey,
    onToggleRow,
    onToggleRows,
    index,
  } = props;

  if (entry.kind === "plain") {
    return (
      <div
        role="presentation"
        className={`mx-1.5 mb-0.5 flex h-6 items-center border-b border-border/40 bg-overlay px-2 text-[10px] font-semibold uppercase tracking-wider text-muted/80${
          index > 0 ? " mt-1.5" : ""
        }`}
      >
        {entry.label}
      </div>
    );
  }

  if (entry.kind === "sub") {
    const subState = modelGroupCheckState(entry.modelRows, hiddenByKey);
    const subVisible = countVisibleModels(entry.modelRows, hiddenByKey);
    const subSizeClass = mobile ? "min-h-[var(--m-tap-min,44px)]" : "!min-h-6";
    const subMarginClass = !entry.hasTopDivider && index > 0 ? " mt-1" : "";
    const option = (
      <div
        data-option-id={entry.id}
        role="option"
        tabIndex={entry.id === activeTabIndexId ? 0 : -1}
        aria-selected={subState === "all"}
        onFocus={() => onFocusOption(entry.id)}
        onClick={() => onToggleRows(entry.modelRows)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onToggleRows(entry.modelRows);
            return;
          }
          onNavigateKey(event, index);
        }}
        className={`poracode-menu-item group mx-1.5 flex ${subSizeClass} cursor-default items-center gap-2 rounded-2xl px-2 font-medium uppercase tracking-wider text-muted/80${subMarginClass}`}
      >
        <VisibilityCheckIndicator state={subState} size="sm" />
        <span className="min-w-0 flex-1 truncate text-[10px]">{entry.label}</span>
        <span className="shrink-0 tabular-nums text-[10px] font-normal text-muted/60">
          {subVisible}/{entry.modelRows.length}
        </span>
        <CheckStateHint state={subState} labels={checkStateLabels} />
      </div>
    );
    if (!entry.hasTopDivider) return option;
    return (
      <div>
        <div className="mx-2.5 my-1 border-t border-border/40" aria-hidden="true" />
        {option}
      </div>
    );
  }

  if (entry.kind === "provider") {
    const groupState = modelGroupCheckState(entry.matches, hiddenByKey);
    const groupVisible = countVisibleModels(entry.matches, hiddenByKey);
    return (
      <div
        data-option-id={entry.id}
        role="option"
        tabIndex={entry.id === activeTabIndexId ? 0 : -1}
        aria-selected={groupState === "all"}
        onFocus={() => onFocusOption(entry.id)}
        onClick={() => onToggleRows(entry.matches)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onToggleRows(entry.matches);
            return;
          }
          onNavigateKey(event, index);
        }}
        className={`poracode-menu-item group mx-1.5 mb-0.5 flex h-7 cursor-default items-center gap-2 border-b border-border/50 bg-overlay px-2 text-xs font-semibold text-foreground${
          index > 0 ? " mt-1.5" : ""
        }`}
      >
        <VisibilityCheckIndicator state={groupState} />
        <ProviderIcon
          kind={entry.group.kind}
          {...(entry.group.icon ? { icon: entry.group.icon } : {})}
          fallbackLabel={entry.group.label}
          tone="active"
          className="size-3.5 shrink-0"
        />
        <span className="min-w-0 flex-1 truncate">{entry.group.label}</span>
        <span className="shrink-0 tabular-nums text-[10px] font-normal text-muted">
          {groupVisible}/{entry.matches.length}
        </span>
        <CheckStateHint state={groupState} labels={checkStateLabels} />
      </div>
    );
  }

  return (
    <ModelOptionRow
      row={entry.row}
      state={modelRowCheckState(entry.row, hiddenByKey)}
      tabIndex={entry.id === activeTabIndexId ? 0 : -1}
      indent={entry.indent}
      showSubLabel={entry.showSubLabel}
      showSurfaceBadges={entry.showSurfaceBadges}
      fastModeLabel={fastModeLabel}
      checkStateLabels={checkStateLabels}
      onFocus={() => onFocusOption(entry.id)}
      onNavigateKey={(event) => onNavigateKey(event, index)}
      onToggle={() => onToggleRow(entry.row)}
    />
  );
}

export function VirtualizedVisibilityListbox(props: {
  entries: readonly FlatVisibilityEntry[];
  listboxRef: RefObject<HTMLDivElement | null>;
  scrollToIndexRef: RefObject<((index: number) => void) | null>;
  listAriaLabel: string;
  mobile: boolean;
  hiddenByKey: ReadonlyMap<string, ReadonlySet<string>>;
  activeTabIndexId: string | undefined;
  fastModeLabel: string;
  checkStateLabels: CheckStateLabels;
  onFocusOption: (id: string) => void;
  onNavigateKey: (event: KeyboardEvent<HTMLElement>, index: number) => void;
  onToggleRow: (row: VisibilityModelRow) => void;
  onToggleRows: (rows: readonly VisibilityModelRow[]) => void;
}) {
  const {
    entries,
    listboxRef,
    scrollToIndexRef,
    listAriaLabel,
    mobile,
    hiddenByKey,
    activeTabIndexId,
    fastModeLabel,
    checkStateLabels,
    onFocusOption,
    onNavigateKey,
    onToggleRow,
    onToggleRows,
  } = props;

  const activeIndex = activeTabIndexId
    ? entries.findIndex((entry) => entry.id === activeTabIndexId)
    : -1;

  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => listboxRef.current,
    estimateSize: (index) => estimateEntrySize(entries[index]!, mobile),
    overscan: 12,
    initialRect: { width: 400, height: 360 },
    getItemKey: (index) => entries[index]!.id,
    // Keep the sole roving-tabIndex option mounted so scrolling never ejects focus
    // or leaves zero Tab-reachable elements inside the listbox.
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range);
      if (activeIndex >= 0 && activeIndex < entries.length && !indexes.includes(activeIndex)) {
        return [...indexes, activeIndex].toSorted((a, b) => a - b);
      }
      return indexes;
    },
  });

  useEffect(() => {
    scrollToIndexRef.current = (index) => {
      virtualizer.scrollToIndex(index, { align: "auto" });
    };
    return () => {
      scrollToIndexRef.current = null;
    };
  }, [scrollToIndexRef, virtualizer]);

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
      <div
        className="relative w-full shrink-0"
        style={{ height: `${virtualizer.getTotalSize()}px` }}
      >
        {virtualizer.getVirtualItems().map((virtualItem) => {
          const entry = entries[virtualItem.index]!;
          return (
            <div
              key={entry.id}
              data-index={virtualItem.index}
              ref={virtualizer.measureElement}
              className="absolute left-0 top-0 w-full"
              style={{ transform: `translateY(${virtualItem.start}px)` }}
            >
              <VisibilityOptionEntry
                entry={entry}
                index={virtualItem.index}
                hiddenByKey={hiddenByKey}
                activeTabIndexId={activeTabIndexId}
                fastModeLabel={fastModeLabel}
                checkStateLabels={checkStateLabels}
                mobile={mobile}
                onFocusOption={onFocusOption}
                onNavigateKey={onNavigateKey}
                onToggleRow={onToggleRow}
                onToggleRows={onToggleRows}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
