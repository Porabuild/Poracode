import { randomUUID } from "node:crypto";
import { parseCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import type { ThreadSessionManagerOptions } from "./managerOptions";
import type { QueuedStructuredTurn, SessionRuntime } from "../sessionTypes";

/** Owns one staged grant through positive provider admission or cancellation. */
export function trackPromptAdmission(
  session: SessionRuntime,
  options: Pick<
    ThreadSessionManagerOptions,
    "activateCrossHostThreadReads" | "revokeCrossHostThreadReads"
  >,
  isCurrent: () => boolean,
  grantId?: string,
): {
  promise: Promise<boolean>;
  accept(): boolean;
  completeWithoutCallback(): void;
  cancel(): void;
  attachGrant(id: string): void;
  submitFinal(write: () => void, onWritten: () => void): void;
} {
  const done = Promise.withResolvers<boolean>();
  let state: "pending" | "accepted" | "cancelled" = "pending";
  let finalWriteInProgress = false;
  const admissions = (session.pendingPromptAdmissions ??= new Set());
  const retire = () => {
    if (state !== "pending") return;
    state = "cancelled";
    admissions.delete(admission);
    if (grantId)
      void options.revokeCrossHostThreadReads!(session.threadId, grantId).catch(() => undefined);
    done.resolve(false);
  };
  const admission = {
    promise: done.promise,
    cancel: () => {
      if (!finalWriteInProgress) retire();
    },
    attachGrant: (id: string) => {
      grantId = id;
      if (state === "cancelled")
        void options.revokeCrossHostThreadReads!(session.threadId, id).catch(() => undefined);
    },
    accept: () => {
      if (state !== "pending") return state === "accepted" && isCurrent();
      if (!isCurrent()) {
        retire();
        return false;
      }
      state = "accepted";
      admissions.delete(admission);
      if (grantId) options.activateCrossHostThreadReads!(session.threadId, grantId);
      done.resolve(true);
      return true;
    },
    // Providers may resolve after a local enqueue or a rejected RPC. A grant
    // requires their explicit submission callback, even after resolution.
    completeWithoutCallback: () => {
      if (!isCurrent()) retire();
      else if (!grantId) admission.accept();
    },
    submitFinal: (write: () => void, onWritten: () => void) => {
      if (state !== "pending" || !isCurrent()) {
        retire();
        throw new Error("Thread was stopped before the prompt was delivered.");
      }
      // Stop cannot retract a successful synchronous final PTY write.
      finalWriteInProgress = true;
      try {
        write();
        onWritten();
        state = "accepted";
        admissions.delete(admission);
        done.resolve(true);
      } catch (error) {
        retire();
        throw error;
      } finally {
        finalWriteInProgress = false;
      }
    },
  };
  admissions.add(admission);
  return admission;
}

/** Called only after a trusted prompt leaves its replaceable queue or steer slot. */
export function grantCrossHostPrompt(
  options: Pick<
    ThreadSessionManagerOptions,
    "grantCrossHostThreadReads" | "activateCrossHostThreadReads" | "revokeCrossHostThreadReads"
  >,
  threadId: string,
  turn: QueuedStructuredTurn,
): Promise<{ turn: QueuedStructuredTurn; grantId: string }> | undefined {
  const segments = turn.displaySegments ?? turn.segments;
  if (
    !turn.trustedUserPrompt ||
    !segments?.some(
      (segment) => segment.kind === "thread" && parseCrossHostThreadReference(segment.threadId),
    )
  )
    return undefined;
  if (
    !options.grantCrossHostThreadReads ||
    !options.activateCrossHostThreadReads ||
    !options.revokeCrossHostThreadReads
  )
    return Promise.reject(new Error("The host cannot authorize cross-host thread reads."));
  const userMessageItemId = turn.userMessageItemId ?? `user-${randomUUID()}`;
  const grantId = randomUUID();
  return options.grantCrossHostThreadReads(threadId, segments, userMessageItemId, grantId).then(
    () => {
      const granted = { ...turn, userMessageItemId };
      delete granted.trustedUserPrompt;
      return { turn: granted, grantId };
    },
    (error: unknown) => {
      // The owner may have staged the row before its confirmation was lost.
      // It is non-redeemable, and this best-effort removal limits its lifetime.
      void options.revokeCrossHostThreadReads!(threadId, grantId).catch(() => undefined);
      throw error;
    },
  );
}
