import { Button, TextField } from "@heroui/react";
import { Search, X } from "lucide-react";
import { Input } from "@/renderer/components/common/Input";

/** Shared search input with leading magnifier, Escape-to-clear, and accessible clear button. */
export function ActionsSearchInput(props: {
  value: string;
  onChange: (value: string) => void;
  ariaLabel: string;
  placeholder: string;
  clearLabel: string;
  compact?: boolean;
  className?: string;
}) {
  const { value, onChange, ariaLabel, placeholder, clearLabel, compact = false, className } = props;
  return (
    <div className={`relative ${className ?? ""}`}>
      <Search
        aria-hidden
        className={`pointer-events-none absolute top-1/2 z-10 size-3.5 -translate-y-1/2 text-muted ${
          compact ? "left-3" : "left-2.5"
        }`}
      />
      <TextField aria-label={ariaLabel} value={value} onChange={onChange}>
        <Input
          className={
            compact
              ? `h-10 pl-9 text-sm ${value ? "pr-9" : ""}`
              : `h-8 pl-8 text-xs ${value ? "pr-7" : ""}`
          }
          placeholder={placeholder}
          onKeyDown={(event) => {
            if (event.key === "Escape" && value) {
              event.stopPropagation();
              onChange("");
            }
          }}
        />
      </TextField>
      {value ? (
        <Button
          isIconOnly
          size="sm"
          variant="ghost"
          aria-label={clearLabel}
          onPress={() => onChange("")}
          className={`absolute top-1/2 z-10 -translate-y-1/2 min-w-0 rounded-full text-muted hover:text-foreground ${
            compact ? "right-1.5 size-7" : "right-1.5 size-5"
          }`}
        >
          <X className={compact ? "size-3.5" : "size-3"} aria-hidden />
        </Button>
      ) : null}
    </div>
  );
}
