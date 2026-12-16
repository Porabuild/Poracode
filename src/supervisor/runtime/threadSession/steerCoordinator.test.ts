// @vitest-environment node

import { encodePortableCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";

import { describe, expect, it, vi } from "vitest";
import type {
  AgentAdapter,
  StructuredSessionHandle,
  StructuredTurnResult,
} from "../../agents/base";
import type { SupervisorEvent } from "@/shared/ipc";
import { msg } from "@/shared/messages";
import { crewFingerprint, threadCrewBinding, type ThreadCrewBinding } from "@/shared/crew";
import type { QueuedStructuredTurn, SessionRuntime } from "../sessionTypes";
import { SteerCoordinator, type SteerCoordinatorContext } from "./steerCoordinator";

function createHarness(
  options: {
    preparationFails?: boolean;
    preparationHangs?: boolean;
    preparationPromise?: Promise<void>;
    grantCrossHostThreadReads?: NonNullable<SteerCoordinatorContext["grantCrossHostThreadReads"]>;
    activateCrossHostThreadReads?: NonNullable<
      SteerCoordinatorContext["activateCrossHostThreadReads"]
    >;
    revokeCrossHostThreadReads?: NonNullable<SteerCoordinatorContext["revokeCrossHostThreadReads"]>;
  } = {},
) {
  const order: string[] = [];
  const events: SupervisorEvent[] = [];
  const prepareSteerInterrupt = vi.fn<
    NonNullable<StructuredSessionHandle["prepareSteerInterrupt"]>
  >(async () => {
    order.push("prepare");
    if (options.preparationHangs) {
      await new Promise<void>(() => undefined);
    }
    if (options.preparationPromise) {
      await options.preparationPromise;
    }
    if (options.preparationFails) {
      throw new Error("background control unavailable");
    }
  });
  const interruptTurn = vi.fn<NonNullable<StructuredSessionHandle["interruptTurn"]>>(
    async () => undefined,
  );
  const structuredSession = {
    launchOptions: {},
    startTurn: vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(async () => undefined),
    prepareSteerInterrupt,
    interruptTurn,
    // Native steer is gated on this hook, so the harness declares it as the
    // real providers do; the coordinator still asks the ctx for the verdict.
    requiresRestartForConfig: vi.fn<
      NonNullable<StructuredSessionHandle["requiresRestartForConfig"]>
    >(() => false),
    setListener: vi.fn<StructuredSessionHandle["setListener"]>(),
    dispose: vi.fn<StructuredSessionHandle["dispose"]>(async () => undefined),
  } as StructuredSessionHandle;
  const adapter = {
    kind: "test-agent",
    label: "Test Agent",
    capabilities: {
      liveInputMode: "server",
      presentationMode: "gui",
    },
  } as unknown as AgentAdapter;
  const session = {
    instanceId: "instance-1",
    threadId: "thread-1",
    agentKind: adapter.kind,
    adapter,
    projectLocation: { kind: "posix", path: "/repo" },
    config: { model: "model-1" },
    status: "working",
    attention: "working",
    presentationMode: "gui",
    structuredSession,
  } as unknown as SessionRuntime;
  const sessions = new Map([[session.threadId, session]]);
  const interruptStructuredTurn = vi.fn<(session: SessionRuntime) => Promise<void>>(async () => {
    order.push("interrupt");
    await structuredSession.interruptTurn?.();
  });
  const startStructuredTurn = vi.fn<
    (
      session: SessionRuntime,
      turn: QueuedStructuredTurn,
    ) => Promise<void | StructuredTurnResult> | undefined
  >(() => {
    order.push("start");
    return undefined;
  });
  const emitOptimisticUserMessage = vi.fn<() => string>(() => "user-optimistic");
  const noteDirectSteerCompletedWithoutTurn = vi.fn<() => void>();
  const failStructuredSession = vi.fn<(session: SessionRuntime, error: unknown) => void>();
  const restartStructuredTurn = vi.fn<
    (session: SessionRuntime, turn: QueuedStructuredTurn) => Promise<void | StructuredTurnResult>
  >(async () => undefined);
  const requiresConfigRestart = vi.fn<(session: SessionRuntime, config: unknown) => boolean>(
    () => false,
  );
  const coordinator = new SteerCoordinator({
    emit: (event) => events.push(event),
    ...(options.grantCrossHostThreadReads
      ? { grantCrossHostThreadReads: options.grantCrossHostThreadReads }
      : {}),
    ...(options.activateCrossHostThreadReads
      ? { activateCrossHostThreadReads: options.activateCrossHostThreadReads }
      : {}),
    ...(options.revokeCrossHostThreadReads
      ? { revokeCrossHostThreadReads: options.revokeCrossHostThreadReads }
      : {}),
    sessions,
    interruptStructuredTurn,
    startStructuredTurn,
    restartStructuredTurn,
    requiresConfigRestart,
    emitOptimisticUserMessage,
    failStructuredSession,
    noteDirectSteerCompletedWithoutTurn,
    resolveSkillTurnInjection: vi.fn<
      (
        session: SessionRuntime,
        segments: readonly import("@/shared/contracts").PromptSegment[] | undefined,
      ) => Promise<string | undefined>
    >(async () => undefined),
  });
  const turn: QueuedStructuredTurn = {
    prompt: "replacement",
    config: { model: "model-2" },
    userMessageItemId: "user-replacement",
  };

  return {
    coordinator,
    restartStructuredTurn,
    requiresConfigRestart,
    events,
    interruptStructuredTurn,
    emitOptimisticUserMessage,
    failStructuredSession,
    noteDirectSteerCompletedWithoutTurn,
    order,
    prepareSteerInterrupt,
    session,
    sessions,
    startStructuredTurn,
    turn,
  };
}

describe("SteerCoordinator interrupt-backed steering", () => {
  it("does not activate a steer grant when the provider resolves before submission", async () => {
    const activate = vi.fn<NonNullable<SteerCoordinatorContext["activateCrossHostThreadReads"]>>();
    const h = createHarness({
      grantCrossHostThreadReads: async () => {},
      activateCrossHostThreadReads: activate,
      revokeCrossHostThreadReads: async () => {},
    });
    let submitted: (() => void) | undefined;
    h.session.structuredSession!.steerTurn = async (_prompt, _config, _segments, options) => {
      submitted = options?.onPromptSubmitted;
    };
    const pending = h.coordinator.steerStructuredTurn(h.session, {
      ...h.turn,
      trustedUserPrompt: true,
      displaySegments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
    });
    await vi.waitFor(() => expect(submitted).toBeDefined());
    expect(activate).not.toHaveBeenCalled();
    submitted?.();
    submitted?.();
    await pending;
    expect(activate).toHaveBeenCalledOnce();
  });
  it("revokes a rejected fallback steer without activating its grant", async () => {
    const grant = vi.fn<NonNullable<SteerCoordinatorContext["grantCrossHostThreadReads"]>>(
      async () => {},
    );
    const activate = vi.fn<NonNullable<SteerCoordinatorContext["activateCrossHostThreadReads"]>>();
    const revoke = vi.fn<NonNullable<SteerCoordinatorContext["revokeCrossHostThreadReads"]>>(
      async () => {},
    );
    const h = createHarness({
      grantCrossHostThreadReads: grant,
      activateCrossHostThreadReads: activate,
      revokeCrossHostThreadReads: revoke,
    });
    h.session.structuredSession!.steerTurn = async () => {
      throw new Error("provider rejected prompt");
    };
    await expect(
      h.coordinator.steerStructuredTurn(h.session, {
        ...h.turn,
        trustedUserPrompt: true,
        displaySegments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
      }),
    ).rejects.toThrow("provider rejected prompt");
    expect(activate).not.toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledExactlyOnceWith(h.session.threadId, grant.mock.calls[0]![3]);
  });
  it("revokes an unadmitted native steer on Stop and ignores a late callback", async () => {
    const grant = vi.fn<NonNullable<SteerCoordinatorContext["grantCrossHostThreadReads"]>>(
      async () => {},
    );
    const activate = vi.fn<NonNullable<SteerCoordinatorContext["activateCrossHostThreadReads"]>>();
    const revoke = vi.fn<NonNullable<SteerCoordinatorContext["revokeCrossHostThreadReads"]>>(
      async () => {},
    );
    const h = createHarness({
      grantCrossHostThreadReads: grant,
      activateCrossHostThreadReads: activate,
      revokeCrossHostThreadReads: revoke,
    });
    const completion = Promise.withResolvers<void>();
    let submitted: (() => void) | undefined;
    h.session.structuredSession!.steerTurn = (_prompt, _config, _segments, options) => {
      submitted = options?.onPromptSubmitted;
      return completion.promise;
    };
    const pending = h.coordinator.steerStructuredTurn(h.session, {
      ...h.turn,
      trustedUserPrompt: true,
      displaySegments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
    })!;
    const rejected = pending.catch((error: unknown) => error);
    await vi.waitFor(() => expect(submitted).toBeDefined());
    h.session.stopGeneration = (h.session.stopGeneration ?? 0) + 1;
    for (const admission of h.session.pendingPromptAdmissions ?? []) admission.cancel();
    submitted?.();
    completion.resolve();
    expect(await rejected).toEqual(expect.any(Error));
    expect(activate).not.toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledExactlyOnceWith(h.session.threadId, grant.mock.calls[0]![3]);
  });
  it("grants a trusted mention only when a native steer is delivered", async () => {
    let confirm!: () => void;
    const confirmation = new Promise<void>((resolve) => {
      confirm = resolve;
    });
    const grant = vi.fn<NonNullable<SteerCoordinatorContext["grantCrossHostThreadReads"]>>(
      async () => confirmation,
    );
    const activate = vi.fn<NonNullable<SteerCoordinatorContext["activateCrossHostThreadReads"]>>();
    const harness = createHarness({
      grantCrossHostThreadReads: grant,
      activateCrossHostThreadReads: activate,
      revokeCrossHostThreadReads: vi.fn<
        NonNullable<SteerCoordinatorContext["revokeCrossHostThreadReads"]>
      >(async () => {}),
    });
    const steer = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(
      async (_prompt, _config, _segments, options) => options?.onPromptSubmitted?.(),
    );
    harness.session.structuredSession!.steerTurn = steer;
    const turn: QueuedStructuredTurn = {
      ...harness.turn,
      displaySegments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
      trustedUserPrompt: true,
    };
    const pending = harness.coordinator.steerStructuredTurn(harness.session, turn);
    expect(grant).toHaveBeenCalledOnce();
    expect(steer).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    confirm();
    await pending;
    expect(steer).toHaveBeenCalledOnce();
    expect(activate).toHaveBeenCalledExactlyOnceWith(
      harness.session.threadId,
      grant.mock.calls[0]![3],
    );
  });

  it("prepares, interrupts, then drains the replacement as a fresh turn", async () => {
    const harness = createHarness();

    harness.coordinator.stagePendingSteer(harness.session, harness.turn);
    harness.coordinator.fireSteerInterrupt(harness.session);

    await vi.waitFor(() => {
      expect(harness.interruptStructuredTurn).toHaveBeenCalledTimes(1);
    });
    expect(harness.order).toEqual(["prepare", "interrupt"]);
    expect(harness.startStructuredTurn).not.toHaveBeenCalled();

    harness.session.status = "idle";
    void harness.coordinator.maybeDrainPendingSteer(harness.session);

    expect(harness.order).toEqual(["prepare", "interrupt", "start"]);
    expect(harness.startStructuredTurn).toHaveBeenCalledExactlyOnceWith(
      harness.session,
      harness.turn,
    );
    expect(harness.session.pendingSteer).toBeUndefined();
    expect(harness.events.at(-1)).toMatchObject({
      type: "thread-pending-steer",
      threadId: harness.session.threadId,
      pending: null,
    });
  });

  it("still interrupts when optional provider preparation fails", async () => {
    const harness = createHarness({ preparationFails: true });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    harness.coordinator.stagePendingSteer(harness.session, harness.turn);
    harness.coordinator.fireSteerInterrupt(harness.session);

    await vi.waitFor(() => {
      expect(harness.interruptStructuredTurn).toHaveBeenCalledTimes(1);
    });
    expect(harness.order).toEqual(["prepare", "interrupt"]);
    expect(harness.session.pendingSteer).toBeDefined();

    consoleError.mockRestore();
  });

  it("bounds provider preparation so steering cannot hang", async () => {
    vi.useFakeTimers();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const harness = createHarness({ preparationHangs: true });

      harness.coordinator.stagePendingSteer(harness.session, harness.turn);
      harness.coordinator.fireSteerInterrupt(harness.session);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(harness.order).toEqual(["prepare", "interrupt"]);
      expect(harness.interruptStructuredTurn).toHaveBeenCalledTimes(1);
    } finally {
      consoleError.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not interrupt a replacement that starts while preparation settles", async () => {
    let finishPreparation: (() => void) | undefined;
    const preparationPromise = new Promise<void>((resolve) => {
      finishPreparation = resolve;
    });
    const harness = createHarness({ preparationPromise });

    harness.coordinator.stagePendingSteer(harness.session, harness.turn);
    harness.coordinator.fireSteerInterrupt(harness.session);
    await vi.waitFor(() => {
      expect(harness.prepareSteerInterrupt).toHaveBeenCalledTimes(1);
    });

    harness.session.status = "idle";
    void harness.coordinator.maybeDrainPendingSteer(harness.session);
    harness.session.status = "working";
    finishPreparation?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.startStructuredTurn).toHaveBeenCalledTimes(1);
    expect(harness.order).toEqual(["prepare", "start"]);
    expect(harness.interruptStructuredTurn).not.toHaveBeenCalled();
  });

  it("paints an ordinary steer before provider admission and supplies its canonical id", () => {
    const harness = createHarness();
    const steerTurn = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(
      () => new Promise<void>(() => undefined),
    );
    harness.session.structuredSession!.steerTurn = steerTurn;

    void harness.coordinator.steerStructuredTurn(harness.session, {
      prompt: "ordinary steer",
      config: { model: "model-2" },
    });

    expect(harness.emitOptimisticUserMessage).toHaveBeenCalledWith(
      harness.session.threadId,
      "ordinary steer",
      undefined,
      undefined,
      { includeTurn: false },
    );
    expect(harness.emitOptimisticUserMessage.mock.invocationCallOrder[0]).toBeLessThan(
      steerTurn.mock.invocationCallOrder[0]!,
    );
    expect(steerTurn).toHaveBeenCalledWith("ordinary steer", { model: "model-2" }, undefined, {
      userMessageItemId: "user-optimistic",
      onPromptSubmitted: expect.any(Function),
    });
  });

  it("preserves reply-form metadata in canonical messages and structured turn options", async () => {
    const harness = createHarness();
    const steerTurn = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(async () => {});
    harness.session.structuredSession!.steerTurn = steerTurn;
    const questionAnswer = {
      questions: [{ header: "", question: "Which scope?", selected: [{ label: "Focused" }] }],
    };
    await harness.coordinator.steerStructuredTurn(harness.session, {
      prompt: "Which scope?\nFocused",
      config: { model: "model-2" },
      questionAnswer,
    });
    expect(harness.emitOptimisticUserMessage).toHaveBeenCalledWith(
      harness.session.threadId,
      "Which scope?\nFocused",
      undefined,
      undefined,
      { includeTurn: false, questionAnswer },
    );
    expect(steerTurn).toHaveBeenCalledWith(
      "Which scope?\nFocused",
      { model: "model-2" },
      undefined,
      {
        userMessageItemId: "user-optimistic",
        questionAnswer,
        onPromptSubmitted: expect.any(Function),
      },
    );
  });

  it("leaves the crew lead's edit reminder for the next prompt on a native steer", async () => {
    const harness = createHarness();
    const steerTurn = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(async () => {});
    harness.session.structuredSession!.steerTurn = steerTurn;
    const crew: ThreadCrewBinding = {
      version: 1,
      policy: "crew-only",
      roles: [{ id: "sidekick", label: "Sidekick", selection: { agentKind: "x", model: "m" } }],
    };
    Object.assign(harness.session.adapter.capabilities, { mcpScope: { gui: "launch" } });
    Object.assign(harness.session, {
      config: { model: "model-1", crew },
      crossagentsMcpAttached: true,
      crewBriefDelivered: crewFingerprint(threadCrewBinding({ crew })),
      crewLeadEditedFiles: true,
    });
    const config = { model: "model-2", crew };

    await harness.coordinator.steerStructuredTurn(harness.session, {
      prompt: "also cover b.ts",
      config,
    });

    // Exact options: no "Last turn…" reminder rides on the steer.
    expect(steerTurn).toHaveBeenCalledWith("also cover b.ts", config, undefined, {
      userMessageItemId: "user-optimistic",
      onPromptSubmitted: expect.any(Function),
    });
    expect(harness.session.crewLeadEditedFiles).toBe(true);
  });

  it("releases the direct barrier when native steer completes without a turn", async () => {
    const harness = createHarness();
    const steerTurn = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(async () => ({
      outcome: "completed-without-turn",
    }));
    harness.session.structuredSession!.steerTurn = steerTurn;

    await harness.coordinator.steerStructuredTurn(harness.session, {
      prompt: "run command",
      config: { model: "model-2" },
    });

    expect(harness.noteDirectSteerCompletedWithoutTurn).toHaveBeenCalledOnce();
  });

  it("keeps a queued fallback steer owned until replacement admission settles", async () => {
    const harness = createHarness();
    const providerCompletion = Promise.withResolvers<void>();
    harness.startStructuredTurn.mockReturnValueOnce(providerCompletion.promise);

    const queued = harness.coordinator.setPendingSteer(
      harness.session,
      {
        threadId: harness.session.threadId,
        prompt: "queued fallback",
        config: { model: "model-2" },
      },
      {
        awaitReplacement: true,
        awaitCanonicalStart: true,
        userMessageItemId: "user-queued",
      },
    );
    await vi.waitFor(() => expect(harness.interruptStructuredTurn).toHaveBeenCalledTimes(1));

    harness.session.status = "idle";
    void harness.coordinator.maybeDrainPendingSteer(harness.session);
    expect(harness.startStructuredTurn).toHaveBeenCalledWith(
      harness.session,
      expect.objectContaining({ prompt: "queued fallback", userMessageItemId: "user-queued" }),
    );

    let settled = false;
    void queued.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    providerCompletion.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    harness.coordinator.noteSteerTurnStarted(harness.session);
    await queued;
    expect(harness.session.pendingSteer).toBeUndefined();
  });

  it("settles a fallback command that completes without opening a turn", async () => {
    const harness = createHarness();
    harness.startStructuredTurn.mockResolvedValueOnce({ outcome: "completed-without-turn" });

    const queued = harness.coordinator.setPendingSteer(
      harness.session,
      {
        threadId: harness.session.threadId,
        prompt: "/goal pause",
        config: { model: "model-2" },
      },
      { awaitReplacement: true, awaitCanonicalStart: true, userMessageItemId: "user-queued" },
    );
    await vi.waitFor(() => expect(harness.interruptStructuredTurn).toHaveBeenCalledTimes(1));

    harness.session.status = "idle";
    void harness.coordinator.maybeDrainPendingSteer(harness.session);
    await queued;
    expect(harness.session.pendingSteer).toBeUndefined();
  });

  it("settles native admission after the old turn becomes idle", async () => {
    const harness = createHarness();
    const providerCompletion = Promise.withResolvers<void>();
    const steerTurn = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(
      () => providerCompletion.promise,
    );
    harness.session.structuredSession!.steerTurn = steerTurn;

    const queued = harness.coordinator.setPendingSteer(
      harness.session,
      {
        threadId: harness.session.threadId,
        prompt: "native queued steer",
        config: { model: "model-2" },
      },
      { awaitReplacement: true, awaitCanonicalStart: true, userMessageItemId: "user-queued" },
    );
    await Promise.resolve();
    harness.session.status = "idle";
    providerCompletion.resolve();
    await queued;
    expect(steerTurn).toHaveBeenCalledOnce();
  });

  it.each(["needs_approval", "inactive"] as const)(
    "rejects a queued steer instead of stranding it in %s",
    async (status) => {
      const harness = createHarness();
      harness.session.status = status;

      await expect(
        harness.coordinator.setPendingSteer(
          harness.session,
          {
            threadId: harness.session.threadId,
            prompt: "must not strand",
            config: { model: "model-2" },
          },
          { awaitReplacement: true, userMessageItemId: "user-queued" },
        ),
      ).rejects.toThrow("not ready");
      expect(harness.session.pendingSteer).toBeUndefined();
      expect(harness.interruptStructuredTurn).not.toHaveBeenCalled();
      expect(harness.startStructuredTurn).not.toHaveBeenCalled();
    },
  );

  it("paints a thread mention from display segments without adding a turn boundary", () => {
    const harness = createHarness();
    const steerTurn = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(
      async () => undefined,
    );
    harness.session.structuredSession!.steerTurn = steerTurn;
    const displaySegments = [{ kind: "thread", threadId: "source", title: "Source" }] as const;
    const effectiveSegments = [{ kind: "text", content: "[thread mention] Source" }] as const;

    void harness.coordinator.steerStructuredTurn(harness.session, {
      prompt: "[thread mention] Source",
      config: { model: "model-2" },
      segments: [...effectiveSegments],
      displaySegments: [...displaySegments],
    });

    expect(harness.emitOptimisticUserMessage).toHaveBeenCalledWith(
      harness.session.threadId,
      "[thread mention] Source",
      [...displaySegments],
      undefined,
      { includeTurn: false },
    );
    expect(steerTurn).toHaveBeenCalledWith(
      "[thread mention] Source",
      { model: "model-2" },
      [...effectiveSegments],
      { userMessageItemId: "user-optimistic", onPromptSubmitted: expect.any(Function) },
    );
  });

  it("paints queued native steer with its stable queue item identity", () => {
    const harness = createHarness();
    const steerTurn = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(
      async () => undefined,
    );
    harness.session.structuredSession!.steerTurn = steerTurn;
    harness.emitOptimisticUserMessage.mockReturnValue("user-queued");

    void harness.coordinator.steerStructuredTurn(harness.session, {
      prompt: "queued native steer",
      config: { model: "model-2" },
      userMessageItemId: "user-queued",
    });

    expect(harness.emitOptimisticUserMessage).toHaveBeenCalledWith(
      harness.session.threadId,
      "queued native steer",
      undefined,
      "user-queued",
      { includeTurn: false },
    );
    expect(steerTurn).toHaveBeenCalledWith("queued native steer", { model: "model-2" }, undefined, {
      userMessageItemId: "user-queued",
      onPromptSubmitted: expect.any(Function),
    });
  });

  it.each([false, true])(
    "reports a late steer failure after acceptance only for the current session (replaced=%s)",
    async (replaced) => {
      const harness = createHarness();
      const completion = Promise.withResolvers<void>();
      harness.session.structuredSession!.steerTurn = (_prompt, _config, _segments, options) => {
        options?.onPromptSubmitted?.();
        return completion.promise;
      };
      harness.session.pendingInitialInstructions = "retained guidance";

      await harness.coordinator.steerStructuredTurn(harness.session, harness.turn);
      expect(harness.session.pendingInitialInstructions).toBeUndefined();
      expect(harness.failStructuredSession).not.toHaveBeenCalled();
      if (replaced) {
        harness.sessions.set(harness.session.threadId, {
          ...harness.session,
          instanceId: "replacement",
        });
      }
      const error = new Error("provider delivery failed after acceptance");
      completion.reject(error);
      await Promise.resolve();
      expect(harness.failStructuredSession.mock.calls).toEqual(
        replaced ? [] : [[harness.session, error]],
      );
    },
  );

  it("clears staged steers and settles pending replacement admissions when a session closes", async () => {
    const harness = createHarness();
    const neverResolvedStart = new Promise<void>(() => undefined);
    harness.startStructuredTurn.mockReturnValueOnce(neverResolvedStart);

    const queued = harness.coordinator.setPendingSteer(
      harness.session,
      {
        threadId: harness.session.threadId,
        prompt: "queued fallback",
        config: { model: "model-2" },
      },
      {
        awaitReplacement: true,
        awaitCanonicalStart: true,
      },
    );
    await vi.waitFor(() => expect(harness.interruptStructuredTurn).toHaveBeenCalledTimes(1));

    harness.session.status = "idle";
    void harness.coordinator.maybeDrainPendingSteer(harness.session);
    expect(harness.coordinator.hasPendingSteerAdmission(harness.session.threadId)).toBe(true);

    let admissionWaitSettled = false;
    const waitPromise = harness.coordinator
      .waitForPendingSteerAdmission(harness.session.threadId)
      .then(() => {
        admissionWaitSettled = true;
      });

    harness.coordinator.onSessionClosing(harness.session);

    await expect(queued).rejects.toBe(msg("supervisor.steer.cleared"));
    await waitPromise;
    expect(admissionWaitSettled).toBe(true);
    expect(harness.coordinator.hasPendingSteerAdmission(harness.session.threadId)).toBe(false);
    expect(harness.session.pendingSteer).toBeUndefined();
  });

  it("refuses native steer for a mode change and restarts on the same config", async () => {
    // The running process cannot adopt a new contributor posture, so the
    // submission must not ride the live turn.
    const harness = createHarness();
    const steerTurn = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(
      async () => undefined,
    );
    harness.session.structuredSession!.steerTurn = steerTurn;
    harness.requiresConfigRestart.mockReturnValue(true);

    // Native steering must be unavailable for a mode change; the interrupt
    // path stages the submission and the drain restarts on the same config.
    const queued = harness.coordinator.setPendingSteer(
      harness.session,
      { threadId: harness.session.threadId, prompt: "mode switch", config: { model: "model-2" } },
      { awaitReplacement: true, awaitCanonicalStart: true },
    );
    void queued.catch(() => undefined);
    await vi.waitFor(() => expect(harness.interruptStructuredTurn).toHaveBeenCalledTimes(1));
    harness.session.status = "idle";
    const drained = harness.coordinator.maybeDrainPendingSteer(harness.session);

    await drained;
    expect(steerTurn).not.toHaveBeenCalled();
    expect(harness.startStructuredTurn).not.toHaveBeenCalled();
    expect(harness.restartStructuredTurn).toHaveBeenCalledOnce();
    expect(harness.restartStructuredTurn.mock.calls[0]?.[0]).toBe(harness.session);
    expect(harness.restartStructuredTurn.mock.calls[0]?.[1]).toMatchObject({
      prompt: "mode switch",
      config: { model: "model-2" },
    });
    expect(harness.session.pendingSteer).toBeUndefined();
  });

  it("settles an incompatible queued steer exactly once on retired-and-resumed admission", async () => {
    const harness = createHarness();
    harness.requiresConfigRestart.mockReturnValue(true);
    const admitted = Promise.withResolvers<void>();
    harness.restartStructuredTurn.mockReturnValueOnce(admitted.promise);

    const queued = harness.coordinator.setPendingSteer(
      harness.session,
      {
        threadId: harness.session.threadId,
        prompt: "mode switch",
        config: { model: "model-2" },
      },
      { awaitReplacement: true, awaitCanonicalStart: true, userMessageItemId: "user-queued" },
    );
    await vi.waitFor(() => expect(harness.interruptStructuredTurn).toHaveBeenCalledTimes(1));
    harness.session.status = "idle";
    void harness.coordinator.maybeDrainPendingSteer(harness.session);

    await vi.waitFor(() => expect(harness.restartStructuredTurn).toHaveBeenCalledTimes(1));
    // The replacement instance is attached before admission resolves, exactly
    // as a real retire/resume does; the row must not wait on the old instance.
    harness.sessions.set(harness.session.threadId, {
      ...harness.session,
      instanceId: "replacement",
    });
    let settled = false;
    void queued.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await Promise.resolve();
    expect(settled).toBe(false);

    admitted.resolve();
    await queued;
    expect(harness.startStructuredTurn).not.toHaveBeenCalled();
    expect(harness.coordinator.hasPendingSteerAdmission(harness.session.threadId)).toBe(false);
  });

  it("rejects an incompatible queued steer when the restart fails", async () => {
    const harness = createHarness();
    harness.requiresConfigRestart.mockReturnValue(true);
    const error = new Error("retirement failed");
    harness.restartStructuredTurn.mockRejectedValueOnce(error);

    const queued = harness.coordinator.setPendingSteer(
      harness.session,
      {
        threadId: harness.session.threadId,
        prompt: "mode switch",
        config: { model: "model-2" },
      },
      { awaitReplacement: true, awaitCanonicalStart: true, userMessageItemId: "user-queued" },
    );
    await vi.waitFor(() => expect(harness.interruptStructuredTurn).toHaveBeenCalledTimes(1));
    harness.session.status = "idle";
    void harness.coordinator.maybeDrainPendingSteer(harness.session);

    await expect(queued).rejects.toBe(error);
    expect(harness.startStructuredTurn).not.toHaveBeenCalled();
  });

  it("drains an already-idle setPendingSteer directly without emitting a transient pending-steer strip", async () => {
    const harness = createHarness();
    harness.session.status = "idle";

    await harness.coordinator.setPendingSteer(harness.session, {
      threadId: harness.session.threadId,
      prompt: "already settled",
      config: { model: "model-2" },
    });

    expect(harness.startStructuredTurn).toHaveBeenCalledExactlyOnceWith(
      harness.session,
      expect.objectContaining({ prompt: "already settled" }),
    );
    expect(harness.interruptStructuredTurn).not.toHaveBeenCalled();
    expect(harness.session.pendingSteer).toBeUndefined();
    expect(harness.events.filter((event) => event.type === "thread-pending-steer")).toEqual([]);
  });

  it("emits only a pending-steer clear when draining an already-idle session that had a prior slot", async () => {
    const harness = createHarness();
    harness.coordinator.stagePendingSteer(harness.session, harness.turn);
    harness.events.length = 0;
    harness.session.status = "idle";

    await harness.coordinator.setPendingSteer(harness.session, {
      threadId: harness.session.threadId,
      prompt: "replace while idle",
      config: { model: "model-2" },
    });

    expect(harness.startStructuredTurn).toHaveBeenCalledExactlyOnceWith(
      harness.session,
      expect.objectContaining({ prompt: "replace while idle" }),
    );
    expect(harness.session.pendingSteer).toBeUndefined();
    expect(harness.events.filter((event) => event.type === "thread-pending-steer")).toEqual([
      {
        type: "thread-pending-steer",
        threadId: harness.session.threadId,
        pending: null,
      },
    ]);
  });

  it("clears any stale pendingSteer slot before emitting a native steer user_message", async () => {
    const harness = createHarness();
    const steerTurn = vi.fn<NonNullable<StructuredSessionHandle["steerTurn"]>>(
      async () => undefined,
    );
    harness.session.structuredSession!.steerTurn = steerTurn;

    harness.requiresConfigRestart.mockReturnValueOnce(true);
    const displaced = harness.coordinator.setPendingSteer(
      harness.session,
      {
        threadId: harness.session.threadId,
        prompt: "restart required",
        config: { model: "model-2" },
      },
      { awaitReplacement: true, userMessageItemId: "user-restart" },
    );
    void displaced.catch(() => undefined);
    await vi.waitFor(() => expect(harness.session.pendingSteer).toBeDefined());
    harness.events.length = 0;

    let pendingSteerAtUserMessage: unknown = "unobserved";
    let eventsAtUserMessage = -1;
    harness.emitOptimisticUserMessage.mockImplementationOnce(() => {
      pendingSteerAtUserMessage = harness.session.pendingSteer;
      eventsAtUserMessage = harness.events.length;
      return "user-native";
    });

    await harness.coordinator.setPendingSteer(harness.session, {
      threadId: harness.session.threadId,
      prompt: "native follow-up",
      config: { model: "model-1" },
    });

    await expect(displaced).rejects.toBe(msg("supervisor.steer.replaced"));
    expect(pendingSteerAtUserMessage).toBeUndefined();
    expect(eventsAtUserMessage).toBe(1);
    expect(harness.events).toEqual([
      {
        type: "thread-pending-steer",
        threadId: harness.session.threadId,
        pending: null,
      },
    ]);
    expect(steerTurn).toHaveBeenCalledOnce();
  });
});

function foreignThreadReference(sourceThreadId = "source", sourceHostId = "mac"): string {
  return encodePortableCrossHostThreadReference({
    sourceHostId,
    sourceThreadId,
    grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
  });
}
