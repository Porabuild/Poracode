import { startTransition } from "react";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { Select, ToggleSwitch } from "@/renderer/components/common";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import type { BrowserLinkOpenTarget, BrowserLinkPresentationMode } from "@/shared/settings";
import { SettingRow, SettingsGroup, SettingsPage, SettingsSection } from "./SettingsForm";
import { useLocalizedOptions } from "./settingsOptions";

const linkOpenTargetOptions = [
  { id: "internal", label: msg`App Browser` },
  { id: "system", label: msg`System Browser` },
] as const;

const linkPresentationModeOptions = [
  { id: "panel", label: msg`Right panel` },
  { id: "overlay", label: msg`Fullscreen overlay` },
] as const;

export function BrowserSettings() {
  const { t } = useLingui();
  const allowEval = useSharedSettings((s) => s.browser.allowEval);
  const allowDataAccess = useSharedSettings((s) => s.browser.allowDataAccess);
  const linkOpenTarget = useSharedSettings((s) => s.browser.linkOpenTarget);
  const linkPresentationMode = useSharedSettings((s) => s.browser.linkPresentationMode);
  const setBrowserSetting = useSharedSettings((s) => s.setBrowserSetting);

  const linkOpenTargetOpts = useLocalizedOptions(linkOpenTargetOptions);
  const linkPresentationModeOpts = useLocalizedOptions(linkPresentationModeOptions);

  return (
    <SettingsPage title={t`Browser`}>
      <SettingsSection title={t`Links`}>
        <SettingsGroup>
          <SettingRow
            anchorId="browser.linkOpenTarget"
            title={t`Open links in`}
            description={t`Open links inside Poracode or in your system browser.`}
          >
            <Select
              aria-label={t`Open links in`}
              className="w-[180px] shrink-0"
              options={linkOpenTargetOpts}
              value={linkOpenTarget}
              onChange={(value) => {
                startTransition(() => {
                  setBrowserSetting("linkOpenTarget", value as BrowserLinkOpenTarget);
                });
              }}
            />
          </SettingRow>
          <SettingRow
            anchorId="browser.linkPresentationMode"
            title={t`Show opened links in`}
            description={t`Where in-app browser tabs open.`}
          >
            <Select
              aria-label={t`Show opened links in`}
              className="w-[180px] shrink-0"
              options={linkPresentationModeOpts}
              value={linkPresentationMode}
              onChange={(value) => {
                startTransition(() => {
                  setBrowserSetting("linkPresentationMode", value as BrowserLinkPresentationMode);
                });
              }}
            />
          </SettingRow>
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection title={t`Agent permissions`}>
        <SettingsGroup>
          <SettingRow
            anchorId="browser.allowEval"
            title={t`Allow eval`}
            description={
              <Trans>
                Let agents run JavaScript via <code>eval</code> in the embedded browser.
              </Trans>
            }
          >
            <ToggleSwitch
              aria-label={t`Allow eval`}
              isSelected={allowEval}
              onChange={(selected) => {
                startTransition(() => {
                  setBrowserSetting("allowEval", selected);
                });
              }}
            />
          </SettingRow>
          <SettingRow
            anchorId="browser.allowDataAccess"
            title={t`Allow agents to read/write cookies and storage`}
            description={
              <Trans>
                Let agents read and write <code>cookies</code> and <code>storage</code> (may expose
                session tokens).
              </Trans>
            }
          >
            <ToggleSwitch
              aria-label={t`Allow agents to read/write cookies and storage`}
              isSelected={allowDataAccess}
              onChange={(selected) => {
                startTransition(() => {
                  setBrowserSetting("allowDataAccess", selected);
                });
              }}
            />
          </SettingRow>
        </SettingsGroup>
      </SettingsSection>
    </SettingsPage>
  );
}
