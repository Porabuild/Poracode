import { describe, expect, it, vi } from "vitest";
import {
  installRemoteServerLifecycle,
  type RemoteServerLifecycleEnvironment,
  type RemoteServerResumeSignal,
} from "./lifecycle";

class EventTargetFixture {
  private readonly listeners = new Map<string, Set<(event: Event) => void>>();

  addEventListener(type: string, listener: (event: Event) => void): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, init: Record<string, unknown> = {}): void {
    const event = Object.assign(new Event(type), init);
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

function fixture(): {
  environment: RemoteServerLifecycleEnvironment;
  window: EventTargetFixture;
  document: EventTargetFixture & { visibilityState: DocumentVisibilityState };
} {
  const window = new EventTargetFixture();
  const document = Object.assign(new EventTargetFixture(), {
    visibilityState: "visible" as DocumentVisibilityState,
  });
  return { environment: { window, document }, window, document };
}

function reconnectSpy() {
  return vi.fn<(signal: RemoteServerResumeSignal) => Promise<void>>(async () => {});
}

describe("remote server lifecycle", () => {
  it("coalesces a bfcache restore with other resume signals into one strongest-signal pass", async () => {
    const test = fixture();
    const reconnect = reconnectSpy();
    const dispose = installRemoteServerLifecycle(reconnect, test.environment);

    test.window.emit("pageshow", { persisted: true });
    test.window.emit("online");
    test.document.emit("visibilitychange");
    await Promise.resolve();
    expect(reconnect).toHaveBeenCalledOnce();
    expect(reconnect).toHaveBeenLastCalledWith({
      reason: "bfcache",
      forceTransportReconnect: true,
    });

    dispose();
    test.window.emit("online");
    await Promise.resolve();
    expect(reconnect).toHaveBeenCalledOnce();
  });

  it("coalesces a network change with a visibility return into an online pass", async () => {
    const test = fixture();
    const reconnect = reconnectSpy();
    installRemoteServerLifecycle(reconnect, test.environment);

    test.window.emit("online");
    test.document.emit("visibilitychange");
    await Promise.resolve();
    expect(reconnect).toHaveBeenCalledOnce();
    expect(reconnect).toHaveBeenLastCalledWith({
      reason: "online",
      forceTransportReconnect: false,
    });
  });

  it("only probes live transports after being hidden, however long", async () => {
    vi.useFakeTimers();
    try {
      const test = fixture();
      const reconnect = reconnectSpy();
      installRemoteServerLifecycle(reconnect, test.environment);

      test.document.visibilityState = "hidden";
      test.document.emit("visibilitychange");
      await vi.advanceTimersByTimeAsync(5_000);
      test.document.visibilityState = "visible";
      test.document.emit("visibilitychange");
      await Promise.resolve();
      expect(reconnect).toHaveBeenCalledOnce();
      expect(reconnect).toHaveBeenLastCalledWith({
        reason: "visible",
        forceTransportReconnect: false,
      });

      // A long background period is still only an occlusion: live sockets
      // must be probed, never replaced.
      test.document.visibilityState = "hidden";
      test.document.emit("visibilitychange");
      await vi.advanceTimersByTimeAsync(120_000);
      test.document.visibilityState = "visible";
      test.document.emit("visibilitychange");
      await Promise.resolve();
      expect(reconnect).toHaveBeenCalledTimes(2);
      expect(reconnect).toHaveBeenLastCalledWith({
        reason: "visible",
        forceTransportReconnect: false,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("probes on a network change and replaces transports only on a bfcache restore", async () => {
    const test = fixture();
    const reconnect = reconnectSpy();
    installRemoteServerLifecycle(reconnect, test.environment);

    test.window.emit("online");
    await Promise.resolve();
    expect(reconnect).toHaveBeenLastCalledWith({
      reason: "online",
      forceTransportReconnect: false,
    });

    test.window.emit("pageshow", { persisted: true });
    await Promise.resolve();
    expect(reconnect).toHaveBeenCalledTimes(2);
    expect(reconnect).toHaveBeenLastCalledWith({
      reason: "bfcache",
      forceTransportReconnect: true,
    });
  });

  it("ignores the pageshow of a fresh load, which the initial mount already connects", async () => {
    const test = fixture();
    const reconnect = reconnectSpy();
    installRemoteServerLifecycle(reconnect, test.environment);

    test.window.emit("pageshow", { persisted: false });
    await Promise.resolve();
    expect(reconnect).not.toHaveBeenCalled();
  });

  it("waits for a visible transition and removes all listeners", async () => {
    const test = fixture();
    const reconnect = reconnectSpy();
    const dispose = installRemoteServerLifecycle(reconnect, test.environment);

    test.document.visibilityState = "hidden";
    test.window.emit("online");
    await Promise.resolve();
    expect(reconnect).not.toHaveBeenCalled();

    test.document.visibilityState = "visible";
    test.document.emit("visibilitychange");
    await Promise.resolve();
    expect(reconnect).toHaveBeenCalledOnce();
    // The network change seen while hidden is carried to the visible pass
    // without escalating into a transport replacement.
    expect(reconnect).toHaveBeenLastCalledWith({
      reason: "online",
      forceTransportReconnect: false,
    });

    dispose();
    test.window.emit("online");
    test.document.emit("visibilitychange");
    await Promise.resolve();
    expect(reconnect).toHaveBeenCalledOnce();
  });
});
