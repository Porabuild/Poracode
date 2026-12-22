// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, buildConnector } from "undici";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteDesktopClient } from "@/shared/remote/client";
import { REMOTE_SOCKET_POLICY, RemoteSocketReconnectPolicy } from "@/shared/remote/socketPolicy";
import {
  __resetRemoteServersStoreForTest,
  useRemoteServersStore,
} from "@/renderer/state/remoteServersStore";
import { remoteConnectionKey, type RemoteSocketLike } from "@/renderer/state/remoteServers/types";
import { remoteServerSnapshotSeq } from "@/renderer/state/remoteServers/eventSocketRegistry";
import {
  createMigratedTestDb,
  startTestHostd,
  type StartedTestHostd,
} from "../fixtures/hostdTestFixture";
import { ConstrainedTcpProxy } from "./helpers/constrainedTcpProxy";

it.each(["desktop", "helper"])(
  "pairs and reconnects the renderer to %s hostd without waiting for metadata",
  async (mode) => {
    const root = mkdtempSync(join(tmpdir(), "poracode-session-"));
    const metadata = Promise.withResolvers<void>();
    let delay = false;
    const requests: string[] = [];
    const sockets: { socket: WebSocket; release: () => void; received: boolean }[] = [];
    const reset = vi.spyOn(RemoteSocketReconnectPolicy.prototype, "reset");
    try {
      createMigratedTestDb(join(root, "state.sqlite")).close();
      const host = await startTestHostd({ dataRoot: root, extraArgs: ["--host-mode", mode] });
      try {
        if (!host.pairingToken) throw new Error("Missing pairing token");
        const store = useRemoteServersStore.getState();
        store.setClientFactory(
          (endpoint, token) =>
            new RemoteDesktopClient(endpoint, token, async (url, init) => {
              const path = new URL(url).pathname;
              requests.push(path);
              const response = await fetch(url, init as RequestInit);
              if (delay && (path === "/api/agent-statuses" || path === "/api/host/describe"))
                await metadata.promise;
              return response;
            }),
        );
        store.setSocketFactory((url) => {
          const socket = new WebSocket(url);
          const gate = Promise.withResolvers<void>();
          const transport = { socket, release: gate.resolve, received: false };
          sockets.push(transport);
          const live: RemoteSocketLike = {
            get readyState() {
              return socket.readyState;
            },
            close: () => socket.close(),
            send: (data) => socket.send(data),
            onmessage: null,
            onclose: null,
          };
          socket.onopen = () => live.onopen?.();
          socket.onclose = (event) => live.onclose?.(event);
          socket.onmessage = (event) => {
            transport.received = true;
            void gate.promise.then(() => live.onmessage?.(event));
          };
          return live;
        });
        const record = await store.pairServer({
          endpoint: host.httpBaseUrl,
          token: host.pairingToken,
        });
        await vi.waitFor(() => expect(sockets[0]?.received).toBe(true));
        expect(requests.filter((path) => path === "/api/snapshot")).toHaveLength(1);
        expect(reset).not.toHaveBeenCalled();
        sockets[0]!.release();
        await vi.waitFor(() => expect(reset).toHaveBeenCalledTimes(1));
        requests.length = 0;
        delay = true;
        const reconnect = store.reconnectServer(record.desktopId);
        try {
          await vi.waitFor(() => expect(sockets[1]?.received).toBe(true));
          expect(reset).toHaveBeenCalledTimes(1);
          sockets[1]!.release();
          await vi.waitFor(() => expect(reset).toHaveBeenCalledTimes(2));
          for (const path of [
            "/api/snapshot",
            "/api/agent-statuses",
            "/api/host/describe",
            "/.well-known/poracode/environment",
            "/api/auth/websocket-ticket",
          ])
            expect(requests.filter((request) => request === path)).toHaveLength(1);
        } finally {
          delay = false;
          metadata.resolve();
          await reconnect;
        }
        requests.length = 0;
        for (let i = 0; i < 10; i++)
          store.scheduleServerRefresh(record.desktopId, { agentStatusesOnly: true });
        await vi.waitFor(() => expect(requests).toContain("/api/agent-statuses"), {
          timeout: 3000,
        });
        expect(requests.filter((path) => path === "/api/agent-statuses")).toHaveLength(1);
        expect(requests).not.toContain("/api/snapshot");
      } finally {
        __resetRemoteServersStoreForTest();
        for (const { socket } of sockets) socket.terminate();
        await host.dispose();
      }
    } finally {
      reset.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

describe.each(["desktop", "helper"])("automatic reconnect to %s hostd", (mode) => {
  let root: string;
  let host: StartedTestHostd;
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "poracode-reconnect-"));
    const db = createMigratedTestDb(join(root, "state.sqlite"));
    try {
      db.prepare(
        "INSERT INTO projects(id,name,location_kind,location_path,created_at) VALUES ('p','test','posix',?,?)",
      ).run(root, new Date().toISOString());
    } finally {
      db.close();
    }
    host = await startTestHostd({ dataRoot: root, extraArgs: ["--host-mode", mode] });
  });
  afterEach(async () => {
    try {
      await host?.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each([
    { rttMs: 0, loss: false },
    { rttMs: 600, loss: false },
    { rttMs: 600, loss: true },
    { rttMs: 1500, loss: false },
    { rttMs: 1500, loss: true },
  ])(
    "replays missed events at $rttMs ms RTT, first-segment loss=$loss",
    async ({ rttMs, loss }) => {
      const sockets: WebSocket[] = [];
      if (!host.pairingToken) throw new Error("Missing pairing token");
      const origin = new URL(host.httpBaseUrl);
      const link = await ConstrainedTcpProxy.start({
        label: mode,
        upstreamHost: host.host,
        upstreamPort: host.port,
        oneWayDelayMs: rttMs / 2,
        bytesPerSecond: 1_000_000,
        sliceBytes: 1460,
        loseFirstResponseSegment: loss,
      });
      // Dial the proxy while preserving the original HTTP Host header.
      const connect = buildConnector({});
      const dispatcher = new Agent({
        connect: (options, callback) => connect({ ...options, port: String(link.port) }, callback),
      });
      try {
        const store = useRemoteServersStore.getState();
        const handshake = ["/.well-known/poracode/environment", "/api/auth/websocket-ticket"];
        const requests: string[] = [];
        const frames: { type: string; seq: number }[] = [];
        let started = 0;
        let firstRequest = 0;
        let firstResponse = 0;
        let lastRequest = 0;
        let readyAt = 0;
        // Provision directly. Only the renderer's automatic retry uses the impaired link.
        store.setClientFactory(
          (endpoint, token) =>
            new RemoteDesktopClient(endpoint, token, async (url, init) => {
              if (!started) return fetch(url, init as RequestInit);
              const path = new URL(url).pathname;
              requests.push(path);
              // Agent detection and catalog refreshes run independently of the handshake.
              if (!handshake.includes(path)) return fetch(url, init as RequestInit);
              lastRequest = performance.now();
              firstRequest ||= lastRequest;
              const response = await fetch(url, { ...init, dispatcher } as RequestInit);
              firstResponse ||= performance.now();
              return response;
            }),
        );
        store.setSocketFactory((url) => {
          const target = new URL(url);
          if (started) target.port = String(link.port);
          const socket = new WebSocket(target.href, { headers: { host: origin.host } });
          sockets.push(socket);
          socket.on("message", (data) => {
            const frame = JSON.parse(data.toString()) as { type: string; seq: number };
            if (frame.type === "ready") readyAt = performance.now();
            if (["ready", "event", "resync-required"].includes(frame.type))
              frames.push({ type: frame.type, seq: frame.seq });
          });
          return socket as unknown as RemoteSocketLike;
        });
        const record = await store.pairServer({
          endpoint: host.httpBaseUrl,
          token: host.pairingToken,
        });
        const key = remoteConnectionKey(record);
        await vi.waitFor(() => expect(readyAt).toBeGreaterThan(0));
        const cursor = remoteServerSnapshotSeq(key);
        const writer = new RemoteDesktopClient(host.httpBaseUrl, record.accessToken);
        frames.length = 0;
        readyAt = 0;
        started = performance.now();
        sockets[0]!.terminate();
        for (let i = 1; i <= 3; i++)
          await writer.projectCommand(
            { kind: "update", projectId: "p", patch: { name: "missed-" + i } },
            { commandId: randomUUID() },
          );
        // Parallel ticket + descriptor, then upgrade. Each lost segment costs one RTT.
        const networkMs = (loss ? 4 : 2) * rttMs;
        // Budget one second for the first retry and two for host/CI scheduling.
        const budgetMs = networkMs + 3000;
        await vi.waitFor(() => expect(remoteServerSnapshotSeq(key)).toBe(cursor + 3), {
          timeout: budgetMs,
          interval: 20,
        });
        const elapsedMs = Math.round(performance.now() - started);
        console.info({
          mode,
          rttMs,
          loss,
          retryMs: Math.round(firstRequest - started),
          handshakeMs: Math.round(readyAt - firstRequest),
          readyMs: Math.round(readyAt - started),
          elapsedMs,
        });
        expect(elapsedMs).toBeLessThan(budgetMs);
        expect(firstRequest - started).toBeGreaterThanOrEqual(
          REMOTE_SOCKET_POLICY.reconnectBaseMs / 2 - 5,
        );
        expect(readyAt - firstRequest).toBeGreaterThanOrEqual(networkMs - 5);
        expect(lastRequest).toBeLessThan(firstResponse);
        expect(requests.filter((path) => handshake.includes(path)).sort()).toEqual(handshake);
        expect(requests).not.toContain("/api/snapshot");
        expect(sockets).toHaveLength(2);
        expect(link.stats().serverToClient.lostSegments).toBe(loss ? 3 : 0);
        expect(frames).toEqual([
          { type: "ready", seq: cursor + 3 },
          ...[1, 2, 3].map((i) => ({ type: "event", seq: cursor + i })),
        ]);
      } finally {
        __resetRemoteServersStoreForTest();
        for (const socket of sockets) socket.terminate();
        await dispatcher.destroy();
        await link.close();
      }
    },
  );
});
