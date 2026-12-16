import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingSteerState, Thread } from "@/shared/contracts";

const mocks = vi.hoisted(() => ({
  state: {
    pendingSteerByThreadId: {} as Record<string, PendingSteerState>,
    setPendingSteer: vi.fn<(threadId: string, pending: PendingSteerState | null) => void>(),
    clearAllPendingSteer: vi.fn<(threadId: string) => void>(),
  },
  bridge: {
    setPendingSteer: vi.fn<(input: unknown) => Promise<void>>(),
    clearPendingSteer: vi.fn<(input: unknown) => Promise<void>>(),
  },
  toastDanger: vi.fn<(message: string) => void>(),
}));

vi.mock("@/renderer/state/appStore", () => ({ useAppStore: { getState: () => mocks.state } }));
vi.mock("@/renderer/bridge", () => ({ readBridge: () => mocks.bridge }));
vi.mock("@/renderer/state/remoteProjection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/state/remoteProjection")>()),
  remoteOwner: () => undefined,
}));
vi.mock("@heroui/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@heroui/react")>()),
  toast: { danger: mocks.toastDanger },
}));

import { clearThreadPendingSteer, setThreadPendingSteer } from "./threadRuntimeActions";

const thread = { id: "thread-1", config: { model: "m" } } as unknown as Thread;
const staged: PendingSteerState = { id: "host-1", prompt: "Steer me", stagedAt: 1 };

/** Mimic the store: apply the call so later reads see it. */
function wireStore() {
  mocks.state.setPendingSteer.mockImplementation((threadId, pending) => {
    if (pending) mocks.state.pendingSteerByThreadId[threadId] = pending;
    else delete mocks.state.pendingSteerByThreadId[threadId];
  });
  mocks.state.clearAllPendingSteer.mockImplementation((threadId) => {
    delete mocks.state.pendingSteerByThreadId[threadId];
  });
}

beforeEach(() => {
  mocks.state.pendingSteerByThreadId = {};
  mocks.state.setPendingSteer.mockReset();
  mocks.state.clearAllPendingSteer.mockReset();
  mocks.bridge.setPendingSteer.mockReset();
  mocks.bridge.clearPendingSteer.mockReset();
  mocks.toastDanger.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  wireStore();
});

describe("clearThreadPendingSteer", () => {
  it("clears the strip before the host answers", () => {
    mocks.state.pendingSteerByThreadId["thread-1"] = staged;
    mocks.bridge.clearPendingSteer.mockReturnValue(new Promise(() => {}));
    clearThreadPendingSteer("thread-1");
    expect(mocks.state.pendingSteerByThreadId["thread-1"]).toBeUndefined();
    expect(mocks.bridge.clearPendingSteer).toHaveBeenCalledWith({ threadId: "thread-1" });
  });

  it("restores the message and reports the error when the request fails", async () => {
    mocks.state.pendingSteerByThreadId["thread-1"] = staged;
    mocks.bridge.clearPendingSteer.mockRejectedValue(new Error("Connection lost"));
    clearThreadPendingSteer("thread-1");
    await vi.waitFor(() => expect(mocks.toastDanger).toHaveBeenCalledWith("Connection lost"));
    expect(mocks.state.pendingSteerByThreadId["thread-1"]).toEqual(staged);
  });

  it("does not overwrite a newer message the host staged meanwhile", async () => {
    mocks.state.pendingSteerByThreadId["thread-1"] = staged;
    mocks.bridge.clearPendingSteer.mockImplementation(async () => {
      mocks.state.pendingSteerByThreadId["thread-1"] = { ...staged, id: "host-2" };
      throw new Error("Connection lost");
    });
    clearThreadPendingSteer("thread-1");
    await vi.waitFor(() => expect(mocks.toastDanger).toHaveBeenCalled());
    expect(mocks.state.pendingSteerByThreadId["thread-1"]?.id).toBe("host-2");
  });
});

describe("setThreadPendingSteer", () => {
  it("forwards the steer without staging a provisional strip while in flight or after resolution", async () => {
    vi.useFakeTimers();
    try {
      const ack = Promise.withResolvers<void>();
      mocks.bridge.setPendingSteer.mockReturnValue(ack.promise);
      const sent = setThreadPendingSteer(thread, "Steer me", undefined);
      expect(mocks.state.pendingSteerByThreadId["thread-1"]).toBeUndefined();
      expect(mocks.state.setPendingSteer).not.toHaveBeenCalled();

      ack.resolve();
      await sent;
      expect(mocks.bridge.setPendingSteer).toHaveBeenCalledWith({
        threadId: "thread-1",
        prompt: "Steer me",
        config: { model: "m" },
      });
      expect(mocks.state.pendingSteerByThreadId["thread-1"]).toBeUndefined();

      vi.advanceTimersByTime(6_000);
      expect(mocks.state.pendingSteerByThreadId["thread-1"]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves an authoritative host pending-steer update arriving during or after the call", async () => {
    const ack = Promise.withResolvers<void>();
    mocks.bridge.setPendingSteer.mockReturnValue(ack.promise);
    const sent = setThreadPendingSteer(thread, "Steer me", undefined);
    // The authoritative host event still populates the store when emitted.
    mocks.state.setPendingSteer("thread-1", staged);
    ack.resolve();
    await sent;
    expect(mocks.state.pendingSteerByThreadId["thread-1"]).toEqual(staged);
  });

  it("keeps a pre-existing host-staged steer intact and rethrows when the request fails", async () => {
    mocks.state.pendingSteerByThreadId["thread-1"] = staged;
    mocks.bridge.setPendingSteer.mockRejectedValue(new Error("Connection lost"));
    await expect(setThreadPendingSteer(thread, "Replace", undefined)).rejects.toThrow(
      "Connection lost",
    );
    expect(mocks.state.pendingSteerByThreadId["thread-1"]).toEqual(staged);
  });
});
