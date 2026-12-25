import { Trans } from "@lingui/react/macro";
import { CalendarClock } from "lucide-react";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";
import { useAutomationFormat } from "../hooks/useAutomationFormat";
import type { AutomationPreset } from "../hooks/useAutomationPresets";
import { scheduleDraftRecurrence, type ScheduleDraft } from "../model/scheduleDraft";

/** Suggestions that fill in the form; nothing is created until the user saves. */
export function PresetCards(props: {
  presets: AutomationPreset[];
  isDisabled?: boolean;
  onSelect: (draft: ScheduleDraft) => void;
}) {
  const format = useAutomationFormat();
  if (props.presets.length === 0) return null;
  return (
    <section className="space-y-2">
      <h2 className="text-xs font-medium text-muted">
        <Trans>Suggestions</Trans>
      </h2>
      <ContentSurface className="overflow-hidden p-1">
        {props.presets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            disabled={props.isDisabled}
            onClick={() => props.onSelect(preset.draft)}
            className="flex w-full items-center gap-3 rounded-3xl px-2.5 py-2 text-left outline-none transition-colors hover:bg-[var(--row-hover)] focus-visible:focus-ring disabled:opacity-50"
          >
            <CalendarClock className="size-4 shrink-0 text-muted" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-foreground">
                {preset.title}
              </span>
              <span className="block truncate text-xs text-muted">{preset.description}</span>
            </span>
            <span className="shrink-0 text-xs text-muted">
              {format.recurrence(scheduleDraftRecurrence(preset.draft))}
            </span>
          </button>
        ))}
      </ContentSurface>
    </section>
  );
}
