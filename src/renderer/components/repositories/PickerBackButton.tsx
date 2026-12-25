import { ChevronLeft } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { useResponsiveMenu } from "@/renderer/components/common/ResponsiveMenuSurface";

/** Names the open list and returns to the repositories. */
export function PickerBackButton(props: { title: string; onBack: () => void }) {
  const { t } = useLingui();
  const { mobile } = useResponsiveMenu();
  const { title } = props;
  return (
    <button
      type="button"
      aria-label={t`Back from ${title}`}
      className={`flex min-w-0 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl px-1.5 text-left text-sm font-medium text-foreground outline-none transition-colors hover:bg-[var(--row-hover)] focus-visible:focus-ring ${mobile ? "h-11" : "h-8"}`}
      onClick={props.onBack}
    >
      <ChevronLeft className="size-4 shrink-0 text-muted" aria-hidden />
      <span className="min-w-0 truncate">{title}</span>
    </button>
  );
}
