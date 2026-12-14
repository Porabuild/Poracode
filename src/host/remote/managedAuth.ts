import { z } from "zod";
import { bindManagedHost } from "@/host/managedHost";
import type {
  RemoteAccessScope,
  RemoteAccessSessionSummary,
  RemoteAccessTokenResult,
  RemoteWebSocketTicketResult,
} from "@/shared/remote";
import {
  PairingGrants,
  hashCredential,
  persistedAccessSessionSchema,
  RemoteHttpError,
  RefreshTokenReuseError,
  type AuthenticatedRemoteSession,
  type RemoteAuthAuthority,
  type IssuedPairingCredential,
} from "./auth";

const projectedSession = persistedAccessSessionSchema
  .omit({ refreshTokenHash: true })
  .extend({ ephemeral: z.boolean().optional() });
const sessionSchema = z.union([
  projectedSession.extend({ revocationPending: z.literal(false).optional() }),
  projectedSession.omit({ tokenHash: true }).extend({ revocationPending: z.literal(true) }),
]);
type Row = z.infer<typeof sessionSchema>;
type Input<K extends keyof RemoteAuthAuthority> = Parameters<RemoteAuthAuthority[K]>[0];
type Failure = {
  error: {
    code: string;
    message: string;
    status: number;
    sessionId?: string;
    details?: { sessionId?: string };
  };
};

/** Mutations, rotation, replay and socket tickets all run under one Rust
 * owner. Synchronous media and stream guards use a read-only session index.
 * Mutations are serialized through publication so a late reply cannot
 * restore a revoked session. */
export class ManagedRemoteAuth extends PairingGrants {
  private readonly invoke;
  private readonly byToken = new Map<string, Row>();
  private readonly byId = new Map<string, Row>();
  private readonly denied = new Set<string>();
  private readonly reused = new Set<string>();
  private pending = Promise.resolve();
  private constructor(root: string) {
    super();
    this.invoke = bindManagedHost(root);
  }
  static async open(root: string) {
    const auth = new ManagedRemoteAuth(root);
    auth.publish(await auth.invoke("host.auth.projection", {}));
    return auth;
  }
  private async call<T>(op: string, input: Record<string, unknown> = {}): Promise<T> {
    const result = await this.invoke<T | Failure>(`host.auth.${op}`, input);
    return this.unwrap<T>(result);
  }
  private unwrap<T>(result: T | Failure): T {
    if (result && typeof result === "object" && "error" in result) {
      const error = (result as Failure).error;
      const sessionId = error.sessionId ?? error.details?.sessionId;
      if (error.code === "refresh_token_reused" && sessionId) {
        this.reused.add(sessionId);
        throw new RefreshTokenReuseError(sessionId);
      }
      throw new RemoteHttpError(error.code, error.message, error.status);
    }
    return result as T;
  }
  private publish(sessions: unknown) {
    const rows = sessionSchema.array().parse(sessions);
    this.byToken.clear();
    this.byId.clear();
    for (const row of rows) {
      this.byId.set(row.id, row);
      if (!row.revocationPending) this.byToken.set(row.tokenHash, row);
    }
  }
  private mutate<T>(
    op: "exchangePairing" | "refresh" | "markConnected" | "revokeSession",
    input: Record<string, unknown>,
    beforeSend?: () => Promise<void>,
  ): Promise<T> {
    const job = this.pending.then(async () => {
      await beforeSend?.();
      let reply: T | Failure;
      try {
        const receipt = await this.invoke<{ reply: T | Failure; sessions: unknown }>(
          `host.auth.${op}`,
          input,
        );
        this.publish(receipt.sessions);
        reply = receipt.reply;
      } catch (error) {
        // Never continue authorizing streams from a pre-mutation snapshot
        // when the owner failed or returned an unreadable projection.
        this.byToken.clear();
        this.byId.clear();
        throw error;
      }
      return this.unwrap<T>(reply);
    });
    this.pending = job.then(
      () => {},
      () => {},
    );
    return job;
  }
  async startupInvitation() {
    return this.rememberInvitation(await this.call<IssuedPairingCredential>("startupInvitation"));
  }
  async mintInvitation(input: Input<"mintInvitation">) {
    const issued = await this.call<IssuedPairingCredential>("mintInvitation", { ...input });
    return this.rememberInvitation(issued);
  }
  private rememberInvitation(issued: IssuedPairingCredential) {
    this.invoke.assertActive();
    this.pruneGrants();
    const tokenHash = hashCredential(issued.credential);
    this.pairingCredentials.set(tokenHash, {
      id: issued.id,
      scopes: issued.scopes,
      label: issued.label,
      tokenHash,
      expiresAtMs: Date.parse(issued.expiresAt),
    });
    return issued;
  }

  // The CLI web opener needs an immediate URL. Register its digest on the
  // private pipe and join registration before the first possible redemption.
  private readonly registrations = new WeakMap<object, Promise<void>>();

  override issuePairingCredential(input?: Input<"issuePairingCredential">) {
    this.invoke.assertActive();
    const issued = super.issuePairingCredential(input);
    const grant = this.pairingCredentials.get(hashCredential(issued.credential))!;
    const ready = this.call<void>("registerInvitation", { ...grant });
    this.registrations.set(grant, ready);
    void ready.catch(() => this.pairingCredentials.delete(grant.tokenHash));
    return issued;
  }

  override revokePairingCredential(credential: string) {
    const grant = this.pairingCredentials.get(hashCredential(credential));
    return grant ? this.revokePairingCredentialById(grant.id) : false;
  }

