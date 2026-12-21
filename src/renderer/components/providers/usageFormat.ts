import {
  usageWindowDisplayLabel as baseUsageWindowDisplayLabel,
  formatResetCountdown,
  projectWindowUsage,
} from "@poracode/agents-usage/formatters";
import type { UsageProjection } from "@poracode/agents-usage/formatters";
import type { UsageCredits, UsageSnapshot, UsageWindow } from "@poracode/agents-usage/types";
import type { UsageDisplayMode } from "@/shared/settings";
import { msg } from "@lingui/core/macro";
import { i18n } from "@/renderer/i18n/i18n";
import { usageToneColor } from "./usageTone";
import { isClaudeUsageProvider, supportsBrowserBalance } from "./usageProviders";

/** Format a monetary amount (already in the currency's main unit, e.g. dollars). */
export function formatMoney(amount: number | undefined, currency: string | undefined): string {
  if (amount === undefined) return "";
  const code = currency || "USD";
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: code,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `$${amount.toFixed(2)}`;
  }
}

/** Compact token count, e.g. 34900000 -> "34.9M". */
export function formatTokens(count: number | undefined): string {
  if (!count || count <= 0) return "0";
  if (count >= 1e9) return `${(count / 1e9).toFixed(1)}B`;
  if (count >= 1e6) return `${(count / 1e6).toFixed(1)}M`;
  if (count >= 1e3) return `${(count / 1e3).toFixed(1)}K`;
  return String(Math.round(count));
}

export function formatCount(count: number): string {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(Math.round(count));
}

/** Compact percentage share for additive breakdowns (e.g. "<0.1%", "4.4%", "50%"). */
export function formatPercentShare(fraction: number): string {
  const pct = fraction * 100;
  if (pct > 0 && pct < 0.1) return "<0.1%";
  return `${pct >= 10 ? Math.round(pct) : Math.round(pct * 10) / 10}%`;
}

/** Format a provider credit balance as currency or whole credits. */
export function formatCreditBalance(credits: UsageCredits): string {
  if (credits.currency) return formatMoney(credits.balance, credits.currency);
  return formatCount(Math.max(0, Math.floor(credits.balance)));
}

export function hasDisplayableCredits(
  credits: UsageCredits | undefined,
  windows: readonly UsageWindow[],
): credits is UsageCredits {
  return Boolean(
    credits &&
    (credits.unlimited ||
      credits.balance !== 0 ||
      credits.additional !== undefined ||
      credits.capturedAt !== undefined ||
      windows.length === 0 ||
      windows.some((window) => window.usedPercent >= 100)),
  );
}

/** Convert a 0-100 used percentage into the active display mode's percentage. */
export function usageDisplayPercent(usedPercent: number, mode: UsageDisplayMode = "used"): number {
  if (!Number.isFinite(usedPercent)) return 0;
  const clamped = Math.max(0, Math.min(100, usedPercent));
  return mode === "remaining" ? 100 - clamped : clamped;
}

function usageDisplayAmount(
  used: number,
  limit: number | undefined,
  mode: UsageDisplayMode,
): number {
  return mode === "remaining" && limit !== undefined ? Math.max(0, limit - used) : used;
}

/**
 * Primary right-hand value for a usage window: utilization (or remaining)
 * percent. Request windows also fold the count into the primary string.
 * Dollar amounts live in {@link formatWindowSecondaryValue} so surfaces can
 * render them as smaller muted text next to the percent.
 */
export function formatWindowValue(w: UsageWindow, mode: UsageDisplayMode = "used"): string {
  const pct = `${Math.round(usageDisplayPercent(w.usedPercent, mode))}%`;
  if (w.unit === "requests" && w.used !== undefined) {
    const count = usageDisplayAmount(w.used, w.limit, mode);
    const requests =
      w.limit !== undefined
        ? `${formatCount(count)} / ${formatCount(w.limit)}`
        : formatCount(count);
    return `${pct} · ${requests}`;
  }
  return pct;
}

/**
 * Optional secondary label: spend / credit amounts shown muted beside the
 * percent (USD windows, percent windows that also report currency amounts,
 * and credit-count windows such as Qoder/Grok that report used + limit).
 */
export function formatWindowSecondaryValue(
  w: UsageWindow,
  mode: UsageDisplayMode = "used",
): string | undefined {
  if (w.used === undefined) return undefined;
  const amount = usageDisplayAmount(w.used, w.limit, mode);
  if (w.unit === "usd" || w.currency) {
    const formatted = formatMoney(amount, w.currency);
    if (!formatted) return undefined;
    return w.limit !== undefined ? `${formatted} / ${formatMoney(w.limit, w.currency)}` : formatted;
  }
  if (w.unit === "credits") {
    const formatted = formatCount(amount);
    return w.limit !== undefined ? `${formatted} / ${formatCount(w.limit)}` : formatted;
  }
  return undefined;
}

