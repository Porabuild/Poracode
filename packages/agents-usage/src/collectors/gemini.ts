import { toEpochMs } from "../formatters";
import type { CollectOptions, HostPort } from "../host";
import type { UsageCredits, UsageSnapshot, UsageWindow } from "../types";

// Legacy response parsing is retained for previously stored quota snapshots.
// Collection uses only an explicitly confirmed AI Studio balance.
interface AvailableCreditEntry {
  creditType?: string;
  creditAmount?: string | number;
}

interface GeminiUserTier {
  id?: string;
  name?: string;
  availableCredits?: AvailableCreditEntry[] | null;
}

interface LoadCodeAssistResponse {
  currentTier?: GeminiUserTier | null;
  paidTier?: GeminiUserTier | null;
  cloudaicompanionProject?: string | null;
}

const TIER_LABELS: Record<string, string> = {
  "free-tier": "Gemini (Free)",
  "legacy-tier": "Gemini (Legacy)",
  "standard-tier": "Gemini Code Assist (Standard)",
  "enterprise-tier": "Gemini Code Assist (Enterprise)",
};

function tierLabel(tier: GeminiUserTier | null | undefined): string | undefined {
  if (!tier) return undefined;
  if (tier.id && TIER_LABELS[tier.id]) return TIER_LABELS[tier.id];
  return tier.name?.trim() || tier.id?.trim() || undefined;
}

function parseAvailableCredits(tier: GeminiUserTier | null | undefined): UsageCredits | undefined {
  const entries = tier?.availableCredits;
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  let total = 0;
  let sawNumeric = false;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const rawAmount = entry.creditAmount;
    const parsed =
      typeof rawAmount === "number"
        ? rawAmount
        : typeof rawAmount === "string" && rawAmount.trim().length > 0
          ? Number(rawAmount.trim())
          : Number.NaN;
    if (Number.isFinite(parsed)) {
      total += parsed;
      sawNumeric = true;
    }
  }
  if (!sawNumeric) return undefined;
  return { balance: total, label: "AI credits" };
}

interface GroupBucket {
  /** Group id without the `gemini:` namespace, e.g. "pro" or "gemini-3.1-pro". */
  id: string;
  label: string;
  /** 0-1; lower = more used. The lowest fraction across the group's models wins. */
  remainingFraction: number;
  resetsAt: number | undefined;
}

/**
 * Map a raw `modelId` to its quota GROUP. Code Assist reports quota per model,
 * but we collapse to three broad family tiers (Flash / Flash Lite / Pro) and
 * show the most-constrained model in each — across all versions and the preview
 * channel (e.g. `gemini-2.5-pro`, `gemini-3-pro`, `gemini-3.1-pro-preview` all
 * fold into "Pro"). A model whose family we don't recognize stands alone keyed
 * by a cleaned id, so nothing is silently dropped.
 */
export function geminiQuotaGroup(modelId: string): { id: string; label: string } {
  const lower = modelId.toLowerCase();
  if (lower.includes("flash-lite")) return { id: "flash-lite", label: "Flash Lite" };
  if (lower.includes("flash")) return { id: "flash", label: "Flash" };
  if (lower.includes("pro")) return { id: "pro", label: "Pro" };
  // Unknown family: own bucket; drop the trailing channel suffix for the label.
  const cleaned = modelId.replace(/-(preview|exp)([-.].*)?$/i, "");
  return { id: cleaned, label: cleaned };
}

/** Stable display order: the three GA tiers first, then untiered models. */
const GROUP_ORDER: Record<string, number> = { flash: 0, "flash-lite": 1, pro: 2 };
function groupRank(id: string): number {
  return GROUP_ORDER[id] ?? 3;
}

/**
 * Walk an arbitrary quota response collecting one bucket per quota GROUP. A
 * bucket is any object carrying `modelId` (string) together with
 * `remainingFraction` (0-1). Models in the same tier merge; the lowest fraction
 * (most-constrained model/tokenType) wins for that group.
 */
