import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { IWindowsPtyForkOptions } from "node-pty";
import {
  EXECD_FRAME_MAX_BYTES,
  EXECD_SERVICE_PROTOCOL_VERSION,
  execdServiceRequestSchema,
  parseExecdServiceReply,
  type ExecdAuthority,
  type ExecdServiceReply,
  type ExecdServiceRequest,
} from "@/shared/contracts/execd";
import { ptyBootstrapEnvironment } from "./windowsPtyJob";
import { ExecdWindowsPty } from "./execdWindowsPty";
import type { ControlledPtyExecution } from "./managedPty";

type Ready = Extract<ExecdServiceReply, { type: "service-ready" }>;
type Barrier = Extract<ExecdServiceReply, { type: "epoch-barrier" }>;
type Opened = Extract<ExecdServiceReply, { type: "epoch-opened" }>;
type Inventory = Extract<ExecdServiceReply, { type: "inventory" }>;
type ExecutionReply = Extract<ExecdServiceReply, { executionGenerationId: string }>;
type ExecutionRequest = Extract<ExecdServiceRequest, { executionGenerationId: string }>;
type ExecutionBody<T = ExecutionRequest> = T extends ExecutionRequest
  ? Omit<
      T,
      | "v"
      | "serviceNonce"
      | "rootId"
      | "operationId"
      | "operationSeq"
      | "executionGenerationId"
      | "leaseId"
      | "streamGenerationId"
    >
  : never;

// Matches the native service-ready and build-time hello capability order.
const SERVICE_CAPABILITIES = [
  "windows-conpty-v2",
  "executor-inventory-v2",
  "epoch-barrier-v1",
  "named-job-custody-v1",
];

class ExecutorStoreBusy extends Error {}

