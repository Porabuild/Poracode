import { startTransition } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { GitReviewMode, PrCreateMode, PrMergeMethod } from "@/shared/contracts";
import { useCompactLayout } from "@/renderer/adaptiveLayout";
import { PrAutomationSlider } from "@/renderer/components/git/PrAutomationSlider";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { Select } from "@/renderer/components/common";
import { SettingRow, SettingsGroup, SettingsPage, SettingsScopeSection } from "./SettingsForm";
import { useScopedHostSettings, type SettingsHostTarget } from "./useScopedHostSettings";
import {
  gitReviewModeOptions,
  prCreateModeOptions,
  prMergeMethodOptions,
  useLocalizedOptions,
} from "./settingsOptions";

export interface GitSettingsProps extends SettingsHostTarget {
  /** Human-readable name of the target host shown on the Host section badge. */
  hostLabel?: string;
}

export function GitSettings(props: GitSettingsProps = {}) {
  const { t } = useLingui();
  const compactLayout = useCompactLayout();
  const gitReviewMode = useSharedSettings((state) => state.gitReviewMode);
  const setGitReviewMode = useSharedSettings((state) => state.setGitReviewMode);
  const prCreateMode = useSharedSettings((state) => state.prCreateMode);
  const setPrCreateMode = useSharedSettings((state) => state.setPrCreateMode);
  const prAutomationDefault = useSharedSettings((state) => state.prAutomationDefault);
  const setPrAutomationDefault = useSharedSettings((state) => state.setPrAutomationDefault);
  const prMergeMethod = useSharedSettings((state) => state.prMergeMethod);
  const setPrMergeMethod = useSharedSettings((state) => state.setPrMergeMethod);

  const gitReviewOptions = useLocalizedOptions(gitReviewModeOptions);
  const prCreateOptions = useLocalizedOptions(prCreateModeOptions);
  const mergeMethodOptions = useLocalizedOptions(prMergeMethodOptions);
  const host = useScopedHostSettings(props);
  const automation = host.remote ? host.settings?.prAutomationDefault : prAutomationDefault;
  const merge = host.remote ? host.settings?.prMergeMethod : prMergeMethod;

  return (
    <SettingsPage title={t`Git`} bodyClassName="space-y-6">
      <SettingsScopeSection title={t`This device`} description={t`Applies only to this device.`}>
        <SettingsGroup>
          {!compactLayout && (
            <SettingRow
              anchorId="git.gitReviewMode"
              title={t`Git review mode`}
              description={<Trans>Open git review as a right-side panel or a full page.</Trans>}
            >
              <Select
                aria-label={t`Git review mode`}
                className="w-[180px] shrink-0"
                options={gitReviewOptions}
                value={gitReviewMode}
                onChange={(value) => {
                  startTransition(() => {
                    setGitReviewMode(value as GitReviewMode);
                  });
                }}
              />
            </SettingRow>
          )}

          <SettingRow
            anchorId="git.defaultCreatePrAction"
            title={t`Default Create PR action`}
            description={
              <Trans>Open the PR dialog or auto-generate and create in one click.</Trans>
            }
          >
            <Select
              aria-label={t`Create PR action`}
              className="w-[180px] shrink-0"
              options={prCreateOptions}
              value={prCreateMode}
              onChange={(value) => {
                startTransition(() => {
                  setPrCreateMode(value as PrCreateMode);
                });
              }}
            />
          </SettingRow>
        </SettingsGroup>
      </SettingsScopeSection>

      <SettingsScopeSection
        divided
        title={t`Host`}
        {...(props.hostLabel ? { badge: props.hostLabel } : {})}
        description={t`Shared across sessions on this host.`}
      >
        {host.remote && !host.settings ? (
          <p role="status" className="text-xs text-muted">
            <Trans>Settings unavailable</Trans>
          </p>
        ) : (
          <SettingsGroup>
            {automation !== undefined ? (
              <SettingRow
                anchorId="git.defaultPrAutomation"
                title={t`Default PR automation`}
                description={<Trans>Default automation for new pull requests.</Trans>}
              >
                <PrAutomationSlider
                  ariaLabel={t`Default PR automation`}
                  className="w-[200px] shrink-0 px-2"
                  value={automation}
                  onChange={(next) => {
                    startTransition(() => {
                      if (host.remote) host.update({ prAutomationDefault: next });
                      else setPrAutomationDefault(next);
                    });
                  }}
                />
              </SettingRow>
            ) : null}

            {merge !== undefined ? (
              <SettingRow
                anchorId="git.mergeMethod"
                title={t`Merge method`}
                description={<Trans>Method used for manual and automatic PR merges.</Trans>}
              >
                <Select
                  aria-label={t`Merge method`}
                  className="w-[180px] shrink-0"
                  options={mergeMethodOptions}
                  value={merge}
                  onChange={(value) => {
                    startTransition(() => {
                      if (host.remote) host.update({ prMergeMethod: value as PrMergeMethod });
                      else setPrMergeMethod(value as PrMergeMethod);
                    });
                  }}
                />
              </SettingRow>
            ) : null}
          </SettingsGroup>
        )}
      </SettingsScopeSection>
    </SettingsPage>
  );
}
