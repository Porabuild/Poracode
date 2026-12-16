import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FramedIpcTransport,
  type FramedIpcChannel,
} from "@/shared/ipc/transport/framedIpcTransport";
import type { SupervisorHandle } from "./nativeSupervisor";

const mocks = vi.hoisted(() => ({
  bindManagedHost:
    vi.fn<(root: string) => <T>(op: string, params: Record<string, unknown>) => Promise<T>>(),
  launchOverride: null as ((...args: unknown[]) => unknown) | null,
  launchSpy: vi.fn<(...args: unknown[]) => unknown>(),
}));

vi.mock("@/host/managedHost", () => ({
  bindManagedHost: mocks.bindManagedHost,
}));

vi.mock("./nativeSupervisor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./nativeSupervisor")>();
  return {
    ...actual,
    launchNativeSupervisor: (...args: Parameters<typeof actual.launchNativeSupervisor>) => {
      mocks.launchSpy(...args);
      return mocks.launchOverride
        ? mocks.launchOverride(...args)
        : actual.launchNativeSupervisor(...args);
    },
  };
});

vi.mock("@/supervisor/pty/ptyFactory", () => ({
  resolveSupervisorExecdPath: () => undefined,
}));

import { launchNativeSupervisor } from "./nativeSupervisor";
import { SupervisorClient } from "./SupervisorClient";

