import type {
  ProjectLocation,
  PromptSegment,
  StartThreadPayload,
  TerminalSize,
  ThreadConfig,
  ThreadPresentationMode,
} from "@/shared/contracts";
import type { LaunchRepositories } from "@/shared/contracts/repositories";
import type { RemoteClientMetadata } from "@/shared/remote";
import type { RemoteRequestPriority, RemoteRequestScheduler } from "./requestScheduler";

export interface ThreadHistoryOptions {
  readonly targetTimelineEntryCount?: number;
  /**
   * WS3 #2: skip the inlined `terminalScrollback` — cursor-sync clients
   * render the terminal from the watch baseline instead, so inlining the
   * tail transfers the same bytes twice.
   */
  readonly omitScrollback?: boolean;
  /**
   * B1: declare `notices=v1` on this transcript read. Off by default; only a
   * client that actually renders the durable history-incomplete notice may
   * turn it on. Without it, a thread with an acknowledged notice is refused
   * (`runtime_history_notice_unsupported`) instead of served.
   */
  readonly noticesCapable?: boolean;
  /**
   * Caller-owned cancellation for a bounded recovery read. Aborting makes the
   * request fail with a `cancelled` error (never a transport failure), so a
   * local deadline cannot paint the host offline.
   */
  readonly signal?: AbortSignal;
}

interface StartRemoteThreadCommon {
  readonly threadId?: StartThreadPayload["threadId"] | undefined;
  readonly agentKind: StartThreadPayload["agentKind"];
  readonly agentInstanceId?: StartThreadPayload["agentInstanceId"] | undefined;
  readonly config: ThreadConfig;
  readonly prompt: string;
  readonly segments?: readonly PromptSegment[] | undefined;
  readonly presentationMode?: ThreadPresentationMode | undefined;
  readonly userMessageItemId?: StartThreadPayload["userMessageItemId"] | undefined;
  /** The prompt was sent on the user's behalf; an older host ignores it. */
  readonly automaticPrompt?: StartThreadPayload["automaticPrompt"] | undefined;
  readonly previousTurnModel?: StartThreadPayload["previousTurnModel"] | undefined;
  readonly modelSwitchItemId?: StartThreadPayload["modelSwitchItemId"] | undefined;
  readonly providerSwitch?: StartThreadPayload["providerSwitch"] | undefined;
  /** Per-turn client context for the initial prompt; an older host strips it. */
  readonly clientContext?: StartThreadPayload["clientContext"] | undefined;
}

export interface StartRemoteThreadInput extends StartRemoteThreadCommon {
  readonly questionAnswer?: StartThreadPayload["questionAnswer"] | undefined;
  /** Reopen from host-owned state without replacing another client's live runtime. */
  readonly ensureRunning?: true;
  readonly projectLocation: ProjectLocation;
  readonly initialSize?: TerminalSize | undefined;
  readonly sessionRef?: StartThreadPayload["sessionRef"] | undefined;
}

export interface StartRemoteNewThreadInput extends StartRemoteThreadCommon {
  readonly projectId: string;
  readonly worktreePath?: string | undefined;
  readonly worktreeBranch?: string | undefined;
  readonly isNewWorktree?: boolean | undefined;
  /**
   * The host makes the thread's folder with these repositories. An older host
   * ignores the field, so read the ids from `listProjectRepositories` first.
   */
  readonly repositories?: LaunchRepositories | undefined;
  /** Explicit title (a remote fork inherits its source's). */
  readonly title?: string | undefined;
  readonly groupId?: string | undefined;
  readonly groupName?: string | undefined;
  /**
   * Id of the orchestrator thread that created this thread. Persisted on the
   * durable row only while the host advertises
   * `capabilities.threadLaunchMetadata` v1 (see
   * {@link hostSupportsThreadLaunchMetadata}); an older host strips the field
   * and answers success.
   */
  readonly parentThreadId?: string | undefined;
  /** Pull request the new thread is associated with; same capability gate. */
  readonly prNumber?: number | undefined;
  /**
   * Workspace the thread belongs to (Home threads). Same capability gate as
   * {@link parentThreadId}: the host persists it on the row; without the
   * advertised capability a caller that needs the assignment must instead use
   * the narrow `set-workspace` thread command on a host that advertises
   * `catalogMutations`.
   */
  readonly workspaceId?: string | undefined;
  /** Exact initial PTY geometry; defaults to the host launch size when absent. */
  readonly initialSize?: TerminalSize | undefined;
}

/**
 * Options for {@link RemoteClientThreadsApi.startNewThread}.
 */
export interface StartRemoteNewThreadOptions {
  /**
   * Explicit idempotency key for the launch operation. Supply it together with
   * an explicit `threadId` to retain ONE launch operation across a retry: the
   * host binds the receipt to this principal, the route and the exact body, so
   * a retry with the same id replays the recorded outcome instead of launching
   * a second runtime, and an interrupted attempt stays `uncertain` (a typed
   * 409) rather than being blindly repeated. Mint a fresh id for a genuinely
   * new action. Omitted callers keep the historical per-thread default.
   */
  readonly commandId?: string | undefined;
}

