import { useState, type ReactNode } from "react";
import { Tooltip } from "@heroui/react";
import { Info } from "lucide-react";
import { Button } from "./Button";

/** Info icon that keeps a secondary explanation out of the layout until hovered or pressed. */
export function InfoTooltip({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Tooltip delay={250} isOpen={open} onOpenChange={setOpen} shouldCloseOnPress={false}>
      <Button
        isIconOnly
        size="sm"
        variant="ghost"
        aria-label={label}
        aria-expanded={open}
        className="size-6 min-h-6 min-w-6 text-muted"
        onPress={() => setOpen((prev) => !prev)}
      >
        <Info className="size-3.5" aria-hidden />
      </Button>
      <Tooltip.Content placement="top" className="max-w-72 space-y-1.5 text-xs leading-relaxed">
        {children}
      </Tooltip.Content>
    </Tooltip>
  );
}
