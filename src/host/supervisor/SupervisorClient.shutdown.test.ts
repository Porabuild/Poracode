vi.mock(
  "@/shared/ipc/transport/framedChild",
  async () => import("@/shared/ipc/transport/framedChild.testFixtures"),
);
vi.mock(
  "@/host/supervisor/nativeSupervisor",
  async () => import("@/host/supervisor/nativeSupervisor.testFixtures"),
);
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupervisorEvent } from "@/shared/ipc";

const mocks = vi.hoisted(() => ({
  fork: vi.fn<(...args: unknown[]) => unknown>(),
  terminate: vi.fn<(child: unknown) => void>(),
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  fork: mocks.fork,
}));
vi.mock("@/shared/processTree", () => ({ terminateChildProcessTree: mocks.terminate }));

import { SupervisorClient } from "./SupervisorClient";

class FakeChild extends EventEmitter {
  connected = true;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdout = null;
  stderr = null;
  send = vi.fn<(message: unknown, callback?: (error: Error | null) => void) => boolean>(
    (_message, callback) => {
      callback?.(null);
      return true;
    },
  );
  kill = vi.fn<(signal?: NodeJS.Signals) => boolean>(() => true);
  finish() {
    this.connected = false;
    this.exitCode = 0;
    this.emit("exit", 0, null);
    this.emit("close", 0, null);
  }
}

function fixture(
  onReset: () => void | Promise<void> = vi.fn<() => void>(),
  confirmThreadStop?: (id: string) => Promise<void>,
) {
  const first = new FakeChild();
  const second = new FakeChild();
  mocks.fork.mockReturnValueOnce(first).mockReturnValueOnce(second);
  const onEvent = vi.fn<(event: SupervisorEvent) => void>();
  const onOutputShed = vi.fn<(threadIds: string[]) => void>();
  const client = new SupervisorClient({
    baseDir: "/fixture",
    supervisorPath: "/fixture/supervisor.cjs",
    appVersion: "test",
    isDev: false,
    wslHelpersDir: "/fixture/wsl",
    secretStorageKey: "fixture",
    onEvent,
    onOutputShed,
    onReset,
    ...(confirmThreadStop ? { confirmThreadStop } : {}),
  });
  void client.start();
  return { client, first, second, onEvent, onOutputShed };
}

