import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StructuredSessionHandle } from "../../agents/base/types";
import type { SessionRuntime } from "../sessionTypes";
import { STRUCTURED_INTERRUPT_FORCE_STOP_MS } from "./userInterrupt";
import {
  StructuredInterruptWatchdog,
  type StructuredInterruptWatchdogContext,
} from "./structuredInterruptWatchdog";

function createHarness(overrides: Partial<StructuredSessionHandle> = {}) {
  const handle = {
    launchOptions: {},
    interruptTurn: vi.fn<NonNullable<StructuredSessionHandle["interruptTurn"]>>(
      async () => undefined,
    ),
    forceCompleteTurn: vi.fn<NonNullable<StructuredSessionHandle["forceCompleteTurn"]>>(),
    requiresSessionCloseForInterrupt: vi.fn<(reason?: string) => boolean>(() => false),
    setListener: vi.fn<StructuredSessionHandle["setListener"]>(),
    dispose: vi.fn<StructuredSessionHandle["dispose"]>(async () => undefined),
    ...overrides,
  } as StructuredSessionHandle;
  const session = {
    threadId: "thread-watchdog",
    instanceId: "instance-watchdog",
    presentationMode: "gui",
    status: "working",
    structuredSession: handle,
    sessionConfigOptions: null,
  } as unknown as SessionRuntime;
  const context: StructuredInterruptWatchdogContext = {
    sessions: new Map([[session.threadId, session]]),
    isDisposed: () => false,
    completeForcedInterrupt: vi.fn<StructuredInterruptWatchdogContext["completeForcedInterrupt"]>(),
    disposeForceStoppedSession:
      vi.fn<StructuredInterruptWatchdogContext["disposeForceStoppedSession"]>(),
    reportForcedStopWarning:
      vi.fn<NonNullable<StructuredInterruptWatchdogContext["reportForcedStopWarning"]>>(),
  };
  return {
    session,
    handle,
    context,
    watchdog: new StructuredInterruptWatchdog(context),
  };
}

