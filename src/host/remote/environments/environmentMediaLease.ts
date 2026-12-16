import { randomUUID } from "node:crypto";
import { z } from "zod";
import { bindNativeStorage } from "@/host/db/nativeStorage";
import { RemoteHttpError } from "../auth";

const CHILD_MEDIA_LEASE_TIMEOUT_MS = 5_000;
const childMediaLeaseReplySchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      expiresAtMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      attachment: z.boolean(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      status: z.literal(401),
      code: z.literal("invalid_media_ticket"),
      message: z.literal("The child media preview is unavailable."),
    })
    .strict(),
]);

/** Read the already-authorized child's lease through the managed native host.
 * The host owns loopback HTTP, the one-byte range check, ticket validation and
 * socket teardown. The request ID fences late completions and scopes cancel.
 */
export async function readChildMediaLease(input: {
  port: number;
  ticket: string;
  signal: AbortSignal;
}): Promise<{ expiresAtMs: number; attachment: boolean }> {
  const invalid = () =>
    new RemoteHttpError("invalid_media_ticket", "The child media preview is unavailable.", 401);
  if (input.signal.aborted) throw invalid();

  // Capture one managed host owner for the whole read/cancel lifecycle. A
  // profile switch fences both the result and cancellation through this bind.
  const storage = bindNativeStorage();
  const requestId = randomUUID();
  let cancelled = false;
  let cancelSent = false;
  let rejectAbort!: (error: Error) => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const cancel = () => {
    cancelled = true;
    if (!cancelSent) {
      cancelSent = true;
      void storage.request("host.childMedia.cancel", { requestId }).catch(() => undefined);
    }
    rejectAbort(invalid());
  };
  const onAbort = () => cancel();
  input.signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(onAbort, CHILD_MEDIA_LEASE_TIMEOUT_MS);
  timer.unref?.();
  if (input.signal.aborted) onAbort();

  try {
    if (cancelled) throw invalid();
    const read = storage
      .request("host.childMedia.read", {
        requestId,
        port: input.port,
        ticket: input.ticket,
      })
      .then((result) => childMediaLeaseReplySchema.parse(result));
    const reply = await Promise.race([read, aborted]);
    if (!reply.ok) throw invalid();
    const lease = { expiresAtMs: reply.expiresAtMs, attachment: reply.attachment };
    if (input.signal.aborted || lease.expiresAtMs <= Date.now()) throw invalid();
    return lease;
  } catch {
    // Errors deliberately reveal nothing about the child, port or ticket.
    throw invalid();
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener("abort", onAbort);
  }
}
