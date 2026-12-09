import {
  APP_CROSS_HOST_THREAD_READ_TIMEOUT_MS,
  CROSS_HOST_READ_RELAY_MAX_FRAME_BYTES,
  CROSS_HOST_READ_RELAY_MAX_TTL_MS,
  parseBoundCrossHostThreadReference,
  parsePortableCrossHostThreadReference,
  type CrossHostReadRelayCancel,
  type CrossHostReadRelayRequest,
  type CrossHostReadRelayResult,
} from "@/shared/contracts/appCrossHostThreadRead";
import { RemoteClientError, type RemoteDesktopClient } from "@/shared/remote/client";
import {
  CrossHostThreadReadError,
  mayFallbackCrossHostRelayRegistration,
  readCrossHostThreadFromSource,
  type CrossHostThreadSource,
} from "@/renderer/actions/crossHostThreadRead";
import type { RemoteSocketLike } from "./types";

interface Binding {
  readonly source: CrossHostThreadSource;
  readonly expiresAt: number;
}

export interface RetainedCrossHostReadBinding {
  readonly targetThreadId: string;
  readonly reference: string;
  readonly source: CrossHostThreadSource;
}

const REFRESH_INTERVAL_MS = CROSS_HOST_READ_RELAY_MAX_TTL_MS / 2;
const REFRESH_RETRY_MS = 30_000;
const MAX_REFRESH_CONCURRENCY = 16;
const MAX_RETAINED_BINDINGS = 4_096;

/** One credential-owning renderer and one target socket generation. */
export class CrossHostThreadReadRelayClient {
  private readonly bindings = new Map<string, Binding>();
  private readonly pending = new Map<string, { controller: AbortController; grantId: string }>();
  private readonly seenRequests = new Map<string, number>();
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private refreshing = false;
  private disposed = false;

  constructor(
    private readonly client: RemoteDesktopClient,
    private readonly socket: RemoteSocketLike,
    private readonly socketNonce: string,
    private readonly isCurrent: () => boolean,
    private readonly retained = new Map<string, RetainedCrossHostReadBinding>(),
  ) {}

  async register(
    targetThreadId: string,
    reference: string,
    source: CrossHostThreadSource,
    expectedBinding?: RetainedCrossHostReadBinding,
  ): Promise<string | undefined> {
    this.pruneExpiredBindings();
    const parsed = parsePortableCrossHostThreadReference(reference);
    if (
      !parsed ||
      parsed.sourceThreadId !== source.hostId ||
      !this.usable() ||
      !source.isConnected() ||
      !source.isCurrent()
    )
      return undefined;
    const originalKey = JSON.stringify([targetThreadId, reference]);
    if (!this.retained.has(originalKey) && this.retained.size >= MAX_RETAINED_BINDINGS)
      return undefined;
    let issued: string;
    const startedAt = Date.now();
    try {
      issued = await this.client.registerCrossHostReadRelay({
        socketNonce: this.socketNonce,
        targetThreadId,
        ...(parseBoundCrossHostThreadReference(reference) ? { reference } : {}),
        sourceHostId: parsed.sourceHostId,
        sourceThreadId: parsed.sourceThreadId,
        grantId: parsed.grantId,
        responder: "relay",
        ttlMs: CROSS_HOST_READ_RELAY_MAX_TTL_MS,
      });
    } catch (error) {
      if (!mayFallbackCrossHostRelayRegistration(error)) throw error;
      return undefined;
    }
    const bound = parseBoundCrossHostThreadReference(issued);
    if (
      !bound ||
      bound.responder !== "relay" ||
      bound.sourceHostId !== parsed.sourceHostId ||
      bound.sourceThreadId !== parsed.sourceThreadId ||
      bound.grantId !== parsed.grantId ||
      (parseBoundCrossHostThreadReference(reference) && issued !== reference)
    )
      throw new RemoteClientError(
        "Relay registration returned a different source.",
        409,
        "host_identity_mismatch",
      );
    if (!this.usable() || !source.isConnected() || !source.isCurrent()) return undefined;
    const key = JSON.stringify([targetThreadId, issued]);
    if (expectedBinding && this.retained.get(key) !== expectedBinding) return undefined;
    this.bindings.set(key, {
      source,
      expiresAt: startedAt + CROSS_HOST_READ_RELAY_MAX_TTL_MS,
    });
    this.retained.set(key, { targetThreadId, reference: issued, source });
    this.scheduleRefresh(REFRESH_INTERVAL_MS);
    return issued;
  }

  /** Re-prove the original receipts only after this socket has opened. */
  restore(): void {
    if (this.retained.size > 0) void this.refreshBindings();
  }

