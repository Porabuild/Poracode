import { Button, type ButtonProps } from "./Button";

export type IconButtonSize = "xs" | "sm" | "md";
export type IconButtonTone = "subtle" | "muted" | "inherit";

const ICON_BUTTON_SIZE_CLASS: Record<IconButtonSize, string> = {
  xs: "size-5",
  sm: "size-6",
  md: "size-7",
};

const ICON_BUTTON_TONE_CLASS: Record<IconButtonTone, string> = {
  subtle: "text-muted/60 hover:text-foreground",
  muted: "text-muted hover:text-foreground",
  inherit: "",
};

/**
 * Shared class string for raw `<button>` or `<Dropdown.Trigger>` icon controls
 * that cannot use HeroUI `<Button>` (e.g. inline clear buttons inside `h-8`
 * search inputs that must not grow to 44px in compact layout).
 */
export function iconButtonClass(options?: {
  iconSize?: IconButtonSize;
  tone?: IconButtonTone;
  hoverWash?: boolean;
}) {
  const iconSize = options?.iconSize ?? "sm";
  const tone = options?.tone ?? "muted";
  const hoverWash = options?.hoverWash ?? true;
  const toneClass = ICON_BUTTON_TONE_CLASS[tone];
  const hoverClass = hoverWash ? " hover:bg-[var(--row-hover)]" : "";
  return `flex ${ICON_BUTTON_SIZE_CLASS[iconSize]} shrink-0 items-center justify-center rounded-3xl transition-colors${
    toneClass ? ` ${toneClass}` : ""
  }${hoverClass}`;
}

export type IconButtonProps = Omit<ButtonProps, "className" | "isIconOnly" | "size"> & {
  /** Square desktop footprint: `sm` (24px, default), `xs` (20px), or `md` (28px). */
  iconSize?: IconButtonSize;
  /** Default icon foreground tone. Use `"inherit"` when `className` sets color directly. */
  tone?: IconButtonTone;
  /** Enlarges the hit target to 44px (`size-11`) for compact touch layouts. */
  compact?: boolean;
  /** Applies the translucent `--row-hover` wash on ghost buttons (default `true`). */
  hoverWash?: boolean;
  className?: string;
};

/**
 * Shared ghost icon button matching Poracode's standard icon control geometry:
 * 6px radius (`rounded-3xl`), translucent `--row-hover` wash, and square
 * footprints (`sm` = 24px default, `xs` = 20px dense, `md` = 28px toolbar,
 * or 44px `size-11` when `compact` is set for touch layouts).
 */
export function IconButton({
  iconSize = "sm",
  tone = "subtle",
  compact = false,
  hoverWash = true,
  variant = "ghost",
  className,
  ...props
}: IconButtonProps) {
  const toneClass = ICON_BUTTON_TONE_CLASS[tone];
  const hoverClass =
    variant === "ghost"
      ? hoverWash
        ? " [--button-bg-hover:var(--row-hover)]"
        : " [--button-bg-hover:transparent] [--button-bg-pressed:transparent]"
      : "";
  return (
    <Button
      {...props}
      isIconOnly
      size="sm"
      variant={variant}
      className={`min-h-0 min-w-0 shrink-0 rounded-3xl p-0 ${
        compact ? "size-11" : ICON_BUTTON_SIZE_CLASS[iconSize]
      }${hoverClass}${toneClass ? ` ${toneClass}` : ""}${className ? ` ${className}` : ""}`}
    />
  );
}