function collectGroupedBuckets(node: unknown, out: Map<string, GroupBucket>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectGroupedBuckets(item, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;

  const modelId =
    (typeof obj.modelId === "string" && obj.modelId) ||
    (typeof obj.model === "string" && obj.model) ||
    undefined;
  if (
    modelId &&
    typeof obj.remainingFraction === "number" &&
    Number.isFinite(obj.remainingFraction)
  ) {
    const remainingFraction = Math.min(1, Math.max(0, obj.remainingFraction));
    const resetsAt = toEpochMs(
      (typeof obj.resetTime === "string" && obj.resetTime) ||
        (typeof obj.resetsAt === "string" && obj.resetsAt) ||
        undefined,
    );
    const { id, label } = geminiQuotaGroup(modelId);
    const prev = out.get(id);
    if (!prev || remainingFraction < prev.remainingFraction) {
      // Lowest remaining (most-constrained model) drives the bar. Models in a
      // tier share one daily reset, so fall back to a sibling's resetTime if the
      // winning bucket omits its own.
      out.set(id, { id, label, remainingFraction, resetsAt: resetsAt ?? prev?.resetsAt });
    } else if (prev.resetsAt === undefined && resetsAt !== undefined) {
      prev.resetsAt = resetsAt;
    }
  }

  for (const value of Object.values(obj)) collectGroupedBuckets(value, out);
}

/** Pure: map loadCodeAssist + retrieveUserQuota bodies to a snapshot. */
export function parseGeminiUsage(
  loadBody: unknown,
  quotaBody: unknown,
  nowMs: number,
): UsageSnapshot {
  const load = (loadBody ?? {}) as LoadCodeAssistResponse;
  const activeTier = load.paidTier ?? load.currentTier;
  const plan = tierLabel(activeTier) ?? tierLabel(load.currentTier);
  const credits = parseAvailableCredits(activeTier) ?? parseAvailableCredits(load.currentTier);

  const groups = new Map<string, GroupBucket>();
  collectGroupedBuckets(quotaBody, groups);

  const windows: UsageWindow[] = [...groups.values()]
    .sort((a, b) => groupRank(a.id) - groupRank(b.id))
    .map((g) => ({
      id: `gemini:${g.id}`,
      label: g.label,
      usedPercent: Math.round((1 - g.remainingFraction) * 1000) / 10,
      unit: "requests" as const,
      ...(g.resetsAt !== undefined ? { resetsAt: g.resetsAt } : {}),
    }));

  return {
    providerId: "gemini",
    status: "ok",
    windows,
    fetchedAt: nowMs,
    ...(plan ? { plan } : {}),
    ...(credits ? { credits } : {}),
  };
}

export async function collectGemini(
  host: HostPort,
  _opts?: CollectOptions,
): Promise<UsageSnapshot> {
  const now = host.now();
  const empty: UsageSnapshot = {
    providerId: "gemini",
    status: "auth-missing",
    windows: [],
    fetchedAt: now,
  };
  const raw = await host.credentials.getSecret("gemini", "aiStudioPrepay");
  if (!raw) return empty;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const { cents, gcpCents, capturedAt } = value;
    if (
      typeof cents !== "number" ||
      !Number.isSafeInteger(cents) ||
      cents < 0 ||
      typeof gcpCents !== "number" ||
      !Number.isSafeInteger(gcpCents) ||
      gcpCents < 0 ||
      typeof capturedAt !== "number" ||
      !Number.isSafeInteger(capturedAt) ||
      capturedAt <= 0 ||
      capturedAt > now ||
      now - capturedAt >= 86_400_000
    )
      return empty;
    return {
      ...empty,
      status: "ok",
      credits: {
        balance: cents / 100,
        currency: "USD",
        label: "Gemini API prepay",
        capturedAt,
        additional: [{ balance: gcpCents / 100, currency: "USD", label: "Eligible GCP credits" }],
      },
    };
  } catch {
    return empty;
  }
}
