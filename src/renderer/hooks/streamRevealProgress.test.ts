import { describe, expect, it } from "vitest";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeChatItem";
import {
  readStreamRevealProgress,
  recordRuntimeStreamEvents,
  streamRevealKey,
  streamRevealSegmentKey,
  syncStreamRevealProgress,
} from "./streamRevealProgress";

function chatItem(id: string, state: RuntimeChatItem["state"], text = ""): RuntimeChatItem {
  return { id, type: "assistant_message", state, streams: { assistant_text: text } };
}

describe("recordRuntimeStreamEvents", () => {
  it("tracks stream growth so late mounts can resume mid-reveal", () => {
    const threadId = "thread-delta";
    const itemId = "item-2";
    const key = streamRevealKey(threadId, itemId, "assistant_text");
    const text = "hello world";

    recordRuntimeStreamEvents(
      threadId,
      [
        {
          type: "content.delta",
          threadId,
          itemId,
          stream: "assistant_text",
          delta: text,
        },
      ],
      {},
      { [itemId]: chatItem(itemId, "updated", text) },
      1_000,
    );

    const progress = readStreamRevealProgress(key, text.length, 1_000);
    expect(progress?.targetLength).toBe(text.length);
  });

  it("removes segment-scoped progress together with the stream on item.completed", () => {
    const threadId = "thread-segments";
    const itemId = "item-1";
    const key = streamRevealKey(threadId, itemId, "assistant_text");
    const segmentKey = streamRevealSegmentKey(key, 0);
    syncStreamRevealProgress(key, 40, { shown: 30, velocity: 10, arrivalRate: 60 }, 0, 100);
    syncStreamRevealProgress(segmentKey, 40, { shown: 20, velocity: 10, arrivalRate: 60 }, 0, 100);
    expect(readStreamRevealProgress(segmentKey, 40, 100)?.shown).toBe(20);

    recordRuntimeStreamEvents(
      threadId,
      [{ type: "item.completed", threadId, itemId }],
      { [itemId]: chatItem(itemId, "updated", "partial") },
      { [itemId]: chatItem(itemId, "completed", "full text") },
      200,
    );

    expect(readStreamRevealProgress(segmentKey, 40, 200)).toBeNull();
    expect(readStreamRevealProgress(key, 40, 200)).toBeNull();
  });
});
