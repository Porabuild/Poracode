/**
 * Cross-provider model-id → display-label formatting shared by the renderer
 * (ProviderModelMenu, sub-agent progress chips) and the supervisor (Cursor ACP
 * model-picker capabilities). Cursor ACP encodes parameters in bracket ids
 * ("gpt-5.5[context=272k,reasoning=medium]"); Codex-family ids follow the
 * "gpt-<v>-codex[-variant]" scheme. This is the single implementation — do not
 * re-grow per-surface copies. (`packages/agents-usage` keeps a private copy of
 * the Codex-family regex because the package must stay self-contained.)
 */

export function capitalizeSegment(segment: string): string {
  return segment.length <= 1 ? segment : segment[0]!.toUpperCase() + segment.slice(1);
}

export function formatReasoningLabel(value: string): string {
  return value === "xhigh" || value === "xHigh" ? "Extra High" : capitalizeSegment(value);
}

/** Drop Cursor ACP bracket parameter groups: "a[b=c]" → "a". */
export function stripBracketParams(modelId: string): string {
  return modelId.replace(/\[[^\]]*\]/g, "");
}

/**
 * Parse bracket parameters: "a[b=c,d=e]" -> { b: "c", d: "e" }, and bare
 * context-window tokens like "glm-5.4[1m]" -> { context: "1m" }.
 */
export function parseBracketParams(modelId: string): Record<string, string> {
  const match = /\[([^\]]*)\]/.exec(modelId);
  const raw = match?.[1]?.trim();
  if (!raw) return {};

  const params: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex < 0) {
      if (/^\d+(?:\.\d+)?[km]$/i.test(trimmed) && !params.context) {
        params.context = trimmed;
      }
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (key && value) params[key] = value;
  }
  return params;
}

const PICKER_CONTROL_HINTS = new Set([
  "none",
  "low",
  "medium",
  "high",
  "extra high",
  "max",
  "fast",
  "xhigh",
  "x-high",
]);

/** True for Effort / Fast tokens that now have first-class picker controls. */
export function isModelPickerControlHint(part: string): boolean {
  return PICKER_CONTROL_HINTS.has(part.trim().toLowerCase());
}

