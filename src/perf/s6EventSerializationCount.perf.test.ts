/**
 * S6 — runtime event serialization count.
 *
 * `estimateRuntimeEventBytes` (JSON.stringify + UTF-8 length) used to run four
 * times in the supervisor admission/envelope path. `RuntimeEventBuffer` now
 * estimates each event object once and reuses it. (The host write queue moved
 * natively to Rust `poracode-hostd` / `poracode-hostdb-writer`; S6 baseline
 * numbers are already recorded.)
 *
 * Target: <= 1 estimate per event in `RuntimeEventBuffer`.
 */
import { describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "@/shared/contracts";
import { RuntimeEventBuffer } from "@/supervisor/runtime/threadSession/runtimeEventBuffer";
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
  it("estimates each event once in the supervisor buffer", () => {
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

    expect(delivered).toBeGreaterThanOrEqual(runs);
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