describe("StructuredInterruptWatchdog interrupt reason", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("retires a user Stop immediately when the provider requires session close", async () => {
    const requiresClose = vi.fn<(reason?: string) => boolean>((reason) => reason === "user-stop");
    const { session, handle, context, watchdog } = createHarness({
      requiresSessionCloseForInterrupt: requiresClose,
    });
    session.status = "idle";

    await watchdog.interruptStructuredTurn(session, "user-stop");

    expect(requiresClose).toHaveBeenCalledWith("user-stop");
    expect(handle.interruptTurn).not.toHaveBeenCalled();
    expect(handle.forceCompleteTurn).toHaveBeenCalledOnce();
    expect(context.disposeForceStoppedSession).toHaveBeenCalledWith(session, handle);
    expect(context.completeForcedInterrupt).toHaveBeenCalledWith(session);
    expect(session.structuredSession).toBeUndefined();
    expect(session.structuredTurnInterruptRequested).toBe(false);
    expect(session.structuredInterruptWatchdog).toBeUndefined();
  });

  it("prioritizes the user Stop close while a steer interrupt is already pending", async () => {
    const { session, handle, context, watchdog } = createHarness({
      requiresSessionCloseForInterrupt: (reason) => reason === "user-stop",
    });
    session.structuredTurnInterruptRequested = true;

    await watchdog.interruptStructuredTurn(session, "user-stop");

    expect(handle.interruptTurn).not.toHaveBeenCalled();
    expect(handle.forceCompleteTurn).toHaveBeenCalledOnce();
    expect(context.disposeForceStoppedSession).toHaveBeenCalledWith(session, handle);
    expect(context.completeForcedInterrupt).toHaveBeenCalledWith(session);
    expect(session.structuredTurnInterruptRequested).toBe(false);
  });

  it("reports an unconfirmed forced-stop warning without failing disposal", async () => {
    const warning = vi.fn<NonNullable<StructuredSessionHandle["forcedStopWarning"]>>(
      async () => "not confirmed",
    );
    const { session, context, watchdog } = createHarness({
      requiresSessionCloseForInterrupt: () => true,
      forcedStopWarning: warning,
    });

    await watchdog.interruptStructuredTurn(session, "user-stop");
    await Promise.resolve();

    expect(warning).toHaveBeenCalledOnce();
    expect(context.reportForcedStopWarning).toHaveBeenCalledWith(session, "not confirmed");
    expect(context.disposeForceStoppedSession).toHaveBeenCalledOnce();
  });

  it("keeps an internal steer on the interrupt path", async () => {
    const requiresClose = vi.fn<(reason?: string) => boolean>((reason) => reason === "user-stop");
    const { session, handle, context, watchdog } = createHarness({
      requiresSessionCloseForInterrupt: requiresClose,
    });

    await watchdog.interruptStructuredTurn(session);

    expect(requiresClose).toHaveBeenCalledWith("steer");
    expect(handle.interruptTurn).toHaveBeenCalledWith();
    expect(handle.forceCompleteTurn).not.toHaveBeenCalled();
    expect(context.disposeForceStoppedSession).not.toHaveBeenCalled();
    expect(session.structuredTurnInterruptRequested).toBe(true);
    expect(session.structuredInterruptWatchdog).toBeDefined();
  });

  it("preserves providers that close the session for every interrupt", async () => {
    const requiresClose = vi.fn<() => boolean>(() => true);
    const { session, handle, context, watchdog } = createHarness({
      requiresSessionCloseForInterrupt: requiresClose,
    });

    await watchdog.interruptStructuredTurn(session);

    expect(requiresClose).toHaveBeenCalledWith("steer");
    expect(handle.interruptTurn).not.toHaveBeenCalled();
    expect(context.disposeForceStoppedSession).toHaveBeenCalledWith(session, handle);
    expect(context.completeForcedInterrupt).toHaveBeenCalledWith(session);
  });

  it.each(["idle", "finished"] as const)(
    "does not arm an interrupt on a settled %s session",
    async (status) => {
      const { session, handle, context, watchdog } = createHarness();
      session.status = status;

      await watchdog.interruptStructuredTurn(session, "user-stop");

      expect(handle.interruptTurn).not.toHaveBeenCalled();
      expect(handle.forceCompleteTurn).not.toHaveBeenCalled();
      expect(context.disposeForceStoppedSession).not.toHaveBeenCalled();
      expect(session.structuredTurnInterruptRequested).toBeUndefined();
      expect(session.structuredInterruptWatchdog).toBeUndefined();
    },
  );

  it("lets a fresh turn on the same idle handle stop normally", async () => {
    const { session, handle, watchdog } = createHarness();
    session.status = "idle";

    await watchdog.interruptStructuredTurn(session, "user-stop");
    expect(handle.interruptTurn).not.toHaveBeenCalled();
    expect(session.structuredTurnInterruptRequested).toBeUndefined();

    session.status = "working";
    await watchdog.interruptStructuredTurn(session, "user-stop");

    expect(handle.interruptTurn).toHaveBeenCalledOnce();
    expect(session.structuredTurnInterruptRequested).toBe(true);
    expect(session.structuredInterruptWatchdog).toBeDefined();
  });

  it("does not close a new handle when a stale interrupt resolves later", async () => {
    const interruption = Promise.withResolvers<void>();
    const { session, handle, context, watchdog } = createHarness({
      interruptTurn: vi.fn<NonNullable<StructuredSessionHandle["interruptTurn"]>>(
        () => interruption.promise,
      ),
    });
    const stop = watchdog.interruptStructuredTurn(session, "user-stop");
    expect(handle.interruptTurn).toHaveBeenCalledOnce();

    const nextHandle = {
      ...createHarness({
        requiresSessionCloseForInterrupt: (reason) => reason === "user-stop",
      }).handle,
    } as StructuredSessionHandle;
    session.structuredSession = nextHandle;
    interruption.resolve();
    await stop;

    expect(nextHandle.forceCompleteTurn).not.toHaveBeenCalled();
    expect(nextHandle.dispose).not.toHaveBeenCalled();
    expect(context.disposeForceStoppedSession).not.toHaveBeenCalled();
    expect(session.structuredSession).toBe(nextHandle);
    expect(session.structuredTurnInterruptRequested).toBe(true);
  });

  it("does not clear a later turn's watchdog when an older interrupt rejects", async () => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    let calls = 0;
    const { session, context, watchdog } = createHarness({
      interruptTurn: vi.fn<NonNullable<StructuredSessionHandle["interruptTurn"]>>(() =>
        ++calls === 1 ? first.promise : second.promise,
      ),
    });
    const older = watchdog.interruptStructuredTurn(session, "user-stop").catch(() => {});

    // The first turn settles and a fresh turn starts on the same handle.
    session.status = "idle";
    session.structuredTurnInterruptRequested = false;
    watchdog.clearStructuredInterruptWatchdog(session);
    session.status = "working";
    const current = watchdog.interruptStructuredTurn(session, "user-stop");

    first.reject(new Error("old transport failure"));
    await older;
    expect(session.structuredTurnInterruptRequested).toBe(true);
    expect(session.structuredInterruptWatchdog).toBeDefined();
    expect(context.disposeForceStoppedSession).not.toHaveBeenCalled();

    second.resolve();
    await current;
  });

  it("force-stops an unacknowledged working interrupt at the deadline", async () => {
    const { session, handle, context, watchdog } = createHarness();

    await watchdog.interruptStructuredTurn(session, "user-stop");
    vi.advanceTimersByTime(STRUCTURED_INTERRUPT_FORCE_STOP_MS);

    expect(handle.forceCompleteTurn).toHaveBeenCalledOnce();
    expect(context.disposeForceStoppedSession).toHaveBeenCalledWith(session, handle);
    expect(context.completeForcedInterrupt).toHaveBeenCalledWith(session);
    expect(session.structuredTurnInterruptRequested).toBe(false);
  });
});
