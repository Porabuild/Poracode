import type { CSSProperties } from "react";
import { isWindows } from "@/renderer/bridge";
import { hasMacWindowChrome, hasNativeWindowChrome, hasRightWindowChrome } from "./windowChrome";

/**
 * Shared left-sidebar chrome: main app thread list, overflow/git/settings/file-editor panels.
 * One place to tweak column padding, scroll gutter, and footer dividers.
 */

/**
 * macOS (hiddenInset) window controls sit in the top-left. Reserve enough width + gap so the
 * sidebar wordmark and actions are not tight against the traffic lights.
 */
export const macosTrafficLightGutterClass = "w-[68px] shrink-0" as const;

/**
 * Opt-in class for content elements that sit at the top-left of the main area when the sidebar
 * is collapsed on macOS — the matching CSS rule (gated by `[data-mac-collapsed]` on
 * `.poracode-shell`) adds 28px of left padding so they clear the traffic-light controls. The
 * gate is pure CSS, so descendants don't subscribe to sidebar state.
 */
export const macosTrafficLightPadClass = "poracode-mac-traffic-light-pad" as const;

/**
 * Opt-in class for generic top-right content headers (active group header,
 * placeholder close strip, draft pane, etc.) that need to clear right-side
 * titleBarOverlay window controls on Windows/Linux when the main shell owns them.
 */
export const rightWindowControlsPadClass = "poracode-right-window-controls-pad" as const;

/**
 * Native titlebar strip height (or web fallback): keeps `36px` fallback on
 * Windows/Linux Electron (matching `DEFAULT_WINDOW_CHROME_HEIGHT`) and `32px`
 * on macOS and browser clients.
 */
export function nativeTitlebarHeight(): string | number {
  if (!hasNativeWindowChrome()) {
    return 32;
  }
  return hasRightWindowChrome()
    ? "env(titlebar-area-height, 36px)"
    : "env(titlebar-area-height, 32px)";
}

/**
 * Inline styles for full-width overlay title rows: titlebar height plus right inset on
 * Windows/Linux (titleBarOverlay controls) so header actions stay clear of window buttons.
 */
export function overlayHeaderStyle(): CSSProperties {
  const height = nativeTitlebarHeight();
  if (!hasNativeWindowChrome() || hasMacWindowChrome()) {
    return { height };
  }
  return {
    height,
    paddingRight: isWindows()
      ? "max(calc(1rem + 4px), calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw) + 4px))"
      : "max(1rem, calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw)))",
  };
}

/** Shared header bar for right/bottom dock panels (project name + tab/close icons). */
export const panelHeaderRowClass = "@container flex h-8 shrink-0 items-center gap-1.5 px-2.5";

/** Reset Tooltip.Trigger styling so it tracks an inline span tightly (used for project labels). */
export const panelHeaderTooltipTriggerResetClass =
  "min-w-0 shrink-0 justify-start rounded border-0 bg-transparent p-0 shadow-none outline-none";

const panelIconButtonBaseClass =
  "flex size-[22px] shrink-0 items-center justify-center rounded-3xl text-muted transition-[color,background-color,transform] duration-150 hover:text-foreground active:scale-[0.94] motion-reduce:active:scale-100";

/** Icon button in panel headers (tab toggles, close, expand). */
export const panelHeaderIconButtonClass = `${panelIconButtonBaseClass} hover:bg-[var(--row-hover)]`;

/**
 * The same icon button floating over content (such as terminal output): an
 * opaque raised fill and an opaque hover tint keep it legible over whatever
 * scrolls beneath it. The caller positions it.
 */
export const panelFloatingIconButtonClass = `${panelIconButtonBaseClass} bg-[var(--content-surface-fill)] shadow-sm hover:bg-[color-mix(in_oklab,var(--foreground)_10%,var(--content-surface-fill))]`;

/** Tab-style icon button: neutral active pill when active (unless painted by a sliding indicator), muted+hover otherwise. */
export function panelHeaderTabIconButtonClass(
  active: boolean,
  secondary = false,
  suppressActiveBg = false,
) {
  return `flex size-[22px] shrink-0 items-center justify-center rounded-3xl transition-[color,background-color,transform] duration-150 active:scale-[0.94] motion-reduce:active:scale-100 ${
    active
      ? suppressActiveBg
        ? "text-foreground"
        : "bg-[var(--row-active)] text-foreground"
      : secondary
        ? "bg-[var(--row-hover)] text-foreground/85 hover:text-foreground"
        : "text-muted hover:bg-[var(--row-hover)] hover:text-foreground"
  }`;
}

