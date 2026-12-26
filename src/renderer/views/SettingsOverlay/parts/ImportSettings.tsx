import { useLingui } from "@lingui/react/macro";
import { ImportSessionsPanel } from "@/renderer/components/sessionImport/ImportSessionsPanel";
import { SettingsPage } from "./SettingsForm";

/** Settings → Import: every discovered session across agents and profiles. */
export function ImportSettings(props: { connectionKey?: string }) {
  const { t } = useLingui();
  return (
    <SettingsPage
      title={t`Import sessions`}
      description={t`Import existing CLI conversations as Poracode threads.`}
      bodyClassName="space-y-4"
    >
      <ImportSessionsPanel
        {...(props.connectionKey ? { connectionKey: props.connectionKey } : {})}
      />
    </SettingsPage>
  );
}
