import { Bot, Plug, Sparkles, Wrench } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import type { ProfileBreakdownEntry, ProfileSkillUsage } from "@/shared/contracts";
import { BreakdownBars } from "./BreakdownBars";

function iconFor(kind: ProfileSkillUsage["kind"]) {
  if (kind === "subagent") return Bot;
  if (kind === "mcp") return Plug;
  if (kind === "tool") return Wrench;
  return Sparkles;
}

export function PluginUsage(props: {
  items: ProfileSkillUsage[];
  title?: string;
  emptyText?: string;
  loading?: boolean;
  loadingRows?: number;
}) {
  const { t } = useLingui();
  const { items, title, emptyText, loading = false, loadingRows = 4 } = props;
  const maxCount = items.reduce((max, item) => Math.max(max, item.runCount), 0);
  const itemByKey = new Map<string, ProfileSkillUsage>();
  const entries: ProfileBreakdownEntry[] = items.map((item) => {
    const key = `${item.kind}:${item.name}`;
    itemByKey.set(key, item);
    return {
      key,
      label: item.displayName,
      count: item.runCount,
      percent: maxCount > 0 ? (item.runCount / maxCount) * 100 : 0,
    };
  });

  return (
    <BreakdownBars
      title={title ?? t`Most used plugins`}
      entries={entries}
      limit={Math.max(items.length, 1)}
      loading={loading && items.length === 0}
      loadingRows={loadingRows}
      emptyText={emptyText ?? t`Nothing tracked yet. It'll appear here as you use it.`}
      showPercent={false}
      formatValue={(count) =>
        count === 1 ? t`${count.toLocaleString()} run` : t`${count.toLocaleString()} runs`
      }
      renderLabel={(entry) => {
        const item = itemByKey.get(entry.key);
        const Icon = iconFor(item?.kind ?? "skill");
        return (
          <span className="flex min-w-0 items-center gap-2">
            <Icon className="size-3.5 shrink-0 text-muted" />
            <span className="truncate font-medium text-foreground">{entry.label}</span>
          </span>
        );
      }}
    />
  );
}
