import { PORACODE_RELAY_PROTOCOL_VERSION } from "@/shared/remote/relayProtocol";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, type RawData } from "ws";
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  REMOTE_PROTOCOL_VERSION_HEADER,
  REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
} from "@/shared/remote";
import { createMigratedTestDb, startTestHostd } from "../../../tests/fixtures/hostdTestFixture";
import { RemoteDesktopClient } from "@/shared/remote/client";
import { RelayServer, relayVisitorClientId, type RelayServerInfo } from "./relayServer";
import type { RelayServerRuntime } from "./relayServerTypes";
import { startRelayHost, type RelayHostHandle } from "./relayHost";

/** F.2 split moved Maps onto the listen runtime; tests poke those internals. */
function relayRuntime(relay: RelayServer): RelayServerRuntime {
  return (relay as unknown as { rt: RelayServerRuntime }).rt;
}

/**
 * End-to-end relay round-trip over real localhost sockets: a RemoteAccessServer
 * bound to loopback, a RelayServer, and a relayHost bridging the two. Proves
 * that a device pointed at `<relay>/s/<id>/` reaches the server's HTTP control
 * plane (incl. the auth handshake) and its WebSocket event stream — with no
 * changes to RemoteAccessServer.
 */
describe("relay end-to-end", () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  async function openRawHost(relayPort: number, serverId: string): Promise<WebSocket> {
    const control = new WebSocket(`ws://127.0.0.1:${relayPort}/host`);
    cleanups.push(() => control.close());
    await new Promise<void>((resolve, reject) => {
      control.once("open", resolve);
      control.once("error", reject);
    });
    control.send(
      JSON.stringify({
        t: "register",
        protocolVersion: PORACODE_RELAY_PROTOCOL_VERSION,
        serverId,
        secret: "raw-secret",
      }),
    );
    const registered = await readRawHostFrame(control);
    expect(registered).toMatchObject({ t: "registered", serverId });
    return control;
  }

  async function readRawHostFrame(control: WebSocket): Promise<unknown> {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for host frame")), 5000);
      control.once("message", (data) => {
        clearTimeout(timer);
        resolve(JSON.parse(String(data)) as unknown);
      });
      control.once("error", reject);
    });
  }

  async function waitRelaySocketClose(
    socket: WebSocket,
  ): Promise<{ code: number; reason: string }> {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for close")), 5000);
      socket.once("close", (code, reason) => {
        clearTimeout(timer);
        resolve({ code, reason: reason.toString() });
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  it.each(["relay.example.test", "ftp://relay.example.test"])(
    "rejects invalid public base URL %s before listening",
    (publicBaseUrl) => {
      expect(() => new RelayServer({ host: "127.0.0.1", port: 0, publicBaseUrl })).toThrow(
        /absolute http\(s\) URL/,
      );
    },
  );

  it("normalizes public base URLs used for registered server endpoints", async () => {
    const relay = new RelayServer({
      host: "127.0.0.1",
      port: 0,
      publicBaseUrl: "https://relay.example.test/root/?ignored=1#fragment",
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());

    expect(relayInfo.url).toBe("https://relay.example.test/root");
    expect(relay.publicUrlFor("srv-1")).toBe("https://relay.example.test/root/s/srv-1/");
  });

  it("waits for the listener to close on dispose", async () => {
    const relay = new RelayServer({ host: "127.0.0.1", port: 0 });
    const relayInfo = await relay.start();

    await relay.dispose();

    const replacement = new RelayServer({ host: "127.0.0.1", port: relayInfo.port });
    const replacementInfo = await replacement.start();
    cleanups.push(() => replacement.dispose());
    expect(replacementInfo.port).toBe(relayInfo.port);
  });

  it("closes host control sockets that exceed the inbound websocket payload limit", async () => {
    const relay = new RelayServer({
      host: "127.0.0.1",
      port: 0,
      maxWebSocketPayloadBytes: 128,
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());
    const control = await openRawHost(relayInfo.port, "s");

    control.send("x".repeat(512));

    await expect(waitRelaySocketClose(control)).resolves.toMatchObject({ code: 1009 });
  });

  /**
   * Registers a raw host that records every relay frame it receives and
   * auto-acks `req` frames with an empty 200, so visitor HTTP round-trips
   * complete without a timeout. The recorded frames let tests assert on what
   * the relay actually puts on the wire (e.g. the per-visitor `clientId`).
   */
  async function recordRawHost(
    relayPort: number,
    serverId: string,
  ): Promise<{
    control: WebSocket;
    frames: Array<Record<string, unknown>>;
  }> {
    const control = await openRawHost(relayPort, serverId);
    const frames: Array<Record<string, unknown>> = [];
    control.on("message", (data) => {
      const parsed = JSON.parse(String(data)) as Record<string, unknown>;
      frames.push(parsed);
      if (parsed.t === "req") {
        control.send(
          JSON.stringify({ t: "res", id: parsed.id, status: 200, headers: {}, body: "" }),
        );
      }
    });
    return { control, frames };
  }

  async function startRelay(): Promise<RelayServerInfo> {
    const relay = new RelayServer({
      host: "127.0.0.1",
      port: 0,
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());
    return relayInfo;
  }

  /**
   * Starts a real `poracode-hostd` owner and bridges it to an already-running
   * relay via `startRelayHost`.
   */
  async function registerHost(relayInfo: RelayServerInfo, serverId: string) {
    const dataRoot = await mkdtemp(join(tmpdir(), "poracode-relay-server-"));
    cleanups.push(() => rm(dataRoot, { recursive: true, force: true }));
    writeFileSync(
      join(dataRoot, "remote-access-identity.json"),
      JSON.stringify({ desktopId: serverId, label: "Relay Test Server" }),
      { encoding: "utf8", mode: 0o600 },
    );
    const dbPath = join(dataRoot, "poracode.sqlite");
    createMigratedTestDb(dbPath).close();
    const hostd = await startTestHostd({
      dataRoot,
      dbPath,
      mintPairingToken: true,
    });
    cleanups.push(() => hostd.dispose());

    let handle: RelayHostHandle | null = null;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("relay registration timed out")), 5000);
      handle = startRelayHost({
        relayUrl: `ws://127.0.0.1:${relayInfo.port}/host`,
        serverId,
        secret: `shhh-${serverId}`,
        localHttpUrl: hostd.localHttpBaseUrl,
        onRegistered: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
    cleanups.push(() => handle?.dispose());

    const base = `http://127.0.0.1:${relayInfo.port}/s/${encodeURIComponent(serverId)}`;
    return {
      base,
      pairing: { credential: hostd.pairingToken! },
    };
  }

  async function setup() {
    const relayInfo = await startRelay();
    const host = await registerHost(relayInfo, "srv-1");
    return { base: host.base, relayInfo, pairing: host.pairing };
  }

  async function issueAccessToken(
    base: string,
    credential: string,
    scopes: readonly string[] = ["session:read"],
  ): Promise<string> {
    const response = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grantType: "pairing-token", credential, scopes }),
    });
    expect(response.status).toBe(200);
    const token = (await response.json()) as { accessToken: string };
    return token.accessToken;
  }

  it("tunnels the HTTP control plane (environment + oauth + ticket)", async () => {
    const { base, pairing } = await setup();

    const client = new RemoteDesktopClient(base);
    const env = await client.environment();
    expect(env.desktopId).toBe("srv-1");
    expect(env.label).toBe("Relay Test Server");

    const token = await client.exchangePairingCredential({ credential: pairing.credential });
    // Channel binding (plan 4.8, finding T7): a token issued THROUGH the relay
    // is a bound credential (`lcb1_…`), not a raw `lc_access_` token — the raw
    // token never crosses the relay link. The authed client below proves the
    // bound credential still works over its relay channel (the adapter
    // unwraps it on the loopback hop); relayChannelBinding.test.ts proves the
    // direct path rejects it.
    expect(token.accessToken).toMatch(/^lcb1_/);

    const authedClient = new RemoteDesktopClient(base, token.accessToken);
    await expect(authedClient.websocketTicket()).resolves.toMatch(/^lc_ws_/);
  });

  it("passes the writer generation through to the host verbatim, never upgrading an old declaration", async () => {
    // Fence 1 (remote 13): the relay adapter is an opaque pipe. A stale
    // declaration must reach the host as the caller sent it — the host's
    // fence fires on it — and only the caller's own current value admits.
    const { relayInfo } = await setup();
    const host = await registerHost(relayInfo, "srv-writer-gen");
    const token = await issueAccessToken(host.base, host.pairing.credential, ["projects:manage"]);
    const post = (generation?: string) =>
      fetch(`${host.base}/api/projects/command`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...(generation ? { [REMOTE_PROTOCOL_VERSION_HEADER]: generation } : {}),
        },
        body: JSON.stringify({
          kind: "add-existing",
          path: "/tmp",
        }),
      });

    const stale = await post("12");
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toMatchObject({
      error: { code: "protocol_version_mismatch" },
    });
    const absent = await post();
    expect(absent.status).toBe(409);
    const current = await post(REMOTE_PROTOCOL_VERSION_HEADER_VALUE);
    expect(current.status).toBe(200);
  });

  it("returns 502 for an unknown server id", async () => {
    const { relayInfo } = await setup();
    const res = await fetch(`http://127.0.0.1:${relayInfo.port}/s/does-not-exist/x`);
    expect(res.status).toBe(502);
  });

  it("frames each visitor request with a stable, opaque clientId (not the per-request id)", async () => {
    const relayInfo = await startRelay();
    const { frames } = await recordRawHost(relayInfo.port, "srv-cid");

    await fetch(`http://127.0.0.1:${relayInfo.port}/s/srv-cid/one`);
    await fetch(`http://127.0.0.1:${relayInfo.port}/s/srv-cid/two`);

    const requests = frames.filter((frame) => frame.t === "req");
    expect(requests.length).toBe(2);
    // Per-request ids differ on purpose; the rate-limit identity must not —
    // keying it on `id` would hand every request a fresh bucket.
    expect(requests[0]!.id).not.toBe(requests[1]!.id);
    expect(requests[0]!.clientId).toMatch(/^[0-9a-f]{32}$/);
    expect(requests[1]!.clientId).toBe(requests[0]!.clientId);
  });

  it("derives the clientId from the socket address, so spoofed visitor headers cannot change it", async () => {
    const relayInfo = await startRelay();
    const { frames } = await recordRawHost(relayInfo.port, "srv-cid-spoof");
    const base = `http://127.0.0.1:${relayInfo.port}/s/srv-cid-spoof`;

    await fetch(`${base}/plain`);
    await fetch(`${base}/spoofed`, { headers: { "x-forwarded-for": "9.9.9.9" } });

    const requests = frames.filter((frame) => frame.t === "req");
    expect(requests.length).toBe(2);
    expect(requests[1]!.clientId).toBe(requests[0]!.clientId);
    // Opaque by construction: no raw visitor address on the wire to the host.
    expect(String(requests[0]!.clientId)).not.toContain("127.0.0.");
  });

  it("carries the same clientId on ws-open frames as on the visitor's HTTP requests", async () => {
    const relayInfo = await startRelay();
    const { frames } = await recordRawHost(relayInfo.port, "srv-cid-ws");

    await fetch(`http://127.0.0.1:${relayInfo.port}/s/srv-cid-ws/`);
    const visitor = new WebSocket(`ws://127.0.0.1:${relayInfo.port}/s/srv-cid-ws/ws`);
    cleanups.push(() => visitor.close());
    await new Promise<void>((resolve, reject) => {
      visitor.once("open", resolve);
      visitor.once("error", reject);
    });
    // The visitor's `open` fires on the visitor socket while `ws-open` travels
    // on the host control socket — no ordering between them, so wait for it.
    await vi.waitFor(() => {
      expect(frames.some((frame) => frame.t === "ws-open")).toBe(true);
    });

    const req = frames.find((frame) => frame.t === "req");
    const wsOpen = frames.find((frame) => frame.t === "ws-open");
    expect(req).toBeDefined();
    expect(wsOpen!.clientId).toBe(req!.clientId);
  });

  it("rate-limits repeated pairing-token failures per visitor through the relay", async () => {
    const relayInfo = await startRelay();
    const { base } = await registerHost(relayInfo, "srv-rl");

    const exchange = (url: string, credential: string): Promise<Response> =>
      fetch(`${url}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          grantType: "pairing-token",
          credential,
          scopes: ["session:read"],
        }),
      });

    // The default limiter allows 20 attempts per 5-minute window and counts
    // attempts (rate limiting runs before credential validation), so 20
    // individual 401 failures are followed by a 429 on the same visitor —
    // only because its identity is stable now; keyed on the per-request id
    // this loop never ran out of fresh buckets.
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 21; attempt += 1) {
      statuses.push((await exchange(base, `wrong-${attempt}`)).status);
    }
    expect(statuses.slice(0, 20)).toEqual(Array<number>(20).fill(401));
    expect(statuses[20]).toBe(429);
  });

  it("tunnels the WebSocket event stream (ready frame)", async () => {
    const { base, pairing } = await setup();
    const token = (await (
      await fetch(`${base}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grantType: "pairing-token", credential: pairing.credential }),
      })
    ).json()) as { accessToken: string };
    const ticket = (await (
      await fetch(`${base}/api/auth/websocket-ticket`, {
        method: "POST",
        headers: { authorization: `Bearer ${token.accessToken}` },
      })
    ).json()) as { ticket: string };

    const wsUrl = `${base.replace(/^http/, "ws")}/ws?ticket=${encodeURIComponent(ticket.ticket)}`;
    const firstMessage = await new Promise<unknown>((resolve, reject) => {
      const socket = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error("no ready frame over the relay"));
      }, 5000);
      socket.on("message", (data) => {
        clearTimeout(timer);
        socket.close();
        resolve(JSON.parse(String(data)));
      });
      socket.on("error", reject);
    });
    expect(firstMessage).toMatchObject({ type: "ready" });
  });

  it("tunnels visitor WebSocket messages sent immediately after visitor open", async () => {
    const { base, pairing } = await setup();
    const token = (await (
      await fetch(`${base}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grantType: "pairing-token", credential: pairing.credential }),
      })
    ).json()) as { accessToken: string };
    const ticket = (await (
      await fetch(`${base}/api/auth/websocket-ticket`, {
        method: "POST",
        headers: { authorization: `Bearer ${token.accessToken}` },
      })
    ).json()) as { ticket: string };

    const wsUrl = `${base.replace(/^http/, "ws")}/ws?ticket=${encodeURIComponent(ticket.ticket)}`;
    const socket = new WebSocket(wsUrl);
    cleanups.push(() => socket.close());
    const messages: unknown[] = [];
    const waiters: Array<{
      readonly predicate: (message: unknown) => boolean;
      readonly resolve: (message: unknown) => void;
      readonly reject: (error: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }> = [];
    socket.on("message", (data: RawData) => {
      const parsed = JSON.parse(String(data)) as unknown;
      messages.push(parsed);
      for (const waiter of [...waiters]) {
        if (!waiter.predicate(parsed)) continue;
        clearTimeout(waiter.timer);
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(parsed);
      }
    });
    const waitForMessage = async (predicate: (message: unknown) => boolean): Promise<unknown> =>
      await new Promise((resolve, reject) => {
        const existing = messages.find(predicate);
        if (existing) {
          resolve(existing);
          return;
        }
        const timer = setTimeout(() => {
          const waiter = waiters.find((entry) => entry.timer === timer);
          if (waiter) waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error("timed out waiting for relay websocket message"));
        }, 5000);
        waiters.push({ predicate, resolve, reject, timer });
      });

    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    socket.send(JSON.stringify({ type: "ping", id: "early" }));

    await expect(
      waitForMessage((message) => (message as { type?: string }).type === "ready"),
    ).resolves.toMatchObject({ type: "ready" });
    await expect(
      waitForMessage((message) => (message as { id?: string }).id === "early"),
    ).resolves.toMatchObject({ type: "pong", id: "early" });
  });

  it("fails pending visitor HTTP requests immediately when the host disconnects", async () => {
    const relay = new RelayServer({
      host: "127.0.0.1",
      port: 0,
      requestTimeoutMs: 60_000,
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());
    const control = await openRawHost(relayInfo.port, "srv-pending");

    const responsePromise = fetch(`http://127.0.0.1:${relayInfo.port}/s/srv-pending/api/snapshot`);
    await expect(readRawHostFrame(control)).resolves.toMatchObject({
      t: "req",
      path: "/api/snapshot",
    });
    control.close();

    const response = await responsePromise;
    expect(response.status).toBe(502);
    await expect(response.text()).resolves.toContain("Host disconnected.");
  });

  it("fails visitor HTTP requests immediately when sending to the host throws", async () => {
    const relay = new RelayServer({
      host: "127.0.0.1",
      port: 0,
      requestTimeoutMs: 60_000,
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());
    await openRawHost(relayInfo.port, "srv-send-fail");

    const state = relayRuntime(relay) as unknown as {
      hosts: Map<string, { control: WebSocket }>;
      pending: Map<string, unknown>;
    };
    const control = state.hosts.get("srv-send-fail")?.control;
    expect(control).toBeDefined();
    control!.send = (() => {
      throw new Error("send failed");
    }) as WebSocket["send"];

    const response = await fetch(`http://127.0.0.1:${relayInfo.port}/s/srv-send-fail/api/snapshot`);

    expect(response.status).toBe(502);
    await expect(response.text()).resolves.toContain("server offline");
    expect(state.pending.size).toBe(0);
  });

  it("fails visitor HTTP requests immediately when the host control outbound queue is full", async () => {
    const relay = new RelayServer({
      host: "127.0.0.1",
      port: 0,
      requestTimeoutMs: 60_000,
      maxWebSocketOutboundBufferBytes: 512,
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());
    await openRawHost(relayInfo.port, "srv-slow-host");

    const state = relayRuntime(relay) as unknown as {
      hosts: Map<string, { control: WebSocket }>;
      pending: Map<string, unknown>;
    };
    const control = state.hosts.get("srv-slow-host")?.control;
    expect(control).toBeDefined();
    Object.defineProperty(control!, "bufferedAmount", {
      configurable: true,
      value: 1024,
    });

    const response = await fetch(`http://127.0.0.1:${relayInfo.port}/s/srv-slow-host/api/snapshot`);

    expect(response.status).toBe(502);
    await expect(response.text()).resolves.toContain("server offline");
    expect(state.pending.size).toBe(0);
    expect(control!.readyState).toBe(WebSocket.OPEN);
  });

  it("evicts only the flooding channel when the host control link is congested", async () => {
    const relay = new RelayServer({
      host: "127.0.0.1",
      port: 0,
      requestTimeoutMs: 60_000,
      maxWebSocketPayloadBytes: 4096,
      maxWebSocketOutboundBufferBytes: 4096,
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());
    const control = await openRawHost(relayInfo.port, "srv-congested");

    const openVisitor = async (name: string): Promise<WebSocket> => {
      const visitor = new WebSocket(`ws://127.0.0.1:${relayInfo.port}/s/srv-congested/${name}`);
      cleanups.push(() => visitor.close());
      await new Promise<void>((resolve, reject) => {
        visitor.once("open", resolve);
        visitor.once("error", reject);
      });
      return visitor;
    };
    // Frames may land before a reader attaches (ws drops unlistened
    // messages), so collect them through a permanent queued listener.
    const hostFrames: Array<{ t: string; id?: string; reason?: string; data?: string }> = [];
    const frameWaiters: Array<{
      readonly predicate: (frame: { t: string; id?: string }) => boolean;
      readonly resolve: (frame: { t: string; id?: string; reason?: string; data?: string }) => void;
    }> = [];
    const onHostFrame = (data: RawData) => {
      const parsed = JSON.parse(String(data)) as {
        t: string;
        id?: string;
        reason?: string;
        data?: string;
      };
      hostFrames.push(parsed);
      for (const waiter of [...frameWaiters]) {
        if (!waiter.predicate(parsed)) continue;
        frameWaiters.splice(frameWaiters.indexOf(waiter), 1);
        waiter.resolve(parsed);
      }
    };
    control.on("message", onHostFrame);
    cleanups.push(() => {
      control.off("message", onHostFrame);
    });
    const nextHostFrame = async (
      predicate: (frame: { t: string; id?: string }) => boolean,
    ): Promise<{ t: string; id?: string; reason?: string; data?: string }> => {
      const existing = hostFrames.find(predicate);
      if (existing) return existing;
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for host frame")), 5000);
        frameWaiters.push({
          predicate,
          resolve: (frame) => {
            clearTimeout(timer);
            resolve(frame);
          },
        });
      });
    };

    const visitorA = await openVisitor("pipe-a");
    const visitorB = await openVisitor("pipe-b");
    const openA = (await nextHostFrame((frame) => frame.t === "ws-open")) as {
      t: string;
      id: string;
    };
    const openB = (await nextHostFrame(
      (frame) => frame.t === "ws-open" && frame.id !== openA.id,
    )) as { t: string; id: string };
    expect(openA.t).toBe("ws-open");
    expect(openB.t).toBe("ws-open");

    // Simulate a congested host control link (receiver not draining).
    const state = relayRuntime(relay) as unknown as {
      hosts: Map<string, { control: WebSocket; channelBytes: Map<string, number> }>;
      visitors: Map<string, unknown>;
    };
    const hostEntry = state.hosts.get("srv-congested")!;
    Object.defineProperty(hostEntry.control, "bufferedAmount", {
      configurable: true,
      value: 8192,
    });

    // Channel A sends into the congested link: it is evicted alone — the
    // control socket, channel B, and any in-flight requests are untouched.
    const closedA = waitRelaySocketClose(visitorA);
    visitorA.send("flood");
    const closeFrame = await nextHostFrame((frame) => frame.t === "ws-close");
    expect(closeFrame).toMatchObject({
      t: "ws-close",
      id: openA.id,
      reason: "relay link congestion",
    });
    expect(await closedA).toMatchObject({ code: 1006 });
    expect(hostEntry.control.readyState).toBe(WebSocket.OPEN);
    expect(state.visitors.has(openA.id)).toBe(false);

    // After the link drains, the healthy channel still delivers end to end.
    Object.defineProperty(hostEntry.control, "bufferedAmount", {
      configurable: true,
      value: 0,
    });
    visitorB.send("hello");
    const data = await nextHostFrame((frame) => frame.t === "ws-data" && frame.id === openB.id);
    expect(data).toMatchObject({ t: "ws-data", data: "hello" });
  });

  it("tells the host to drop a channel when the visitor socket dies mid-forward", async () => {
    const relay = new RelayServer({ host: "127.0.0.1", port: 0, requestTimeoutMs: 60_000 });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());
    const control = await openRawHost(relayInfo.port, "srv-zombie");

    const visitor = new WebSocket(`ws://127.0.0.1:${relayInfo.port}/s/srv-zombie/pipe`);
    cleanups.push(() => visitor.close());
    await new Promise<void>((resolve, reject) => {
      visitor.once("open", resolve);
      visitor.once("error", reject);
    });
    // The frame may land before a reader attaches; poll the buffered frames.
    let opened: { t: string; id: string } | undefined;
    await expect
      .poll(() => {
        const state = relayRuntime(relay) as unknown as { visitors: Map<string, unknown> };
        if (state.visitors.size > 0 && !opened) {
          opened = { t: "ws-open", id: [...state.visitors.keys()][0]! };
        }
        return state.visitors.size;
      })
      .toBe(1);
    const channelId = opened!.id;
    expect(opened!.t).toBe("ws-open");

    // The visitor socket can no longer accept writes (vanished mid-forward).
    const state = relayRuntime(relay) as unknown as {
      visitors: Map<string, { socket: WebSocket }>;
    };
    const entry = state.visitors.get(channelId);
    expect(entry).toBeDefined();
    entry!.socket.send = (() => {
      throw new Error("socket gone");
    }) as WebSocket["send"];

    control.send(JSON.stringify({ t: "ws-data", id: channelId, data: "payload" }));
    // The buffered ws-open frame may still be in flight ahead of the close.
    let closeFrame = (await readRawHostFrame(control)) as { t: string; id: string };
    while (closeFrame.t !== "ws-close") {
      closeFrame = (await readRawHostFrame(control)) as { t: string; id: string };
    }
    expect(closeFrame.id).toBe(channelId);
    expect(state.visitors.has(channelId)).toBe(false);
  });

  it("rejects a request whose relay frame would exceed the host receive limit with 413", async () => {
    const relay = new RelayServer({
      host: "127.0.0.1",
      port: 0,
      requestTimeoutMs: 60_000,
      maxWebSocketPayloadBytes: 2048,
      maxWebSocketOutboundBufferBytes: 4096,
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());
    await openRawHost(relayInfo.port, "srv-oversize");

    // The body alone is bounded, but base64 expansion plus headers plus JSON
    // escaping push this frame past the host's receive limit. It must fail
    // THIS request with 413, never kill the shared control socket.
    const response = await fetch(`http://127.0.0.1:${relayInfo.port}/s/srv-oversize/api/snapshot`, {
      method: "POST",
      body: "x".repeat(4096),
    });
    expect(response.status).toBe(413);
    await expect(response.text()).resolves.toContain("request too large for the relay link");
    const state = relayRuntime(relay) as unknown as {
      hosts: Map<string, { control: WebSocket }>;
      pending: Map<string, unknown>;
    };
    expect(state.hosts.get("srv-oversize")!.control.readyState).toBe(WebSocket.OPEN);
    expect(state.pending.size).toBe(0);
  });

  it("admits at most 16 concurrent relayed requests per visitor and rejects the rest with 429", async () => {
    const relay = new RelayServer({ host: "127.0.0.1", port: 0, requestTimeoutMs: 60_000 });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());
    await openRawHost(relayInfo.port, "srv-capped");

    // The raw host never answers, so all 16 admitted requests stay pending.
    // Abort them before the shared afterEach disposes the relay — on success
    // and on assertion failure — so their client sockets join instead of
    // lingering past teardown. allSettled attaches rejection handlers up
    // front so an early network failure cannot surface as unhandled; after
    // the abort every request must reject with AbortError — a fulfillment or
    // any other rejection means it failed before cleanup.
    const abort = new AbortController();
    const admitted: Array<Promise<Response>> = [];
    for (let index = 0; index < 16; index += 1) {
      admitted.push(
        fetch(`http://127.0.0.1:${relayInfo.port}/s/srv-capped/api/snapshot?i=${index}`, {
          signal: abort.signal,
        }),
      );
    }
    const settled = Promise.allSettled(admitted);
    let earlyFailures: string[] = [];
    try {
      const { pending } = relayRuntime(relay);
      await vi.waitFor(() => expect(pending.size).toBe(16), { timeout: 5000 });

      const overflow = await fetch(
        `http://127.0.0.1:${relayInfo.port}/s/srv-capped/api/snapshot?overflow`,
        { signal: AbortSignal.timeout(5000) },
      );
      expect(overflow.status).toBe(429);
      await expect(overflow.text()).resolves.toBe("relay admission limit");
      expect(pending.size).toBe(16);
    } finally {
      abort.abort();
      const results = await settled;
      earlyFailures = results.flatMap((result, index) => {
        if (result.status === "fulfilled") return [`#${index} fulfilled`];
        const reason = result.reason as { name?: string; message?: string };
        return reason?.name === "AbortError"
          ? []
          : [
              `#${index} rejected early: ${reason?.name ?? "unknown"}: ${reason?.message ?? String(reason)}`,
            ];
      });
    }
    // Reached only when the try block did not throw, so a primary assertion
    // failure is never masked by this cleanup check.
    expect(earlyFailures).toEqual([]);
  });

  it("caps concurrent channels per visitor with a 1013 close (32 per client)", async () => {
    const relay = new RelayServer({ host: "127.0.0.1", port: 0, requestTimeoutMs: 60_000 });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());
    await openRawHost(relayInfo.port, "srv-chan-cap");

    const sockets: WebSocket[] = [];
    const openVisitor = (): Promise<WebSocket> => {
      const visitor = new WebSocket(
        `ws://127.0.0.1:${relayInfo.port}/s/srv-chan-cap/ch-${randomUUID()}`,
      );
      cleanups.push(() => visitor.close());
      return new Promise<WebSocket>((resolve, reject) => {
        visitor.once("open", () => resolve(visitor));
        visitor.once("error", reject);
      });
    };
    for (let index = 0; index < 32; index += 1) {
      sockets.push(await openVisitor());
    }
    // The 33rd channel from the same client (same loopback address, so the
    // same stable clientId) is refused with the RFC "try again later" code.
    const over = await openVisitor();
    const closed = waitRelaySocketClose(over);
    expect(await closed).toMatchObject({ code: 1013, reason: "relay admission limit" });
    for (const socket of sockets) {
      expect(socket.readyState).toBe(WebSocket.OPEN);
    }
  });

  it("ignores HTTP responses from a different registered host", async () => {
    const relay = new RelayServer({
      host: "127.0.0.1",
      port: 0,
      requestTimeoutMs: 60_000,
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());
    const hostA = await openRawHost(relayInfo.port, "srv-a");
    const hostB = await openRawHost(relayInfo.port, "srv-b");

    const responsePromise = fetch(`http://127.0.0.1:${relayInfo.port}/s/srv-a/api/snapshot`);
    const requestFrame = await readRawHostFrame(hostA);
    expect(requestFrame).toMatchObject({
      t: "req",
      path: "/api/snapshot",
    });
    const requestId = (requestFrame as { id: string }).id;
    let settled = false;
    void responsePromise.then(() => {
      settled = true;
    });

    hostB.send(
      JSON.stringify({
        t: "res",
        id: requestId,
        status: 200,
        headers: { "content-type": "text/plain" },
        body: Buffer.from("wrong host").toString("base64"),
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(settled).toBe(false);

    hostA.send(
      JSON.stringify({
        t: "res",
        id: requestId,
        status: 200,
        headers: { "content-type": "text/plain" },
        body: Buffer.from("right host").toString("base64"),
      }),
    );

    const response = await responsePromise;
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("right host");
  });

  it("closes visitor WebSockets when the registered host disconnects", async () => {
    const relay = new RelayServer({ host: "127.0.0.1", port: 0 });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());
    const control = await openRawHost(relayInfo.port, "srv-ws");

    const visitor = new WebSocket(`ws://127.0.0.1:${relayInfo.port}/s/srv-ws/ws?ticket=t`);
    cleanups.push(() => visitor.close());
    await new Promise<void>((resolve, reject) => {
      visitor.once("open", resolve);
      visitor.once("error", reject);
    });
    await expect(readRawHostFrame(control)).resolves.toMatchObject({
      t: "ws-open",
      path: "/ws?ticket=t",
    });

    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      visitor.once("close", (code, reason) => {
        resolve({ code, reason: reason.toString() });
      });
    });
    control.close();

    await expect(closed).resolves.toEqual({
      code: 1012,
      reason: "Host disconnected.",
    });
  });

  it("forwards visitor close notices through the reserved host control budget", async () => {
    const relay = new RelayServer({
      host: "127.0.0.1",
      port: 0,
      maxWebSocketOutboundBufferBytes: 512,
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());
    const control = await openRawHost(relayInfo.port, "srv-close-notice");

    const visitor = new WebSocket(`ws://127.0.0.1:${relayInfo.port}/s/srv-close-notice/ws`);
    cleanups.push(() => visitor.close());
    await new Promise<void>((resolve, reject) => {
      visitor.once("open", resolve);
      visitor.once("error", reject);
    });
    const openFrame = (await readRawHostFrame(control)) as { id: string };
    expect(openFrame).toMatchObject({ t: "ws-open" });

    Object.defineProperty(control, "bufferedAmount", {
      configurable: true,
      value: 1024,
    });
    visitor.close();

    await expect(readRawHostFrame(control)).resolves.toMatchObject({
      t: "ws-close",
      id: openFrame.id,
    });
    expect(control.readyState).toBe(WebSocket.OPEN);
  });

  it("drops slow visitor WebSockets before relay outbound buffers grow unbounded", async () => {
    const relay = new RelayServer({
      host: "127.0.0.1",
      port: 0,
      maxWebSocketOutboundBufferBytes: 512,
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());
    const control = await openRawHost(relayInfo.port, "srv-slow-visitor");

    const visitor = new WebSocket(
      `ws://127.0.0.1:${relayInfo.port}/s/srv-slow-visitor/ws?ticket=t`,
    );
    cleanups.push(() => visitor.close());
    await new Promise<void>((resolve, reject) => {
      visitor.once("open", resolve);
      visitor.once("error", reject);
    });
    const openFrame = (await readRawHostFrame(control)) as { id: string };
    expect(openFrame).toMatchObject({ t: "ws-open", path: "/ws?ticket=t" });

    const state = relayRuntime(relay) as unknown as {
      visitors: Map<string, { socket: WebSocket }>;
    };
    const serverSideVisitor = state.visitors.get(openFrame.id)?.socket;
    expect(serverSideVisitor).toBeDefined();
    Object.defineProperty(serverSideVisitor!, "bufferedAmount", {
      configurable: true,
      value: 1024,
    });
    const closed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("slow visitor stayed open")), 1000);
      visitor.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      visitor.once("error", reject);
    });

    control.send(JSON.stringify({ t: "ws-data", id: openFrame.id, data: "hello" }));

    await expect(closed).resolves.toBeUndefined();
    expect(state.visitors.has(openFrame.id)).toBe(false);
  });

  it("terminates registered hosts that stop answering relay heartbeat pings", async () => {
    const relay = new RelayServer({
      host: "127.0.0.1",
      port: 0,
      webSocketHeartbeatIntervalMs: 20,
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());

    const control = new WebSocket(`ws://127.0.0.1:${relayInfo.port}/host`, { autoPong: false });
    cleanups.push(() => control.terminate());
    await new Promise<void>((resolve, reject) => {
      control.once("open", resolve);
      control.once("error", reject);
    });
    const closed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("stale host control stayed open")), 1000);
      control.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      control.once("error", reject);
    });

    control.send(
      JSON.stringify({
        t: "register",
        protocolVersion: PORACODE_RELAY_PROTOCOL_VERSION,
        serverId: "srv-stale",
        secret: "stale-secret",
      }),
    );
    await expect(readRawHostFrame(control)).resolves.toMatchObject({
      t: "registered",
      serverId: "srv-stale",
    });

    await expect(closed).resolves.toBeUndefined();
    const response = await fetch(`http://127.0.0.1:${relayInfo.port}/s/srv-stale/healthz`);
    expect(response.status).toBe(502);
  });

  it("closes host control sockets that do not register", async () => {
    const relay = new RelayServer({
      host: "127.0.0.1",
      port: 0,
      hostRegistrationTimeoutMs: 20,
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());

    const control = new WebSocket(`ws://127.0.0.1:${relayInfo.port}/host`);
    cleanups.push(() => control.terminate());
    await new Promise<void>((resolve, reject) => {
      control.once("open", resolve);
      control.once("error", reject);
    });

    const closed = new Promise<{ code: number; reason: string }>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("unregistered host control stayed open")),
        1000,
      );
      control.once("close", (code, reason) => {
        clearTimeout(timer);
        resolve({ code, reason: reason.toString() });
      });
      control.once("error", reject);
    });

    await expect(closed).resolves.toEqual({
      code: 1008,
      reason: "host must register first",
    });
  });

  it("does not retain a host when the registration acknowledgement is congested", async () => {
    const relay = new RelayServer({
      host: "127.0.0.1",
      port: 0,
      maxWebSocketOutboundBufferBytes: 1,
    });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());

    const control = new WebSocket(`ws://127.0.0.1:${relayInfo.port}/host`);
    cleanups.push(() => control.terminate());
    await new Promise<void>((resolve, reject) => {
      control.once("open", resolve);
      control.once("error", reject);
    });
    const closed = waitRelaySocketClose(control);
    control.send(
      JSON.stringify({
        t: "register",
        protocolVersion: PORACODE_RELAY_PROTOCOL_VERSION,
        serverId: "srv-congested-registration",
        secret: "raw-secret",
      }),
    );

    await expect(closed).resolves.toMatchObject({ code: 1013, reason: "relay link congestion" });
    const state = relayRuntime(relay) as unknown as { hosts: Map<string, unknown> };
    expect(state.hosts.has("srv-congested-registration")).toBe(false);
  });

  it("prevents hijacking an offline server id with a different secret", async () => {
    const relay = new RelayServer({ host: "127.0.0.1", port: 0 });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());

    async function tryRegister(
      serverId: string,
      secret: string,
    ): Promise<{
      outcome: "registered" | "closed";
      reason?: string;
      control: WebSocket;
    }> {
      const control = new WebSocket(`ws://127.0.0.1:${relayInfo.port}/host`);
      cleanups.push(() => control.terminate());
      await new Promise<void>((resolve, reject) => {
        control.once("open", resolve);
        control.once("error", reject);
      });
      control.send(
        JSON.stringify({
          t: "register",
          protocolVersion: PORACODE_RELAY_PROTOCOL_VERSION,
          serverId,
          secret,
        }),
      );
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no register outcome")), 3000);
        control.once("message", (data) => {
          clearTimeout(timer);
          const frame = JSON.parse(String(data)) as { t: string };
          resolve({
            outcome: frame.t === "registered" ? "registered" : "closed",
            control,
          });
        });
        control.once("close", (code, reason) => {
          clearTimeout(timer);
          resolve({ outcome: "closed", reason: reason.toString(), control });
        });
      });
    }

    // Legit host binds the id, then goes offline (control socket drops).
    const legit = await tryRegister("srv-victim", "legit-secret");
    expect(legit.outcome).toBe("registered");
    legit.control.close();
    await waitRelaySocketClose(legit.control);
    // Let the relay process the control 'close' (delete the live host, keep the
    // durable binding) before the attacker races in.
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Attacker who knows the public serverId tries to claim it with a different
    // secret while the host is offline — must be rejected, not silently allowed.
    const attacker = await tryRegister("srv-victim", "attacker-secret");
    expect(attacker.outcome).toBe("closed");
    expect(attacker.reason).toBe("serverId already registered");

    const differentLength = await tryRegister("srv-victim", "legit-secret!");
    expect(differentLength.outcome).toBe("closed");
    expect(differentLength.reason).toBe("serverId already registered");

    // The legitimate host can still reconnect with its correct secret.
    const reconnect = await tryRegister("srv-victim", "legit-secret");
    expect(reconnect.outcome).toBe("registered");
  });

  it("rejects registering multiple server ids on one host control socket", async () => {
    const relay = new RelayServer({ host: "127.0.0.1", port: 0 });
    const relayInfo = await relay.start();
    cleanups.push(() => relay.dispose());
    const control = await openRawHost(relayInfo.port, "srv-first");

    const closed = new Promise<{ code: number; reason: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("host control stayed open")), 1000);
      control.once("close", (code, reason) => {
        clearTimeout(timer);
        resolve({ code, reason: reason.toString() });
      });
      control.once("error", reject);
    });
    control.send(
      JSON.stringify({
        t: "register",
        protocolVersion: PORACODE_RELAY_PROTOCOL_VERSION,
        serverId: "srv-second",
        secret: "raw-secret",
      }),
    );

    await expect(closed).resolves.toEqual({
      code: 1008,
      reason: "host control already registered",
    });
    const response = await fetch(`http://127.0.0.1:${relayInfo.port}/s/srv-first/healthz`);
    expect(response.status).toBe(502);
  });
});

