import { Button, Dropdown, Label } from "@heroui/react";
import { useLingui } from "@lingui/react/macro";
import { ListFilter } from "lucide-react";
import type { ScheduleRunInboxQuery } from "@/shared/contracts";

export type ResultFilter = ScheduleRunInboxQuery["filter"];

export function ResultsFilterMenu(props: {
  value: ResultFilter;
  onChange: (filter: ResultFilter) => void;
}) {
  const { t } = useLingui();
  return (
    <Dropdown>
      <Button isIconOnly size="sm" variant="ghost" aria-label={t`Filter results`}>
        <ListFilter className="size-4" />
      </Button>
      <Dropdown.Popover placement="bottom end">
        <Dropdown.Menu
          aria-label={t`Filter results`}
          selectionMode="single"
          disallowEmptySelection
          selectedKeys={[props.value]}
          onAction={(key) => props.onChange(key as ResultFilter)}
        >
          <Dropdown.Item id="unread" textValue={t`Unread`}>
            <Label>{t`Unread`}</Label>
          </Dropdown.Item>
          <Dropdown.Item id="all" textValue={t`All`}>
            <Label>{t`All`}</Label>
          </Dropdown.Item>
          <Dropdown.Item id="archived" textValue={t`Archived`}>
            <Label>{t`Archived`}</Label>
          </Dropdown.Item>
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}
