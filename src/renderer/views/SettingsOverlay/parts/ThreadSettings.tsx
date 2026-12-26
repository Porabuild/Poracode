import { startTransition, useState } from "react";
import { NumberField } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { ThreadRemoveAction } from "@/shared/contracts";
import type { FollowUpBehavior } from "@/shared/settings";
import { isMac } from "@/renderer/bridge";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import {
  setConfirmThreadDelete,
  shouldConfirmThreadDelete,
} from "@/renderer/state/threadDeletePreference";
import {
  setOpenChatPullRequests,
  shouldOpenChatPullRequests,
} from "@/renderer/state/chatPullRequestPreference";
import { Select, ToggleSwitch } from "@/renderer/components/common";
import {
  SettingRow,
  SettingsGroup,
  SettingsPage,
  SettingsScopeSection,
  SettingsSection,
} from "./SettingsForm";
import { useScopedHostSettings, type SettingsHostTarget } from "./useScopedHostSettings";
import { ResourceAdmissionSettings } from "./ResourceAdmissionSettings";
import {
  followUpBehaviorOptions,
  threadRemoveActionOptions,
  useLocalizedOptions,
} from "./settingsOptions";

export interface ThreadSettingsProps extends SettingsHostTarget {
  /** Human-readable name of the target host shown on the Host section badge. */
  hostLabel?: string;
}

