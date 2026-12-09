import { encodePortableCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import { describe, expect, it, vi } from "vitest";
import { messageItemPayloadSchema } from "@/shared/contracts";
import { crewFingerprint, threadCrewBinding, type ThreadCrewBinding } from "@/shared/crew";
import type { SupervisorEvent } from "@/shared/ipc";
import type { StructuredSessionHandle } from "../../agents/base";
import type { SessionRuntime } from "../sessionTypes";
import { OwnerConfirmations } from "../ownerConfirmations";
import type { ThreadSessionManagerOptions } from "./managerOptions";
import { StructuredTurnQueue, type StructuredTurnQueueContext } from "./structuredTurnQueue";
import { createFollowUpQueueHarness } from "../threadSessionManager.followUpQueueTestHarness";

function createQueue(emit: StructuredTurnQueueContext["emit"]) {
  return new StructuredTurnQueue({
    emit,
    emitTurnContinuation: vi.fn<StructuredTurnQueueContext["emitTurnContinuation"]>(),
    sessions: new Map(),
    outputPipeline: {
      updateState: vi.fn<StructuredTurnQueueContext["outputPipeline"]["updateState"]>(),
    },
    beginFailureEpisode: vi.fn<StructuredTurnQueueContext["beginFailureEpisode"]>(),
    failStructuredSession: vi.fn<StructuredTurnQueueContext["failStructuredSession"]>(),
  });
}

function runtimeEvents(emit: { mock: { calls: [SupervisorEvent][] } }) {
  return emit.mock.calls
    .map(([entry]) => entry)
    .flatMap((entry) => (entry.type === "thread-runtime-event" ? [entry.event] : []));
}

describe("StructuredTurnQueue answer metadata", () => {
  it("reserves admission while staging and waits for explicit provider submission", async () => {
    const staged = Promise.withResolvers<void>();
    let submitted: (() => void) | undefined;
    const session = {
      threadId: "thread",
      instanceId: "one",
      config: { model: "model" },
      structuredSession: {
        startTurn: async (
          _prompt: string,
          _config: unknown,
          _segments: unknown,
          options: { onPromptSubmitted?: () => void },
        ) => {
          submitted = options.onPromptSubmitted;
        },
      },
    } as unknown as SessionRuntime;
    const activate =
      vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>();
    const queue = new StructuredTurnQueue({
      emit: vi.fn<StructuredTurnQueueContext["emit"]>(),
      emitTurnContinuation: vi.fn<StructuredTurnQueueContext["emitTurnContinuation"]>(),
      sessions: new Map([["thread", session]]),
      outputPipeline: {
        updateState: vi.fn<StructuredTurnQueueContext["outputPipeline"]["updateState"]>(),
      },
      beginFailureEpisode: vi.fn<StructuredTurnQueueContext["beginFailureEpisode"]>(),
      failStructuredSession: vi.fn<StructuredTurnQueueContext["failStructuredSession"]>(),
      grantCrossHostThreadReads: () => staged.promise,
      activateCrossHostThreadReads: activate,
      revokeCrossHostThreadReads: async () => {},
    });
    const pending = queue.start(session, {
      prompt: "look",
      config: session.config,
      trustedUserPrompt: true,
      displaySegments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
    });
    expect(session.pendingPromptAdmissions?.size).toBe(1);
    staged.resolve();
    await pending;
    expect(activate).not.toHaveBeenCalled();
    expect(session.pendingPromptAdmissions?.size).toBe(1);
    submitted?.();
    expect(activate).toHaveBeenCalledOnce();
    expect(session.pendingPromptAdmissions?.size).toBe(0);
  });
  it("revokes a staged direct grant on Stop and ignores a late provider callback", async () => {
    const completion = Promise.withResolvers<void>();
    let submitted: (() => void) | undefined;
    const session = {
      threadId: "thread",
      instanceId: "one",
      config: { model: "model" },
      structuredSession: {
        startTurn: (
          _prompt: string,
          _config: unknown,
          _segments: unknown,
          options: { onPromptSubmitted?: () => void },
        ) => {
          submitted = options.onPromptSubmitted;
          return completion.promise;
        },
      },
    } as unknown as SessionRuntime;
    const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
      async () => {},
    );
    const activate =
      vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>();
    const revoke = vi.fn<NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>>(
      async () => {},
    );
    const queue = new StructuredTurnQueue({
      emit: vi.fn<StructuredTurnQueueContext["emit"]>(),
      emitTurnContinuation: vi.fn<StructuredTurnQueueContext["emitTurnContinuation"]>(),
      sessions: new Map([["thread", session]]),
      outputPipeline: {
        updateState: vi.fn<StructuredTurnQueueContext["outputPipeline"]["updateState"]>(),
      },
      beginFailureEpisode: vi.fn<StructuredTurnQueueContext["beginFailureEpisode"]>(),
      failStructuredSession: vi.fn<StructuredTurnQueueContext["failStructuredSession"]>(),
      grantCrossHostThreadReads: grant,
      activateCrossHostThreadReads: activate,
      revokeCrossHostThreadReads: revoke,
    });
    const pending = queue.start(session, {
      prompt: "look",
      config: session.config,
      trustedUserPrompt: true,
      displaySegments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
    });
    await vi.waitFor(() => expect(submitted).toBeDefined());
    queue.cancelPendingStarts(session);
    submitted?.();
    completion.resolve();
    await pending;
    expect(activate).not.toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledExactlyOnceWith("thread", grant.mock.calls[0]![3]);
  });
  it("waits for the host grant before delivering a trusted mention and never grants agent input", async () => {
    let confirm!: () => void;
    const granted = new Promise<void>((resolve) => {
      confirm = resolve;
    });
    const grantCrossHostThreadReads = vi.fn<
      NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>
    >(async () => granted);
    const revokeCrossHostThreadReads = vi.fn<
      NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>
    >(async () => {});
    const activateCrossHostThreadReads =
      vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>();
    const startTurn = vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(
      async (_prompt, _config, _segments, options) => {
        options?.onPromptSubmitted?.();
      },
    );
    const session = {
      threadId: "thread",
      instanceId: "one",
      presentationMode: "terminal",
      config: { model: "model" },
      structuredSession: { startTurn },
    } as unknown as SessionRuntime;
    const queue = new StructuredTurnQueue({
      emit: vi.fn<StructuredTurnQueueContext["emit"]>(),
      emitTurnContinuation: vi.fn<StructuredTurnQueueContext["emitTurnContinuation"]>(),
      sessions: new Map([["thread", session]]),
      outputPipeline: {
        updateState: vi.fn<StructuredTurnQueueContext["outputPipeline"]["updateState"]>(),
      },
      beginFailureEpisode: vi.fn<StructuredTurnQueueContext["beginFailureEpisode"]>(),
      failStructuredSession: vi.fn<StructuredTurnQueueContext["failStructuredSession"]>(),
      grantCrossHostThreadReads,
      activateCrossHostThreadReads,
      revokeCrossHostThreadReads,
    });
    const segments = [
      { kind: "thread" as const, threadId: foreignThreadReference(), title: "Source" },
    ];
    const pending = queue.start(session, {
      prompt: "look",
      config: session.config,
      displaySegments: segments,
      trustedUserPrompt: true,
    });
    expect(grantCrossHostThreadReads).toHaveBeenCalledOnce();
    expect(startTurn).not.toHaveBeenCalled();
    confirm();
    await pending;
    expect(startTurn).toHaveBeenCalledOnce();
    expect(activateCrossHostThreadReads).toHaveBeenCalledExactlyOnceWith(
      "thread",
      grantCrossHostThreadReads.mock.calls[0]![3],
    );
    await queue.start(session, {
      prompt: "agent",
      config: session.config,
      displaySegments: segments,
    });
    expect(grantCrossHostThreadReads).toHaveBeenCalledOnce();
  });

  it("revokes only the unstarted attempt when Stop wins during grant confirmation", async () => {
    let confirm!: () => void;
    const confirmation = new Promise<void>((resolve) => {
      confirm = resolve;
    });
    const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
      async () => confirmation,
    );
    const revoke = vi.fn<NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>>(
      async () => {},
    );
    const activate =
      vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>();
    const startTurn = vi.fn<() => Promise<void>>(async () => {});
    const session = {
      threadId: "thread",
      instanceId: "one",
      config: { model: "model" },
      structuredSession: { startTurn },
    } as unknown as SessionRuntime;
    const sessions = new Map([["thread", session]]);
    const queue = new StructuredTurnQueue({
      emit: vi.fn<StructuredTurnQueueContext["emit"]>(),
      emitTurnContinuation: vi.fn<StructuredTurnQueueContext["emitTurnContinuation"]>(),
      sessions,
      outputPipeline: {
        updateState: vi.fn<StructuredTurnQueueContext["outputPipeline"]["updateState"]>(),
      },
      beginFailureEpisode: vi.fn<StructuredTurnQueueContext["beginFailureEpisode"]>(),
      failStructuredSession: vi.fn<StructuredTurnQueueContext["failStructuredSession"]>(),
      grantCrossHostThreadReads: grant,
      activateCrossHostThreadReads: activate,
      revokeCrossHostThreadReads: revoke,
    });
    const pending = queue.start(session, {
      prompt: "look",
      config: session.config,
      userMessageItemId: "same-item-as-earlier-delivery",
      displaySegments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
      trustedUserPrompt: true,
    });
    queue.cancelPendingStarts(session);
    confirm();
    await expect(pending).rejects.toThrow("Thread was stopped before the prompt was delivered.");
    expect(revoke).toHaveBeenCalledExactlyOnceWith("thread", grant.mock.calls[0]![3]);
    expect(activate).not.toHaveBeenCalled();
    expect(startTurn).not.toHaveBeenCalled();
    expect(sessions.get("thread")).toBe(session);
  });

  it("reports a provider rejection once after grant staging", async () => {
    const failStructuredSession = vi.fn<StructuredTurnQueueContext["failStructuredSession"]>();
    const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
      async () => {},
    );
    const revoke = vi.fn<NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>>(
      async () => {},
    );
    const session = {
      threadId: "thread",
      instanceId: "one",
      config: { model: "model" },
      structuredSession: {
        startTurn: async () => {
          throw new Error("provider failed");
        },
      },
    } as unknown as SessionRuntime;
    const queue = new StructuredTurnQueue({
      emit: vi.fn<StructuredTurnQueueContext["emit"]>(),
      emitTurnContinuation: vi.fn<StructuredTurnQueueContext["emitTurnContinuation"]>(),
      sessions: new Map([["thread", session]]),
      outputPipeline: {
        updateState: vi.fn<StructuredTurnQueueContext["outputPipeline"]["updateState"]>(),
      },
      beginFailureEpisode: vi.fn<StructuredTurnQueueContext["beginFailureEpisode"]>(),
      failStructuredSession,
      grantCrossHostThreadReads: grant,
      activateCrossHostThreadReads: () => {},
      revokeCrossHostThreadReads: revoke,
    });
    await expect(
      queue.start(session, {
        prompt: "look",
        config: session.config,
        trustedUserPrompt: true,
        displaySegments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
      }),
    ).rejects.toThrow("provider failed");
    expect(failStructuredSession).toHaveBeenCalledOnce();
    expect(revoke).toHaveBeenCalledExactlyOnceWith("thread", grant.mock.calls[0]![3]);
    expect(session.pendingPromptAdmissions?.size).toBe(0);
  });

  it("does not drain a launch prompt after Stop during grant staging", async () => {
    const confirmation = Promise.withResolvers<void>();
    const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(
      () => confirmation.promise,
    );
    const revoke = vi.fn<NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>>(
      async () => {},
    );
    const startTurn = vi.fn<() => Promise<void>>(async () => {});
    const session = {
      threadId: "thread",
      instanceId: "one",
      config: { model: "model" },
      pendingLaunchPrompt: "look",
      pendingCrossHostTurn: {
        prompt: "look",
        config: { model: "model" },
        trustedUserPrompt: true,
        displaySegments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
      },
      structuredSession: { startTurn },
    } as unknown as SessionRuntime;
    const queue = new StructuredTurnQueue({
      emit: vi.fn<StructuredTurnQueueContext["emit"]>(),
      emitTurnContinuation: vi.fn<StructuredTurnQueueContext["emitTurnContinuation"]>(),
      sessions: new Map([["thread", session]]),
      outputPipeline: {
        updateState: vi.fn<StructuredTurnQueueContext["outputPipeline"]["updateState"]>(),
      },
      beginFailureEpisode: vi.fn<StructuredTurnQueueContext["beginFailureEpisode"]>(),
      failStructuredSession: vi.fn<StructuredTurnQueueContext["failStructuredSession"]>(),
      grantCrossHostThreadReads: grant,
      activateCrossHostThreadReads: () => {},
      revokeCrossHostThreadReads: revoke,
    });
    queue.startQueuedLaunchPrompt(session);
    queue.cancelPendingStarts(session);
    confirmation.resolve();
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledOnce());
    expect(startTurn).not.toHaveBeenCalled();
  });

  it("never admits a prompt when the staging confirmation is lost", async () => {
    const confirmations = new OwnerConfirmations(
      {
        timeout: "confirmation timed out",
        refused: "confirmation refused",
        disposed: "disposed",
      },
      5,
    );
    const grant = vi.fn<NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>>(() =>
      confirmations.request(() => {}),
    );
    const revoke = vi.fn<NonNullable<ThreadSessionManagerOptions["revokeCrossHostThreadReads"]>>(
      async () => {},
    );
    const activate =
      vi.fn<NonNullable<ThreadSessionManagerOptions["activateCrossHostThreadReads"]>>();
    const startTurn = vi.fn<() => Promise<void>>(async () => {});
    const session = {
      threadId: "thread",
      instanceId: "one",
      config: { model: "model" },
      structuredSession: { startTurn },
    } as unknown as SessionRuntime;
    const queue = new StructuredTurnQueue({
      emit: vi.fn<StructuredTurnQueueContext["emit"]>(),
      emitTurnContinuation: vi.fn<StructuredTurnQueueContext["emitTurnContinuation"]>(),
      sessions: new Map([["thread", session]]),
      outputPipeline: {
        updateState: vi.fn<StructuredTurnQueueContext["outputPipeline"]["updateState"]>(),
      },
      beginFailureEpisode: vi.fn<StructuredTurnQueueContext["beginFailureEpisode"]>(),
      failStructuredSession: vi.fn<StructuredTurnQueueContext["failStructuredSession"]>(),
      grantCrossHostThreadReads: grant,
      activateCrossHostThreadReads: activate,
      revokeCrossHostThreadReads: revoke,
    });
    const pending = queue.start(session, {
      prompt: "look",
      config: session.config,
      trustedUserPrompt: true,
      displaySegments: [{ kind: "thread", threadId: foreignThreadReference(), title: "Source" }],
    });
    await expect(pending).rejects.toThrow("confirmation timed out");
    expect(revoke).toHaveBeenCalledExactlyOnceWith("thread", grant.mock.calls[0]![3]);
    expect(activate).not.toHaveBeenCalled();
    expect(startTurn).not.toHaveBeenCalled();
    confirmations.dispose();
  });
  it.each(["idle", "working"] as const)(
    "forwards source identity through a %s session",
    async (status) => {
      const h = createFollowUpQueueHarness();
      h.session.status = status;
      const questionAnswer = {
        sourceItemId: "question-message",
        questions: [{ header: "", question: "Scope?", selected: [{ label: "Small" }] }],
      };
      try {
        await h.manager.sendThreadInput({
          threadId: h.session.threadId,
          prompt: "Scope?\nSmall",
          config: h.session.config,
          questionAnswer,
        });
        const send = status === "working" ? h.steerTurn : h.startTurn;
        expect(send).toHaveBeenCalledExactlyOnceWith(
          "Scope?\nSmall",
          h.session.config,
          undefined,
          expect.objectContaining({ questionAnswer }),
        );
      } finally {
        h.finish();
        await h.manager.dispose();
      }
    },
  );

  it("keeps answers on the durable user message while preserving ordinary prompt content and identity", () => {
    const emit = vi.fn<StructuredTurnQueueContext["emit"]>();
    const queue = new StructuredTurnQueue({
      emit,
      emitTurnContinuation: vi.fn<StructuredTurnQueueContext["emitTurnContinuation"]>(),
      sessions: new Map(),
      outputPipeline: {
        updateState: vi.fn<StructuredTurnQueueContext["outputPipeline"]["updateState"]>(),
      },
      beginFailureEpisode: vi.fn<StructuredTurnQueueContext["beginFailureEpisode"]>(),
      failStructuredSession: vi.fn<StructuredTurnQueueContext["failStructuredSession"]>(),
    });
    const questionAnswer = {
      questions: [{ header: "", question: "Which scope?", selected: [{ label: "Focused" }] }],
    };
    const id = queue.emitOptimisticUserMessage(
      "thread",
      "Which scope?\nFocused",
      undefined,
      "answer",
      { questionAnswer },
    );
    expect(id).toBe("answer");
    const event = emit.mock.calls
      .map(([entry]) => entry)
      .find(
        (entry) => entry.type === "thread-runtime-event" && entry.event.type === "item.started",
      );
    expect(event).toEqual({
      type: "thread-runtime-event",
      threadId: "thread",
      event: {
        type: "item.started",
        threadId: "thread",
        itemId: "answer",
        itemType: "user_message",
        payload: { content: [{ kind: "text", text: "Which scope?\nFocused" }], questionAnswer },
      },
    });
    if (event?.type !== "thread-runtime-event" || event.event.type !== "item.started")
      throw new Error("Missing user message");
    expect(messageItemPayloadSchema.parse(JSON.parse(JSON.stringify(event.event.payload)))).toEqual(
      event.event.payload,
    );
  });
});

