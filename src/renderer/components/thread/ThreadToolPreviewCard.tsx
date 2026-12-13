import type { ReactNode } from "react";
import { Button } from "@heroui/react";
import type { LucideIcon } from "lucide-react";
import { CopyValueButton } from "./CopyValueButton";

export interface ThreadToolPreviewRow {
  key: string;
  label: ReactNode;
  /** Right-hand value; a row without one lets its label take the full width. */
  value?: ReactNode;
  mono?: boolean;
  /**
   * The label is content rather than a caption (a terminal tab title): it takes
   * the foreground tone on one truncated line, and its value is the muted side.
   */
  truncateLabel?: boolean;
  /** Keep the value on one line and truncate it. */
  truncateValue?: boolean;
  /** Text a trailing copy button writes; shown on row hover or keyboard focus. */
  copyValue?: string | undefined;
}

/** Label/value list in the compact preview format (11px, muted labels). */
export function ThreadToolPreviewRows({ rows }: { rows: readonly ThreadToolPreviewRow[] }) {
  if (rows.length === 0) return null;
  return (
    <dl className="space-y-1">
      {rows.map((row) => (
        <div
          key={row.key}
          className={`flex min-w-0 items-baseline justify-between gap-3 ${
            row.copyValue ? "group/row" : ""
          }`}
        >
          <dt
            className={`text-[11px] ${
              row.truncateLabel
                ? "min-w-0 flex-1 truncate text-foreground/90"
                : "shrink-0 text-muted"
            }`}
          >
            {row.label}
          </dt>
          {row.value !== undefined ? (
            <dd
              className={`min-w-0 text-right text-[11px] leading-4 ${
                row.truncateLabel ? "shrink-0 text-muted" : "text-foreground/90"
              } ${row.copyValue ? "flex items-center justify-end" : ""}`}
            >
              <span
                className={`${row.copyValue ? "min-w-0" : ""} ${
                  row.truncateValue ? "block truncate" : "break-words"
                } ${row.mono ? "font-mono" : ""}`}
              >
                {row.value}
              </span>
              {row.copyValue ? <CopyValueButton value={row.copyValue} /> : null}
            </dd>
          ) : null}
        </div>
      ))}
    </dl>
  );
}

export interface ThreadToolPreviewItem {
  key: string;
  /** Main line content; truncated to one line. */
  label: ReactNode;
  /** Muted trailing text inside the row (a state such as "Running"). */
  detail?: ReactNode;
  /** The row is a button that goes to this item. */
  onPress?: (() => void) | undefined;
  /** Accessible name for a pressable row whose label is not plain text. */
  ariaLabel?: string | undefined;
  /** Marks the current item (the active tab) for assistive tech and with a dot. */
  current?: boolean | undefined;
  /** Leading control outside the row button (a to-do checkbox). */
  leading?: ReactNode;
  /** Trailing control outside the row button (run or stop). */
  trailing?: ReactNode;
}

const itemLineClass = "flex min-w-0 flex-1 items-center gap-1.5 text-[11px] leading-4";

/**
 * One-line items under a row: files, tabs, actions, to-dos. A pressable item
 * renders as a full-width ghost button; leading and trailing controls sit
 * beside it rather than inside it.
 */
export function ThreadToolPreviewItems({ items }: { items: readonly ThreadToolPreviewItem[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="space-y-px">
      {items.map((item) => {
        const body = (
          <>
            <span className="min-w-0 flex-1 truncate text-foreground/90">{item.label}</span>
            {item.detail !== undefined ? (
              <span className="shrink-0 text-muted">{item.detail}</span>
            ) : null}
            {item.current ? (
              <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-accent" />
            ) : null}
          </>
        );
        return (
          <li key={item.key} className="flex min-w-0 items-center gap-1.5">
            {item.leading}
            {item.onPress ? (
              <Button
                variant="ghost"
                {...(item.ariaLabel ? { "aria-label": item.ariaLabel } : {})}
                {...(item.current ? { "aria-current": "true" as const } : {})}
                className={`${itemLineClass} -mx-1 h-5 min-w-0 justify-start rounded-3xl px-1 py-0 text-left font-normal`}
                onPress={item.onPress}
              >
                {body}
              </Button>
            ) : (
              <span className={itemLineClass}>{body}</span>
            )}
            {item.trailing}
          </li>
        );
      })}
    </ul>
  );
}

/** Bottom row of a preview card holding one to three small actions. */
export function ThreadToolPreviewActions({ children }: { children: ReactNode }) {
  return (
    <div className="-mx-1 flex flex-wrap items-center gap-1 border-t border-[var(--hairline)] pt-1.5">
      {children}
    </div>
  );
}

/** Small icon + label action inside {@link ThreadToolPreviewActions}. */
export function ThreadToolPreviewAction(props: {
  icon: LucideIcon;
  label: string;
  onPress: () => void;
  isDisabled?: boolean | undefined;
  isPending?: boolean | undefined;
}) {
  const { icon: Icon, label, onPress, isDisabled, isPending } = props;
  return (
    <Button
      size="sm"
      variant="ghost"
      className="h-6 min-w-0 gap-1 px-2 text-[11px] text-foreground"
      isDisabled={isDisabled ?? false}
      isPending={isPending ?? false}
      onPress={onPress}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      {label}
    </Button>
  );
}

/** Icon-only control at the end of an item (run, stop). */
export function ThreadToolPreviewIconButton(props: {
  icon: LucideIcon;
  label: string;
  onPress: () => void;
}) {
  const { icon: Icon, label, onPress } = props;
  return (
    <Button
      isIconOnly
      size="sm"
      variant="ghost"
      aria-label={label}
      className="size-5 min-w-0 shrink-0 rounded-2xl p-0 text-muted hover:bg-[var(--row-hover)] hover:text-foreground"
      onPress={onPress}
    >
      <Icon className="size-3" aria-hidden="true" />
    </Button>
  );
}

/** Single muted line used for a preview's empty state or a trailing note. */
export function ThreadToolPreviewNote({ children }: { children: ReactNode }) {
  return <p className="truncate text-[11px] leading-4 text-muted">{children}</p>;
}

/**
 * Shared shell of the thread tool previews: an icon + title header, then
 * optional label/value rows, then optional extra content or a muted one-line
 * empty state.
 */
export function ThreadToolPreviewCard(props: {
  icon: LucideIcon;
  title: string;
  rows?: readonly ThreadToolPreviewRow[] | undefined;
  empty?: string | undefined;
  children?: ReactNode;
}) {
  const { icon: Icon, title, rows, empty, children } = props;
  return (
    <div className="w-64 max-w-[min(18rem,calc(100vw-2rem))] space-y-1.5 text-left">
      <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
        <Icon className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
        <span>{title}</span>
      </div>
      {rows ? <ThreadToolPreviewRows rows={rows} /> : null}
      {children}
      {empty ? <ThreadToolPreviewNote>{empty}</ThreadToolPreviewNote> : null}
    </div>
  );
}
