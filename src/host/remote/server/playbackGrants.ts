import { createHash, randomUUID } from "node:crypto";
import { RemoteHttpError } from "../auth";

export interface PlaybackReply {
  ok: true;
  key?: string;
  ticket?: string;
  expiresAtMs?: number;
  sessionId?: string;
}
export interface PlaybackAuthority {
  playback(input: Record<string, unknown>): Promise<PlaybackReply>;
}

interface PlaybackGrant<T> {
  readonly value: T;
  readonly sessionId: string;
  /** Admission expiry: new reads/renews are refused at and past this instant. */
  expiresAtMs: number;
  /** Session authority hard expiry: retirement at this instant, holds or not. */
  hardAuthorityExpiresAtMs: number;
  /** Already-running transfers pinning retirement (never admission). */
  holds: number;
  readonly controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
  readonly onRetire?: () => void;
}

/** Rust owns ticket admission. Keep only the process-local stream handles, values and abort deadlines here. */
export class PlaybackGrants<T> {
  private readonly grants = new Map<string, PlaybackGrant<T>>();

  private readonly storeId = randomUUID();
  private readonly issuing = new Set<{ sessionId: string }>();
  constructor(private readonly authority: PlaybackAuthority) {}
  private async request(action: string, input: Record<string, unknown>) {
    const result = await this.authority.playback({ ...input, storeId: this.storeId, action });
    if (result?.ok !== true) throw this.invalid();
    return result;
  }
  // Cleanup cannot delay aborting a local stream. Orphans in a disconnected
  // owner remain bounded by its deadlines and cannot resolve a local value.
  private drop(action: "retire" | "unhold", key: string) {
    void this.request(action, { key }).catch((error: unknown) =>
      console.warn("[media] grant cleanup failed", error),
    );
  }
  async issue(
    value: T,
    sessionId: string,
    authorityExpiresAtMs: number,
    onRetire?: () => void,
    admissionExpiresAtMs?: number,
  ) {
    const pending = { sessionId };
    let cancelled = false;
    this.issuing.add(pending);
    let result: PlaybackReply;
    try {
      result = await this.request("issue", {
        sessionId,
        authorityExpiresAtMs,
        admissionExpiresAtMs,
      });
    } finally {
      cancelled = !this.issuing.delete(pending);
    }
    const { key, ticket, expiresAtMs } = result;
    if (
      !ticket ||
      !key ||
      key !== this.key(ticket) ||
      !expiresAtMs ||
      expiresAtMs <= Date.now() ||
      cancelled ||
      result.sessionId !== sessionId
    ) {
      if (key) this.drop("retire", key);
      throw this.invalid();
    }
    const hardAuthorityExpiresAtMs = authorityExpiresAtMs;
    const entry: PlaybackGrant<T> = {
      value,
      sessionId,
      expiresAtMs,
      hardAuthorityExpiresAtMs,
      holds: 0,
      controller: new AbortController(),
      timer: this.arm(key, expiresAtMs),
      ...(onRetire ? { onRetire } : {}),
    };
    this.grants.set(key, entry);
    return { ticket, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  /**
   * At the admission deadline a held grant is not retired: its active transfer
   * keeps running until the last hold is released or the hard session-authority
   * expiry. Without holds, or at hard expiry, retirement is immediate.
   */
  private arm(key: string, atMs: number) {
    const timer = setTimeout(
      () => this.expire(key),
      Math.min(2_147_483_647, Math.max(0, atMs - Date.now())),
    );
    timer.unref();
    return timer;
  }

  private expire(key: string): void {
    const entry = this.grants.get(key);
    if (!entry) return;
    const now = Date.now();
    if (entry.hardAuthorityExpiresAtMs <= now) {
      this.retire(key);
      return;
    }
    if (entry.expiresAtMs <= now && entry.holds === 0) {
      this.retire(key);
      return;
    }
    // Alive: the next boundary is admission expiry, or the hard expiry when a
    // held transfer survives past admission.
    const next = entry.expiresAtMs > now ? entry.expiresAtMs : entry.hardAuthorityExpiresAtMs;
    clearTimeout(entry.timer);
    entry.timer = this.arm(key, next);
  }

  private live(key: string) {
    const entry = this.grants.get(key);
    if (!entry) throw this.invalid();
    if (entry.expiresAtMs <= Date.now()) {
      this.expire(key);
      throw this.invalid();
    }
    return entry;
  }

  async read(ticket: string) {
    const key = this.key(ticket);
    const entry = this.live(key);
    const reply = await this.request("read", { ticket });
    if (reply.key !== key || reply.sessionId !== entry.sessionId || this.live(key) !== entry)
      throw this.invalid();
    return {
      value: entry.value,
      sessionId: entry.sessionId,
      signal: entry.controller.signal,
      expiresAtMs: entry.expiresAtMs,
    };
  }

  /**
   * Pin an already-authorized in-flight transfer past the admission deadline.
   * Does not extend admission: new reads/renews still refuse at expiresAtMs.
   * The returned release is idempotent; the last release after expiry retires.
   */
  async hold(ticket: string) {
    const key = this.key(ticket);
    const entry = this.live(key);
    const reply = await this.request("hold", { ticket });
    if (
      reply.key !== key ||
      reply.sessionId !== entry.sessionId ||
      this.grants.get(key) !== entry ||
      entry.expiresAtMs <= Date.now()
    ) {
      this.drop("unhold", key);
      throw this.invalid();
    }
    entry.holds += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.grants.get(key) !== entry) return;
      this.drop("unhold", key);
      entry.holds = Math.max(0, entry.holds - 1);
      if (entry.holds === 0 && this.grants.get(key) === entry && entry.expiresAtMs <= Date.now())
        this.retire(key);
    };
  }

