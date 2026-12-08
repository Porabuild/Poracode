import {
  parsePortableCrossHostThreadReference,
  type AppCrossHostThreadReadRequest,
  type AppCrossHostThreadReadResult,
  type CrossHostReadRelayResult,
} from "@/shared/contracts/appCrossHostThreadRead";
import { projectConversationItem } from "@/shared/threadConversation";
import {
  RemoteClientError,
  REMOTE_REQUEST_CANCELLED_STATUS,
  isThreadConversationReadsUnsupported,
  type RemoteDesktopClient,
} from "@/shared/remote/client";

export type CrossHostReadErrorCode = Extract<
  CrossHostReadRelayResult["outcome"],
  { status: "error" }
>["code"];
export class CrossHostThreadReadError extends Error {
  constructor(
    message: string,
    readonly code: CrossHostReadErrorCode = "unavailable",
  ) {
    super(message);
  }
}

/** Only unanswered or explicitly unavailable registration attempts may fall back. */
export function mayFallbackCrossHostRelayRegistration(error: unknown): boolean {
  if (!(error instanceof RemoteClientError)) return true;
  if (["host_identity_mismatch", "invalid_response", "protocol"].includes(error.code)) return false;
  return (
    error.status <= 0 || [REMOTE_REQUEST_CANCELLED_STATUS, 502, 503, 504].includes(error.status)
  );
}

export interface CrossHostThreadSource {
  readonly hostId: string;
  isConnected(): boolean;
  isCurrent(): boolean;
  onReplaced?(listener: () => void): () => void;
  withClient<Result>(run: (client: RemoteDesktopClient) => Promise<Result>): Promise<Result>;
}

const managedSources = new Map<string, CrossHostThreadSource>();

/** Record the exact source selected by the user for the managed desktop lane. */
export function rememberManagedCrossHostThreadRead(
  reference: string,
  receivingThreadId: string,
  source: CrossHostThreadSource,
): void {
  if (managedSources.size >= 4_096) managedSources.delete(managedSources.keys().next().value!);
  managedSources.set(JSON.stringify([receivingThreadId, reference]), source);
}

/** Read one fenced source page; never substitute a client cache. */
export async function readCrossHostThread(
  request: AppCrossHostThreadReadRequest,
): Promise<AppCrossHostThreadReadResult> {
  if (!parsePortableCrossHostThreadReference(request.threadId))
    throw new CrossHostThreadReadError("Invalid cross-host thread reference.");
  const source = request.receivingThreadId
    ? managedSources.get(JSON.stringify([request.receivingThreadId, request.threadId]))
    : undefined;
  if (!source) throw new CrossHostThreadReadError("The referenced thread's source is unavailable.");
  return readCrossHostThreadFromSource(request, source);
}

/** Read only from the registered source generation, never a renderer cache. */
export async function readCrossHostThreadFromSource(
  request: AppCrossHostThreadReadRequest,
  source: CrossHostThreadSource,
  callerSignal?: AbortSignal,
): Promise<AppCrossHostThreadReadResult> {
  const reference = parsePortableCrossHostThreadReference(request.threadId);
  if (!reference) throw new CrossHostThreadReadError("Invalid cross-host thread reference.");
  if (!source || !source.isConnected() || !source.isCurrent()) {
    throw new CrossHostThreadReadError("The referenced thread's host is not connected.");
  }
  const replacement = new AbortController();
  const disposeReplacement = source.onReplaced?.(() => replacement.abort());
  const timeout = AbortSignal.timeout(55_000);
  const signal = AbortSignal.any([
    timeout,
    replacement.signal,
    ...(callerSignal ? [callerSignal] : []),
  ]);
  try {
    return await source.withClient(async (client) => {
      if (source.hostId !== reference.sourceThreadId)
        throw new RemoteClientError(
          "Source host identity does not match the paired host.",
          409,
          "host_identity_mismatch",
        );
      const limit = request.limit ?? 30;
      const page = await client.boundedThreadConversationItems({
        threadId: source.hostId,
        expectedSourceHostId: reference.sourceHostId,
        limit,
        signal,
        maxBytes: 384 * 1024,
        maxDecodeBytes: 768 * 1024,
        ...(request.before !== undefined
          ? { beforePosition: request.before, requireBounded: true as const }
          : {}),
      });
      const items = page.items.map((item) =>
        projectConversationItem(item, request.maxChars ?? 2_000),
      );
      if (!source.isCurrent() || !source.isConnected()) {
        throw new CrossHostThreadReadError(
          "The referenced thread's host disconnected during the read.",
        );
      }
      return {
        threadId: request.threadId,
        messageCount: items.length,
        ...(page.nextCursor !== null ? { nextCursor: page.nextCursor } : {}),
        items,
      };
    });
  } catch (error) {
    if (error instanceof CrossHostThreadReadError) throw error;
    // Rewrap rather than rethrow: a substituted host controls the response
    // body, so the original error can carry arbitrary remote-controlled detail
    // under this security-critical code.
    if (error instanceof RemoteClientError && error.code === "host_identity_mismatch")
      throw new RemoteClientError(
        "Source host identity does not match the paired host.",
        409,
        "host_identity_mismatch",
      );
    if (isThreadConversationReadsUnsupported(error))
      throw new CrossHostThreadReadError("The referenced thread's host is too old for live reads.");
    if (callerSignal?.aborted)
      throw new CrossHostThreadReadError("Cross-host thread read cancelled.", "cancelled");
    if (timeout.aborted)
      throw new CrossHostThreadReadError("Cross-host thread read timed out.", "timeout");
    if (replacement.signal.aborted)
      throw new CrossHostThreadReadError(
        "The referenced thread's host disconnected during the read.",
      );
    if (error instanceof RemoteClientError) {
      if (error.status === 401 || error.status === 403)
        throw new CrossHostThreadReadError(
          "The source host refused access to the thread.",
          String(error.status) as "401" | "403",
        );
      if (error.status === 404)
        throw new CrossHostThreadReadError(
          "The referenced thread no longer exists on its host.",
          "404",
        );
      if (error.status === 409)
        throw new CrossHostThreadReadError(
          "The source host could not provide complete thread history.",
          "409",
        );
      if (error.status >= 500)
        throw new CrossHostThreadReadError("The source host could not read the thread.", "500");
    }
    throw new CrossHostThreadReadError("The referenced thread could not be read from its host.");
  } finally {
    disposeReplacement?.();
  }
}
