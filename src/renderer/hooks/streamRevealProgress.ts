import { createContext } from "react";
import type { RuntimeEvent } from "@/shared/contracts";
import {
  INITIAL_STREAM_REVEAL_RATE,
  advanceStreamReveal,
  streamArrivalRate,
  type StreamRevealState,
} from "@/shared/streamReveal";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeChatItem";

const MAX_PROGRESS_ENTRIES = 500;

export interface StreamRevealProgressEntry {
  shown: number;
  velocity: number;
  arrivalRate: number;
  targetLength: number;
  lastChunkTime: number;
  lastUpdatedAt: number;
}

const progressEntries = new Map<string, StreamRevealProgressEntry>();

export const SuppressInitialStreamReveal = createContext(false);

export function streamRevealKey(
  threadId: string,
  itemId: string,
  stream: "assistant_text" | "reasoning_text",
): string {
  return `${threadId}\0${itemId}\0${stream}`;
}

const STREAM_REVEAL_SEGMENT_MARK = "\0seg:";

export function streamRevealSegmentKey(baseKey: string, segmentIndex: number): string {
  return `${baseKey}${STREAM_REVEAL_SEGMENT_MARK}${segmentIndex}`;
}

export function streamRevealPaintScope(key: string): string {
  const mark = key.lastIndexOf(STREAM_REVEAL_SEGMENT_MARK);
  return mark === -1 ? key : key.slice(0, mark);
}

export function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function setProgressEntry(key: string, entry: StreamRevealProgressEntry): void {
  if (progressEntries.has(key)) progressEntries.delete(key);
  progressEntries.set(key, entry);
  if (progressEntries.size > MAX_PROGRESS_ENTRIES) {
    progressEntries.delete(progressEntries.keys().next().value!);
  }
}

export function recordRuntimeStreamEvents(
  threadId: string,
  events: readonly RuntimeEvent[],
  prevItems: Readonly<Record<string, RuntimeChatItem>> | undefined,
  nextItems: Readonly<Record<string, RuntimeChatItem>> | undefined,
  now = nowMs(),
): void {
  const affectedStreams = new Map<
    string,
    { itemId: string; stream: "assistant_text" | "reasoning_text"; replaced: boolean }
  >();

  for (const event of events) {
    if (event.type === "item.completed") {
      for (const stream of ["assistant_text", "reasoning_text"] as const) {
        const baseKey = streamRevealKey(threadId, event.itemId, stream);
        progressEntries.delete(baseKey);
        for (const key of progressEntries.keys()) {
          if (key.startsWith(`${baseKey}\0`)) {
            progressEntries.delete(key);
          }
        }
      }
      affectedStreams.delete(`${event.itemId}\0assistant_text`);
      affectedStreams.delete(`${event.itemId}\0reasoning_text`);
      continue;
    }
    if (
      event.type === "content.delta" &&
      (event.stream === "assistant_text" || event.stream === "reasoning_text")
    ) {
      const mapKey = `${event.itemId}\0${event.stream}`;
      const existing = affectedStreams.get(mapKey);
      if (existing) {
        if (event.replace === true) existing.replaced = true;
      } else {
        affectedStreams.set(mapKey, {
          itemId: event.itemId,
          stream: event.stream,
          replaced: event.replace === true,
        });
      }
    }
  }

  for (const { itemId, stream, replaced } of affectedStreams.values()) {
    const key = streamRevealKey(threadId, itemId, stream);
    const nextItem = nextItems?.[itemId];
    const nextText = nextItem?.streams[stream] ?? "";
    if (!nextItem || nextItem.state === "completed" || nextText.length === 0) {
      progressEntries.delete(key);
      continue;
    }

    const isReplaceOrRetained = replaced || nextItem.streamRetention?.[stream] !== undefined;
    const existing = progressEntries.get(key);

    if (isReplaceOrRetained) {
      setProgressEntry(key, {
        shown: nextText.length,
        velocity: 0,
        arrivalRate: INITIAL_STREAM_REVEAL_RATE,
        targetLength: nextText.length,
        lastChunkTime: 0,
        lastUpdatedAt: now,
      });
      continue;
    }

    if (!existing) {
      const prevLen = prevItems?.[itemId]?.streams[stream]?.length ?? 0;
      setProgressEntry(key, {
        shown: prevLen,
        velocity: 0,
        arrivalRate: INITIAL_STREAM_REVEAL_RATE,
        targetLength: nextText.length,
        lastChunkTime: now,
        lastUpdatedAt: now,
      });
      continue;
    }

    if (nextText.length < existing.targetLength) {
      setProgressEntry(key, {
        shown: nextText.length,
        velocity: 0,
        arrivalRate: INITIAL_STREAM_REVEAL_RATE,
        targetLength: nextText.length,
        lastChunkTime: 0,
        lastUpdatedAt: now,
      });
    } else if (nextText.length > existing.targetLength) {
      const advanced = advanceStreamReveal(
        existing,
        existing.targetLength,
        Math.max(0, (now - existing.lastUpdatedAt) / 1_000),
      );
      const nextArrivalRate =
        existing.lastChunkTime > 0
          ? streamArrivalRate(
              existing.arrivalRate,
              nextText.length - existing.targetLength,
              (now - existing.lastChunkTime) / 1_000,
            )
          : existing.arrivalRate;
      setProgressEntry(key, {
        shown: advanced.shown,
        velocity: advanced.velocity,
        arrivalRate: nextArrivalRate,
        targetLength: nextText.length,
        lastChunkTime: now,
        lastUpdatedAt: now,
      });
    }
  }
}

export function readStreamRevealProgress(
  key: string,
  targetLength: number,
  now = nowMs(),
): StreamRevealProgressEntry | null {
  const entry = progressEntries.get(key);
  if (!entry) return null;
  const clampedTarget = Math.min(entry.targetLength, targetLength);
  const advanced = advanceStreamReveal(
    entry,
    clampedTarget,
    Math.max(0, (now - entry.lastUpdatedAt) / 1_000),
  );
  entry.shown = advanced.shown;
  entry.velocity = advanced.velocity;
  entry.targetLength = clampedTarget;
  entry.lastUpdatedAt = now;
  return { ...entry };
}

export function syncStreamRevealProgress(
  key: string,
  targetLength: number,
  state: StreamRevealState,
  lastChunkTime: number,
  now = nowMs(),
): void {
  if (state.shown <= 0 && !progressEntries.has(key)) return;
  setProgressEntry(key, {
    shown: Math.min(state.shown, targetLength),
    velocity: state.velocity,
    arrivalRate: state.arrivalRate,
    targetLength,
    lastChunkTime,
    lastUpdatedAt: now,
  });
}

export function clearThreadStreamRevealProgress(threadId: string): void {
  const prefix = `${threadId}\0`;
  for (const key of progressEntries.keys()) {
    if (key.startsWith(prefix)) {
      progressEntries.delete(key);
    }
  }
}

export function resetAllStreamRevealProgress(): void {
  progressEntries.clear();
}
