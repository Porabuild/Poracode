import { usageDisplayLabel } from "./usageDisplayLabel";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { usePostDragClickGuard } from "@/renderer/components/common/usePostDragClickGuard";
import type { ReactNode } from "react";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useSortable } from "@dnd-kit/react/sortable";
import { Tooltip } from "@heroui/react";
import { ChevronDown, ChevronRight, RefreshCw, TriangleAlert } from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { UsageSnapshot } from "@poracode/agents-usage/types";
import { Button } from "@/renderer/components/common";
import { IconButton } from "@/renderer/components/common/IconButton";
import { ProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import { UsageWindowBars } from "@/renderer/components/providers/UsageWindowBars";
import { LocalActivityLine, UsageCostLine } from "@/renderer/components/providers/UsageCostLine";
import {
  usageWindowDisplayLabel,
  formatCreditBalance,
  formatWindowValue,
  hasDisplayableCredits,
  usageStatusText,
} from "@/renderer/components/providers/usageFormat";
import { usageToneColor } from "@/renderer/components/providers/usageTone";

/** Derived display state shared by the usage panel cards and settings provider cards. */
export function summarizeUsageSnapshot(
  snapshot: UsageSnapshot | undefined,
  showEstimatedCost: boolean,
) {
  const showCost = Boolean(snapshot?.cost && (!snapshot.cost.estimated || showEstimatedCost));
  const credits = hasDisplayableCredits(snapshot?.credits, snapshot?.windows ?? [])
    ? snapshot?.credits
    : undefined;
  const hasWindows = Boolean(snapshot && snapshot.windows.length > 0);
  const hasUsage = Boolean(snapshot && (hasWindows || showCost || credits));
  const refreshFailed = Boolean(
    snapshot &&
    (snapshot.status === "error" ||
      snapshot.status === "rate-limited" ||
      (snapshot.status === "auth-missing" && hasUsage)),
  );
  return { showCost, credits, hasWindows, hasUsage, refreshFailed };
}

/** Warning icon + tooltip shown when refresh failed, optionally preserving retained usage time. */
export function UsageRefreshWarning(props: {
  id: string;
  label: string;
  snapshot: UsageSnapshot;
  hasUsage: boolean;
  compact?: boolean;
  buttonClassName?: string;
}) {
  const { id, label, snapshot, hasUsage, compact = false, buttonClassName } = props;
  const { t, i18n } = useLingui();
  const lastUpdated = new Date(snapshot.fetchedAt).toLocaleString(i18n.locale);

  return (
    <Tooltip delay={0}>
      {buttonClassName ? (
        <Button
          isIconOnly
          size="sm"
          variant="ghost"
          aria-label={t`Usage refresh failed`}
          className={buttonClassName}
        >
          <TriangleAlert aria-hidden="true" className="size-3.5" />
        </Button>
      ) : (
        <IconButton
          compact={compact}
          tone="inherit"
          hoverWash={false}
          aria-label={t`Usage refresh failed`}
          className="text-warning"
        >
          <TriangleAlert aria-hidden="true" className="size-3.5" />
        </IconButton>
      )}
      <Tooltip.Content placement="top" className="max-w-72 text-xs">
        <div className="space-y-1">
          <p>
            {snapshot.status === "auth-missing"
              ? t`Authentication is unavailable or the token could not be renewed.`
              : usageStatusText(snapshot, label, id)}
          </p>
          {hasUsage ? <p>{t`Showing last successful usage from ${lastUpdated}.`}</p> : null}
        </div>
      </Tooltip.Content>
    </Tooltip>
  );
}

/** Compact one-line window chips shown when the card is collapsed. */
export function WindowChips(props: {
  windows: UsageSnapshot["windows"];
  credits?: UsageSnapshot["credits"];
}) {
  const { t } = useLingui();
  const displayMode = useSharedSettings((s) => s.usageDisplayMode);
  return (
    <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-1">
      {props.windows.map((w) => (
        <span key={w.id} className="flex items-center gap-1 whitespace-nowrap text-xs">
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: usageToneColor(w.usedPercent) }}
          />
          <span className="text-muted">{usageWindowDisplayLabel(w)}</span>
          <span className="tabular-nums text-foreground">{formatWindowValue(w, displayMode)}</span>
        </span>
      ))}
      {props.credits
        ? [props.credits, ...(props.credits.additional ?? [])].map((credits, index) => (
            <span key={index} className="flex items-center gap-1 whitespace-nowrap text-xs">
              <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-muted/60" />
              <span className="text-muted">{credits.label ?? t`Credits`}</span>
              <span className="tabular-nums text-foreground">
                {credits.unlimited ? t`Unlimited` : formatCreditBalance(credits)}
              </span>
            </span>
          ))
        : null}
    </div>
  );
}

