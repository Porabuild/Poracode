import {
  REMOTE_PROTOCOL_VERSION_HEADER,
  REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
  remoteHttpErrorSchema,
} from "@/shared/remote";
import { remoteImageRefPath, type RemoteImageRefValue } from "./imageRef";
import { localImageCoordinatePath, localImageCoordinateQuery } from "@/shared/localImageRevision";
import { readBoundedResponseBody } from "@/shared/http";
import {
  REMOTE_REQUEST_CANCELLED_STATUS,
  RemoteClientError,
  isAmbiguousRemoteMutationFailure,
  type RemoteClientErrorOptions,
  type RemoteRequestPhase,
} from "./clientErrors";
import { parseJsonResponse, parseResponse } from "./clientParse";
import { RemoteClientPinCore, remoteCertificateMismatchError } from "./clientPin";
import {
  DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
  DEFAULT_REMOTE_RESPONSE_MAX_BYTES,
  ETAG_CACHE_MAX_ENTRIES,
  LOCAL_IMAGE_TICKET_CACHE_MAX_ENTRIES,
  LOCAL_IMAGE_TICKET_REUSE_MARGIN_MS,
  LOCAL_IMAGE_TICKET_TTL_MS,
  endpointUrl,
  type RemoteDesktopClientOptions,
  type RemoteFetch,
  type RemoteJsonRefreshState,
  type RemoteJsonRequestInit,
  type RemoteTokenLifecycle,
  type RemoteTokenSnapshot,
} from "./clientTypes";
import {
  DEFAULT_REMOTE_OVERLOAD_MAX_RETRIES,
  classifyRemoteRequestPriority,
  computeOverloadRetryDelayMs,
  defaultRemoteRequestScheduler,
  isRetryableRemoteAdmissionError,
  isTemporaryRemoteReadRefusal,
  originKeyForEndpoint,
  parseRetryAfterMs,
  remoteReadRetryDelayMs,
  type RemoteRequestPriority,
  type RemoteRequestScheduler,
} from "./requestScheduler";
import { z } from "zod";

function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The remote request was cancelled.", "AbortError"),
    );
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("The remote request was cancelled.", "AbortError"),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Mint result of `POST /api/files/image-ticket` (B5b ticket flow). */
const remoteImageTicketResultSchema = z.object({
  ticket: z.string().min(1),
  expiresAt: z.string().min(1),
});

export abstract class RemoteClientTransport extends RemoteClientPinCore {
  protected readonly fetchImpl: RemoteFetch;
  protected readonly requestTimeoutMs: number;
  protected readonly maxResponseBodyBytes: number;
  protected readonly onRequestSuccess: (() => void) | undefined;
  protected readonly onRequestError: ((error: unknown) => void) | undefined;
  private readonly responseEvidenceHeaders: readonly string[] | undefined;
  protected readonly requestScheduler: RemoteRequestScheduler;
  protected readonly requestOrigin: string;
  protected readonly maxOverloadRetries: number;
  protected readonly transportEnforcesCertPin: boolean;
  protected tokenLifecycle: RemoteTokenLifecycle | undefined;
  protected accessToken: string | undefined;

  /**
   * Revalidating GET cache for the large read endpoints (shell snapshot,
   * agent statuses, thread history). The server answers conditional requests
   * with `304` and no body, so a cache hit skips the full payload download —
   * the single largest cold-start and refresh cost on weak links. Bounded to
   * `ETAG_CACHE_MAX_ENTRIES` with insertion-order eviction, and inherently
   * credential-scoped: `accessToken` is fixed per client instance, so the
   * cache dies with the credential that authorized its bodies.
   */
  private readonly etagCache = new Map<
    string,
    { readonly etag: string; readonly parsed: unknown }
  >();

  /** Minted one-time image tickets per absolute path, newest reuse first. */
  private readonly localImageTickets = new Map<
    string,
    { readonly ticket: string; readonly expiresAtMs: number }
  >();
  /** In-flight mints, so concurrent render passes share one request per path. */
  private readonly localImageTicketMints = new Map<string, Promise<void>>();
  /** Latched when the host answers the mint route with 404 (older deploy). */
  private localImageTicketsUnsupported = false;

