import { Button, type ButtonProps } from "@heroui/react";

export function ThreadActionIconButton({ className, ...props }: ButtonProps) {
  return (
    <Button
      {...props}
      isIconOnly
      size="sm"
      variant="ghost"
      className={`poracode-overlay-header__controls size-6 min-w-0 shrink-0 rounded-3xl p-0 [--button-bg-hover:var(--row-hover)] hover:bg-[var(--row-hover)] ${className ?? ""}`}
    />
  );
}
