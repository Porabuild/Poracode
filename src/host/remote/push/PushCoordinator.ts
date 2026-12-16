import type { NotificationLookup, NotificationInfo } from "../notificationInfo";
import type { ThreadAttention, ThreadStatus } from "@/shared/contracts";
import { threadAttentionStatus } from "@/shared/threadAttention";
import type { SupervisorEvent } from "@/shared/ipc";
import {
  buildAlertPayload,
  buildAndroidStatusPayload,
  buildContentState,
  buildLiveActivityPayload,
  dismissalDateMs,
  GENERIC_ALERT_TITLE,
  IOS_ALERT_BODY_LOC_KEYS,
  IOS_ALERT_TITLE_LOC_KEY,
  type ActiveThreadSnapshot,
  type AndroidStatusPayload,
  type DesktopSessionAttributes,
  type IOSLocalizedAlertContent,
} from "./payloads";
import {
  androidStatusFor,
  iosAlertContent,
  pushAlertTitle,
  webAlertContent,
} from "./pushAlertContent";
import type { SendPush } from "./pushGateway";
import { PushWorkScope, type PushScheduler } from "./PushWorkScope";
export type { PushScheduler } from "./PushWorkScope";
import {
  pushRegistrationIdentity,
  type PushTokenRef,
  type StoredPushRegistration,
} from "./PushRegistrationStore";
import { pushCollapseId, pushPayloadRouting } from "./pushRouting";

/** Statuses that keep a thread "running" in the desktop-session activity. */
const ACTIVE_STATUSES: ReadonlySet<ThreadStatus> = new Set<ThreadStatus>([
  "working",
  "needs_approval",
  "needs_reply",
]);

/** Transitions that break through with priority 10 + an alert dict in the Live
 * Activity payload, and that trigger a plain alert push. */
const ATTENTION_STATUSES: ReadonlySet<ThreadStatus> = new Set<ThreadStatus>([
  "needs_approval",
  "needs_reply",
  "error",
]);

/** Statuses that fire an ordinary alert push on transition. */
const ALERT_STATUSES: ReadonlySet<ThreadStatus> = new Set<ThreadStatus>([
  "finished",
  "error",
  "needs_approval",
  "needs_reply",
]);

function alertCategory(status: ThreadStatus): "done" | "needsAttention" | "error" | null {
  if (status === "finished") return "done";
  if (status === "needs_approval" || status === "needs_reply") return "needsAttention";
  if (status === "error") return "error";
  return null;
}

const DEBOUNCE_MS = 3_000;

export interface PushCoordinatorOptions {
  readonly store: {
    list(): StoredPushRegistration[];
    getExact(sent: StoredPushRegistration): StoredPushRegistration | undefined;
    removeToken(sent: StoredPushRegistration, ref: PushTokenRef): void | Promise<void>;
  };
  readonly sendPush: SendPush;
  readonly getThreadInfo: NotificationLookup;
  readonly getSettings: () => { readonly redactContent: boolean; readonly enabled: boolean };
  /** Fixed Live Activity attributes for push-to-start. */
  readonly getAttributes?: () => DesktopSessionAttributes;
  readonly now?: () => number;
  readonly scheduler?: PushScheduler;
}

interface DeviceLiveState {
  /** iOS: a push-to-start `start` was sent and we're awaiting the app's activity
   * token; guards against re-sending start every tick. */
  startSent: boolean;
}

function emptyLiveState(): DeviceLiveState {
  return { startSent: false };
}

/**
 * Maps supervisor `thread-state` transitions to push notifications and iOS
 * Live Activity updates for every registered device. One "desktop session"
 * Live Activity per device carries up to 3 running threads.
 *
 * Provider-agnostic: it consumes only `ThreadStatus` / `ThreadAttention`.
 */
export class PushCoordinator {
  private readonly activeThreads = new Map<string, ActiveThreadSnapshot>();
  private readonly lastStateByThread = new Map<
    string,
    { status: ThreadStatus; attention: ThreadAttention }
  >();
  private readonly liveState = new Map<string, DeviceLiveState>();
  private readonly work: PushWorkScope;
  private readonly now: () => number;
  private labelsTail: Promise<void> | undefined;

