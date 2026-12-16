import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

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
    pid: 123,
    providerPid: undefined,
    messages: new EventEmitter(),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.stop.mockResolvedValue(undefined);
});
afterEach(() => vi.useRealTimers());

it.each(["success", "nonzero", "spawn-error", "abort"] as const)(
  "clears the deadline after %s and does not stop an already-settled process",
  async (completion) => {
    const child = fakeChild();
    mocks.start.mockReturnValue({ child, ready: Promise.resolve() });
    const controller = new AbortController();
    const work = spawnAndAwaitExit("fixture", [], {
      timeoutMs: 1_000,
      signal: controller.signal,
    });
    const outcome = work.then(
      () => "resolved",
      () => "rejected",
    );
    if (completion === "abort") controller.abort();
    else if (completion === "spawn-error") child.emit("error", new Error("ENOENT"));
    else child.emit("close", completion === "success" ? 0 : 1);
    expect(await outcome).toBe(completion === "success" ? "resolved" : "rejected");
    expect(mocks.stop).toHaveBeenCalledTimes(completion === "abort" ? 1 : 0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.stop).toHaveBeenCalledTimes(completion === "abort" ? 1 : 0);
  },
);
