import { forwardRef, type ComponentProps } from "react";
import { Search } from "lucide-react";
import { useResponsiveMenu } from "@/renderer/components/common/ResponsiveMenuSurface";

/** The plain search field at the top of a repository menu. */
export const PickerSearch = forwardRef<
  HTMLInputElement,
  Omit<ComponentProps<"input">, "className" | "onChange"> & {
    label: string;
    onValueChange: (value: string) => void;
  }
>(function PickerSearch({ label, onValueChange, ...input }, ref) {
  const { mobile } = useResponsiveMenu();
  return (
    <label
      className={`flex shrink-0 items-center gap-2 rounded-xl bg-[color-mix(in_oklab,var(--foreground)_6%,transparent)] px-2.5 ${mobile ? "h-10" : "h-8"}`}
    >
      <Search className="size-3.5 shrink-0 text-muted" aria-hidden />
      <input
        {...input}
        ref={ref}
        aria-label={label}
        placeholder={label}
        autoComplete="off"
        spellCheck={false}
        className={`min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted ${mobile ? "text-base" : "text-sm"}`}
        onChange={(event) => onValueChange(event.target.value)}
      />
    </label>
  );
});
