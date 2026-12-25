import { IconButton, type IconButtonProps } from "@/renderer/components/common/IconButton";

export function ThreadActionIconButton({ className, ...props }: IconButtonProps) {
  return (
    <IconButton
      {...props}
      tone={props.tone ?? "inherit"}
      className={`poracode-overlay-header__controls${className ? ` ${className}` : ""}`}
    />
  );
}
