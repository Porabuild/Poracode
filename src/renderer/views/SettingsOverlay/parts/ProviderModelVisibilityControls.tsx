import type { KeyboardEvent, ReactNode } from "react";
import { Zap } from "lucide-react";
import { splitModelLabel } from "@/renderer/components/common/ProviderModelMenu/parts/splitModelLabel";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import type { ProviderVisibilityGroup, VisibilityModelRow } from "./modelVisibilityCatalog";
import {
  CheckStateHint,
  VisibilityCheckIndicator,
  type CheckStateLabels,
} from "./VisibilityCheckIndicator";

export function ProviderRailButton(props: {
  group: ProviderVisibilityGroup;
  isSelected: boolean;
  visible: number;
  total: number;
  onSelect: () => void;
}) {
  const { group, isSelected, visible, total, onSelect } = props;
  return (
    <button
      type="button"
      aria-current={isSelected ? "true" : undefined}
      onClick={onSelect}
      className={`flex h-8 w-full shrink-0 items-center gap-2 rounded-2xl px-2 text-left text-xs transition-colors ${
        isSelected
          ? "bg-[var(--row-active)] font-medium text-foreground"
          : visible === 0
            ? "text-muted hover:bg-[var(--row-hover)] hover:text-foreground"
            : "text-foreground/85 hover:bg-[var(--row-hover)] hover:text-foreground"
      }`}
    >
      <ProviderIcon
        kind={group.kind}
        {...(group.icon ? { icon: group.icon } : {})}
        fallbackLabel={group.label}
        tone={isSelected ? "active" : "inactive"}
        className={`size-3.5 shrink-0 ${visible === 0 && !isSelected ? "opacity-50" : ""}`}
      />
      <span className="min-w-0 flex-1 truncate">{group.label}</span>
      <span
        className={`shrink-0 tabular-nums text-[10px] ${
          visible === 0 ? "text-muted/50" : "text-muted/80"
        }`}
      >
        {visible}/{total}
      </span>
    </button>
  );
}

export function SurfaceTabButton(props: {
  isSelected: boolean;
  label: string;
  count: number;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      tabIndex={props.isSelected ? 0 : -1}
      aria-selected={props.isSelected}
      onKeyDown={props.onKeyDown}
      onClick={props.onSelect}
      className={`flex shrink-0 items-center gap-1.5 rounded-2xl px-2 py-0.5 text-[11px] transition-colors ${
        props.isSelected
          ? "bg-foreground/12 font-medium text-foreground"
          : "text-muted hover:bg-foreground/5 hover:text-foreground"
      }`}
    >
      <span>{props.label}</span>
      <span className="tabular-nums text-[10px] text-muted/80">{props.count}</span>
    </button>
  );
}

export function MobileFilterChip(props: {
  isSelected: boolean;
  label: string;
  count: string;
  icon?: ReactNode;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={props.isSelected}
      onClick={props.onSelect}
      className={`flex shrink-0 items-center gap-1.5 rounded-2xl px-2 py-1 text-xs transition-colors ${
        props.isSelected
          ? "bg-foreground/12 font-medium text-foreground"
          : "text-muted hover:bg-foreground/5 hover:text-foreground"
      }`}
    >
      {props.icon}
      <span className="max-w-32 truncate">{props.label}</span>
      <span className="tabular-nums text-[10px] text-muted/80">{props.count}</span>
    </button>
  );
}

export function ModelOptionRow(props: {
  row: VisibilityModelRow;
  state: "all" | "some" | "none";
  tabIndex: 0 | -1;
  indent: boolean;
  showSubLabel: boolean;
  showSurfaceBadges: boolean;
  fastModeLabel: string;
  checkStateLabels: CheckStateLabels;
  onFocus: () => void;
  onNavigateKey: (event: KeyboardEvent<HTMLElement>) => void;
  onToggle: () => void;
}) {
  const {
    row,
    state,
    tabIndex,
    indent,
    showSubLabel,
    showSurfaceBadges,
    fastModeLabel,
    checkStateLabels,
    onFocus,
    onNavigateKey,
    onToggle,
  } = props;
  const { name, hint } = splitModelLabel(row.label);
  const mutedHint = [hint, row.contextDescription].filter(Boolean).join(" · ");

  return (
    <div
      data-option-id={row.id}
      role="option"
      tabIndex={tabIndex}
      aria-selected={state === "all"}
      onFocus={onFocus}
      onClick={onToggle}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onToggle();
          return;
        }
        onNavigateKey(event);
      }}
      className={`poracode-menu-item group mx-1.5 flex h-7 cursor-default items-center gap-2 rounded-2xl px-2 text-xs ${
        indent ? "!pl-5" : ""
      }`}
    >
      <VisibilityCheckIndicator state={state} />
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span
          className={`min-w-0 truncate ${
            state === "none" ? "text-muted group-hover:text-foreground" : "text-foreground"
          }`}
        >
          {name}
        </span>
        {row.supportsFast ? (
          <Zap role="img" aria-label={fastModeLabel} className="size-3 shrink-0 text-muted/60" />
        ) : null}
        {mutedHint ? (
          <span className="min-w-0 truncate text-[10px] leading-none text-muted/60">
            · {mutedHint}
          </span>
        ) : null}
      </span>
      {showSubLabel &&
      row.subLabel &&
      row.subLabel.trim().toLowerCase() !== row.label.trim().toLowerCase() ? (
        <span className="shrink-0 truncate text-[10px] text-muted/70">{row.subLabel}</span>
      ) : null}
      {showSurfaceBadges && row.surfaceBadges.length > 0 ? (
        <span className="shrink-0 rounded-xl border border-border/50 bg-surface-secondary/60 px-1.5 py-0.5 text-[9px] font-medium leading-none tracking-wide text-muted">
          {row.surfaceBadges.join(" · ")}
        </span>
      ) : null}
      <CheckStateHint state={state} labels={checkStateLabels} />
    </div>
  );
}
