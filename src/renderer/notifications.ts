import { toast } from "@heroui/react";
import { msg } from "@lingui/core/macro";
import type { ThreadStatus } from "@/shared/contracts";
import { openThread } from "@/renderer/actions/threadActions";
import { openThreadWindow } from "@/renderer/actions/threadWindowActions";
import { useAppStore } from "@/renderer/state/appStore";
import { livesInAnotherWindow } from "@/renderer/state/auxiliaryThreadWindows";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useExperimentStore } from "@/renderer/state/experimentStore";
import { isRemoteSession, readBridge } from "@/renderer/bridge";
import { hasClientCapability } from "@/renderer/clientRuntime";
import {
  isBrowserWebPushActive,
  requestBrowserNotificationPermission,
} from "@/renderer/browserNotificationPermission";
import { withToastBodyPress } from "@/renderer/components/ui/toastContent";
import { i18n } from "@/renderer/i18n/i18n";
import type { UserNotification, UserNotificationCategory } from "@/shared/threadNotification";

type NotificationCategory = UserNotificationCategory;

const TOAST_VARIANT_BY_CATEGORY: Record<NotificationCategory, "success" | "warning" | "danger"> = {
  done: "success",
  needsAttention: "warning",
  error: "danger",
};

const NOTIFICATION_SOUND_URL = "./notification.mp3";

let audio: HTMLAudioElement | null = null;

function getNotificationAudio(): HTMLAudioElement {
  if (!audio) {
    audio = new Audio(NOTIFICATION_SOUND_URL);
    audio.volume = 0.4;
  }
  return audio;
}

function isThreadInActivePanes(threadId: string): boolean {
  // A pane of a thread with its own window is only a placeholder; the thread
  // itself is in that window, which may be in the background.
  if (livesInAnotherWindow(threadId)) return false;
  const view = useAppStore.getState().view;
  if (view.kind === "thread") return view.panes.includes(threadId);
  if (view.kind !== "experiment") return false;
  return (
    useExperimentStore
      .getState()
      .experiments[view.experimentId]?.candidates.some(
        (candidate) => candidate.threadId === threadId,
      ) ?? false
  );
}

function openNotificationThread(threadId: string): void {
  const thread = useAppStore.getState().threads.find((candidate) => candidate.id === threadId);
  if (thread && livesInAnotherWindow(threadId)) {
    // Focus the window that shows the thread rather than its placeholder.
    openThreadWindow(thread);
    return;
  }
  openThread(threadId, { focusComposer: true, switchWorkspace: true });
}

function getCompactStatusLabel(category: NotificationCategory, status: ThreadStatus): string {
  switch (category) {
    case "done":
      return status === "finished" ? i18n._(msg`Finished`) : i18n._(msg`Done`);
    case "needsAttention":
      return status === "needs_approval" ? i18n._(msg`Needs approval`) : i18n._(msg`Needs reply`);
    case "error":
      return i18n._(msg`Error`);
  }
}

function getStatusDetail(category: NotificationCategory, status: ThreadStatus): string {
  switch (category) {
    case "done":
      return status === "finished"
        ? i18n._(msg`Finished · Waiting for your input`)
        : i18n._(msg`Done · Waiting for your input`);
    case "needsAttention":
      return status === "needs_approval"
        ? i18n._(msg`Needs Attention · Approval required`)
        : i18n._(msg`Needs Attention · Reply required`);
    case "error":
      return i18n._(msg`Error · Agent encountered an error`);
  }
}

function playSound(): void {
  const settings = useSharedSettings.getState();
  if (!settings.notificationSound) return;

  try {
    // iOS can reject playback without a user gesture; an unhandled rejection
    // here would trip the renderer's global crash screen.
    void getNotificationAudio()
      .play()
      .catch(() => undefined);
  } catch {
    /* requires user gesture */
  }
}

