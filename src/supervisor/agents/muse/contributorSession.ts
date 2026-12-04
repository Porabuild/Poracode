import type { PromptSegment, RuntimeEvent, SessionRef, ThreadConfig } from "@/shared/contracts";
import type {
  CreateStructuredSessionInput,
  StartTurnOptions,
  StructuredSessionHandle,
  StructuredSessionListener,
  StructuredTurnResult,
} from "../base";
import { museEffectiveModelId, museStandardBaseModelId } from "./contributorMode";
import { mintMspCommandId } from "./msp/uuidv7";
import {
  isMuseContributorRetryEligible,
  type MuseContributorRejectionNotice,
} from "./contributorFallback";
import { MuseMspStructuredSession } from "./msp/session";

/**
 * Muse Contributor attempt with one automatic Standard retry.
 *
 * Muse fixes contributor mode per process, and an unverified model the host
 * refuses fails the turn with a `modelError` that arrives *after* the ACK as
 * its own terminal. `startTurn` must therefore still resolve on admission —
 * otherwise a successful long turn could never stream, approve, or steer.
 *
 * Instead a small per-attempt state stays armed asynchronously. It holds back
 * only the attempt's opening user/start events, and disarms the instant any
 * real activity appears (assistant, reasoning, tool, usage, request, extra
 * user row). On the exact rejection with no activity, the wrapper retires the
 * writer, starts a Standard successor, cold-forks the last completed turn (or
 * starts fresh only when the session is known empty), and re-dispatches once.
 *
 * Provider-local: the shared runtime keeps its ordinary handle contract.
 */

interface AttemptState {
  /**
   * The canonical prompt row this attempt was prepared with. Immutable: a
   * different `user_message` row is a second prompt (a steer or retained
   * input), never a rename of this one.
   */
  readonly userId: string;
  /** Set once anything proves the attempt did real work. */
  worked: boolean;
  /** A steer or Stop touched the attempt. */
  touched: boolean;
  /** The typed rejection, once the session reports it after its terminal. */
  rejection: MuseContributorRejectionNotice | undefined;
  /** Events withheld while the outcome is still undecided (opening only). */
  held: RuntimeEvent[];
  /** True until the attempt is proven harmless-or-not. */
  armed: boolean;
  /** Set once this attempt's abandoned recovery has been settled exactly once. */
  settled: boolean;
  /**
   * Resolves with whether the provider actually admitted the submission. Armed
   * BEFORE the raw `startTurn` because the rejection can arrive before that ACK
   * does; recovery joins it so it never disposes a writer mid-admission.
   */
  admitted: Promise<boolean>;
  markAdmitted: (accepted: boolean) => void;
}

export class MuseContributorFallbackHandle implements StructuredSessionHandle {
  readonly launchOptions;
  private listener: StructuredSessionListener | undefined;
  private active: MuseMspStructuredSession;
  private attempt: AttemptState | undefined;
  private retired = false;
  private fallbackModelId: string | undefined;
  private recovery: Promise<void> | undefined;
  /** True from takeover until the replacement turn is dispatched. */
  private suppressRecoveryStatus = false;
  /** Writer being replaced; its teardown is not a real exit for this thread. */
  private retiringWriter: MuseMspStructuredSession | undefined;
  private disposePromise: Promise<void> | undefined;
  private constructor(
    session: MuseMspStructuredSession,
    private readonly input: CreateStructuredSessionInput,
    private readonly createSuccessor: (
      input: CreateStructuredSessionInput,
      forkSource?: { sessionId: string; lastTurnId: string },
    ) => Promise<MuseMspStructuredSession>,
  ) {
    this.active = session;
    this.launchOptions = session.launchOptions;
  }