describe("StructuredTurnQueue model switch dividers", () => {
  it("records a divider only when the answering model changes", () => {
    const emit = vi.fn<StructuredTurnQueueContext["emit"]>();
    const queue = createQueue(emit);

    queue.noteTurnModel("thread", "model-a");
    queue.noteTurnModel("thread", "model-a");
    expect(runtimeEvents(emit)).toEqual([]);

    queue.noteTurnModel("thread", "model-b", { requestedItemId: "switch-1" });
    expect(runtimeEvents(emit)).toEqual([
      {
        type: "item.started",
        threadId: "thread",
        itemId: "switch-1",
        itemType: "model_switch",
        payload: { fromModel: "model-a", toModel: "model-b", at: expect.any(String) },
      },
      { type: "item.completed", threadId: "thread", itemId: "switch-1" },
    ]);

    // A later turn compares against the new baseline, not the first model.
    emit.mockClear();
    queue.noteTurnModel("thread", "model-b");
    expect(runtimeEvents(emit)).toEqual([]);
  });

  it("seeds the baseline from a launch and resets it across a provider switch", () => {
    const emit = vi.fn<StructuredTurnQueueContext["emit"]>();
    const queue = createQueue(emit);

    // No retained baseline yet: the client's seed is the previous model.
    queue.noteTurnModel("thread", "model-b", { seedModel: "model-a" });
    expect(runtimeEvents(emit).map((event) => event.type)).toEqual([
      "item.started",
      "item.completed",
    ]);

    // The retained baseline now wins over a stale seed.
    emit.mockClear();
    queue.noteTurnModel("thread", "model-b", { seedModel: "model-a" });
    expect(runtimeEvents(emit)).toEqual([]);

    // A provider switch restarts the baseline without a model divider, and
    // the next in-provider change compares against the new provider's model.
    queue.noteTurnModel("thread", "other-provider-model", { resetBaseline: true });
    expect(runtimeEvents(emit)).toEqual([]);
    queue.noteTurnModel("thread", "other-provider-model-2");
    expect(runtimeEvents(emit)).toHaveLength(2);
  });

  it("ignores blank models so an unselected config never moves the baseline", () => {
    const emit = vi.fn<StructuredTurnQueueContext["emit"]>();
    const queue = createQueue(emit);

    queue.noteTurnModel("thread", "model-a");
    queue.noteTurnModel("thread", "  ");
    queue.noteTurnModel("thread", undefined);
    queue.noteTurnModel("thread", "model-a");
    expect(runtimeEvents(emit)).toEqual([]);
  });

  it("paints the divider ahead of the prompt and records the model on it", async () => {
    const emit = vi.fn<StructuredTurnQueueContext["emit"]>();
    const startTurn = vi.fn<() => Promise<undefined>>(async () => undefined);
    const session = {
      threadId: "thread",
      instanceId: "instance-1",
      presentationMode: "gui",
      structuredSession: { startTurn },
    } as unknown as SessionRuntime;
    const queue = new StructuredTurnQueue({
      emit,
      emitTurnContinuation: vi.fn<StructuredTurnQueueContext["emitTurnContinuation"]>(),
      sessions: new Map([[session.threadId, session]]),
      outputPipeline: {
        updateState: vi.fn<StructuredTurnQueueContext["outputPipeline"]["updateState"]>(),
      },
      beginFailureEpisode: vi.fn<StructuredTurnQueueContext["beginFailureEpisode"]>(),
      failStructuredSession: vi.fn<StructuredTurnQueueContext["failStructuredSession"]>(),
    });

    await queue.start(session, { prompt: "first", config: { model: "model-a" } });
    await queue.start(session, {
      prompt: "second",
      config: { model: "model-b" },
      modelSwitchItemId: "switch-1",
    });

    const started = runtimeEvents(emit).filter((event) => event.type === "item.started");
    expect(started.map((event) => ("itemType" in event ? event.itemType : undefined))).toEqual([
      "user_message",
      "model_switch",
      "user_message",
    ]);
    const secondMessage = started[2];
    expect(secondMessage?.type === "item.started" ? secondMessage.payload : undefined).toEqual(
      expect.objectContaining({ model: "model-b" }),
    );
  });
});

