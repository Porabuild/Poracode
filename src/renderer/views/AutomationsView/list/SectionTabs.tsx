import { Tabs } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";

export type Section = "scheduled" | "results";

export function SectionTabs(props: {
  value: Section;
  unreadCount: number;
  onChange: (section: Section) => void;
}) {
  const { t } = useLingui();
  return (
    <Tabs
      selectedKey={props.value}
      onSelectionChange={(key) => {
        if ((key === "scheduled" || key === "results") && key !== props.value) props.onChange(key);
      }}
    >
      <Tabs.ListContainer className="form-tablist form-tablist-inline w-fit max-w-full shrink-0">
        <Tabs.List aria-label={t`Automation sections`}>
          <Tabs.Tab id="scheduled" className="whitespace-nowrap">
            <Trans>Scheduled</Trans>
            <Tabs.Indicator />
          </Tabs.Tab>
          <Tabs.Tab id="results" className="whitespace-nowrap">
            <Trans>Results</Trans>
            {props.unreadCount > 0 ? (
              <span className="ml-1.5 text-[11px] tabular-nums text-muted">
                {props.unreadCount}
              </span>
            ) : null}
            <Tabs.Indicator />
          </Tabs.Tab>
        </Tabs.List>
      </Tabs.ListContainer>
    </Tabs>
  );
}
