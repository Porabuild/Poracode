import {
  Brain,
  Eye,
  ListChecks,
  Pencil,
  Plug,
  SearchCode,
  Terminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";

export type GroupCategory =
  | "thought"
  | "viewed"
  | "searched"
  | "edited"
  | "executed"
  | "mcp"
  | "plan"
  | "other";

export interface CategoryMeta {
  Icon: LucideIcon;
  singular: string;
  plural: string;
  /** Tiebreaker when two categories share a count — lower wins. */
  priority: number;
}

export const CATEGORY_META: Record<GroupCategory, CategoryMeta> = {
  thought: { Icon: Brain, singular: "thought", plural: "thoughts", priority: 7 },
  viewed: { Icon: Eye, singular: "view", plural: "views", priority: 0 },
  searched: { Icon: SearchCode, singular: "search", plural: "searches", priority: 1 },
  edited: { Icon: Pencil, singular: "edit", plural: "edits", priority: 2 },
  executed: { Icon: Terminal, singular: "command", plural: "commands", priority: 3 },
  mcp: { Icon: Plug, singular: "MCP", plural: "MCPs", priority: 4 },
  plan: { Icon: ListChecks, singular: "plan", plural: "plans", priority: 5 },
  other: { Icon: Wrench, singular: "tool", plural: "tools", priority: 6 },
};

// Derived from CATEGORY_META so a category's noun forms live in one place and
// `categoryFromSummaryLabel` always round-trips the labels the UI renders.
export const SUMMARY_CATEGORY_LABELS: Record<GroupCategory, readonly string[]> = (() => {
  const labels = {} as Record<GroupCategory, readonly string[]>;
  for (const [category, meta] of Object.entries(CATEGORY_META) as Array<
    [GroupCategory, CategoryMeta]
  >) {
    labels[category] = [meta.singular, meta.plural];
  }
  return labels;
})();

export function categorizePersistedToolSummary(name: string): GroupCategory | null {
  const parts = name
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return null;

  const counts = new Map<GroupCategory, number>();
  for (const part of parts) {
    const match = /^(\d+)\s+([a-z]+)$/i.exec(part);
    if (!match) return null;
    const count = Number(match[1]);
    const category = categoryFromSummaryLabel(match[2]!);
    if (!Number.isFinite(count) || !category) return null;
    counts.set(category, (counts.get(category) ?? 0) + count);
  }

  return (
    [...counts.entries()].sort(
      ([aCat, aCount], [bCat, bCount]) =>
        bCount - aCount || CATEGORY_META[aCat].priority - CATEGORY_META[bCat].priority,
    )[0]?.[0] ?? null
  );
}

export function categoryFromSummaryLabel(label: string): GroupCategory | null {
  const normalized = label.toLowerCase();
  for (const [category, labels] of Object.entries(SUMMARY_CATEGORY_LABELS) as Array<
    [GroupCategory, readonly string[]]
  >) {
    if (labels.some((candidate) => candidate.toLowerCase() === normalized)) return category;
  }
  return null;
}