/** Column shell (inset `px-2`); pair with `overlaySidebarSurfaceClass` for overlay/panel UIs. */
export const sidebarColumnLayoutClass = "flex h-full min-h-0 min-w-0 flex-col gap-3 px-2 pb-0 pt-0";

/**
 * Primary surface for overlay and docked tool panels (matches main content / thread area).
 * The `poracode-overlay-surface` marker lets the translucent-sidebar CSS turn this
 * transparent when it sits inside the sidebar column, so overlay sidebars get the same
 * glass treatment as the main app sidebar (see styles.css).
 */
export const overlaySidebarSurfaceClass = "poracode-overlay-surface bg-[var(--content-background)]";

/** File editor, git, settings overlays, etc.: layout + background. */
export const overlaySidebarColumnClass = `${sidebarColumnLayoutClass} ${overlaySidebarSurfaceClass}`;

/**
 * Right-docked git tool: same as {@link overlaySidebarColumnClass} but `px-0` on the column so
 * horizontal inset comes from row padding only (`useGitReviewRowPadX`), not column + row.
 */
export const gitPanelSidebarColumnClass = `flex h-full min-h-0 min-w-0 flex-col gap-0 ${overlaySidebarSurfaceClass} px-0 pb-0 pt-0`;

/**
 * Git review sidebar (used by both right-docked panel and full-page overlay).
 * `gap-0` because each section provides its own `border-t` + `py-2` rhythm.
 * `panel` keeps the column at `px-0` so file-row borders run edge-to-edge;
 * `overlay` uses `px-2` so traffic-light/header chrome stays clear.
 */
export function gitReviewColumnClass(mode: "panel" | "overlay") {
  return `flex h-full min-h-0 min-w-0 flex-col gap-0 ${overlaySidebarSurfaceClass} ${
    mode === "panel" ? "px-0" : "px-2"
  } pb-0 pt-0`;
}

/**
 * Main scroll/split region: horizontal inset is on the column; scroll handles scrollbar margin.
 * Matches the primary app `Sidebar` scroll area (incl. non-Windows `pr-2` / `-mr-2` gutter).
 */
export function sidebarBodyScrollClass(options?: {
  scrollbarInside?: boolean;
  overflowX?: "hidden" | "auto";
}) {
  return [
    "min-h-0 min-w-0 flex-1 overflow-y-auto",
    options?.overflowX === "auto" ? "overflow-x-auto" : "overflow-x-hidden",
    "px-0",
    options?.scrollbarInside ? "" : "-mr-2",
    "[scrollbar-gutter:stable]",
    !isWindows() ? "pr-2" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Git review file list: same scroll behavior plus vertical spacing between staged/changes groups.
 * Overlay mode already insets the column by `px-2`, so it pulls the scrollbar into that gutter
 * (`-mr-2`) like every other left sidebar; panel mode uses a `px-0` column and keeps it inside.
 * @see {sidebarBodyScrollClass}
 */
export function gitReviewSidebarListScrollClass(mode: "panel" | "overlay" = "panel") {
  return `${sidebarBodyScrollClass({ scrollbarInside: mode === "panel" })} space-y-2`;
}

/**
 * Pinned top-of-sidebar control stack (filters, search fields, project/machine pickers)
 * sitting above a `sidebarBodyScrollClass()` list inside a `px-2` column.
 */
export const sidebarControlStackClass = "shrink-0 space-y-1 pb-1.5";

/**
 * Sticky/variable footers: Return to app, Hide sidebar, etc. Border spans column inset only.
 * @see {sidebarColumnLayoutClass}
 */
export const sidebarFooterNavClass =
  "shrink-0 space-y-1 border-t border-[var(--hairline)] pt-2 pb-2";

/**
 * Collapsed overlay icon rail: matches the main `CollapsedSidebarRail` top inset
 * (macOS keeps the titlebar spacer above; Windows/Linux start at y = 0).
 */
export function sidebarIconRailClass() {
  return `absolute inset-0 z-10 flex h-full min-h-0 flex-col items-start gap-3 pl-2 pb-0 ${
    hasMacWindowChrome() ? "pt-0" : "pt-2"
  }`;
}

/**
 * Collapsed icon rail: bottom block (pr keeps icons off the right edge in the narrow column).
 * @see {sidebarColumnLayoutClass}
 */
export const sidebarIconRailFooterClass =
  "space-y-1 border-t border-[var(--hairline)] pt-2 pb-2 pr-2";

/** Shared collapsible group heading used by the main sidebar and review lists. */
export const sidebarGroupHeaderRowClass = "group flex w-full items-center gap-1 rounded px-2";
export const sidebarGroupHeaderButtonClass =
  "flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-medium text-muted";
