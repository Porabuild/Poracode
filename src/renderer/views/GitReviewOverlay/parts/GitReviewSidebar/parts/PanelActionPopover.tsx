import { Fragment, type ReactNode } from "react";
import { Dropdown, Label, Separator } from "@heroui/react";

export interface PanelAction {
  id: string;
  label: string;
  icon: ReactNode;
  isDisabled?: boolean | undefined;
  isPending?: boolean | undefined;
  variant?: "danger" | undefined;
  onAction: () => void;
}

/** Dropdown content for panel actions. Empty groups are dropped, the rest are divided. */
export function PanelActionPopover(props: {
  label: string;
  groups: readonly (readonly PanelAction[])[];
  placement: "top end" | "bottom end";
}) {
  const groups = props.groups.filter((group) => group.length > 0);
  const actions = groups.flat();
  return (
    <Dropdown.Popover placement={props.placement}>
      <Dropdown.Menu
        aria-label={props.label}
        onAction={(key) => {
          const action = actions.find((candidate) => candidate.id === key);
          if (action && !action.isDisabled) action.onAction();
        }}
      >
        {groups.map((group, index) => (
          <Fragment key={group[0]!.id}>
            {index > 0 ? <Separator /> : null}
            {group.map((action) => (
              <Dropdown.Item
                key={action.id}
                id={action.id}
                textValue={action.label}
                isDisabled={Boolean(action.isDisabled)}
                {...(action.variant ? { variant: action.variant } : {})}
              >
                {action.icon}
                <Label>{action.label}</Label>
              </Dropdown.Item>
            ))}
          </Fragment>
        ))}
      </Dropdown.Menu>
    </Dropdown.Popover>
  );
}
