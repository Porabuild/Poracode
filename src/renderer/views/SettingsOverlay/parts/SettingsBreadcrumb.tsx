import type { ReactNode } from "react";
import { Button } from "@heroui/react";
import { ArrowLeft } from "lucide-react";

/** Trigger of the current crumb when it opens a switcher between sibling pages. */
export const SETTINGS_BREADCRUMB_SWITCH_CLASS =
  "h-7 min-h-7 min-w-0 max-w-full gap-1.5 px-2 text-xs font-medium text-foreground [html[data-compact-layout]_&]:min-h-9";

/** Current crumb when there is no sibling page to switch to. */
export const SETTINGS_BREADCRUMB_CURRENT_CLASS =
  "inline-flex min-w-0 items-center gap-1.5 px-1 text-xs font-medium text-foreground";

export function SettingsBreadcrumbSeparator() {
  return (
    <span className="shrink-0 text-muted/45" aria-hidden="true">
      /
    </span>
  );
}

/** `← Parent / …` above a settings sub-page. `children` are the crumbs after the parent. */
export function SettingsBreadcrumb(props: {
  ariaLabel: string;
  parentLabel: ReactNode;
  /** Omit to hide the parent crumb, e.g. where the layout has its own back control. */
  onBack?: (() => void) | undefined;
  children: ReactNode;
}) {
  return (
    <nav
      aria-label={props.ariaLabel}
      className="mb-4 flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted"
    >
      {props.onBack ? (
        <>
          <Button
            size="sm"
            variant="ghost"
            className="-ml-2 h-7 min-h-7 shrink-0 gap-1.5 px-2 text-xs text-muted hover:text-foreground"
            onPress={props.onBack}
          >
            <ArrowLeft className="size-3.5 shrink-0" />
            {props.parentLabel}
          </Button>
          <SettingsBreadcrumbSeparator />
        </>
      ) : null}
      {props.children}
    </nav>
  );
}
