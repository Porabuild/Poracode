import type { StructuredSessionHandle } from "../../agents/base";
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
  constructor(private readonly ctx: StructuredInterruptWatchdogContext) {}

  async interruptStructuredTurn(session: SessionRuntime): Promise<void> {
    if (session.presentationMode !== "gui") {
      return;
    }
    if (!session.structuredSession?.interruptTurn || session.structuredTurnInterruptRequested) {
      return;
    }
    session.structuredTurnInterruptRequested = true;
    if (session.suppressInitialStructuredIdle === true) {
      // No native turn may exist yet. Retire the startup generation so a
      // delayed configuration/admission cannot launch work after Stop.
      this.forceStopUnacknowledgedTurn(session.threadId, session.instanceId);
      return;
    }
    if (session.structuredSession.requiresSessionCloseForInterrupt?.()) {
      this.forceStopTurn(session);
      return;
    }
    this.armStructuredInterruptWatchdog(session);
    try {
      await session.structuredSession.interruptTurn();
    } catch (error) {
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
    if (session.status !== "working" || !session.structuredTurnInterruptRequested) {
      return;
    }
    const interruptedSession = session.structuredSession;
    if (interruptedSession?.hasUnsettledInterruptedTurns?.() === false) {
      // The targeted turn settled. A sibling may still own `working`, but the
      // user's Stop request is complete and must not keep blocking repeated
      // Stop or force-dispose that unrelated work.
      this.clearStructuredInterruptWatchdog(session);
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
    session.structuredTurnInterruptRequested = false;
    interruptedSession?.forceCompleteTurn?.();
    session.ignoreExit = true;
    retireStructuredSessionState(session);
    if (interruptedSession) {
      this.ctx.disposeForceStoppedSession(session, interruptedSession);
    }
    this.ctx.completeForcedInterrupt(session);
  }
}
