/**
 * R6a — runtime event queue admission size estimate.
 *
 * Production expression before Phase 1 (`src/renderer/state/runtimeEventQueue.ts`,
 * `stampQueuedEvent`): `textEncoder.encode(JSON.stringify(event)).byteLength`.
 *
 * Baseline (RESULTS.md, µs per content.delta event): 64 B = 0.373,
 * 4 KiB = 3.11, 256 KiB = 185. The cost is proportional to the delta size and
 * runs once per admitted event.
 *
 * After R6 the estimator walks string lengths and primitives only. The tests
 * below keep the exact serialization as the accuracy control and assert the
 * per-event budget.
 */
import { describe, expect, it } from "vitest";
import type { RuntimeEvent } from "@/shared/contracts";
import { estimateRuntimeEventBytes } from "@/renderer/state/runtimeEventQueue";
import { measure, perfReps, report, sized } from "./benchUtil";

const textEncoder = new TextEncoder();
const ESTIMATE_BUDGET_US = 10;
const ACCURACY_RATIO_MAX = 2;

function originalBytes(event: RuntimeEvent): number {
  return textEncoder.encode(JSON.stringify(event)).byteLength;
}

function deltaEvent(textBytes: number, seed: number, char = "x"): RuntimeEvent {
  const line = `const value${seed} = compute(${seed}); // ok\n`;
  const body = char === "x" ? line : char.repeat(line.length);
  const delta = body.repeat(Math.ceil(textBytes / line.length)).slice(0, textBytes);
  return {
    type: "content.delta",
    threadId: "thread-0123456789abcdef",
    itemId: `item-${seed.toString(16).padStart(8, "0")}`,
    stream: "assistant_text",
    delta,
  } as RuntimeEvent;
}

describe("R6a admission size estimate", () => {
  it("estimates event size without serializing inside the per-event budget", () => {
    const runs = perfReps();
    const cases = [
      {
        label: "64B",
        size: 64,
        events: sized(64, 256),
        budgetUs: 4,
        baselineUs: 0.373,
      },
      {
        label: "4KiB",
        size: 4 * 1024,
        events: sized(16, 64),
        budgetUs: 25,
        baselineUs: 3.11,
      },
      {
        label: "256KiB",
        size: 256 * 1024,
        events: sized(8, 16),
        budgetUs: ESTIMATE_BUDGET_US,
        baselineUs: 185,
      },
    ];

    const output: Record<string, unknown> = {};
    for (const testCase of cases) {
      const events = Array.from({ length: testCase.events }, (_, index) =>
        deltaEvent(testCase.size, index),
      );
      const exact = measure(
        () => {
          for (const event of events) originalBytes(event);
        },
        runs,
        { collectBeforeEachRun: true },
      );
      const estimated = measure(
        () => {
          for (const event of events) estimateRuntimeEventBytes(event);
        },
        runs,
        { collectBeforeEachRun: true },
      );
      const totals = events.reduce(
        (sum, event) => ({
          exact: sum.exact + originalBytes(event),
          estimated: sum.estimated + estimateRuntimeEventBytes(event),
        }),
        { exact: 0, estimated: 0 },
      );
      const ratio = totals.estimated / totals.exact;
      const perEvent = {
        exactUs: (exact.median * 1000) / events.length,
        estimatedUs: (estimated.median * 1000) / events.length,
      };
      output[testCase.label] = {
        inputs: { sizeBytes: testCase.size, eventsPerRun: events.length, runs },
        baselineExactUsPerEvent: testCase.baselineUs,
        budgetUsPerEvent: testCase.budgetUs,
        measuredUsPerEvent: perEvent,
        speedup: perEvent.exactUs / Math.max(perEvent.estimatedUs, Number.EPSILON),
        bytes: { ...totals, ratio },
      };
      expect(ratio).toBeGreaterThan(0.9);
      expect(ratio, `${testCase.label} estimate ratio ${ratio.toFixed(2)}`).toBeLessThan(
        ACCURACY_RATIO_MAX,
      );
      expect(
        perEvent.estimatedUs,
        `${testCase.label} estimator median ${perEvent.estimatedUs.toFixed(3)} µs/event exceeded ${testCase.budgetUs}`,
      ).toBeLessThan(testCase.budgetUs);
    }

    report("r6-admission-estimate", { runs, sizes: output });
  });

  it("keeps the byte bound conservative for non-ASCII output", () => {
    const events = Array.from({ length: sized(8, 16) }, (_, index) =>
      deltaEvent(256 * 1024, index, "→"),
    );
    const totals = events.reduce(
      (sum, event) => ({
        exact: sum.exact + originalBytes(event),
        estimated: sum.estimated + estimateRuntimeEventBytes(event),
      }),
      { exact: 0, estimated: 0 },
    );
    const ratio = totals.estimated / totals.exact;
    // Three bytes per UTF-16 unit is an upper bound for BMP text and stays
    // close to the real encoding for the arrow used here.
    expect(ratio).toBeGreaterThan(0.9);
    expect(ratio, `non-ASCII ratio ${ratio.toFixed(2)}`).toBeLessThan(ACCURACY_RATIO_MAX);
    report("r6-admission-estimate-non-ascii", { ...totals, ratio });
  });
});
