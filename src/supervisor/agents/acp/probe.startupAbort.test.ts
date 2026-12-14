import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { ProviderTransportProcess } from "@/shared/native/providerTransportClient";
import { probeAcpCapabilities } from "./probe";

const mocks = vi.hoisted(() => ({
  start: vi.fn<(...args: unknown[]) => unknown>(),
  stop: vi.fn<(target: ProviderTransportProcess) => Promise<void>>(),
}));

vi.mock("@/shared/native/providerTransportClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/native/providerTransportClient")>()),
  startProviderTransportSync: mocks.start,
}));
vi.mock("@/shared/native/stopProviderTransport", () => ({
  stopProviderTransport: mocks.stop,
}));

function fakeChild(): ProviderTransportProcess {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    requestMessages: new PassThrough({ objectMode: true }),
    messages: new PassThrough({ objectMode: true }),
    stderr: new PassThrough(),
    pid: undefined,
    providerPid: undefined,
    exitCode: null,
    signalCode: null,
    killed: false,
    kill() {
      this.killed = true;
      return true;
    },
    ref() {
      return this;
    },
    unref() {
      return this;
    },
  }) as unknown as ProviderTransportProcess;
}

describe("ACP probe startup cancellation", () => {
  it("retires the native helper when cancellation arrives before ready", async () => {
    const child = fakeChild();
    mocks.start.mockReset().mockReturnValue({
      child,
      ready: new Promise<void>(() => {}),
    });
    mocks.stop.mockReset().mockImplementation(async (target: ProviderTransportProcess) => {
      target.killed = true;
      target.emit("exit", null, "SIGTERM");
      target.emit("close", null, "SIGTERM");
    });

    const controller = new AbortController();
    const failureDetails: string[] = [];
    const pending = probeAcpCapabilities("unused-fixture", [], process.cwd(), {
      signal: controller.signal,
      timeoutMs: 10_000,
      onFailureDetail: (reason) => failureDetails.push(reason),
    });
    expect(mocks.start).toHaveBeenCalledOnce();
    controller.abort();

    await expect(pending).resolves.toBeUndefined();
    expect(mocks.stop).toHaveBeenCalledExactlyOnceWith(child);
    expect(failureDetails).toEqual(["failed to spawn: ACP probe aborted"]);
  });
});