/** One private child and one authenticated control channel per supervisor boot. */
export class ExecdExecutorService {
  private nonce = randomBytes(24).toString("hex");
  private ready = Promise.withResolvers<Ready>();
  private stopped = Promise.withResolvers<number | null>();
  private readonly children = new Map<string, ExecdWindowsPty>();
  private child: ChildProcessWithoutNullStreams | undefined;
  private rootId: string | undefined;
  private authority: ExecdAuthority | undefined;
  private offered: ExecdAuthority | undefined;
  private starting: Promise<Ready | undefined> | undefined;
  private pending:
    | {
        type: ExecdServiceReply["type"];
        resolve(value: ExecdServiceReply): void;
        reject(error: Error): void;
      }
    | undefined;
  private readonly parts: Buffer[] = [];
  private frameBytes = 0;
  private controlBytes = 0;
  private readonly controlWaiters = new Set<() => boolean>();
  private drainingControls = false;
  private failure: Error | undefined;
  private stopping = false;
  private childClosed = false;
  private readySeen = false;
  private startupBusy = false;
  private shutdownAcknowledged = false;
  private failureTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly resolveExecutable: () => string | undefined) {
    void this.ready.promise.catch(() => {});
  }

  get selected(): boolean {
    return this.starting !== undefined;
  }

  prepare(authority: ExecdAuthority, storeMode: "create" | "open"): Promise<Ready | undefined> {
    if (this.starting) {
      if (this.rootId !== authority.rootId) throw new Error("Executor root identity changed.");
      return this.starting;
    }
    const executable = this.resolveExecutable();
    if (!executable) return Promise.resolve(undefined);
    const stateDir = process.env.PORACODE_EXECD_STATE_DIR;
    if (!stateDir || !isAbsolute(stateDir))
      throw new Error("Executor state directory is unavailable.");
    const exists = existsSync(join(stateDir, "custody.sqlite3"));
    if (storeMode === "create" && exists) storeMode = "open";
    else if (storeMode === "open" && !exists)
      throw new Error("Witnessed executor store is missing.");
    this.rootId = authority.rootId;
    this.starting = this.start(executable, storeMode, stateDir);
    return this.starting;
  }

  private async start(
    executable: string,
    storeMode: "create" | "open",
    stateDir: string,
  ): Promise<Ready> {
    for (let attempt = 0; ; attempt++) {
      try {
        if (attempt > 0) {
          if (!existsSync(join(stateDir, "custody.sqlite3")))
            throw new Error("Witnessed executor store is missing.");
          this.nonce = randomBytes(24).toString("hex");
          this.ready = Promise.withResolvers<Ready>();
          void this.ready.promise.catch(() => {});
          this.stopped = Promise.withResolvers<number | null>();
          this.childClosed = false;
          this.startupBusy = false;
        }
        return await this.startAttempt(executable, storeMode, stateDir);
      } catch (error) {
        if (
          error instanceof ExecutorStoreBusy &&
          attempt === 0 &&
          storeMode === "open" &&
          !this.failure
        )
          continue;
        const failure =
          error instanceof Error ? error : new Error("Executor service could not start.");
        this.fail(failure);
        throw failure;
      }
    }
  }

  private async startAttempt(
    executable: string,
    storeMode: "create" | "open",
    stateDir: string,
  ): Promise<Ready> {
    const child = spawn(executable, ["--serve", this.nonce, this.rootId!, storeMode, stateDir], {
      env: ptyBootstrapEnvironment(process.env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    child.stdout.on("data", (chunk: Buffer) => this.receiveBytes(chunk));
    child.stderr.resume();
    child.once("error", () => this.fail(new Error("Executor service could not start.")));
    for (const stream of [child.stdin, child.stdout, child.stderr])
      stream.on("error", () => this.fail(new Error("Executor service pipe failed.")));
    child.once("close", (code) => {
      this.childClosed = true;
      clearTimeout(this.failureTimer);
      if (this.startupBusy && !this.failure && !this.readySeen && code === 1 && !this.frameBytes)
        this.ready.reject(new ExecutorStoreBusy("Executor service store remained busy."));
      else if (!this.stopping || this.children.size > 0 || !this.shutdownAcknowledged || code !== 0)
        this.fail(new Error("Executor service closed without confirmed retirement."));
      this.stopped.resolve(code);
    });
    const timer = setTimeout(
      () => this.fail(new Error("Executor service ready timed out.")),
      20_000,
    );
    timer.unref?.();
    try {
      return await this.ready.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  async offer(authority: ExecdAuthority): Promise<Barrier> {
    this.assertAuthority(authority);
    this.authority = undefined;
    this.offered = undefined;
    const reply = await this.request("epoch-barrier", { ...authority, type: "epoch-offer" });
    if (
      reply.type !== "epoch-barrier" ||
      reply.rootEpoch !== authority.rootEpoch ||
      reply.authorityInstanceId !== authority.authorityInstanceId
    )
      throw new Error("Executor barrier authority differs.");
    this.offered = authority;
    return reply;
  }

  async open(authority: ExecdAuthority): Promise<Opened> {
    this.assertAuthority(authority);
    if (!this.offered || JSON.stringify(this.offered) !== JSON.stringify(authority))
      throw new Error("Executor epoch was not offered.");
    const reply = await this.request("epoch-opened", { ...authority, type: "epoch-open" });
    if (
      reply.type !== "epoch-opened" ||
      reply.rootEpoch !== authority.rootEpoch ||
      reply.authorityInstanceId !== authority.authorityInstanceId
    )
      throw new Error("Executor opened authority differs.");
    this.authority = authority;
    return reply;
  }

  async inventory(authority: ExecdAuthority): Promise<Inventory> {
    this.assertAuthority(authority);
    if (JSON.stringify(this.authority ?? this.offered) !== JSON.stringify(authority))
      throw new Error("Executor inventory authority differs.");
    const reply = await this.request("inventory", { ...authority, type: "inventory" });
    if (
      reply.type !== "inventory" ||
      reply.rootEpoch !== authority.rootEpoch ||
      reply.authorityInstanceId !== authority.authorityInstanceId
    )
      throw new Error("Executor inventory authority differs.");
    return reply;
  }

  openPty(
    command: string,
    args: string[],
    options: IWindowsPtyForkOptions,
    execution: ControlledPtyExecution,
  ): ExecdWindowsPty {
    if (!this.authority || this.failure || this.stopping)
      throw new Error("Executor authority is not open.");
    if (this.children.has(execution.executionGenerationId))
      throw new Error("Executor generation is already in use.");
    const pty = new ExecdWindowsPty(command, args, options, this, execution, this.authority);
    this.children.set(execution.executionGenerationId, pty);
    return pty;
  }

  sendExecution(
    execution: ControlledPtyExecution,
    body: ExecutionBody,
    callback?: () => void,
  ): boolean {
    if (!this.authority || this.failure || this.stopping)
      throw new Error("Executor authority is not open.");
    return this.send(
      {
        ...body,
        operationId: execution.operationId,
        operationSeq: execution.operationSeq,
        executionGenerationId: execution.executionGenerationId,
        leaseId: execution.leaseId,
        streamGenerationId: 1,
      },
      callback,
    );
  }

  waitForControl(retry: () => boolean): void {
    this.controlWaiters.add(retry);
  }

  cancelControlWait(retry: () => boolean): void {
    if (this.controlWaiters.delete(retry)) this.drainControls();
  }

  private drainControls(): void {
    if (this.drainingControls || this.failure) return;
    this.drainingControls = true;
    try {
      for (const retry of this.controlWaiters) {
        if (!retry()) break;
        this.controlWaiters.delete(retry);
      }
    } finally {
      this.drainingControls = false;
    }
  }

  forget(execution: ControlledPtyExecution, pty: ExecdWindowsPty): void {
    if (this.children.get(execution.executionGenerationId) === pty)
      this.children.delete(execution.executionGenerationId);
  }

  async shutdown(): Promise<void> {
    if (!this.child) return;
    if (this.children.size > 0) throw new Error("Executor executions remain unretired.");
    if (this.failure) throw new Error("Executor service shutdown was not confirmed.");
    const authority = this.authority ?? this.offered;
    if (!authority) {
      this.fail(new Error("Executor service shutdown authority is unavailable."));
      throw new Error("Executor service shutdown was not confirmed.");
    }
    this.stopping = true;
    await this.request("shutdown-complete", { ...authority, type: "shutdown" });
    this.child.stdin.end();
    const deadline = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      this.child?.kill();
      deadline.reject(new Error("Executor service shutdown timed out."));
    }, 5_000);
    timer.unref?.();
    try {
      const code = await Promise.race([this.stopped.promise, deadline.promise]);
      if (code !== 0 || this.failure || !this.shutdownAcknowledged)
        throw new Error("Executor service shutdown was not confirmed.");
    } finally {
      clearTimeout(timer);
    }
  }

  private assertAuthority(authority: ExecdAuthority): void {
    if (this.failure || !this.child || !this.readySeen || this.rootId !== authority.rootId)
      throw new Error("Executor service is unavailable for this authority.");
  }

  private async request(
    type: ExecdServiceReply["type"],
    frame: Record<string, unknown>,
  ): Promise<ExecdServiceReply> {
    if (this.pending) throw new Error("Executor service request is already in progress.");
    const result = Promise.withResolvers<ExecdServiceReply>();
    this.pending = { type, resolve: result.resolve, reject: result.reject };
    const timer = setTimeout(
      () => this.fail(new Error("Executor service request timed out.")),
      10_000,
    );
    timer.unref?.();
    const send = () => {
      try {
        if (!this.send(frame as Omit<ExecdServiceRequest, "v" | "serviceNonce" | "rootId">))
          return false;
      } catch {
        this.fail(new Error("Executor service control send failed."));
      }
      return true;
    };
    try {
      if (!send()) this.waitForControl(send);
      return await result.promise;
    } finally {
      clearTimeout(timer);
      this.cancelControlWait(send);
      this.pending = undefined;
    }
  }

  private send(body: Record<string, unknown>, callback?: () => void): boolean {
    const child = this.child;
    const parsed = execdServiceRequestSchema.safeParse({
      ...body,
      v: EXECD_SERVICE_PROTOCOL_VERSION,
      serviceNonce: this.nonce,
      rootId: this.rootId,
    });
    if (!parsed.success || !child || !child.stdin.writable || child.stdin.destroyed || this.failure)
      throw new Error("Executor service request is invalid or disconnected.");
    const data = `${JSON.stringify(parsed.data)}\n`;
    const size = Buffer.byteLength(data);
    if (size > EXECD_FRAME_MAX_BYTES)
      throw new Error("Executor service control frame exceeds its limit.");
    if (
      (!this.drainingControls && this.controlWaiters.size > 0) ||
      this.controlBytes + size > EXECD_FRAME_MAX_BYTES
    )
      return false;
    this.controlBytes += size;
    try {
      child.stdin.write(data, (error) => {
        this.controlBytes -= size;
        if (error) this.fail(new Error("Executor service control send failed."));
        else {
          callback?.();
          this.drainControls();
        }
      });
    } catch (error) {
      this.controlBytes -= size;
      this.fail(new Error("Executor service control send failed."));
      throw error;
    }
    return true;
  }

  private receiveBytes(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length && !this.failure) {
      if (this.startupBusy)
        return this.fail(new Error("Executor service protocol or identity differs."));
      const end = chunk.indexOf(10, offset);
      const part = chunk.subarray(offset, end < 0 ? chunk.length : end);
      this.frameBytes += part.length;
      if (this.frameBytes >= EXECD_FRAME_MAX_BYTES)
        return this.fail(new Error("Executor service frame exceeds its limit."));
      this.parts.push(part);
      if (end < 0) return;
      const bytes = Buffer.concat(this.parts, this.frameBytes);
      this.parts.length = 0;
      this.frameBytes = 0;
      offset = end + 1;
      try {
        this.receive(parseExecdServiceReply(bytes));
      } catch {
        this.fail(new Error("Executor service protocol or identity differs."));
      }
    }
  }

  private receive(frame: ExecdServiceReply): void {
    if (frame.rootId !== this.rootId || frame.serviceNonce !== this.nonce)
      throw new Error("Executor service identity differs.");
    if (frame.type === "service-ready") {
      if (
        this.readySeen ||
        frame.pid !== this.child?.pid ||
        frame.arch !== process.arch ||
        frame.capabilities.length !== SERVICE_CAPABILITIES.length ||
        !SERVICE_CAPABILITIES.every((capability, index) => frame.capabilities[index] === capability)
      )
        throw new Error("Executor service process differs.");
      this.readySeen = true;
      this.ready.resolve(frame);
      return;
    }
    if ("executionGenerationId" in frame) {
      const pty = this.children.get(frame.executionGenerationId);
      if (!pty || !pty.matches(frame as ExecutionReply))
        throw new Error("Executor execution identity differs.");
      pty.receive(frame as ExecutionReply);
      return;
    }
    if (frame.type === "error") {
      if (!this.readySeen && frame.code === "control" && frame.detail === "executor store busy") {
        this.startupBusy = true;
        return;
      }
      throw new Error("Executor service rejected a request.");
    }
    if (!this.pending || frame.type !== this.pending.type)
      throw new Error("Unexpected executor service reply.");
    if (frame.type === "shutdown-complete") this.shutdownAcknowledged = true;
    this.pending.resolve(frame);
  }

  fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.controlWaiters.clear();
    this.ready.reject(error);
    this.pending?.reject(error);
    for (const pty of this.children.values()) pty.serviceFailed(error);
    this.child?.stdin.end();
    if (this.child && !this.childClosed) {
      this.failureTimer = setTimeout(() => this.child?.kill(), 8_000);
      this.failureTimer.unref?.();
    }
  }
}