function showToastNotification(
  threadId: string,
  projectName: string,
  threadTitle: string,
  category: NotificationCategory,
  status: ThreadStatus,
): void {
  const variant = TOAST_VARIANT_BY_CATEGORY[category];
  const trimmedTitle = threadTitle.trim();
  const trimmedProject = projectName.trim();
  const statusLabel = getCompactStatusLabel(category, status);
  const title = trimmedTitle || trimmedProject || statusLabel;
  const description =
    trimmedTitle && trimmedProject
      ? `${statusLabel} · ${trimmedProject}`
      : trimmedTitle || trimmedProject
        ? statusLabel
        : undefined;

  const open = () => {
    openNotificationThread(threadId);
    toast.close(toastId);
  };

  const toastId = toast[variant](title, {
    actionProps: withToastBodyPress(
      {
        children: i18n._(msg`Open`),
        onPress: open,
        variant: "secondary",
      },
      open,
    ),
    description,
    timeout: 6000,
  });
  playSound();
}

function canUseBrowserNotifications(): boolean {
  if (typeof Notification === "undefined") return false;
  return Notification.permission !== "denied";
}

let permissionRequest: Promise<NotificationPermission> | null = null;

function ensureBrowserNotificationPermission(): Promise<NotificationPermission> {
  if (Notification.permission !== "default") {
    return Promise.resolve(Notification.permission);
  }
  if (!permissionRequest) {
    permissionRequest = requestBrowserNotificationPermission();
  }
  return permissionRequest;
}

function showBrowserNotification(
  threadId: string,
  projectName: string,
  threadTitle: string,
  category: NotificationCategory,
  status: ThreadStatus,
): void {
  if (!canUseBrowserNotifications()) return;
  // An installed PWA with an active Push API subscription is notified by its
  // service worker, including while the page is suspended. Avoid a duplicate
  // page-created notification when the live socket is still awake.
  if (isBrowserWebPushActive()) return;

  const detail = getStatusDetail(category, status);
  const body = `${threadTitle}\n${detail}`;

  const show = () => {
    try {
      const native = new Notification(projectName, {
        body,
        silent: true,
      });
      native.onclick = () => {
        void readBridge().focusWindow();
        openNotificationThread(threadId);
        native.close();
      };
    } catch {
      /* unsupported in some browsers */
    }
  };

  if (Notification.permission === "granted") {
    show();
  } else {
    void ensureBrowserNotificationPermission().then((perm) => {
      if (perm === "granted") show();
    });
  }

  playSound();
}

// Native (OS) notifications are created in the main process via Electron's
// Notification API rather than the renderer's Web Notification API. The Web API
// is gated by Chromium's per-session permission handler (see
// src/main/browser/permissions.ts), which denies "notifications" and would force
// Notification.permission to "denied"; the main-process API bypasses that layer
// entirely. The renderer still owns the decision and the localized strings, and
// reacts to clicks through the source-neutral thread-open request event.
function showElectronNotification(
  threadId: string,
  projectName: string,
  threadTitle: string,
  category: NotificationCategory,
  status: ThreadStatus,
): void {
  if (!hasClientCapability("osNotifications")) return;
  const detail = getStatusDetail(category, status);
  const body = `${threadTitle}\n${detail}`;

  void readBridge()
    .showNotification({ title: projectName, body, threadId })
    .then((shown) => {
      if (shown) playSound();
    })
    .catch(() => undefined);
}

function showNativeNotification(
  threadId: string,
  projectName: string,
  threadTitle: string,
  category: NotificationCategory,
  status: ThreadStatus,
): void {
  if (isRemoteSession()) {
    showBrowserNotification(threadId, projectName, threadTitle, category, status);
    return;
  }
  showElectronNotification(threadId, projectName, threadTitle, category, status);
}

/** Display a host-owned notification. Does not re-classify thread state. */
export function showUserNotification(notification: UserNotification): void {
  const settings = useSharedSettings.getState();
  if (!settings.notificationsEnabled) return;
  if (settings.notificationStatuses?.[notification.category] === false) return;
  if (!settings.notifyL2Cli) {
    const thread = useAppStore
      .getState()
      .threads.find((candidate) => candidate.id === notification.threadId);
    if (thread?.threadStatusSource === "terminal_parse") return;
  }

  if (!document.hasFocus()) {
    showNativeNotification(
      notification.threadId,
      notification.projectName,
      notification.threadTitle,
      notification.category,
      notification.status,
    );
    return;
  }

  if (settings.notificationFilter === "all") {
    if (isThreadInActivePanes(notification.threadId)) return;
    showToastNotification(
      notification.threadId,
      notification.projectName,
      notification.threadTitle,
      notification.category,
      notification.status,
    );
  }
}