describe("StructuredTurnQueue automatic prompts", () => {
  function paintedPayload(options?: { automatic?: boolean; model?: string }) {
    const emit = vi.fn<StructuredTurnQueueContext["emit"]>();
    const queue = createQueue(emit);
    queue.emitOptimisticUserMessage("thread", "Continue where you left off.", undefined, "auto", {
      ...options,
    });
    const started = runtimeEvents(emit).find(
      (event) => event.type === "item.started" && event.itemType === "user_message",
    );
    if (started?.type !== "item.started") throw new Error("No user_message was painted.");
    return started.payload;
  }

  it("marks the painted user message when the app sent the prompt for the user", () => {
    const payload = paintedPayload({ automatic: true, model: "gpt-5.4" });
    expect(payload).toMatchObject({ automatic: true, model: "gpt-5.4" });
    expect(messageItemPayloadSchema.parse(payload).automatic).toBe(true);
  });

  it("paints no field for an ordinary prompt, so pre-upgrade readers see no change", () => {
    expect(paintedPayload()).not.toHaveProperty("automatic");
    expect(paintedPayload({ automatic: false })).not.toHaveProperty("automatic");
  });

  it("carries automaticPrompt from a sent input onto the painted message", async () => {
    const h = createFollowUpQueueHarness();
    h.session.status = "idle";
    try {
      await h.manager.sendThreadInput({
        threadId: h.session.threadId,
        prompt: "Continue where you left off.",
        config: h.session.config,
        userMessageItemId: "auto-1",
        automaticPrompt: true,
      });
      const painted = runtimeEvents(h.emit).find(
        (event) => event.type === "item.started" && event.itemId === "auto-1",
      );
      expect(painted).toMatchObject({ payload: { automatic: true } });
      // The agent still receives the prompt.
      expect(h.startTurn).toHaveBeenCalledExactlyOnceWith(
        "Continue where you left off.",
        h.session.config,
        undefined,
        expect.objectContaining({ userMessageItemId: "auto-1" }),
      );
    } finally {
      h.finish();
      await h.manager.dispose();
    }
  });

  it("paints no automatic field when the input was typed", async () => {
    const h = createFollowUpQueueHarness();
    h.session.status = "idle";
    try {
      await h.manager.sendThreadInput({
        threadId: h.session.threadId,
        prompt: "keep going",
        config: h.session.config,
        userMessageItemId: "typed-1",
      });
      const painted = runtimeEvents(h.emit).find(
        (event) => event.type === "item.started" && event.itemId === "typed-1",
      );
      expect(painted).toBeDefined();
      expect(painted?.type === "item.started" ? painted.payload : undefined).not.toHaveProperty(
        "automatic",
      );
    } finally {
      h.finish();
      await h.manager.dispose();
    }
  });
});

