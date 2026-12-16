import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useNativeManagedHostFixture as createNativeManagedHostFixture } from "@/host/managedHost.testFixtures";
import { readChildMediaLease } from "./environmentMediaLease";

const state = vi.hoisted(() => ({ root: "" }));

vi.mock("@/host/db/asyncWrites", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/host/db/asyncWrites")>();
  const fixture = await import("@/host/managedHost.testFixtures");
  const writer = {
    executeOp: <T>(op: string, params: Record<string, unknown>) =>
      fixture.executeNativeManagedHostTestOperation<T>(state.root, op, params),
  };
  return {
    ...actual,
    getAsyncDatabaseWrites: () => (state.root ? writer : null),
  };
});

const managedHost = createNativeManagedHostFixture();
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  state.root = "";
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function child(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const requests: IncomingMessage[] = [];
  const responses: ServerResponse[] = [];
  const server = createServer((req, res) => {
    requests.push(req);
    responses.push(res);
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    port: (server.address() as import("node:net").AddressInfo).port,
    ticket: `pc_media_${"x".repeat(43)}`,
    signal: new AbortController().signal,
    requests,
    responses,
  };
}

function managedRoot(): void {
  const { root } = managedHost();
  state.root = root;
}

async function waitForRequest(
  requests: readonly IncomingMessage[],
  index: number,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (requests.length <= index && Date.now() < deadline) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (requests.length <= index) throw new Error(`Child media request ${index + 1} did not arrive.`);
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
      managedRoot();
      const input = await child((_, res) => {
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
      await expect(
        readChildMediaLease({
          port: input.port,
          ticket: input.ticket,
          signal: input.signal,
        }),
      ).rejects.toMatchObject({ code: "invalid_media_ticket" });
      expect(input.requests).toHaveLength(1);
      expect(input.requests[0]?.url).toBe(
        `/api/files/media?ticket=${encodeURIComponent(input.ticket)}`,
      );
      expect(input.requests[0]?.headers.range).toBe("bytes=0-0");
    }
  });
  it("deadlines a stalled child socket and responds to owned abort without retaining the agent socket", async () => {
    const REAL_WAIT_TIMEOUT_MS = 3_000;
    const CLEANUP_JOIN_TIMEOUT_MS = 5_000;
    managedRoot();
    const firstRequestReached = Promise.withResolvers<true>();
    const secondRequestReached = Promise.withResolvers<true>();
    let requests = 0;
    const input = await child((_req, res) => {
      requests += 1;
      if (requests === 1) firstRequestReached.resolve(true);
      if (requests === 2) secondRequestReached.resolve(true);
      res.writeHead(206, {
        "x-poracode-media-expires-at": new Date(Date.now() + 120_000).toISOString(),
      });
      res.flushHeaders();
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
    const pendingChildResponses = () =>
      input.responses.filter((response) => !response.destroyed && !response.writableEnded).length;
    const waitForChildRequestRelease = async () => {
      const attempts = Math.ceil(REAL_WAIT_TIMEOUT_MS / 10);
      for (let attempt = 0; attempt < attempts && pendingChildResponses() > 0; attempt += 1) {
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
      readChildMediaLease({ port: input.port, ticket: input.ticket, signal: deadlineOwner.signal }),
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
    await waitForRequest(input.requests, 0, REAL_WAIT_TIMEOUT_MS);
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

    const abortOutcome = outcome(
      readChildMediaLease({ port: input.port, ticket: input.ticket, signal: abortOwner.signal }),
    );
    outcomes.add(abortOutcome);
    const secondArrived = await boundedReal(secondRequestReached.promise);
    if (cleaningUp) return;
    if (secondArrived === false) {
      throw new Error(
        `second media lease request did not reach the child within ${REAL_WAIT_TIMEOUT_MS}ms`,
      );
    }
    await waitForRequest(input.requests, 1, REAL_WAIT_TIMEOUT_MS);
    abortOwner.abort();
    const abortResult = await abortOutcome;
    if (cleaningUp) return;
    expect(abortResult).toMatchObject({
      status: "rejected",
      error: { code: "invalid_media_ticket" },
    });
    await waitForChildRequestRelease();
    if (cleaningUp) return;
    expect(pendingChildResponses()).toBe(0);
  });
});
