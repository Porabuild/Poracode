import type { ReactNode } from "react";
import { ContentSurface } from "@/renderer/components/common/ContentSurface";

/**
 * Unified content width across all Settings pages. Matches the 920px reading
 * rhythm of the main thread surface while giving form rows, pickers, and
 * tables room to breathe on desktop screens.
 */
export const SETTINGS_PAGE_MAX_WIDTH_CLASS = "max-w-[920px]";

export function SettingsPage(props: {
  title: string;
  /** Optional subtitle rendered under the title. */
  description?: ReactNode;
  /** Optional controls rendered to the right of the title (e.g. an env toggle). */
  actions?: ReactNode;
  /**
   * Class for the body wrapper. Defaults to a flex column driven by
   * `--settings-section-gap` (so UI density scales section spacing cleanly).
   * Pass `""` to opt out when the body has bespoke spacing (e.g. About, Archived).
   * Always use the destructuring default — switching to a truthy fallback would
   * silently override the explicit `""` opt-out.
   */
  bodyClassName?: string;
  children: ReactNode;
}) {
  const {
    title,
    description,
    actions,
    bodyClassName = "flex flex-col gap-[var(--settings-section-gap,1.25rem)]",
    children,
  } = props;
  return (
    <div className={`settings-page mx-auto min-h-full ${SETTINGS_PAGE_MAX_WIDTH_CLASS}`}>
      <div
        className={`settings-page__header flex items-center justify-between gap-4 ${description ? "mb-1.5" : "mb-6"}`}
      >
        <h1 className="settings-page__title min-w-0 text-lg break-words font-semibold text-foreground">
          {title}
        </h1>
        {actions ? <div className="settings-page__actions shrink-0">{actions}</div> : null}
      </div>
      {description ? (
        <p className="settings-page__description mb-5 text-xs text-muted">{description}</p>
      ) : null}
      <div className={`settings-page__content ${bodyClassName}`}>{children}</div>
    </div>
  );
}

/**
 * Standard labeled section within a Settings page. Uses consistent eyebrow
 * typography, optional right-aligned actions/badge, and tight vertical rhythm.
 */
export function SettingsSection(props: {
  title: string;
  description?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  anchorId?: string;
}) {
  const { title, description, badge, actions, children, className = "", anchorId } = props;
  return (
    <section
      {...(anchorId ? { id: anchorId, "data-settings-anchor": anchorId } : {})}
      className={`settings-section space-y-2 ${anchorId ? "scroll-mt-4" : ""} ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2">
            <h2 className="text-[11px] font-semibold uppercase tracking-wide text-muted">
              {title}
            </h2>
            {badge}
          </div>
          {description ? <p className="text-xs text-muted">{description}</p> : null}
        </div>
        {actions ? <div className="flex shrink-0 items-center gap-1.5">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

/**
 * Soft hairline grouped surface for sibling SettingRows or list items.
 * Direct SettingRow children automatically receive consistent inner padding
 * via `.settings-group` styling in `styles.css`.
 */
export function SettingsGroup(props: {
  children: ReactNode;
  className?: string;
  anchorId?: string;
}) {
  return (
    <ContentSurface
      variant="group"
      {...(props.anchorId ? { id: props.anchorId, "data-settings-anchor": props.anchorId } : {})}
      className={`settings-group overflow-hidden empty:hidden ${props.anchorId ? "scroll-mt-4" : ""} ${props.className ?? ""}`}
    >
      {props.children}
    </ContentSurface>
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
      className={`settings-scope-section space-y-3 ${divided ? "border-t border-[var(--hairline)] pt-5" : ""}`}
    >
      <div className="space-y-0.5 px-0.5">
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
  description?: ReactNode;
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
        {props.description ? (
          <p className="settings-row__description mt-0.5 text-xs text-muted">{props.description}</p>
        ) : null}
      </div>
      {props.children}
    </div>
  );
}
