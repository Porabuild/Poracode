import type { NotificationLookup, NotificationInfo } from "./notificationInfo";
import type { Thread } from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import {
  classifyThreadNotification,
  shouldPublishThreadNotification,
  type UserNotification,
} from "@/shared/threadNotification";
import { threadAttentionStatus } from "@/shared/threadAttention";

export interface ThreadNotificationPublisherOptions {
  getThreadInfo: NotificationLookup;
  getSettings(): {
    readonly notificationsEnabled: boolean;
    readonly notificationStatuses: {
      readonly done: boolean;
      readonly needsAttention: boolean;
      readonly error: boolean;
    };
    readonly notifyL2Cli: boolean;
  };
  publish(notification: UserNotification): void;
}

/**
 * Host-owned thread notification decisions. Clients only display what this
 * publisher emits; they must not re-classify supervisor `thread-state`.
 */
export class ThreadNotificationPublisher {
  private readonly lastStateByThread = new Map<string, Pick<Thread, "status" | "attention">>();

  constructor(private readonly options: ThreadNotificationPublisherOptions) {}

  handleSupervisorEvent(event: SupervisorEvent): void {
    if (event.type !== "thread-state") return;
    const previous = this.lastStateByThread.get(event.threadId);
    this.lastStateByThread.set(event.threadId, {
      status: event.status,
      attention: event.attention,
    });
    if (previous === undefined) return;

    const category = classifyThreadNotification(
      previous.status,
      event.status,
      event.attention,
      previous.attention,
    );
    if (!category) return;

    const lookup = this.options.getThreadInfo(event.threadId);
    if (lookup instanceof Promise) {
      void lookup
        .then((info) => this.publish(event, category, info))
        .catch((error) => console.error("[notifications] label read failed", error));
    } else this.publish(event, category, lookup);
  }

  private publish(
    event: Extract<SupervisorEvent, { type: "thread-state" }>,
    category: UserNotification["category"],
    thread: NotificationInfo,
  ) {
    if (!thread) return;
    const settings = this.options.getSettings();
    if (
      !shouldPublishThreadNotification({
        category,
        notificationsEnabled: settings.notificationsEnabled,
        notificationStatuses: settings.notificationStatuses,
        notifyL2Cli: settings.notifyL2Cli,
        ...(event.forceCloseActiveTurn ? { forceCloseActiveTurn: true } : {}),
        ...(thread.threadStatusSource ? { threadStatusSource: thread.threadStatusSource } : {}),
      })
    ) {
      return;
    }

    this.options.publish({
      threadId: event.threadId,
      category,
      projectName: thread.project ?? "Project",
      threadTitle: thread.title,
      status: threadAttentionStatus(event.status, event.attention),
    });
  }
}