/**
 * Minimal fetch shape the client needs. The PWA passes the browser `fetch`
 * (its origin — a native webview or the hosted app — is in the server's CORS
 * allowlist). The desktop renderer's origin is NOT, so it injects a transport
 * that performs the request in the Electron main process (no CORS). Returning a
 * real {@link Response} keeps `requestJson` unchanged.
 */
export type RemoteFetch = (
  url: string | URL,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Uint8Array;
    signal?: AbortSignal;
    /** Exact TLS leaf digest; native transports bind it to the actual connection. */
    certFingerprint?: string | null;
  },
) => Promise<Response>;

export interface RemoteDesktopClientOptions {
  readonly requestTimeoutMs?: number;
  readonly maxResponseBodyBytes?: number;
  readonly onRequestSuccess?: () => void;
  readonly onRequestError?: (error: unknown) => void;
  /**
   * Lowercased response-header allowlist copied onto a definite HTTP error as
   * {@link RemoteClientError.responseEvidence}. Empty/absent means no evidence
   * is captured — the default, so no existing client changes behavior. The
   * environment client allows exactly the parent-origin auth marker so a
   * residual 401 can be attributed without a probe request.
   */
  readonly responseEvidenceHeaders?: readonly string[];
  /**
   * Gate 6 item 4.6 (S6): refresh-token plumbing. When present, a 401 from an
   * expired 24-hour access token transparently refreshes (once) and retries
   * the request; rotated tokens are handed back for persistence. Absent — the
   * historical shape — the client simply fails authorization like before.
   */
  readonly tokenLifecycle?: RemoteTokenLifecycle;
  /**
   * Gate 6 item 4.2 (TLS): the pinned leaf-certificate fingerprint (lowercase
   * hex). When set together with `certFingerprintProbe`, every request
   * refuses (before sending credentials) when the probed server certificate
   * does not match. The pin is typically adopted at first pairing from the
   * QR's `#fp=…` fragment (see {@link exchangePairingCredential}) and
   * persisted beside the server record.
   */
  readonly certFingerprint?: string | null;
  /**
   * Transport hook that observes the server's actual TLS certificate
   * fingerprint (`sha256` over DER, lowercase hex). Only transports that can
   * legitimately see the TLS layer (a Node/main-process fetch, tests) supply
   * it; plain browser fetches rely on the platform chain validation and leave
   * this unset.
   */
  readonly certFingerprintProbe?: RemoteCertFingerprintProbe;
  /** Notified once when a first-pair probe validated the server certificate
   * and the fingerprint was adopted as this client's pin. */
  readonly onCertFingerprintValidated?: (fingerprint: string) => void;
  /** Per-origin concurrency scheduler; defaults to the shared process scheduler. */
  readonly requestScheduler?: RemoteRequestScheduler;
  /** Bounded retry budget for definite uncommitted admission refusals (429/503). */
  readonly maxOverloadRetries?: number;
  /**
   * True when the underlying `fetchImpl` binds `certFingerprint` directly onto
   * the actual TLS socket before transmitting bytes (e.g. Electron's off-main
   * `pinnedHttpsFetch`), avoiding a separate pre-request TLS probe handshake.
   */
  readonly transportEnforcesCertPin?: boolean;
}

/** Tokens of one session after a (re)issue; persisted by the caller. */
export interface RemoteTokenSnapshot {
  readonly accessToken: string;
  /** Absolute expiry of the new access token, when the host reported it. */
  readonly accessTokenExpiresAt?: string | undefined;
  readonly refreshToken?: string | undefined;
  readonly refreshTokenExpiresAt?: string | undefined;
}

/** The caller-owned refresh-token store behind {@link RemoteDesktopClientOptions.tokenLifecycle}. */
export interface RemoteTokenLifecycle {
  /** Current caller-owned bearer, shared by clients of this pairing. Optional
   * for existing lifecycle implementations; no persisted or wire shape changes. */
  accessToken?(): string | undefined;
  /** The persisted refresh token for this server record, if any. */
  refreshToken(): string | undefined;
  /** Called after every successful refresh with the NEW token pair. A returned
   * promise is awaited inside the exclusive section, so durable persistence
   * finishes before another caller reads the store. */
  onTokensRefreshed(tokens: RemoteTokenSnapshot): void | Promise<void>;
  /** Serializes the read-refresh-persist sequence across processes sharing one
   * token store (a rotated refresh token consumed twice revokes the session
   * family server-side). The section may adopt a rotation committed elsewhere
   * before `run` starts. Absent = today's behavior: in-process dedupe only. */
  runExclusive?<T>(run: () => Promise<T>): Promise<T>;
  /** Notified when a request ended 401 with the refresh path exhausted. The
   * argument is the REFRESH failure when the refresh attempt itself threw (a
   * refused grant is a 401/403 `RemoteClientError`; transport-class failures
   * such as 429/network are retryable and must not be treated as a dead
   * grant), or null when the 401 is final without a refresh failure to
   * report: no grant existed, the grant vanished mid-refresh, or a refresh
   * SUCCEEDED yet the retried request still 401'd. Custody treats null as
   * "not proven dead" and keeps the grant — the caller-owned custody decides
   * what a dead grant means (e.g. the managed loopback intake re-proves its
   * leg instead of leaving the UI surfacing host 401s forever). Never called
   * for the token-refresh request itself. */
  onUnauthorized?(error: unknown): void;
}