  override revokePairingCredentialById(id: string) {
    if (!super.revokePairingCredentialById(id)) return false;
    // Local removal immediately bars redemption even if the owner exits.
    void this.call("forgetInvitation", { id }).catch(() => {});
    return true;
  }

  exchangePairingCredential(input: Input<"exchangePairingCredential">) {
    this.pruneGrants();
    const key = hashCredential(input.credential);
    if (!this.pairingCredentials.has(key))
      throw new RemoteHttpError("invalid_pairing_token", "Invalid pairing token.", 401);
    return this.mutate<RemoteAccessTokenResult>("exchangePairing", input, async () => {
      const grant = this.pairingCredentials.get(key);
      if (!grant) throw new RemoteHttpError("invalid_pairing_token", "Invalid pairing token.", 401);
      await this.registrations.get(grant);
      if (!this.pairingCredentials.has(key))
        throw new RemoteHttpError("invalid_pairing_token", "Invalid pairing token.", 401);
    }).then((result) => {
      this.pairingCredentials.delete(key);
      return result;
    });
  }
  refreshAccessToken(input: Input<"refreshAccessToken">) {
    return this.mutate<RemoteAccessTokenResult>("refresh", input);
  }
  private check(
    row: Row | undefined,
    scopes: readonly RemoteAccessScope[],
  ): AuthenticatedRemoteSession {
    this.invoke.assertActive();
    if (!row || row.revocationPending || this.denied.has(row.id) || row.expiresAtMs <= Date.now())
      throw new RemoteHttpError("invalid_access_token", "Invalid access token.", 401);
    if (!scopes.every((s) => row.scopes.includes(s)))
      throw new RemoteHttpError(
        "missing_scope",
        "Access token does not grant this operation.",
        403,
      );
    return {
      sessionId: row.id,
      scopes: [...row.scopes],
      client: row.client,
      expiresAtMs: row.expiresAtMs,
      ...(row.ephemeral ? { ephemeral: true as const } : {}),
    };
  }
  authenticateSession(sessionId: string, scopes: readonly RemoteAccessScope[] = []) {
    return this.check(this.byId.get(sessionId), scopes);
  }
  authenticateBearerToken(accessToken: string, scopes: readonly RemoteAccessScope[] = []) {
    return this.check(this.byToken.get(hashCredential(accessToken)), scopes);
  }
  async playback(input: Record<string, unknown>) {
    if (
      (input.action === "issue" || input.action === "renew") &&
      typeof input.sessionId === "string"
    )
      this.authenticateSession(input.sessionId, []);
    return this.call<import("./server/playbackGrants").PlaybackReply>("playback", input);
  }
  async issueImageTicket(sessionId: string, path: string) {
    this.authenticateSession(sessionId, ["session:read"]);
    const result = await this.call<{ ticket: string; expiresAt: string }>("issueImage", {
      sessionId,
      path,
    });
    this.authenticateSession(sessionId, ["session:read"]);
    return result;
  }
  async consumeImageTicket(ticket: string, path: string) {
    const result = await this.call<{ ok: boolean }>("consumeImage", { ticket, path });
    if (result.ok !== true)
      throw new RemoteHttpError(
        "invalid_image_ticket",
        "The image link has expired. Reload the conversation.",
        401,
      );
  }
  accessSessionExpiresAtMs(id: string) {
    const row = this.byId.get(id);
    return !row || row.revocationPending || this.denied.has(id) ? null : row.expiresAtMs;
  }
  listAccessSessions(): RemoteAccessSessionSummary[] {
    const now = Date.now();
    return Array.from(this.byId.values())
      .filter((row) => Math.max(row.expiresAtMs, row.refreshExpiresAtMs ?? 0) > now)
      .map((row) => ({
        id: row.id,
        scopes: [...row.scopes],
        issuedAt: new Date(row.issuedAtMs).toISOString(),
        expiresAt: new Date(row.expiresAtMs).toISOString(),
        ...(row.client ? { client: row.client } : {}),
        ...(row.lastConnectedAtMs !== undefined
          ? { lastConnectedAt: new Date(row.lastConnectedAtMs).toISOString() }
          : {}),
      }));
  }
  markSessionConnected(sessionId: string) {
    return this.mutate<void>("markConnected", { sessionId });
  }
  async revokeAccessSession(sessionId: string) {
    // Rust revoked a replayed family before replying. Still tear down live sockets.
    if (this.reused.delete(sessionId)) return true;
    this.denied.add(sessionId);
    const { revoked } = await this.mutate<{ revoked: boolean }>("revokeSession", { sessionId });
    if (!this.byId.has(sessionId)) this.denied.delete(sessionId);
    return revoked;
  }
  async issueWebSocketTicket(input: Input<"issueWebSocketTicket">) {
    this.authenticateBearerToken(input.accessToken, ["session:read"]);
    return this.call<RemoteWebSocketTicketResult>("issueWebSocketTicket", input);
  }
  async issueEnvironmentWebSocketTicket(input: Input<"issueEnvironmentWebSocketTicket">) {
    this.authenticateBearerToken(input.accessToken, input.scopes);
    return this.call<RemoteWebSocketTicketResult>("issueEnvironmentWebSocketTicket", input);
  }
  async consumeEnvironmentWebSocketTicket(input: Input<"consumeEnvironmentWebSocketTicket">) {
    const { sessionId } = await this.call<{ sessionId: string }>(
      "consumeEnvironmentWebSocketTicket",
      input,
    );
    return this.authenticateSession(sessionId);
  }
}
