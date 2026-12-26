import { startTransition, useState, type CSSProperties } from "react";
import { Trans } from "@lingui/react/macro";
import { Check, ChevronDown, ChevronUp } from "lucide-react";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useResolvedAppearance } from "@/renderer/components/ui/provider";
import { Button } from "@/renderer/components/common";
import {
  APP_THEME_PRESETS,
  buildThemePreset,
  type AppThemePreset,
} from "@/renderer/theme/themePresets";
import { CustomThemes } from "./CustomThemes";

const COLLAPSED_THEME_COUNT = 4;

/**
 * Selectable grid of app themes. Shows a single row by default (always keeping
 * the active theme visible) with a toggle to expand the full gallery.
 */
export function ThemeGallery() {
  const themePreset = useSharedSettings((state) => state.themePreset);
  const setThemePreset = useSharedSettings((state) => state.setThemePreset);
  const customThemes = useSharedSettings((state) => state.customThemes);
  const presets = [...APP_THEME_PRESETS, ...customThemes.map(buildThemePreset)];
  const appearance = useResolvedAppearance();
  const [expanded, setExpanded] = useState(false);

  const hasMore = presets.length > COLLAPSED_THEME_COUNT;
  const hiddenCount = Math.max(0, presets.length - COLLAPSED_THEME_COUNT);

  let visiblePresets = presets;
  if (!expanded && hasMore) {
    const firstRow = presets.slice(0, COLLAPSED_THEME_COUNT);
    const activeInFirstRow = firstRow.some((preset) => preset.id === themePreset);
    if (activeInFirstRow) {
      visiblePresets = firstRow;
    } else {
      const activePreset = presets.find((preset) => preset.id === themePreset);
      visiblePresets = activePreset
        ? [...presets.slice(0, COLLAPSED_THEME_COUNT - 1), activePreset]
        : firstRow;
    }
  }

  return (
    <div className="space-y-2.5">
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        {visiblePresets.map((preset) => (
          <ThemeCard
            key={preset.id}
            preset={preset}
            appearance={appearance}
            selected={preset.id === themePreset}
            onSelect={() => {
              startTransition(() => {
                setThemePreset(preset.id);
              });
            }}
          />
        ))}
      </div>
      <CustomThemes
        leadingAction={
          hasMore ? (
            <Button
              size="sm"
              variant="ghost"
              className="text-muted"
              aria-expanded={expanded}
              onPress={() => setExpanded((open) => !open)}
            >
              {expanded ? (
                <>
                  <ChevronUp className="size-3.5" />
                  <Trans>Show less</Trans>
                </>
              ) : (
                <>
                  <ChevronDown className="size-3.5" />
                  <Trans>Show more</Trans>
                  <span className="text-muted">({hiddenCount})</span>
                </>
              )}
            </Button>
          ) : null
        }
      />
    </div>
  );
}

function ThemeCard(props: {
  preset: AppThemePreset;
  appearance: "light" | "dark";
  selected: boolean;
  onSelect: () => void;
}) {
  const { preset, appearance, selected, onSelect } = props;
  const vars = (appearance === "dark" ? preset.dark : preset.light) as CSSProperties;

  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={`content-surface group flex flex-col gap-2 p-2 text-left transition-colors ${
        selected ? "border-accent ring-1 ring-accent" : "hover:border-[var(--hairline-strong)]"
      }`}
    >
      <div className="overflow-hidden rounded-[6px] border border-[var(--hairline)]" style={vars}>
        <div className="flex h-14" style={{ background: "var(--content-background)" }}>
          <div
            className="w-1/3 border-r p-1.5"
            style={{ background: "var(--sidebar-panel-background)", borderColor: "var(--border)" }}
          >
            <div className="h-1.5 w-3/4 rounded-full" style={{ background: "var(--muted)" }} />
            <div
              className="mt-1.5 h-1.5 w-1/2 rounded-full opacity-60"
              style={{ background: "var(--muted)" }}
            />
          </div>
          <div className="flex-1 p-1.5">
            <div className="h-1.5 w-2/3 rounded-full" style={{ background: "var(--foreground)" }} />
            <div
              className="mt-1.5 h-1.5 w-1/2 rounded-full opacity-65"
              style={{ background: "var(--muted)" }}
            />
            <div className="mt-2 h-2.5 w-7 rounded-sm" style={{ background: "var(--accent)" }} />
          </div>
        </div>
      </div>
      <div className="flex items-center justify-between gap-2 px-0.5">
        <span title={preset.label} className="truncate text-xs font-medium text-foreground">
          {preset.label}
        </span>
        {selected ? <Check className="size-3.5 shrink-0 text-accent" /> : null}
      </div>
    </button>
  );
}
