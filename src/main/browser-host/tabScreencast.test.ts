import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostBrowserCdp } from "@/shared/host/browser/types";
import { subscribeTabScreencast, type ScreencastFrame } from "./tabScreencast";

function createCdp() {
  const calls: string[] = [];
  const handlers = new Map<string, (params: unknown) => void>();
  let session = 0;
  const cdp = {
    attached: true,
    failStart: false,
    attach: async () => {},
    detach: () => {},
    isAttached: () => cdp.attached,
    send: async (method: string, params?: Record<string, unknown>) => {
      if (method === "Page.startScreencast") {
        if (cdp.failStart) throw new Error("refused");
        calls.push(`start ${String(params?.maxWidth)}`);
      } else if (method === "Page.stopScreencast") calls.push("stop");
      else calls.push(`ack ${String(params?.sessionId)}`);
    },
    on: (method: string, next: (params: unknown) => void) => {
      handlers.set(method, next);
      return () => {
        if (handlers.get(method) === next) handlers.delete(method);
      };
    },
  };
  return {
    cdp: cdp satisfies HostBrowserCdp,
    calls,
    push: (data: string) =>
      handlers.get("Page.screencastFrame")?.({ data, sessionId: ++session, metadata: {} }),
    detach: () => handlers.get("Inspector.detached")?.({}),
    listening: () => handlers.size > 0,
  };
}

const sink = () => vi.fn<(frame: ScreencastFrame) => void>();

describe("subscribeTabScreencast", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("shares one screencast, replays the last frame, and stops with the last watcher", async () => {
    const { cdp, calls, push, listening } = createCdp();
    const first = sink();
    const second = sink();
    const stopFirst = await subscribeTabScreencast(cdp, { maxSize: 960, onFrame: first });
    push("one");
    const stopSecond = await subscribeTabScreencast(cdp, { maxSize: 960, onFrame: second });
    expect(second).toHaveBeenCalledExactlyOnceWith({ data: "one", metadata: {} });
    push("two");
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(2);
    stopFirst();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["start 960", "ack 1", "ack 2"]);
    stopSecond();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.at(-1)).toBe("stop");
    expect(listening()).toBe(false);
  });

  it("restarts at the size the largest watcher needs", async () => {
    const { cdp, calls } = createCdp();
    await subscribeTabScreencast(cdp, { maxSize: 960, onFrame: sink() });
    const stopMirror = await subscribeTabScreencast(cdp, { maxSize: 1280, onFrame: sink() });
    stopMirror();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["start 960", "stop", "start 1280", "stop", "start 960"]);
  });

  it("spaces acknowledgements unless a watcher wants every frame", async () => {
    const { cdp, calls, push } = createCdp();
    await subscribeTabScreencast(cdp, { maxSize: 960, minIntervalMs: 67, onFrame: sink() });
    for (const frame of ["a", "b", "c"]) push(frame);
    expect(calls).toEqual(["start 960", "ack 1"]);
    await vi.advanceTimersByTimeAsync(67);
    expect(calls).toEqual(["start 960", "ack 1", "ack 2"]);
    await vi.advanceTimersByTimeAsync(67);
    expect(calls.at(-1)).toBe("ack 3");
    await subscribeTabScreencast(cdp, { maxSize: 960, onFrame: sink() });
    push("d");
    push("e");
    expect(calls.slice(-2)).toEqual(["ack 4", "ack 5"]);
  });

  it("starts again after a failed start or a detached debugger", async () => {
    const { cdp, calls, push } = createCdp();
    cdp.failStart = true;
    await expect(subscribeTabScreencast(cdp, { maxSize: 960, onFrame: sink() })).rejects.toThrow(
      "refused",
    );
    cdp.failStart = false;
    const stop = await subscribeTabScreencast(cdp, { maxSize: 960, onFrame: sink() });
    cdp.attached = false;
    stop();
    await vi.advanceTimersByTimeAsync(0);
    cdp.attached = true;
    const next = sink();
    await subscribeTabScreencast(cdp, { maxSize: 960, onFrame: next });
    push("fresh");
    expect(calls).toEqual(["start 960", "start 960", "ack 1"]);
    expect(next).toHaveBeenCalledOnce();
  });

  it("restarts for every watcher when the debugger reattached unnoticed", async () => {
    const { cdp, calls, push, detach } = createCdp();
    const mirror = sink();
    const onEnded = vi.fn<() => void>();
    await subscribeTabScreencast(cdp, { maxSize: 960, onFrame: mirror, onEnded });
    detach();
    expect(onEnded).toHaveBeenCalledOnce();
    await subscribeTabScreencast(cdp, { maxSize: 960, onFrame: sink() });
    push("fresh");
    expect(calls).toEqual(["start 960", "start 960", "ack 1"]);
    expect(mirror).toHaveBeenCalledOnce();
  });

  it("tells the other watchers when a restart fails", async () => {
    const { cdp } = createCdp();
    const onEnded = vi.fn<() => void>();
    const watcher = { maxSize: 960, onFrame: sink(), onEnded };
    const larger = { maxSize: 1280, onFrame: sink() };
    await subscribeTabScreencast(cdp, watcher);
    cdp.failStart = true;
    await expect(subscribeTabScreencast(cdp, larger)).rejects.toThrow("refused");
    expect(onEnded).toHaveBeenCalledOnce();
    cdp.failStart = false;
    const stopLarger = await subscribeTabScreencast(cdp, larger);
    cdp.failStart = true;
    stopLarger();
    await vi.advanceTimersByTimeAsync(0);
    expect(onEnded).toHaveBeenCalledTimes(2);
  });
});
