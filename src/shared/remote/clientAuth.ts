import { z } from "zod";
import {
  PORACODE_REMOTE_PROTOCOL_VERSION,
  REMOTE_STANDARD_SCOPES,
  filterKnownRemoteAccessScopes,
  remoteAccessTokenResultSchema,
  remoteEnvironmentDescriptorSchema,
  type RemoteAccessScope,
  type RemoteAccessTokenResult,
  type RemoteClientMetadata,
  type RemoteEnvironmentDescriptor,
} from "@/shared/remote";
import { parseResponse } from "./clientParse";
import { RemoteClientError } from "./clientErrors";
import { RemoteClientTransport } from "./clientTransport";
import { CONVERSATION_SEARCH_VERSION } from "../conversationSearch";
import { defaultClientMetadata, type RemoteTokenSnapshot } from "./clientTypes";

// Share rotation across clients for the same session: refresh values are single-use.
const tokenRefreshes = new Map<string, Promise<RemoteTokenSnapshot>>();

export abstract class RemoteClientAuth extends RemoteClientTransport {
  protected conversationSearchSupported: boolean | undefined;

  async environment(
    options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<RemoteEnvironmentDescriptor> {
    const init = {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    };
    let raw: unknown;
    try {
      raw = await this.requestJson("/.well-known/poracode/environment", init);
    } catch (error) {
      if (!(error instanceof RemoteClientError) || error.status !== 404) throw error;
      raw = await this.requestJson("/.well-known/lightcode/environment", init);
    }
    // Pre-parse the protocol version with a loose schema so a mismatch (the
    // literal in the strict schema would otherwise dump a JSON ZodError) yields
    // a readable, branchable error instead.
    const version = z.object({ protocolVersion: z.unknown() }).safeParse(raw).data?.protocolVersion;
    if (version !== PORACODE_REMOTE_PROTOCOL_VERSION) {
      throw new RemoteClientError(
        "This app version is incompatible with that server. Update both to the same version.",
        409,
        "protocol_version_mismatch",
      );
    }
    // Explicit standalone launches may advertise "cli" on either discovery
    // endpoint. Keep the existing helper representation for all clients.
    if (raw && typeof raw === "object" && "hostMode" in raw && raw.hostMode === "cli") {
      raw = { ...raw, hostMode: "helper" };
    }
    const descriptor = parseResponse(remoteEnvironmentDescriptorSchema, raw, "environment");
    this.conversationSearchSupported =
      descriptor.capabilities?.conversationSearch?.versions.includes(CONVERSATION_SEARCH_VERSION) ??
      false;
    // The wire schema is lenient about advertised scopes (a newer server may
    // list scopes this build doesn't know); narrow to the usable set here.
    return {
      ...descriptor,
      auth: {
        ...descriptor.auth,
        scopes: filterKnownRemoteAccessScopes(descriptor.auth.scopes),
      },
    };
  }

  async exchangePairingCredential(input: {
    readonly credential: string;
    readonly scopes?: readonly RemoteAccessScope[];
    /**
     * Client metadata to register with the session. Defaults to a
     * navigator-derived value (mobile/browser). A desktop-as-client caller
     * passes e.g. `{ label, deviceType: "desktop" }` — see also
     * {@link RemoteDesktopClientOptions.clientMetadata}.
     */
    readonly client?: RemoteClientMetadata;
    /**
     * Gate 6 item 4.2: the leaf-certificate fingerprint the pairing QR asserts
     * (`#fp=sha256:<hex>`). When it can be checked — against the probed
     * server certificate, or against this client's stored pin when no probe
     * is available — a mismatch refuses pairing BEFORE the one-time
     * credential is sent, so the credential cannot be stolen by a MITM whose
     * link was cloned.
     */
    readonly certFingerprint?: string;
  }): Promise<RemoteAccessTokenResult> {
    const hadPin = this.pinnedCertFingerprint !== undefined;
    await this.refuseCertFingerprintMismatch(input.certFingerprint);
    if (input.certFingerprint) this.setCertFingerprintPin(input.certFingerprint);
    const result = parseResponse(
      remoteAccessTokenResultSchema,
      await this.requestJson("/oauth/token", {
        method: "POST",
        body: {
          grantType: "pairing-token",
          credential: input.credential,
          scopes: [...(input.scopes ?? REMOTE_STANDARD_SCOPES)],
          client: input.client ?? defaultClientMetadata(),
        },
      }),
      "pairing",
    );
    // Server-echoed granted scopes are lenient on the wire; narrow to the set
    // this build can act on.
    const narrowed = { ...result, scopes: filterKnownRemoteAccessScopes(result.scopes) };
    // First pair over a probe-capable transport: adopt the observed
    // certificate as this record's pin (TOFU anchored by the QR's own
    // fingerprint assertion) and hand it to the caller for persistence.
    const actual = await this.probeCertFingerprint();
    if (actual && !hadPin) {
      this.pinnedCertFingerprint = actual;
      this.onCertFingerprintValidated?.(actual);
    }
    return narrowed;
  }

  /**
   * Gate 6 item 4.6: exchanges the persisted refresh token for a fresh
   * 24-hour access token (the refresh value rotates server-side). Returns the
   * new tokens or null when this client has no lifecycle to refresh with.
   */
  override async refreshTokens(): Promise<RemoteTokenSnapshot | null> {
    // The shared bearer as of this call is the one being renewed (an idle
    // client's own copy may be older); a rotation committed after this point
    // is adopted inside the exclusive section instead of spending the grant.
    this.syncAccessToken();
    const rejected = this.accessToken;
    // Method call — an extracted reference would drop the lifecycle's `this`.
    if (this.tokenLifecycle?.runExclusive)
      return this.tokenLifecycle.runExclusive(() => this.refreshTokensExclusive(rejected));
    return this.refreshTokensExclusive(rejected);
  }

  private async refreshTokensExclusive(
    rejected: string | undefined,
  ): Promise<RemoteTokenSnapshot | null> {
    // A sibling client or another process may have rotated while we waited:
    // a second exchange would rotate away the bearer it just committed.
    this.syncAccessToken();
    if (this.accessToken !== undefined && this.accessToken !== rejected) {
      return { accessToken: this.accessToken };
    }
    // Re-read inside the exclusive section so a concurrent process's rotation
    // (persisted while we waited) is what we present, not a stale snapshot.
    const refreshToken = this.tokenLifecycle?.refreshToken();
    if (!refreshToken) return null;
    const key = `${this.endpoint}\0${refreshToken}`;
    let pending = tokenRefreshes.get(key);
    if (!pending) {
      pending = this.exchangeRefreshToken(refreshToken).finally(() => tokenRefreshes.delete(key));
      tokenRefreshes.set(key, pending);
    }
    const tokens = await pending;
    this.accessToken = tokens.accessToken;
    await this.tokenLifecycle?.onTokensRefreshed(tokens);
    return tokens;
  }

  private async exchangeRefreshToken(refreshToken: string): Promise<RemoteTokenSnapshot> {
    const result = parseResponse(
      remoteAccessTokenResultSchema,
      await this.requestJson(
        "/oauth/token",
        { method: "POST", body: { grantType: "refresh_token", refreshToken } },
        // Never recurse into the refresh path from the refresh call itself.
        { isTokenRefresh: true },
      ),
      "token refresh",
    );
    const tokens: RemoteTokenSnapshot = {
      accessToken: result.accessToken,
      accessTokenExpiresAt: result.expiresAt,
      ...(result.refreshToken
        ? {
            refreshToken: result.refreshToken,
            ...(result.refreshTokenExpiresAt
              ? { refreshTokenExpiresAt: result.refreshTokenExpiresAt }
              : {}),
          }
        : {}),
    };
    return tokens;
  }
}
