import type { NativeRuntimeEpoch } from "@/host/db/nativeRuntimeEpoch";
import type { SupervisorClient, SupervisorClientOptions } from "@/host/supervisor/SupervisorClient";
import type { SupervisorEvent } from "@/shared/ipc";

function threadIds(event: SupervisorEvent): string[] {
  switch (event.type) {
    case "thread-runtime-event":
      return [event.threadId];
    case "thread-runtime-events":
      return event.events.length ? [event.threadId] : [];
    case "thread-runtime-events-multi":
      return [...new Set(event.batches.filter((b) => b.events.length).map((b) => b.threadId))];
    default:
      return [];
  }
}

/** Preserve the supervisor's delivery order across cold thread touches.
 * The normal pre-launched path stays synchronous. The sender retains its
 * canonical credit until a refused envelope has a storage outcome. */
export class HostRuntimeIngress {
  private retired = false;
  private tail: Promise<void> | undefined;
  constructor(private readonly epoch?: NativeRuntimeEpoch) {}

  private dispatch(ids: string[], apply: () => void): void {
    if (this.retired) return;
    if (!this.epoch || (!this.tail && !ids.length)) {
      apply();
      return;
    }
    const epoch = this.epoch;
    const prepare = ids.length
      ? epoch.prepare(ids)?.catch((error) => {
          // Never silently drop an envelope. Admission rejects an unconfirmed
          // touch and records the refusal through the normal health policy.
          console.error("[backend] runtime touch failed:", error);
        })
      : undefined;
    const run = (): Promise<void> | undefined => {
      apply();
      return this.receipts(ids);
    };
    const before = this.tail ? (prepare ? Promise.all([this.tail, prepare]) : this.tail) : prepare;
    const pending = before ? before.then(run) : run();
    if (!pending) return;
    const current = pending
      .catch((error) => console.error("[backend] runtime ingress failed:", error))
      .finally(() => {
        if (this.tail === current) this.tail = undefined;
      });
    this.tail = current;
  }

  events(apply: SupervisorClientOptions["onEvent"]): SupervisorClientOptions["onEvent"] {
    return (event, custody) => this.dispatch(threadIds(event), () => apply(event, custody));
  }

  admission(
    apply: NonNullable<SupervisorClientOptions["onCanonicalAdmission"]>,
  ): NonNullable<SupervisorClientOptions["onCanonicalAdmission"]> {
    return (message) =>
      this.dispatch(message.kind === "canonical-admission-delivery" ? [message.threadId] : [], () =>
        apply(message),
      );
  }

  private receipts(ids: string[]): Promise<void> | undefined {
    const epoch = this.epoch;
    if (!epoch || !ids.length) return;
    if (ids.length === 1) return epoch.pending(ids[0]!);
    const receipts = ids.map((id) => epoch.pending(id)).filter((p) => p !== undefined);
    return receipts.length ? Promise.all(receipts).then(() => {}) : undefined;
  }

  private afterReceipt(receipt: Promise<void> | undefined, ack: () => void): void {
    if (!receipt) {
      ack();
      return;
    }
    void receipt
      .then(ack)
      .catch((error) => console.error("[backend] runtime credit failed:", error));
  }

  acknowledge(event: SupervisorEvent, ack: () => void): void {
    this.afterReceipt(this.epoch ? this.receipts(threadIds(event)) : undefined, ack);
  }

  admissionClient(
    client: SupervisorClient,
  ): Pick<SupervisorClient, "getPeerCanonicalCapabilities" | "sendCanonicalAdmissionControl"> {
    if (!this.epoch) return client;
    return {
      getPeerCanonicalCapabilities: () => client.getPeerCanonicalCapabilities(),
      sendCanonicalAdmissionControl: (control) => {
        const receipt =
          control.control === "canonical-admission-resolved" && control.refusedEvents
            ? this.epoch?.pending(control.threadId)
            : undefined;
        this.afterReceipt(receipt, () => client.sendCanonicalAdmissionControl(control));
      },
    };
  }

  get pending(): Promise<void> | undefined {
    return this.tail;
  }

  /** Called only after the producer has joined. Already admitted deliveries
   * must still finish, even if a cold touch is outstanding. */
  retire(): Promise<void> {
    this.retired = true;
    return this.drain();
  }

  async drain(): Promise<void> {
    while (this.tail) await this.tail;
  }
}
