import type { StoredPushRegistration } from "./PushRegistrationStore";

/** A legacy identity must never fall through to another routed installation. */
export function samePushRegistrationIdentity(
  current: StoredPushRegistration,
  sent: StoredPushRegistration,
): boolean {
  return (
    current.deviceId === sent.deviceId &&
    current.platform === sent.platform &&
    current.routing?.clientConnectionId.toLowerCase() ===
      sent.routing?.clientConnectionId.toLowerCase() &&
    current.routing?.desktopId === sent.routing?.desktopId
  );
}
