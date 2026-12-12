import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import {
  EXECD_BINARY_FRAME_HEADER_BYTES,
  EXECD_FRAME_MAX_BYTES,
  EXECD_SERVICE_PROTOCOL_VERSION,
  decodeExecdBinaryFrame,
  execdProvisioningSchema,
  execdServiceRequestSchema,
  parseExecdServiceReply,
  parseExecdTerminalOscFlag,
  type ExecdAuthority,
  type ExecdBinaryFrame,
  type ExecdProvisioning,
  type ExecdServiceReply,
  type ExecdServiceRequest,
} from "@/shared/contracts/execd";
/** Bootstrap-only environment for the executor child (no provider secrets). */
function ptyBootstrapEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (
      typeof value === "string" &&
      /^(?:path|systemroot|windir|comspec|pathext|temp|tmp|processor_architecture|number_of_processors|programfiles(?:\(x86\))?|programw6432|commonprogramfiles|os|userprofile|home|appdata|localappdata)$/iu.test(
        key,
      )
    )
      env[key] = value;
  }
  return env;
}
import { ExecdWindowsPty, type ExecdTerminalRuleOptions } from "./execdWindowsPty";
import {
  ExecdFinalRecordCollector,
  type FinalRecordCollectorInput,
} from "./execdFinalRecordCollector";
import type { ControlledPtyExecution, IWindowsPtyForkOptions } from "./managedPty";

type Ready = Extract<ExecdServiceReply, { type: "service-ready" }>;
type Challenge = Extract<ExecdServiceReply, { type: "server-challenge" }>;
type Barrier = Extract<ExecdServiceReply, { type: "barrier" }>;
type Opened = Extract<ExecdServiceReply, { type: "opened" }>;
type Inventory = Extract<ExecdServiceReply, { type: "inventory" }>;
/**
 * PTY output as delivered inside the supervisor. The binary wire path keeps
 * its raw payload view so nothing re-encodes or re-decodes it; legacy NDJSON
 * replies still carry canonical base64 text.
 */
export type ExecdPtyOutputFrame = Omit<Extract<ExecdServiceReply, { type: "output" }>, "data"> & {
  data: string | Uint8Array;
};
type BinaryOutput = Extract<ExecdBinaryFrame, { kind: "pty-output" }>;
type ExecutionReply =
  | Exclude<Extract<ExecdServiceReply, { executionGenerationId: string }>, { type: "output" }>
  | ExecdPtyOutputFrame;
type ExecutionRequest = Extract<ExecdServiceRequest, { executionGenerationId: string }>;
type ReadoptionRequest = Extract<ExecdServiceRequest, { type: "readopt" }>;
type Readopted = Extract<ExecdServiceReply, { type: "readopted" }>;
type ExecutionBody<T = ExecutionRequest> = T extends ExecutionRequest
  ? Omit<
      T,
      | "v"
      | "rootId"
      | "operationId"
      | "operationSeq"
      | "executionGenerationId"
      | "leaseId"
      | "streamGenerationId"
    >
  : never;

export interface ExecdServiceDirective {
  provisioning: ExecdProvisioning;
  incarnation: number;
  reconnect: boolean;
  expected?: { executorStoreId: string; pid: number; creationTicks: string; bootId: string };
}

class ExecutorStoreBusy extends Error {}

