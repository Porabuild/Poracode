// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { expect, it, vi } from "vitest";
import { RemoteDesktopClient } from "@/shared/remote/client";
import { RemoteSocketReconnectPolicy } from "@/shared/remote/socketPolicy";
import {
  __resetRemoteServersStoreForTest,
  useRemoteServersStore,
} from "@/renderer/state/remoteServersStore";
import type { RemoteSocketLike } from "@/renderer/state/remoteServers/types";
import { createMigratedTestDb, startTestHostd } from "../fixtures/hostdTestFixture";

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
