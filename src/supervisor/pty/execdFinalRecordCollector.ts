import { StringDecoder } from "node:string_decoder";
import type { ExecdServiceReply } from "@/shared/contracts/execd";
import {
  registerManagedPty,
  type ControlledPtyExecution,
  type IPty,
  type ManagedPtyCustody,
} from "./managedPty";
import type { ExecdExecutorService, ExecdPtyOutputFrame } from "./execdExecutorService";
import {
  scanUtf8CommitHighWater,
  utf8ScanInitialState,
  type Utf8ScanState,
} from "./utf8StreamBoundary";

type ExecutionReply =
  | Exclude<Extract<ExecdServiceReply, { executionGenerationId: string }>, { type: "output" }>
  | ExecdPtyOutputFrame;

export interface FinalRecordCollectorInput {
  execution: ControlledPtyExecution;
  rootId: string;
  streamGenerationId: string;
  startByte: number;
  finalToByte: number;
  exitCode: number;
}

/**
 * Read-only pty stand-in for the tail of an execution that died while the host
 * was disconnected. It consumes collect-final replay frames through the same
 * decode/scan/commit path as ExecdWindowsPty so thread output, the durable
 * ledger, and the executor acknowledgement are all driven by one pipeline.
 */
export class ExecdFinalRecordCollector implements IPty, ManagedPtyCustody {
  private readonly closedResult = Promise.withResolvers<void>();
  readonly closed = this.closedResult.promise;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<
    (event: { exitCode: number; signal?: number }) => void
  >();
  private readonly decoder = new StringDecoder("utf8");
  private readonly scanState: Utf8ScanState = utf8ScanInitialState();
  private outputCursor: number;
  private commitHighWaterByte: number;
  private finished = false;
  started = false;

  constructor(
    private readonly service: ExecdExecutorService,
    readonly input: FinalRecordCollectorInput,
  ) {
    this.outputCursor = input.startByte;
    this.commitHighWaterByte = input.startByte;
    registerManagedPty(this, this);
  }

  get pid(): number {
    return 0;
  }
  get cols(): number {
    return 80;
  }
  get rows(): number {
    return 24;
  }
  get process(): string {
    return "recovered-output";
  }
  get exitConfirmed(): boolean {
    return this.finished;
  }
  get handleFlowControl(): boolean {
    return false;
  }
  set handleFlowControl(_enabled: boolean) {}

  streamCommit(): {
    executionGenerationId: string;
    streamGenerationId: string;
    scopeKey: string;
    rootId: string;
    highWaterByte: number;
  } {
    return {
      executionGenerationId: this.input.execution.executionGenerationId,
      streamGenerationId: this.input.streamGenerationId,
      scopeKey: this.input.execution.scopeKey,
      rootId: this.input.rootId,
      highWaterByte: this.commitHighWaterByte,
    };
  }

  readonly onData: IPty["onData"] = (listener) => {
    this.dataListeners.add(listener);
    return { dispose: () => this.dataListeners.delete(listener) };
  };
  readonly onExit: IPty["onExit"] = (listener) => {
    this.exitListeners.add(listener);
    return { dispose: () => this.exitListeners.delete(listener) };
  };

  matches(frame: ExecutionReply): boolean {
    return (
      frame.operationId === this.input.execution.operationId &&
      frame.operationSeq === this.input.execution.operationSeq &&
      frame.executionGenerationId === this.input.execution.executionGenerationId
    );
  }

  receive(frame: ExecutionReply): void {
    if (this.finished || frame.type !== "output" || !this.matches(frame)) return;
    // Binary replay frames stay raw views; NDJSON replay frames are base64.
    const bytes = typeof frame.data === "string" ? Buffer.from(frame.data, "base64") : frame.data;
    if (
      (typeof frame.data === "string" && bytes.toString("base64") !== frame.data) ||
      frame.toByte - frame.fromByte !== bytes.length ||
      frame.fromByte < this.input.startByte ||
      frame.toByte > this.input.finalToByte
    ) {
      this.service.fail(new Error("Executor final-record replay frame is invalid."));
      return;
    }
    if (frame.toByte <= this.outputCursor) return;
    const skip = this.outputCursor - frame.fromByte;
    if (skip < 0) {
      this.service.fail(new Error("Executor final-record replay has a byte gap."));
      return;
    }
    const chunk = skip ? bytes.subarray(skip) : bytes;
    const from = frame.fromByte + skip;
    this.outputCursor = frame.toByte;
    const cleanPosition = scanUtf8CommitHighWater(chunk, from, this.scanState);
    if (cleanPosition !== -1) this.commitHighWaterByte = cleanPosition;
    const decoded = this.decoder.write(chunk);
    if (decoded) for (const listener of this.dataListeners) listener(decoded);
    if (this.outputCursor >= this.input.finalToByte) this.finish();
  }

  close(): Promise<void> {
    if (!this.finished) {
      this.finished = true;
      this.service.forgetCollector(this.input.execution.executionGenerationId, this);
      this.closedResult.resolve();
      this.dataListeners.clear();
      this.exitListeners.clear();
    }
    return this.closedResult.promise;
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    // End-of-stream resolves every byte the decoder still holds, so the whole
    // final range becomes durably committed before the last text event leaves.
    this.commitHighWaterByte = this.input.finalToByte;
    this.scanState.needed = 0;
    const tail = this.decoder.end();
    if (tail) for (const listener of this.dataListeners) listener(tail);
    this.service.forgetCollector(this.input.execution.executionGenerationId, this);
    for (const listener of this.exitListeners) listener({ exitCode: this.input.exitCode });
    this.closedResult.resolve();
    this.dataListeners.clear();
    this.exitListeners.clear();
  }

  write(_data: string | Buffer): void {}
  resize(_columns: number, _rows: number): void {}
  clear(): void {}
  pause(): void {}
  resume(): void {}
  kill(): void {}
}
