import type { CSSProperties } from "react";
import { useLingui } from "@lingui/react/macro";
import type { ThemeMode } from "@/shared/contracts";
import type { AppThemePreset } from "@/renderer/theme/themePresets";
import { themeOptions, useLocalizedOptions } from "./settingsOptions";

function MiniAppPreview(props: { vars: CSSProperties }) {
  return (
    <div
      className="flex h-full w-full overflow-hidden"
      style={{ ...props.vars, background: "var(--content-background)" }}
    >
      <div
        className="flex w-[30%] shrink-0 flex-col gap-1.5 border-r p-2"
        style={{
          background: "var(--sidebar-panel-background)",
          borderColor: "var(--border)",
        }}
      >
        <div
          className="h-1.5 w-3/4 rounded-full opacity-75"
          style={{ background: "var(--muted)" }}
        />
        <div
          className="h-1.5 w-1/2 rounded-full opacity-45"
          style={{ background: "var(--muted)" }}
        />
        <div
          className="h-1.5 w-2/3 rounded-full opacity-45"
          style={{ background: "var(--muted)" }}
        />
      </div>
      <div className="flex min-w-0 flex-1 flex-col justify-between p-2">
        <div className="space-y-1.5">
          <div className="h-1.5 w-2/3 rounded-full" style={{ background: "var(--foreground)" }} />
          <div
            className="h-1.5 w-1/2 rounded-full opacity-60"
            style={{ background: "var(--muted)" }}
          />
        </div>
        <div
          className="flex items-center justify-between rounded px-1.5 py-1"
          style={{
            background: "var(--content-surface-fill)",
            border: "1px solid var(--border)",
          }}
        >
          <div
            className="h-1 w-1/2 rounded-full opacity-50"
            style={{ background: "var(--muted)" }}
          />
          <div className="size-2 rounded-full" style={{ background: "var(--accent)" }} />
        </div>
      </div>
    </div>
  );
}

export function AppearanceColorSchemeCards(props: {
  value: ThemeMode;
  preset: AppThemePreset;
  onChange: (mode: ThemeMode) => void;
}) {
  const { t } = useLingui();
  const lightVars = props.preset.light as CSSProperties;
  const darkVars = props.preset.dark as CSSProperties;
  const cards = useLocalizedOptions(themeOptions) as ReadonlyArray<{
    id: ThemeMode;
    label: string;
  }>;

  return (
    <div
      role="group"
      aria-label={t`Appearance mode`}
      className="grid grid-cols-3 gap-3 max-sm:grid-cols-1"
    >
      {cards.map((card) => {
        const selected = props.value === card.id;
        return (
          <button
            key={card.id}
            type="button"
            aria-pressed={selected}
            onClick={() => props.onChange(card.id)}
            className={`content-surface group flex flex-col gap-2 p-2.5 text-left transition-colors ${
              selected
                ? "border-accent ring-1 ring-accent"
                : "hover:border-[var(--hairline-strong)]"
            }`}
          >
            <div className="relative h-20 w-full overflow-hidden rounded-[6px] border border-[var(--hairline)]">
              {card.id === "system" ? (
                <>
                  <div className="absolute inset-0">
                    <MiniAppPreview vars={lightVars} />
                  </div>
                  <div
                    className="absolute inset-0"
                    style={{ clipPath: "inset(0 0 0 50%)" }}
                    aria-hidden="true"
                  >
                    <MiniAppPreview vars={darkVars} />
                  </div>
                  <div
                    className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-[var(--hairline-strong)]"
                    aria-hidden="true"
                  />
                </>
              ) : (
                <MiniAppPreview vars={card.id === "light" ? lightVars : darkVars} />
              )}
            </div>
            <span className="text-center text-xs font-medium text-foreground">{card.label}</span>
          </button>
        );
      })}
    </div>
  );
}