/**
 * Direct coverage of the identity derivation (the e2e suite can only observe
 * same-source visitors, since every visitor in-process shares one loopback
 * address). Distinct-visitor differentiation, normalization, stability, and
 * opacity are asserted on the pure function.
 */
describe("relayVisitorClientId", () => {
  const salt = randomBytes(32);

  it("gives distinct source addresses distinct identities", () => {
    const ids = new Set([
      relayVisitorClientId(salt, "127.0.0.1"),
      relayVisitorClientId(salt, "127.0.0.2"),
      relayVisitorClientId(salt, "10.1.2.3"),
      relayVisitorClientId(salt, "2001:db8::1"),
    ]);
    expect(ids.size).toBe(4);
  });

  it("is stable per address and bounded/opaque on the wire", () => {
    const id = relayVisitorClientId(salt, "192.168.1.7");
    expect(relayVisitorClientId(salt, "192.168.1.7")).toBe(id);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(id).not.toContain("192.168");
  });

  it("normalizes ::ffff:-mapped forms onto the plain IPv4 identity", () => {
    expect(relayVisitorClientId(salt, "::ffff:192.168.1.7")).toBe(
      relayVisitorClientId(salt, "192.168.1.7"),
    );
  });

  it("degrades a missing address to one bounded shared identity", () => {
    expect(relayVisitorClientId(salt, undefined)).toMatch(/^[0-9a-f]{32}$/);
    expect(relayVisitorClientId(salt, undefined)).toBe(relayVisitorClientId(salt, "unknown"));
  });

  it("is not linkable across relays (per-relay salts)", () => {
    expect(relayVisitorClientId(randomBytes(32), "127.0.0.1")).not.toBe(
      relayVisitorClientId(randomBytes(32), "127.0.0.1"),
    );
  });
});