/**
 * Pace indicator text for a usage window's forward projection: where the quota
 * is headed by reset at the current burn rate. The tone color is keyed to the
 * projected level (not current usage), so a bar trending into the red reads as
 * a warning even while current usage is still comfortable.
 *
 * - Lasts to reset: "≈N% by reset" — the lower the number, the more room.
 * - Runs out early: "Runs out in 2h 10m" — actionable warning.
 * - Already exhausted: "Ran out · resets in 3d 7h" — countdown is moot, so show
 *   when the quota returns instead.
 */
export function formatPaceSummary(
  projection: UsageProjection,
  resetsAt: number,
  now: number,
  mode: UsageDisplayMode = "used",
): { text: string; toneColor: string } {
  const toneColor = usageToneColor(projection.projectedPercent);
  if (projection.lastsToReset) {
    if (mode === "remaining") {
      const leftByReset = Math.round(usageDisplayPercent(projection.projectedPercent, "remaining"));
      return { text: i18n._(msg`≈${leftByReset}% left by reset`), toneColor };
    }
    return { text: i18n._(msg`≈${Math.round(projection.projectedPercent)}% by reset`), toneColor };
  }
  const { runsOutAt } = projection;
  if (runsOutAt === undefined) {
    return { text: i18n._(msg`Over pace — runs out early`), toneColor };
  }
  // Already exhausted: the projected run-out moment is now or in the past, so a
  // "runs out in …" countdown and the "early" warning no longer apply — what's
  // actionable is when the quota comes back.
  if (runsOutAt <= now) {
    const resets = formatResetCountdown(resetsAt, now);
    return {
      text: resets ? i18n._(msg`Ran out · resets in ${resets}`) : i18n._(msg`Ran out`),
      toneColor,
    };
  }
  const runOut = formatResetCountdown(runsOutAt, now);
  return {
    text: runOut ? i18n._(msg`Runs out in ${runOut}`) : i18n._(msg`Runs out early`),
    toneColor,
  };
}

/**
 * Pace summary for a window if one applies, else undefined. Wraps
 * {@link projectWindowUsage} + {@link formatPaceSummary} so callers that only
 * need the text (e.g. the rail tooltip) share one gate. Surfaces that also draw
 * the bar call `projectWindowUsage` directly to reuse the projection object.
 */
export function formatWindowPace(
  w: UsageWindow,
  now: number,
  mode: UsageDisplayMode = "used",
): { text: string; toneColor: string } | undefined {
  const projection = projectWindowUsage(w, now);
  if (!projection || w.resetsAt === undefined) return undefined;
  return formatPaceSummary(projection, w.resetsAt, now, mode);
}

/**
 * Single reset countdown shared across a provider's windows when they all reset
 * on the same clock (e.g. Cursor). Returns undefined when the windows don't
 * share one reset time, so callers fall back to per-window countdowns.
 */
export function sharedWindowResetLabel(
  snapshot: UsageSnapshot | undefined,
  now: number,
): string | undefined {
  if (snapshot?.status !== "ok") return undefined;
  const resetValues = snapshot.windows
    .map((w) => w.resetsAt)
    .filter((value): value is number => value !== undefined);
  if (resetValues.length === 0) return undefined;
  const first = resetValues[0];
  if (!resetValues.every((value) => value === first)) return undefined;
  return formatResetCountdown(first, now);
}

/** Status line for a provider snapshot, shared by the usage card and settings rows. */
export function usageStatusText(
  snapshot: UsageSnapshot | undefined,
  providerLabel?: string,
  providerId?: string,
  now: number = Date.now(),
): string {
  if (!snapshot) return i18n._(msg`No data yet`);
  switch (snapshot.status) {
    case "ok":
      if (snapshot.credits?.unlimited) {
        return i18n._(msg`Unlimited`);
      }
      if (snapshot.credits) {
        return `${snapshot.credits.label ?? i18n._(msg`Credits`)}: ${formatCreditBalance(
          snapshot.credits,
        )}`;
      }
      return i18n._(msg`No windows reported`);
    case "auth-missing":
      if (providerId && isClaudeUsageProvider(providerId)) {
        return i18n._(msg`No data yet`);
      }
      return i18n._(msg`Not signed in`);
    case "app-not-running": {
      const appName = providerLabel ?? i18n._(msg`the app`);
      return i18n._(msg`Start ${appName} to see usage`);
    }
    case "rate-limited": {
      // Prefer a concrete countdown from the server's Retry-After when we have
      // one, so the user sees when it recovers instead of an open-ended hint.
      const retry =
        snapshot.rateLimitedUntil !== undefined
          ? formatResetCountdown(snapshot.rateLimitedUntil, now)
          : undefined;
      return retry && retry !== "now"
        ? i18n._(msg`Rate limited · retry in ${retry}`)
        : i18n._(msg`Rate limited. Try again shortly.`);
    }
    case "quota-hit":
      return i18n._(msg`Quota reached`);
    case "unsupported":
      if (providerId && supportsBrowserBalance(providerId)) return i18n._(msg`Not signed in`);
      return i18n._(msg`Usage not supported`);
    default:
      return snapshot.error ?? i18n._(msg`Error`);
  }
}

export function usageWindowDisplayLabel(window: UsageWindow): string {
  return window.id === "daily" ? i18n._(msg`Daily`) : baseUsageWindowDisplayLabel(window);
}
