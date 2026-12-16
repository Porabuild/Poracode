export const MAX_CODEX_PENDING_INPUT_BYTES = 64 * 1024 * 1024 + 64 * 1024;

/** Bounds prepared Codex request frame bytes queued for one child. */
export class CodexRpcQueueBudget {
  private readonly reservations = new Map<string, number>();
  private reservedBytes = 0;

  constructor(private readonly limitBytes: number) {}

  reserve(callId: string, bytes: number, limitBytes = this.limitBytes): Error | undefined {
    if (this.reservations.has(callId)) {
      return new Error("Codex app-server pending request limit reached.");
    }
    if (
      !Number.isSafeInteger(bytes) ||
      bytes <= 0 ||
      bytes > limitBytes ||
      this.reservedBytes + bytes > limitBytes
    ) {
      return new Error("Codex app-server pending request byte limit reached.");
    }
    this.reservations.set(callId, bytes);
    this.reservedBytes += bytes;
    return undefined;
  }

  release(callId: string): void {
    const reservation = this.reservations.get(callId);
    if (!reservation) return;
    this.reservations.delete(callId);
    this.reservedBytes -= reservation;
  }

  clear(): void {
    this.reservations.clear();
    this.reservedBytes = 0;
  }

  get bytes(): number {
    return this.reservedBytes;
  }
}
