import { useDeferredValue, useState, type Key, type ReactNode } from "react";
import { Button, ListBox, Popover } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Search, Zap } from "lucide-react";
import {
  buildProviderModelItems,
  type ProviderModelItem,
  type ProviderModelMenuProvider,
} from "@/renderer/components/common/ProviderModelMenu";
import { modelFamilyMemberIds } from "@/renderer/components/common/ProviderModelMenu/parts/modelFamilyDisplay";
import { providerVisibilityKey } from "@/renderer/components/common/ProviderModelMenu/parts/providerIdentity";
import { splitModelLabel } from "@/renderer/components/common/ProviderModelMenu/parts/splitModelLabel";
import { modelFamilyPickerModels } from "@/shared/modelFamilySelection";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import { computeTargetToggleUpdates } from "./modelVisibilityCatalog";
import {
  collectHeaderModelGroups,
  headerGroupState,
  type ModelVisibilityCheckState as CheckState,
} from "./modelVisibilityGroups";
import {
  checkAria,
  CheckStateHint,
  VisibilityCheckIndicator,
  type CheckStateLabels,
} from "./VisibilityCheckIndicator";

/** Provider-level checkboxes: unchecked providers are skipped entirely. */
export interface ModelVisibilityProviderToggle {
  uncheckedKinds: readonly string[];
  onCheckedChange: (kind: string, checked: boolean) => void;
}

