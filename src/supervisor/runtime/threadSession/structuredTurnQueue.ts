import { randomUUID } from "node:crypto";
import type {
  ModelSwitchItemPayload,
  PromptSegment,
  ProviderHandoffItemPayload,
  QuestionAnswerItemPayload,
  RuntimeEvent,
} from "@/shared/contracts";
import type { SupervisorEvent } from "@/shared/ipc";
import type { StructuredTurnResult } from "../../agents/base";
import { buildPromptContentBlocks } from "@/shared/promptContent";
import type { QueuedStructuredTurn, SessionRuntime } from "../sessionTypes";
import { structuredTurnTextOptions } from "../turnClientContext";
import type { ThreadOutputPipeline } from "../threadOutputPipeline";
import { settleStructuredStartupWithoutTurn } from "./helpers";
import { grantCrossHostPrompt, trackPromptAdmission } from "./crossHostPromptGrant";
import type { ThreadSessionManagerOptions } from "./managerOptions";

export interface StructuredTurnQueueContext {
  grantCrossHostThreadReads?: NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>;
  activateCrossHostThreadReads?: NonNullable<
    ThreadSessionManagerOptions["activateCrossHostThreadReads"]
  >;
  revokeCrossHostThreadReads?: NonNullable<
    ThreadSessionManagerOptions["revokeCrossHostThreadReads"]
  >;
  emit(event: SupervisorEvent): void;
  /** Append same-turn feedback behind buffered events and flush within credit. */
  emitTurnContinuation(threadId: string, events: RuntimeEvent[]): void;
  sessions: Map<string, SessionRuntime>;
  outputPipeline: Pick<ThreadOutputPipeline, "updateState">;
  beginFailureEpisode(session: SessionRuntime): void;
  failStructuredSession(session: SessionRuntime, error: unknown): void;
}

/**
 * Starts structured (GUI / server-controlled) turns and drains the
 * launch-queued initial prompt once the agent signals readiness. Owns the
 * optimistic user_message paint that keeps the chat pane responsive while the
 * structured session's `prompt()` round-trip is in flight. Extracted from
 * `ThreadSessionManager`.
 */
export class StructuredTurnQueue {
  private readonly pendingStarts = new WeakMap<
    SessionRuntime,
    Promise<void | StructuredTurnResult>
  >();
  /**
   * The model that answered each thread's latest GUI turn, retained across
   * session restarts for the host's lifetime so a switch made while a thread
   * was stopped still records its divider on the next launch. A launch can
   * also seed the baseline from the client's stored items
   * (`previousTurnModel`) for threads this host has not run since startup.
   * Entries are one short string per thread ever run; thread ids are never
   * reused, so no eviction is needed.
   */
  private readonly lastTurnModelByThread = new Map<string, string>();

  constructor(private readonly ctx: StructuredTurnQueueContext) {}

  cancelPendingStarts(session: SessionRuntime): void {
    session.stopGeneration = (session.stopGeneration ?? 0) + 1;
    for (const admission of session.pendingPromptAdmissions ?? []) admission.cancel();
    session.pendingLaunchPrompt = undefined;
    session.pendingTerminalPrompt = undefined;
    session.pendingTerminalAdmission = undefined;
    session.pendingTerminalSegments = undefined;
    session.pendingCrossHostTurn = undefined;
  }