  /** Wrap a Contributor-attempt writer with the one-shot Standard fallback. */
  static wrap(
    session: MuseMspStructuredSession,
    input: CreateStructuredSessionInput,
    /** Test seam only; production always uses the forced-Standard creator. */
    createSuccessor: (
      input: CreateStructuredSessionInput,
      forkSource?: { sessionId: string; lastTurnId: string },
    ) => Promise<MuseMspStructuredSession> = (successorInput, forkSource) =>
      MuseMspStructuredSession.createStandard(successorInput, forkSource),
  ): MuseContributorFallbackHandle {
    return new MuseContributorFallbackHandle(session, input, createSuccessor);
  }

  getSessionRef(): SessionRef | undefined {
    return this.active.getSessionRef();
  }

  setListener(listener: StructuredSessionListener): void {
    this.listener = listener;
    this.active.setListener(this.proxy(this.active));
  }

  ownsProviderSession(providerSessionId: string): boolean {
    return this.active.ownsProviderSession(providerSessionId);
  }

  activate(): Promise<void> {
    return this.active.activate();
  }

  openThread(config: ThreadConfig, sessionRef?: SessionRef): Promise<string> {
    return this.active.openThread(config, sessionRef);
  }

  /**
   * Compare the requested mode with the mode this process actually launched
   * with. Only the one model pinned to Standard after a fallback is exempt.
   */
  requiresRestartForConfig(
    config: ThreadConfig,
    agentSettings: Record<string, boolean | string> | undefined,
  ): boolean {
    if (
      this.fallbackModelId !== undefined &&
      museStandardBaseModelId(config.model) === this.fallbackModelId
    ) {
      return false;
    }
    return this.active.requiresRestartForConfig(config, agentSettings);
  }

  async startTurn(
    prompt: string,
    config: ThreadConfig,
    segments?: PromptSegment[],
    options?: StartTurnOptions,
  ): Promise<void | StructuredTurnResult> {
    this.disarm();
    if (this.fallbackModelId !== undefined) {
      // Pinned Standard: ordinary submission, no tracking needed.
      return this.active.startTurn(prompt, config, segments, options);
    }
    // The runtime supplies a stable optimistic id for the user row it already
    // painted. Seeding it here (or minting one) lets the mapper's completion-
    // only echo be recognised as the prompt, not as provider work.
    const userMessageItemId = options?.userMessageItemId ?? `user-${mintMspCommandId()}`;
    const admission = Promise.withResolvers<boolean>();
    const state: AttemptState = {
      userId: userMessageItemId,
      worked: false,
      touched: false,
      rejection: undefined,
      held: [],
      armed: true,
      settled: false,
      admitted: admission.promise,
      markAdmitted: (accepted) => admission.resolve(accepted),
    };
    this.attempt = state;
    // Synchronous decision: returning true suppresses the losing failure; the
    // recovery itself is scheduled off this call.
    this.active.observeContributorRejection((notice) => {
      if (this.attempt !== state || state.worked || state.touched || this.retired) return false;
      if (
        !isMuseContributorRetryEligible({
          events: notice.events,
          touched: false,
          userMessageItemId: state.userId,
        })
      ) {
        return false;
      }
      // Declining synchronously keeps the ordinary failure visible: taking the
      // attempt without a safe successor would strand the turn "working".
      if (this.active.successorHistory().kind === "none") return false;
      state.rejection = notice;
      state.armed = false;
      this.suppressRecoveryStatus = true;
      // The successor will own the canonical row.
      state.held = [];
      this.recovery = this.recoverInStandard(state, prompt, config, segments, options).catch(
        () => {},
      );
      return true;
    });
    // Resolve on admission only; streaming continues through the proxy.
    try {
      const result = await this.active.startTurn(prompt, config, segments, {
        ...options,
        userMessageItemId,
      });
      state.markAdmitted(true);
      return result;
    } catch (error) {
      // A rejected ACK is not an admission: recovery must not resend it.
      state.markAdmitted(false);
      throw error;
    }
  }

