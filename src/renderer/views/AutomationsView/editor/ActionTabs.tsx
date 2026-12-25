import { Tabs } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { ScheduleAction } from "@/shared/contracts";

/** Whether a run prompts an agent or runs a shell command. */
export function ActionTabs(props: {
  value: ScheduleAction;
  onChange: (action: ScheduleAction) => void;
}) {
  const { t } = useLingui();
  return (
    <Tabs
      selectedKey={props.value}
      onSelectionChange={(key) => {
        if ((key === "agent" || key === "shell") && key !== props.value) props.onChange(key);
      }}
    >
      <Tabs.ListContainer className="form-tablist form-tablist-inline w-fit max-w-full shrink-0">
        <Tabs.List aria-label={t`Action`}>
          <Tabs.Tab id="agent" className="whitespace-nowrap">
            <Trans>Agent</Trans>
            <Tabs.Indicator />
          </Tabs.Tab>
          <Tabs.Tab id="shell" className="whitespace-nowrap">
            <Trans>Shell command</Trans>
            <Tabs.Indicator />
          </Tabs.Tab>
        </Tabs.List>
      </Tabs.ListContainer>
    </Tabs>
  );
}
