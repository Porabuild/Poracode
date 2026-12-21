// The attached host uses the desktop loopback. Paired hosts use their connection key.
// Only mounted views subscribe, and a burst during a read costs one trailing read.
type Host = string | undefined;
const listeners = new Map<Host, Set<(id?: string) => void>>();

export function notifyScheduleChanges(host: Host, event?: unknown): void {
  const subscribers = listeners.get(host);
  if (!subscribers) return;
  let id: string | undefined;
  if (event !== undefined) {
    if (!event || typeof event !== "object") return;
    const { type, scheduleId } = event as { type?: unknown; scheduleId?: unknown };
    if (
      type !== "schedule-run-updated" &&
      type !== "schedule-upserted" &&
      type !== "schedule-updated" &&
      type !== "schedule-deleted"
    )
      return;
    if (typeof scheduleId === "string") id = scheduleId;
  }
  for (const notify of subscribers) notify(id);
}

export function subscribeScheduleChanges(
  host: Host,
  read: () => Promise<void>,
  scheduleId?: string,
) {
  const subscribers = listeners.get(host) ?? new Set();
  listeners.set(host, subscribers);
  let pending = false;
  let busy = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const notify = (id?: string) => {
    if (scheduleId && id && scheduleId !== id) return;
    pending = true;
    if (busy) return;
    busy = true;
    timer = setTimeout(() => {
      pending = false;
      void read().finally(() => {
        busy = false;
        if (pending && subscribers.has(notify)) notify();
      });
    }, 100);
  };
  subscribers.add(notify);
  return () => {
    clearTimeout(timer);
    subscribers.delete(notify);
    if (!subscribers.size) listeners.delete(host);
  };
}