function PlanLabel(props: { plan: string; account?: string }) {
  if (!props.account || props.account === props.plan) {
    return <span className="truncate text-xs text-muted">{props.plan}</span>;
  }

  return (
    <Tooltip delay={300}>
      <Tooltip.Trigger tabIndex={-1} role="none" className="min-w-0 max-w-full">
        <span className="block truncate text-xs text-muted">{props.plan}</span>
      </Tooltip.Trigger>
      <Tooltip.Content placement="bottom start">{props.account}</Tooltip.Content>
    </Tooltip>
  );
}

export function UsageProviderCardView(props: {
  snapshot: UsageSnapshot | undefined;
  refreshing: boolean;
  refreshDisabled?: boolean;
  onRefresh: () => void;
  credentialActions?: ReactNode;
  credentialBody?: ReactNode;
  credentialEmptyBody?: ReactNode;
  footer?: ReactNode;
  showAccount?: boolean;
  id: string;
  label: string;
  index: number;
  compact: boolean;
  collapsed: boolean;
  draggable?: boolean | undefined;
  onToggleCollapse: (id: string) => void;
}) {
  const { id, index, compact, collapsed, draggable = true, onToggleCollapse } = props;
  const label = usageDisplayLabel(id, props.label, props.snapshot);
  const { t } = useLingui();
  const { snapshot, refreshing, onRefresh, refreshDisabled = false } = props;
  const { ref, handleRef, isDragging } = useSortable({
    id: `usage-order:${id}`,
    index,
    type: "usage-provider-order",
    accept: ["usage-provider-order"],
    group: draggable ? "usage-provider-order" : "usage-provider-static",
    data: { id },
    disabled: !draggable,
  });
  const dragClickGuard = usePostDragClickGuard(isDragging);

  const showEstimatedCost = useSharedSettings((s) => s.usage.showEstimatedCost);
  const { showCost, credits, hasWindows, hasUsage, refreshFailed } = summarizeUsageSnapshot(
    snapshot,
    showEstimatedCost,
  );
  const plan = snapshot?.plan === label ? undefined : snapshot?.plan;
  const Chevron = collapsed ? ChevronRight : ChevronDown;

  return (
    <ContentSurface
      {...(draggable ? { ref } : {})}
      data-usage-provider-id={id}
      className={isDragging ? "opacity-40" : ""}
    >
      <div
        className={
          compact
            ? "flex min-h-[3.25rem] items-center gap-0 pl-3 pr-1"
            : "flex items-center gap-1.5 py-1.5 pl-3 pr-2"
        }
      >
        <button
          key={draggable ? "drag" : "static"}
          {...(draggable
            ? {
                ref: handleRef,
                onPointerDown: dragClickGuard.onPointerDown,
              }
            : {})}
          type="button"
          aria-expanded={!collapsed}
          aria-label={collapsed ? t`Expand ${label}` : t`Collapse ${label}`}
          onClick={() => {
            if (dragClickGuard.consumeWasDragging()) return;
            onToggleCollapse(id);
          }}
          className={`flex min-w-0 flex-1 items-center gap-2 text-left outline-none focus-visible:focus-ring ${
            compact ? "min-h-11" : ""
          } ${draggable ? "cursor-grab select-none active:cursor-grabbing" : "cursor-pointer"}`}
        >
          <ProviderIcon kind={id} fallbackLabel={label} className="size-4 shrink-0" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-baseline gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">{label}</span>
              {plan || (snapshot?.authenticatedAs && !props.showAccount) ? (
                <PlanLabel
                  plan={plan ?? snapshot?.authenticatedAs!}
                  {...(snapshot?.authenticatedAs && !props.showAccount
                    ? { account: snapshot.authenticatedAs }
                    : {})}
                />
              ) : null}
            </span>
            {props.showAccount && snapshot?.authenticatedAs ? (
              <span className="truncate text-xs text-muted">{snapshot.authenticatedAs}</span>
            ) : null}
            {collapsed && (!hasWindows || !snapshot) ? (
              <span className="text-xs text-muted">{usageStatusText(snapshot, label, id)}</span>
            ) : null}
          </span>
        </button>
        <div
          className={compact ? "flex shrink-0 items-center" : "flex shrink-0 items-center gap-0.5"}
        >
          {refreshFailed && snapshot ? (
            <UsageRefreshWarning
              id={id}
              label={label}
              snapshot={snapshot}
              hasUsage={hasUsage}
              compact={compact}
            />
          ) : null}
          <Tooltip>
            <IconButton
              compact={compact}
              aria-label={t`Refresh ${label}`}
              onPress={onRefresh}
              isDisabled={refreshing || refreshDisabled}
            >
              <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
            </IconButton>
            <Tooltip.Content placement="top">
              <Trans>Refresh</Trans>
            </Tooltip.Content>
          </Tooltip>
          {props.credentialActions}
          <IconButton
            compact={compact}
            aria-expanded={!collapsed}
            aria-label={collapsed ? t`Expand ${label}` : t`Collapse ${label}`}
            onPress={() => onToggleCollapse(id)}
          >
            <Chevron className="size-4" />
          </IconButton>
        </div>
      </div>
      {collapsed && hasWindows && snapshot ? (
        <div className="px-2.5 pb-2">
          <WindowChips windows={snapshot.windows} {...(credits ? { credits } : {})} />
        </div>
      ) : null}

      {!collapsed ? (
        <div className="space-y-2 px-3 pt-0.5 pb-2.5">
          {hasUsage && snapshot ? (
            <>
              {snapshot.windows.length > 0 ? <UsageWindowBars windows={snapshot.windows} /> : null}
              {credits ? (
                <UsageCreditsRow credits={credits} showSeparator={snapshot.windows.length > 0} />
              ) : null}
              {showCost ? <UsageCostLine snapshot={snapshot} /> : null}
            </>
          ) : (
            <div className="space-y-2">
              <p className="text-xs text-muted">{usageStatusText(snapshot, label, id)}</p>
              {props.credentialEmptyBody}
            </div>
          )}
          {snapshot?.localActivity ? <LocalActivityLine snapshot={snapshot} /> : null}
          {props.credentialBody}
          {props.footer ? (
            <div className="pt-0.5 text-[11px] text-muted/70">{props.footer}</div>
          ) : null}
        </div>
      ) : null}
    </ContentSurface>
  );
}

export function UsageCreditsRow(props: {
  credits: NonNullable<UsageSnapshot["credits"]>;
  showSeparator: boolean;
}) {
  const { t } = useLingui();
  const { credits } = props;
  return (
    <div className={props.showSeparator ? "pt-1" : ""}>
      {[credits, ...(credits.additional ?? [])].map((balance, index) => (
        <div key={index} className="flex items-center justify-between gap-3">
          <span className="text-xs text-muted">{balance.label ?? t`Credits`}</span>
          <span className="tabular-nums text-xs text-foreground">
            {balance.unlimited ? t`Unlimited` : formatCreditBalance(balance)}
          </span>
        </div>
      ))}
    </div>
  );
}