/** Drop Effort / Fast chips from a ` · `-joined hint, keeping context sizes. */
export function joinModelRowHints(...hints: Array<string | undefined>): string | undefined {
  const parts: string[] = [];
  for (const hint of hints) {
    if (!hint) continue;
    for (const part of hint.split(" · ")) {
      const trimmed = part.trim();
      if (!trimmed || isModelPickerControlHint(trimmed) || parts.includes(trimmed)) continue;
      parts.push(trimmed);
    }
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** Human hints for bracket params: "[context=272k,reasoning=medium]" → "272K · Medium". */
export function formatBracketParamHints(
  modelId: string,
  options?: { includeEffort?: boolean; includeFast?: boolean },
): string | undefined {
  const params = parseBracketParams(modelId);
  const hints: string[] = [];
  if (params.context) hints.push(params.context.toUpperCase());
  if (options?.includeEffort !== false) {
    const effort = params.reasoning ?? params.effort;
    if (effort) hints.push(formatReasoningLabel(effort));
  }
  if (options?.includeFast !== false && params.fast === "true") hints.push("Fast");
  return hints.length > 0 ? hints.join(" · ") : undefined;
}

/** Render a Codex-family model id ("gpt-5.3-codex-spark") as "Codex 5.3 Spark". */
export function formatCodexFamilyModelLabel(baseId: string): string | undefined {
  const codex = /^gpt-(\d+(?:\.\d+)?)-codex(?:-(spark|max|mini))?$/i.exec(baseId);
  if (codex) {
    const suffix = codex[2] ? ` ${capitalizeSegment(codex[2])}` : "";
    return `Codex ${codex[1]}${suffix}`;
  }
  return undefined;
}

function formatModelWord(segment: string): string {
  if (/^(gpt|glm|swe|ai|llm|api|xl)$/i.test(segment)) {
    return segment.toUpperCase();
  }
  if (/^o\d/i.test(segment)) return segment.toLowerCase();
  if (/^deepseek$/i.test(segment)) return "DeepSeek";
  if (/^codex$/i.test(segment)) return "Codex";
  return capitalizeSegment(segment);
}

/** Shared canonical formatting for known cross-provider model families. */
function formatCanonicalModelFamily(
  baseId: string,
  options?: { includeSnapshotDate?: boolean; matchAuto?: boolean },
): string | undefined {
  if (baseId === "default" || (options?.matchAuto && /^auto$/i.test(baseId))) return "Auto";

  const composer = /^composer-(\d+(?:\.\d+)?)$/i.exec(baseId);
  if (composer) return `Composer ${composer[1]}`;

  const codex = formatCodexFamilyModelLabel(baseId);
  if (codex) return codex;

  const gpt = /^gpt-(\d+)(?:[.-](\d{1,2}))?(?:-([a-z0-9-]+))?$/i.exec(baseId);
  if (gpt) {
    const version = gpt[2] ? `${gpt[1]}.${gpt[2]}` : gpt[1]!;
    const suffix = gpt[3]
      ? ` ${gpt[3].split("-").filter(Boolean).map(formatModelWord).join(" ")}`
      : "";
    return `GPT-${version}${suffix}`;
  }

  // Accepts an optional 8-digit snapshot date: "claude-sonnet-4-5-20250929".
  const claude = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:[.-](\d{1,2}))?(?:-(\d{8}))?$/i.exec(
    baseId,
  );
  if (claude) {
    const version = claude[3] ? `${claude[2]}.${claude[3]}` : claude[2]!;
    const snapshot = options?.includeSnapshotDate && claude[4] ? ` (${claude[4]})` : "";
    return `${capitalizeSegment(claude[1]!)} ${version}${snapshot}`;
  }

  return undefined;
}

/**
 * Friendly label for a Cursor base model id (brackets already stripped):
 * "default" → "Auto", "composer-2.5" → "Composer 2.5", Codex/GPT/Claude
 * families get their canonical names, everything else is humanized from
 * `fallbackLabel` (when the provider supplied one) or the id itself.
 */
export function formatCursorBaseModelLabel(baseId: string, fallbackLabel?: string): string {
  const canonical = formatCanonicalModelFamily(baseId, { includeSnapshotDate: true });
  if (canonical) return canonical;

  const family = /^(gemini|grok|kimi)-(.+)$/i.exec(baseId);
  const labelSource = family ? baseId : fallbackLabel || baseId;
  return stripBracketParams(labelSource)
    .split(/[-_/]/g)
    .filter(Boolean)
    .map((part) => capitalizeSegment(part))
    .join(" ");
}

/**
 * Human-readable display label for any provider model id when live provider
 * capabilities do not supply a label (e.g. historical usage/cost rows).
 */
export function formatHumanModelLabel(modelId: string): string {
  const trimmed = modelId.trim();
  if (!trimmed) return "";

  const baseWithPath = stripBracketParams(trimmed);
  const slashIndex = baseWithPath.lastIndexOf("/");
  const baseId =
    slashIndex >= 0 && slashIndex < baseWithPath.length - 1
      ? baseWithPath.slice(slashIndex + 1)
      : baseWithPath;

  const hints = trimmed.includes("[")
    ? formatBracketParamHints(trimmed, { includeEffort: false, includeFast: false })
    : undefined;
  const appendHints = (label: string) => (hints ? `${label} · ${hints}` : label);

  const canonical = formatCanonicalModelFamily(baseId, { matchAuto: true });
  if (canonical) return appendHints(canonical);

  const formatted = baseId.split(/[-_]/g).filter(Boolean).map(formatModelWord).join(" ");
  return appendHints(formatted || trimmed);
}