  constructor(
    endpoint: string,
    accessToken?: string,
    fetchImpl?: RemoteFetch,
    options: RemoteDesktopClientOptions = {},
  ) {
    super(endpoint, {
      ...(options.certFingerprint !== undefined
        ? { certFingerprint: options.certFingerprint }
        : {}),
      ...(options.certFingerprintProbe !== undefined
        ? { certFingerprintProbe: options.certFingerprintProbe }
        : {}),
      ...(options.onCertFingerprintValidated !== undefined
        ? { onCertFingerprintValidated: options.onCertFingerprintValidated }
        : {}),
    });
    this.accessToken = accessToken;
    this.fetchImpl =
      fetchImpl ??
      ((url, init) =>
        fetch(url, {
          ...(init?.method ? { method: init.method } : {}),
          ...(init?.headers ? { headers: init.headers } : {}),
          ...(init?.body !== undefined ? { body: init.body as BodyInit } : {}),
          ...(init?.signal ? { signal: init.signal } : {}),
        }));
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS;
    this.maxResponseBodyBytes = options.maxResponseBodyBytes ?? DEFAULT_REMOTE_RESPONSE_MAX_BYTES;
    this.onRequestSuccess = options.onRequestSuccess;
    this.onRequestError = options.onRequestError;
    this.responseEvidenceHeaders = options.responseEvidenceHeaders;
    this.requestScheduler = options.requestScheduler ?? defaultRemoteRequestScheduler();
    this.requestOrigin = originKeyForEndpoint(endpoint);
    this.maxOverloadRetries = Math.max(
      0,
      Math.floor(options.maxOverloadRetries ?? DEFAULT_REMOTE_OVERLOAD_MAX_RETRIES),
    );
    this.transportEnforcesCertPin = options.transportEnforcesCertPin === true;
    this.tokenLifecycle = options.tokenLifecycle;
  }

  protected async withScheduledRead<T>(
    priority: RemoteRequestPriority,
    callerSignal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<T> {
    callerSignal?.throwIfAborted();
    const controller = new AbortController();
    const signal = controller.signal;
    const expiresAt = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
    const cancel = () => controller.abort(callerSignal?.reason);
    callerSignal?.addEventListener("abort", cancel, { once: true });
    const timer = Number.isFinite(expiresAt)
      ? setTimeout(
          () =>
            controller.abort(
              new RemoteClientError("Remote image request timed out.", 0, "timeout"),
            ),
          timeoutMs,
        )
      : undefined;
    const stopped = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    void stopped.catch(() => undefined);
    try {
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        const lease =
          this.requestScheduler.tryAcquire(this.requestOrigin, priority) ??
          (await this.requestScheduler.acquire(this.requestOrigin, priority, signal));
        let delay: number | undefined;
        try {
          return await Promise.race([run(signal), stopped]);
        } catch (error) {
          signal.throwIfAborted();
          delay = remoteReadRetryDelayMs(error);
          if (attempt !== 0 || delay === undefined || Date.now() + delay >= expiresAt) throw error;
        } finally {
          lease.release();
        }
        await sleepWithAbort(delay, signal);
      }
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", cancel);
    }
  }

  protected async rejectBinaryRead(response: Response, message: string): Promise<never> {
    const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
    let code = "request_failed";
    if (
      [429, 502, 503, 504].includes(response.status) &&
      response.headers.get("content-type")?.toLowerCase().startsWith("application/json")
    ) {
      // Only the small error envelope is relevant to a binary read's retry decision.
      const body = await readBoundedResponseBody(
        response,
        Math.min(this.maxResponseBodyBytes, 16 * 1024),
      );
      const failure = remoteHttpErrorSchema.safeParse(
        parseJsonResponse(new TextDecoder().decode(body), response),
      );
      if (failure.success) code = failure.data.error.code;
    } else {
      await response.body?.cancel().catch(() => undefined);
    }
    const error = new RemoteClientError(
      message,
      response.status,
      code,
      retryAfterMs === undefined ? undefined : { retryAfterMs },
    );
    if (
      (response.status === 429 || response.status === 503) &&
      isTemporaryRemoteReadRefusal(error)
    ) {
      this.requestScheduler.noteOverload(this.requestOrigin, retryAfterMs);
    }
    throw error;
  }

