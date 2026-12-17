import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  APP_CROSS_HOST_THREAD_READ_TIMEOUT_MS,
  CROSS_HOST_READ_RELAY_MAX_TTL_MS,
  crossHostReadRelayRegistrationSchema,
  crossHostReadRelayResultSchema,
  encodeBoundCrossHostThreadReference,
  encodePortableCrossHostThreadReference,
  parseBoundCrossHostThreadReference,
  type AppCrossHostThreadReadRequest,
  type AppCrossHostThreadReadResult,
  type BoundCrossHostThreadReference,
  type CrossHostReadRelayCancel,
  type CrossHostReadRelayRegistration,
  type CrossHostReadRelayRequest,
} from "@/shared/contracts/appCrossHostThreadRead";
import { RemoteClientError, type RemoteDesktopClient } from "@/shared/remote/client";
import type { CrossHostThreadSource } from "@/renderer/actions/crossHostThreadRead";
import type { RemoteSocketLike } from "./types";
import { CrossHostThreadReadRelayClient } from "./crossHostThreadReadRelay";

class TestCrossHostReadRelay {
  private readonly epoch = randomUUID();
  private readonly secret = randomBytes(32);
  private readonly sockets = new Map<
    string,
    {
      readonly sessionId: string;
      readonly nonce: string;
      readonly send: (frame: CrossHostReadRelayRequest | CrossHostReadRelayCancel) => boolean;
    }
  >();
  private readonly bindings = new Map<
    string,
    {
      readonly socket: { readonly sessionId: string; readonly nonce: string };
      readonly registration: CrossHostReadRelayRegistration;
      readonly expiresAt: number;
    }
  >();
  private readonly pending = new Map<
    string,
    (result: AppCrossHostThreadReadResult | Error) => void
  >();

  private digest(value: unknown): string {
    return createHmac("sha256", this.secret).update(JSON.stringify(value)).digest("base64url");
  }

  private proof(target: string, ref: Omit<BoundCrossHostThreadReference, "proof">): string {
    return this.digest([
      "reference",
      target,
      ref.sourceHostId,
      ref.sourceThreadId,
      ref.grantId,
      ref.brokerEpoch,
      ref.owner,
      ref.responder,
    ]);
  }

  connect(
    sessionId: string,
    nonce: string,
    send: (frame: CrossHostReadRelayRequest | CrossHostReadRelayCancel) => boolean,
  ): () => void {
    const key = `${sessionId}:${nonce}`;
    const socket = { sessionId, nonce, send };
    this.sockets.set(key, socket);
    return () => {
      if (this.sockets.get(key) !== socket) return;
      this.sockets.delete(key);
      for (const [bKey, binding] of this.bindings) {
        if (binding.socket === socket) this.bindings.delete(bKey);
      }
    };
  }

  register(sessionId: string, input: unknown): string | undefined {
    const parsed = crossHostReadRelayRegistrationSchema.safeParse(input);
    if (!parsed.success) return undefined;
    const reg = parsed.data;
    const socket = reg.socketNonce
      ? this.sockets.get(`${sessionId}:${reg.socketNonce}`)
      : undefined;
    if (reg.responder === "relay" && !socket) return undefined;
    const owner = this.digest(["principal", sessionId]);
    let ref = reg.reference;
    if (ref) {
      const bound = parseBoundCrossHostThreadReference(ref);
      if (!bound || bound.brokerEpoch !== this.epoch || bound.owner !== owner) return undefined;
      const expected = this.proof(reg.targetThreadId, bound);
      if (!timingSafeEqual(Buffer.from(bound.proof), Buffer.from(expected))) return undefined;
    } else {
      const bound = {
        sourceHostId: reg.sourceHostId,
        sourceThreadId: reg.sourceThreadId,
        grantId: reg.grantId,
        brokerEpoch: this.epoch,
        owner,
        responder: reg.responder,
      };
      ref = encodeBoundCrossHostThreadReference({
        ...bound,
        proof: this.proof(reg.targetThreadId, bound),
      });
    }
    if (socket) {
      this.bindings.set(JSON.stringify([reg.targetThreadId, ref]), {
        socket,
        registration: reg,
        expiresAt: Date.now() + reg.ttlMs,
      });
    }
    return ref;
  }

