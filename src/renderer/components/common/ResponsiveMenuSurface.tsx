import { useEffect, useRef, type ComponentProps, type ReactNode } from "react";
import { Popover, useMediaQuery } from "@heroui/react";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { isRemoteSession } from "@/renderer/bridge";
import { isChatSidebarSurface } from "@/renderer/clientSurface";
import { BottomSheet } from "./BottomSheet";

/** The placement union HeroUI's popover accepts, derived from the component. */
type Placement = ComponentProps<typeof Popover.Content>["placement"];

const DESKTOP_POINTER_QUERY = "(min-width: 768px) and (hover: hover) and (pointer: fine)";

function useCompactMenuSurface(): boolean {
  const compact = useCompactLayout();
  const desktopPointer = useMediaQuery(DESKTOP_POINTER_QUERY);
  return !isChatSidebarSurface() && (compact || (isRemoteSession() && !desktopPointer));
}

/**
 * A composer/menu popover with a bottom-drawer presentation for coarse input.
 * Popovers anchored to a tiny toolbar trigger are cramped and fiddly to tap
 * on a phone; a full-width bottom sheet gives roomy targets and matches the rest
 * of the mobile shell.
 *
 * The sheet reuses the canonical renderer's `.m-sheet*` styles.
 *
 * The menu owns its own open state (so it keeps working identically on desktop);
 * it must wire its trigger button to call `onOpenChange(true)` on press when
 * {@link useResponsiveMenu} reports `mobile`, since the sheet path doesn't use
 * HeroUI's `Popover.Trigger` press handling.
 */
export function ResponsiveMenuSurface(props: {
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean, reason?: "escape") => void;
  /** HeroUI buttons already consume DialogTrigger context, including through a tooltip.
   * Plain/custom triggers still need the Pressable supplied by Popover.Trigger. */
  readonly buttonTrigger?: boolean;
  /** Give a single-level picker first refusal before ListBox consumes Escape. */
  readonly dismissOnEscape?: boolean;
  /** The control anchoring the desktop popover or opening the sheet. */
  readonly trigger: ReactNode;
  /** Menu body, rendered inside the popover dialog or the drawer. */
  readonly children: ReactNode | ((state: { readonly expanded: boolean }) => ReactNode);
  /** Accessible name + heading for the drawer (mobile only). */
  readonly label: string;
  /** Desktop popover placement. */
  readonly placement?: Placement;
  /** Desktop `Popover.Content` className. */
  readonly contentClassName?: string;
  /** Desktop `Popover.Content` max height in pixels (forwarded to React Aria). */
  readonly maxHeight?: number;
  /** Desktop `Popover.Dialog` className. */
  readonly dialogClassName?: string;
  /** Additional class for the compact bottom sheet. */
  readonly sheetClassName?: string;
  /** Open the compact bottom sheet at full screen height by default. */
  readonly fullScreen?: boolean;
  /** Let a menu with its own content header keep one shared header on compact surfaces. */
  readonly hideSheetHeader?: boolean;
  /** Applied to `Popover.Trigger` (desktop) / the trigger wrapper (mobile). */
  readonly triggerClassName?: string;
}) {
  const mobile = useCompactMenuSurface();
  const anchor = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLElement>(null);
  const tabbed = useRef(false);
  const { isOpen, dismissOnEscape, onOpenChange } = props;
  useEffect(() => {
    if (mobile || !isOpen || !dismissOnEscape) {
      tabbed.current = false;
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (!(event.target instanceof Node) || !dialog.current?.contains(event.target)) return;
      if (event.key === "Tab") tabbed.current = true;
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      // Arrow navigation opens row help. Allow its first Escape, but after
      // Tab the document tooltip listener mustn't swallow picker dismissal.
      if (!tabbed.current && dialog.current.querySelector("[data-row-tooltip][aria-describedby]"))
        return;
      event.preventDefault();
      event.stopPropagation();
      onOpenChange(false, "escape");
      // React Aria marks the surrounding page inert until teardown.
      // Avoid stealing focus from a picker reopened before the next frame.
      requestAnimationFrame(() => {
        if (!dialog.current && document.activeElement === document.body)
          anchor.current?.querySelector("button")?.focus({ preventScroll: true });
      });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [mobile, isOpen, dismissOnEscape, onOpenChange]);
  const desktopBody =
    typeof props.children === "function" ? props.children({ expanded: false }) : props.children;

  if (!mobile) {
    // Sidebar menus keep desktop interactions even when a caller's preferred
    // width is wider than the viewport (for example the model picker's w-96).
    const contentClassName = [
      props.contentClassName,
      isChatSidebarSurface() ? "max-w-[calc(100vw-2rem)]" : undefined,
    ]
      .filter(Boolean)
      .join(" ");
    return (
      <Popover isOpen={props.isOpen} onOpenChange={props.onOpenChange}>
        {props.buttonTrigger ? (
          <div ref={anchor} className={`popover__trigger ${props.triggerClassName ?? ""}`}>
            {props.trigger}
          </div>
        ) : (
          <Popover.Trigger
            {...(props.triggerClassName ? { className: props.triggerClassName } : {})}
          >
            {props.trigger}
          </Popover.Trigger>
        )}
        {props.isOpen ? (
          <Popover.Content
            placement={props.placement ?? "top start"}
            {...(props.maxHeight !== undefined ? { maxHeight: props.maxHeight } : {})}
            {...(contentClassName ? { className: contentClassName } : {})}
          >
            <Popover.Dialog
              ref={dialog}
              aria-label={props.label}
              {...(props.dialogClassName ? { className: props.dialogClassName } : {})}
            >
              {desktopBody}
            </Popover.Dialog>
          </Popover.Content>
        ) : null}
      </Popover>
    );
  }

  return (
    <>
      {props.triggerClassName ? (
        <div className={props.triggerClassName}>{props.trigger}</div>
      ) : (
        props.trigger
      )}
      <BottomSheet
        isOpen={props.isOpen}
        label={props.label}
        {...(props.fullScreen ? { fullScreen: true } : {})}
        {...(props.sheetClassName ? { sheetClassName: props.sheetClassName } : {})}
        onClose={() => props.onOpenChange(false)}
      >
        {({ expanded }) => (
          <>
            {!props.hideSheetHeader ? (
              <div className="m-sheet-head">
                <span className="truncate">{props.label}</span>
              </div>
            ) : null}
            <div className="flex min-h-0 flex-1 flex-col">
              {typeof props.children === "function" ? props.children({ expanded }) : props.children}
            </div>
          </>
        )}
      </BottomSheet>
    </>
  );
}

/**
 * Whether composer menus should render as a compact drawer instead of a popover,
 * and whether desktop submenus must open above/below their row (`stackSubmenus`)
 * because the surface is too narrow to fit a side-by-side flyout.
 */
export function useResponsiveMenu(): {
  readonly mobile: boolean;
  readonly stackSubmenus: boolean;
} {
  const mobile = useCompactMenuSurface();
  return { mobile, stackSubmenus: !mobile && isChatSidebarSurface() };
}