  /**
   * True once this attempt can no longer be recovered: a steer or Stop landed,
   * the handle was disposed, or the attempt did work. Checked after every await
   * and immediately before the single re-dispatch, so Stop always wins.
   */
  private abandoned(state: AttemptState): boolean {
    return this.retired || state.touched || this.attempt !== state;
  }

  private async recoverInStandard(
    state: AttemptState,
    prompt: string,
    config: ThreadConfig,
    segments?: PromptSegment[],
    options?: StartTurnOptions,
  ): Promise<void> {
    const losing = this.active;
    // From here the writer is being retired on purpose: its teardown must not
    // surface as a real exit while the successor takes over.
    this.retiringWriter = losing;
    const history = losing.successorHistory();
    if (history.kind === "none") {
      // Unreachable: the observer declines first. Fail loudly rather than
      // silently swallowing the turn.
      this.suppressRecoveryStatus = false;
      this.reportFailure(
        "Muse Contributor mode is unavailable and this session's history cannot be forked safely. Start a new thread.",
      );
      return;
    }
    // The successor takes the model the user actually selected here, not the
    // one the runtime launched with.
    const standardConfig = { ...config, model: this.standardModel(config.model) };
    let successor: MuseMspStructuredSession | undefined;
    try {
      // The terminal can beat the ACK; join admission so the writer is never
      // retired while its submission is still being acknowledged. A rejection
      // of the original prompt is not ours to resend.
      const admitted = await state.admitted;
      if (!admitted || this.abandoned(state)) return this.settleAbandoned(state);
      await losing.dispose();
      if (this.abandoned(state)) return this.settleAbandoned(state);
      successor = await this.createSuccessorFor(standardConfig, history);
      // Stop or dispose may have landed while the host was coming up.
      if (this.abandoned(state)) return this.settleAbandoned(state, successor);
      this.active = successor;
      successor.setListener(this.proxy(successor, "recovery"));
      await successor.activate();
      if (this.abandoned(state)) return this.settleAbandoned(state, successor);
      await successor.openThread(standardConfig);
      if (this.abandoned(state)) return this.settleAbandoned(state, successor);
      this.fallbackModelId = museStandardBaseModelId(standardConfig.model);
      // Publish the new actual config and session ref while the replacement
      // turn has not been dispatched yet, so the thread is honestly "working".
      this.publishSuccessor(standardConfig);
    } catch (error) {
      this.suppressRecoveryStatus = false;
      if (successor) await successor.dispose().catch(() => {});
      this.reportFailure(
        `Muse Contributor mode is unavailable; Standard retry failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    // Last gate before the single re-dispatch: a Stop that arrived during the
    // fork must never resend.
    if (this.abandoned(state)) return this.settleAbandoned(state);
    // Exactly one re-dispatch. The first attempt already reported submission,
    // so the second carries no onPromptSubmitted.
    const { onPromptSubmitted: _alreadyReported, ...retryOptions } = options ?? {};
    // Release the status hold immediately BEFORE dispatch: the successor's own
    // startTurn paints "working", and a terminal or approval that arrives
    // before its ACK must reach the UI.
    this.suppressRecoveryStatus = false;
    try {
      // Same canonical user row, so exactly one prompt appears in the chat.
      await this.active.startTurn(prompt, standardConfig, segments, {
        ...retryOptions,
        userMessageItemId: state.userId,
      });
    } catch (error) {
      this.listener?.onError?.(
        `Muse Standard retry could not be submitted: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Finish an attempt that Stop (or an external disposal) abandoned after the
   * losing failure was already suppressed. Without this the thread would keep a
   * stale "working" state whose handle is already gone.
   *
   * Every writer this handle owns — the retiring one, the successor being
   * created, and whatever is active — is disposed and joined exactly once. A
   * real disposal failure is reported instead of falsely confirming retirement.
   * Only after confirmed teardown does a local Stop settle the cancelled turn
   * and publish `onClose`, which is what makes SessionRuntimeLifecycle detach
   * this dead handle while retaining the durable `sessionRef` for the next
   * message. An externally disposed handle publishes nothing.
   */
  /**
   * Finish an attempt that Stop (or an external disposal) abandoned after the
   * losing failure was already suppressed. Without this the thread would keep a
   * stale "working" state whose handle is already gone.
   *
   * Every writer this handle owns — the retiring one, the successor being
   * created, and whatever is active — is disposed and joined exactly once. A
   * real disposal failure is reported instead of falsely confirming retirement.
   * Only after confirmed teardown does a local Stop settle the cancelled turn
   * and publish `onClose`, which is what makes SessionRuntimeLifecycle detach
   * this dead handle while retaining the durable `sessionRef` for the next
   * message. An externally disposed handle publishes nothing.
   */
  private async settleAbandoned(
    state: AttemptState,
    successor?: MuseMspStructuredSession,
  ): Promise<void> {
    if (state.settled) return;
    state.settled = true;
    this.suppressRecoveryStatus = false;

    const owned = new Set<MuseMspStructuredSession>([this.active]);
    if (this.retiringWriter) owned.add(this.retiringWriter);
    if (successor) owned.add(successor);
    const failures: unknown[] = [];
    for (const writer of owned) {
      try {
        await writer.dispose();
      } catch (error) {
        failures.push(error);
      }
    }

    // External disposal owns its own teardown narrative.
    if (this.retired) return;
    if (failures.length > 0) {
      const detail = failures
        .map((error) => (error instanceof Error ? error.message : String(error)))
        .join("; ");
      this.listener?.onError?.(`Muse session teardown could not be confirmed: ${detail}`);
      return;
    }

    const turnId = state.rejection?.turnId;
    if (turnId) {
      this.listener?.onRuntimeEvent?.({
        type: "turn.completed",
        threadId: this.input.threadId,
        turnId,
        state: "cancelled",
      });
    }
    const sessionRef = this.active.getSessionRef();
    this.listener?.onUpdate?.({
      status: "inactive",
      attention: "none",
      ...(sessionRef ? { sessionRef } : {}),
    });
    this.listener?.onClose?.();
  }

  private async retirePending(session: MuseMspStructuredSession): Promise<void> {
    await session.dispose().catch(() => {});
  }

  private createSuccessorFor(
    standardConfig: ThreadConfig,
    history: NonNullable<ReturnType<MuseMspStructuredSession["successorHistory"]>>,
  ): Promise<MuseMspStructuredSession> {
    // Joined, never abandoned: dispose() awaits this same promise, so a host
    // that arrives late is retired by the recovery checkpoints.
    return this.createSuccessor(
      {
        ...this.input,
        config: standardConfig,
        agentSettings: { ...this.input.agentSettings, allowModelTraining: false },
      },
      history.kind === "fork"
        ? { sessionId: history.sessionId, lastTurnId: history.lastTurnId }
        : undefined,
    );
  }

  private reportFailure(message: string): void {
    this.listener?.onError?.(message);
  }

  private publishSuccessor(standardConfig: ThreadConfig): void {
    const sessionRef = this.active.getSessionRef();
    this.listener?.onUpdate?.({
      status: "working",
      attention: "working",
      config: standardConfig,
      ...(sessionRef ? { sessionRef } : {}),
    });
  }

  private standardModel(model: string): string {
    return museStandardBaseModelId(museEffectiveModelId(model, undefined));
  }

  private disarm(): void {
    const previous = this.attempt;
    this.attempt = undefined;
    if (previous) {
      previous.armed = false;
      this.active.observeContributorRejection(undefined);
    }
  }

  private flushHeld(state: AttemptState): void {
    const held = state.held;
    state.held = [];
    for (const event of held) this.listener?.onRuntimeEvent?.(event);
  }

  private proxy(
    session: MuseMspStructuredSession,
    mode: "normal" | "recovery" = "normal",
  ): StructuredSessionListener {
    return {
      onUpdate: (update) => {
        if (this.active !== session) return;
        // From submission until the replacement turn starts, the successor's
        // open idle (and the losing attempt's error/idle) must not paint:
        // recovery publishes its own honest "working" state.
        if (mode === "recovery" && this.suppressRecoveryStatus) return;
        this.listener?.onUpdate?.(update);
      },
      onRuntimeEvent: (event) => {
        // A writer being retired on purpose must not paint its teardown as a
        // real exit on the live thread.
        if (event.type === "session.exited" && this.retiringWriter === session) return;
        if (this.active !== session) return;
        if (mode === "recovery") {
          this.listener?.onRuntimeEvent?.(event);
          return;
        }
        this.observeAttemptEvent(event);
      },
      onError: (message) => {
        if (this.active !== session) return;
        // A losing writer's late failure is already accounted for; the
        // recovery reports its own failures.
        if (mode === "recovery" && this.suppressRecoveryStatus) return;
        this.listener?.onError?.(message);
      },
      onClose: () => {
        // A writer retired on purpose never closes the logical handle: settle
        // owns the one close that releases it, after confirmed teardown. An
        // external disposal suppresses close entirely.
        if (session === this.retiringWriter) return;
        if (this.active !== session) return;
        if (mode === "recovery" && this.suppressRecoveryStatus) return;
        this.listener?.onClose?.();
      },
    };
  }

  /**
   * Stream everything the attempt produces, holding back only its opening row.
   * The moment anything proves work, the hold is released for good.
   */
  private observeAttemptEvent(event: RuntimeEvent): void {
    const state = this.attempt;
    if (!state?.armed) {
      this.listener?.onRuntimeEvent?.(event);
      return;
    }
    switch (event.type) {
      case "turn.started":
      case "item.started": {
        if (event.type === "item.started") {
          if (event.itemType !== "user_message") {
            state.worked = true;
            break;
          }
          // Only the prepared canonical row is ours to withhold. A different
          // user row is a second prompt and proves real activity.
          if (event.itemId !== state.userId) {
            state.worked = true;
            break;
          }
        }
        state.held.push(event);
        return;
      }
      case "item.completed":
        if (event.itemId === state.userId) {
          state.held.push(event);
          return;
        }
        state.worked = true;
        break;
      case "turn.completed":
        // The terminal that carries a rejection is the one held back for the
        // synchronous decision; any other terminal means the attempt settled.
        if (event.state === "completed" || event.state === "cancelled") state.worked = true;
        break;
      default:
        // Any delta, usage, request, session exit, warning, or unknown event
        // proves activity (or is not ours to swallow).
        state.worked = true;
        break;
    }
    state.armed = false;
    this.flushHeld(state);
    this.listener?.onRuntimeEvent?.(event);
  }

  async steerTurn(
    prompt: string,
    config: ThreadConfig,
    segments?: PromptSegment[],
    options?: StartTurnOptions,
  ): Promise<void | StructuredTurnResult> {
    if (this.attempt) this.attempt.touched = true;
    return this.active.steerTurn(prompt, config, segments, options);
  }

  interruptTurn(): Promise<void> {
    if (this.attempt) this.attempt.touched = true;
    return this.active.interruptTurn();
  }

  forceCompleteTurn(): void {
    if (this.attempt) this.attempt.touched = true;
    this.active.forceCompleteTurn();
  }

  resolveServerRequest(requestId: string, response: unknown): Promise<void> {
    return this.active.resolveServerRequest(requestId as never, response);
  }

  async dispose(): Promise<void> {
    this.retired = true;
    this.retiringWriter = this.active;
    this.disarm();
    // Join any recovery already running; it retires its own successor when it
    // notices retirement at each checkpoint.
    if (this.recovery) await this.recovery.catch(() => {});
    this.disposePromise ??= this.active.dispose().catch((error: unknown) => {
      this.disposePromise = undefined;
      throw error;
    });
    await this.disposePromise;
  }
}
