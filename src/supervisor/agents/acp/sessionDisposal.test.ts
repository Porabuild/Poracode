import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderTransportProcess } from "@/shared/native/providerTransportClient";
import { stopProviderTransport } from "@/shared/native/stopProviderTransport";
import { AcpStructuredSession } from "./session";

vi.mock("@/shared/native/stopProviderTransport", () => ({
  stopProviderTransport: vi.fn<typeof stopProviderTransport>(),
}));

function fixture() {
  const child = Object.assign(new EventEmitter(), {
    pid: 1234,
    killed: true,
    exitCode: null,
    signalCode: null,
  }) as unknown as ProviderTransportProcess;
  const closeSession = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const cancelPending = vi.fn<() => void>();
  const session = Object.assign(Object.create(AcpStructuredSession.prototype), {
    child,
    connection: { closeSession },
    sessionId: "session",
    agentSessionCapabilities: { close: {} },
    reportedBackgroundTasks: [],
    _sessionRequests: { cancelPending },
  }) as AcpStructuredSession;
  return { session, child, closeSession, cancelPending };
}

describe("ACP confirmed disposal", () => {
  beforeEach(() => {
    vi.mocked(stopProviderTransport).mockReset().mockResolvedValue(undefined);
  });

  it("shares disposal and waits for a previously signalled child to actually stop", async () => {
    const { session, child, closeSession } = fixture();
    const terminated = Promise.withResolvers<void>();
    vi.mocked(stopProviderTransport).mockReturnValue(terminated.promise);
    const pending = session.dispose();
    expect(session.dispose()).toBe(pending);
    let finished = false;
    void pending.then(() => {
      finished = true;
    });
    await vi.waitFor(() => expect(stopProviderTransport).toHaveBeenCalledOnce());
    expect(stopProviderTransport).toHaveBeenCalledWith(child);
    expect(closeSession).toHaveBeenCalledOnce();
    expect(finished).toBe(false);
    terminated.resolve();
    await pending;
    expect(session.dispose()).toBe(pending);
  });

  it("retries unconfirmed termination without repeating session cleanup", async () => {
    const { session, child, cancelPending } = fixture();
    vi.mocked(stopProviderTransport).mockRejectedValueOnce(new Error("Process still alive"));
    await expect(session.dispose()).rejects.toThrow("Process still alive");
    await session.dispose();
    expect(stopProviderTransport).toHaveBeenCalledTimes(2);
    expect(vi.mocked(stopProviderTransport).mock.calls[1]?.[0]).toBe(child);
    expect(cancelPending).toHaveBeenCalledOnce();
  });

  it("does not let an unanswered optional close RPC prevent process termination", async () => {
    const { session, child, closeSession } = fixture();
    closeSession.mockReturnValue(new Promise(() => {}));
    await session.dispose();
    expect(closeSession).toHaveBeenCalledOnce();
    expect(stopProviderTransport).toHaveBeenCalledExactlyOnceWith(child);
  });
});
