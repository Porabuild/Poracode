import { MoreHorizontal, RefreshCw } from "lucide-react";
import { Button, Dropdown } from "@heroui/react";
import { PanelActionPopover, type PanelAction } from "./PanelActionPopover";

/** Overflow menu of a Git panel row; spins while one of its own actions runs. */
export function PanelMenu(props: {
  label: string;
  groups: readonly (readonly PanelAction[])[];
  isBusy?: boolean | undefined;
}) {
  const { label, groups } = props;
  const actions = groups.flat();
  if (actions.length === 0) return null;
  const isBusy = Boolean(props.isBusy) || actions.some((action) => action.isPending);
  return (
    <Dropdown>
      <Button
        isIconOnly
        size="sm"
        variant="ghost"
        className="size-6 min-h-0 min-w-0 shrink-0 text-muted hover:text-foreground"
        aria-label={label}
        aria-busy={isBusy}
      >
        {isBusy ? (
          <RefreshCw className="size-3.5 animate-spin" />
        ) : (
          <MoreHorizontal className="size-3.5" />
        )}
      </Button>
      <PanelActionPopover label={label} groups={groups} placement="bottom end" />
    </Dropdown>
  );
}
