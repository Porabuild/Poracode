import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostBrowserCdp } from "@/shared/host/browser/types";
import { readAgentVisionFeed } from "./agentVisionFeed";

function setup({ failStart = false } = {}) {
  const calls: string[] = [];
  const handlers = new Map<string, (params: unknown) => void>();
  const cdp: HostBrowserCdp = {
    attach: async () => {},
    detach: () => {},
    isAttached: () => true,
    send: async (method) => {
      calls.push(method);
      if (failStart && method === "Page.startScreencast") throw new Error("refused");
    },
    on: (method, next) => {
      handlers.set(method, next);
      return () => {
        handlers.delete(method);
      };
    },
  };
  const capture = vi
    .fn<(viewportOnly: boolean) => Promise<string | null>>()
    .mockImplementation(async () => `shot ${capture.mock.calls.length}`);
  const state = { hidden: false };
  const read = () => readAgentVisionFeed(cdp, { capture, cursorHidden: () => state.hidden });
  /** Read the way the host does for a live stream. */
  const stream = async (ms: number) => {
    let last: string | null = null;
    for (let t = 0; t < ms; t += 50) {
      await vi.advanceTimersByTimeAsync(50);
      last = await read();
    }
    return last;
  };
  return {
    calls,
    capture,
    state,
    read,
    stream,
    push: (data: string) =>
      handlers.get("Page.screencastFrame")?.({ data, sessionId: 1, metadata: {} }),
    detach: () => handlers.get("Inspector.detached")?.({}),
  };
}

const image = (data: string) => `data:image/jpeg;base64,${data}`;

describe("readAgentVisionFeed", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("takes screenshots for a slow reader without starting a screencast", async () => {
    const { calls, capture, read } = setup();
    for (let i = 0; i < 3; i++) {
      await read();
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(capture).toHaveBeenCalledTimes(3);
    expect(calls).toEqual([]);
  });

  it("serves pushed frames, confirms the page once it is still, and releases", async () => {
    const { calls, capture, push, stream } = setup();
    await stream(200);
    push("one");
    capture.mockClear();
    await expect(stream(100)).resolves.toBe(image("one"));
    expect(capture).not.toHaveBeenCalled();
    // The screencast may have dropped the final frame.
    await expect(stream(200)).resolves.toBe("shot 1");
    expect(capture).toHaveBeenCalledExactlyOnceWith(true);
    await stream(1500);
    expect(capture).toHaveBeenCalledOnce();
    push("two");
    await expect(stream(50)).resolves.toBe(image("two"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls.at(-1)).toBe("Page.stopScreencast");
  });

  it("keeps taking screenshots when the screencast cannot start", async () => {
    const { capture, stream } = setup({ failStart: true });
    await stream(500);
    expect(capture.mock.calls.length).toBeGreaterThanOrEqual(10);
  });

  it("skips frames without the cursor and confirms afterwards", async () => {
    const { capture, push, read, state, stream } = setup();
    await stream(200);
    push("with cursor");
    await stream(400);
    capture.mockClear();
    state.hidden = true;
    push("without cursor");
    await expect(read()).resolves.toBeNull();
    state.hidden = false;
    await expect(stream(50)).resolves.toBe("shot 1");
  });

  it("resumes the screencast after the debugger detached between reads", async () => {
    const { calls, detach, push, stream } = setup();
    await stream(200);
    push("one");
    await stream(50);
    detach();
    await stream(100);
    expect(calls.filter((method) => method === "Page.startScreencast")).toHaveLength(2);
    push("two");
    await expect(stream(50)).resolves.toBe(image("two"));
  });

  it("never answers a failed capture with a picture from an earlier activity", async () => {
    const { capture, push, read, stream } = setup();
    await expect(read()).resolves.toBe("shot 1");
    await vi.advanceTimersByTimeAsync(60_000);
    capture.mockResolvedValueOnce(null);
    await expect(read()).resolves.toBeNull();
    await stream(200);
    push("one");
    await stream(50);
    // This capture outlives the feed it started in.
    const slow = Promise.withResolvers<string | null>();
    capture.mockReturnValueOnce(slow.promise);
    await vi.advanceTimersByTimeAsync(400);
    const pending = read();
    await vi.advanceTimersByTimeAsync(60_000);
    slow.resolve("late");
    await expect(pending).resolves.toBe("late");
    capture.mockResolvedValueOnce(null);
    await expect(read()).resolves.toBeNull();
  });
});