  constructor(private readonly options: PushCoordinatorOptions) {
    this.work = new PushWorkScope(options.sendPush, options.scheduler);
    this.now = options.now ?? (() => Date.now());
  }

  dispose(): Promise<void> {
    const closing = this.work.dispose();
    this.activeThreads.clear();
    this.lastStateByThread.clear();
    this.liveState.clear();
    return closing;
  }

  handleSupervisorEvent(event: SupervisorEvent): void {
    if (this.work.closed) return;
    if (event.type !== "thread-state") return;
    if (!this.options.getSettings().enabled) return;
    const now = this.now();
    const lookup = this.options.getSettings().redactContent
      ? null
      : this.options.getThreadInfo(event.threadId);
    if (!this.labelsTail && !(lookup instanceof Promise)) {
      this.handleThreadState(event, lookup, now);
      return;
    }
    // Apply state transitions in admission order even when a later title
    // resolves first. Revocation or redaction during a read takes effect here.
    const previous = this.labelsTail;
    const dispatch = Promise.all([previous, Promise.resolve(lookup).catch(() => null)])
      .then(([, info]) => {
        if (this.work.closed) return;
        const settings = this.options.getSettings();
        if (settings.enabled)
          this.handleThreadState(event, settings.redactContent ? null : info, now);
      })
      .catch((error) => console.error("[push] transition failed", error));
    this.labelsTail = dispatch;
    this.work.run(async () => {
      await dispatch;
      if (this.labelsTail === dispatch) this.labelsTail = undefined;
    });
  }

  private handleThreadState(
    event: Extract<SupervisorEvent, { type: "thread-state" }>,
    info: NotificationInfo,
    now: number,
  ): void {
    const title = info?.title ?? GENERIC_ALERT_TITLE;
    const status = threadAttentionStatus(event.status, event.attention);
    const previous = this.lastStateByThread.get(event.threadId);
    const prevStatus = previous
      ? threadAttentionStatus(previous.status, previous.attention)
      : undefined;
    this.lastStateByThread.set(event.threadId, {
      status: event.status,
      attention: event.attention,
    });

    const hadAnyActive = this.activeThreads.size > 0;
    const existing = this.activeThreads.get(event.threadId);
    if (ACTIVE_STATUSES.has(event.status)) {
      this.activeThreads.set(event.threadId, {
        threadId: event.threadId,
        title,
        project: info?.project ?? "",
        status,
        startedAt: existing?.startedAt ?? now,
        lastActiveAt: now,
      });
    } else {
      this.activeThreads.delete(event.threadId);
    }
    const hasAnyActive = this.activeThreads.size > 0;
    const causedStart = !hadAnyActive && hasAnyActive;
    const causedEnd = hadAnyActive && !hasAnyActive;

    const changed =
      status !== prevStatus && (status !== "finished" || event.status !== previous?.status);
    const suppressNotification = event.forceCloseActiveTurn === true;
    const attentionAlert =
      changed && !suppressNotification && ATTENTION_STATUSES.has(status)
        ? iosAlertContent(status)
        : undefined;
    // iOS: aggregate desktop-session Live Activity sync per device.
    for (const reg of this.options.store.list()) {
      if (reg.platform !== "ios") continue;
      const category = alertCategory(status);
      const deviceAlert =
        category && reg.alertPreferences?.statuses[category] === false ? undefined : attentionAlert;
      this.scheduleDeviceSync(
        reg,
        event.threadId,
        causedStart || causedEnd || deviceAlert !== undefined,
        deviceAlert,
      );
    }

    // iOS: ordinary alert pushes on attention / terminal transitions.
    if (changed && !suppressNotification && ALERT_STATUSES.has(status)) {
      this.work.run(() => this.sendAlertPushes(event.threadId, status, title));
    }

    // Android: per-thread replaceable status notification (no Live Activity).
    if (changed) {
      this.handleAndroidTransition(event.threadId, status, suppressNotification, title);
    }
  }

