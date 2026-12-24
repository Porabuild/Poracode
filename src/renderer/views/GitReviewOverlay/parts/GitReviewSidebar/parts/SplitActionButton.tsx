import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Button, ButtonGroup, Dropdown } from "@heroui/react";
import { PixelLoader } from "@/renderer/components/common";
import { PanelActionPopover, type PanelAction } from "./PanelActionPopover";

/** Full-width footer action with its alternatives behind a chevron. */
export function SplitActionButton(props: {
  primary: PanelAction;
  /** Replaces the caption while the action reports a live step. */
  status?: ReactNode;
  alternatives: readonly PanelAction[];
  menuLabel: string;
  menuTriggerLabel: string;
  isMenuDisabled?: boolean | undefined;
}) {
  const { primary, status, alternatives, menuLabel, menuTriggerLabel, isMenuDisabled } = props;
  const button = (
    <Button
      variant="tertiary"
      className={alternatives.length > 0 ? "min-w-0 flex-1" : "w-full"}
      isDisabled={Boolean(primary.isDisabled)}
      isPending={Boolean(primary.isPending)}
      onPress={primary.onAction}
    >
      {({ isPending }) => (
        <>
          {isPending ? <PixelLoader size="xs" /> : primary.icon}
          {status ?? <span className="min-w-0 truncate">{primary.label}</span>}
        </>
      )}
    </Button>
  );
  if (alternatives.length === 0) return <div className="flex w-full">{button}</div>;
  return (
    <ButtonGroup className="w-full">
      {button}
      <Dropdown>
        <Button
          isIconOnly
          variant="tertiary"
          aria-label={menuTriggerLabel}
          isDisabled={Boolean(isMenuDisabled)}
        >
          <ButtonGroup.Separator />
          {alternatives.some((action) => action.isPending) ? (
            <PixelLoader size="xs" />
          ) : (
            <ChevronDown className="size-3.5" />
          )}
        </Button>
        <PanelActionPopover label={menuLabel} groups={[alternatives]} placement="top end" />
      </Dropdown>
    </ButtonGroup>
  );
}
