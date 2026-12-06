import { isThreadTurnActive } from "@/shared/contracts";
import type { StructuredInterruptReason, StructuredSessionHandle } from "../../agents/base/types";
import type { SessionRuntime } from "../sessionTypes";
import { retireStructuredSessionState } from "./helpers";
import { STRUCTURED_INTERRUPT_FORCE_STOP_MS } from "./userInterrupt";

const NO_ACTIVE_TURN_TO_INTERRUPT = "no active turn to interrupt";

function isNoActiveTurnToInterrupt(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.trim().toLowerCase() === NO_ACTIVE_TURN_TO_INTERRUPT;
}

export interface StructuredInterruptWatchdogContext {
  sessions: Map<string, SessionRuntime>;
  isDisposed(): boolean;
  completeForcedInterrupt(session: SessionRuntime): void;
  /**
   * Surface a provider's inability to confirm forced-stop cleanup without
   * treating the process disposal itself as failed.
   */
  reportForcedStopWarning?(session: SessionRuntime, message: string): void;
  /**
   * Dispose a force-stopped structured session and settle its execution slot:
   * a confirmed dispose releases the slot, a rejected one retains it.
   */
  disposeForceStoppedSession(session: SessionRuntime, handle: StructuredSessionHandle): void;
}

/**
 * Force-stop watchdog for structured (GUI) turns. Owns the interrupt request
 * and its absolute deadline: if the provider has not acknowledged cancellation
 * before the grace period expires, dispose it and close the turn locally.
 */
export class StructuredInterruptWatchdog {
  /**
   * Identity of the request that currently owns the session's interrupt
   * watchdog. An older request that rejects after the turn settled must not
   * clear a newer turn's request or timer. Weak keys keep this bounded by live
   * sessions.
   */
  private readonly activeInterruptRequests = new WeakMap<SessionRuntime, object>();

  constructor(private readonly ctx: StructuredInterruptWatchdogContext) {}

  async interruptStructuredTurn(
    session: SessionRuntime,
    reason: StructuredInterruptReason = "steer",
  ): Promise<void> {
    if (session.presentationMode !== "gui") {
      return;
    }
    const handle = session.structuredSession;
    if (!handle?.interruptTurn) {
      return;
    }
    if (session.structuredTurnInterruptRequested) {
      // An explicit Stop still owns a provider process whose close predicate
      // is true even though an earlier steer interrupt is already pending.
      // The provider's own interrupt dedup keeps the request single-shot.
      if (reason === "user-stop" && handle.requiresSessionCloseForInterrupt?.(reason) === true) {
        this.forceStopTurn(session);
      }
      return;
    }
    // A live provider process may need teardown even on an idle thread (Claude
    // background-only Stop). This check must precede the settled-thread guard.
    if (handle.requiresSessionCloseForInterrupt?.(reason) === true) {
      this.forceStopTurn(session);
      return;
    }
    if (session.suppressInitialStructuredIdle === true) {
      // No native turn may exist yet. Retire the startup generation so a
      // delayed configuration/admission cannot launch work after Stop.
      const request = {};
      this.activeInterruptRequests.set(session, request);
      session.structuredTurnInterruptRequested = true;
      this.forceStopUnacknowledgedTurn(session.threadId, session.instanceId);
      return;
    }
    // A settled thread has no foreground turn to interrupt. Arming the request
    // here would leave it pending into the next turn and swallow its Stop.
    if (!isThreadTurnActive(session.status)) {
      return;
    }
    const request = {};
    this.activeInterruptRequests.set(session, request);
    session.structuredTurnInterruptRequested = true;
    this.armStructuredInterruptWatchdog(session);
    try {
      await handle.interruptTurn();
    } catch (error) {
      // A request that lost ownership to a later turn must not clear that
      // turn's flag or watchdog, nor surface as the new request's failure.
      if (this.activeInterruptRequests.get(session) !== request) return;
      this.activeInterruptRequests.delete(session);
      session.structuredTurnInterruptRequested = false;
      this.clearStructuredInterruptWatchdog(session);
      if (isNoActiveTurnToInterrupt(error)) return;
      throw error;
    }
  }

  clearStructuredInterruptWatchdog(session: SessionRuntime): void {
    if (session.structuredInterruptWatchdog) {
      clearTimeout(session.structuredInterruptWatchdog);
      session.structuredInterruptWatchdog = undefined;
    }
  }

  /**
   * Arm the absolute force-stop deadline. Provider output does not extend it:
   * continuing to stream is not an acknowledgement of the user's Stop request.
   */
  armStructuredInterruptWatchdog(session: SessionRuntime): void {
    this.clearStructuredInterruptWatchdog(session);
    const instanceId = session.instanceId;
    session.structuredInterruptWatchdog = setTimeout(() => {
      session.structuredInterruptWatchdog = undefined;
      this.forceStopUnacknowledgedTurn(session.threadId, instanceId);
    }, STRUCTURED_INTERRUPT_FORCE_STOP_MS);
  }

  /**
   * The agent did not acknowledge Stop before the fixed deadline. Dispose the
   * structured session best-effort and close the turn locally; the manager will
   * recreate the provider process when the user sends the next message.
   */
  private forceStopUnacknowledgedTurn(threadId: string, instanceId: string): void {
    const session = this.ctx.sessions.get(threadId);
    if (!session || session.instanceId !== instanceId) {
      return;
    }
    if (this.ctx.isDisposed() || session.ignoreExit) {
      return;
    }
    if (!session.structuredTurnInterruptRequested) {
      return;
    }
    if (!isThreadTurnActive(session.status)) {
      // The turn settled before the deadline. Release the request so it cannot
      // suppress the next turn's Stop, and leave the live handle alone.
      this.activeInterruptRequests.delete(session);
      session.structuredTurnInterruptRequested = false;
      this.clearStructuredInterruptWatchdog(session);
      return;
    }
    const interruptedSession = session.structuredSession;
    if (interruptedSession?.hasUnsettledInterruptedTurns?.() === false) {
      // The targeted turn settled. A sibling may still own `working`, but the
      // user's Stop request is complete and must not keep blocking repeated
      // Stop or force-dispose that unrelated work.
      this.clearStructuredInterruptWatchdog(session);
      this.activeInterruptRequests.delete(session);
      session.structuredTurnInterruptRequested = false;
      return;
    }
    if (interruptedSession?.hasUninterruptedActiveTurns?.() === true) {
      // A provider that admits concurrent turns can acknowledge the targeted
      // interrupt while a sibling legitimately continues. Disposing the shared
      // session would kill that sibling, so wait for either the interrupted
      // target to settle or the sibling to finish.
      this.armStructuredInterruptWatchdog(session);
      return;
    }
    this.forceStopTurn(session);
  }

  private forceStopTurn(session: SessionRuntime): void {
    const interruptedSession = session.structuredSession;
    this.clearStructuredInterruptWatchdog(session);
    this.activeInterruptRequests.delete(session);
    session.structuredTurnInterruptRequested = false;
    interruptedSession?.forceCompleteTurn?.();
    session.ignoreExit = true;
    retireStructuredSessionState(session);
    if (interruptedSession) {
      this.ctx.disposeForceStoppedSession(session, interruptedSession);
      if (interruptedSession.forcedStopWarning) {
        void interruptedSession
          .forcedStopWarning()
          .then((message) => {
            if (message) this.ctx.reportForcedStopWarning?.(session, message);
          })
          .catch(() => undefined);
      }
    }
    this.ctx.completeForcedInterrupt(session);
  }
}
