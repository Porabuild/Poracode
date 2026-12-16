import { z } from "zod";
import type { AsyncDatabaseWrites } from "./asyncWrites";
import {
  RuntimePersistenceUnknownThreadError,
  type RuntimeContaminationReason,
} from "./runtimePersistenceTypes";

export interface RuntimeGapWrite {
  threadId: string;
  reason: RuntimeContaminationReason;
  refusedEvents: number;
  refusedBytes: number;
  renewEpisode?: boolean;
}

type EpochWriter = Pick<AsyncDatabaseWrites, "isReady" | "required" | "executeOp">;

const missingThreads = z.array(z.string());

/** The session is bound to the writer that armed it. A dead owner can
 * never hand its queued work to a replacement process. */
export class NativeRuntimeEpoch {
  private batch: { ids: Set<string>; receipt: Promise<void> } | undefined;
  private readonly touched = new Set<string>();
  private readonly touching = new Map<string, Promise<void>>();
  private readonly recording = new Map<string, { receipt: Promise<void> }>();
  private retiring = false;
  private closed = false;

  private constructor(
    private readonly writer: EpochWriter,
    readonly epoch: number,
  ) {}

  static async arm(writer: EpochWriter): Promise<NativeRuntimeEpoch> {
    if (!writer.required) throw new Error("Runtime evidence requires a managed writer.");
    let receipt: unknown;
    try {
      receipt = await writer.executeOp("prepare_runtime_epoch", {});
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "unknown-op")) throw error;
      throw new Error(
        "Incompatible poracode-hostd. Rebuild the native host or reinstall Poracode.",
        { cause: error },
      );
    }
    const epoch = z.number().int().positive().parse(receipt);
    return new NativeRuntimeEpoch(writer, epoch);
  }

  hasTouch(id: string): boolean {
    return !this.retiring && this.writer.isReady && this.touched.has(id);
  }

  forget(id: string): void {
    // An in-flight receipt for a deleted thread cannot cover a reused id.
    this.touching.delete(id);
    this.recording.delete(id);
    this.touched.delete(id);
  }

  /** A batched touch may legitimately omit deleted ids. A launch needs
   * positive evidence for its own id before a provider may start. */
  prepareLaunch(id: string): Promise<void> | undefined {
    if (this.hasTouch(id)) return;
    return Promise.resolve(this.prepare([id])).then(() => {
      if (!this.hasTouch(id)) throw new RuntimePersistenceUnknownThreadError(id);
    });
  }

  /** A hot thread stays synchronous. Coalesce cold ids in one transaction
   * and share the receipt with any simultaneous launch or first delivery. */
  prepare(ids: readonly string[]): Promise<void> | undefined {
    if (this.retiring || !this.writer.isReady)
      return Promise.reject(new Error("Runtime evidence writer unavailable."));
    if (ids.length === 0 || (ids.length === 1 && this.touched.has(ids[0]!))) return;
    const joins = new Set<Promise<void>>();
    for (const id of ids) {
      if (this.touched.has(id)) continue;
      let receipt = this.touching.get(id);
      if (!receipt) {
        const batch = (this.batch ??= this.scheduleBatch());
        batch.ids.add(id);
        receipt = batch.receipt;
        this.touching.set(id, receipt);
      }
      joins.add(receipt);
    }
    if (!joins.size) return;
    if (joins.size === 1) return joins.values().next().value;
    return Promise.all(joins).then(() => {});
  }

  /** All launches in this turn share one SQLite commit. A delete before
   * posting invalidates that id without cancelling unrelated launches. */
  private scheduleBatch() {
    const ids = new Set<string>();
    const receipt: Promise<void> = Promise.resolve()
      .then(async () => {
        this.batch = undefined;
        const threadIds = [...ids].filter((id) => this.touching.get(id) === receipt);
        if (!threadIds.length) return;
        const result = await this.writer.executeOp("touch_runtime_threads", {
          currentEpoch: this.epoch,
          threadIds,
        });
        const missing = new Set(missingThreads.parse(result));
        for (const id of threadIds) {
          if (this.touching.get(id) === receipt && !missing.has(id)) this.touched.add(id);
        }
      })
      .finally(() => {
        for (const id of ids) if (this.touching.get(id) === receipt) this.touching.delete(id);
      });
    return { ids, receipt };
  }

  /** Posting is synchronous, so later writer requests cannot overtake a
   * refusal. The caller tracks failed receipts in its bounded reserve. */
  record(gap: RuntimeGapWrite, settled: (error?: unknown) => void): void {
    if (this.retiring) throw new Error("Runtime evidence is closing.");
    // Only deletion retires the whole chain. A late failure must never
    // attach a pending obligation to a new thread with the same id.
    const chain = this.recording.get(gap.threadId) ?? { receipt: Promise.resolve() };
    const finish = (error?: unknown) => {
      if (this.recording.get(gap.threadId) === chain) settled(error);
    };
    const write = this.writer
      .executeOp("record_runtime_gap", { ...gap, currentEpoch: this.epoch })
      .then((epoch) => {
        if (epoch !== this.epoch) throw new Error("Invalid runtime gap receipt.");
      })
      .then(() => finish(), finish);
    const receipt = Promise.all([chain.receipt, write]).then(() => {
      if (this.recording.get(gap.threadId) === chain && chain.receipt === receipt)
        this.recording.delete(gap.threadId);
    });
    chain.receipt = receipt;
    this.recording.set(gap.threadId, chain);
  }

  pending(id: string): Promise<void> | undefined {
    return this.recording.get(id)?.receipt;
  }

  async drain(): Promise<void> {
    await Promise.allSettled(this.touching.values());
    while (this.recording.size)
      await Promise.all([...this.recording.values()].map((chain) => chain.receipt));
  }

  async close(pending: readonly RuntimeGapWrite[]): Promise<void> {
    if (this.closed) return;
    this.retiring = true;
    const epoch = await this.writer.executeOp("close_runtime_epoch", {
      currentEpoch: this.epoch,
      pending,
    });
    if (epoch !== this.epoch) throw new Error("Invalid runtime close receipt.");
    this.closed = true;
    this.touched.clear();
  }
}
