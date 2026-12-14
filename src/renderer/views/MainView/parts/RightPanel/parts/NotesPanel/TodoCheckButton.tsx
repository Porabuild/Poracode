import { Check } from "lucide-react";
import { useLingui } from "@lingui/react/macro";

/** The to-do done checkbox shared by the Notes panel rows and the rail Notes card. */
export function TodoCheckButton(props: {
  done: boolean;
  onToggle: () => void;
  ariaDescribedBy?: string | undefined;
}) {
  const { done, onToggle, ariaDescribedBy } = props;
  const { t } = useLingui();
  const label = done ? t`Mark as not done` : t`Mark as done`;
  return (
    <button
      type="button"
      className="lc-notes-todo-toggle flex size-3.5 shrink-0 items-center justify-center rounded"
      aria-label={label}
      {...(ariaDescribedBy ? { "aria-describedby": ariaDescribedBy } : {})}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={onToggle}
    >
      <span
        className={`lc-notes-todo-check flex size-3.5 items-center justify-center rounded border ${
          done
            ? "border-foreground bg-foreground text-background"
            : "border-[color:var(--border)] text-transparent hover:border-foreground"
        }`}
      >
        <Check className="size-2.5" aria-hidden="true" />
      </span>
    </button>
  );
}