  /** The caller must revalidate authority and value before renewing. Never resurrect a retired grant. */
  async renew(
    ticket: string,
    sessionId: string,
    authorityExpiresAtMs: number,
    admissionExpiresAtMs?: number,
  ) {
    const key = this.key(ticket);
    const entry = this.live(key);
    if (entry.sessionId !== sessionId) throw this.invalid();
    const {
      key: confirmed,
      expiresAtMs,
      sessionId: owner,
    } = await this.request("renew", {
      ticket,
      sessionId,
      authorityExpiresAtMs,
      admissionExpiresAtMs,
    });
    if (
      confirmed !== key ||
      owner !== sessionId ||
      !expiresAtMs ||
      expiresAtMs <= Date.now() ||
      this.live(key) !== entry
    )
      throw this.invalid();
    clearTimeout(entry.timer);
    entry.expiresAtMs = expiresAtMs;
    entry.hardAuthorityExpiresAtMs = authorityExpiresAtMs;
    entry.timer = this.arm(key, expiresAtMs);
    // The controller, value, and retirement hook stay owned by the original ticket.
    return { ticket, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  release(ticket: string, sessionId: string, accept?: (value: T) => boolean): void {
    const key = this.key(ticket);
    const entry = this.grants.get(key);
    if (entry?.sessionId !== sessionId) return;
    if (accept && !accept(entry.value)) return;
    this.retire(key);
  }

  revokeSession(sessionId: string): void {
    for (const pending of this.issuing)
      if (pending.sessionId === sessionId) this.issuing.delete(pending);
    for (const [key, entry] of this.grants) if (entry.sessionId === sessionId) this.retire(key);
  }

  clear(): void {
    this.issuing.clear();
    for (const key of this.grants.keys()) this.retire(key);
  }

  private retire(key: string): void {
    const entry = this.grants.get(key);
    if (!entry) return;
    this.grants.delete(key);
    this.drop("retire", key);
    clearTimeout(entry.timer);
    try {
      entry.onRetire?.();
    } finally {
      entry.controller.abort();
    }
  }

  private key(ticket: string): string {
    return createHash("sha256").update(ticket).digest("hex");
  }

  private invalid(): RemoteHttpError {
    return new RemoteHttpError("invalid_media_ticket", "The media preview has expired.", 401);
  }
}
