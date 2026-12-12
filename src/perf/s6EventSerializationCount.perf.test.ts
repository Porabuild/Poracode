/**
 * S6 — runtime event serialization count.
 *
 * `estimateRuntimeEventBytes` (JSON.stringify + UTF-8 length) used to run four
 * times in the supervisor admission/envelope path and again in the host write
 * queue. RuntimeEventBuffer now estimates each event object once and reuses it;
 * RuntimeWriteQueue also accepts producer estimates.
 *
 * Target: 1 estimate per event in the buffer, 1 in a plain queue enqueue, 0
 * when the queue receives producer estimates.
 */
import { describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "@/shared/contracts";
import { RuntimeEventBuffer } from "@/supervisor/runtime/threadSession/runtimeEventBuffer";
import { RuntimeWriteQueue } from "@/host/db/runtimeWriteQueue";
import { measure, perfReps, report, sized } from "./benchUtil";

const counters = vi.hoisted(() => ({ estimate: 0 }));

vi.mock("@/shared/runtimeEventSize", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/runtimeEventSize")>();
  return {
    ...actual,
    estimateRuntimeEventBytes: (event: RuntimeEvent) => {
      counters.estimate += 1;
      return actual.estimateRuntimeEventBytes(event);
    },
  };
});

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
  it("estimates each event once across the supervisor buffer and host queue", () => {
    const count = sized(200, 1_000);
    const payloadBytes = 4 * 1024;
    const runs = perfReps();
    const events = deltaEvents(count, "thread-perf", payloadBytes);

    let delivered = 0;
    const buffer = new RuntimeEventBuffer(() => {
      delivered += 1;
      return true;
    });
    counters.estimate = 0;
    const bufferTiming = measure(
      () => {
        for (const event of events) buffer.append("thread-perf", event);
        buffer.flush();
      },
      runs,
      { collectBeforeEachRun: true },
    );
    const bufferCalls = counters.estimate;
    buffer.clear();

    const queue = new RuntimeWriteQueue(() => {});
    counters.estimate = 0;
    const queueTiming = measure(
      () => {
        queue.enqueue("thread-perf", events);
      },
      runs,
      { collectBeforeEachRun: true },
    );
    const queueCalls = counters.estimate;

    // Producer estimates (not the mocked estimator) must let the queue skip
    // serializing every event again.
    const producerEstimates = events.map((event) =>
      Buffer.byteLength(JSON.stringify(event), "utf8"),
    );
    const estimatedQueue = new RuntimeWriteQueue(() => {});
    counters.estimate = 0;
    estimatedQueue.enqueue("thread-perf", events, producerEstimates);

    expect(delivered).toBeGreaterThanOrEqual(runs);
    const bufferCallsPerEvent = bufferCalls / (events.length * runs);
    const queueCallsPerEvent = queueCalls / (events.length * runs);
    report("s6-event-serialization-count", {
      inputs: { events: events.length, payloadBytes, runs },
      bufferEstimateCallsPerEvent: bufferCallsPerEvent,
      queueEstimateCallsPerEvent: queueCallsPerEvent,
      estimatedQueueEstimateCalls: counters.estimate,
      bufferMs: bufferTiming,
      queueMs: queueTiming,
    });
    expect(bufferCallsPerEvent).toBeLessThanOrEqual(1);
    expect(queueCallsPerEvent).toBeLessThanOrEqual(1);
    expect(bufferCallsPerEvent + queueCallsPerEvent).toBeLessThanOrEqual(2);
    expect(counters.estimate).toBe(0);
    expect(bufferTiming.median + queueTiming.median).toBeLessThan(200);
  });
});
