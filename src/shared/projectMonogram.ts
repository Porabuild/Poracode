/**
 * Deterministic tinted monogram badges for projects that have neither a
 * discovered/custom image nor a user-selected Lucide glyph.
 *
 * The palette and hash are pure and deterministic so a project renders the
 * same badge across reloads, panes, and clients (SwiftUI and Compose mirror
 * the same 9-color table and FNV-1a seed hash).
 */

export const PROJECT_MONOGRAM_VARIANTS = [
  "orange",
  "yellow",
  "cyan",
  "green",
  "red",
  "pink",
  "blue",
  "purple",
  "gray",
] as const;

export type ProjectMonogramVariant = (typeof PROJECT_MONOGRAM_VARIANTS)[number];

/** Palette colors for each monogram variant (matched in CSS and native clients). */
export const PROJECT_MONOGRAM_PALETTE: Readonly<
  Record<ProjectMonogramVariant, { readonly bg: string; readonly border: string }>
> = {
  orange: { bg: "#c2410c", border: "rgba(253, 186, 116, 0.45)" },
  yellow: { bg: "#a16207", border: "rgba(253, 224, 71, 0.45)" },
  cyan: { bg: "#0e7490", border: "rgba(103, 232, 249, 0.45)" },
  green: { bg: "#15803d", border: "rgba(134, 239, 172, 0.45)" },
  red: { bg: "#b91c1c", border: "rgba(252, 165, 165, 0.45)" },
  pink: { bg: "#be185d", border: "rgba(249, 168, 212, 0.45)" },
  blue: { bg: "#2563eb", border: "rgba(147, 197, 253, 0.45)" },
  purple: { bg: "#7c3aed", border: "rgba(216, 180, 254, 0.45)" },
  gray: { bg: "#3f3f46", border: "rgba(212, 212, 216, 0.35)" },
};

// Exclude gray from the automatic hash rotation so distinct projects stand out.
const AUTO_VARIANTS = PROJECT_MONOGRAM_VARIANTS.filter((variant) => variant !== "gray");

const graphemeSegmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : undefined;

/** First user-perceived character of a project name, uppercased for badge display. */
export function projectMonogramInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const first = graphemeSegmenter
    ? (graphemeSegmenter.segment(trimmed)[Symbol.iterator]().next().value?.segment ??
      Array.from(trimmed)[0] ??
      "?")
    : (Array.from(trimmed)[0] ?? "?");
  return first.toLocaleUpperCase();
}

/** Deterministic FNV-1a 32-bit hash mapped to the tinted monogram palette. */
export function projectMonogramVariant(seed: string): ProjectMonogramVariant {
  const normalized = seed.trim().toLowerCase();
  if (!normalized) return "gray";
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return AUTO_VARIANTS[hash % AUTO_VARIANTS.length] ?? "gray";
}