export function ThreadSettings(props: ThreadSettingsProps = {}) {
  const { t } = useLingui();
  const staleThreadUnloadMinutes = useSharedSettings((state) => state.staleThreadUnloadMinutes);
  const setStaleThreadUnloadMinutes = useSharedSettings(
    (state) => state.setStaleThreadUnloadMinutes,
  );
  const autoArchiveDoneAfterDays = useSharedSettings((state) => state.autoArchiveDoneAfterDays);
  const setAutoArchiveDoneAfterDays = useSharedSettings(
    (state) => state.setAutoArchiveDoneAfterDays,
  );
  const threadRemoveAction = useSharedSettings((state) => state.threadRemoveAction);
  const setThreadRemoveAction = useSharedSettings((state) => state.setThreadRemoveAction);
  const autoMarkDoneOnPrMerge = useSharedSettings((state) => state.autoMarkDoneOnPrMerge);
  const setAutoMarkDoneOnPrMerge = useSharedSettings((state) => state.setAutoMarkDoneOnPrMerge);
  const showAllPermissionModes = useSharedSettings((state) => state.showAllPermissionModes);
  const setShowAllPermissionModes = useSharedSettings((state) => state.setShowAllPermissionModes);
  const followUpBehavior = useSharedSettings((state) => state.followUpBehavior);
  const setFollowUpBehavior = useSharedSettings((state) => state.setFollowUpBehavior);
  const hostResourceAdmission = useSharedSettings((state) => state.hostResourceAdmission);
  const [confirmThreadDelete, setConfirmThreadDeleteState] = useState(shouldConfirmThreadDelete);
  const [openChatPullRequests, setOpenChatPullRequestsState] = useState(shouldOpenChatPullRequests);
  const host = useScopedHostSettings(props);

  const staleMinutes = host.remote
    ? host.settings?.staleThreadUnloadMinutes
    : staleThreadUnloadMinutes;
  const archiveDays = host.remote
    ? host.settings?.autoArchiveDoneAfterDays
    : autoArchiveDoneAfterDays;
  const markDoneOnMerge = host.remote
    ? host.settings?.autoMarkDoneOnPrMerge
    : autoMarkDoneOnPrMerge;
  const resourceAdmission = host.remote
    ? host.settings?.hostResourceAdmission
    : hostResourceAdmission;
  const allPermissionModes = host.remote
    ? host.settings?.showAllPermissionModes
    : showAllPermissionModes;
  const hasHostThreadSettings =
    allPermissionModes !== undefined ||
    staleMinutes !== undefined ||
    archiveDays !== undefined ||
    markDoneOnMerge !== undefined ||
    resourceAdmission !== undefined;

  const followUpBehaviorOpts = useLocalizedOptions(followUpBehaviorOptions);
  const threadRemoveActionOpts = useLocalizedOptions(threadRemoveActionOptions);
  const followUpShortcut = isMac() ? t`Cmd+Enter` : t`Ctrl+Enter`;

  return (
    <SettingsPage title={t`Threads`} bodyClassName="space-y-6">
      <SettingsScopeSection title={t`This device`} description={t`Applies only to this device.`}>
        <SettingsGroup>
          <SettingRow
            anchorId="threads.followUpBehavior"
            title={t`Follow-up behavior`}
            description={
              <Trans>
                How messages sent mid-turn behave. {followUpShortcut} uses the opposite action.
              </Trans>
            }
          >
            <Select
              aria-label={t`Follow-up behavior`}
              className="w-[180px] shrink-0"
              options={followUpBehaviorOpts}
              value={followUpBehavior}
              onChange={(value) => {
                startTransition(() => {
                  setFollowUpBehavior(value as FollowUpBehavior);
                });
              }}
            />
          </SettingRow>

          <SettingRow
            anchorId="threads.openChatPullRequests"
            title={t`Open GitHub pull requests in Poracode`}
            description={
              <Trans>Open PR links in Poracode when the repo is in your workspace.</Trans>
            }
          >
            <ToggleSwitch
              aria-label={t`Open GitHub pull requests in Poracode`}
              isSelected={openChatPullRequests}
              onChange={(selected) => {
                setOpenChatPullRequests(selected);
                setOpenChatPullRequestsState(shouldOpenChatPullRequests());
              }}
            />
          </SettingRow>

          <SettingRow
            anchorId="threads.defaultThreadRemoval"
            title={t`Default thread removal`}
            description={<Trans>Action for the quick-remove button on sidebar threads.</Trans>}
          >
            <Select
              aria-label={t`Default thread removal`}
              className="w-[180px] shrink-0"
              options={threadRemoveActionOpts}
              value={threadRemoveAction}
              onChange={(value) => {
                startTransition(() => {
                  setThreadRemoveAction(value as ThreadRemoveAction);
                });
              }}
            />
          </SettingRow>

          <SettingRow
            anchorId="threads.confirmThreadDelete"
            title={t`Confirm before deleting threads`}
            description={<Trans>Show a confirmation before permanently deleting a thread.</Trans>}
          >
            <ToggleSwitch
              aria-label={t`Confirm before deleting threads`}
              isSelected={confirmThreadDelete}
              onChange={(selected) => {
                setConfirmThreadDelete(selected);
                setConfirmThreadDeleteState(shouldConfirmThreadDelete());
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
        {host.remote && (!host.settings || !hasHostThreadSettings) ? (
          <p role="status" className="text-xs text-muted">
            <Trans>Settings unavailable</Trans>
          </p>
        ) : (
          <>
            <SettingsGroup>
              {allPermissionModes !== undefined && (
                <SettingRow
                  anchorId="threads.showAllPermissionModes"
                  title={t`Show all permission modes`}
                  description={
                    <Trans>Show every provider permission mode, not just Auto and Trusted.</Trans>
                  }
                >
                  <ToggleSwitch
                    aria-label={t`Show all permission modes`}
                    isSelected={allPermissionModes}
                    onChange={(selected) => {
                      startTransition(() => {
                        if (host.remote) host.update({ showAllPermissionModes: selected });
                        else setShowAllPermissionModes(selected);
                      });
                    }}
                  />
                </SettingRow>
              )}

              {markDoneOnMerge !== undefined && (
                <SettingRow
                  anchorId="threads.markDoneOnPrMerge"
                  title={t`Mark done when the pull request merges`}
                  description={
                    <Trans>Automatically mark worktree threads done when their PR merges.</Trans>
                  }
                >
                  <ToggleSwitch
                    aria-label={t`Mark done when the pull request merges`}
                    isSelected={markDoneOnMerge}
                    onChange={(selected) => {
                      startTransition(() => {
                        if (host.remote) host.update({ autoMarkDoneOnPrMerge: selected });
                        else setAutoMarkDoneOnPrMerge(selected);
                      });
                    }}
                  />
                </SettingRow>
              )}

              {staleMinutes !== undefined && (
                <SettingRow
                  anchorId="threads.unloadIdleThreadsAfter"
                  title={t`Unload idle threads after`}
                  description={
                    <Trans>Minutes before unloading hidden idle threads (0 disables).</Trans>
                  }
                >
                  <NumberField
                    aria-label={t`Unload idle threads after (minutes)`}
                    className="w-[140px] shrink-0"
                    minValue={0}
                    step={10}
                    value={staleMinutes}
                    onChange={(value) => {
                      if (value === undefined || Number.isNaN(value)) return;
                      const next = Math.max(0, Math.floor(value));
                      startTransition(() => {
                        if (host.remote) host.update({ staleThreadUnloadMinutes: next });
                        else setStaleThreadUnloadMinutes(next);
                      });
                    }}
                  >
                    <NumberField.Group>
                      <NumberField.DecrementButton />
                      <NumberField.Input />
                      <NumberField.IncrementButton />
                    </NumberField.Group>
                  </NumberField>
                </SettingRow>
              )}

              {archiveDays !== undefined && (
                <SettingRow
                  anchorId="threads.autoArchiveDoneAfter"
                  title={t`Auto-archive done threads after`}
                  description={
                    <Trans>
                      Days before archiving untouched done threads on launch (0 disables).
                    </Trans>
                  }
                >
                  <NumberField
                    aria-label={t`Auto-archive done threads after (days)`}
                    className="w-[140px] shrink-0"
                    minValue={0}
                    maxValue={3650}
                    step={1}
                    value={archiveDays}
                    onChange={(value) => {
                      if (Number.isNaN(value)) return;
                      const next = Math.max(0, Math.floor(value));
                      startTransition(() => {
                        if (host.remote) host.update({ autoArchiveDoneAfterDays: next });
                        else setAutoArchiveDoneAfterDays(next);
                      });
                    }}
                  >
                    <NumberField.Group>
                      <NumberField.DecrementButton />
                      <NumberField.Input />
                      <NumberField.IncrementButton />
                    </NumberField.Group>
                  </NumberField>
                </SettingRow>
              )}
            </SettingsGroup>

            {resourceAdmission !== undefined && (
              <SettingsSection title={t`Concurrency limits`}>
                <SettingsGroup>
                  <ResourceAdmissionSettings
                    {...(host.remote
                      ? {
                          value: resourceAdmission,
                          onChange: (key, next) => {
                            host.update((current) => ({
                              hostResourceAdmission: {
                                ...(current.hostResourceAdmission ?? resourceAdmission),
                                [key]: next,
                              },
                            }));
                          },
                        }
                      : {})}
                  />
                </SettingsGroup>
              </SettingsSection>
            )}
          </>
        )}
      </SettingsScopeSection>
    </SettingsPage>
  );
}
