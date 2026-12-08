import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  APP_CROSS_HOST_THREAD_READ_TIMEOUT_MS,
  CROSS_HOST_READ_RELAY_MAX_FRAME_BYTES,
  crossHostReadRelayRegistrationSchema,
  crossHostReadRelayResultSchema,
  encodeBoundCrossHostThreadReference,
  parseBoundCrossHostThreadReference,
  type AppCrossHostThreadReadRequest,
  type AppCrossHostThreadReadResult,
  type CrossHostReadRelayCancel,
  type CrossHostReadRelayRegistration,
  type CrossHostReadRelayRequest,
  type CrossHostReadRelayResult,
  type BoundCrossHostThreadReference,
} from "@/shared/contracts/appCrossHostThreadRead";

type RelayErrorCode = Extract<CrossHostReadRelayResult["outcome"], { status: "error" }>["code"];
type RelayFrame = CrossHostReadRelayRequest | CrossHostReadRelayCancel;

const RELAY_ERROR_MESSAGES: Record<RelayErrorCode, string> = {
  unavailable: "The referenced thread could not be read from its host.",
  cancelled: "Cross-host thread read cancelled.",
  timeout: "Cross-host thread read timed out.",
  "401": "The source host refused access to the thread.",
  "403": "The source host refused access to the thread.",
  "404": "The referenced thread no longer exists on its host.",
  "409": "The source host could not provide complete thread history.",
  "500": "The source host could not read the thread.",
};

export class CrossHostReadRelayError extends Error {
  constructor(readonly code: RelayErrorCode) {
    super(RELAY_ERROR_MESSAGES[code]);
    this.name = "CrossHostReadRelayError";
  }
}

interface RelaySocket {
  readonly sessionId: string;
  readonly nonce: string;
  readonly send: (frame: RelayFrame) => boolean;
  readonly generation: number;
  readonly superseded: Set<string>;
  retired: boolean;
}

interface Binding {
  readonly socket: RelaySocket;
  readonly registration: CrossHostReadRelayRegistration;
  readonly expiresAt: number;
}

interface PendingRead {
  readonly socket: RelaySocket;
  readonly frame: CrossHostReadRelayRequest;
  readonly settle: (result: AppCrossHostThreadReadResult | CrossHostReadRelayError) => void;
}

const MAX_BINDINGS = 4_096;
const MAX_PENDING_READS = 256;
const bindingKey = (target: string, reference: string) => JSON.stringify([target, reference]);
const socketKey = (session: string, nonce: string) => JSON.stringify([session, nonce]);

/** Host-owned ephemeral routing; the durable mention grant remains the authorization boundary. */
export class CrossHostThreadReadRelay {
  private readonly sockets = new Map<string, RelaySocket>();
  private readonly bindings = new Map<string, Binding>();
  // The signed receipt identifies a routing owner; it never authorizes a
  // read. Registration still checks the authenticated session and socket,
  // and the durable mention grant is checked before this broker is called.
  private readonly epoch = randomUUID();
  private readonly secret = randomBytes(32);
  private readonly pending = new Map<string, PendingRead>();
  private nextSocketGeneration = 0;

  private digest(value: unknown): string {
    return createHmac("sha256", this.secret).update(JSON.stringify(value)).digest("base64url");
  }

  private owner(sessionId: string): string {
    return this.digest(["principal", sessionId]);
  }

  private proof(target: string, reference: Omit<BoundCrossHostThreadReference, "proof">): string {
    return this.digest([
      "reference",
      target,
      reference.sourceHostId,
      reference.sourceThreadId,
      reference.grantId,
      reference.brokerEpoch,
      reference.owner,
      reference.responder,
    ]);
  }

  responder(target: string, value: string): "relay" | "managed" | undefined {
    const reference = parseBoundCrossHostThreadReference(value);
    if (!reference || reference.brokerEpoch !== this.epoch) return undefined;
    const expected = this.proof(target, reference);
    if (!timingSafeEqual(Buffer.from(reference.proof), Buffer.from(expected))) return undefined;
    return reference.responder;
  }

