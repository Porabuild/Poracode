import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  start: vi.fn<(...args: unknown[]) => unknown>(),
  stop: vi.fn<(...args: unknown[]) => unknown>(),
}));
vi.mock("@/shared/native/providerTransportClient", () => ({
  startOneShotTransport: mocks.start,
}));
vi.mock("@/shared/native/stopProviderTransport", () => ({
  stopProviderTransport: mocks.stop,
}));

import { spawnAndAwaitExit } from "./spawn";

function fakeChild() {
  return Object.assign(new EventEmitter(), {
    pid: 2_147_483_647,
    providerPid: 2_147_483_647,
    messages: new EventEmitter(),
  });
}

describe("spawnAndAwaitExit native reap failure", () => {
  it("rejects truthfully when the native helper cannot confirm process exit", async () => {
    vi.useFakeTimers();
    try {
      mocks.start.mockReturnValue({ child: fakeChild(), ready: Promise.resolve() });
      mocks.stop.mockRejectedValue(new Error("native helper remained alive"));
      const pending = spawnAndAwaitExit("wedged-extractor", [], {
        timeoutMs: 20,
        label: "wedged extraction",
      });
      pending.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(20);
      await expect(pending).rejects.toThrow(
        /wedged extraction timed out after 20ms and could not be confirmed exited after SIGKILL/u,
      );
      expect(mocks.stop).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