export function ModelVisibilityPopover(props: {
  providers: ProviderModelMenuProvider[];
  /** Hidden model ids keyed by each provider's visibility key. */
  hiddenIdsByKey: Readonly<Record<string, readonly string[] | undefined>>;
  onHiddenIdsChange: (visibilityKey: string, hiddenIds: string[]) => void;
  /** When set, provider headers become checkboxes toggling whole providers. */
  providerToggle?: ModelVisibilityProviderToggle;
  /** Visible trigger label rendered before the count (count-only otherwise). */
  triggerLabel?: ReactNode;
  listAriaLabel: string;
  summaryKind: "visible" | "usable";
  footer?: ReactNode;
  compactTriggerCount?: boolean;
  triggerAriaLabel?: string;
  triggerClassName?: string;
}) {
  const { t } = useLingui();
  const [isOpen, setIsOpen] = useState(false);
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);

  const checkStateLabels: CheckStateLabels = {
    all: t`Checked`,
    some: t`Partially checked`,
    none: t`Unchecked`,
  };
  const fastModeLabel = t`Supports Fast mode`;

  const uncheckedKinds = new Set(props.providerToggle?.uncheckedKinds ?? []);
  // Counts track the projected picker list (one row per family relation), not
  // the raw compatible inventory the picker collapses.
  const providerEntries = props.providers.map((provider) => {
    const key = providerVisibilityKey(provider);
    const hidden = new Set(props.hiddenIdsByKey[key] ?? []);
    const models = modelFamilyPickerModels(provider.capabilities).filter(
      (model) => model.id !== "auto",
    );
    const memberIds = modelFamilyMemberIds(provider.capabilities);
    const rowIds = (modelId: string): readonly string[] => memberIds.get(modelId) ?? [modelId];
    const isRowHidden = (modelId: string): boolean => rowIds(modelId).every((id) => hidden.has(id));
    const hiddenCount = models.filter((model) => isRowHidden(model.id)).length;
    return { provider, key, hidden, models, hiddenCount, rowIds, isRowHidden };
  });
  const allTotalCount = providerEntries.reduce((sum, entry) => sum + entry.models.length, 0);
  const allVisibleCount = providerEntries.reduce(
    (sum, entry) =>
      sum + (uncheckedKinds.has(entry.provider.kind) ? 0 : entry.models.length - entry.hiddenCount),
    0,
  );
  const hiddenByKey = new Map(providerEntries.map((entry) => [entry.key, entry.hidden]));
  const entriesByKind = new Map(providerEntries.map((entry) => [entry.provider.kind, entry]));

  // Clearing the search on close derives from `isOpen`, so adjust during render.
  const [prevPopoverOpen, setPrevPopoverOpen] = useState(isOpen);
  if (prevPopoverOpen !== isOpen) {
    setPrevPopoverOpen(isOpen);
    if (!isOpen) setSearch("");
  }

  const isSearching = isOpen && deferredSearch.trim().length > 0;
  const items = isOpen
    ? buildProviderModelItems({
        providers: props.providers,
        search: deferredSearch,
      }).filter((item) => !(item.type === "model" && item.modelId === "auto"))
    : [];

  const matchingModels: Array<ProviderModelItem & { type: "model" }> = [];
  if (isSearching) {
    const seen = new Set<string>();
    for (const item of items) {
      if (item.type !== "model") continue;
      const dedupeKey = `${item.hiddenModelsKey}\n${item.modelId}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      matchingModels.push(item);
    }
  }

  const totalCount = isSearching ? matchingModels.length : allTotalCount;
  const visibleCount = isSearching
    ? matchingModels.filter((item) => !uncheckedKinds.has(item.providerKind) && !rowHidden(item))
        .length
    : allVisibleCount;

  function isHidden(hiddenModelsKey: string, modelId: string): boolean {
    return hiddenByKey.get(hiddenModelsKey)?.has(modelId) ?? false;
  }

  const headerGroups = collectHeaderModelGroups(items);

  function groupState(headerId: string): CheckState {
    return headerGroupState(headerGroups.get(headerId) ?? [], isHidden);
  }

  // A provider whose every model is unchecked contributes nothing, so it reads
  // as fully unchecked rather than mixed — same as unchecking the provider.
  function providerState(kind: string): CheckState {
    if (uncheckedKinds.has(kind)) return "none";
    const entry = entriesByKind.get(kind);
    if (!entry || entry.hiddenCount === 0) return "all";
    return entry.hiddenCount === entry.models.length ? "none" : "some";
  }

  // One row stands for all its exact ids (a family row for every member UID):
  // the toggle persists the whole list so member ids stay canonical.
  function setRowHidden(hiddenModelsKey: string, modelIds: readonly string[]) {
    const next = new Set(hiddenByKey.get(hiddenModelsKey) ?? []);
    const allHidden = modelIds.every((id) => next.has(id));
    for (const id of modelIds) {
      if (allHidden) next.delete(id);
      else next.add(id);
    }
    props.onHiddenIdsChange(hiddenModelsKey, [...next]);
  }

  function rowHidden(item: ProviderModelItem & { type: "model" }): boolean {
    const ids = item.familyModelIds ?? [item.modelId];
    return ids.every((id) => isHidden(item.hiddenModelsKey, id));
  }

  function toggleGroup(headerId: string) {
    const entries = headerGroups.get(headerId);
    if (!entries || entries.length === 0) return;
    const updates = computeTargetToggleUpdates(
      entries,
      groupState(headerId) === "all",
      hiddenByKey,
    );
    for (const [key, next] of updates) props.onHiddenIdsChange(key, next);
  }

  // When searching, "Show all" and "Hide all" act only on matching rows (and
  // re-check matching providers when showing so shown models are usable).
  // Without a search filter, they act as inverses across every provider/model.
  function setAllHidden(hideAll: boolean) {
    if (isSearching) {
      if (matchingModels.length === 0) return;
      const targets = matchingModels.map((item) => ({
        hiddenModelsKey: item.hiddenModelsKey,
        modelIds: item.familyModelIds ?? [item.modelId],
      }));
      const updates = computeTargetToggleUpdates(targets, hideAll, hiddenByKey);
      if (!hideAll && props.providerToggle) {
        const seenKinds = new Set<string>();
        for (const item of matchingModels) {
          if (seenKinds.has(item.providerKind)) continue;
          seenKinds.add(item.providerKind);
          if (uncheckedKinds.has(item.providerKind)) {
            props.providerToggle.onCheckedChange(item.providerKind, true);
          }
        }
      }
      for (const [key, next] of updates) props.onHiddenIdsChange(key, next);
      return;
    }

    const byKey = new Map<string, Set<string>>();
    for (const entry of providerEntries) {
      let set = byKey.get(entry.key);
      if (!set) {
        set = new Set<string>();
        byKey.set(entry.key, set);
      }
      if (hideAll) {
        for (const model of entry.models) {
          for (const id of entry.rowIds(model.id)) set.add(id);
        }
      }
      if (uncheckedKinds.has(entry.provider.kind) !== hideAll) {
        props.providerToggle?.onCheckedChange(entry.provider.kind, !hideAll);
      }
    }
    for (const [key, set] of byKey) {
      props.onHiddenIdsChange(key, hideAll ? [...set] : []);
    }
  }

  function activateItem(id: Key) {
    const item = items.find((candidate) => candidate.id === id);
    if (item?.type === "model") {
      setRowHidden(item.hiddenModelsKey, item.familyModelIds ?? [item.modelId]);
    } else if (item?.type === "header-sub") toggleGroup(item.id);
    else if (item?.type === "header-provider") {
      if (props.providerToggle) {
        props.providerToggle.onCheckedChange(
          item.providerKind,
          uncheckedKinds.has(item.providerKind),
        );
      } else {
        toggleGroup(item.id);
      }
    }
  }

  return (
    <Popover isOpen={isOpen} onOpenChange={setIsOpen}>
      <Popover.Trigger>
        <Button
          variant="secondary"
          size="sm"
          className={props.triggerClassName ?? "tabular-nums"}
          {...(props.triggerAriaLabel ? { "aria-label": props.triggerAriaLabel } : {})}
        >
          {props.triggerLabel ? <span>{props.triggerLabel}</span> : null}
          <span className="tabular-nums">
            {props.compactTriggerCount
              ? `${allVisibleCount}/${allTotalCount}`
              : `${allVisibleCount} / ${allTotalCount}`}
          </span>
        </Button>
      </Popover.Trigger>
      <Popover.Content placement="bottom end" maxHeight={512} className="w-96 p-0">
        {/* max-h-[inherit] tracks the available-height cap React Aria sets on the
            popover element, so the list shrinks near screen edges instead of
            overflowing the window. */}
        <Popover.Dialog className="flex max-h-[inherit] flex-col overflow-hidden !p-0">
          <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
            <Search className="size-3.5 shrink-0 text-muted" />
            <input
              aria-label={t`Search models`}
              className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted outline-none"
              placeholder={t`Search models...`}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => event.stopPropagation()}
            />
          </div>
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/40 px-3 py-1.5 text-[10px] uppercase tracking-wider text-muted/80">
            <span className="tabular-nums">
              {props.summaryKind === "usable" ? (
                <Trans>
                  {visibleCount} of {totalCount} usable
                </Trans>
              ) : (
                <Trans>
                  {visibleCount} of {totalCount} visible
                </Trans>
              )}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={totalCount === 0}
                className="text-foreground/70 hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
                onClick={() => setAllHidden(false)}
              >
                <Trans>Show all</Trans>
              </button>
              <span className="text-muted/40">·</span>
              <button
                type="button"
                disabled={totalCount === 0}
                className="text-foreground/70 hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
                onClick={() => setAllHidden(true)}
              >
                <Trans>Hide all</Trans>
              </button>
            </div>
          </div>
          {items.length === 0 ? (
            <div className="px-3 py-3 text-center text-sm text-muted">
              <Trans>No models found</Trans>
            </div>
          ) : (
            <ListBox
              aria-label={props.listAriaLabel}
              selectionMode="none"
              onAction={activateItem}
              className="poracode-menu no-scrollbar min-h-0 overflow-y-auto py-1.5"
            >
              {(() => {
                let underSub = false;
                return items.map((item) => {
                  if (item.type === "header-provider" || item.type === "header-plain") {
                    underSub = false;
                  } else if (item.type === "header-sub") {
                    underSub = true;
                  }
                  const indent = item.type === "model" && underSub;
                  return (
                    <ModelVisibilityRow
                      key={item.id}
                      item={item}
                      isVisible={item.type === "model" ? !rowHidden(item) : false}
                      isProviderUnchecked={
                        (item.type === "model" || item.type === "header-sub") &&
                        uncheckedKinds.has(item.providerKind)
                      }
                      checkStateLabels={checkStateLabels}
                      fastModeLabel={fastModeLabel}
                      {...(item.type === "header-sub"
                        ? { subGroupState: groupState(item.id) }
                        : {})}
                      {...(item.type === "header-provider"
                        ? {
                            providerState: props.providerToggle
                              ? providerState(item.providerKind)
                              : groupState(item.id),
                          }
                        : {})}
                      {...(indent ? { indent: true } : {})}
                    />
                  );
                });
              })()}
            </ListBox>
          )}
          {props.footer ? (
            <p className="shrink-0 border-t border-border/40 px-3 py-1.5 text-[10px] text-muted">
              {props.footer}
            </p>
          ) : null}
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}

function ModelVisibilityRow(props: {
  item: ProviderModelItem;
  isVisible: boolean;
  /** Whole provider is unchecked — its child rows render dimmed and inert. */
  isProviderUnchecked?: boolean;
  subGroupState?: CheckState;
  /**
   * Always set for provider headers. With `providerToggle` it reflects the
   * provider pause checkbox; otherwise the visibility of the provider's models.
   */
  providerState?: CheckState;
  /** Model nested under a sub-provider header — indent to match the hierarchy. */
  indent?: boolean;
  checkStateLabels: CheckStateLabels;
  fastModeLabel: string;
}) {
  const {
    item,
    isVisible,
    isProviderUnchecked,
    subGroupState,
    providerState,
    checkStateLabels,
    fastModeLabel,
  } = props;
  const { t } = useLingui();
  const uncheckedClass = isProviderUnchecked ? " opacity-40 data-[disabled=true]:opacity-40" : "";

  if (item.type === "header-sub") {
    const state = subGroupState ?? "all";
    return (
      <ListBox.Item
        id={item.id}
        textValue={item.label}
        isDisabled={isProviderUnchecked === true}
        {...checkAria(state)}
        className={`poracode-menu-item group mx-1.5 flex h-6 cursor-default items-center gap-1.5 pl-4 pr-2 text-[10px] font-normal italic tracking-normal text-muted/70${uncheckedClass}`}
      >
        <VisibilityCheckIndicator state={state} size="sm" />
        <span className="min-w-0 truncate">{item.label}</span>
        <CheckStateHint state={state} labels={checkStateLabels} />
      </ListBox.Item>
    );
  }
  if (item.type === "header-plain") {
    return (
      <ListBox.Item
        id={item.id}
        textValue={t(item.label)}
        isDisabled
        className="mx-1.5 mb-1 flex h-7 items-center border-b border-border/40 bg-overlay px-2 text-[10px] font-semibold uppercase tracking-wider text-muted/80 data-[disabled=true]:opacity-100"
      >
        {t(item.label)}
      </ListBox.Item>
    );
  }
  if (item.type === "header-provider") {
    const state = providerState ?? "all";
    return (
      <ListBox.Item
        id={item.id}
        textValue={item.label}
        {...checkAria(state)}
        className="poracode-menu-item group mx-1.5 mb-1 mt-2 flex h-8 cursor-default items-center gap-2 border-b border-border bg-overlay px-2 text-sm font-semibold text-foreground first:mt-0"
      >
        <VisibilityCheckIndicator state={state} />
        <ProviderIcon
          kind={item.providerKind}
          {...(item.providerIcon ? { icon: item.providerIcon } : {})}
          tone="active"
          className="size-3.5"
        />
        <span className="min-w-0 truncate">{item.label}</span>
        <CheckStateHint state={state} labels={checkStateLabels} />
      </ListBox.Item>
    );
  }

  if (item.type !== "model") return null;
  const { name, hint } = splitModelLabel(item.label);
  const mutedHint = [hint, item.contextDescription].filter(Boolean).join(" · ");

  return (
    <ListBox.Item
      id={item.id}
      textValue={item.label}
      isDisabled={isProviderUnchecked === true}
      aria-selected={isVisible}
      className={`poracode-menu-item group mx-1.5 flex h-7 cursor-default items-center gap-2 text-foreground${props.indent ? " pl-4" : ""}${uncheckedClass}`}
    >
      <VisibilityCheckIndicator state={isVisible ? "all" : "none"} />
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span
          className={`min-w-0 truncate ${
            isVisible ? "text-foreground" : "text-muted group-hover:text-foreground"
          }`}
        >
          {name}
        </span>
        {item.supportsFast ? (
          <Zap role="img" aria-label={fastModeLabel} className="size-3 shrink-0 text-muted/60" />
        ) : null}
        {mutedHint ? (
          <span className="shrink-0 text-[10px] leading-none text-muted/60">· {mutedHint}</span>
        ) : null}
      </span>
      {item.subProviderLabel ? (
        <span className="ml-auto shrink-0 truncate text-[10px] text-muted/70">
          {item.subProviderLabel}
        </span>
      ) : null}
      <CheckStateHint state={isVisible ? "all" : "none"} labels={checkStateLabels} />
    </ListBox.Item>
  );
}