  receive(frame: CrossHostReadRelayRequest | CrossHostReadRelayCancel): void {
    if (!this.usable()) return;
    this.pruneExpiredBindings();
    if (frame.type === "cross-host-read-cancel") {
      const pending = this.pending.get(frame.requestId);
      if (pending?.grantId === frame.grantId) {
        this.pending.delete(frame.requestId);
        pending.controller.abort();
      }
      return;
    }
    const now = Date.now();
    for (const [requestId, deadline] of this.seenRequests) {
      if (deadline <= now) this.seenRequests.delete(requestId);
    }
    if (this.seenRequests.has(frame.requestId)) return;
    if (
      !Number.isInteger(frame.timeoutMs) ||
      frame.timeoutMs < 1 ||
      frame.timeoutMs > APP_CROSS_HOST_THREAD_READ_TIMEOUT_MS
    ) {
      this.reply(frame, { status: "error", code: "unavailable" });
      return;
    }
    if (this.seenRequests.size >= 4_096) {
      this.reply(frame, { status: "error", code: "unavailable" });
      return;
    }
    this.seenRequests.set(frame.requestId, now + frame.timeoutMs);
    const binding = this.bindings.get(JSON.stringify([frame.targetThreadId, frame.reference]));
    const reference = parsePortableCrossHostThreadReference(frame.reference);
    if (
      !binding ||
      binding.expiresAt <= Date.now() ||
      !reference ||
      reference.sourceHostId !== frame.sourceHostId ||
      reference.sourceThreadId !== frame.sourceThreadId ||
      reference.grantId !== frame.grantId ||
      binding.source.hostId !== frame.sourceThreadId ||
      this.pending.size >= 64
    ) {
      this.reply(frame, { status: "error", code: "unavailable" });
      return;
    }
    const controller = new AbortController();
    const operation = { controller, grantId: frame.grantId };
    this.pending.set(frame.requestId, operation);
    const timeout = setTimeout(() => controller.abort(), frame.timeoutMs);
    // The target socket's renderer can observe each page it relays. Source
    // credentials stay in this renderer and never enter the target host.
    void readCrossHostThreadFromSource(
      {
        version: 1,
        threadId: frame.reference,
        ...(frame.limit !== undefined ? { limit: frame.limit } : {}),
        ...(frame.before !== undefined ? { before: frame.before } : {}),
        ...(frame.maxChars !== undefined ? { maxChars: frame.maxChars } : {}),
      },
      binding.source,
      controller.signal,
    )
      .then(
        (page) => {
          if (this.pending.get(frame.requestId) === operation)
            this.reply(frame, { status: "ok", page });
        },
        (error: unknown) => {
          if (this.pending.get(frame.requestId) === operation)
            this.reply(frame, {
              status: "error",
              code: controller.signal.aborted
                ? "timeout"
                : error instanceof CrossHostThreadReadError
                  ? error.code
                  : "500",
            });
        },
      )
      .finally(() => {
        clearTimeout(timeout);
        if (this.pending.get(frame.requestId) === operation) this.pending.delete(frame.requestId);
      });
  }

  dispose(): void {
    this.disposed = true;
    if (this.refreshTimer !== undefined) clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    this.bindings.clear();
    this.seenRequests.clear();
    for (const pending of this.pending.values()) pending.controller.abort();
    this.pending.clear();
  }

  private usable(): boolean {
    return (
      !this.disposed &&
      this.isCurrent() &&
      this.socket.readyState === 1 &&
      typeof this.socket.send === "function"
    );
  }

  private scheduleRefresh(delay: number): void {
    if (this.refreshTimer !== undefined || this.refreshing || !this.usable()) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refreshBindings();
    }, delay);
  }

  private async refreshBindings(): Promise<void> {
    if (this.refreshing || !this.usable()) return;
    this.refreshing = true;
    const entries = [...this.retained.entries()];
    let next = 0;
    let retry = false;
    const refreshNext = async () => {
      while (next < entries.length && this.usable()) {
        const [key, binding] = entries[next++]!;
        if (this.retained.get(key) !== binding) continue;
        if (!binding.source.isCurrent()) {
          this.bindings.delete(key);
          this.retained.delete(key);
          continue;
        }
        try {
          const issued = await this.register(
            binding.targetThreadId,
            binding.reference,
            binding.source,
            binding,
          );
          if (!this.usable()) return;
          if (!issued && this.retained.get(key) === binding) {
            this.bindings.delete(key);
            retry = true;
          }
        } catch {
          if (!this.usable()) return;
          // A refusal (including an epoch change) retires this receipt. Never
          // fall back to a newly minted reference for an existing mention.
          if (this.retained.get(key) === binding) {
            this.bindings.delete(key);
            this.retained.delete(key);
          }
        }
      }
    };
    try {
      await Promise.all(
        Array.from({ length: Math.min(MAX_REFRESH_CONCURRENCY, entries.length) }, refreshNext),
      );
    } finally {
      this.refreshing = false;
      if (this.retained.size > 0)
        this.scheduleRefresh(retry ? REFRESH_RETRY_MS : REFRESH_INTERVAL_MS);
    }
  }

  private pruneExpiredBindings(): void {
    const now = Date.now();
    for (const [key, binding] of this.bindings) {
      if (binding.expiresAt <= now) this.bindings.delete(key);
    }
  }

  private reply(
    frame: CrossHostReadRelayRequest,
    outcome: CrossHostReadRelayResult["outcome"],
  ): void {
    if (!this.usable()) return;
    const result: CrossHostReadRelayResult = {
      type: "cross-host-read-result",
      requestId: frame.requestId,
      targetThreadId: frame.targetThreadId,
      reference: frame.reference,
      grantId: frame.grantId,
      outcome,
    };
    let encoded = JSON.stringify(result);
    if (new TextEncoder().encode(encoded).byteLength > CROSS_HOST_READ_RELAY_MAX_FRAME_BYTES) {
      result.outcome = { status: "error", code: "500" };
      encoded = JSON.stringify(result);
    }
    try {
      this.socket.send?.(encoded);
    } catch {
      // Socket loss retires this responder and the host will report unavailable.
    }
  }
}