  connect(sessionId: string, nonce: string, send: (frame: RelayFrame) => boolean): () => void {
    const key = socketKey(sessionId, nonce);
    if (this.sockets.has(key)) throw new CrossHostReadRelayError("unavailable");
    const socket: RelaySocket = {
      sessionId,
      nonce,
      send,
      generation: ++this.nextSocketGeneration,
      superseded: new Set(),
      retired: false,
    };
    this.sockets.set(key, socket);
    return () => {
      if (this.sockets.get(key) !== socket) return;
      this.sockets.delete(key);
      for (const [binding, value] of this.bindings) {
        if (value.socket === socket) this.bindings.delete(binding);
      }
      for (const pending of this.pending.values()) {
        if (pending.socket === socket) pending.settle(new CrossHostReadRelayError("unavailable"));
      }
    };
  }

  register(sessionId: string, input: unknown): string | undefined {
    const parsed = crossHostReadRelayRegistrationSchema.safeParse(input);
    if (!parsed.success) return undefined;
    const registration = parsed.data;
    const socket = registration.socketNonce
      ? this.sockets.get(socketKey(sessionId, registration.socketNonce))
      : undefined;
    if (registration.responder === "relay" && !socket) return undefined;
    if (registration.responder === "managed" && registration.socketNonce) return undefined;
    const owner = this.owner(sessionId);
    let reference = registration.reference;
    if (reference) {
      const bound = parseBoundCrossHostThreadReference(reference);
      if (
        !bound ||
        this.responder(registration.targetThreadId, reference) !== registration.responder ||
        bound.owner !== owner ||
        bound.sourceHostId !== registration.sourceHostId ||
        bound.sourceThreadId !== registration.sourceThreadId ||
        bound.grantId !== registration.grantId
      )
        return undefined;
    } else {
      const bound = {
        sourceHostId: registration.sourceHostId,
        sourceThreadId: registration.sourceThreadId,
        grantId: registration.grantId,
        brokerEpoch: this.epoch,
        owner,
        responder: registration.responder,
      };
      reference = encodeBoundCrossHostThreadReference({
        ...bound,
        proof: this.proof(registration.targetThreadId, bound),
      });
    }
    // Managed references are delivered only to the native renderer that
    // registered the exact reference; they can never become relay bindings.
    if (registration.responder === "managed") return reference;
    const now = Date.now();
    for (const [key, binding] of this.bindings) {
      if (binding.expiresAt <= now) this.bindings.delete(key);
    }
    const key = bindingKey(registration.targetThreadId, reference);
    if (socket!.retired || socket!.superseded.has(key)) return undefined;
    const previous = this.bindings.get(key);
    if (!previous && this.bindings.size >= MAX_BINDINGS) return undefined;
    // A delayed refresh from an overlapping older socket must not reclaim a
    // receipt after its replacement has bound it, even after that replacement
    // disconnects. Bound the remembered receipts per old socket by retiring
    // further registrations on that socket if it falls too far behind.
    for (const other of this.sockets.values()) {
      if (other.sessionId !== sessionId || other.generation >= socket!.generation || other.retired)
        continue;
      if (other.superseded.size >= MAX_BINDINGS) {
        other.retired = true;
        other.superseded.clear();
      } else {
        other.superseded.add(key);
      }
    }
    this.bindings.set(key, { socket: socket!, registration, expiresAt: now + registration.ttlMs });
    return reference;
  }

  hasBinding(targetThreadId: string, reference: string): boolean {
    const binding = this.bindings.get(bindingKey(targetThreadId, reference));
    return Boolean(
      binding &&
      binding.expiresAt > Date.now() &&
      this.sockets.get(socketKey(binding.socket.sessionId, binding.socket.nonce)) ===
        binding.socket,
    );
  }