  hasBinding(targetThreadId: string, reference: string): boolean {
    const binding = this.bindings.get(JSON.stringify([targetThreadId, reference]));
    return Boolean(
      binding &&
      binding.expiresAt > Date.now() &&
      this.sockets.has(`${binding.socket.sessionId}:${binding.socket.nonce}`),
    );
  }

  read(
    targetThreadId: string,
    request: AppCrossHostThreadReadRequest,
  ): Promise<AppCrossHostThreadReadResult> {
    const binding = this.bindings.get(JSON.stringify([targetThreadId, request.threadId]));
    if (!binding || !this.hasBinding(targetThreadId, request.threadId)) {
      return Promise.reject(Object.assign(new Error("unavailable"), { code: "unavailable" }));
    }
    const socket = this.sockets.get(`${binding.socket.sessionId}:${binding.socket.nonce}`)!;
    const frame: CrossHostReadRelayRequest = {
      type: "cross-host-read-request",
      requestId: randomUUID(),
      targetThreadId,
      reference: request.threadId,
      sourceHostId: binding.registration.sourceHostId,
      sourceThreadId: binding.registration.sourceThreadId,
      grantId: binding.registration.grantId,
      timeoutMs: APP_CROSS_HOST_THREAD_READ_TIMEOUT_MS,
      ...(request.limit !== undefined ? { limit: request.limit } : {}),
      ...(request.before !== undefined ? { before: request.before } : {}),
    };
    return new Promise((resolve, reject) => {
      this.pending.set(frame.requestId, (result) => {
        if (result instanceof Error) reject(result);
        else resolve(result);
      });
      socket.send(frame);
    });
  }

  respond(_sessionId: string, _nonce: string, raw: unknown): void {
    const parsed = crossHostReadRelayResultSchema.safeParse(raw);
    if (!parsed.success) return;
    const settle = this.pending.get(parsed.data.requestId);
    if (!settle) return;
    this.pending.delete(parsed.data.requestId);
    if (parsed.data.outcome.status === "ok") settle(parsed.data.outcome.page);
    else
      settle(
        Object.assign(new Error(parsed.data.outcome.code), { code: parsed.data.outcome.code }),
      );
  }
}

const grantId = "5704a46b-a965-44fe-983e-e00a0d2288b0";
const reference = encodeBoundCrossHostThreadReference({
  sourceHostId: "source-host",
  sourceThreadId: "source",
  grantId,
  brokerEpoch: "0529e0a1-37dc-4db8-a167-980e2d2422ea",
  owner: "A".repeat(43),
  responder: "relay",
  proof: "B".repeat(43),
});
const frame: CrossHostReadRelayRequest = {
  type: "cross-host-read-request",
  requestId: "702138da-35a1-4f90-bd35-7946e5ea9274",
  targetThreadId: "target",
  reference,
  sourceHostId: "source-host",
  sourceThreadId: "source",
  grantId,
  timeoutMs: 30_000,
  before: 12,
  limit: 1,
};

function fixture() {
  const register = vi.fn<() => Promise<string>>(async () => reference);
  const send = vi.fn<(text: string) => void>();
  const read = vi.fn<(input: { signal?: AbortSignal }) => Promise<unknown>>();
  const sourceClient = {
    environment: async () => ({ desktopId: "source-host" }),
    boundedThreadConversationItems: read,
  } as unknown as RemoteDesktopClient;
  let current = true;
  const client = { registerCrossHostReadRelay: register } as unknown as RemoteDesktopClient;
  const socket = { readyState: 1, send } as unknown as RemoteSocketLike;
  const source: CrossHostThreadSource = {
    hostId: "source",
    isConnected: () => current,
    isCurrent: () => current,
    withClient: (run) => run(sourceClient),
  };
  const relay = new CrossHostThreadReadRelayClient(
    client,
    socket,
    "f23073ab-110d-4745-a574-219634e1b080",
    () => current,
  );
  return {
    relay,
    register,
    send,
    read,
    source,
    disconnect: () => {
      current = false;
      relay.dispose();
    },
  };
}