  /** Android per-thread status push. Routed registrations receive v1 custom
   * data, while legacy registrations retain the released payload shape. */
  private handleAndroidTransition(
    threadId: string,
    status: ThreadStatus,
    suppressNotification: boolean,
    title: string,
  ): void {
    const spec = androidStatusFor(status);
    if (suppressNotification || !spec) {
      this.clearAndroidTimersForThread(threadId);
      return;
    }
    for (const reg of this.options.store.list()) {
      if (reg.platform !== "android" || !reg.deviceToken) continue;
      const category = alertCategory(status);
      if (category && reg.alertPreferences?.statuses[category] === false) continue;
      const routing = pushPayloadRouting(reg.routing, threadId);
      const payload = buildAndroidStatusPayload({
        title: pushAlertTitle(title, this.options.getSettings().redactContent),
        body: spec.body,
        threadId,
        ...(spec.silent || reg.alertPreferences?.sound === false ? { silent: true } : {}),
        ...(routing ? { routing } : {}),
      });
      if (spec.immediate) {
        this.clearAndroidTimer(pushRegistrationIdentity(reg), threadId);
        this.work.run(() => this.sendAndroidPush(reg, payload, spec.priority));
      } else {
        this.scheduleAndroidPush(reg, threadId, payload, spec.priority);
      }
    }
  }

  private clearAndroidTimersForThread(threadId: string): void {
    for (const reg of this.options.store.list()) {
      if (reg.platform === "android") {
        this.clearAndroidTimer(pushRegistrationIdentity(reg), threadId);
      }
    }
  }

  private androidTimerKey(deviceId: string, threadId: string): string {
    return `android:${deviceId}\u0000${threadId}`;
  }

  private clearAndroidTimer(registrationId: string, threadId: string): void {
    this.work.clearTimer(this.androidTimerKey(registrationId, threadId));
  }

  private scheduleAndroidPush(
    registration: StoredPushRegistration,
    threadId: string,
    payload: AndroidStatusPayload,
    priority: number,
  ): void {
    const registrationId = pushRegistrationIdentity(registration);
    this.clearAndroidTimer(registrationId, threadId);
    const key = this.androidTimerKey(registrationId, threadId);
    this.work.schedule(
      key,
      () => this.sendAndroidPush(registration, payload, priority),
      DEBOUNCE_MS,
    );
  }

  private async sendAndroidPush(
    scheduledRegistration: StoredPushRegistration,
    payload: AndroidStatusPayload,
    priority: number,
  ): Promise<void> {
    const registration = this.options.store.getExact(scheduledRegistration);
    if (!registration?.deviceToken) return;
    const result = await this.work.send({
      token: registration.deviceToken,
      platform: "android",
      pushType: "alert",
      payload,
      priority,
      collapseId: pushCollapseId(
        registration,
        registration.routing?.desktopId ?? this.attributes().desktopId,
        payload.threadId,
      ),
    });
    if (!this.work.closed && result.unregistered) {
      await this.options.store.removeToken(registration, { kind: "device" });
    }
  }

  private scheduleDeviceSync(
    registration: StoredPushRegistration,
    threadId: string,
    urgent: boolean,
    alert: IOSLocalizedAlertContent | undefined,
  ): void {
    const key = `ios:${pushRegistrationIdentity(registration)}`;
    if (urgent) {
      this.work.clearTimer(key);
      this.work.run(() => this.syncDevice(registration, threadId, alert ? 10 : 5, alert));
      return;
    }
    if (this.work.hasTimer(key)) return;
    this.work.schedule(
      key,
      () => this.syncDevice(registration, threadId, 5, undefined),
      DEBOUNCE_MS,
    );
  }