  async read(
    targetThreadId: string,
    request: AppCrossHostThreadReadRequest,
    signal?: AbortSignal,
  ): Promise<AppCrossHostThreadReadResult> {
    const binding = this.bindings.get(bindingKey(targetThreadId, request.threadId));
    if (!binding || !this.hasBinding(targetThreadId, request.threadId))
      throw new CrossHostReadRelayError("unavailable");
    if (signal?.aborted) throw new CrossHostReadRelayError("cancelled");
    if (this.pending.size >= MAX_PENDING_READS) throw new CrossHostReadRelayError("unavailable");
    const { registration, socket } = binding;
    const frame: CrossHostReadRelayRequest = {
      type: "cross-host-read-request",
      requestId: randomUUID(),
      targetThreadId,
      reference: request.threadId,
      sourceHostId: registration.sourceHostId,
      sourceThreadId: registration.sourceThreadId,
      grantId: registration.grantId,
      timeoutMs: APP_CROSS_HOST_THREAD_READ_TIMEOUT_MS,
      ...(request.limit !== undefined ? { limit: request.limit } : {}),
      ...(request.before !== undefined ? { before: request.before } : {}),
      ...(request.maxChars !== undefined ? { maxChars: request.maxChars } : {}),
    };
    return new Promise((resolve, reject) => {
      let settled = false;
      const cancel = (code: "cancelled" | "timeout") => {
        if (settled) return;
        try {
          socket.send({
            type: "cross-host-read-cancel",
            requestId: frame.requestId,
            grantId: frame.grantId,
          });
        } catch {
          // A disconnected socket cannot receive cancellation; settle locally.
        }
        settle(new CrossHostReadRelayError(code));
      };
      const onAbort = () => cancel("cancelled");
      const timer = setTimeout(() => cancel("timeout"), APP_CROSS_HOST_THREAD_READ_TIMEOUT_MS);
      timer.unref?.();
      const settle = (result: AppCrossHostThreadReadResult | CrossHostReadRelayError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(frame.requestId);
        if (result instanceof CrossHostReadRelayError) reject(result);
        else resolve(result);
      };
      this.pending.set(frame.requestId, { socket, frame, settle });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      else {
        try {
          if (!socket.send(frame)) settle(new CrossHostReadRelayError("unavailable"));
        } catch {
          settle(new CrossHostReadRelayError("unavailable"));
        }
      }
    });
  }

  respond(sessionId: string, nonce: string, input: unknown): void {
    const parsed = crossHostReadRelayResultSchema.safeParse(input);
    if (!parsed.success) return;
    const result = parsed.data;
    const pending = this.pending.get(result.requestId);
    if (
      !pending ||
      pending.socket !== this.sockets.get(socketKey(sessionId, nonce)) ||
      pending.frame.targetThreadId !== result.targetThreadId ||
      pending.frame.reference !== result.reference ||
      pending.frame.grantId !== result.grantId
    )
      return;
    if (Buffer.byteLength(JSON.stringify(result), "utf8") > CROSS_HOST_READ_RELAY_MAX_FRAME_BYTES) {
      pending.settle(new CrossHostReadRelayError("500"));
      return;
    }
    if (result.outcome.status === "error") {
      pending.settle(new CrossHostReadRelayError(result.outcome.code));
      return;
    }
    const page = result.outcome.page;
    if (
      page.threadId !== pending.frame.reference ||
      page.messageCount !== page.items.length ||
      page.items.length > (pending.frame.limit ?? 30) ||
      page.items.some(
        (item) =>
          item.type !== `${item.role}_message` ||
          (item.text?.length ?? 0) > (pending.frame.maxChars ?? 2_000) + 1,
      ) ||
      (page.items.length === 0 && page.nextCursor !== undefined) ||
      (page.nextCursor !== undefined &&
        pending.frame.before !== undefined &&
        page.nextCursor >= pending.frame.before)
    ) {
      pending.settle(new CrossHostReadRelayError("500"));
      return;
    }
    pending.settle(page);
  }
}
