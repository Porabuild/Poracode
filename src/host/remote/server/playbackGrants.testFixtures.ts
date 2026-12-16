import { createHash, randomBytes } from "node:crypto";
import { RemoteHttpError } from "../auth";

export const PLAYBACK_GRANT_TTL_MS = 120_000;
const MAX_STORE_GRANTS = 256;
const MAX_SESSION_GRANTS = 32;

interface NativeGrant {
  readonly storeId: string;
  readonly ticket: string;
  readonly key: string;
  readonly sessionId: string;
  expiresAtMs: number;
  authorityExpiresAtMs: number;
  holds: number;
}

/** In-memory stand-in for the native playback registry used by auth fixtures. */
export class TestPlaybackAuthority {
  private readonly grants = new Map<string, NativeGrant>();

  async playback(input: Record<string, unknown>): Promise<{
    ok: true;
    key?: string;
    ticket?: string;
    expiresAtMs?: number;
    sessionId?: string;
  }> {
    const action = input.action;
    const storeId = stringField(input, "storeId");
    this.prune();
    if (action === "issue") {
      const sessionId = stringField(input, "sessionId");
      const authorityExpiresAtMs = numberField(input, "authorityExpiresAtMs");
      const expiresAtMs = this.expiry(input);
      if (expiresAtMs <= Date.now()) throw invalid();
      let count = 0;
      let sessionCount = 0;
      for (const grant of this.grants.values()) {
        if (grant.storeId !== storeId) continue;
        count += 1;
        if (grant.sessionId === sessionId) sessionCount += 1;
      }
      if (count >= MAX_STORE_GRANTS || sessionCount >= MAX_SESSION_GRANTS) {
        throw new RemoteHttpError("too_many_media_tickets", "Too many active media previews.", 429);
      }
      const ticket = `pc_media_${randomBytes(32).toString("base64url")}`;
      const key = keyOf(ticket);
      this.grants.set(key, {
        storeId,
        ticket,
        key,
        sessionId,
        expiresAtMs,
        authorityExpiresAtMs,
        holds: 0,
      });
      return { ok: true, key, ticket, expiresAtMs, sessionId };
    }
    if (action === "clear") {
      for (const [key, grant] of this.grants)
        if (grant.storeId === storeId) this.grants.delete(key);
      return { ok: true };
    }
    if (action === "retire" || action === "unhold") {
      const key = stringField(input, "key");
      const grant = this.grants.get(key);
      if (grant?.storeId === storeId) {
        if (action === "retire") this.grants.delete(key);
        else {
          grant.holds = Math.max(0, grant.holds - 1);
          if (grant.holds === 0 && grant.expiresAtMs <= Date.now()) this.grants.delete(key);
        }
      }
      return { ok: true };
    }
    const ticket = stringField(input, "ticket");
    const key = keyOf(ticket);
    const grant = this.grants.get(key);
    if (!grant || grant.storeId !== storeId) throw invalid();
    if (action === "read") {
      if (grant.expiresAtMs <= Date.now()) throw invalid();
      return { ok: true, key, sessionId: grant.sessionId };
    }
    if (action === "hold") {
      if (grant.expiresAtMs <= Date.now()) throw invalid();
      grant.holds += 1;
      return { ok: true, key, sessionId: grant.sessionId };
    }
    if (action === "renew") {
      const sessionId = stringField(input, "sessionId");
      if (grant.sessionId !== sessionId || grant.expiresAtMs <= Date.now()) throw invalid();
      grant.authorityExpiresAtMs = numberField(input, "authorityExpiresAtMs");
      grant.expiresAtMs = this.expiry(input);
      if (grant.expiresAtMs <= Date.now()) throw invalid();
      return { ok: true, key, expiresAtMs: grant.expiresAtMs, sessionId };
    }
    throw new Error(`Unexpected test playback action: ${String(action)}`);
  }

  private expiry(input: Record<string, unknown>) {
    const now = Date.now();
    const authorityExpiry = numberField(input, "authorityExpiresAtMs");
    const admissionExpiry = optionalNumberField(input, "admissionExpiresAtMs");
    return Math.min(now + PLAYBACK_GRANT_TTL_MS, authorityExpiry, admissionExpiry ?? Infinity);
  }

  private prune() {
    const now = Date.now();
    for (const [key, grant] of this.grants) {
      if (grant.authorityExpiresAtMs <= now || (grant.expiresAtMs <= now && grant.holds === 0))
        this.grants.delete(key);
    }
  }
}

function keyOf(ticket: string) {
  return createHash("sha256").update(ticket).digest("hex");
}
function stringField(input: Record<string, unknown>, name: string): string {
  const value = input[name];
  if (typeof value !== "string" || value.length === 0) throw invalid();
  return value;
}
function numberField(input: Record<string, unknown>, name: string): number {
  const value = input[name];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalid();
  return value;
}
function optionalNumberField(input: Record<string, unknown>, name: string): number | undefined {
  const value = input[name];
  if (value === undefined) return undefined;
  return numberField(input, name);
}
function invalid() {
  return new RemoteHttpError("invalid_media_ticket", "The media preview has expired.", 401);
}
