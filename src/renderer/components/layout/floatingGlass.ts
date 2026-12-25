/**
 * Shared frosted floating-glass material for controls floating over app content.
 *
 * The marker classes resolve platform-specific tint, blur, edge, and shadow
 * treatment in styles.css. Keep shape and placement classes on each consumer so
 * pills and circular scroll buttons can share one material without sharing
 * geometry.
 */
export const floatingGlassSurfaceClass =
  "poracode-floating-chrome border border-[var(--hairline-soft)] bg-[var(--floating-chrome-surface)] shadow-lg backdrop-blur-xl";

/** Vertical rule between groups of controls in a floating-glass bar. */
export const floatingGlassDividerClass = "mx-0.5 h-4 w-px shrink-0 bg-[var(--hairline-strong)]";

/**
 * Shared borderless frosted popover / hover card surface matching HeroUI's
 * `.popover`, `.dropdown__popover`, and `.tooltip` (high-opacity `--overlay`,
 * unified 8px radius, `--overlay-shadow`). Prefer `<PopoverSurface>` for new
 * popovers and hover cards.
 */
export const floatingPopoverSurfaceClass = "poracode-popover-surface";

/**
 * Composer bubbles (docks, changes): a quieter edge at rest that only firms up
 * on hover, so a row of pills does not read as a row of outlined buttons.
 */
export const floatingGlassBubbleClass = "poracode-floating-chrome--bubble";

/**
 * Elevated bubble treatment for a single persistent control floating over a
 * dense page (rather than a quiet cluster of composer bubbles). It keeps the
 * same frosted material and geometry, but firms up the edge and ambient shadow.
 */
export const floatingGlassBubbleElevatedClass = "poracode-floating-chrome--bubble-elevated";

/**
 * Elevated floating-glass chrome for in-app toast notifications: translucent
 * dark composer glass at rest and translucent light surface glass in light mode.
 */
export const floatingGlassToastClass = "poracode-floating-chrome poracode-floating-chrome--toast";

/**
 * The composer-bubble base. Any new small control floating over content (a
 * pill, selector, or icon button) starts from one of these two shapes and adds
 * only its own padding, color, and placement, so every bubble shares the
 * material, height, type, and hover behavior.
 *
 * Pill: 28px, content-sized, icon + label. Add horizontal padding (`px-2.5`).
 */
export const floatingBubblePillClass = `${floatingGlassSurfaceClass} ${floatingGlassBubbleClass} flex h-7 min-h-7 items-center gap-1.5 rounded-full text-xs font-medium transition-colors`;

/** Icon: 28px circle for a single glyph. Add a `text-*` tone if it needs one. */
export const floatingBubbleIconClass = `${floatingGlassSurfaceClass} ${floatingGlassBubbleClass} size-7 min-h-0 min-w-0 rounded-full p-0`;
