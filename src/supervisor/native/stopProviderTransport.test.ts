import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderTransportProcess } from "@/shared/native/providerTransportClient";
import { stopProviderTransport } from "@/shared/native/stopProviderTransport";

function makeChild() {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn<(_signal?: NodeJS.Signals | number) => boolean>(() => true),
  });
  return child as unknown as ProviderTransportProcess & typeof child;
}

afterEach(() => vi.useRealTimers());

describe("stopProviderTransport", () => {
  it("sends SIGTERM and waits for confirmed exit", async () => {
    const child = makeChild();
    const stopping = stopProviderTransport(child);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    child.exitCode = 0;
    child.emit("exit", 0, null);
    await expect(stopping).resolves.toBeUndefined();
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.listenerCount("exit")).toBe(0);
    expect(child.listenerCount("close")).toBe(0);
  });

  it("escalates through native SIGKILL after the graceful deadline", async () => {
    vi.useFakeTimers();
    const child = makeChild();
    const stopping = stopProviderTransport(child);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    child.signalCode = "SIGKILL";
    child.emit("exit", null, "SIGKILL");
    await expect(stopping).resolves.toBeUndefined();
  });

  it("rejects after both bounded deadlines without killing the helper process", async () => {
    vi.useFakeTimers();
    const child = makeChild();
    const settled = stopProviderTransport(child).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(settled).resolves.toMatchObject({
      message: expect.stringContaining("did not confirm exit after SIGKILL"),
    });
    expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(child.listenerCount("exit")).toBe(0);
    expect(child.listenerCount("close")).toBe(0);
  });

  it("does not signal an already exited provider", async () => {
    const child = makeChild();
    child.exitCode = 0;
    await expect(stopProviderTransport(child)).resolves.toBeUndefined();
    expect(child.kill).not.toHaveBeenCalled();
  });
});