function createInMemoryChannel(): {
  channel: FramedIpcChannel<unknown, unknown> & {
    emitMessage: (message: unknown) => void;
    emitClose: (error?: Error) => void;
  };
  sent: unknown[];
} {
  let connected = true;
  const sent: unknown[] = [];
  const messageListeners = new Set<(message: unknown) => void>();
  const closeListeners = new Set<(error?: Error) => void>();
  const channel: FramedIpcChannel<unknown, unknown> & {
    emitMessage: (message: unknown) => void;
    emitClose: (error?: Error) => void;
  } = {
    get isConnected() {
      return connected;
    },
    send(message, callback) {
      sent.push(message);
      callback?.(null);
      return true;
    },
    onMessage(listener) {
      messageListeners.add(listener);
      return () => messageListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close() {
      if (!connected) return;
      connected = false;
      for (const listener of [...closeListeners]) listener();
    },
    emitMessage(message) {
      for (const listener of [...messageListeners]) listener(message);
    },
    emitClose(error) {
      connected = false;
      for (const listener of [...closeListeners]) listener(error);
    },
  };
  return { channel, sent };
}

function createFakeAsyncHandle(stopImpl?: () => Promise<void>) {
  const emitter = new EventEmitter<{ close: [number | null]; error: [Error] }>();
  const { channel, sent } = createInMemoryChannel();
  const stop = vi.fn<() => Promise<void>>(
    stopImpl ??
      (async () => {
        channel.close();
        emitter.emit("close", 0);
      }),
  );
  const handle: SupervisorHandle = Object.assign(emitter, {
    id: "async-gen",
    pid: 4242,
    ipcChannel: channel,
    stop,
  });
  return { handle, emitter, channel, sent, stop };
}

function createClient(onReset: () => void | Promise<void> = () => {}): SupervisorClient {
  return new SupervisorClient({
    baseDir: "/fixture",
    supervisorPath: "/fixture/supervisor.cjs",
    appVersion: "test",
    isDev: false,
    wslHelpersDir: "/fixture/wsl",
    secretStorageKey: "fixture",
    onEvent: () => {},
    onReset,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  mocks.bindManagedHost.mockReset();
  mocks.launchOverride = null;
  mocks.launchSpy.mockReset();
});

describe.skipIf(process.platform === "win32")(
  "nativeSupervisor idempotent stop and join race",
  () => {
    it("coalesces concurrent stop calls and tolerates join beating stop", async () => {
      const dir = mkdtempSync(join(tmpdir(), "pc-ns-"));
      const socketPath = join(dir, "s");
      const server = createServer();
      const peerConnected = Promise.withResolvers<Socket>();
      server.once("connection", (socket) => peerConnected.resolve(socket));
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      const invokeCalls: string[] = [];
      const joinStarted = Promise.withResolvers<void>();
      let peerTransport: FramedIpcTransport | undefined;
      const invoke = vi.fn<(op: string) => Promise<unknown>>(async (op: string) => {
        invokeCalls.push(op);
        if (op === "host.supervisor.launch") {
          return { id: "gen-1", pid: 9999, address: socketPath, token: "token-123" };
        }
        if (op === "host.supervisor.stop") {
          // Simulate the child closing the socket while `host.supervisor.stop`
          // is in flight so `host.supervisor.join` runs concurrently and retires
          // the generation before `stop` completes.
          peerTransport?.close();
          await joinStarted.promise;
          throw new Error("stale supervisor generation");
        }
        if (op === "host.supervisor.join") {
          joinStarted.resolve();
          return { code: 0 };
        }
        throw new Error(`unexpected op ${op}`);
      });
      mocks.bindManagedHost.mockReturnValue(invoke as never);

      try {
        const handle = await launchNativeSupervisor("/fixture/supervisor.cjs", {}, dir);
        const peerSocket = await peerConnected.promise;
        peerTransport = new FramedIpcTransport(peerSocket, {
          role: "supervisor",
          expectedToken: "token-123",
        });
        await peerTransport.ready;

        const closed = Promise.withResolvers<number | null>();
        handle.on("close", (code) => closed.resolve(code));

        await Promise.all([handle.stop(), handle.stop()]);
        expect(await closed.promise).toBe(0);
        expect(invokeCalls).toEqual([
          "host.supervisor.launch",
          "host.supervisor.stop",
          "host.supervisor.join",
        ]);
      } finally {
        peerTransport?.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);

describe("SupervisorClient async launch state machine", () => {
  it("coalesces stop with pending async launch and recovers if stop rejects", async () => {
    const launchGate = Promise.withResolvers<SupervisorHandle>();
    const second = createFakeAsyncHandle();
    let launchCount = 0;
    mocks.launchOverride = () => {
      launchCount += 1;
      return launchCount === 1 ? launchGate.promise : Promise.resolve(second.handle);
    };

    const client = createClient();
    const starting = client.start();
    await Promise.resolve();

    const failingStop = vi.fn<() => Promise<void>>().mockRejectedValue(new Error("stop failed"));
    const first = createFakeAsyncHandle(failingStop);
    const stopping = client.stop(new Error("cancelled"));
    launchGate.resolve(first.handle);

    await expect(stopping).rejects.toThrow("stop failed");
    await expect(starting).rejects.toThrow("stop failed");
    // A failed stop during pendingSpawn must not leave stopPromise wedged.
    await client.start();
    expect(mocks.launchSpy).toHaveBeenCalledTimes(2);
    const replyPromise = client.call("getResourceAdmissionStatus", {});
    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    const req = second.sent[0] as { id: string };
    second.channel.emitMessage({ replyTo: req.id, ok: true, data: { ok: true } });
    await expect(replyPromise).resolves.toEqual({ ok: true });
    await client.dispose();
  });

  it("clears stopPromise and retiringChild when child.stop() rejects so dispose can retry", async () => {
    let shouldFail = true;
    const { handle, emitter, channel, stop } = createFakeAsyncHandle(async () => {
      if (shouldFail) {
        shouldFail = false;
        throw new Error("transient stop failure");
      }
      channel.close();
      emitter.emit("close", 0);
    });
    mocks.launchOverride = async () => handle;

    const client = createClient();
    await client.start();
    await expect(client.stop(new Error("first stop"))).rejects.toThrow("transient stop failure");
    await expect(client.dispose()).resolves.toBeUndefined();
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("stops a late async handle when dispose interrupts launch and blocks replacement", async () => {
    const launchGate = Promise.withResolvers<SupervisorHandle>();
    const first = createFakeAsyncHandle();
    mocks.launchOverride = () => launchGate.promise;

    const client = createClient();
    const opening = client.start();
    const pendingCall = client.call("getResourceAdmissionStatus", {});
    await Promise.resolve();

    const disposing = client.dispose();
    launchGate.resolve(first.handle);

    await Promise.all([opening, disposing]);
    await expect(pendingCall).rejects.toThrow("Supervisor is not running.");
    expect(first.stop).toHaveBeenCalled();
    expect(mocks.launchSpy).toHaveBeenCalledTimes(1);
  });
});
