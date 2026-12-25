import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { useLingui } from "@lingui/react/macro";

/**
 * Trailing copy control for a label/value row. It stays collapsed until its
 * row (a `group/row` ancestor) is hovered or the button takes keyboard focus.
 */
export function CopyValueButton({ value }: { value: string }) {
  const { t } = useLingui();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  return (
    <button
      type="button"
      aria-label={copied ? t`Copied` : t`Copy`}
      title={copied ? t`Copied` : t`Copy`}
      onClick={() => {
        const clipboard = navigator.clipboard;
        if (!clipboard?.writeText) return;
        void Promise.resolve(clipboard.writeText(value))
          .then(() => {
            setCopied(true);
            window.clearTimeout(timerRef.current);
            timerRef.current = window.setTimeout(() => setCopied(false), 1500);
          })
          .catch(() => {});
      }}
      className={`inline-flex h-5 shrink-0 items-center justify-center overflow-hidden rounded-3xl text-muted/70 transition-[width,opacity,margin,color,background-color] duration-150 hover:bg-[var(--row-hover)] hover:text-foreground focus-visible:ml-1 focus-visible:w-5 focus-visible:opacity-100 ${
        copied
          ? "ml-1 w-5 opacity-100 text-foreground"
          : "w-0 opacity-0 group-hover/row:ml-1 group-hover/row:w-5 group-hover/row:opacity-100"
      }`}
    >
      {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
    </button>
  );
}
