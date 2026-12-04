import { Agent, createServer, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readChildMediaLease } from "./environmentMediaLease";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});
async function child(handler: (res: ServerResponse) => void) {
  const server = createServer((_req, res) => handler(res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  cleanups.push(async () => {
    agent.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    port: (server.address() as import("node:net").AddressInfo).port,
    agent,
    ticket: `pc_media_${"x".repeat(43)}`,
    signal: new AbortController().signal,
  };
}

describe("bounded child media lease verification", () => {
  it("refuses redirects, stale/missing expiry and oversized/short/disconnected responses without following another URL", async () => {
    for (const variant of [
      "redirect",
      "missing",
      "stale",
      "oversized",
      "short",
      "disconnect",
    ] as const) {
      const input = await child((res) => {
        res.writeHead(variant === "redirect" ? 302 : 206, {
          location: "http://untrusted.invalid/secret",
          ...(variant === "missing"
            ? {}
            : {
                "x-poracode-media-expires-at": new Date(
                  Date.now() + (variant === "stale" ? -1 : 120_000),
                ).toISOString(),
              }),
          ...(variant === "disconnect" ? { "content-length": "1" } : {}),
        });
        if (variant === "disconnect") {
          res.flushHeaders();
          res.destroy();
        } else res.end(variant === "oversized" ? "too large" : variant === "short" ? "" : "x");
      });
      await expect(readChildMediaLease(input)).rejects.toMatchObject({
        code: "invalid_media_ticket",
      });
    }
  });
  it("deadlines a stalled child socket and responds to owned abort without retaining the agent socket", async () => {
    const REAL_WAIT_TIMEOUT_MS = 3_000;
    const CLEANUP_JOIN_TIMEOUT_MS = 5_000;
    const firstRequestReached = Promise.withResolvers<true>();
    const secondRequestReached = Promise.withResolvers<true>();
    let requests = 0;
    const input = await child(() => {
      requests += 1;
      if (requests === 1) firstRequestReached.resolve(true);
      if (requests === 2) secondRequestReached.resolve(true);
    });
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const deadlineOwner = new AbortController();
    const abortOwner = new AbortController();
    const outcomes = new Set<Promise<unknown>>();
    let cleaningUp = false;
    const realDelay = (ms: number) =>
      new Promise<void>((resolve) => {
        realSetTimeout(resolve, ms);
      });
    const boundedReal = <T>(promise: Promise<T>, timeoutMs = REAL_WAIT_TIMEOUT_MS) => {
      let timeout: ReturnType<typeof realSetTimeout> | undefined;
      const expired = new Promise<false>((resolve) => {
        timeout = realSetTimeout(() => resolve(false), timeoutMs);
      });
      return Promise.race([promise, expired]).finally(() => {
        if (timeout !== undefined) realClearTimeout(timeout);
      });
    };
    const outcome = <T>(promise: Promise<T>, onSettled?: () => void) =>
      promise.then(
        (value) => {
          onSettled?.();
          return { status: "resolved" as const, value };
        },
        (error: unknown) => {
          onSettled?.();
          return { status: "rejected" as const, error };
        },
      );
    const agentSocketCount = () =>
      [...Object.values(input.agent.sockets), ...Object.values(input.agent.freeSockets)].reduce(
        (count, sockets) => count + (sockets?.length ?? 0),
        0,
      );
    const waitForAgentSocketRelease = async () => {
      const attempts = Math.ceil(REAL_WAIT_TIMEOUT_MS / 10);
      for (let attempt = 0; attempt < attempts && agentSocketCount() > 0; attempt += 1) {
        await realDelay(10);
        if (cleaningUp) return;
      }
    };
    const serverCleanup = cleanups.pop();
    if (!serverCleanup) throw new Error("child fixture cleanup missing");
    cleanups.push(async () => {
      cleaningUp = true;
      deadlineOwner.abort();
      abortOwner.abort();
      try {
        const joined = await boundedReal(
          Promise.allSettled([...outcomes]),
          CLEANUP_JOIN_TIMEOUT_MS,
        );
        if (joined === false) {
          throw new Error(
            `media lease cleanup did not join in-flight requests within ${CLEANUP_JOIN_TIMEOUT_MS}ms`,
          );
        }
      } finally {
        vi.useRealTimers();
        await serverCleanup();
      }
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let deadlineSettled = false;
    const deadlineOutcome = outcome(
      readChildMediaLease({ ...input, signal: deadlineOwner.signal }),
      () => {
        deadlineSettled = true;
      },
    );
    outcomes.add(deadlineOutcome);
    const firstArrived = await boundedReal(firstRequestReached.promise);
    if (cleaningUp) return;
    if (firstArrived === false) {
      throw new Error(
        `first media lease request did not reach the child within ${REAL_WAIT_TIMEOUT_MS}ms`,
      );
    }
    await vi.advanceTimersByTimeAsync(4_999);
    if (cleaningUp) return;
    expect(deadlineSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    if (cleaningUp) return;
    const deadlineResult = await deadlineOutcome;
    if (cleaningUp) return;
    expect(deadlineResult).toMatchObject({
      status: "rejected",
      error: { code: "invalid_media_ticket" },
    });

    const abortOutcome = outcome(readChildMediaLease({ ...input, signal: abortOwner.signal }));
    outcomes.add(abortOutcome);
    const secondArrived = await boundedReal(secondRequestReached.promise);
    if (cleaningUp) return;
    if (secondArrived === false) {
      throw new Error(
        `second media lease request did not reach the child within ${REAL_WAIT_TIMEOUT_MS}ms`,
      );
    }
    abortOwner.abort();
    const abortResult = await abortOutcome;
    if (cleaningUp) return;
    expect(abortResult).toMatchObject({
      status: "rejected",
      error: { code: "invalid_media_ticket" },
    });
    await waitForAgentSocketRelease();
    if (cleaningUp) return;
    expect(agentSocketCount()).toBe(0);
  });
});