  /**
   * Attaches (or replaces) the caller-owned refresh lifecycle after
   * construction — for callers that build clients through an injected
   * factory and can only bind persistence once the server record is known.
   */
  setTokenLifecycle(lifecycle: RemoteTokenLifecycle | undefined): void {
    this.tokenLifecycle = lifecycle;
  }

  protected abstract refreshTokens(): Promise<RemoteTokenSnapshot | null>;

  /**
   * Absolute URL of the authenticated image endpoint used for poracode-local
   * sources. <img> tags can't send Authorization headers, so the URL carries
   * the one-time `lc_img_` ticket minted from `POST /api/files/image-ticket`.
   * Gate 6 item 4.6 (S6): the former `access_token` query-param fallback is
   * GONE — a long-lived bearer in the URL leaks into proxy/relay access logs,
   * and no URL in this client carries a bearer token anymore. Minting is
   * asynchronous while every render-path consumer of this method is
   * synchronous, so the FIRST resolution of a path returns "" (callers fall
   * back to the original, unrenderable-in-a-browser URL) and the ticketed URL
   * is served from cache on the next resolution. A 404 from the mint (older
   * host without the route) latches off ticket use for this client instance.
   */
  localImageUrl(absolutePath: string): string {
    if (!this.accessToken) return "";
    const url = endpointUrl(this.endpoint, "/api/files/image");
    url.search = localImageCoordinateQuery(absolutePath).toString();
    // Tickets are single-use, so each revision of a path needs its own.
    const cached = this.localImageTickets.get(absolutePath);
    if (cached && cached.expiresAtMs > Date.now() + LOCAL_IMAGE_TICKET_REUSE_MARGIN_MS) {
      url.searchParams.set("ticket", cached.ticket);
      return url.toString();
    }
    this.queueImageTicketMint(absolutePath, localImageCoordinatePath(absolutePath));
    return "";
  }

  /**
   * Fetch image bytes for a browser-owned blob cache. Unlike an `<img>` tag,
   * this fetch can carry the Authorization header, so with an access token it
   * goes straight to the image endpoint (which accepts Bearer as primary) in
   * one request — the same shape the environment client's image fetch uses.
   * The per-request ticket mint it replaces cost a second sequential round
   * trip per image, which under host load multiplied into seconds of blank
   * image slots. Without a token (a transport whose fetch injects auth
   * itself) the ticket flow remains as the fallback.
   */
  async fetchTicketedImageBytes(
    requestPath: string,
    signal: AbortSignal,
  ): Promise<{ bytes: Uint8Array; contentType: string }> {
    const url = endpointUrl(this.endpoint, requestPath);
    const path = url.searchParams.get("path");
    if (!path) throw new RemoteClientError("An image path is required.", 400, "invalid_path");
    this.syncAccessToken();
    if (this.accessToken) return this.fetchImageBytesWithBearer(url, signal, false);
    const result = parseResponse(
      remoteImageTicketResultSchema,
      await this.requestJson("/api/files/image-ticket", {
        method: "POST",
        body: { path },
        signal,
      }),
      "image ticket",
    );
    if (signal.aborted) {
      throw new RemoteClientError(
        "Image request was cancelled.",
        REMOTE_REQUEST_CANCELLED_STATUS,
        "cancelled",
      );
    }
    url.searchParams.set("ticket", result.ticket);
    return this.withScheduledRead("background", signal, async (readSignal) => {
      const response = await this.fetchImpl(url, {
        method: "GET",
        signal: readSignal,
        certFingerprint: this.pinnedCertFingerprint ?? null,
      });
      if (!response.ok) return this.rejectBinaryRead(response, "Image request failed.");
      return {
        bytes: await readBoundedResponseBody(response, this.maxResponseBodyBytes),
        contentType: response.headers.get("content-type") ?? "application/octet-stream",
      };
    });
  }

