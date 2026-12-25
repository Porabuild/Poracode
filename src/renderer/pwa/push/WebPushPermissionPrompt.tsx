import { useEffect, useState } from "react";
import { Trans } from "@lingui/react/macro";
import { Bell } from "lucide-react";
import { Modal } from "@/renderer/components/common/Modal";
import { requestBrowserNotificationPermission } from "@/renderer/browserNotificationPermission";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { supportsWebPushRegistration } from "./webPushRegistration";

export function shouldPromptForWebPushPermission(notificationsEnabled: boolean): boolean {
  return (
    notificationsEnabled && supportsWebPushRegistration() && Notification.permission === "default"
  );
}

/**
 * iOS only permits the native notification permission sheet from a user
 * gesture. Open this disclosure on each installed-PWA launch while permission
 * remains undecided; its Allow button supplies the required gesture.
 */
export function WebPushPermissionPrompt({
  onOpenChange,
}: {
  readonly onOpenChange?: (open: boolean) => void;
} = {}) {
  const notificationsEnabled = useSharedSettings((state) => state.notificationsEnabled);
  const [open, setOpen] = useState(() => shouldPromptForWebPushPermission(notificationsEnabled));
  const [requesting, setRequesting] = useState(false);

  useEffect(() => {
    onOpenChange?.(open);
  }, [onOpenChange, open]);

  async function allowNotifications() {
    setRequesting(true);
    try {
      await requestBrowserNotificationPermission();
      setOpen(false);
    } catch (error) {
      console.warn("[push] Notification permission request failed", error);
    } finally {
      setRequesting(false);
    }
  }

  return (
    <Modal
      isOpen={open}
      onOpenChange={setOpen}
      size="sm"
      title={<Trans>Enable notifications</Trans>}
      icon={<Bell className="size-5" />}
      iconClassName="bg-accent-soft text-accent-soft-foreground"
      footer={
        <>
          <Modal.CancelButton onPress={() => setOpen(false)} />
          <Modal.ActionButton isPending={requesting} onPress={() => void allowNotifications()}>
            <Trans>Allow</Trans>
          </Modal.ActionButton>
        </>
      }
    >
      <p>
        <Trans>Allow the browser to show notifications while the app is in the background.</Trans>
      </p>
    </Modal>
  );
}
