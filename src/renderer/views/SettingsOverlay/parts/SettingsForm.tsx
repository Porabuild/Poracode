import type { ReactNode } from "react";

export function SettingsPage(props: {
  title: string;
  /** Optional subtitle rendered under the title. */
  description?: ReactNode;
  /** Optional controls rendered to the right of the title (e.g. an env toggle). */
  actions?: ReactNode;
  /**
   * Class for the body wrapper. Defaults to `space-y-4` (the standard row gap).
   * Pass `""` to opt out when the body has bespoke spacing (e.g. About, Archived).
   * Always use the destructuring default — switching to a truthy fallback would
   * silently override the explicit `""` opt-out.
   */
  bodyClassName?: string;
  children: ReactNode;
}) {
  const { title, description, actions, bodyClassName = "space-y-4", children } = props;
  return (
    <div className="settings-page mx-auto min-h-full max-w-[720px]">
      <div
        className={`settings-page__header flex items-center justify-between gap-4 ${description ? "mb-2" : "mb-6"}`}
      >
        <h1 className="settings-page__title min-w-0 text-lg break-words font-semibold text-foreground">
          {title}
        </h1>
        {actions ? <div className="settings-page__actions shrink-0">{actions}</div> : null}
      </div>
      {description ? (
        <p className="settings-page__description mb-6 text-xs text-muted">{description}</p>
      ) : null}
      <div className={`settings-page__content ${bodyClassName}`}>{children}</div>
    </div>
  );
}

/**
 * Separates client-owned ("This device") settings from host/environment-owned
 * settings on pages that carry both. The client section stays stable at the
 * top while the host section below follows the bottom environment selector.
 */
export function SettingsScopeSection(props: {
  title: string;
  description?: ReactNode;
  /** Optional pill showing which host/environment this section applies to. */
  badge?: string;
  /** Render a subtle top hairline divider separating this section from the previous one. */
  divided?: boolean;
  children: ReactNode;
}) {
  const { title, description, badge, divided = false, children } = props;
  return (
    <section
      className={`settings-scope-section space-y-4 ${divided ? "border-t border-[var(--hairline)] pt-5" : ""}`}
    >
      <div className="space-y-0.5">
        <div className="flex items-center gap-2">
          <h2 className="text-[11px] font-semibold uppercase tracking-wide text-muted">{title}</h2>
          {badge ? (
            <span className="rounded-full bg-[var(--surface-hover)] px-2 py-0.5 text-[11px] font-medium text-foreground/80">
              {badge}
            </span>
          ) : null}
        </div>
        {description ? <p className="text-xs text-muted">{description}</p> : null}
      </div>
      <div className="space-y-4">{children}</div>
    </section>
  );
}

export function SettingRow(props: {
  title: string;
  description: ReactNode;
  children: ReactNode;
  className?: string;
  /**
   * Marks this row as a search target. When set, the row carries
   * `data-settings-anchor` so the settings search can scroll to / highlight it.
   * `scroll-mt-4` clears the scroller's top padding (there is no sticky header).
   * Must match the corresponding `anchor` in {@link ./settingsSearchIndex}.
   */
  anchorId?: string;
}) {
  // Stable settings-row classes let the canonical layout reflow on narrow viewports.
  return (
    <div
      {...(props.anchorId ? { id: props.anchorId, "data-settings-anchor": props.anchorId } : {})}
      className={`settings-row flex items-center justify-between gap-4 ${props.anchorId ? "scroll-mt-4" : ""} ${props.className ?? ""}`}
    >
      <div className="settings-row__text min-w-0">
        <p className="settings-row__title text-sm font-medium text-foreground">{props.title}</p>
        <p className="settings-row__description text-xs text-muted">{props.description}</p>
      </div>
      {props.children}
    </div>
  );
}