  /** One authorized image GET; a 401 refreshes the access token once, like `requestJson`. */
  private async fetchImageBytesWithBearer(
    url: URL,
    signal: AbortSignal,
    retried: boolean,
  ): Promise<{ bytes: Uint8Array; contentType: string }> {
    // Same pre-credential pin refusal as `requestJson`: never send the Bearer
    // token to a host whose certificate no longer matches the pin.
    if (this.pinnedCertFingerprint && this.certFingerprintProbe && !this.transportEnforcesCertPin) {
      const actual = await this.probeCertFingerprint();
      if (actual && actual.toLowerCase() !== this.pinnedCertFingerprint) {
        throw remoteCertificateMismatchError();
      }
    }
    if (signal.aborted) {
      throw new RemoteClientError(
        "Image request was cancelled.",
        REMOTE_REQUEST_CANCELLED_STATUS,
        "cancelled",
      );
    }
    this.syncAccessToken();
    const usedToken = this.accessToken;
    const outcome = await this.withScheduledRead("background", signal, async (readSignal) => {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          ...(usedToken ? { authorization: `Bearer ${usedToken}` } : {}),
          [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
        },
        signal: readSignal,
        certFingerprint: this.pinnedCertFingerprint ?? null,
      });
      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        return { kind: "unauthorized" as const };
      }
      if (!response.ok) return this.rejectBinaryRead(response, "Image request failed.");
      return {
        kind: "ok" as const,
        value: {
          bytes: await readBoundedResponseBody(response, this.maxResponseBodyBytes),
          contentType: response.headers.get("content-type") ?? "application/octet-stream",
        },
      };
    });
    if (outcome.kind === "ok") return outcome.value;
    let imageRefreshFailure: unknown = null;
    if (!retried && this.tokenLifecycle?.refreshToken()) {
      // The retry recursion must stay OUTSIDE the catch: its own 401 is the
      // request's final 401 (that frame fires the hook with null), never a
      // refresh failure to classify.
      let repaired = false;
      try {
        // Another request or a sibling client may have rotated the token while
        // this one was in flight; renew only when the rejected bearer is current.
        this.syncAccessToken();
        repaired =
          (this.accessToken !== undefined && this.accessToken !== usedToken) ||
          Boolean(await this.refreshTokens());
      } catch (refreshError) {
        // Surface the original 401 below, never a grant-endpoint failure.
        imageRefreshFailure = refreshError;
      }
      if (repaired) {
        return this.fetchImageBytesWithBearer(url, signal, true);
      }
    }
    // Same contract as `requestJson`: every final 401 notifies the custody —
    // with the refresh failure when one was attempted, null otherwise.
    this.tokenLifecycle?.onUnauthorized?.(imageRefreshFailure);
    throw new RemoteClientError("Image request failed.", 401, "request_failed");
  }

  /**
   * One shared mint: `key` dedupes concurrent resolutions, `pathValue` is the
   * exact server-side path the ticket is bound to (the filesystem path for
   * {@link localImageUrl}, the JSON reference path for {@link imageRefUrl}).
   */
  private queueImageTicketMint(key: string, pathValue: string): void {
    if (this.localImageTicketsUnsupported) return;
    // Deduped per key: markdown and gallery rendering can resolve the same
    // image several times while one mint is in flight.
    let mint = this.localImageTicketMints.get(key);
    if (!mint) {
      mint = this.mintImageTicket(key, pathValue);
      this.localImageTicketMints.set(key, mint);
      void mint.finally(() => {
        this.localImageTicketMints.delete(key);
      });
    }
  }

  private async mintImageTicket(key: string, pathValue: string): Promise<void> {
    try {
      const result = parseResponse(
        remoteImageTicketResultSchema,
        await this.requestJson("/api/files/image-ticket", {
          method: "POST",
          body: { path: pathValue },
        }),
        "image ticket",
      );
      while (this.localImageTickets.size >= LOCAL_IMAGE_TICKET_CACHE_MAX_ENTRIES) {
        const oldest = this.localImageTickets.keys().next().value;
        if (oldest === undefined) break;
        this.localImageTickets.delete(oldest);
      }
      this.localImageTickets.set(key, {
        ticket: result.ticket,
        expiresAtMs: Date.now() + LOCAL_IMAGE_TICKET_TTL_MS,
      });
    } catch (error) {
      if (error instanceof RemoteClientError && error.status === 404) {
        // Older host without the ticket route: stop re-requesting the route
        // for this client's lifetime. There is no credential left that an
        // <img> tag could legally carry on such a host.
        this.localImageTicketsUnsupported = true;
      }
    }
  }

  /**
   * Absolute URL for a host-minted image reference. Like {@link localImageUrl}
   * the URL authenticates with a one-time ticket minted for the exact JSON
   * reference path — never a bearer token — because <img> tags can't send an
   * Authorization header; and unlike a filesystem path, the location is
   * addressed inside the host's own stored payload, so nothing the agent
   * wrote can influence what gets served. Returns "" without a token or while
   * the mint is in flight.
   */
  imageRefUrl(ref: RemoteImageRefValue): string {
    if (!this.accessToken) return "";
    const pathValue = JSON.stringify(ref.path);
    const mintKey = `${ref.threadId}/${ref.itemId}/${pathValue}`;
    const url = endpointUrl(this.endpoint, remoteImageRefPath(ref));
    const cached = this.localImageTickets.get(mintKey);
    if (cached && cached.expiresAtMs > Date.now() + LOCAL_IMAGE_TICKET_REUSE_MARGIN_MS) {
      url.searchParams.set("ticket", cached.ticket);
      return url.toString();
    }
    this.queueImageTicketMint(mintKey, pathValue);
    return "";
  }

  /** Adopt another client's rotation without minting another token pair. */
  protected syncAccessToken(): boolean {
    if (!this.tokenLifecycle?.accessToken) return false;
    const current = this.tokenLifecycle.accessToken();
    if (current === this.accessToken) return false;
    this.accessToken = current;
    return true;
  }

  protected async requestJson(
    path: string,
    init: RemoteJsonRequestInit = {},
    // Internal refresh-loop state: the token-refresh call never refreshes
    // (that would loop), and a post-refresh retry never retries again.
    refreshState: RemoteJsonRefreshState = {},
  ): Promise<unknown> {
    // Gate 6 item 4.2: with a pinned fingerprint and a TLS-observable
    // transport, refuse BEFORE credentials leave the client.
    if (this.pinnedCertFingerprint && this.certFingerprintProbe && !this.transportEnforcesCertPin) {
      const actual = await this.probeCertFingerprint();
      if (actual && actual.toLowerCase() !== this.pinnedCertFingerprint) {
        throw remoteCertificateMismatchError();
      }
    }

    const method = init.method ?? "GET";
    const priority = init.priority ?? classifyRemoteRequestPriority(method, path, init.body);
    const effectiveTimeoutMs = init.timeoutMs ?? this.requestTimeoutMs;
    const deadlineAt = Date.now() + effectiveTimeoutMs;
    const controller = new AbortController();
    const externalSignal = init.signal;
    // A signal already aborted before dispatch is a presend refusal: the
    // caller cancelled locally, so a mutation behind it never reached the host.
    const preAborted = externalSignal?.aborted === true;
    let externalAbortRequested = preAborted;
    const abortFromExternal = () => {
      externalAbortRequested = true;
      controller.abort(externalSignal?.reason);
    };
    if (externalSignal) {
      if (preAborted) abortFromExternal();
      else externalSignal.addEventListener("abort", abortFromExternal, { once: true });
    }
    // A caller-cancelled request never reaches the transport; keep the refusal
    // in the presend phase and out of the connection-health signal.
    if (preAborted) {
      throw this.attachRequestFailureEvidence(
        new RemoteClientError(
          "Remote request was cancelled.",
          REMOTE_REQUEST_CANCELLED_STATUS,
          "cancelled",
          { ...(externalSignal?.reason !== undefined ? { cause: externalSignal.reason } : {}) },
        ),
        false,
        init.mutation === true,
      );
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timeoutError = new RemoteClientError(
      `Remote request timed out after ${effectiveTimeoutMs}ms.`,
      0,
      "timeout",
    );
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        controller.abort();
        reject(timeoutError);
      }, effectiveTimeoutMs);
    });
    timeoutPromise.catch(() => undefined);
    // Phase evidence: anything that can fail before the fetch is handed the
    // request (URL derivation, body serialization) is a presend failure and
    // can never be ambiguous for a mutation.
    let dispatched = false;

    try {
      const url = endpointUrl(this.endpoint, path);
      const requestBody =
        init.body !== undefined
          ? JSON.stringify(init.body)
          : init.rawBody !== undefined
            ? init.rawBody
            : undefined;
      let canReplayRead = !init.mutation && (method === "GET" || init.retryableRead === true);
      let overloadAttempt = 0;
      for (;;) {
        dispatched = false;
        let retryAfterMs: number | undefined;
        let attemptOutcome:
          | { readonly kind: "ok"; readonly value: unknown }
          | {
              readonly kind: "unauthorized";
              readonly authorizationHeader: string | undefined;
              readonly parsed: unknown;
              readonly response: Response;
            };

        try {
          const lease =
            this.requestScheduler.tryAcquire(this.requestOrigin, priority) ??
            (await Promise.race([
              this.requestScheduler.acquire(this.requestOrigin, priority, controller.signal),
              timeoutPromise,
            ]));
          try {
            this.syncAccessToken();
            const headers: Record<string, string> = { ...init.headers };
            if (init.body !== undefined) {
              headers["content-type"] = "application/json";
            }
            if (this.accessToken) {
              headers.authorization = `Bearer ${this.accessToken}`;
              // Fence 1 (remote 13): the current TS producer declares the writer
              // generation on every authenticated request — including the
              // post-refresh retry, which rebuilds headers through this same block.
              // The compiled constant is the only source: a caller-supplied stale
              // value is replaced here (this producer is the only thing that may
              // upgrade it), and the transport-level `mutation` hint is never
              // consulted — the host classifies by route/procedure scope, not client
              // intent. Auth-free calls (pairing/refresh exchange before a token
              // exists) carry no header, mirroring the host's auth-free exemptions.
              headers[REMOTE_PROTOCOL_VERSION_HEADER] = REMOTE_PROTOCOL_VERSION_HEADER_VALUE;
            }
            const cached = method === "GET" ? this.etagCache.get(path) : undefined;
            if (cached) {
              headers["if-none-match"] = cached.etag;
            }
            dispatched = true;
            const response = await Promise.race([
              this.fetchImpl(url, {
                method: init.method ?? "GET",
                headers,
                signal: controller.signal,
                certFingerprint: this.pinnedCertFingerprint ?? null,
                ...(requestBody !== undefined ? { body: requestBody } : {}),
              }),
              timeoutPromise,
            ]);
            // The large read endpoints send a revalidating `ETag`. Browser clients
            // (PWA, Electron renderer) resolve `304` against their own HTTP cache and
            // surface it as a `200` with the stored body, so this is unreachable
            // there. A non-browser `fetchImpl` — or an intermediary that revalidates
            // on its own — could still surface a bare `304`, whose empty body would
            // otherwise parse to `{}` and fail schema validation with a confusing
            // error. Fail loudly instead.
            if (response.status === 304) {
              // Conditional GET revalidated clean: the cached body is the answer.
              // Without a cache entry this is a protocol error (a bare 304 carries
              // no body and would parse to `{}`), so fail loudly.
              if (!cached) {
                throw new RemoteClientError(
                  "Remote request returned 304 without a cached body.",
                  304,
                  "not_modified",
                );
              }
              this.onRequestSuccess?.();
              attemptOutcome = { kind: "ok", value: cached.parsed };
            } else {
              const body = await Promise.race([
                readBoundedResponseBody(response, this.maxResponseBodyBytes),
                timeoutPromise,
              ]);
              const text = new TextDecoder().decode(body);
              const parsed = parseJsonResponse(text, response);
              if (!response.ok) {
                if (response.status === 401) {
                  attemptOutcome = {
                    kind: "unauthorized",
                    authorizationHeader: headers.authorization,
                    parsed,
                    response,
                  };
                } else {
                  retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
                  const error = remoteHttpErrorSchema.safeParse(parsed);
                  throw new RemoteClientError(
                    error.success ? error.data.error.message : "Remote request failed.",
                    response.status,
                    error.success ? error.data.error.code : "request_failed",
                    {
                      ...this.responseEvidenceFor(response),
                      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
                    },
                  );
                }
              } else {
                if (method === "GET") {
                  const etag = response.headers.get("etag");
                  if (etag) {
                    this.etagCache.delete(path);
                    this.etagCache.set(path, { etag, parsed });
                    while (this.etagCache.size > ETAG_CACHE_MAX_ENTRIES) {
                      const oldest = this.etagCache.keys().next().value;
                      if (oldest === undefined) break;
                      this.etagCache.delete(oldest);
                    }
                  }
                }
                this.onRequestSuccess?.();
                attemptOutcome = { kind: "ok", value: parsed };
              }
            }
          } finally {
            lease.release();
          }
        } catch (attemptError) {
          let delayMs: number | undefined;
          if (isRetryableRemoteAdmissionError(attemptError)) {
            delayMs = computeOverloadRetryDelayMs(overloadAttempt, retryAfterMs);
            this.requestScheduler.noteOverload(this.requestOrigin, delayMs);
            if (overloadAttempt >= this.maxOverloadRetries) throw attemptError;
            overloadAttempt++;
          } else if (canReplayRead) {
            delayMs = remoteReadRetryDelayMs(attemptError);
            canReplayRead = false;
          }
          if (
            delayMs === undefined ||
            controller.signal.aborted ||
            Date.now() + delayMs >= deadlineAt
          )
            throw attemptError;
          dispatched = false;
          await Promise.race([sleepWithAbort(delayMs, controller.signal), timeoutPromise]);
          continue;
        }

        if (attemptOutcome.kind === "ok") {
          return attemptOutcome.value;
        }

        // Gate 6 item 4.6 (S6): a 401 from an expired 24-hour access token
        // transparently refreshes once and retries the request. Any refresh
        // failure surfaces the ORIGINAL authorization error, so callers keep
        // seeing a clean 401 instead of a grant-endpoint failure.
        let refreshFailure: unknown = null;
        if (
          !refreshState.isTokenRefresh &&
          !refreshState.isRefreshRetry &&
          this.tokenLifecycle?.refreshToken()
        ) {
          // The retry recursion must stay OUTSIDE the catch: a 401 from the
          // retried request is the request's own final 401 (that frame fires
          // the hook with null), never a refresh failure to classify.
          let repaired = false;
          try {
            // Another request or a sibling client may have rotated while this
            // old-token response was in flight; renew only when the rejected
            // bearer is still the current one.
            this.syncAccessToken();
            const alreadyRotated =
              this.accessToken !== undefined &&
              attemptOutcome.authorizationHeader !== `Bearer ${this.accessToken}`;
            repaired = alreadyRotated || Boolean(await this.refreshTokens());
          } catch (refreshError) {
            // Surface the original 401 below, never a grant-endpoint failure.
            refreshFailure = refreshError;
          }
          if (repaired) {
            return await this.requestJson(path, init, { isRefreshRetry: true });
          }
        }
        if (!refreshState.isTokenRefresh) {
          // The refresh path is exhausted: the caller-owned custody learns the
          // 401 is final (with the refresh failure, when one threw) so it can
          // re-prove the credential.
          this.tokenLifecycle?.onUnauthorized?.(refreshFailure);
        }
        const error = remoteHttpErrorSchema.safeParse(attemptOutcome.parsed);
        throw new RemoteClientError(
          error.success ? error.data.error.message : "Remote request failed.",
          attemptOutcome.response.status,
          error.success ? error.data.error.code : "request_failed",
          this.responseEvidenceFor(attemptOutcome.response),
        );
      }
    } catch (error) {
      const cancelled = externalAbortRequested;
      const abortedLocally = !cancelled && controller.signal.aborted && error !== timeoutError;
      const normalized = cancelled
        ? new RemoteClientError(
            "Remote request was cancelled.",
            REMOTE_REQUEST_CANCELLED_STATUS,
            "cancelled",
            { ...(error !== undefined ? { cause: error } : {}) },
          )
        : abortedLocally
          ? new RemoteClientError(
              `Remote request timed out after ${effectiveTimeoutMs}ms.`,
              0,
              "timeout",
              { cause: error },
            )
          : error;
      const requestError = this.attachRequestFailureEvidence(
        normalized,
        dispatched && !preAborted,
        init.mutation === true,
      );
      this.onRequestError?.(requestError);
      throw requestError;
    } finally {
      if (timeout) clearTimeout(timeout);
      externalSignal?.removeEventListener("abort", abortFromExternal);
    }
  }

  /**
   * Captures only the allowlisted response headers off a definite HTTP error
   * response. Keys are lowercased; an absent header is simply not recorded, so
   * the caller sees exactly what the server sent.
   */
  private responseEvidenceFor(response: Response): RemoteClientErrorOptions {
    const allowed = this.responseEvidenceHeaders;
    if (!allowed || allowed.length === 0) return {};
    const evidence: Record<string, string> = {};
    for (const name of allowed) {
      const value = response.headers.get(name);
      if (value !== null) evidence[name.toLowerCase()] = value;
    }
    return Object.keys(evidence).length > 0 ? { responseEvidence: evidence } : {};
  }

  /**
   * Normalizes any transport failure into a {@link RemoteClientError} carrying
   * {@link RemoteRequestPhase} evidence and, for a declared mutation, the
   * composed may-have-committed verdict. An already-classified error (a pin
   * refusal, a native transport wrapper) keeps its own verdict; a raw
   * transport drop or decoding failure becomes a status-0 `network` error
   * whose cause is the original failure.
   */
  private attachRequestFailureEvidence(
    error: unknown,
    dispatched: boolean,
    mutation: boolean,
  ): RemoteClientError {
    const requestPhase: RemoteRequestPhase = dispatched ? "dispatched" : "presend";
    if (error instanceof RemoteClientError) {
      if (error.requestPhase !== undefined || error.requestMayHaveCommitted !== undefined) {
        return error;
      }
      return new RemoteClientError(error.message, error.status, error.code, {
        ...(error.cause !== undefined ? { cause: error.cause } : {}),
        ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
        requestPhase,
        // The composed verdict is the shared mutation rule, not a local copy:
        // a dispatched `cancelled` (caller abort mid-flight) may already have
        // committed, while a presend refusal is definite even at status 502.
        requestMayHaveCommitted:
          mutation &&
          dispatched &&
          isAmbiguousRemoteMutationFailure(error.status, error.code, requestPhase),
        // Evidence is not a verdict: carry what the response actually said.
        ...(error.responseEvidence !== undefined
          ? { responseEvidence: error.responseEvidence }
          : {}),
      });
    }
    return new RemoteClientError(
      error instanceof Error ? error.message : "Remote request failed.",
      0,
      "network",
      {
        ...(error !== undefined ? { cause: error } : {}),
        requestPhase,
        requestMayHaveCommitted: mutation && dispatched,
      },
    );
  }
}
