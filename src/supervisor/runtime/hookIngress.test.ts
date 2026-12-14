import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentEventEnvelopeSchema,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  type AgentEventEnvelope,
  intentToState,
} from "@/shared/contracts";
import { bindNativeHookAccept, HookIngress, type HookIngressBootInfo } from "./hookIngress";

/**
 * Tests cover the production contract of `HookIngress`:
 *   - Bearer-token auth (no token = 401, wrong token = 401)
 *   - Method/path gating (GET/PUT 405, wrong path 404)
 *   - Payload size limits
 *   - JSON & schema validation (malformed = 400)
 *   - Protocol version negotiation (too old = 426; too new = 200 + downgraded)
 *   - Receiver invocation on accepted envelopes
 *   - Routing requirement (threadId or sessionId required)
 */
describe("HookIngress", () => {
  let ingress: HookIngress;
  let info: HookIngressBootInfo;
  let received: Array<{ envelope: AgentEventEnvelope; change: ReturnType<typeof intentToState> }>;
  let unbindNativeAccept: () => void;
  let nativeBodies: string[];

  beforeEach(async () => {
    received = [];
    nativeBodies = [];
    unbindNativeAccept = bindNativeHookAccept(async (body) => {
      nativeBodies.push(body);
      let json: unknown;
      try {
        json = JSON.parse(body);
      } catch {
        return { status: 400, body: { error: "invalid_json" } };
      }
      const rawProtocol =
        json && typeof json === "object"
          ? (json as { protocolVersion?: unknown }).protocolVersion
          : undefined;
      if (typeof rawProtocol === "number" && rawProtocol < MIN_PROTOCOL_VERSION) {
        return {
          status: 426,
          body: {
            error: "upgrade_required",
            supportedProtocol: PROTOCOL_VERSION,
            minProtocol: MIN_PROTOCOL_VERSION,
          },
        };
      }
      const parsed = agentEventEnvelopeSchema.safeParse(json);
      if (!parsed.success) {
        return {
          status: 400,
          body: {
            error: "invalid_envelope",
            issues: parsed.error.issues.slice(0, 5).map((issue) => issue.message),
          },
        };
      }
      const parsedEnvelope = parsed.data;
      const change = intentToState(parsedEnvelope.intent);
      return parsedEnvelope.protocolVersion > PROTOCOL_VERSION
        ? {
            status: 200,
            body: { ok: true, downgraded: true, supportedProtocol: PROTOCOL_VERSION },
            envelope: parsedEnvelope,
            change,
          }
        : { status: 202, body: { ok: true }, envelope: parsedEnvelope, change };
    });
    ingress = new HookIngress({
      onEvent: (event) => received.push(event),
      // Silence diagnostic warnings during the test run.
      onError: () => undefined,
    });
    ingress.start();
    info = await ingress.ready;
  });

  afterEach(async () => {
    await ingress.dispose();
    unbindNativeAccept();
  });

  function url(): string {
    return info.url;
  }

  function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      "content-type": "application/json",
      authorization: `Bearer ${info.secret}`,
      ...extra,
    };
  }

  function envelope(overrides: Partial<AgentEventEnvelope> = {}): AgentEventEnvelope {
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentKind: "claude",
      pluginVersion: "1.0.0",
      threadId: "thread-1",
      ts: Date.now(),
      intent: "session.turn_started",
      ...overrides,
    };
  }

  it("binds 127.0.0.1 with an ephemeral port and exposes a stable secret", () => {
    expect(info.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1\/agent-event$/);
    expect(info.secret).toMatch(/^[a-f0-9]{64}$/);
    expect(info.protocolVersion).toBe(PROTOCOL_VERSION);
  });

  it("falls back to an ephemeral port when the preferred port is occupied", async () => {
    const occupied = createServer();
    await new Promise<void>((resolve, reject) => {
      occupied.once("error", reject);
      occupied.listen(0, "127.0.0.1", resolve);
    });
    const address = occupied.address();
    if (!address || typeof address === "string") throw new Error("missing occupied server port");

    const fallback = new HookIngress({
      preferredPort: address.port,
      onEvent: () => undefined,
      onError: () => undefined,
    });
    try {
      fallback.start();
      const fallbackInfo = await fallback.ready;
      expect(fallbackInfo.port).not.toBe(address.port);
      expect(fallbackInfo.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1\/agent-event$/);
    } finally {
      await fallback.dispose();
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
    }
  });

  it("rejects requests without an Authorization header (401)", async () => {
    const response = await fetch(url(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(envelope()),
    });
    expect(response.status).toBe(401);
    expect(received).toHaveLength(0);
  });

  it("rejects requests with the wrong bearer token (401)", async () => {
    const response = await fetch(url(), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer nope" },
      body: JSON.stringify(envelope()),
    });
    expect(response.status).toBe(401);
    expect(received).toHaveLength(0);
  });

  it("returns unavailable when the native accept binding is absent", async () => {
    unbindNativeAccept();
    const response = await fetch(url(), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(envelope()),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "native_host_unavailable" });
    expect(received).toHaveLength(0);
  });

  it("rejects non-POST methods with 405", async () => {
    const response = await fetch(url(), { method: "GET", headers: authHeaders() });
    expect(response.status).toBe(405);
  });

  it("rejects unknown paths with 404", async () => {
    const wrongPath = url().replace("/v1/agent-event", "/v2/wrong");
    const response = await fetch(wrongPath, {
      method: "POST",
      headers: authHeaders(),
      body: "{}",
    });
    expect(response.status).toBe(404);
  });

  it("rejects malformed JSON with 400", async () => {
    const response = await fetch(url(), {
      method: "POST",
      headers: authHeaders(),
      body: "{not json",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_json" });
  });

  it("rejects envelopes missing both threadId and sessionId", async () => {
    const noRouting: Record<string, unknown> = { ...envelope() };
    delete noRouting.threadId;
    const response = await fetch(url(), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(noRouting),
    });
    expect(response.status).toBe(400);
    expect(received).toHaveLength(0);
  });

  it("returns 426 Upgrade Required for envelopes below MIN_PROTOCOL_VERSION", async () => {
    const response = await fetch(url(), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ...envelope(), protocolVersion: 0 }),
    });
    expect(response.status).toBe(426);
    const body = (await response.json()) as { error: string; supportedProtocol: number };
    expect(body.error).toBe("upgrade_required");
    expect(body.supportedProtocol).toBe(PROTOCOL_VERSION);
    expect(received).toHaveLength(0);
  });

  it("accepts but flags as downgraded when plugin protocol is newer than supervisor", async () => {
    const response = await fetch(url(), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ...envelope(), protocolVersion: PROTOCOL_VERSION + 1 }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, downgraded: true });
    expect(received).toHaveLength(1);
  });

  it("accepts well-formed envelopes and forwards them to the receiver (202)", async () => {
    const env = envelope({ extra: { tool: "Read" } });
    const rawBody = JSON.stringify(env);
    const response = await fetch(url(), {
      method: "POST",
      headers: authHeaders(),
      body: rawBody,
    });
    expect(response.status).toBe(202);
    expect(nativeBodies).toEqual([rawBody]);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      envelope: {
        threadId: "thread-1",
        intent: "session.turn_started",
        extra: { tool: "Read" },
      },
      change: { status: "working", attention: "working" },
    });
  });

  it("serializes native acceptance and dispatch in body-completion order", async () => {
    unbindNativeAccept();
    const completedBodies: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    unbindNativeAccept = bindNativeHookAccept(async (body) => {
      completedBodies.push(body);
      const accepted = JSON.parse(body) as AgentEventEnvelope;
      if (accepted.threadId === "first") await firstGate;
      return {
        status: 202,
        body: { ok: true },
        envelope: accepted,
        change: intentToState(accepted.intent),
      };
    });

    const firstBody = JSON.stringify(envelope({ threadId: "first" }));
    const secondBody = JSON.stringify(envelope({ threadId: "second" }));
    const firstResponse = fetch(url(), {
      method: "POST",
      headers: authHeaders(),
      body: firstBody,
    });
    await vi.waitFor(() => expect(completedBodies).toEqual([firstBody]));
    const secondResponse = fetch(url(), {
      method: "POST",
      headers: authHeaders(),
      body: secondBody,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(completedBodies).toEqual([firstBody]);
    releaseFirst();

    expect((await firstResponse).status).toBe(202);
    expect((await secondResponse).status).toBe(202);
    expect(completedBodies).toEqual([firstBody, secondBody]);
    expect(received.map((event) => event.envelope.threadId)).toEqual(["first", "second"]);
  });

  it("drops a delayed native completion after disposal", async () => {
    unbindNativeAccept();
    let releaseAccept!: (result: {
      status: number;
      body: object;
      envelope: AgentEventEnvelope;
      change: ReturnType<typeof intentToState>;
    }) => void;
    const accepted = new Promise<{
      status: number;
      body: object;
      envelope: AgentEventEnvelope;
      change: ReturnType<typeof intentToState>;
    }>((resolve) => {
      releaseAccept = resolve;
    });
    let acceptStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      acceptStarted = resolve;
    });
    unbindNativeAccept = bindNativeHookAccept(async () => {
      acceptStarted();
      return accepted;
    });

    const request = fetch(url(), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(envelope()),
    }).catch(() => undefined);
    await started;
    await ingress.dispose();
    releaseAccept({
      status: 202,
      body: { ok: true },
      envelope: envelope(),
      change: { status: "working", attention: "working" },
    });
    await request;
    expect(received).toHaveLength(0);
  });

  it("rejects excess pending requests instead of growing the native queue without bound", async () => {
    unbindNativeAccept();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let acceptStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      acceptStarted = resolve;
    });
    unbindNativeAccept = bindNativeHookAccept(async (body) => {
      const accepted = JSON.parse(body) as AgentEventEnvelope;
      if (accepted.threadId === "first") {
        acceptStarted();
        await firstGate;
      }
      return {
        status: 202,
        body: { ok: true },
        envelope: accepted,
        change: intentToState(accepted.intent),
      };
    });

    const firstRequest = fetch(url(), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(envelope({ threadId: "first" })),
    });
    await started;
    const queued = Array.from({ length: 32 }, (_, index) =>
      fetch(url(), {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(envelope({ threadId: `queued-${index}` })),
      }),
    );
    const busyResponses: number[] = [];
    const queuedResponses = Promise.all(
      queued.map(async (request) => {
        const response = await request;
        if (response.status === 503) busyResponses.push(response.status);
        return response.status;
      }),
    );
    await vi.waitFor(() => expect(busyResponses).toHaveLength(1));
    releaseFirst();
    expect((await firstRequest).status).toBe(202);
    const statuses = await queuedResponses;
    expect(statuses.filter((status) => status === 202)).toHaveLength(31);
    expect(statuses.filter((status) => status === 503)).toHaveLength(1);
  });

  it("can route by sessionId when threadId is absent", async () => {
    const noThread: Record<string, unknown> = { ...envelope(), sessionId: "sess-9" };
    delete noThread.threadId;
    const response = await fetch(url(), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(noThread),
    });
    expect(response.status).toBe(202);
    expect(received[0]?.envelope.sessionId).toBe("sess-9");
    expect(received[0]?.envelope.threadId).toBeUndefined();
  });

  it("rejects payloads larger than 64KiB with 413", async () => {
    const huge = "x".repeat(65 * 1024);
    const response = await fetch(url(), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ ...envelope(), extra: { huge } }),
    });
    expect(response.status).toBe(413);
    expect(received).toHaveLength(0);
  });

  it("does not crash if the receiver throws", async () => {
    const throwing = new HookIngress({
      onEvent: () => {
        throw new Error("receiver boom");
      },
      onError: () => undefined,
    });
    throwing.start();
    const bootInfo = await throwing.ready;
    try {
      const response = await fetch(bootInfo.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bootInfo.secret}`,
        },
        body: JSON.stringify(envelope()),
      });
      expect(response.status).toBe(202);
    } finally {
      await throwing.dispose();
    }
  });
});