function foreignThreadReference(sourceThreadId = "source", sourceHostId = "mac"): string {
  return encodePortableCrossHostThreadReference({
    sourceHostId,
    sourceThreadId,
    grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
  });
}

describe("StructuredTurnQueue queued launch prompts", () => {
  it("applies the session's crew brief to a launch prompt queued until the agent was ready", () => {
    const emit = vi.fn<StructuredTurnQueueContext["emit"]>();
    const startTurn = vi.fn<NonNullable<StructuredSessionHandle["startTurn"]>>(
      async () => undefined,
    );
    const crew: ThreadCrewBinding = {
      version: 1,
      name: "Ship crew",
      policy: "crew-only",
      roles: [
        { id: "sidekick", label: "Sidekick", selection: { agentKind: "codex", model: "gpt-5.5" } },
      ],
    };
    const session = {
      threadId: "queued-launch",
      instanceId: "queued-launch-instance",
      presentationMode: "gui",
      config: { model: "fixture-model", crew },
      pendingLaunchPrompt: "Delegate the implementation",
      mcpLaunchSnapshot: { mcpServers: [], disabledBuiltInMcpServerIds: [] },
      adapter: { capabilities: { presentationMode: "gui", mcpScope: { gui: "launch" } } },
      crossagentsMcpAttached: true,
      crossagentsMcpAvailable: true,
      structuredSession: { startTurn },
    } as unknown as SessionRuntime;
    const queue = createQueue(emit);

    queue.startQueuedLaunchPrompt(session);

    expect(session.pendingLaunchPrompt).toBeUndefined();
    expect(startTurn).toHaveBeenCalledTimes(1);
    expect(startTurn.mock.calls[0]?.[0]).toBe("Delegate the implementation");
    const options = startTurn.mock.calls[0]?.[3];
    expect(options?.inlineInstructions).toContain(
      '[crew] The user gave this thread a Poracode crew named "Ship crew"',
    );
    // The brief is recorded only once the provider admits the queued prompt.
    expect(session.crewBriefDelivered).toBeUndefined();
    options?.onPromptSubmitted?.();
    expect(session.crewBriefDelivered).toBe(crewFingerprint(threadCrewBinding({ crew })));
  });
});
