import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenCodeClient, V2Event } from "./clientTypes";
import { subscribeOpenCodeServerEvents, waitForOpenCodeServerEvents } from "./eventHub";

function streamHarness() {
  let deliver: ((event: V2Event) => void) | undefined;
  const queued: V2Event[] = [];
  let activity: (() => void) | undefined;
  const signals: AbortSignal[] = [];
  const client = {
    event: {
      async *subscribe({ signal, onActivity }: { signal: AbortSignal; onActivity: () => void }) {
        signals.push(signal);
        activity = onActivity;
        while (!signal.aborted) {
          const event =
            queued.shift() ??
            (await new Promise<V2Event>((resolve) => {
              deliver = resolve;
              signal.addEventListener(
                "abort",
                () => resolve({ type: "server.connected" } as V2Event),
                { once: true },
              );
            }));
          deliver = undefined;
          if (signal.aborted) return;
          yield event;
        }
      },
    },
  } as unknown as OpenCodeClient;
  return {
    client,
    signals,
    heartbeat: () => activity?.(),
    push(event: V2Event) {
      if (deliver) {
        const send = deliver;
        deliver = undefined;
        send(event);
      } else {
        queued.push(event);
      }
    },
  };
}

afterEach(() => vi.useRealTimers());

describe("OpenCode event stream readiness", () => {
  it("waits for server.connected and shares readiness with later sessions", async () => {
    const { client, push } = streamHarness();
    const stop = subscribeOpenCodeServerEvents({
      client,
      subscription: { sessionId: () => "s", onEvent: () => {} },
    });
    try {
      let ready = false;
      const waiting = waitForOpenCodeServerEvents(client).then(() => {
        ready = true;
      });
      await Promise.resolve();
      expect(ready).toBe(false);
      push({ id: "connected", created: 1, type: "server.connected", data: {} } as V2Event);
      await waiting;
      await expect(waitForOpenCodeServerEvents(client)).resolves.toBeUndefined();
    } finally {
      stop();
    }
  });

  it("rejects pending admission when disposed", async () => {
    const { client } = streamHarness();
    const stop = subscribeOpenCodeServerEvents({
      client,
      subscription: { sessionId: () => "s", onEvent: () => {} },
    });
    const waiting = waitForOpenCodeServerEvents(client);
    stop();
    await expect(waiting).rejects.toThrow("closed");
  });

  it("bounds the wait when a connection never opens", async () => {
    vi.useFakeTimers();
    const { client } = streamHarness();
    const stop = subscribeOpenCodeServerEvents({
      client,
      subscription: { sessionId: () => "s", onEvent: () => {} },
    });
    await Promise.all([
      expect(waitForOpenCodeServerEvents(client)).rejects.toThrow("timed out"),
      vi.advanceTimersByTimeAsync(15_000),
    ]);
    stop();
  });
});

it("keeps native 15-second keepalives connected and gates reconnection on recovery", async () => {
  vi.useFakeTimers();
  const { client, push, signals, heartbeat } = streamHarness();
  let finishRecovery: (() => void) | undefined;
  const onReconnect = vi.fn<() => Promise<void>>(
    () =>
      new Promise<void>((resolve) => {
        finishRecovery = resolve;
      }),
  );
  const stop = subscribeOpenCodeServerEvents({
    client,
    subscription: { sessionId: () => "s", onEvent: () => {}, onReconnect },
  });
  try {
    push({ type: "server.connected" } as V2Event);
    await waitForOpenCodeServerEvents(client);
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(15_001);
      heartbeat();
      expect(signals[0]!.aborted).toBe(false);
    }
    expect(signals).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(45_250);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals).toHaveLength(2);
    let ready = false;
    const waiting = waitForOpenCodeServerEvents(client).then(() => {
      ready = true;
    });
    push({ type: "server.connected" } as V2Event);
    await vi.advanceTimersByTimeAsync(0);
    expect(onReconnect).toHaveBeenCalledOnce();
    expect(ready).toBe(false);
    finishRecovery!();
    await waiting;
    expect(ready).toBe(true);
  } finally {
    stop();
  }
});

it("admits the stream when one session's recovery fails", async () => {
  const { client, push } = streamHarness();
  const goodReconnect = vi.fn<() => Promise<void>>(async () => {});
  const badReconnect = vi.fn<() => Promise<void>>(async () => {
    throw new Error("session deleted");
  });
  const stopGood = subscribeOpenCodeServerEvents({
    client,
    subscription: { sessionId: () => "good", onEvent: () => {}, onReconnect: goodReconnect },
  });
  const stopBad = subscribeOpenCodeServerEvents({
    client,
    subscription: { sessionId: () => "bad", onEvent: () => {}, onReconnect: badReconnect },
  });
  try {
    push({ type: "server.connected" } as V2Event);
    await waitForOpenCodeServerEvents(client);
    // Second connection triggers per-session reconcile; the failing session
    // must not wedge admission for the healthy one.
    push({ type: "server.connected" } as V2Event);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await waitForOpenCodeServerEvents(client);
    expect(goodReconnect).toHaveBeenCalled();
    expect(badReconnect).toHaveBeenCalled();
  } finally {
    stopGood();
    stopBad();
  }
});

it("fans out experimental.job.updated events to matching and descendant-accepting subscribers", async () => {
  const { client, push } = streamHarness();
  const ownerEvents: V2Event[] = [];
  const otherEvents: V2Event[] = [];
  const descendantEvents: V2Event[] = [];
  const stopOwner = subscribeOpenCodeServerEvents({
    client,
    subscription: {
      sessionId: () => "ses_owner",
      onEvent: (entry) => ownerEvents.push(entry),
    },
  });
  const stopOther = subscribeOpenCodeServerEvents({
    client,
    subscription: {
      sessionId: () => "ses_other",
      onEvent: (entry) => otherEvents.push(entry),
    },
  });
  const stopDescendant = subscribeOpenCodeServerEvents({
    client,
    subscription: {
      sessionId: () => "ses_parent",
      acceptsEvent: (entry) =>
        entry.type === "experimental.job.updated" && entry.data.info.id === "sh_desc",
      onEvent: (entry) => descendantEvents.push(entry),
    },
  });
  try {
    push({ type: "server.connected" } as V2Event);
    await waitForOpenCodeServerEvents(client);

    const ownerJob = {
      id: "evt-job-owner",
      created: 2,
      type: "experimental.job.updated",
      data: {
        info: {
          kind: "shell",
          id: "sh_owner",
          sessionID: "ses_owner",
          status: "running",
          time: { started: 10 },
          shellID: "sh_owner",
          command: "sleep 1",
        },
      },
    } as unknown as V2Event;
    const descendantJob = {
      id: "evt-job-desc",
      created: 3,
      type: "experimental.job.updated",
      data: {
        info: {
          kind: "shell",
          id: "sh_desc",
          sessionID: "ses_child",
          status: "running",
          time: { started: 20 },
          shellID: "sh_desc",
          command: "sleep 2",
        },
      },
    } as unknown as V2Event;

    push(ownerJob);
    push(descendantJob);
    await vi.waitFor(() => {
      expect(ownerEvents).toHaveLength(1);
      expect(descendantEvents).toHaveLength(1);
    });
    expect(ownerEvents[0]).toEqual(ownerJob);
    expect(descendantEvents[0]).toEqual(descendantJob);
    expect(otherEvents).toEqual([]);
  } finally {
    stopOwner();
    stopOther();
    stopDescendant();
  }
});
