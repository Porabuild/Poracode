import { bindManagedHost } from "@/host/managedHost";
import { join } from "node:path";
import { z } from "zod";
import { samePushRegistrationIdentity } from "./PushRegistrationToken";
import {
  remotePushRegistrationRoutingSchema,
  remotePushAlertPreferencesSchema,
  type RemotePushRegistration,
  type RemotePushRegistrationRouting,
} from "@/shared/remote";

/** First explicit on-disk format. Files without this field are legacy v0. */
export const PUSH_REGISTRATIONS_FILE_FORMAT_VERSION = 2 as const;

/** Reference to a single token on a device, for APNs 410 pruning. */
export type PushTokenRef =
  | { readonly kind: "device" }
  | { readonly kind: "pushToStart" }
  | { readonly kind: "activity"; readonly activityId: string }
  | { readonly kind: "web" };

const legacyStoredPushRegistrationSchema = z.object({
  deviceId: z.string().min(1),
  platform: z.enum(["ios", "android", "web"]),
  deviceToken: z.string().min(1).optional(),
  pushToStartToken: z.string().min(1).optional(),
  activityTokens: z.record(z.string().min(1), z.string().min(1)),
  webPushSubscription: z
    .object({
      endpoint: z.string().url(),
      expirationTime: z.number().int().nonnegative().nullable(),
      keys: z.object({ p256dh: z.string().min(1), auth: z.string().min(1) }),
    })
    .optional(),
  webAppBasePath: z.string().min(1).optional(),
  appVersion: z.string().min(1).optional(),
  updatedAt: z.number().int().nonnegative(),
});

const storedPushRegistrationSchema = legacyStoredPushRegistrationSchema.extend({
  routing: remotePushRegistrationRoutingSchema.optional(),
  alertPreferences: remotePushAlertPreferencesSchema.optional(),
});

/**
 * A single token record stored for a paired device. `activityTokens` is always
 * present (possibly empty) so callers don't branch on undefined; scalar token
 * fields are optional and preserved across partial upserts. Derived from the
 * persistence schema so the optional shape matches what parsing yields.
 */
export type StoredPushRegistration = z.infer<typeof storedPushRegistrationSchema>;

function routedStorageKey(clientConnectionId: string): string {
  return `routed:${clientConnectionId.toLowerCase()}`;
}

function legacyStorageKey(deviceId: string): string {
  return `legacy:${deviceId}`;
}

/** Stable internal identity used for timers and per-registration state. */
export function pushRegistrationIdentity(registration: StoredPushRegistration): string {
  return registration.routing
    ? routedStorageKey(registration.routing.clientConnectionId)
    : legacyStorageKey(registration.deviceId);
}

export function pushRegistrationsFilePath(baseDir: string): string {
  return join(baseDir, "push-registrations.json");
}

/** Delivery timers need a synchronous view. Only publish rows returned by
 * this owner after an atomic commit. Replacement listeners share this view. */
export class PushRegistrationStore {
  private invoke?: ReturnType<typeof bindManagedHost>;
  private rows = new Map<string, StoredPushRegistration>();
  private tail = Promise.resolve();
  constructor(private readonly root: string) {}

  initialize() {
    this.invoke ??= bindManagedHost(this.root);
    return this.update("list", {});
  }

  private update(
    op: "list" | "upsert" | "remove" | "removeToken",
    params: Record<string, unknown>,
  ) {
    const invoke = this.invoke;
    if (!invoke) throw new Error("Push registration owner is not initialized.");
    const next = this.tail.then(async () => {
      const raw = await invoke(`host.push.${op}`, params);
      invoke.assertActive();
      const rows = storedPushRegistrationSchema.array().parse(raw);
      this.rows = new Map(rows.map((row) => [pushRegistrationIdentity(row), row]));
    });
    this.tail = next.catch(() => {});
    return next;
  }

  upsert(registration: RemotePushRegistration) {
    return this.update("upsert", { registration });
  }

  remove(deviceId: string, routing?: RemotePushRegistrationRouting) {
    return this.update("remove", { deviceId, routing });
  }

  removeToken(sent: StoredPushRegistration, ref: PushTokenRef) {
    return this.update("removeToken", { sent, ref });
  }

  list() {
    this.invoke?.assertActive();
    return [...this.rows.values()];
  }

  getExact(sent: StoredPushRegistration) {
    this.invoke?.assertActive();
    const row = this.rows.get(pushRegistrationIdentity(sent));
    return row && samePushRegistrationIdentity(row, sent) ? row : undefined;
  }
}
