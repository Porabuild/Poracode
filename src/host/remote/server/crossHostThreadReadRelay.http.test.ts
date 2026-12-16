import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initDatabase } from "@/host/db/connection";
import { closeDatabase } from "@/host/db";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "@/host/db/migratedDatabase.testFixtures";
import { nativeBindingEnv, sqliteAvailable } from "@/host/db/runtimeItems.testFixtures";
import type { CrossHostReadRelayRequest } from "@/shared/contracts/appCrossHostThreadRead";
import {
  REMOTE_PROTOCOL_VERSION_HEADER,
  REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
} from "@/shared/remote";
import {
  RemoteAccessServer,
  type RemoteAccessServerInfo,
  type RemoteAccessServerOptions,
} from "../RemoteAccessServer.testFixtures";
import { CrossHostThreadReadRelay } from "./crossHostThreadReadRelay";
import type { RemoteAuditEvent } from "./auditLog";

async function pair(pairingUrl: string, scopes: string[]): Promise<string> {
  const credential = new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token");
  const response = await fetch(new URL("/oauth/token", pairingUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grantType: "pairing-token",
      credential,
      scopes,
      client: { label: "Relay test", deviceType: "mobile" },
    }),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { accessToken: string }).accessToken;
}

async function openSocket(info: RemoteAccessServerInfo, token: string, nonce?: string) {
  const response = await fetch(new URL("/api/auth/websocket-ticket", info.httpBaseUrl), {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  expect(response.status).toBe(200);
  const { ticket } = (await response.json()) as { ticket: string };
  const url = new URL("/ws", info.wsBaseUrl);
  url.searchParams.set("ticket", ticket);
  if (nonce) url.searchParams.set("crossHostReadRelay", `v1.${nonce}`);
  const ws = new WebSocket(url);
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<(message: Record<string, unknown>) => void> = [];
  ws.on("message", (data) => {
    const message = JSON.parse(data.toString()) as Record<string, unknown>;
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else messages.push(message);
  });
  const read = () =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const queued = messages.shift();
      if (queued) {
        resolve(queued);
        return;
      }
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for websocket frame")),
        5_000,
      );
      waiters.push((message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  expect(await read()).toMatchObject({ type: "ready" });
  return { ws, read };
}

describe.skipIf(!sqliteAvailable)("cross-host relay over real HTTP and WebSocket", () => {
  let template: ClosedDatabaseTemplate;
  let dir: string;
  let server: RemoteAccessServer;
  let info: RemoteAccessServerInfo;
  let relay: CrossHostThreadReadRelay;
  let token: string;
  let otherToken: string;
  let readToken: string;
  let auditEvents: RemoteAuditEvent[];

  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });
  beforeEach(async () => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    dir = mkdtempSync(join(tmpdir(), "poracode-relay-http-"));
    initDatabase(template.copyInto(dir), { schemaMode: "validate" });
    relay = new CrossHostThreadReadRelay();
    auditEvents = [];
    server = new RemoteAccessServer({
      truncateThreadRuntime: () => {},
      appVersion: "1.0.0",
      identity: { desktopId: "relay-target", label: "Relay target" },
      host: "127.0.0.1",
      port: 0,
      dispatchThreadCommand: () => false,
      callSupervisor: vi.fn<RemoteAccessServerOptions["callSupervisor"]>(async () => "" as never),
      crossHostReadRelay: relay,
      audit: { record: (event) => auditEvents.push(event), rotate: () => {} },
    });
    info = await server.start();
    token = await pair(info.pairingUrl, ["session:read", "session:operate"]);
    otherToken = await pair(await server.issuePairingUrl(), ["session:read", "session:operate"]);
    readToken = await pair(await server.issuePairingUrl(), ["session:read"]);
  });
  afterEach(async () => {
    await server.dispose();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  it("authenticates and binds registration, routes only to its socket, and cancels/disconnects pending reads", async () => {
    const nonce = randomUUID();
    const otherNonce = randomUUID();
    const grantId = randomUUID();
    const sourceHostId = "source-host";
    const sourceThreadId = "source-thread";
    const targetThreadId = "target-thread";
    const registration = {
      socketNonce: nonce,
      targetThreadId,
      responder: "relay" as const,
      sourceHostId,
      sourceThreadId,
      grantId,
      ttlMs: 60_000,
    };
    const owner = await openSocket(info, token, nonce);
    const other = await openSocket(info, otherToken, otherNonce);
    const legacy = await openSocket(info, otherToken);
    const register = (bearer: string | undefined, body: unknown, writer = true) =>
      fetch(new URL("/api/threads/cross-host-read-relay", info.httpBaseUrl), {
        method: "POST",
        headers: {
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          "content-type": "application/json",
          ...(writer
            ? { [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE }
            : {}),
        },
        body: JSON.stringify(body),
      });
    expect((await register(undefined, registration)).status).toBe(401);
    expect((await register(readToken, registration)).status).toBe(403);
    expect((await register(token, registration, false)).status).toBe(409);
    expect((await register(token, { ...registration, socketNonce: randomUUID() })).status).toBe(
      409,
    );
    expect((await register(otherToken, registration)).status).toBe(409);
    const registered = await register(token, registration);
    expect(registered.status).toBe(200);
    const { reference } = (await registered.json()) as { reference: string };
    const audit = auditEvents.find(
      (event) =>
        event.kind === "mutate" && event.detail?.route === "cross-host-read-relay-register",
    );
    expect(audit?.detail).toEqual({
      route: "cross-host-read-relay-register",
      method: "POST",
      path: "/api/threads/cross-host-read-relay",
    });
    for (const secret of [token, reference, grantId, nonce]) {
      expect(JSON.stringify(audit)).not.toContain(secret);
    }
    expect(
      (await register(otherToken, { ...registration, reference, socketNonce: otherNonce })).status,
    ).toBe(409);

    const request = { version: 1 as const, threadId: reference, before: 12, limit: 2 };
    const pending = relay.read(targetThreadId, request);
    const frame = (await owner.read()) as unknown as CrossHostReadRelayRequest;
    expect(frame).toMatchObject({
      type: "cross-host-read-request",
      reference,
      targetThreadId,
      before: 12,
      limit: 2,
    });
    const response = {
      type: "cross-host-read-result",
      requestId: frame.requestId,
      targetThreadId,
      reference,
      grantId,
      outcome: {
        status: "ok",
        page: {
          threadId: reference,
          messageCount: 1,
          nextCursor: 6,
          items: [
            { itemId: "i", role: "user", type: "user_message", state: "completed", text: "hello" },
          ],
        },
      },
    };
    other.ws.send(JSON.stringify(response));
    other.ws.send(JSON.stringify({ type: "ping", id: "barrier" }));
    legacy.ws.send(JSON.stringify({ type: "ping", id: "legacy" }));
    expect(await other.read()).toMatchObject({ type: "pong", id: "barrier" });
    expect(await legacy.read()).toMatchObject({ type: "pong", id: "legacy" });
    owner.ws.send(JSON.stringify(response));
    expect(await pending).toMatchObject({ nextCursor: 6, messageCount: 1 });

    const controller = new AbortController();
    const cancelled = relay
      .read(targetThreadId, request, controller.signal)
      .catch((error: unknown) => error);
    const cancellingFrame = await owner.read();
    controller.abort();
    expect(await cancelled).toMatchObject({ code: "cancelled" });
    expect(await owner.read()).toMatchObject({
      type: "cross-host-read-cancel",
      requestId: cancellingFrame.requestId,
    });
    const disconnected = relay.read(targetThreadId, request).catch((error: unknown) => error);
    expect(await owner.read()).toMatchObject({ type: "cross-host-read-request" });
    owner.ws.close();
    expect(await disconnected).toMatchObject({ code: "unavailable" });
    await expect(relay.read(targetThreadId, request)).rejects.toMatchObject({
      code: "unavailable",
    });
    other.ws.close();
    legacy.ws.close();
  });
});