  private async syncDevice(
    scheduledRegistration: StoredPushRegistration,
    threadId: string,
    priority: number,
    alert: IOSLocalizedAlertContent | undefined,
  ): Promise<void> {
    const reg = this.options.store.getExact(scheduledRegistration);
    if (!reg || reg.platform !== "ios") return;
    const active = [...this.activeThreads.values()];
    const contentState = buildContentState(active, this.options.getSettings().redactContent);
    const now = this.now();
    const registrationId = pushRegistrationIdentity(reg);
    const liveState = this.liveState.get(registrationId) ?? emptyLiveState();
    const activityEntries = Object.entries(reg.activityTokens);
    const routing = pushPayloadRouting(reg.routing, threadId);

    if (active.length > 0) {
      if (activityEntries.length > 0) {
        liveState.startSent = true;
        const payload = buildLiveActivityPayload({
          event: "update",
          contentState,
          now,
          ...(alert ? { alert } : {}),
          ...(routing ? { routing } : {}),
        });
        await this.work.join(
          activityEntries.map(async ([activityId, token]) => {
            const result = await this.work.send({
              token,
              platform: "ios",
              pushType: "liveactivity",
              payload,
              priority,
            });
            if (!this.work.closed && result.unregistered) {
              await this.options.store.removeToken(reg, { kind: "activity", activityId });
            }
          }),
        );
      } else if (reg.pushToStartToken && !liveState.startSent) {
        const attributes = this.attributes();
        const payload = buildLiveActivityPayload({
          event: "start",
          contentState,
          now,
          attributes: {
            ...attributes,
            ...(reg.routing ? { routing: reg.routing } : {}),
          },
          alert: alert ?? {
            "title-loc-key": IOS_ALERT_TITLE_LOC_KEY,
            "loc-key": IOS_ALERT_BODY_LOC_KEYS.running,
          },
          ...(routing ? { routing } : {}),
        });
        const result = await this.work.send({
          token: reg.pushToStartToken,
          platform: "ios",
          pushType: "liveactivity",
          payload,
          priority,
        });
        if (!this.work.closed && result.unregistered) {
          await this.options.store.removeToken(reg, { kind: "pushToStart" });
        } else if (!this.work.closed && result.ok) {
          liveState.startSent = true;
        }
      }
    } else {
      if (activityEntries.length > 0) {
        const payload = buildLiveActivityPayload({
          event: "end",
          contentState,
          now,
          dismissalDate: dismissalDateMs(now),
          ...(alert ? { alert } : {}),
          ...(routing ? { routing } : {}),
        });
        await this.work.join(
          activityEntries.map(async ([activityId, token]) => {
            const result = await this.work.send({
              token,
              platform: "ios",
              pushType: "liveactivity",
              payload,
              priority,
            });
            if (!this.work.closed && result.unregistered) {
              await this.options.store.removeToken(reg, { kind: "activity", activityId });
            }
          }),
        );
      }
      liveState.startSent = false;
    }
    if (!this.work.closed) this.liveState.set(registrationId, liveState);
  }

  private async sendAlertPushes(
    threadId: string,
    status: ThreadStatus,
    title: string,
  ): Promise<void> {
    const content = webAlertContent(title, status, this.options.getSettings().redactContent);
    await this.work.join(
      this.options.store.list().map(async (reg) => {
        // Android devices get their own status notifications (handleAndroidTransition).
        if (reg.platform === "android") return;
        if (reg.platform === "web") {
          if (!reg.webPushSubscription || !reg.webAppBasePath) return;
          const basePath = reg.webAppBasePath === "/" ? "" : reg.webAppBasePath.replace(/\/$/, "");
          const result = await this.work.send({
            platform: "web",
            pushType: "alert",
            subscription: reg.webPushSubscription,
            payload: {
              title: content.title,
              body: content.body,
              threadId,
              url: `${basePath}/thread/${encodeURIComponent(threadId)}`,
            },
            priority: 10,
            collapseId: pushCollapseId(reg, this.attributes().desktopId, threadId),
          });
          if (!this.work.closed && result.unregistered) {
            await this.options.store.removeToken(reg, { kind: "web" });
          }
          return;
        }
        if (!reg.deviceToken) return;
        const category = alertCategory(status);
        if (category && reg.alertPreferences?.statuses[category] === false) return;
        const payload = buildAlertPayload(
          iosAlertContent(status),
          pushPayloadRouting(reg.routing, threadId),
          reg.alertPreferences?.sound ?? true,
        );
        const result = await this.work.send({
          token: reg.deviceToken,
          platform: "ios",
          pushType: "alert",
          payload,
          priority: 10,
          collapseId: pushCollapseId(
            reg,
            reg.routing?.desktopId ?? this.attributes().desktopId,
            threadId,
          ),
        });
        if (!this.work.closed && result.unregistered) {
          await this.options.store.removeToken(reg, { kind: "device" });
        }
      }),
    );
  }

  private attributes(): DesktopSessionAttributes {
    return this.options.getAttributes?.() ?? { desktopId: "desktop", desktopName: "Poracode" };
  }
}
