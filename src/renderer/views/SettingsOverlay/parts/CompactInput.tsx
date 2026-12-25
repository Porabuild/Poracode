import type { Ref } from "react";
import { Input } from "@/renderer/components/common/Input";

export const COMPACT_INPUT_CLASS =
  "w-full !rounded-xl form-field px-2.5 text-sm text-foreground shadow-none outline-none transition-colors placeholder:text-field-placeholder";

/** Compact bare input used across the remote-environment forms. */
export function CompactInput({
  inputRef,
  ...props
}: {
  readonly value: string;
  readonly placeholder: string;
  readonly ariaLabel: string;
  readonly onChange: (value: string) => void;
  readonly inputMode?: "url" | "text";
  readonly inputRef?: Ref<HTMLInputElement>;
  readonly onEnter?: () => void;
  readonly onEscape?: () => void;
}) {
  return (
    <Input
      size="sm"
      variant="secondary"
      className={COMPACT_INPUT_CLASS}
      value={props.value}
      aria-label={props.ariaLabel}
      placeholder={props.placeholder}
      inputMode={props.inputMode ?? "text"}
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      ref={inputRef}
      // Settings captures Escape before React does; this field cancels its own form.
      {...(props.onEscape ? { "data-overlay-escape-owner": "" } : {})}
      onChange={(event) => props.onChange(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter" && props.onEnter) {
          event.preventDefault();
          props.onEnter();
        } else if (event.key === "Escape" && props.onEscape) {
          event.preventDefault();
          event.stopPropagation();
          props.onEscape();
        }
      }}
    />
  );
}
