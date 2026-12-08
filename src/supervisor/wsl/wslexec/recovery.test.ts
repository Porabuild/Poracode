import { describe, expect, it } from "vitest";
import {
  WSL_RECOVERY_INVENTORY_PROBE_BUDGET_MS,
  WSL_RECOVERY_INVENTORY_PROBE_CONCURRENCY,
  readWslProcessStartTimes,
} from "./recovery";

describe("WSL recovery inventory identity probing", () => {
  it("bounds many-orphan probing on a slow distro by the shared budget", async () => {
    const pids = Array.from({ length: 256 }, (_, index) => 1_000 + index);
    let active = 0;
    let peak = 0;
    const startedAt = performance.now();
    const evidence = await readWslProcessStartTimes(
      "Ubuntu",
      pids,
      WSL_RECOVERY_INVENTORY_PROBE_BUDGET_MS,
      () => {
        active += 1;
        peak = Math.max(peak, active);
        // A stalled distro: every `/proc` read outlives the budget.
        return new Promise<string | undefined>(() => {});
      },
    );
    const elapsed = performance.now() - startedAt;
    expect(elapsed).toBeLessThan(WSL_RECOVERY_INVENTORY_PROBE_BUDGET_MS + 1_000);
    expect(elapsed).toBeLessThan(WSL_RECOVERY_INVENTORY_PROBE_BUDGET_MS * 2);
    expect(evidence.size).toBe(0);
    // Probes run concurrently but never beyond the fixed cap.
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(WSL_RECOVERY_INVENTORY_PROBE_CONCURRENCY);
  });

  it("returns the evidence it did read before the budget expires", async () => {
    const evidence = await readWslProcessStartTimes("Ubuntu", [10, 11, 12], 1_000, (_, pid) =>
      Promise.resolve(pid === 11 ? "123456" : undefined),
    );
    expect([...evidence.entries()]).toEqual([[11, "123456"]]);
  });
});