  start(
    session: SessionRuntime,
    turn: QueuedStructuredTurn,
    grantId?: string,
    stagingAdmission?: ReturnType<typeof trackPromptAdmission>,
  ): Promise<void | StructuredTurnResult> | undefined {
    if (!session.structuredSession?.startTurn) {
      stagingAdmission?.cancel();
      return undefined;
    }
    const grant = grantId ? undefined : grantCrossHostPrompt(this.ctx, session.threadId, turn);
    if (grant) {
      const generation = session.stopGeneration ?? 0;
      const isCurrent = () =>
        (session.stopGeneration ?? 0) === generation &&
        this.ctx.sessions.get(session.threadId)?.instanceId === session.instanceId &&
        !session.ignoreExit;
      // Reserve admission before the durable grant write can yield.
      const admission = trackPromptAdmission(session, this.ctx, isCurrent);
      const pending = grant.then(
        async ({ turn: granted, grantId: stagedGrantId }) => {
          admission.attachGrant(stagedGrantId);
          if (!isCurrent()) {
            admission.cancel();
            throw new Error("Thread was stopped before the prompt was delivered.");
          }
          try {
            return this.start(session, granted, stagedGrantId, admission);
          } catch (error) {
            admission.cancel();
            if (isCurrent()) this.ctx.failStructuredSession(session, error);
            throw error;
          }
        },
        (error: unknown) => {
          admission.cancel();
          if (isCurrent()) this.ctx.failStructuredSession(session, error);
          throw error;
        },
      );
      this.pendingStarts.set(session, pending);
      void pending.catch(() => {
        if (this.pendingStarts.get(session) === pending) this.pendingStarts.delete(session);
      });
      return pending;
    }
    this.ctx.beginFailureEpisode(session);
    let optimisticItemId: string | undefined;
    if (session.presentationMode === "gui" && turn.prompt.length > 0) {
      // Match first-turn startup: providers can publish idle metadata while
      // applying settings, before their canonical working/turn-start edge.
      session.suppressInitialStructuredIdle = true;
      this.ctx.outputPipeline.updateState(session, "working", "working");
      // A changed answering model records its divider ahead of the prompt,
      // like the provider-handoff divider at a launch.
      this.noteTurnModel(session.threadId, turn.config.model, {
        requestedItemId: turn.modelSwitchItemId,
      });
      // Broadcast the renderer's row ID so paired clients see the same prompt.
      optimisticItemId = this.emitOptimisticUserMessage(
        session.threadId,
        turn.prompt,
        turn.displaySegments ?? turn.segments,
        turn.userMessageItemId,
        {
          ...(turn.questionAnswer ? { questionAnswer: turn.questionAnswer } : {}),
          ...(turn.config.model.trim() ? { model: turn.config.model } : {}),
          ...(turn.automatic ? { automatic: true } : {}),
        },
      );
    }
    const textOptions = structuredTurnTextOptions(session, turn);
    const generation = session.stopGeneration ?? 0;
    const admission =
      stagingAdmission ??
      trackPromptAdmission(
        session,
        this.ctx,
        () =>
          this.ctx.sessions.get(session.threadId)?.instanceId === session.instanceId &&
          (session.stopGeneration ?? 0) === generation &&
          !session.ignoreExit,
        grantId,
      );
    const startOptions = {
      ...(optimisticItemId ? { userMessageItemId: optimisticItemId } : {}),
      ...(turn.questionAnswer ? { questionAnswer: turn.questionAnswer } : {}),
      ...textOptions,
      onPromptSubmitted: () => {
        if (admission.accept()) textOptions.onPromptSubmitted?.();
      },
      ...(grantId ? { onPromptRejected: () => admission.cancel() } : {}),
    };
    let startTurn: Promise<void | StructuredTurnResult>;
    try {
      startTurn = session.structuredSession.startTurn(
        turn.prompt,
        turn.config,
        turn.segments,
        startOptions,
      );
    } catch (error) {
      admission.cancel();
      throw error;
    }
    this.pendingStarts.set(session, startTurn);
    void startTurn.then(
      (result) => {
        admission.completeWithoutCallback();
        if (this.pendingStarts.get(session) !== startTurn) return;
        this.pendingStarts.delete(session);
        if (
          this.ctx.sessions.get(session.threadId)?.instanceId === session.instanceId &&
          (session.stopGeneration ?? 0) === generation
        ) {
          settleStructuredStartupWithoutTurn(session, result, this.ctx.outputPipeline);
        }
      },
      (error) => {
        admission.cancel();
        if (this.pendingStarts.get(session) === startTurn) this.pendingStarts.delete(session);
        if (
          session.ignoreExit ||
          (session.stopGeneration ?? 0) !== generation ||
          this.ctx.sessions.get(session.threadId)?.instanceId !== session.instanceId
        ) {
          return;
        }
        this.ctx.failStructuredSession(session, error);
      },
    );
    // This promise is the provider's admission/round-trip result. Callers
    // may observe rejection so a queued item can be restored, but must never
    // use resolution as the turn-completion boundary.
    return startTurn;
  }

  /** Drain the launch-queued initial prompt once the agent's TUI is ready. */
  startQueuedLaunchPrompt(session: SessionRuntime): void {
    if (!session.pendingLaunchPrompt || !session.structuredSession?.startTurn) {
      return;
    }
    this.ctx.beginFailureEpisode(session);
    const prompt = session.pendingLaunchPrompt;
    session.pendingLaunchPrompt = undefined;
    const pendingTurn = session.pendingCrossHostTurn;
    session.pendingCrossHostTurn = undefined;
    if (session.presentationMode === "gui" && prompt.length > 0) {
      this.noteTurnModel(session.threadId, session.config.model);
    }
    // A launch that queued its first prompt still owes it the session's crew
    // text (brief/reminder) and startup instructions; apply them exactly as a
    // normal start would rather than delivering the prompt bare.
    const textOptions = structuredTurnTextOptions(session, {
      prompt,
      config: session.config,
    });
    const generation = session.stopGeneration ?? 0;
    const isCurrent = () =>
      this.ctx.sessions.get(session.threadId)?.instanceId === session.instanceId &&
      (session.stopGeneration ?? 0) === generation &&
      !session.ignoreExit;
    const admission = trackPromptAdmission(session, this.ctx, isCurrent);
    const start = () =>
      session.structuredSession!.startTurn!(prompt, session.config, undefined, {
        ...textOptions,
        onPromptSubmitted: () => {
          admission.accept();
          textOptions.onPromptSubmitted?.();
        },
        ...(grant ? { onPromptRejected: () => admission.cancel() } : {}),
      });
    const grant = pendingTurn
      ? grantCrossHostPrompt(this.ctx, session.threadId, pendingTurn)
      : undefined;
    const result = grant
      ? grant.then(async ({ grantId }) => {
          admission.attachGrant(grantId);
          if (!isCurrent()) {
            admission.cancel();
            return;
          }
          return start();
        })
      : start();
    void result.then(
      () => admission.completeWithoutCallback(),
      (error) => {
        admission.cancel();
        if (isCurrent()) this.ctx.failStructuredSession(session, error);
      },
    );
  }

