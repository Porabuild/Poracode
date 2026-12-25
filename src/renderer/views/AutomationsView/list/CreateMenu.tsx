import { Button, ButtonGroup, Dropdown, Label } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Bot, CalendarClock, ChevronDown, Plus } from "lucide-react";

export function CreateMenu(props: {
  isDisabled: boolean;
  onCreate: () => void;
  onCreateWithAgent: () => void;
}) {
  const { t } = useLingui();
  return (
    <ButtonGroup>
      <Button
        variant="tertiary"
        size="sm"
        className="text-foreground"
        aria-label={t`New automation`}
        isDisabled={props.isDisabled}
        onPress={props.onCreate}
      >
        <Plus className="size-4" />
        <Trans>New</Trans>
      </Button>
      <Dropdown>
        <Button
          isIconOnly
          variant="tertiary"
          size="sm"
          aria-label={t`More creation options`}
          isDisabled={props.isDisabled}
        >
          <ButtonGroup.Separator />
          <ChevronDown className="size-3.5" />
        </Button>
        <Dropdown.Popover placement="bottom end">
          <Dropdown.Menu
            aria-label={t`Create automation`}
            onAction={(key) => (key === "agent" ? props.onCreateWithAgent() : props.onCreate())}
          >
            <Dropdown.Item id="manual" textValue={t`Create automation`}>
              <CalendarClock className="size-4 text-muted" />
              <Label>
                <Trans>Create automation</Trans>
              </Label>
            </Dropdown.Item>
            <Dropdown.Item id="agent" textValue={t`Create with Agent`}>
              <Bot className="size-4 text-muted" />
              <Label>
                <Trans>Create with Agent</Trans>
              </Label>
            </Dropdown.Item>
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
    </ButtonGroup>
  );
}
