// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import type {
  AgentAdapter,
  StructuredSessionHandle,
  StructuredSessionListener,
  StructuredSessionUpdate,
} from "../../agents/base";
import { crewLeadMidTurnNudgeText } from "@/supervisor/crossagentMcp/crewBrief";
import { CrewLeadEditMonitor } from "../crewLeadEditMonitor";
import type { SessionRuntime } from "../sessionTypes";
import {
  SessionRuntimeLifecycle,
  type SessionRuntimeLifecycleContext,
} from "./sessionRuntimeLifecycle";
import { FollowUpQueueCoordinator } from "./followUpQueueCoordinator";

function createHarness(
  options: {
    withPty?: boolean;
    withStructuredSession?: boolean;
    session?: Partial<SessionRuntime>;
    followUpQueue?: SessionRuntimeLifecycleContext["followUpQueue"];
    crewLeadEdits?: SessionRuntimeLifecycleContext["crewLeadEdits"];
  } = {},
) {
  let structuredListener: StructuredSessionListener | undefined;
  let onPtyData: ((data: string) => void) | undefined;
  let onPtyExit: ((event: { exitCode: number }) => void) | undefined;

  const setListener = vi.fn<StructuredSessionHandle["setListener"]>((listener) => {
    structuredListener = listener;
  });
  const dispose = vi.fn<StructuredSessionHandle["dispose"]>(async () => undefined);
  const structuredSession = {
    launchOptions: {},
    setListener,
    dispose,
  } as StructuredSessionHandle;
  const pty = {
    onData: vi.fn<(listener: (data: string) => void) => void>((listener) => {
      onPtyData = listener;
    }),
    onExit: vi.fn<(listener: (event: { exitCode: number }) => void) => void>((listener) => {
      onPtyExit = listener;
    }),
  };
  const adapter = {
    kind: "test-agent",
    label: "Test Agent",
    capabilities: {
      models: [],
      efforts: [],
      modelEfforts: {},
      modes: [],
      approvalPolicies: [],
      sandboxModes: [],
      supportsResume: true,
      supportsDirectInput: true,
      liveInputMode: "server",
      presentationMode: "gui",
      settingDefs: [],
    },
    discoverSessionRef: vi.fn<NonNullable<AgentAdapter["discoverSessionRef"]>>(
      async () => undefined,
    ),
  } as unknown as AgentAdapter;
  const session = {
    instanceId: "instance-1",
    threadId: "thread-1",
    agentKind: adapter.kind,
    adapter,
    projectLocation: { kind: "posix", path: "/repo" },
    config: { model: "model-1" },
    terminalSize: { cols: 100, rows: 30 },
    launchPrompt: "",
    status: "working",
    attention: "working",
    canResumeWithConfig: false,
    outputLength: 0,
    prevChunk: "",
    lastStrippedPtyChunk: "",
    ptyOscCarry: "",
    presentationMode: "gui",
    ...(options.withPty === false ? {} : { pty }),
    ...(options.withStructuredSession === false ? {} : { structuredSession }),
    ...options.session,
  } as unknown as SessionRuntime;

  const sessions = new Map<string, SessionRuntime>();
  const sessionsBySessionId = new Map<string, SessionRuntime>();
  const track = vi.fn<SessionRuntimeLifecycleContext["ptyLifecycle"]["track"]>();
  const resolveExit = vi.fn<SessionRuntimeLifecycleContext["ptyLifecycle"]["resolveExit"]>();
  const kill = vi.fn<SessionRuntimeLifecycleContext["ptyLifecycle"]["kill"]>();
  const emitState = vi.fn<SessionRuntimeLifecycleContext["outputPipeline"]["emitState"]>();
  const updateState = vi.fn<SessionRuntimeLifecycleContext["outputPipeline"]["updateState"]>();
  const noteTurnFailed =
    vi.fn<SessionRuntimeLifecycleContext["outputPipeline"]["noteTurnFailed"]>();
  const handlePtyData = vi.fn<SessionRuntimeLifecycleContext["outputPipeline"]["handlePtyData"]>();
  const clearSessionTimers =
    vi.fn<SessionRuntimeLifecycleContext["outputPipeline"]["clearSessionTimers"]>();
  const flush = vi.fn<SessionRuntimeLifecycleContext["runtimeEventRouter"]["flush"]>();
  const append = vi.fn<SessionRuntimeLifecycleContext["runtimeEventRouter"]["append"]>();
  const maybeDrainPendingSteer =
    vi.fn<SessionRuntimeLifecycleContext["steerCoordinator"]["maybeDrainPendingSteer"]>();
  const noteSteerTurnStarted =
    vi.fn<
      NonNullable<SessionRuntimeLifecycleContext["steerCoordinator"]["noteSteerTurnStarted"]>
    >();
  const onSessionClosing =
    vi.fn<NonNullable<SessionRuntimeLifecycleContext["steerCoordinator"]["onSessionClosing"]>>();
  const clearStructuredInterruptWatchdog =
    vi.fn<
      SessionRuntimeLifecycleContext["structuredInterruptWatchdog"]["clearStructuredInterruptWatchdog"]
    >();
  const emit = vi.fn<SessionRuntimeLifecycleContext["emit"]>();
  const failStructuredSession = vi.fn<SessionRuntimeLifecycleContext["failStructuredSession"]>();
  const indexSessionRef = vi.fn<SessionRuntimeLifecycleContext["indexSessionRef"]>();
  const pollSessionRefDiscovery =
    vi.fn<SessionRuntimeLifecycleContext["pollSessionRefDiscovery"]>();

  const lifecycle = new SessionRuntimeLifecycle({
    sessions,
    sessionsBySessionId,
    isCurrentSession: (candidate) =>
      sessions.get(candidate.threadId)?.instanceId === candidate.instanceId,
    ptyLifecycle: { track, resolveExit, kill },
    outputPipeline: { emitState, updateState, noteTurnFailed, handlePtyData, clearSessionTimers },
    runtimeEventRouter: { flush, append },
    steerCoordinator: { maybeDrainPendingSteer, noteSteerTurnStarted, onSessionClosing },
    ...(options.followUpQueue ? { followUpQueue: options.followUpQueue } : {}),
    ...(options.crewLeadEdits ? { crewLeadEdits: options.crewLeadEdits } : {}),
    structuredInterruptWatchdog: {
      clearStructuredInterruptWatchdog,
    },
    emit,
    failStructuredSession,
    indexSessionRef,
    pollSessionRefDiscovery,
  });

  return {
    lifecycle,
    session,
    sessions,
    sessionsBySessionId,
    structuredSession,
    get structuredListener() {
      return structuredListener;
    },
    emitPtyData(data: string) {
      onPtyData?.(data);
    },
    emitPtyExit(exitCode: number) {
      onPtyExit?.({ exitCode });
    },
    mocks: {
      setListener,
      dispose,
      track,
      resolveExit,
      kill,
      emitState,
      updateState,
      noteTurnFailed,
      handlePtyData,
      clearSessionTimers,
      flush,
      append,
      maybeDrainPendingSteer,
      noteSteerTurnStarted,
      onSessionClosing,
      clearStructuredInterruptWatchdog,
      emit,
      failStructuredSession,
      indexSessionRef,
      pollSessionRefDiscovery,
    },
  };
}

