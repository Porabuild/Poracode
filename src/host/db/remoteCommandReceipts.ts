/**
 * Identity a receipt is bound to. `principalId` is the stable remote auth
 * session id (it survives access-token refresh and socket reconnect), `route`
 * is the canonical operation+target pathname, and `requestDigest` is the
 * canonical validated request body digest. A row written before this binding
 * existed has NULL identity columns and is never attributed to a later caller.
 */
export interface RemoteCommandReceiptIdentity {
  readonly route: string;
  readonly principalId: string | null;
  readonly requestDigest: string | null;
}

export type RemoteCommandClaim =
  | { state: "claimed" }
  | { state: "completed"; response: unknown }
  | { state: "in_progress" | "failed" | "conflict" }
  /**
   * The command was interrupted (or predates identity binding) and no durable
   * proof of its external outcome exists. `bound` is true only when the
   * receipt's stored principal+digest matched this request; only then may a
   * route reconcile hook run.
   */
  | { state: "uncertain"; bound: boolean };

export interface RemoteCommandClaimOptions {
  /** Route-specific compatibility for a legacy completed retryable response. */
  isCompletedResponseRetryable?(response: unknown): boolean;
  /**
   * Vouches for an unbound (pre-binding) completed receipt: return true only
   * when an independent durable journal proves the frozen response belongs to
   * this exact request. Row presence alone is never proof. A vouched replay is
   * served without binding the row to the claiming principal.
   */
  isLegacyCompletedResponseReplayable?(response: unknown): boolean;
}