describe("renderer cross-host read relay", () => {
  it("surfaces an invalid registration response even with an HTTP success status", async () => {
    const f = fixture();
    f.register.mockRejectedValueOnce(new RemoteClientError("invalid", 200, "invalid_response"));
    await expect(f.relay.register("target", reference, f.source)).rejects.toMatchObject({
      code: "invalid_response",
    });
    f.disconnect();
  });

  it.each([401, 403, 404, 409, 500])(
    "surfaces authoritative registration HTTP %s",
    async (status) => {
      const f = fixture();
      f.register.mockRejectedValueOnce(new RemoteClientError("refused", status, "refused"));
      await expect(f.relay.register("target", reference, f.source)).rejects.toMatchObject({
        status,
      });
      f.disconnect();
    },
  );

  it("renews the original receipt before expiry and serves a live read after one hour", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      const broker = new TestCrossHostReadRelay();
      const nonce = "f23073ab-110d-4745-a574-219634e1b080";
      let relay: CrossHostThreadReadRelayClient;
      const disconnect = broker.connect("session-a", nonce, (request) => {
        relay.receive(request);
        return true;
      });
      const register = vi.fn<RemoteDesktopClient["registerCrossHostReadRelay"]>(async (input) => {
        const issued = broker.register("session-a", input);
        if (!issued) throw new RemoteClientError("refused", 409, "relay_registration_refused");
        return issued;
      });
      const client = { registerCrossHostReadRelay: register } as unknown as RemoteDesktopClient;
      const socket = {
        readyState: 1,
        send: (value: string) => broker.respond("session-a", nonce, JSON.parse(value) as unknown),
        close: () => {},
        onmessage: null,
        onclose: null,
      } satisfies RemoteSocketLike;
      relay = new CrossHostThreadReadRelayClient(client, socket, nonce, () => true);
      f.read.mockResolvedValue({ items: [], nextCursor: null });
      const portable = encodePortableCrossHostThreadReference({
        sourceHostId: "source-host",
        sourceThreadId: "source",
        grantId,
      });
      const issued = (await relay.register("target", portable, f.source))!;
      await vi.advanceTimersByTimeAsync(CROSS_HOST_READ_RELAY_MAX_TTL_MS + 1);
      expect(register.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(register.mock.calls.slice(1).every(([input]) => input.reference === issued)).toBe(
        true,
      );
      await expect(broker.read("target", { version: 1, threadId: issued })).resolves.toMatchObject({
        threadId: issued,
        messageCount: 0,
      });
      expect(f.read).toHaveBeenCalledOnce();
      relay.dispose();
      disconnect();
      f.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails closed and stops retrying after an authoritative renewal refusal", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      await f.relay.register("target", reference, f.source);
      f.register.mockRejectedValueOnce(new RemoteClientError("refused", 409, "refused"));
      await vi.advanceTimersByTimeAsync(CROSS_HOST_READ_RELAY_MAX_TTL_MS / 2);
      f.relay.receive(frame);
      expect(f.read).not.toHaveBeenCalled();
      expect(JSON.parse(f.send.mock.calls.at(-1)![0])).toMatchObject({
        outcome: { status: "error", code: "unavailable" },
      });
      await vi.advanceTimersByTimeAsync(CROSS_HOST_READ_RELAY_MAX_TTL_MS);
      expect(f.register).toHaveBeenCalledTimes(2);
      f.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not revive a disposed socket when an in-flight renewal returns", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      await f.relay.register("target", reference, f.source);
      const renewal = Promise.withResolvers<string>();
      f.register.mockReturnValueOnce(renewal.promise);
      await vi.advanceTimersByTimeAsync(CROSS_HOST_READ_RELAY_MAX_TTL_MS / 2);
      expect(f.register).toHaveBeenCalledTimes(2);
      f.disconnect();
      renewal.resolve(reference);
      await vi.advanceTimersByTimeAsync(0);
      f.relay.receive(frame);
      expect(f.read).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(CROSS_HOST_READ_RELAY_MAX_TTL_MS);
      expect(f.register).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it("accepts a request under clock skew and aborts it after its local timeout", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2100-01-01T00:00:00Z"));
      const f = fixture();
      let signal: AbortSignal | undefined;
      f.read.mockImplementation((input) => {
        signal = input.signal;
        return new Promise((_resolve, reject) =>
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
        );
      });
      await f.relay.register("target", reference, f.source);
      f.relay.receive({ ...frame, timeoutMs: 1_000 });
      await Promise.resolve();
      expect(f.read).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(999);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      expect(JSON.parse(f.send.mock.calls.at(-1)![0])).toMatchObject({
        outcome: { code: "timeout" },
      });
      f.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });
  it("expires replay IDs after their validity window instead of exhausting the socket", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      await f.relay.register("target", reference, f.source);
      for (let index = 0; index < 4096; index += 1) {
        f.relay.receive({
          ...frame,
          requestId: String(index),
          sourceHostId: "wrong",
          timeoutMs: 1_000,
        });
      }
      expect(f.send).toHaveBeenCalledTimes(4096);
      f.relay.receive({
        ...frame,
        requestId: "overflow",
        sourceHostId: "wrong",
        timeoutMs: 1_000,
      });
      expect(JSON.parse(f.send.mock.calls.at(-1)![0])).toMatchObject({
        outcome: { code: "unavailable" },
      });
      vi.advanceTimersByTime(1_001);
      f.read.mockResolvedValue({ items: [], nextCursor: null });
      f.relay.receive({ ...frame, requestId: "new", timeoutMs: 1_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.read).toHaveBeenCalledOnce();
      f.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });
  it("only reads the exact source and target it registered, and returns the live cursor", async () => {
    const f = fixture();
    f.read.mockResolvedValue({
      items: [
        {
          id: "i",
          type: "user_message",
          state: "completed",
          streams: {},
          payload: { content: [{ kind: "text", text: "live" }] },
        },
      ],
      nextCursor: 6,
    });
    expect(await f.relay.register("target", reference, f.source)).toBe(reference);
    expect(f.register).toHaveBeenCalledOnce();
    f.relay.receive({ ...frame, sourceHostId: "other" });
    expect(f.read).not.toHaveBeenCalled();
    expect(JSON.parse(f.send.mock.calls[0]![0])).toMatchObject({
      outcome: { status: "error", code: "unavailable" },
    });
    const valid = {
      ...frame,
      requestId: "d091601a-066a-46a1-9913-2cb171e1d48b",
      timeoutMs: 30_000,
    };
    f.relay.receive(valid);
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(2));
    expect(f.read).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ threadId: "source", beforePosition: 12, limit: 1 }),
    );
    expect(JSON.parse(f.send.mock.calls[1]![0])).toMatchObject({
      outcome: {
        status: "ok",
        page: { threadId: reference, nextCursor: 6, items: [{ text: "live" }] },
      },
    });
    f.relay.receive(valid);
    expect(f.read).toHaveBeenCalledOnce();
    f.disconnect();
  });

  it("aborts a source request on cancellation and drops its late reply", async () => {
    const f = fixture();
    let sourceSignal: AbortSignal | undefined;
    const deferred = Promise.withResolvers<unknown>();
    f.read.mockImplementation(({ signal }) => {
      sourceSignal = signal;
      return deferred.promise;
    });
    await f.relay.register("target", reference, f.source);
    f.relay.receive(frame);
    await Promise.resolve();
    f.relay.receive({ type: "cross-host-read-cancel", requestId: frame.requestId, grantId });
    expect(sourceSignal?.aborted).toBe(true);
    deferred.resolve({ items: [], nextCursor: null });
    await Promise.resolve();
    await Promise.resolve();
    expect(f.send).not.toHaveBeenCalled();
    f.disconnect();
  });

  it.each([401, 403, 404, 409, 500])(
    "preserves source HTTP %s without forwarding its message",
    async (status) => {
      const f = fixture();
      f.read.mockRejectedValue(new RemoteClientError("private token", status, "failed"));
      await f.relay.register("target", reference, f.source);
      f.relay.receive(frame);
      await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce());
      expect(f.send.mock.calls[0]![0]).not.toContain("private token");
      expect(JSON.parse(f.send.mock.calls[0]![0])).toMatchObject({
        outcome: { status: "error", code: String(status) },
      });
      f.disconnect();
    },
  );

  it("rejects registration failure and aborts in-flight reads when the target socket closes", async () => {
    const f = fixture();
    f.register.mockRejectedValueOnce(new Error("unavailable"));
    expect(await f.relay.register("target", reference, f.source)).toBeUndefined();
    expect(await f.relay.register("target", reference, f.source)).toBe(reference);
    let sourceSignal: AbortSignal | undefined;
    f.read.mockImplementation(({ signal }) => {
      sourceSignal = signal;
      return new Promise((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
      );
    });
    f.relay.receive(frame);
    await Promise.resolve();
    f.disconnect();
    expect(sourceSignal?.aborted).toBe(true);
  });
});
