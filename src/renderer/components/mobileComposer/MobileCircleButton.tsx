import type { ButtonProps } from "@heroui/react";
import { Button } from "@heroui/react";

export type MobileCircleButtonProps = Omit<ButtonProps, "className" | "isIconOnly"> & {
  className?: string;
  surface?: "floating" | "header";
};

/** Shared glass circle used by compact PWA floating and header actions. */
export function MobileCircleButton({
  className = "",
  surface = "floating",
  variant = "ghost",
  ...props
}: MobileCircleButtonProps) {
  return (
    <Button
      {...props}
      isIconOnly
      variant={variant}
      data-surface={surface}
      className={`m-home-compose-action poracode-overlay-header__controls ${className}`}
    />
  );
}
