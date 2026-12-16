import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  REMOTE_OPERATOR_SCOPES,
  remoteAccessScopeSchema,
  remoteClientMetadataSchema,
  type RemoteAccessScope,
  type RemoteAccessSessionSummary,
  type RemoteAccessTokenResult,
  type RemoteClientMetadata,
  type RemoteWebSocketTicketResult,
} from "@/shared/remote";

/**
 * How long a one-time pairing credential stays redeemable. The expiry travels to
 * the settings UI as `pairingExpiresAt`, so a shown code can be replaced before
 * it lapses — a code redeemed past its TTL fails as `invalid_pairing_token`,
 * which reads to the user as an unreachable desktop.
 */
const DEFAULT_PAIRING_TTL_MS = 10 * 60 * 1000;
/**
 * The managed renderer's session is memory-only (dies with this host process)
 * and bound to the loopback gate, so its access TTL simply covers the host
 * process's whole uptime: the exchange yields a session with this TTL and no
 * renewal ladder ever engages on that leg.
 */
export const MANAGED_RENDERER_ACCESS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Error surfaced to remote clients as an HTTP status plus a JSON error body. */
export class RemoteHttpError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    /**
     * B3: optional overload hint, surfaced as the HTTP `Retry-After` header on
     * 429/503 responses and in rejected WebSocket upgrades. Additive on the
     * wire (the error body schema is unchanged).
     */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "RemoteHttpError";
  }
}

/** V6 A.7: a previously rotated refresh token was presented again. The
 * caller MUST revoke the session family (and close live sockets) before
 * surfacing the 401 — the store itself leaves the row in place so the
 * server's single revoke path owns WebSocket teardown. */
export class RefreshTokenReuseError extends RemoteHttpError {
  constructor(readonly sessionId: string) {
    super(
      "refresh_token_reused",
      "Refresh token reuse detected; the session family was revoked.",
      401,
    );
    this.name = "RefreshTokenReuseError";
  }
}

interface StoredPairingCredential {
  readonly id: string;
  readonly tokenHash: string;
  readonly scopes: readonly RemoteAccessScope[];
  readonly label: string | undefined;
  readonly expiresAtMs: number;
  /** Sessions from this credential are never written to disk: each belongs to
   * one desktop window, which never reuses it after a reload, so it ends with
   * the host process. */
  readonly ephemeral?: true;
  /** The access TTL its exchange yields, overriding the 24-hour default
   * (see {@link MANAGED_RENDERER_ACCESS_TTL_MS}). In-memory only: pairing
   * credentials never reach the auth file. */
  readonly sessionTtlMs?: number;
}

export const persistedAccessSessionSchema = z.object({
  id: z.string().min(1),
  tokenHash: z.string().min(1),
  scopes: z.array(remoteAccessScopeSchema),
  client: remoteClientMetadataSchema.optional(),
  issuedAtMs: z.number().int().nonnegative(),
  expiresAtMs: z.number().int().nonnegative(),
  // Additive metadata: prior auth files remain valid and credentials are preserved.
  lastConnectedAtMs: z.number().int().nonnegative().optional(),
  refreshTokenHash: z.string().min(1).optional(),
  refreshExpiresAtMs: z.number().int().nonnegative().optional(),
});

export interface IssuedPairingCredential {
  readonly id: string;
  readonly credential: string;
  readonly scopes: readonly RemoteAccessScope[];
  readonly label: string | undefined;
  readonly expiresAt: string;
}

export interface AuthenticatedRemoteSession {
  readonly sessionId: string;
  readonly scopes: readonly RemoteAccessScope[];
  readonly client: RemoteClientMetadata | undefined;
  readonly expiresAtMs: number;
  /** Host-internal: minted from a memory-only managed-renderer credential
   * (see {@link StoredPairingCredential.ephemeral}). Never serialized. */
  readonly ephemeral?: true;
}

