import type { ReactNode } from "react";
import { Tabs } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";

export type AgentsViewTab = "installed" | "registry";

export function AgentsHeader(props: {
  activeTab: AgentsViewTab;
  installedCount: number;
  onSelectTab: (tab: AgentsViewTab) => void;
  actions?: ReactNode;
  actionsMotionKey?: string;
  description?: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <div className={props.description ? "mb-5 space-y-1.5" : "mb-6"}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <h1 className="settings-page__title text-lg font-semibold text-foreground">
            <Trans>Agents</Trans>
          </h1>
          <Tabs
            selectedKey={props.activeTab}
            onSelectionChange={(key) => {
              if (key === "installed" || key === "registry") {
                props.onSelectTab(key);
              }
            }}
          >
            <Tabs.ListContainer className="form-tablist form-tablist-inline w-fit max-w-full shrink-0">
              <Tabs.List aria-label={t`Agents views`}>
                <Tabs.Tab id="installed" className="whitespace-nowrap">
                  <Trans>Installed</Trans>
                  {props.installedCount > 0 ? (
                    <span className="ml-1.5 text-[11px] tabular-nums text-muted">
                      {props.installedCount}
                    </span>
                  ) : null}
                  <Tabs.Indicator />
                </Tabs.Tab>
                <Tabs.Tab id="registry" className="whitespace-nowrap">
                  <Trans>Registry</Trans>
                  <Tabs.Indicator />
                </Tabs.Tab>
              </Tabs.List>
            </Tabs.ListContainer>
          </Tabs>
        </div>
        {props.actions ? (
          <div
            key={props.actionsMotionKey ?? "initial"}
            className={`flex shrink-0 items-center gap-1.5 ${
              props.actionsMotionKey ? "poracode-right-panel-header-in" : ""
            }`}
          >
            {props.actions}
          </div>
        ) : null}
      </div>
      {props.description ? <div className="text-xs text-muted">{props.description}</div> : null}
    </div>
  );
}
