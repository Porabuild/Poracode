import { readDatabaseAsync } from "@/host/db/asyncReads";
import { getAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import type { DatabaseReadResult } from "@/host/db/databaseReadOperations";
export type NotificationInfo = DatabaseReadResult<"notificationInfo">;
export type NotificationLookup = (id: string) => NotificationInfo | Promise<NotificationInfo>;

// Desktop notification and push dispatch consume the same event synchronously.
// Share the native read for that turn only. Never cache across profile changes.
const requests = new WeakMap<object, Map<string, Promise<NotificationInfo>>>();
export function readNotificationInfo(id: string) {
  const owner = getAsyncDatabaseWrites();
  if (!owner) return Promise.resolve(null);
  let turn = requests.get(owner);
  if (!turn) {
    turn = new Map();
    requests.set(owner, turn);
    queueMicrotask(() => requests.delete(owner));
  }
  const lookup = turn.get(id) ?? readDatabaseAsync("notificationInfo", [id]);
  turn.set(id, lookup);
  return lookup;
}
