import { ChevronDown } from "lucide-react";
import { useLingui } from "@lingui/react/macro";

export function ThreadComposerCollapseToggle({
  collapsed,
  onToggle,
}: {
  collapsed: boolean;
  onToggle: () => void;
}) {
  const { t } = useLingui();
  return (
    <div className="poracode-thread-composer-toggle-host relative z-10 flex h-0 justify-center">
      <button
        type="button"
        aria-label={collapsed ? t`Show composer` : t`Collapse composer`}
        className="absolute -top-[9px] flex items-center rounded-full border border-[var(--border)] bg-[var(--background)] px-2 py-0 text-muted transition-colors hover:text-foreground"
        onClick={onToggle}
      >
        <ChevronDown
          className={`size-3.5 transition-transform duration-150 ${collapsed ? "rotate-180" : ""}`}
        />
      </button>
    </div>
  );
}