describe("SupervisorClient joined shutdown", () => {
  beforeEach(() => {
    mocks.fork.mockReset();
    mocks.terminate.mockReset();
  });

  it("waits for the Stop receipt after the supervisor has replied", async () => {
    const receipt = Promise.withResolvers<void>();
    const confirm = vi.fn<(id: string) => Promise<void>>(() => receipt.promise);
    const { client, first } = fixture(undefined, confirm);
    const interrupt = client.call("interruptThread", { threadId: "stopping" });
    const done = vi.fn<() => void>();
    const observed = interrupt.then(done, done);
    const request = first.send.mock.calls[0]?.[0] as { id: string };
    first.emit("message", { replyTo: request.id, ok: true, data: undefined });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(confirm).toHaveBeenCalledExactlyOnceWith("stopping");
    expect(done).not.toHaveBeenCalled();
    receipt.reject(new Error("Stop commit failed"));
    await expect(interrupt).rejects.toThrow("Stop commit failed");
    await observed;
    const disposal = client.dispose();
    first.finish();
    await disposal;
  });

  it("joins recovery after an unexpected exit before admitting a replacement", async () => {
    const recovery = Promise.withResolvers<void>();
    const { client, first, second } = fixture(() => recovery.promise);
    first.finish();
    const starting = client.start();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mocks.fork).toHaveBeenCalledOnce();
    recovery.resolve();
    await starting;
    expect(mocks.fork).toHaveBeenCalledTimes(2);
    const disposal = client.dispose();
    second.finish();
    await disposal;
  });

  it("cancels a queued replacement when stopped during unexpected exit recovery", async () => {
    const recovery = Promise.withResolvers<void>();
    const { client, first } = fixture(() => recovery.promise);
    first.finish();
    const starting = client.start();
    const stopping = client.stop(new Error("closing"));
    recovery.resolve();
    await Promise.all([starting, stopping]);
    expect(mocks.fork).toHaveBeenCalledOnce();
    await client.dispose();
  });

  it.each(["start", "restart"] as const)(
    "cancels %s and waiting calls after another stop during retirement",
    async (method) => {
      const recovery = Promise.withResolvers<void>();
      const { client, first } = fixture(() => recovery.promise);
      const retiring = client.stop(new Error("retiring"));
      const starting = client[method]();
      const call = client.call("any" as never, undefined as never);
      first.finish();
      const closing = client.stop(new Error("closing"));
      recovery.resolve();
      await expect(call).rejects.toThrow("Supervisor is not running.");
      await Promise.all([retiring, starting, closing]);
      expect(mocks.fork).toHaveBeenCalledOnce();
      await client.dispose();
    },
  );

  it("retains a failed recovery barrier through restart and shutdown", async () => {
    const recovery = Promise.withResolvers<void>();
    const { client, first } = fixture(() => recovery.promise);
    const restart = client.restart();
    first.finish();
    recovery.reject(new Error("native recovery refused"));
    await expect(restart).rejects.toThrow("native recovery refused");
    await expect(client.start()).rejects.toThrow("native recovery refused");
    await expect(client.dispose()).rejects.toThrow("native recovery refused");
    expect(mocks.fork).toHaveBeenCalledOnce();
  });

  it("waits for the retiring child and accepts its final events only before exit", async () => {
    const { client, first, onEvent } = fixture();
    let settled = false;
    const disposing = Promise.resolve(client.dispose()).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    const finalEvent: SupervisorEvent = { type: "git-changed", projectId: "fixture" };
    first.emit("message", finalEvent);
    expect(onEvent).toHaveBeenCalledExactlyOnceWith(finalEvent);
    first.exitCode = 0;
    first.emit("exit", 0, null);
    await Promise.resolve();
    expect(settled).toBe(false);
    // The process can exit before buffered IPC has finished reaching the parent.
    first.emit("message", finalEvent);
    expect(onEvent).toHaveBeenCalledTimes(2);
    first.finish();
    await disposing;
    first.emit("message", finalEvent);
    expect(onEvent).toHaveBeenCalledTimes(2);
    await expect(client.call("any" as never, undefined as never)).rejects.toThrow("disposed");
  });

  it("coalesces restarts and prevents a late replacement after disposal", async () => {
    const { client, first } = fixture();
    const restarting = client.restart();
    const secondRestart = client.restart();
    expect(secondRestart).toBe(restarting);
    const guarded = restarting.catch((error: unknown) => error);
    const disposing = client.dispose();
    expect(client.dispose()).toBe(disposing);
    first.finish();
    await disposing;
    expect(await guarded).toMatchObject({ message: "Supervisor client is disposed." });
    expect(mocks.fork).toHaveBeenCalledTimes(1);
  });

  it.each(["dispose", "stop"] as const)(
    "during %s sends resolved-envelope ACKs but blocks new credit and admission controls",
    async (operation) => {
      const { client, first } = fixture();
      first.emit("message", {
        kind: "supervisor-flow-control-capabilities",
        versions: [1],
        supportsCanonicalCredit: true,
        canonicalFlowGeneration: "retiring-boot",
        canonicalAdmissionVersions: [2],
      });
      client.acknowledgeCanonicalFlow(1);
      const retiring =
        operation === "dispose" ? client.dispose() : client.stop(new Error("test stop"));
      client.setEventBackpressured(false, undefined, { canonicalCreditBytes: 1_000 });
      client.setOutputBackpressured(false);
      client.sendCanonicalAdmissionControl({
        control: "canonical-admission-enable",
        version: 2,
        generation: "retiring-boot",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(first.send).toHaveBeenCalledExactlyOnceWith(
        { control: "ack-canonical-flow", ackSeq: 1, generation: "retiring-boot" },
        expect.any(Function),
      );

      // Envelopes arriving after retirement starts still release their credit.
      first.send.mockClear();
      client.acknowledgeCanonicalFlow(2);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(first.send).toHaveBeenCalledExactlyOnceWith(
        { control: "ack-canonical-flow", ackSeq: 2, generation: "retiring-boot" },
        expect.any(Function),
      );

      first.send.mockClear();
      client.acknowledgeCanonicalFlow(3);
      first.finish();
      await retiring;
      client.acknowledgeCanonicalFlow(4);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(first.send).not.toHaveBeenCalled();
      await client.dispose();
    },
  );

  it("does not launch a replacement until the prior supervisor exits", async () => {
    const { client, first, second } = fixture();
    const restarting = client.restart();
    expect(mocks.fork).toHaveBeenCalledTimes(1);
    first.finish();
    await restarting;
    expect(mocks.fork).toHaveBeenCalledTimes(2);
    const disposing = client.dispose();
    second.finish();
    await disposing;
  });

  it("ignores stale events, shed signals and replies from the replaced child", async () => {
    const { client, first, second, onEvent, onOutputShed } = fixture();
    const restarting = client.restart();
    first.finish();
    await restarting;
    const pending = client.call("any" as never, undefined as never);
    await vi.waitFor(() => expect(second.send).toHaveBeenCalled());
    const request = second.send.mock.calls[0]?.[0] as { id: string };
    first.emit("message", { type: "git-changed", projectId: "stale" });
    first.emit("message", { kind: "supervisor-output-shed", threadIds: ["stale"] });
    first.emit("message", { replyTo: request.id, ok: true, data: "stale" });
    second.emit("message", { replyTo: request.id, ok: true, data: "current" });
    await expect(pending).resolves.toBe("current");
    expect(onEvent).not.toHaveBeenCalled();
    expect(onOutputShed).not.toHaveBeenCalled();
    const disposing = client.dispose();
    second.finish();
    await disposing;
  });
});
