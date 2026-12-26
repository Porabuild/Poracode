import { useLingui } from "@lingui/react/macro";
import { ImportSessionsPanel } from "@/renderer/components/sessionImport/ImportSessionsPanel";
import { SettingsPage } from "./SettingsForm";

/** Settings → Import: every discovered session across agents and profiles. */
export function ImportSettings(props: { connectionKey?: string }) {
  const { t } = useLingui();
  return (
    <SettingsPage
      title={t`Import sessions`}
      description={t`Bring conversations started in an agent CLI into Poracode. Transcripts are read-only, and each imported thread continues its original provider session.`}
      bodyClassName="space-y-4"
    >
      <div data-settings-anchor="import.sessions">
        <ImportSessionsPanel
          {...(props.connectionKey ? { connectionKey: props.connectionKey } : {})}
        />
      </div>
    </SettingsPage>
  );
}
