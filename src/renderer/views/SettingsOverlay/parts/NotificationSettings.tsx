import { startTransition, useEffect, useState } from "react";
import { Button } from "@heroui/react";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { NotificationFilter } from "@/shared/contracts";
import { isRemoteSession } from "@/renderer/bridge";
import { requestBrowserNotificationPermission } from "@/renderer/browserNotificationPermission";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { Select, ToggleSwitch } from "@/renderer/components/common";
import { InlineAlert } from "@/renderer/components/common/InlineAlert";
import { SettingRow, SettingsGroup, SettingsPage, SettingsSection } from "./SettingsForm";
import { useLocalizedOptions } from "./settingsOptions";

const filterOptions = [
  { id: "unfocused", label: msg`Only when unfocused` },
  { id: "all", label: msg({ message: "Always", comment: "Notification filter: always notify" }) },
] as const;

/** In the PWA, system notifications need the browser's permission; surface
 * the request here since browsers only grant it from a user gesture. */
function BrowserPermissionRow() {
  const { t } = useLingui();
  const supported = typeof Notification !== "undefined";
  const [permission, setPermission] = useState<NotificationPermission>(() =>
    supported ? Notification.permission : "denied",
  );

  useEffect(() => {
    if (!supported || typeof navigator === "undefined" || !navigator.permissions) return;
    let status: PermissionStatus | undefined;
    let cancelled = false;
    const sync = () => setPermission(Notification.permission);
    navigator.permissions
      .query({ name: "notifications" as PermissionName })
      .then((result) => {
        if (cancelled) return;
        status = result;
        status.addEventListener("change", sync);
        sync();
      })
      .catch(() => {
        /* "notifications" not queryable in this browser; ignore */
      });
    return () => {
      cancelled = true;
      status?.removeEventListener("change", sync);
    };
  }, [supported]);

  if (!supported) {
    return (
      <InlineAlert tone="info">
        <Trans>
          System notifications aren't supported in this browser; in-app toasts still work.
        </Trans>
      </InlineAlert>
    );
  }
  if (permission === "granted") return null;
  return (
    <SettingsGroup>
      <SettingRow
        title={t`System notifications`}
        description={
          permission === "denied"
            ? t`Blocked in browser settings. Allow notifications for this site for background alerts.`
            : t`Allow browser notifications in the background.`
        }
      >
        {permission === "default" ? (
          <Button
            size="sm"
            variant="secondary"
            onPress={() => {
              void requestBrowserNotificationPermission().then(setPermission);
            }}
          >
            <Trans>Allow</Trans>
          </Button>
        ) : null}
      </SettingRow>
    </SettingsGroup>
  );
}

