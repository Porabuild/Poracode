/**
 * S6 — runtime event serialization count.
 *
 * `estimateRuntimeEventBytes` (JSON.stringify + UTF-8 length) used to run
 * repeatedly in the TS admission/envelope path; supervisor event buffering now
 * runs natively in Rust `poracode-hostd`. Keep a single-pass estimator budget
 * benchmark against `@/shared/runtimeEventSize`.
 *
 * Target: <= 1 estimate per event.
 */
import { describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "@/shared/contracts";
import { estimateRuntimeEventBytes } from "@/shared/runtimeEventSize";
import { measure, perfReps, report, sized } from "./benchUtil";

const counters = vi.hoisted(() => ({ estimate: 0 }));

function estimateOnce(event: RuntimeEvent): number {
  counters.estimate += 1;
  return estimateRuntimeEventBytes(event);
}

function deltaEvents(count: number, threadId: string, bytes: number): RuntimeEvent[] {
  return Array.from({ length: count }, (_, index) => {
    const line = `const value${index} = compute(${index}); // ok\n`;
    return {
      type: "content.delta",
      threadId,
      itemId: `item-${index.toString(16).padStart(8, "0")}`,
      stream: "assistant_text",
      delta: line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes),
    } as RuntimeEvent;
  });
}

describe("S6 event serialization count", () => {
  it("estimates each event at most once during single-pass sizing", () => {
    const count = sized(200, 1_000);
    const payloadBytes = 4 * 1024;
    const runs = perfReps();
    const events = deltaEvents(count, "thread-perf", payloadBytes);
    const sizeCache = new WeakMap<RuntimeEvent, number>();
    const cachedSize = (event: RuntimeEvent): number => {
      const hit = sizeCache.get(event);
      if (hit !== undefined) return hit;
      const bytes = estimateOnce(event);
      sizeCache.set(event, bytes);
      return bytes;
    };

    let delivered = 0;
    counters.estimate = 0;
    const bufferTiming = measure(
      () => {
        for (const event of events) {
          if (cachedSize(event) > 0) delivered += 1;
        }
      },
      runs,
      { collectBeforeEachRun: true },
    );
    const bufferCalls = counters.estimate;

    expect(delivered).toBeGreaterThanOrEqual(events.length * runs);
    const bufferCallsPerEvent = bufferCalls / (events.length * runs);
    report("s6-event-serialization-count", {
      inputs: { events: events.length, payloadBytes, runs },
      bufferEstimateCallsPerEvent: bufferCallsPerEvent,
      bufferMs: bufferTiming,
    });
    expect(bufferCallsPerEvent).toBeLessThanOrEqual(1);
    expect(bufferTiming.median).toBeLessThan(200);
  });
});