describe("SessionRuntimeLifecycle", () => {
  it("keeps replayed turn and request barriers when attaching the queue", async () => {
    let queue!: FollowUpQueueCoordinator;
    const h = createHarness({
      withPty: false,
      followUpQueue: {
        onSessionAttached: (session) => queue.onSessionAttached(session),
        onSessionClosing: (id, session) => queue.onSessionClosing(id, session),
        onStructuredRuntimeEvent: (session, event) =>
          queue.onStructuredRuntimeEvent(session, event),
        onStructuredUpdate: (session, status) => queue.onStructuredUpdate(session, status),
      },
    });
    const start = vi.fn<() => Promise<void>>(async () => {});
    h.structuredSession.startTurn = start;
    queue = new FollowUpQueueCoordinator({
      sessions: h.sessions,
      emit: h.mocks.emit,
      waitForPendingStart: async () => {},
      isCurrentSession: (session) => h.sessions.get(session.threadId) === session,
      prepareTurn: async (_session, payload) => ({
        prompt: payload.prompt,
        config: payload.config,
      }),
      startStructuredTurn: start,
      steer: async () => {},
    });
    h.mocks.updateState.mockImplementation((session, status) => {
      session.status = status;
    });
    let listener!: StructuredSessionListener;
    h.mocks.setListener.mockImplementation((value) => {
      listener = value;
      listener.onRuntimeEvent?.({
        type: "turn.started",
        threadId: h.session.threadId,
        turnId: "replayed",
      });
      listener.onRuntimeEvent?.({
        type: "request.opened",
        threadId: h.session.threadId,
        requestId: "approval",
        requestType: "command_execution_approval",
        payload: { summary: "Read a file" },
      });
      listener.onUpdate({ status: "idle", attention: "none" });
    });
    try {
      h.lifecycle.attach(h.session);
      await queue.queueThreadFollowUp({
        threadId: h.session.threadId,
        prompt: "next",
        config: h.session.config,
      });
      expect(start).not.toHaveBeenCalled();
      listener.onRuntimeEvent?.({
        type: "turn.completed",
        threadId: h.session.threadId,
        turnId: "replayed",
        state: "completed",
      });
      await Promise.resolve();
      expect(start).not.toHaveBeenCalled();
      listener.onRuntimeEvent?.({
        type: "request.resolved",
        threadId: h.session.threadId,
        requestId: "approval",
        outcome: "declined",
      });
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    } finally {
      queue.dispose();
    }
  });

  it("notifies steer admission on the canonical turn-start event", () => {
    const h = createHarness({ withPty: false });
    h.lifecycle.attach(h.session);

    h.structuredListener?.onRuntimeEvent?.({
      type: "turn.started",
      threadId: h.session.threadId,
      turnId: "replacement",
    });

    expect(h.mocks.noteSteerTurnStarted).toHaveBeenCalledTimes(1);
    expect(h.mocks.noteSteerTurnStarted).toHaveBeenCalledWith(h.session);
  });

  it("reports only failed turns as cut off", () => {
    const h = createHarness({ withPty: false });
    h.lifecycle.attach(h.session);

    for (const state of ["completed", "interrupted", "cancelled"] as const) {
      h.structuredListener?.onRuntimeEvent?.({
        type: "turn.completed",
        threadId: h.session.threadId,
        turnId: state,
        state,
      });
    }
    expect(h.mocks.noteTurnFailed).not.toHaveBeenCalled();

    h.structuredListener?.onRuntimeEvent?.({
      type: "turn.completed",
      threadId: h.session.threadId,
      turnId: "failed",
      state: "failed",
    });
    expect(h.mocks.noteTurnFailed).toHaveBeenCalledExactlyOnceWith(h.session);
  });

  describe("crew lead edits", () => {
    const crew = {
      version: 1 as const,
      policy: "crew-only" as const,
      roles: [{ id: "sidekick", label: "Sidekick", selection: { agentKind: "x", model: "m" } }],
    };
    const crewSession: Partial<SessionRuntime> = {
      config: { model: "model-1", crew },
      crossagentsMcpAttached: true,
    };
    const edit = (itemId: string, parentItemId?: string, path = "src/a.ts") =>
      ({
        type: "item.started",
        threadId: "thread-1",
        itemId,
        itemType: "file_change",
        payload: { path, changeKind: "edit" },
        ...(parentItemId ? { parentItemId } : {}),
      }) as const;
    function monitored() {
      const h = createHarness({
        withPty: false,
        session: crewSession,
        crewLeadEdits: new CrewLeadEditMonitor({
          isCurrentSession: () => true,
          hasPendingUserInput: () => false,
        }),
      });
      h.session.adapter.capabilities.mcpScope = { gui: "launch" };
      return h;
    }

    it("notes the lead's own file edits for the next prompt, not a member's", () => {
      const h = monitored();
      h.lifecycle.attach(h.session);

      h.structuredListener?.onRuntimeEvent?.(edit("child", "tile"));
      expect(h.session.crewLeadEditedFiles).toBeUndefined();
      h.structuredListener?.onRuntimeEvent?.(edit("lead"));
      expect(h.session.crewLeadEditedFiles).toBe(true);
    });

    it("steers a hidden reminder into the running turn without painting a user row", async () => {
      const h = monitored();
      const steerContext = vi.fn<NonNullable<StructuredSessionHandle["steerContext"]>>(
        async () => undefined,
      );
      const steerTurn = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>();
      Object.assign(h.structuredSession, { steerContext, steerTurn });
      h.lifecycle.attach(h.session);
      const turnStarted = { type: "turn.started", threadId: "thread-1", turnId: "turn-1" } as const;

      h.structuredListener?.onRuntimeEvent?.(turnStarted);
      h.structuredListener?.onRuntimeEvent?.(edit("lead", undefined, "src/a.ts"));
      h.structuredListener?.onRuntimeEvent?.(edit("lead-2", undefined, "src/b.ts"));
      h.structuredListener?.onRuntimeEvent?.(edit("lead-3", undefined, "src/c.ts"));
      await vi.waitFor(() => expect(steerContext).toHaveBeenCalledTimes(1));

      expect(steerContext).toHaveBeenCalledWith(crewLeadMidTurnNudgeText(crew));
      expect(steerTurn).not.toHaveBeenCalled();
      expect(h.session.crewLeadEditedFiles).toBeUndefined();
      // Only the provider's own events reach the transcript and the queue.
      expect(h.mocks.append.mock.calls.map(([, event]) => event)).toEqual([
        turnStarted,
        edit("lead", undefined, "src/a.ts"),
        edit("lead-2", undefined, "src/b.ts"),
        edit("lead-3", undefined, "src/c.ts"),
      ]);
      expect(h.mocks.emit).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "thread-pending-steer" }),
      );
    });
  });

  it("registers and emits before binding handles, then starts ref discovery", () => {
    const harness = createHarness();
    const order: string[] = [];
    harness.mocks.track.mockImplementation(() => order.push("track"));
    harness.mocks.emitState.mockImplementation((session) => {
      expect(harness.sessions.get(session.threadId)).toBe(session);
      order.push("emit-state");
    });
    harness.mocks.pollSessionRefDiscovery.mockImplementation(() => order.push("discover"));
    harness.mocks.setListener.mockImplementation((listener) => {
      order.push("structured-listener");
      listener.onUpdate({ status: "idle", attention: "none" });
    });

    harness.lifecycle.attach(harness.session);

    expect(order).toEqual(["track", "emit-state", "discover", "structured-listener"]);
    expect(harness.session.sessionRefDiscoveryStarted).toBe(true);
    expect(harness.mocks.updateState).toHaveBeenCalledAfter(harness.mocks.emitState);
  });

  it("indexes an initial native session id and skips discovery", () => {
    const harness = createHarness({
      session: {
        sessionRef: {
          providerSessionId: "provider-session-1",
          discoveredAt: "2026-01-01T00:00:00.000Z",
        },
      },
    });

    harness.lifecycle.attach(harness.session);

    expect(harness.sessionsBySessionId.get("provider-session-1")).toBe(harness.session);
    expect(harness.mocks.pollSessionRefDiscovery).not.toHaveBeenCalled();
  });

  it("publishes a resume-scope binding added to the same native session reference", () => {
    const reference = { providerSessionId: "session-1", discoveredAt: "2026-10-07T10:00:00Z" };
    const harness = createHarness({
      session: { status: "idle", attention: "none", sessionRef: reference },
    });
    harness.lifecycle.attach(harness.session);
    harness.mocks.emitState.mockClear();
    const bound = { ...reference, executionIdentity: "opaque-account-scope" };
    harness.structuredListener!.onUpdate({ status: "idle", attention: "none", sessionRef: bound });
    expect(harness.session.sessionRef).toEqual(bound);
    expect(harness.mocks.emitState).toHaveBeenCalledWith(harness.session);
  });

  it("applies metadata but suppresses an initial empty idle update", () => {
    const harness = createHarness({
      session: {
        suppressInitialStructuredIdle: true,
        sessionRef: {
          providerSessionId: "old-session",
          discoveredAt: "2026-01-01T00:00:00.000Z",
        },
      },
    });
    harness.lifecycle.attach(harness.session);
    harness.mocks.emitState.mockClear();

    harness.structuredListener?.onUpdate({
      status: "idle",
      attention: "none",
      sessionRef: {
        providerSessionId: "new-session",
        discoveredAt: "2026-01-02T00:00:00.000Z",
      },
      config: { model: "model-2" },
      slashCommands: [{ id: "plan", label: "Plan", description: "Plan" }],
    });

    expect(harness.session.sessionRef).toEqual({
      providerSessionId: "new-session",
      discoveredAt: "2026-01-02T00:00:00.000Z",
    });
    expect(harness.session.canResumeWithConfig).toBe(true);
    expect(harness.session.config).toEqual({ model: "model-2" });
    expect(harness.mocks.indexSessionRef).toHaveBeenCalledWith(harness.session, "old-session");
    expect(harness.mocks.emitState).toHaveBeenCalledExactlyOnceWith(harness.session);
    expect(harness.mocks.flush).not.toHaveBeenCalled();
    expect(harness.mocks.updateState).not.toHaveBeenCalled();
    expect(harness.session.suppressInitialStructuredIdle).toBe(true);
  });

  it("flushes runtime events before state, then clears the watchdog and drains steer", () => {
    const harness = createHarness({
      session: { structuredTurnInterruptRequested: true },
    });
    harness.lifecycle.attach(harness.session);

    harness.structuredListener?.onUpdate({ status: "idle", attention: "none" });

    expect(harness.mocks.flush).toHaveBeenCalledBefore(harness.mocks.updateState);
    expect(harness.mocks.updateState).toHaveBeenCalledWith(
      harness.session,
      "idle",
      "none",
      undefined,
      { forceCloseActiveTurn: true },
    );
    expect(harness.mocks.updateState).toHaveBeenCalledBefore(
      harness.mocks.clearStructuredInterruptWatchdog,
    );
    expect(harness.mocks.clearStructuredInterruptWatchdog).toHaveBeenCalledBefore(
      harness.mocks.maybeDrainPendingSteer,
    );
    expect(harness.session.structuredTurnInterruptRequested).toBe(false);
  });

  it("releases idle suppression before appending runtime output", () => {
    const harness = createHarness({
      session: { suppressInitialStructuredIdle: true },
    });
    harness.lifecycle.attach(harness.session);

    harness.structuredListener?.onRuntimeEvent?.({
      type: "content.delta",
      threadId: harness.session.threadId,
      itemId: "assistant-1",
      stream: "assistant_text",
      delta: "done",
    });

    expect(harness.session.suppressInitialStructuredIdle).toBeUndefined();
    expect(harness.mocks.append).toHaveBeenCalled();
  });

  it("keeps initial idle suppression when setListener replays buffered hydration events", () => {
    const harness = createHarness({
      session: { suppressInitialStructuredIdle: true },
    });
    harness.mocks.setListener.mockImplementation((listener) => {
      listener.onRuntimeEvent?.({
        type: "item.started",
        threadId: harness.session.threadId,
        itemId: "goal-1",
        itemType: "goal",
        payload: { objective: "Ship PWA fixes", status: "active" },
      });
      listener.onUpdate({ status: "idle", attention: "none" });
    });

    harness.lifecycle.attach(harness.session);

    expect(harness.session.suppressInitialStructuredIdle).toBe(true);
    expect(harness.mocks.updateState).not.toHaveBeenCalled();
    expect(harness.mocks.append).toHaveBeenCalledWith(
      harness.session.threadId,
      expect.objectContaining({ itemId: "goal-1" }),
    );
  });

  it("emits state for a config-only working update", () => {
    const harness = createHarness();
    harness.lifecycle.attach(harness.session);
    harness.mocks.emitState.mockClear();

    harness.structuredListener?.onUpdate({
      status: "working",
      attention: "working",
      config: { model: "model-2" },
    });

    expect(harness.mocks.emitState).toHaveBeenCalledExactlyOnceWith(harness.session);
  });

  it("emits state when an idle structured session changes its provider session id", () => {
    const harness = createHarness({
      session: {
        status: "idle",
        attention: "none",
        sessionRef: {
          providerSessionId: "old-session",
          discoveredAt: "2026-01-01T00:00:00.000Z",
        },
      },
    });
    harness.lifecycle.attach(harness.session);
    harness.mocks.emitState.mockClear();
    const emittedSessionIds: Array<string | undefined> = [];
    harness.mocks.emitState.mockImplementation((session) => {
      emittedSessionIds.push(session.sessionRef?.providerSessionId);
    });

    harness.structuredListener?.onUpdate({
      status: "idle",
      attention: "none",
      sessionRef: {
        providerSessionId: "forked-session",
        discoveredAt: "2026-01-02T00:00:00.000Z",
      },
    });

    expect(harness.session.sessionRef?.providerSessionId).toBe("forked-session");
    expect(harness.mocks.indexSessionRef).toHaveBeenCalledWith(harness.session, "old-session");
    expect(harness.mocks.emitState).toHaveBeenCalledExactlyOnceWith(harness.session);
    expect(emittedSessionIds).toEqual(["forked-session"]);
  });

  it("ignores structured events for stale and ignored sessions", () => {
    const harness = createHarness();
    harness.lifecycle.attach(harness.session);
    const replacement = { ...harness.session, instanceId: "instance-2" } as SessionRuntime;
    harness.sessions.set(harness.session.threadId, replacement);

    harness.structuredListener?.onUpdate({ status: "idle", attention: "none" });
    harness.structuredListener?.onRuntimeEvent?.({
      type: "turn.completed",
      threadId: harness.session.threadId,
      turnId: "turn-1",
      state: "completed",
    });
    harness.structuredListener?.onError("stale error");
    harness.structuredListener?.onClose();

    expect(harness.mocks.flush).not.toHaveBeenCalled();
    expect(harness.mocks.append).not.toHaveBeenCalled();
    expect(harness.mocks.failStructuredSession).not.toHaveBeenCalled();
    expect(harness.mocks.kill).not.toHaveBeenCalled();
    // A stale generation's close never detaches the handle of the session it
    // no longer owns the thread slot for.
    expect(harness.session.structuredSession).toBe(harness.structuredSession);

    harness.sessions.set(harness.session.threadId, harness.session);
    harness.session.ignoreExit = true;
    harness.structuredListener?.onError("ignored error");
    expect(harness.mocks.failStructuredSession).not.toHaveBeenCalled();
  });

  it.each([
    { status: "idle" as const },
    { status: "inactive" as const },
    { ignoreExit: true },
    { turnStopRequested: true },
    { structuredTurnInterruptRequested: true },
  ])("does not mark intentional or settled close interrupted: %j", (session) => {
    vi.useFakeTimers();
    try {
      const h = createHarness({ session });
      h.lifecycle.attach(h.session);
      h.structuredListener!.onClose();
      expect(h.mocks.noteTurnFailed).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles structured errors and delays PTY teardown after close", () => {
    vi.useFakeTimers();
    try {
      const stopWatcher = vi.fn<() => void>();
      const harness = createHarness({ session: { stopSessionRefWatcher: stopWatcher } });
      harness.lifecycle.attach(harness.session);

      harness.structuredListener?.onError("structured failure");
      expect(harness.mocks.failStructuredSession).toHaveBeenCalledWith(
        harness.session,
        "structured failure",
      );

      harness.structuredListener?.onClose();
      expect(harness.session.structuredSession).toBeUndefined();
      expect(harness.mocks.onSessionClosing).toHaveBeenCalledExactlyOnceWith(harness.session);
      expect(harness.mocks.updateState).toHaveBeenCalledWith(harness.session, "inactive", "none");
      expect(harness.mocks.emit).toHaveBeenCalledWith({
        type: "thread-exited",
        threadId: harness.session.threadId,
        exitCode: null,
      });
      expect(harness.session.ignoreExit).toBe(true);
      expect(stopWatcher).toHaveBeenCalledTimes(1);
      expect(harness.mocks.kill).not.toHaveBeenCalled();

      vi.advanceTimersByTime(150);
      expect(harness.mocks.kill).toHaveBeenCalledExactlyOnceWith(harness.session);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the authoritative error state when transport close follows onError", () => {
    vi.useFakeTimers();
    try {
      const harness = createHarness();
      harness.mocks.failStructuredSession.mockImplementation((session) => {
        session.status = "error";
      });
      harness.lifecycle.attach(harness.session);
      harness.mocks.updateState.mockClear();

      harness.structuredListener?.onError("root failure");
      harness.structuredListener?.onClose();

      expect(harness.mocks.failStructuredSession).toHaveBeenCalledTimes(1);
      // The dead handle is detached so the next submit relaunches/resumes
      // instead of writing into the closed transport.
      expect(harness.session.structuredSession).toBeUndefined();
      expect(harness.session.structuredRetired).toBe(true);
      expect(harness.mocks.updateState).not.toHaveBeenCalledWith(
        harness.session,
        "inactive",
        "none",
      );
      expect(harness.mocks.emit).toHaveBeenCalledWith({
        type: "thread-exited",
        threadId: harness.session.threadId,
        exitCode: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("routes PTY data only for the current session", () => {
    const harness = createHarness();
    harness.lifecycle.attach(harness.session);

    harness.emitPtyData("first");
    expect(harness.mocks.handlePtyData).toHaveBeenCalledWith(harness.session, "first");

    harness.sessions.set(harness.session.threadId, {
      ...harness.session,
      instanceId: "instance-2",
    } as SessionRuntime);
    harness.emitPtyData("stale");
    expect(harness.mocks.handlePtyData).toHaveBeenCalledTimes(1);
  });

  it("resolves every PTY exit but tears down state only for the active session", () => {
    const launchCleanup = vi.fn<() => void>();
    const harness = createHarness({
      session: {
        sessionRef: {
          providerSessionId: "provider-session-1",
          discoveredAt: "2026-01-01T00:00:00.000Z",
        },
        hasCliHookPluginActivity: true,
        cliHookEnvInjected: true,
        launchCleanup,
      },
    });
    harness.lifecycle.attach(harness.session);

    harness.emitPtyExit(17);

    expect(harness.mocks.resolveExit).toHaveBeenCalledExactlyOnceWith(harness.session);
    expect(launchCleanup).toHaveBeenCalledTimes(1);
    expect(harness.session.launchCleanup).toBeUndefined();
    expect(harness.mocks.dispose).toHaveBeenCalledTimes(1);
    expect(harness.mocks.clearSessionTimers).toHaveBeenCalledWith(harness.session);
    expect(harness.mocks.updateState).toHaveBeenCalledWith(harness.session, "inactive", "none");
    expect(harness.session.hasCliHookPluginActivity).toBe(false);
    expect(harness.session.cliHookEnvInjected).toBe(false);
    expect(harness.sessionsBySessionId.has("provider-session-1")).toBe(false);
    expect(harness.mocks.emit).toHaveBeenCalledWith({
      type: "thread-exited",
      threadId: harness.session.threadId,
      exitCode: 17,
    });

    const stale = createHarness();
    stale.lifecycle.attach(stale.session);
    stale.sessions.set(stale.session.threadId, {
      ...stale.session,
      instanceId: "instance-2",
    } as SessionRuntime);
    stale.emitPtyExit(1);
    expect(stale.mocks.resolveExit).toHaveBeenCalledTimes(1);
    expect(stale.mocks.updateState).not.toHaveBeenCalled();
    expect(stale.mocks.emit).not.toHaveBeenCalled();

    const ignored = createHarness();
    ignored.lifecycle.attach(ignored.session);
    ignored.session.ignoreExit = true;
    ignored.emitPtyExit(2);
    expect(ignored.mocks.resolveExit).toHaveBeenCalledTimes(1);
    expect(ignored.mocks.updateState).not.toHaveBeenCalled();
    expect(ignored.mocks.emit).not.toHaveBeenCalled();
  });

  it("releases a mixed session lease on structured onClose after the PTY already exited", () => {
    const confirmExit = vi.fn<() => void>();
    const harness = createHarness({
      session: {
        ptyExited: true,
        resourceLease: { confirmExit } as unknown as NonNullable<SessionRuntime["resourceLease"]>,
      },
    });
    harness.lifecycle.attach(harness.session);

    harness.structuredListener?.onClose();

    expect(confirmExit).toHaveBeenCalledOnce();
    expect(harness.mocks.onSessionClosing).toHaveBeenCalledExactlyOnceWith(harness.session);
  });
});

describe("SessionRuntimeLifecycle / session config option inventory", () => {
  const inventory = [
    {
      type: "select",
      id: "thought_level",
      category: "thought_level",
      role: "effort",
      currentValue: "low",
      values: [{ value: "low", name: "Low" }],
      groups: [],
    },
  ];

  function idleUpdate(extra: Record<string, unknown> = {}): StructuredSessionUpdate {
    return { status: "idle", attention: "none", ...extra } as unknown as StructuredSessionUpdate;
  }

  it("seeds an explicit null inventory when attaching a new incarnation", () => {
    const h = createHarness();
    h.lifecycle.attach(h.session);
    expect(h.session.sessionConfigOptions).toBeNull();
    expect(h.mocks.emitState).toHaveBeenCalled();
  });

  it("stores a pushed inventory and emits state for an inventory-only update", () => {
    const h = createHarness();
    h.lifecycle.attach(h.session);
    h.session.status = "idle";
    h.session.attention = "none";
    h.mocks.emitState.mockClear();

    h.structuredListener!.onUpdate(idleUpdate({ sessionConfigOptions: inventory }));

    expect(h.session.sessionConfigOptions).toEqual(inventory);
    expect(h.mocks.emitState).toHaveBeenCalledTimes(1);
  });

  it("keeps an update without the field from re-emitting or touching the inventory", () => {
    const h = createHarness();
    h.lifecycle.attach(h.session);
    h.session.status = "idle";
    h.session.attention = "none";
    h.structuredListener!.onUpdate(idleUpdate({ sessionConfigOptions: inventory }));
    expect(h.session.sessionConfigOptions).toEqual(inventory);
    h.mocks.emitState.mockClear();

    h.structuredListener!.onUpdate(idleUpdate());

    expect(h.session.sessionConfigOptions).toEqual(inventory);
    expect(h.mocks.emitState).not.toHaveBeenCalled();
  });

  it("dedupes a replayed identical inventory into one emission", () => {
    const h = createHarness();
    h.lifecycle.attach(h.session);
    h.session.status = "idle";
    h.session.attention = "none";
    h.mocks.emitState.mockClear();

    h.structuredListener!.onUpdate(idleUpdate({ sessionConfigOptions: inventory }));
    h.structuredListener!.onUpdate(idleUpdate({ sessionConfigOptions: inventory }));

    expect(h.mocks.emitState).toHaveBeenCalledTimes(1);
    expect(h.session.sessionConfigOptions).toEqual(inventory);
  });

  it("stores and emits an explicit null retirement", () => {
    const h = createHarness();
    h.lifecycle.attach(h.session);
    h.session.status = "idle";
    h.session.attention = "none";
    h.structuredListener!.onUpdate(idleUpdate({ sessionConfigOptions: inventory }));
    h.mocks.emitState.mockClear();

    h.structuredListener!.onUpdate(idleUpdate({ sessionConfigOptions: null }));

    expect(h.session.sessionConfigOptions).toBeNull();
    expect(h.mocks.emitState).toHaveBeenCalledTimes(1);
  });

  it("never applies a retired session's inventory to its successor", () => {
    const predecessor = createHarness();
    predecessor.lifecycle.attach(predecessor.session);
    const successor = createHarness({ session: { instanceId: "instance-2" } });
    successor.lifecycle.attach(successor.session);
    // The successor replaces the predecessor in the SAME runtime map the
    // owner fence consults — the manager's replacement shape.
    predecessor.sessions.set(successor.session.threadId, successor.session);
    expect(successor.session.instanceId).not.toBe(predecessor.session.instanceId);

    predecessor.structuredListener!.onUpdate(idleUpdate({ sessionConfigOptions: inventory }));

    expect(successor.session.sessionConfigOptions).toBeNull();
    expect(predecessor.session.sessionConfigOptions).toBeNull();
  });

  it("retires the inventory when the structured transport closes", () => {
    const h = createHarness({ withPty: false });
    h.lifecycle.attach(h.session);
    h.structuredListener!.onUpdate(idleUpdate({ sessionConfigOptions: inventory }));
    expect(h.session.sessionConfigOptions).toEqual(inventory);

    h.structuredListener!.onClose();

    expect(h.session.sessionConfigOptions).toBeNull();
  });

  it("emits the retirement when the transport closes while already inactive", () => {
    const h = createHarness({ withPty: false });
    h.lifecycle.attach(h.session);
    h.session.status = "inactive";
    h.session.attention = "none";
    h.structuredListener!.onUpdate(idleUpdate({ sessionConfigOptions: inventory }));
    h.mocks.emitState.mockClear();

    h.structuredListener!.onClose();

    expect(h.session.sessionConfigOptions).toBeNull();
    expect(h.mocks.emitState).toHaveBeenCalledTimes(1);
  });
});