  /**
   * Synchronously paint the user's typed prompt into the chat pane as a
   * canonical user_message item, ahead of the structured session's own
   * `prompt()` round-trip. The structured session reuses this item id
   * via `StartTurnOptions` so its eventual emit is no-op'd by the
   * renderer's per-id dedupe, and the supervisor still drives the rest of the
   * canonical event stream.
   */
  emitOptimisticUserMessage(
    threadId: string,
    prompt: string,
    segments?: PromptSegment[],
    requestedItemId?: string,
    options?: {
      includeTurn?: boolean;
      questionAnswer?: QuestionAnswerItemPayload;
      /** Thread-config model this message was submitted with (see the payload field). */
      model?: string;
      /** The app sent this prompt on the user's behalf (see the payload field). */
      automatic?: boolean;
    },
  ): string {
    const itemId = requestedItemId ?? `user-${randomUUID()}`;
    const events: RuntimeEvent[] = [
      {
        type: "item.started",
        threadId,
        itemId,
        itemType: "user_message",
        payload: {
          content: buildPromptContentBlocks(prompt, segments),
          ...(options?.questionAnswer ? { questionAnswer: options.questionAnswer } : {}),
          ...(options?.model?.trim() ? { model: options.model } : {}),
          ...(options?.automatic ? { automatic: true } : {}),
        },
      },
      { type: "item.completed", threadId, itemId },
    ];
    if (options?.includeTurn === false) {
      this.ctx.emitTurnContinuation(threadId, events);
    } else {
      events.unshift({ type: "turn.started", threadId, turnId: `turn-${randomUUID()}` });
      for (const event of events) {
        this.ctx.emit({ type: "thread-runtime-event", threadId, event });
      }
    }
    return itemId;
  }

  /**
   * Record where a thread changed provider in place. Emitted from the spawn
   * pipeline rather than the renderer so the divider lands on the durable event
   * path — persisted to SQLite and broadcast to every paired client — and is
   * ordered ahead of the prompt that the new provider answers.
   */
  emitProviderHandoff(
    threadId: string,
    fromAgentKind: string,
    toAgentKind: string,
    requestedItemId?: string,
  ): string {
    const itemId = requestedItemId ?? `handoff-${randomUUID()}`;
    const payload: ProviderHandoffItemPayload = {
      fromAgentKind,
      toAgentKind,
      at: new Date().toISOString(),
    };
    this.ctx.emit({
      type: "thread-runtime-event",
      threadId,
      event: {
        type: "item.started",
        threadId,
        itemId,
        itemType: "provider_handoff",
        payload,
      },
    });
    this.ctx.emit({
      type: "thread-runtime-event",
      threadId,
      event: { type: "item.completed", threadId, itemId },
    });
    return itemId;
  }

  /**
   * Note the model a GUI turn is about to be answered with, recording a
   * `model_switch` divider when it differs from the model that answered the
   * thread's previous turn. Callers emit then paint the prompt, so the
   * divider lands ahead of it on the durable event path. `seedModel` is a
   * launch's client-supplied previous model, consulted only when this host
   * has not run a turn for the thread yet. `resetBaseline` marks a provider
   * switch, whose model ids are not comparable with the previous provider's:
   * the baseline restarts silently with the new provider's model.
   */
  noteTurnModel(
    threadId: string,
    model: string | undefined,
    options?: {
      seedModel?: string | undefined;
      resetBaseline?: boolean | undefined;
      requestedItemId?: string | undefined;
    },
  ): void {
    const next = model?.trim();
    if (!next) return;
    const previous = options?.resetBaseline
      ? undefined
      : (this.lastTurnModelByThread.get(threadId) ?? options?.seedModel?.trim());
    if (previous && previous !== next) {
      this.emitModelSwitch(threadId, previous, next, options?.requestedItemId);
    }
    this.lastTurnModelByThread.set(threadId, next);
  }

  /** Record where a thread's answering model changed within one provider. */
  emitModelSwitch(
    threadId: string,
    fromModel: string,
    toModel: string,
    requestedItemId?: string,
  ): string {
    const itemId = requestedItemId ?? `model-switch-${randomUUID()}`;
    const payload: ModelSwitchItemPayload = {
      fromModel,
      toModel,
      at: new Date().toISOString(),
    };
    this.ctx.emit({
      type: "thread-runtime-event",
      threadId,
      event: {
        type: "item.started",
        threadId,
        itemId,
        itemType: "model_switch",
        payload,
      },
    });
    this.ctx.emit({
      type: "thread-runtime-event",
      threadId,
      event: { type: "item.completed", threadId, itemId },
    });
    return itemId;
  }
}