export function randomCredential(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString("base64url")}`;
}

export function hashCredential(credential: string): string {
  return createHash("sha256").update(credential).digest("hex");
}

export function toIso(expiresAtMs: number): string {
  return new Date(expiresAtMs).toISOString();
}

/** Live projection of single-use invitations. The CLI asks for a synchronous grant.
 * Only the host holding the invitation can redeem it for a native session. */
export class PairingGrants {
  protected readonly pairingCredentials = new Map<string, StoredPairingCredential>();

  protected pruneGrants() {
    const now = Date.now();
    for (const [hash, grant] of this.pairingCredentials) {
      if (grant.expiresAtMs <= now) this.pairingCredentials.delete(hash);
    }
  }

  issuePairingCredential(input?: {
    readonly scopes?: readonly RemoteAccessScope[];
    readonly label?: string;
    readonly ttlMs?: number;
    readonly ephemeral?: boolean;
    /** The access TTL the credential's exchange yields (in-memory only). */
    readonly sessionTtlMs?: number;
  }): IssuedPairingCredential {
    this.pruneGrants();
    const credential = randomCredential("lc_pair");
    const expiresAtMs = Date.now() + (input?.ttlMs ?? DEFAULT_PAIRING_TTL_MS);
    const id = randomUUID();
    const stored: StoredPairingCredential = {
      id,
      tokenHash: hashCredential(credential),
      // Gate 6 item 4.3 (S2): the pairing credential is the scope ceiling. The
      // default grant is the operator preset (the historical full mutating
      // set); a host deliberately issuing a read-only device passes the
      // viewer preset (see REMOTE_ACCESS_SCOPE_PRESETS) and the exchange can
      // never widen beyond what the credential carries.
      scopes: input?.scopes ?? REMOTE_OPERATOR_SCOPES,
      label: input?.label,
      expiresAtMs,
      ...(input?.ephemeral ? { ephemeral: true as const } : {}),
      ...(input?.sessionTtlMs !== undefined ? { sessionTtlMs: input.sessionTtlMs } : {}),
    };
    this.pairingCredentials.set(stored.tokenHash, stored);
    return {
      id,
      credential,
      scopes: stored.scopes,
      label: stored.label,
      expiresAt: toIso(expiresAtMs),
    };
  }

  revokePairingCredential(credential: string): boolean {
    return this.pairingCredentials.delete(hashCredential(credential));
  }

  listPairingCredentials() {
    this.pruneGrants();
    return [...this.pairingCredentials.values()].map((entry) => ({
      id: entry.id,
      scopes: [...entry.scopes],
      ...(entry.label ? { label: entry.label } : {}),
      expiresAt: toIso(entry.expiresAtMs),
    }));
  }

  revokePairingCredentialById(id: string): boolean {
    for (const [hash, entry] of this.pairingCredentials) {
      if (entry.id === id) return this.pairingCredentials.delete(hash);
    }
    return false;
  }
}

export function parseBearerAuthorizationHeader(value: string | undefined): string | null {
  const match = /^bearer\s+(.+)$/i.exec(value?.trim() ?? "");
  if (!match) {
    return null;
  }
  const token = match[1]?.trim() ?? "";
  return token.length > 0 ? token : null;
}

export interface SocketCapabilities {
  lastSeenSeq: number | null;
  initialItemInterests: string[] | null;
  noticesCapable: boolean;
  boundedCatalogChanges: boolean;
  relayNonce: string | null;
  epochResume: { lastSeenEpoch: string | null } | null;
  desktopInternal: boolean;
  lastDesktopSeq: number | null;
}
import type { PlaybackAuthority } from "./server/playbackGrants";
export interface RemoteAuthAuthority extends PairingGrants, PlaybackAuthority {
  startupInvitation(): Promise<IssuedPairingCredential>;
  mintInvitation(
    input: NonNullable<Parameters<PairingGrants["issuePairingCredential"]>[0]>,
  ): Promise<IssuedPairingCredential>;
  exchangePairingCredential(input: {
    readonly credential: string;
    readonly scopes?: readonly RemoteAccessScope[];
    readonly client?: RemoteClientMetadata;
    readonly ttlMs?: number;
  }): RemoteAccessTokenResult | Promise<RemoteAccessTokenResult>;
  refreshAccessToken(input: {
    readonly refreshToken: string;
    readonly accessTtlMs?: number;
  }): RemoteAccessTokenResult | Promise<RemoteAccessTokenResult>;
  authenticateBearerToken(
    accessToken: string,
    requiredScopes?: readonly RemoteAccessScope[],
  ): AuthenticatedRemoteSession;
  listAccessSessions(): RemoteAccessSessionSummary[];
  accessSessionExpiresAtMs(sessionId: string): number | null;
  markSessionConnected(sessionId: string): void | Promise<void>;
  authenticateSession(
    sessionId: string,
    requiredScopes?: readonly RemoteAccessScope[],
  ): AuthenticatedRemoteSession;
  revokeAccessSession(sessionId: string): boolean | Promise<boolean>;
  issueImageTicket(sessionId: string, path: string): Promise<{ ticket: string; expiresAt: string }>;
  consumeImageTicket(ticket: string, path: string): Promise<void>;
  issueWebSocketTicket(input: {
    readonly accessToken: string;
    readonly ttlMs?: number;
  }): RemoteWebSocketTicketResult | Promise<RemoteWebSocketTicketResult>;
  issueEnvironmentWebSocketTicket(input: {
    readonly accessToken: string;
    readonly environmentId: string;
    readonly scopes: readonly RemoteAccessScope[];
    readonly ttlMs?: number;
  }): RemoteWebSocketTicketResult | Promise<RemoteWebSocketTicketResult>;
  consumeEnvironmentWebSocketTicket(input: {
    readonly ticket: string;
    readonly environmentId: string;
  }): AuthenticatedRemoteSession | Promise<AuthenticatedRemoteSession>;
}
