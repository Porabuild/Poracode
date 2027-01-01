import type { RuntimeEvent } from "@/shared/contracts/runtimeEvent";
import type { PersistedRuntimeItem } from "@/shared/ipc/schemas";
import type { OpenCodeEvent } from "@opencode/client";

// A latest-page read subscribes before the host returns the stream heads.
// Keep new starts and their deltas ordered until the store owns the prefix.
// A subsequent read takes over the buffer. A reset invalidates older reads.
export function createRuntimeReplay(
  translate: (id: string, event: RuntimeEvent) => OpenCodeEvent[],
) {
  const reads = new Map<string, { events: RuntimeEvent[]; bytes: number; overflow: boolean }>();
  function receive(id: string, event: RuntimeEvent) {
    const read = reads.get(id);
    if (!read) return translate(id, event);
    if (read.overflow) return [];
    read.bytes +=
      event.type === "content.delta" ? event.delta.length * 2 : JSON.stringify(event).length * 2;
    if (read.bytes > 4 * 1024 * 1024 || read.events.length >= 4096) {
      read.events.length = 0;
      read.overflow = true;
    } else read.events.push(event);
    return [];
  }
  function begin(id: string, publish: (event: OpenCodeEvent) => void, resync: () => void) {
    const read = { ...(reads.get(id) ?? { events: [], bytes: 0, overflow: false }) };
    reads.set(id, read);
    const current = () => reads.get(id) === read;
    const flush = () => {
      if (!current()) return;
      reads.delete(id);
      if (read.overflow) {
        resync();
        return;
      }
      for (const event of read.events)
        for (const translated of translate(id, event)) publish(translated);
    };
    return {
      current,
      align(items: readonly PersistedRuntimeItem[], active: boolean) {
        // When the read also observed a buffered item start, its stream
        // can already contain the initial deltas. Only compare from a
        // known start, never deduplicate arbitrary repeated tokens.
        if (!current() || !read.events.length) return;
        const byId = new Map(items.map((item) => [item.id, item]));
        // The snapshot already contains the turn that owns the last
        // reflected item. An earlier completion must not close that turn.
        const reflected = read.events.findLastIndex((e) => "itemId" in e && byId.has(e.itemId));
        let through = read.events.findLastIndex(
          (e, i) => i <= reflected && (e.type === "turn.started" || e.type === "turn.completed"),
        );
        let settled: Extract<RuntimeEvent, { type: "turn.completed" }> | undefined;
        if (!active && reflected >= 0) {
          // A queued turn can start after this idle snapshot. Keep its
          // entire suffix and deliver just the settled status separately.
          const next = read.events.findIndex((e, i) => i > reflected && e.type === "turn.started");
          through = next < 0 ? read.events.length - 1 : next - 1;
          const end = read.events.findLast((e, i) => i <= through && e.type === "turn.completed");
          if (end?.type === "turn.completed") settled = end;
        }
        const offsets = new Map<string, number>();
        read.events = read.events.filter((event, index) => {
          if (
            index <= through &&
            (event.type === "turn.started" ||
              event.type === "turn.completed" ||
              event.type === "error" ||
              "itemId" in event)
          )
            return false;
          if (!("itemId" in event)) return true;
          const item = byId.get(event.itemId);
          if (!item) return true;
          if (item.state === "completed") return false;
          if (event.type === "item.started") {
            offsets.set(event.itemId, 0);
            return false;
          }
          if (
            event.type !== "content.delta" ||
            (event.stream !== "assistant_text" && event.stream !== "reasoning_text")
          )
            return true;
          const offset = offsets.get(event.itemId);
          if (offset === undefined) return true;
          const text = item.streams[event.stream];
          if (!event.replace && text?.startsWith(event.delta, offset)) {
            offsets.set(event.itemId, offset + event.delta.length);
            return false;
          }
          offsets.delete(event.itemId);
          return true;
        });
        return settled;
      },
      finish() {
        // The generated client consumes the response on the current microtask
        // chain. Keep later arrivals behind the buffered events until it does.
        if (read.events.length) setTimeout(flush, 0);
        else flush();
      },
    };
  }
  return { receive, begin, reset: (id: string) => reads.delete(id), clear: () => reads.clear() };
}