/** A root-scoped executor uses stdio only for provisioning and a private pipe for control. */
export class ExecdExecutorService {
  private ready = Promise.withResolvers<Ready>();
  private stopped = Promise.withResolvers<number | null>();
  private readonly children = new Map<string, ExecdWindowsPty>();
  private readonly streams = new Map<string, string>();
  private readonly executions = new Map<string, ControlledPtyExecution>();
  private readonly pendingAdoptions = new Map<
    string,
    {
      frames: (ExecutionReply | BinaryOutput)[];
      bytes: number;
      request: ReadoptionRequest;
      result?: Readopted | undefined;
    }
  >();
  private readonly collectors = new Map<string, ExecdFinalRecordCollector>();
  private barrier: Barrier | undefined;
  private child: ChildProcessWithoutNullStreams | undefined;
  private socket: Socket | undefined;
  private directive: ExecdServiceDirective | undefined;
  private rootId: string | undefined;
  private authority: ExecdAuthority | undefined;
  private offered: ExecdAuthority | undefined;
  private starting: Promise<Ready | undefined> | undefined;
  private readyFrame: Ready | undefined;
  private challenge: { frame: Challenge; bytes: Buffer } | undefined;
  private readonly serverNonces = new Set<string>();
  private readonly inbox: Array<{ frame: ExecdServiceReply; bytes: Buffer }> = [];
  private pending:
    | {
        resolve(value: { frame: ExecdServiceReply; bytes: Buffer }): void;
        reject(error: Error): void;
      }
    | undefined;
  private readonly wireParts: Buffer[] = [];
  private wireBytes = 0;
  private controlBytes = 0;
  private readonly controlWaiters = new Set<() => boolean>();
  private drainingControls = false;
  private failure: Error | undefined;
  private stopping = false;
  private childClosed = false;
  private startupBusy = false;
  private shutdownAcknowledged = false;
  private renewalTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly resolveExecutable: () => string | undefined,
    private readonly onConnectionLost?: () => void,
  ) {
    void this.ready.promise.catch(() => {});
  }

  get selected(): boolean {
    return this.starting !== undefined;
  }

  get disconnected(): boolean {
    return this.failure !== undefined;
  }

  prepare(
    authority: ExecdAuthority,
    storeMode: "create" | "open",
    directive?: ExecdServiceDirective,
  ): Promise<Ready | undefined> {
    if (this.starting) {
      if (this.rootId !== authority.rootId) throw new Error("Executor root identity changed.");
      return this.starting;
    }
    const executable = this.resolveExecutable();
    if (!executable) return Promise.resolve(undefined);
    if (
      !directive ||
      !execdProvisioningSchema.safeParse(directive.provisioning).success ||
      directive.provisioning.rootId !== authority.rootId ||
      directive.provisioning.storeMode !== storeMode ||
      !Number.isSafeInteger(directive.incarnation) ||
      directive.incarnation <= 0 ||
      (directive.reconnect && !directive.expected)
    )
      throw new Error("Executor provisioning is unavailable or invalid.");
    const stateDir = process.env.PORACODE_EXECD_STATE_DIR;
    if (!stateDir || !isAbsolute(stateDir))
      throw new Error("Executor state directory is unavailable.");
    const exists = existsSync(join(stateDir, "custody.sqlite3"));
    if (storeMode === "create" && exists) {
      storeMode = "open";
      directive = { ...directive, provisioning: { ...directive.provisioning, storeMode } };
    }
    if (storeMode === "open" && !exists) throw new Error("Witnessed executor store is missing.");
    this.rootId = authority.rootId;
    this.directive = directive;
    this.starting = directive.reconnect
      ? this.reconnect().catch(() => {
          const error = new Error("Executor service reconnection failed.");
          this.fail(error);
          throw error;
        })
      : this.start(executable, storeMode, stateDir);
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
          this.ready = Promise.withResolvers<Ready>();
          void this.ready.promise.catch(() => {});
          this.stopped = Promise.withResolvers<number | null>();
          this.childClosed = false;
          this.startupBusy = false;
        }
        return await this.startAttempt(executable, stateDir);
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

  private async startAttempt(executable: string, stateDir: string): Promise<Ready> {
    const terminalOsc = process.env.PORACODE_EXECD_TERMINAL_OSC;
    const child = spawn(executable, ["--serve", stateDir], {
      env: {
        ...ptyBootstrapEnvironment(process.env),
        // Opt in to binary reply framing. The executor answers newline
        // framing when it predates the codec, so mixed deployments still work;
        // replies are sniffed per frame on the receive side.
        PORACODE_EXECD_BINARY_FRAMING: process.env.PORACODE_EXECD_NDJSON === "1" ? "0" : "1",
        // Forward the structured OSC opt-in so the executor and the host agree
        // on whether `terminal-osc` frames replace the Node-side extractor.
        ...(parseExecdTerminalOscFlag(terminalOsc) ? { PORACODE_EXECD_TERMINAL_OSC: "1" } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
      // Avoid libuv's kill-on-close (Windows job object / POSIX process
      // group) so the custody daemon survives supervisor death and can be
      // readopted after a host restart.
      detached: true,
      windowsHide: true,
    });
    this.child = child;
    let boot = Buffer.alloc(0);
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.readyFrame) return this.fail(new Error("Unexpected executor bootstrap output."));
      boot = Buffer.concat([boot, chunk]);
      if (boot.length >= EXECD_FRAME_MAX_BYTES)
        return this.fail(new Error("Executor bootstrap frame exceeds its limit."));
      const end = boot.indexOf(10);
      if (end < 0) return;
      if (end !== boot.length - 1)
        return this.fail(new Error("Executor service protocol or identity differs."));
      try {
        const frame = parseExecdServiceReply(boot.subarray(0, end));
        if (
          frame.type === "error" &&
          frame.rootId === this.rootId &&
          frame.code === "control" &&
          frame.detail === "executor store busy"
        ) {
          this.startupBusy = true;
          return;
        }
        if (
          frame.type !== "service-ready" ||
          frame.rootId !== this.rootId ||
          frame.executorInstanceId !== this.directive?.provisioning.executorInstanceId ||
          frame.pid !== child.pid ||
          frame.arch !== process.arch
        )
          throw new Error("Executor identity differs.");
        this.readyFrame = frame;
        this.ready.resolve(frame);
      } catch {
        this.fail(new Error("Executor service protocol or identity differs."));
      }
    });
    child.stderr.resume();
    child.once("error", () => this.fail(new Error("Executor service could not start.")));
    child.stdin.on("error", () => this.fail(new Error("Executor provisioning failed.")));
    child.stdout.on("error", () => this.fail(new Error("Executor service pipe failed.")));
    child.stderr.on("error", () => this.fail(new Error("Executor service pipe failed.")));
    child.once("close", (code) => {
      this.childClosed = true;
      if (this.startupBusy && !this.failure && !this.readyFrame && code === 1)
        this.ready.reject(new ExecutorStoreBusy("Executor service store remained busy."));
      else if (!this.stopping || this.children.size > 0 || !this.shutdownAcknowledged || code !== 0)
        this.fail(new Error("Executor service closed without confirmed retirement."));
      this.stopped.resolve(code);
    });
    child.stdin.end(`${JSON.stringify(this.directive!.provisioning)}\n`);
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

  private async reconnect(): Promise<Ready> {
    const challenge = await this.connect();
    const expected = this.directive!.expected!;
    if (
      challenge.executorStoreId !== expected.executorStoreId ||
      challenge.pid !== expected.pid ||
      challenge.creationTicks !== expected.creationTicks ||
      challenge.bootId !== expected.bootId
    )
      throw new Error("Executor service identity differs.");
    const ready: Ready = {
      v: EXECD_SERVICE_PROTOCOL_VERSION,
      rootId: this.rootId!,
      type: "service-ready",
      executorVersion: challenge.executorVersion,
      protocolVersion: challenge.protocolVersion,
      platform:
        process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux",
      arch: process.arch === "arm64" ? "arm64" : "x64",
      executorInstanceId: challenge.executorInstanceId,
      executorStoreId: challenge.executorStoreId,
      pid: challenge.pid,
      creationTicks: challenge.creationTicks,
      bootId: challenge.bootId,
      highestAcceptedEpoch: challenge.highestAcceptedEpoch,
      highestAdmittedOperationSeq: challenge.highestAdmittedOperationSeq,
      capabilities: challenge.capabilities,
    };
    this.readyFrame = ready;
    return ready;
  }

  private async connect(): Promise<Challenge> {
    if (this.challenge) return this.challenge.frame;
    const socket = createConnection(this.directive!.provisioning.pipeEndpoint);
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.receiveBytes(chunk));
    socket.on("error", () => this.fail(new Error("Executor service pipe failed.")));
    socket.on("close", () => {
      if (!this.stopping && !this.failure)
        this.fail(new Error("Executor service pipe disconnected."));
    });
    const received = await this.next();
    const frame = received.frame;
    if (
      frame.type !== "server-challenge" ||
      frame.executorInstanceId !== this.directive!.provisioning.executorInstanceId ||
      frame.pipeEndpoint !== this.directive!.provisioning.pipeEndpoint ||
      this.serverNonces.has(frame.serverNonce)
    )
      throw new Error("Executor service challenge identity differs.");
    this.serverNonces.add(frame.serverNonce);
    this.challenge = { frame, bytes: received.bytes };
    return frame;
  }

  async offer(authority: ExecdAuthority): Promise<Barrier> {
    try {
      return await this.authenticate(authority);
    } catch (error) {
      if (this.readyFrame) this.fail(new Error("Executor service authentication failed."));
      throw error;
    }
  }

  private async authenticate(authority: ExecdAuthority): Promise<Barrier> {
    this.assertAuthority(authority);
    this.authority = undefined;
    this.offered = undefined;
    const challenge = await this.connect();
    const ready = this.readyFrame!;
    if (
      challenge.executorStoreId !== ready.executorStoreId ||
      challenge.pid !== ready.pid ||
      challenge.creationTicks !== ready.creationTicks ||
      challenge.bootId !== ready.bootId ||
      challenge.highestAcceptedEpoch !== ready.highestAcceptedEpoch ||
      challenge.highestAdmittedOperationSeq !== ready.highestAdmittedOperationSeq
    )
      throw new Error("Executor challenge differs from bootstrap identity.");
    const clientNonce = randomBytes(24).toString("hex");
    const fields = [
      Buffer.from("execd-v3"),
      this.challenge!.bytes,
      Buffer.from(this.directive!.provisioning.pipeEndpoint),
      Buffer.from(authority.rootId),
      Buffer.from(String(authority.rootEpoch)),
      Buffer.from(authority.authorityInstanceId),
      Buffer.from(String(this.directive!.incarnation)),
      Buffer.from(clientNonce),
    ];
    const transcript = Buffer.concat(fields.flatMap((field) => [field, Buffer.from([0])]));
    const key = Buffer.from(this.directive!.provisioning.controlKey, "hex");
    const clientProof = createHmac("sha256", key).update(transcript).digest("hex");
    const serverProof = createHmac("sha256", key)
      .update(transcript)
      .update(Buffer.from([1]))
      .digest();
    this.writeFrame({
      type: "connect",
      rootId: authority.rootId,
      executorInstanceId: challenge.executorInstanceId,
      protocolVersion: EXECD_SERVICE_PROTOCOL_VERSION,
      clientNonce,
      rootEpoch: authority.rootEpoch,
      authorityInstanceId: authority.authorityInstanceId,
      incarnation: this.directive!.incarnation,
      clientProof,
    });
    const accepted = (await this.next()).frame;
    if (
      accepted.type !== "connect-accept" ||
      !timingSafeEqual(Buffer.from(accepted.serverProof, "hex"), serverProof)
    )
      throw new Error("Executor service authentication failed.");
    const barrier = (await this.next()).frame;
    if (
      barrier.type !== "barrier" ||
      barrier.rootId !== authority.rootId ||
      barrier.rootEpoch !== authority.rootEpoch ||
      barrier.authorityInstanceId !== authority.authorityInstanceId ||
      barrier.executorStoreId !== challenge.executorStoreId
    )
      throw new Error("Executor service barrier identity differs.");
    this.offered = authority;
    this.barrier = barrier;
    return barrier;
  }

  async open(authority: ExecdAuthority): Promise<Opened> {
    this.assertAuthority(authority);
    if (!this.offered || JSON.stringify(this.offered) !== JSON.stringify(authority))
      throw new Error("Executor epoch was not offered.");
    const reply = await this.request("opened", { ...authority, type: "open" });
    if (
      reply.type !== "opened" ||
      reply.rootEpoch !== authority.rootEpoch ||
      reply.authorityInstanceId !== authority.authorityInstanceId
    )
      throw new Error("Executor opened authority differs.");
    this.authority = authority;
    this.renewalTimer ??= setInterval(() => {
      for (const pty of this.children.values()) pty.renew();
    }, 5_000);
    this.renewalTimer.unref?.();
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

  async readopt(request: ReadoptionRequest): Promise<Readopted> {
    if (
      !this.authority ||
      this.failure ||
      this.children.has(request.executionGenerationId) ||
      this.pendingAdoptions.has(request.executionGenerationId)
    )
      throw new Error("Executor re-adoption is unavailable.");
    const item = this.barrier?.items.find(
      (value) => value.executionGenerationId === request.executionGenerationId,
    );
    if (
      !this.directive ||
      !item ||
      item.state !== "orphaned" ||
      !item.remainingLeaseMs ||
      item.pid !== request.pid ||
      item.creationTicks !== request.creationTicks ||
      item.leaseId !== request.leaseId ||
      request.rootEpoch !== this.authority.rootEpoch ||
      request.authorityInstanceId !== this.authority.authorityInstanceId ||
      request.incarnation !== this.directive.incarnation ||
      request.executorInstanceId !== this.directive.provisioning.executorInstanceId ||
      request.executorStoreId !== this.barrier?.executorStoreId
    )
      throw new Error("Executor re-adoption does not match the authenticated inventory.");
    const pending = {
      frames: [] as (ExecutionReply | BinaryOutput)[],
      bytes: 0,
      request,
      result: undefined as Readopted | undefined,
    };
    this.pendingAdoptions.set(request.executionGenerationId, pending);
    try {
      const reply = await this.request("readopted", request);
      if (
        reply.type !== "readopted" ||
        reply.operationId !== request.operationId ||
        reply.operationSeq !== request.operationSeq ||
        reply.executionGenerationId !== request.executionGenerationId ||
        reply.leaseId !== request.newLeaseId ||
        reply.streamGenerationId !==
          (reply.continuity === "preserved"
            ? request.preservedStreamGenerationId
            : request.streamGenerationId)
      )
        throw new Error("Executor re-adoption identity differs.");
      pending.result = reply;
      return reply;
    } catch (error) {
      this.pendingAdoptions.delete(request.executionGenerationId);
      throw error;
    }
  }

  adoption(executionGenerationId: string): {
    request: ReadoptionRequest;
    result: Readopted;
    execution: ControlledPtyExecution;
  } {
    const pending = this.pendingAdoptions.get(executionGenerationId);
    const item = this.barrier?.items.find(
      (value) => value.executionGenerationId === executionGenerationId,
    );
    if (!pending?.result || !item) throw new Error("Executor re-adoption is unavailable.");
    return {
      request: pending.request,
      result: pending.result,
      execution: {
        operationId: item.operationId,
        operationSeq: item.operationSeq,
        executionGenerationId,
        leaseId: pending.request.newLeaseId,
        scopeKey: item.scopeKey,
      },
    };
  }

  attachPty(
    command: string,
    options: IWindowsPtyForkOptions,
    execution: ControlledPtyExecution,
    result: Readopted,
    pid: number,
    creationTicks: string,
    terminal?: ExecdTerminalRuleOptions,
  ): ExecdWindowsPty {
    if (!this.authority || !this.pendingAdoptions.has(execution.executionGenerationId))
      throw new Error("Executor re-adoption is unavailable.");
    this.streams.set(execution.executionGenerationId, result.streamGenerationId);
    this.executions.set(execution.executionGenerationId, execution);
    const pty = new ExecdWindowsPty(
      command,
      [],
      options,
      this,
      execution,
      this.authority,
      {
        result,
        pid,
        creationTicks,
      },
      terminal,
    );
    this.children.set(execution.executionGenerationId, pty);
    return pty;
  }

  releaseAdoption(executionGenerationId: string): void {
    const pending = this.pendingAdoptions.get(executionGenerationId);
    const pty = this.children.get(executionGenerationId);
    if (!pending || !pty) throw new Error("Executor re-adoption is unavailable.");
    this.pendingAdoptions.delete(executionGenerationId);
    // Binary frames carry only the execution generation. Resolve the actual
    // launch, rotated lease and chosen stream after attachment, even if the
    // reply and replay arrived together in one socket read.
    for (const frame of pending.frames) {
      if ("kind" in frame) this.deliverBinaryOutput(frame);
      else if (pty.matches(frame)) pty.receive(frame);
    }
  }

  openPty(
    command: string,
    args: string[],
    options: IWindowsPtyForkOptions,
    execution: ControlledPtyExecution,
    terminal?: ExecdTerminalRuleOptions,
  ): ExecdWindowsPty {
    if (!this.authority || this.failure || this.stopping)
      throw new Error("Executor authority is not open.");
    if (this.children.has(execution.executionGenerationId))
      throw new Error("Executor generation is already in use.");
    this.streams.set(execution.executionGenerationId, randomUUID());
    this.executions.set(execution.executionGenerationId, execution);
    const pty = new ExecdWindowsPty(
      command,
      args,
      options,
      this,
      execution,
      this.authority,
      undefined,
      terminal,
    );
    this.children.set(execution.executionGenerationId, pty);
    return pty;
  }

  streamGeneration(execution: ControlledPtyExecution): string {
    const stream = this.streams.get(execution.executionGenerationId);
    if (!stream) throw new Error("Executor stream generation is unavailable.");
    return stream;
  }

  /**
   * Forward one durable stream write-back acknowledgement to the executor.
   * Loss-tolerant by contract: when the execution is gone, the authority is
   * closed, or the send fails, the ack drops silently — the executor only
   * ever retransmits, never wrongly releases. Byte positions are execution-
   * absolute and monotone across stream generations, so no generation
   * fencing is needed here.
   */
  sendOutputAck(executionGenerationId: string, committedHighWaterByte: number): void {
    const execution = this.executions.get(executionGenerationId);
    if (!execution || !this.authority || this.failure || this.stopping) return;
    const send = () => {
      try {
        return this.sendExecution(execution, {
          type: "output-ack",
          committedHighWaterByte,
        });
      } catch {
        return true;
      }
    };
    if (!send()) this.waitForControl(send);
  }

  /**
   * Frame a collect-final request from supplied action parameters. Dead
   * executions have no live entry in `executions`, so identity is explicit
   * here rather than derived from the map. The executor checks `same_launch`
   * (operation id/seq and generation), so the lease and stream generation
   * fields need not match the retired execution and are carried only to
   * satisfy the wire contract.
   */
  sendCollectFinal(
    execution: ControlledPtyExecution,
    streamGenerationId: string,
    committedHighWaterByte: number,
  ): boolean {
    if (!this.authority || this.failure || this.stopping)
      throw new Error("Executor authority is not open.");
    return this.send({
      operationId: execution.operationId,
      operationSeq: execution.operationSeq,
      executionGenerationId: execution.executionGenerationId,
      leaseId: execution.leaseId,
      streamGenerationId,
      type: "collect-final",
      committedHighWaterByte,
    });
  }

  collectFinal(input: Omit<FinalRecordCollectorInput, "rootId">): ExecdFinalRecordCollector {
    if (!this.authority || this.failure || this.stopping)
      throw new Error("Executor authority is not open.");
    const generationId = input.execution.executionGenerationId;
    const existing = this.collectors.get(generationId);
    if (existing) return existing;
    // Keep the identity addressable by the existing output-ack path: acks may
    // arrive after the collector retires, and they must still release the
    // executor's final record. The entry is small and keyed by the unique
    // execution generation.
    this.streams.set(generationId, input.streamGenerationId);
    this.executions.set(generationId, input.execution);
    const collector = new ExecdFinalRecordCollector(this, {
      ...input,
      rootId: this.authority.rootId,
    });
    this.collectors.set(generationId, collector);
    return collector;
  }

  /** Request the executor replay only after the collector is bound to its thread. */
  beginCollectFinal(collector: ExecdFinalRecordCollector): void {
    if (!this.authority || this.failure || this.stopping)
      throw new Error("Executor authority is not open.");
    if (collector.started) return;
    collector.started = true;
    const { execution, streamGenerationId, startByte } = collector.input;
    const send = () => this.sendCollectFinal(execution, streamGenerationId, startByte);
    if (!send()) this.waitForControl(send);
  }

  forgetCollector(executionGenerationId: string, collector: ExecdFinalRecordCollector): void {
    if (this.collectors.get(executionGenerationId) === collector)
      this.collectors.delete(executionGenerationId);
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
        streamGenerationId: this.streamGeneration(execution),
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
    if (this.children.get(execution.executionGenerationId) === pty) {
      this.children.delete(execution.executionGenerationId);
      this.streams.delete(execution.executionGenerationId);
      this.executions.delete(execution.executionGenerationId);
    }
  }

  async shutdown(): Promise<void> {
    if (!this.child && !this.socket) return;
    if (this.children.size > 0) throw new Error("Executor executions remain unretired.");
    if (this.failure) throw new Error("Executor service shutdown was not confirmed.");
    const authority = this.authority ?? this.offered;
    if (!authority) throw new Error("Executor service shutdown was not confirmed.");
    this.stopping = true;
    await this.request("shutdown-complete", { ...authority, type: "shutdown" });
    this.shutdownAcknowledged = true;
    clearInterval(this.renewalTimer);
    this.socket?.end();
    if (!this.child) return;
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
    if (this.failure || !this.readyFrame || this.rootId !== authority.rootId)
      throw new Error("Executor service is unavailable for this authority.");
  }
  private async request(
    type: ExecdServiceReply["type"],
    frame: Record<string, unknown>,
  ): Promise<ExecdServiceReply> {
    const send = () => {
      try {
        return this.send(frame);
      } catch {
        this.fail(new Error("Executor service control send failed."));
        return true;
      }
    };
    if (!send()) this.waitForControl(send);
    try {
      const reply = (await this.next()).frame;
      if (reply.type !== type) throw new Error("Unexpected executor service reply.");
      return reply;
    } finally {
      this.cancelControlWait(send);
    }
  }
  private send(body: Record<string, unknown>, callback?: () => void): boolean {
    const parsed = execdServiceRequestSchema.safeParse({
      ...body,
      v: EXECD_SERVICE_PROTOCOL_VERSION,
      rootId: this.rootId,
    });
    const socket = this.socket;
    if (!parsed.success || !socket || !socket.writable || socket.destroyed || this.failure)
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
      socket.write(data, (error) => {
        this.controlBytes -= size;
        if (error) this.fail(new Error("Executor service control send failed."));
        else {
          callback?.();
          this.drainControls();
        }
      });
    } catch {
      this.controlBytes -= size;
      this.fail(new Error("Executor service control send failed."));
      throw new Error("Executor service control send failed.");
    }
    return true;
  }
  private writeFrame(frame: ExecdServiceRequest): void {
    if (!execdServiceRequestSchema.safeParse(frame).success || !this.socket?.writable)
      throw new Error("Executor service handshake is unavailable.");
    this.socket.write(`${JSON.stringify(frame)}\n`);
  }
  private next(): Promise<{ frame: ExecdServiceReply; bytes: Buffer }> {
    const available = this.inbox.shift();
    if (available) return Promise.resolve(available);
    if (this.pending)
      return Promise.reject(new Error("Executor service request is already in progress."));
    const result = Promise.withResolvers<{ frame: ExecdServiceReply; bytes: Buffer }>();
    this.pending = result;
    const timer = setTimeout(
      () => this.fail(new Error("Executor service request timed out.")),
      10_000,
    );
    timer.unref?.();
    return result.promise.finally(() => {
      clearTimeout(timer);
      if (this.pending === result) this.pending = undefined;
    });
  }
  private receiveBytes(chunk: Buffer): void {
    if (this.failure) return;
    this.wireParts.push(chunk);
    this.wireBytes += chunk.length;
    while (!this.failure && this.wireBytes > 0) {
      const head = this.wireParts[0]![0]!;
      // Newline-delimited frames always start with `{`; binary frames start
      // with the high byte of a payload length, which is zero for every
      // frame inside EXECD_FRAME_MAX_BYTES.
      if (head === 0x7b) {
        const end = this.wireNewline();
        if (end < 0) {
          if (this.wireBytes >= EXECD_FRAME_MAX_BYTES)
            return this.fail(new Error("Executor service frame exceeds its limit."));
          return;
        }
        const line = this.takeWireBytes(end + 1);
        const bytes = line.subarray(0, line.length - 1);
        try {
          this.receive(parseExecdServiceReply(bytes), bytes);
        } catch {
          return this.fail(new Error("Executor service protocol or identity differs."));
        }
        continue;
      }
      if (head === 0x00) {
        if (this.wireBytes < EXECD_BINARY_FRAME_HEADER_BYTES) return;
        const payloadLength = this.peekWireBytes(EXECD_BINARY_FRAME_HEADER_BYTES).readUInt32BE(0);
        if (payloadLength > EXECD_FRAME_MAX_BYTES)
          return this.fail(new Error("Executor service frame exceeds its limit."));
        const total = EXECD_BINARY_FRAME_HEADER_BYTES + payloadLength;
        if (this.wireBytes < total) return;
        const frame = this.takeWireBytes(total);
        try {
          this.receiveBinaryFrame(frame);
        } catch {
          return this.fail(new Error("Executor service protocol or identity differs."));
        }
        continue;
      }
      return this.fail(new Error("Executor service protocol or identity differs."));
    }
  }
  private wireNewline(): number {
    let offset = 0;
    for (const part of this.wireParts) {
      const index = part.indexOf(10);
      if (index >= 0) return offset + index;
      offset += part.length;
    }
    return -1;
  }
  private peekWireBytes(count: number): Buffer {
    const first = this.wireParts[0]!;
    if (first.length >= count) return first.subarray(0, count);
    const parts: Buffer[] = [];
    let remaining = count;
    for (const part of this.wireParts) {
      const take = Math.min(part.length, remaining);
      parts.push(part.subarray(0, take));
      remaining -= take;
      if (remaining === 0) break;
    }
    return Buffer.concat(parts, count - remaining);
  }
  private takeWireBytes(count: number): Buffer {
    if (count === 0) return Buffer.alloc(0);
    const first = this.wireParts[0]!;
    if (first.length >= count) {
      const bytes = first.subarray(0, count);
      if (first.length === count) this.wireParts.shift();
      else this.wireParts[0] = first.subarray(count);
      this.wireBytes -= count;
      return bytes;
    }
    const parts: Buffer[] = [];
    let remaining = count;
    while (remaining > 0) {
      const part = this.wireParts[0]!;
      if (part.length <= remaining) {
        parts.push(part);
        this.wireParts.shift();
        remaining -= part.length;
      } else {
        parts.push(part.subarray(0, remaining));
        this.wireParts[0] = part.subarray(remaining);
        remaining = 0;
      }
    }
    this.wireBytes -= count;
    return Buffer.concat(parts, count);
  }
  private receiveBinaryFrame(frame: Buffer): void {
    const decoded = decodeExecdBinaryFrame(frame);
    if (decoded.kind === "json") {
      this.receive(parseExecdServiceReply(decoded.payload), frame);
      return;
    }
    this.receiveBinaryOutput(decoded, frame);
  }
  private receiveBinaryOutput(decoded: BinaryOutput, bytes: Buffer): void {
    const pending = this.pendingAdoptions.get(decoded.executionGenerationId);
    if (pending) {
      pending.bytes += bytes.length;
      if (pending.bytes > 8 * 1024 * 1024) throw new Error("Executor replay exceeds its limit.");
      pending.frames.push(decoded);
      return;
    }
    this.deliverBinaryOutput(decoded);
  }
  private deliverBinaryOutput(decoded: BinaryOutput): void {
    const { executionGenerationId, fromByte, toByte, data } = decoded;
    const execution = this.executions.get(executionGenerationId);
    const streamGenerationId = this.streams.get(executionGenerationId);
    // Legacy routing silently drops output for an execution this service no
    // longer tracks, including late frames that race a rotation.
    if (!execution || !streamGenerationId) return;
    const frame = this.outputFrame(execution, streamGenerationId, fromByte, toByte, data);
    const collector = this.collectors.get(executionGenerationId);
    if (collector) {
      if (collector.matches(frame)) collector.receive(frame);
      return;
    }
    const pty = this.children.get(executionGenerationId);
    if (pty?.matches(frame)) pty.receive(frame);
  }
  /**
   * Binary PTY frames hand their payload view straight to the pty/collector so
   * the hot path never materializes base64. Legacy NDJSON replies keep their
   * base64 `data` string and are decoded by the consumer.
   */
  private outputFrame(
    identity: {
      operationId: string;
      operationSeq: number;
      executionGenerationId: string;
      leaseId: string;
    },
    streamGenerationId: string,
    fromByte: number,
    toByte: number,
    data: Uint8Array,
  ): ExecdPtyOutputFrame {
    return {
      v: EXECD_SERVICE_PROTOCOL_VERSION,
      rootId: this.rootId!,
      operationId: identity.operationId,
      operationSeq: identity.operationSeq,
      executionGenerationId: identity.executionGenerationId,
      leaseId: identity.leaseId,
      streamGenerationId,
      type: "output",
      fromByte,
      toByte,
      data,
    };
  }
  private receive(frame: ExecdServiceReply, bytes: Buffer): void {
    if ("rootId" in frame && frame.rootId !== this.rootId)
      throw new Error("Executor service identity differs.");
    if ("executionGenerationId" in frame && frame.type !== "readopted") {
      const pending = this.pendingAdoptions.get(frame.executionGenerationId);
      if (pending) {
        if (frame.type === "error") {
          const request = pending.request;
          if (
            frame.operationId === request.operationId &&
            frame.operationSeq === request.operationSeq &&
            frame.leaseId === request.leaseId &&
            frame.streamGenerationId === request.streamGenerationId &&
            this.pending
          ) {
            const waiting = this.pending;
            this.pending = undefined;
            waiting.reject(new Error("Executor re-adoption was rejected."));
          }
          return;
        }
        pending.bytes += bytes.length;
        // A 4 MiB ring expands to over 5 MiB as base64 before frame overhead.
        if (pending.bytes > 8 * 1024 * 1024) throw new Error("Executor replay exceeds its limit.");
        pending.frames.push(frame);
        return;
      }
      const collector = this.collectors.get(frame.executionGenerationId);
      if (collector) {
        if (collector.matches(frame)) collector.receive(frame);
        return;
      }
      const pty = this.children.get(frame.executionGenerationId);
      // Old-lease frames may race a rotation; they cannot affect another execution.
      if (pty?.matches(frame)) pty.receive(frame);
      return;
    }
    if (frame.type === "error" || frame.type === "connect-reject")
      throw new Error("Executor service rejected a request.");
    if (this.pending) {
      const pending = this.pending;
      this.pending = undefined;
      pending.resolve({ frame, bytes });
    } else {
      if (this.inbox.length >= 16) throw new Error("Executor service reply queue is full.");
      this.inbox.push({ frame, bytes });
    }
  }
  fail(error: Error): void {
    if (this.failure) return;
    const notify = this.authority !== undefined && !this.stopping;
    this.failure = error;
    clearInterval(this.renewalTimer);
    this.controlWaiters.clear();
    this.ready.reject(error);
    this.pending?.reject(error);
    for (const pty of this.children.values()) pty.serviceFailed(error);
    for (const collector of [...this.collectors.values()]) void collector.close();
    this.socket?.destroy();
    if (this.child && !this.childClosed && !this.readyFrame) this.child.kill();
    if (notify) this.onConnectionLost?.();
  }
}