export type RemoteCertFingerprintProbe = (url: URL) => Promise<string | null>;

export const DEFAULT_REMOTE_REQUEST_TIMEOUT_MS = 60_000;
export const DEFAULT_REMOTE_RESPONSE_MAX_BYTES = 64 * 1024 * 1024;
/** Bounded revalidating-GET cache: shell snapshot, agent statuses, and one
 * thread history per open thread fit far below this; eviction is oldest-first. */
export const ETAG_CACHE_MAX_ENTRIES = 32;

/**
 * Image-ticket cache for {@link RemoteDesktopClient.localImageUrl}. The TTL
 * mirrors the host's mint window (`ImageTicketStore`, 30 s); a cached URL is
 * reused only while more than the reuse margin remains so an `<img>` load
 * starts with real validity left. The bound mirrors the host's live-ticket
 * cap in spirit; eviction is oldest-first.
 */
export const LOCAL_IMAGE_TICKET_TTL_MS = 30_000;
export const LOCAL_IMAGE_TICKET_REUSE_MARGIN_MS = 5_000;
export const LOCAL_IMAGE_TICKET_CACHE_MAX_ENTRIES = 64;

/**
 * Long-running server operations (clone, worktree creation, push, PR creation,
 * commit, sync, merge) can exceed the 60s default while succeeding server-side; a
 * short deadline reports a false failure while the op keeps running. These get
 * a generous deadline instead.
 */
export const LONG_REMOTE_REQUEST_TIMEOUT_MS = 5 * 60_000;

/** Native session restoration can take several minutes before accepting input. */
export const THREAD_START_REMOTE_REQUEST_TIMEOUT_MS = 10 * 60_000;

/** Worktree requests can wait behind another repository mutation before checkout. */
export const WORKTREE_ADD_REMOTE_REQUEST_TIMEOUT_MS = 11 * 60_000;

/** The host allows ten minutes each for the checkout and its submodules. */
export const CLONE_REMOTE_REQUEST_TIMEOUT_MS = 21 * 60_000;

/** A first connection downloads and installs the server on the SSH machine. */
export const ENVIRONMENT_CONNECT_REMOTE_REQUEST_TIMEOUT_MS = 10 * 60_000;

export function defaultClientMetadata(): RemoteClientMetadata {
  const userAgent = globalThis.navigator?.userAgent;
  const isMobile = userAgent ? /\bMobile\b/i.test(userAgent) : false;
  return {
    label: isMobile ? "Poracode mobile web" : "Poracode web app",
    deviceType: isMobile ? "mobile" : "browser",
    ...(userAgent ? { os: userAgent } : {}),
  };
}

export function endpointUrl(endpoint: string, path: string): URL {
  const base = new URL(endpoint);
  base.search = "";
  base.hash = "";
  if (!base.pathname.endsWith("/")) {
    base.pathname = `${base.pathname}/`;
  }
  return new URL(path.replace(/^\/+/, ""), base);
}

export type RemoteJsonRequestInit = {
  readonly method?: "GET" | "POST" | "DELETE";
  /** A read-only POST whose entire response can be requested again after a transport interruption. */
  readonly retryableRead?: boolean;
  readonly body?: unknown;
  readonly rawBody?: Uint8Array;
  readonly headers?: Readonly<Record<string, string>>;
  /** Per-call deadline override; defaults to the client's requestTimeoutMs.
   * Long-running ops (clone, push, PR creation) pass a larger value. */
  readonly timeoutMs?: number;
  /**
   * Declares that this request can produce an external effect. Only a
   * dispatched failure of a declared mutation can be classified
   * may-have-committed; reads never opt in, so a read timeout or 5xx can never
   * be mistaken for an unresolved mutation.
   */
  readonly mutation?: boolean;
  /**
   * Caller-owned cancellation. Aborting rejects the request with a `cancelled`
   * error (status 499, not a transport failure); a signal already aborted
   * before dispatch keeps the refusal in the presend phase.
   */
  readonly signal?: AbortSignal;
  /** Explicit scheduling priority; derived from route/procedure when omitted. */
  readonly priority?: RemoteRequestPriority;
};

export type RemoteJsonRefreshState = {
  readonly isTokenRefresh?: boolean;
  readonly isRefreshRetry?: boolean;
};