export function NotificationSettings() {
  const { t } = useLingui();
  const doneLabel = t({
    message: "Done",
    comment: "Notification status: thread is done",
  });
  const errorLabel = t({
    message: "Error",
    comment: "Notification status: agent error",
  });
  const notificationsEnabled = useSharedSettings((s) => s.notificationsEnabled);
  const setNotificationsEnabled = useSharedSettings((s) => s.setNotificationsEnabled);
  const notificationSound = useSharedSettings((s) => s.notificationSound);
  const setNotificationSound = useSharedSettings((s) => s.setNotificationSound);
  const notificationFilter = useSharedSettings((s) => s.notificationFilter);
  const setNotificationFilter = useSharedSettings((s) => s.setNotificationFilter);
  const notificationStatuses = useSharedSettings((s) => s.notificationStatuses);
  const setNotificationStatuses = useSharedSettings((s) => s.setNotificationStatuses);
  const notifyL2Cli = useSharedSettings((s) => s.notifyL2Cli);
  const setNotifyL2Cli = useSharedSettings((s) => s.setNotifyL2Cli);
  const remote = isRemoteSession();

  const filterOpts = useLocalizedOptions(filterOptions);

  return (
    <SettingsPage title={t`Notifications`}>
      {remote ? <BrowserPermissionRow /> : null}
      <SettingsGroup>
        <SettingRow
          anchorId="notifications.enableNotifications"
          title={t`Enable notifications`}
          description={<Trans>Alert when a thread status changes.</Trans>}
        >
          <ToggleSwitch
            aria-label={t`Enable notifications`}
            isSelected={notificationsEnabled}
            onChange={(selected) => {
              if (
                selected &&
                remote &&
                typeof Notification !== "undefined" &&
                Notification.permission === "default"
              ) {
                void requestBrowserNotificationPermission();
              }
              startTransition(() => {
                setNotificationsEnabled(selected);
              });
            }}
          />
        </SettingRow>

        <SettingRow
          anchorId="notifications.playNotificationSound"
          className={notificationsEnabled ? "" : "pointer-events-none opacity-45"}
          title={t`Play notification sound`}
          description={<Trans>Play a chime with notifications.</Trans>}
        >
          <ToggleSwitch
            aria-label={t`Play notification sound`}
            isSelected={notificationSound}
            isDisabled={!notificationsEnabled}
            onChange={(selected) => {
              startTransition(() => {
                setNotificationSound(selected);
              });
            }}
          />
        </SettingRow>

        <SettingRow
          anchorId="notifications.showNotifications"
          className={notificationsEnabled ? "" : "pointer-events-none opacity-45"}
          title={t`Show notifications`}
          description={<Trans>When to display in-app toasts.</Trans>}
        >
          <Select
            aria-label={t`Show notifications`}
            className="w-[180px] shrink-0"
            options={filterOpts}
            value={notificationFilter}
            isDisabled={!notificationsEnabled}
            onChange={(value) => {
              startTransition(() => {
                setNotificationFilter(value as NotificationFilter);
              });
            }}
          />
        </SettingRow>
      </SettingsGroup>

      <div
        className={`space-y-5 transition-opacity ${notificationsEnabled ? "" : "pointer-events-none opacity-45"}`}
      >
        <SettingsSection title={t`Notify me about`}>
          <SettingsGroup>
            <SettingRow
              anchorId="notifications.notifyDone"
              title={doneLabel}
              description={<Trans>Thread finished or waiting for your input.</Trans>}
            >
              <ToggleSwitch
                aria-label={doneLabel}
                isSelected={notificationStatuses.done}
                isDisabled={!notificationsEnabled}
                onChange={(selected) => {
                  startTransition(() => {
                    setNotificationStatuses({ done: selected });
                  });
                }}
              />
            </SettingRow>

            <SettingRow
              anchorId="notifications.notifyNeedsAttention"
              title={t`Needs Attention`}
              description={<Trans>Approval or reply required from you.</Trans>}
            >
              <ToggleSwitch
                aria-label={t`Needs Attention`}
                isSelected={notificationStatuses.needsAttention}
                isDisabled={!notificationsEnabled}
                onChange={(selected) => {
                  startTransition(() => {
                    setNotificationStatuses({ needsAttention: selected });
                  });
                }}
              />
            </SettingRow>

            <SettingRow
              anchorId="notifications.notifyError"
              title={errorLabel}
              description={<Trans>Agent encountered an error.</Trans>}
            >
              <ToggleSwitch
                aria-label={errorLabel}
                isSelected={notificationStatuses.error}
                isDisabled={!notificationsEnabled}
                onChange={(selected) => {
                  startTransition(() => {
                    setNotificationStatuses({ error: selected });
                  });
                }}
              />
            </SettingRow>

            <SettingRow
              anchorId="notifications.notifyL2Cli"
              title={t`Notify for L2 CLI threads`}
              description={
                <Trans>
                  Notify from terminal OSC fallback when no CLI hook plugin is installed.
                </Trans>
              }
            >
              <ToggleSwitch
                aria-label={t`Notify for L2 CLI threads`}
                isSelected={notifyL2Cli}
                isDisabled={!notificationsEnabled}
                onChange={(selected) => {
                  startTransition(() => {
                    setNotifyL2Cli(selected);
                  });
                }}
              />
            </SettingRow>
          </SettingsGroup>
        </SettingsSection>
      </div>
    </SettingsPage>
  );
}
