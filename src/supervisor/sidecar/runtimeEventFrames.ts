import type { RuntimeEvent } from "@/shared/contracts";
import type { SidecarRuntimeEvent } from "./sidecarEntry";

/** UTF-16 units per delta slice; JSON escaping expands one to at most 6 bytes. */
const DELTA_SLICE_UNITS = 512 * 1024;
/** Longest string or array kept by successive attempts to clip one event. */
const CLIP_LIMITS = [256 * 1024, 32 * 1024, 4 * 1024, 256];

/**
 * Encode one runtime event as NDJSON lines of at most `maxBytes`. The host
 * stops the whole sidecar on a longer line, so large text is split into several
 * deltas and large tool output is clipped.
 */
export function runtimeEventLines(frame: SidecarRuntimeEvent, maxBytes: number): string[] {
  const encode = (event: RuntimeEvent) => JSON.stringify({ ...frame, event });
  const fits = (line: string) => Buffer.byteLength(line, "utf8") <= maxBytes;
  const whole = encode(frame.event);
  if (fits(whole)) return [whole];
  if (frame.event.type === "content.delta") return splitDelta(frame.event).map(encode);
  for (const limit of CLIP_LIMITS) {
    const line = encode(clip(frame.event, limit) as RuntimeEvent);
    if (fits(line)) return [line];
  }
  return [
    encode({
      type: "warning",
      threadId: frame.event.threadId,
      message: "An update was too large to display.",
      presentation: "notice",
    }),
  ];
}

/** End index of a slice that does not cut a surrogate pair in half. */
function sliceEnd(text: string, end: number): number {
  const last = text.charCodeAt(end - 1);
  return end < text.length && last >= 0xd800 && last <= 0xdbff ? end - 1 : end;
}

function splitDelta(event: Extract<RuntimeEvent, { type: "content.delta" }>): RuntimeEvent[] {
  const { replace, ...rest } = event;
  const events: RuntimeEvent[] = [];
  for (let start = 0; start < event.delta.length;) {
    const end = sliceEnd(event.delta, Math.min(start + DELTA_SLICE_UNITS, event.delta.length));
    events.push({
      ...rest,
      delta: event.delta.slice(start, end),
      // Only the first slice may replace the earlier snapshot.
      ...(start === 0 && replace !== undefined ? { replace } : {}),
    });
    start = end;
  }
  return events;
}

function clip(value: unknown, limit: number): unknown {
  if (typeof value === "string") {
    if (value.length <= limit) return value;
    // A shortened data URL renders as a broken image; leave it out.
    if (value.startsWith("data:")) return undefined;
    const end = sliceEnd(value, limit);
    return `${value.slice(0, end)}\n[truncated ${value.length - end} characters]`;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, limit)
      .map((entry) => clip(entry, limit))
      .filter((entry) => entry !== undefined);
  }
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, clip(entry, limit)]));
}
