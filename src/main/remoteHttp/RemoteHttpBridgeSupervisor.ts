import { spawn, type SpawnOptions } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { MessageChannelMain, type MessagePortMain } from "electron";
import {
  REMOTE_HTTP_BRIDGE_PORT_CHANNEL,
  REMOTE_HTTP_BRIDGE_PORT_LINGER_MS,
  REMOTE_HTTP_BRIDGE_VERSION,
  REMOTE_HTTP_MAX_ACTIVE_REQUESTS,
  REMOTE_HTTP_MAX_ACTIVE_REQUESTS_PER_WINDOW,
  REMOTE_HTTP_REQUEST_TIMEOUT_MS,
  isRemoteHttpBridgePortDownstreamMessage,
  isRemoteHttpBridgePortUpstreamMessage,
  isRemoteHttpBridgeWorkerMessage,
  type RemoteHttpBridgeOpenDescriptor,
  type RemoteHttpBridgeOpenRequest,
  type RemoteHttpBridgeOpenResult,
  type RemoteHttpBridgePortDownstreamMessage,
  type RemoteHttpBridgePortEnvelope,
  type RemoteHttpBridgeStats,
} from "@/shared/remote/httpBridgeProtocol";
import { IPC_WINDOW_CHANNELS } from "@/shared/ipc/channels";
import {
  EMPTY_STATS,
  SPAWN_TIMEOUT_MS,
  STATS_QUERY_TIMEOUT_MS,
  clearTimer,
  unrefTimer,
  type ActiveRecord,
  type BridgeProcessAttempt,
  type RemoteHttpBridgeChildProcessLike,
  type RemoteHttpBridgeRendererTarget,
  type RemoteHttpBridgeSupervisorOptions,
} from "./RemoteHttpBridgeSupervisorSupport";

export type {
  RemoteHttpBridgeChildProcessLike,
  RemoteHttpBridgeRendererTarget,
  RemoteHttpBridgeSupervisorOptions,
} from "./RemoteHttpBridgeSupervisorSupport";

const IDLE_RETIREMENT_MS = 60_000;

export class RemoteHttpBridgeSupervisor {
  private readonly options: RemoteHttpBridgeSupervisorOptions;
  private readonly spawnTimeoutMs: number;
  private readonly portLingerMs: number;
  private readonly createChannel: () => { port1: MessagePortMain; port2: MessagePortMain };
  private readonly spawnHostd: (
    binaryPath: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => RemoteHttpBridgeChildProcessLike;

  private child: RemoteHttpBridgeChildProcessLike | null = null;
  private attempt: BridgeProcessAttempt | null = null;
  private currentGeneration = 0;
  private lastIssuedGeneration = 0;
  /** Bumped by shutdown; fences a start attempt that is still in flight. */
  private shutdownEpoch = 0;
  private startPromise: Promise<number> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private statsQueryId = 0;
  private readonly statsQueries = new Map<number, (stats: RemoteHttpBridgeStats | null) => void>();

  private readonly records = new Map<string, ActiveRecord>();
  private readonly senderCounts = new Map<number, number>();

  private openedRequests = 0;
  private rejectedRequests = 0;
  private utilityStarts = 0;

  constructor(options: RemoteHttpBridgeSupervisorOptions) {
    this.options = options;
    this.spawnTimeoutMs = options.spawnTimeoutMs ?? SPAWN_TIMEOUT_MS;
    this.portLingerMs = options.portLingerMs ?? REMOTE_HTTP_BRIDGE_PORT_LINGER_MS;
    this.createChannel = options.createChannel ?? (() => new MessageChannelMain());
    this.spawnHostd =
      options.spawnHostd ??
      ((binaryPath, args, spawnOptions) => spawn(binaryPath, args, spawnOptions));
  }

  get generation(): number {
    return this.currentGeneration;
  }

  /**
   * Admit one bridge request for the authenticated target.
   *
   * Admission reserves the record synchronously *before* awaiting the shared
   * start: the global/per-window caps therefore include pending starts, a
   * duplicate id cannot overwrite a pending record, and the record is visible
   * to `cancel`/`abortWindow` while the hostd bridge is still spawning. The
   * post-await revalidation is the fence that keeps a retired reservation (or a
   * document that navigated/died while starting) from ever dispatching.
   */
  async open(
    target: RemoteHttpBridgeRendererTarget,
    request: RemoteHttpBridgeOpenRequest,
  ): Promise<RemoteHttpBridgeOpenResult> {
    if (target.isDestroyed()) {
      this.rejectedRequests += 1;
      throw new Error("The requesting window is gone.");
    }
    if (this.records.has(request.requestId)) {
      this.rejectedRequests += 1;
      throw new Error("A remote request with this id is already active.");
    }
    if (this.records.size >= REMOTE_HTTP_MAX_ACTIVE_REQUESTS) {
      return this.rejectOverload(target, request, "Too many active remote requests.");
    }
    if ((this.senderCounts.get(target.id) ?? 0) >= REMOTE_HTTP_MAX_ACTIVE_REQUESTS_PER_WINDOW) {
      return this.rejectOverload(
        target,
        request,
        "Too many active remote requests for this window.",
      );
    }

    const record: ActiveRecord = {
      requestId: request.requestId,
      senderId: target.id,
      generation: 0,
      state: "starting",
      cancelled: false,
      safetyTimer: null,
      port: null,
      lingerTimer: null,
      terminalPosted: false,
      detachPort: null,
    };
    this.records.set(record.requestId, record);
    this.senderCounts.set(record.senderId, (this.senderCounts.get(record.senderId) ?? 0) + 1);
    clearTimer(this.idleTimer);
    this.idleTimer = null;

    const shutdownEpoch = this.shutdownEpoch;
    let generation: number;
    try {
      generation = await this.ensureStarted();
    } catch (error) {
      this.releaseRecord(record, { closePortNow: true });
      throw error;
    }

    // Re-validate the authoritative lifecycle state after the await. The shared
    // start can outlive this caller's right to dispatch: a pre-port cancel or
    // window abort retires the reservation, another caller can only be here
    // with a different record, and shutdown/child exit fences the generation.
    const child = this.child;
    if (record.cancelled || this.records.get(record.requestId) !== record) {
      this.releaseRecord(record, { closePortNow: true });
      throw new Error("The remote request was retired before it could start.");
    }
    if (
      !child ||
      this.currentGeneration !== generation ||
      this.shutdownEpoch !== shutdownEpoch ||
      target.isDestroyed()
    ) {
      this.releaseRecord(record, { closePortNow: true });
      throw new Error("The requesting window is gone.");
    }

    let rendererPort: MessagePortMain | null = null;
    try {
      const { port1, port2 } = this.createChannel();
      rendererPort = port2;
      record.generation = generation;
      record.state = "active";
      record.port = port1;
      this.wirePort(record, port1);

      const safetyTimer = setTimeout(() => {
        if (this.records.get(record.requestId) !== record) return;
        this.postToChild({
          v: REMOTE_HTTP_BRIDGE_VERSION,
          kind: "cancel",
          generation: record.generation,
          requestId: record.requestId,
        });
        this.releaseRecord(record, { closePortNow: true });
      }, REMOTE_HTTP_REQUEST_TIMEOUT_MS + 30_000);
      unrefTimer(safetyTimer);
      record.safetyTimer = safetyTimer;

      const descriptor: RemoteHttpBridgeOpenDescriptor = {
        v: REMOTE_HTTP_BRIDGE_VERSION,
        kind: "open",
        generation,
        senderId: target.id,
        requestId: request.requestId,
        url: request.url,
        method: request.method,
        headers: request.headers,
        hasBody: request.hasBody,
        bodyBytes: request.bodyBytes,
        ...(request.certFingerprint !== undefined
          ? { certFingerprint: request.certFingerprint }
          : {}),
      };
      const envelope: RemoteHttpBridgePortEnvelope = {
        channel: REMOTE_HTTP_BRIDGE_PORT_CHANNEL,
        v: REMOTE_HTTP_BRIDGE_VERSION,
        requestId: request.requestId,
        generation,
      };
      this.postToChild(descriptor);
      target.postMessage(IPC_WINDOW_CHANNELS.remoteHttpBridgePort, envelope, [port2]);
    } catch (error) {
      this.releaseRecord(record, { closePortNow: true });
      try {
        rendererPort?.close();
      } catch {
        // Already transferred or closed.
      }
      this.postToChild({
        v: REMOTE_HTTP_BRIDGE_VERSION,
        kind: "cancel",
        generation,
        requestId: request.requestId,
      });
      throw error;
    }
    this.openedRequests += 1;
    return { generation };
  }

  private wirePort(record: ActiveRecord, port: MessagePortMain): void {
    const emitter = port as unknown as {
      on?: (event: string, listener: (...args: never[]) => void) => void;
      off?: (event: string, listener: (...args: never[]) => void) => void;
      start?: () => void;
    };
    const onMessage = (event: { data?: unknown }) => {
      if (this.records.get(record.requestId) !== record) return;
      if (record.generation !== this.currentGeneration) return;
      const msg: unknown = event?.data;
      if (!isRemoteHttpBridgePortUpstreamMessage(msg) || msg.requestId !== record.requestId) return;
      switch (msg.kind) {
        case "upload-chunk": {
          const dataBase64 = Buffer.from(
            msg.data.buffer,
            msg.data.byteOffset,
            msg.data.byteLength,
          ).toString("base64");
          this.postToChild({
            v: REMOTE_HTTP_BRIDGE_VERSION,
            kind: "upload-chunk",
            requestId: msg.requestId,
            dataBase64,
          });
          return;
        }
        case "upload-end":
          this.postToChild({
            v: REMOTE_HTTP_BRIDGE_VERSION,
            kind: "upload-end",
            requestId: msg.requestId,
          });
          return;
        case "credit":
          this.postToChild({
            v: REMOTE_HTTP_BRIDGE_VERSION,
            kind: "credit",
            requestId: msg.requestId,
            bytes: msg.bytes,
          });
          return;
        case "cancel":
          this.postToChild({
            v: REMOTE_HTTP_BRIDGE_VERSION,
            kind: "cancel",
            generation: record.generation,
            requestId: msg.requestId,
          });
          return;
      }
    };
    const onClose = () => {
      clearTimer(record.lingerTimer);
      record.lingerTimer = null;
      if (this.records.get(record.requestId) !== record) return;
      if (!record.terminalPosted && record.generation === this.currentGeneration) {
        this.postToChild({
          v: REMOTE_HTTP_BRIDGE_VERSION,
          kind: "cancel",
          generation: record.generation,
          requestId: record.requestId,
        });
      }
    };
    emitter.on?.("message", onMessage as (...args: never[]) => void);
    emitter.on?.("close", onClose as (...args: never[]) => void);
    emitter.start?.();
    record.detachPort = () => {
      emitter.off?.("message", onMessage as (...args: never[]) => void);
      emitter.off?.("close", onClose as (...args: never[]) => void);
    };
  }

  private rejectOverload(
    target: RemoteHttpBridgeRendererTarget,
    request: RemoteHttpBridgeOpenRequest,
    message: string,
  ): RemoteHttpBridgeOpenResult {
    this.rejectedRequests += 1;
    // Reuse the existing port error contract: an IPC rejection loses the
    // overload code and makes the renderer report a healthy host as offline.
    const generation = this.currentGeneration || this.lastIssuedGeneration;
    const { port1, port2 } = this.createChannel();
    try {
      port1.postMessage({
        v: REMOTE_HTTP_BRIDGE_VERSION,
        kind: "error",
        requestId: request.requestId,
        generation,
        code: "overloaded",
        message,
      } satisfies RemoteHttpBridgePortDownstreamMessage);
      target.postMessage(
        IPC_WINDOW_CHANNELS.remoteHttpBridgePort,
        {
          channel: REMOTE_HTTP_BRIDGE_PORT_CHANNEL,
          v: REMOTE_HTTP_BRIDGE_VERSION,
          requestId: request.requestId,
          generation,
        } satisfies RemoteHttpBridgePortEnvelope,
        [port2],
      );
    } catch (error) {
      port1.close();
      port2.close();
      throw error;
    }
    unrefTimer(setTimeout(() => port1.close(), 1_000));
    return { generation };
  }

  /** Renderer-side cancel fallback for a request whose port has not attached. */
  cancel(senderId: number, requestId: string): void {
    const record = this.records.get(requestId);
    if (!record || record.senderId !== senderId) return;
    if (record.state === "starting") {
      // Nothing was dispatched for this reservation yet: retire it so the
      // pending open cannot dispatch or hand a port to the window afterwards.
      record.cancelled = true;
      this.releaseRecord(record, { closePortNow: true });
      return;
    }
    if (record.generation !== this.currentGeneration) return;
    this.postToChild({
      v: REMOTE_HTTP_BRIDGE_VERSION,
      kind: "cancel",
      generation: record.generation,
      requestId,
    });
  }

  /** Abort every request owned by one renderer window (navigation/close/crash). */
  abortWindow(senderId: number, reason = "window-closed"): number {
    const owned = [...this.records.values()].filter((record) => record.senderId === senderId);
    if (owned.length === 0) return 0;
    const dispatched = owned.some((record) => record.state === "active");
    for (const record of owned) {
      record.cancelled = true;
      this.releaseRecord(record, { closePortNow: true });
    }
    if (dispatched) {
      this.postToChild({
        v: REMOTE_HTTP_BRIDGE_VERSION,
        kind: "abort-window",
        generation: this.currentGeneration,
        senderId,
      });
    }
    this.options.log?.(
      `[poracode] remote-http-bridge aborted ${owned.length} request(s) reason=${reason}`,
    );
    return owned.length;
  }

  /**
   * Attach lifecycle fencing to one window: destruction, renderer crash, and
   * main-frame navigation all retire that window's active requests so a stale
   * document can never consume a response.
   */
  watchWebContents(contents: {
    readonly id: number;
    on(event: "destroyed", listener: () => void): unknown;
    on(event: "render-process-gone", listener: () => void): unknown;
    on(
      event: "did-start-navigation",
      listener: (details: {
        readonly isMainFrame: boolean;
        readonly isSameDocument: boolean;
      }) => void,
    ): unknown;
  }): void {
    contents.on("destroyed", () => {
      this.abortWindow(contents.id, "window-destroyed");
    });
    contents.on("render-process-gone", () => {
      this.abortWindow(contents.id, "render-process-gone");
    });
    contents.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) {
        this.abortWindow(contents.id, "main-frame-navigation");
      }
    });
  }

  /** Query the hostd bridge's payload-free counters; null when no process is alive. */
  queryStats(): Promise<RemoteHttpBridgeStats | null> {
    if (!this.child) return Promise.resolve(null);
    const queryId = ++this.statsQueryId;
    return new Promise<RemoteHttpBridgeStats | null>((resolve) => {
      const timer = setTimeout(() => {
        this.statsQueries.delete(queryId);
        resolve(null);
      }, STATS_QUERY_TIMEOUT_MS);
      unrefTimer(timer);
      this.statsQueries.set(queryId, (stats) => {
        clearTimeout(timer);
        resolve(stats);
      });
      this.postToChild({
        v: REMOTE_HTTP_BRIDGE_VERSION,
        kind: "stats-query",
        generation: this.currentGeneration,
        queryId,
      });
    });
  }

  /** Main-side, payload-free lifecycle counters. */
  localStats(): {
    readonly activeRequests: number;
    readonly openedRequests: number;
    readonly rejectedRequests: number;
    readonly utilityStarts: number;
    readonly generation: number;
  } {
    return {
      activeRequests: this.records.size,
      openedRequests: this.openedRequests,
      rejectedRequests: this.rejectedRequests,
      utilityStarts: this.utilityStarts,
      generation: this.currentGeneration,
    };
  }

  /** Abort all in-flight work and stop the hostd bridge process (app quit). */
  shutdown(): void {
    clearTimer(this.idleTimer);
    this.idleTimer = null;
    // Fence any in-flight start: a child that spawns after this point is
    // retired, never published, and never receives a request.
    this.shutdownEpoch += 1;
    const attempt = this.attempt;
    if (attempt && !attempt.retired) {
      if (this.child === attempt.child) {
        this.postToChild({
          v: REMOTE_HTTP_BRIDGE_VERSION,
          kind: "abort-all",
          generation: this.currentGeneration,
        });
      }
      if (attempt.child === this.child) {
        this.retireAttempt(attempt);
      } else {
        attempt.retired = true;
        attempt.rejectReady?.(new Error("The remote HTTP bridge was shut down while starting."));
        this.killChild(attempt.child);
      }
    }
    this.attempt = null;
    this.child = null;
    this.currentGeneration = 0;
    this.clearRecords();
    for (const resolve of this.statsQueries.values()) resolve(null);
    this.statsQueries.clear();
  }

  private async ensureStarted(): Promise<number> {
    if (this.child) return this.currentGeneration;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.start();
    try {
      return await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  private async start(): Promise<number> {
    const generation = this.lastIssuedGeneration + 1;
    this.lastIssuedGeneration = generation;
    const shutdownEpoch = this.shutdownEpoch;
    const env = this.options.env ?? process.env;
    const spawnOptions: SpawnOptions = {
      env,
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    };
    const child = this.spawnHostd(
      this.options.hostdPath,
      ["--remote-http-bridge-v1"],
      spawnOptions,
    );
    const attempt: BridgeProcessAttempt = {
      child,
      generation,
      retired: false,
      ready: false,
      spawnTimer: null,
      resolveReady: null,
      rejectReady: null,
      detach: null,
    };
    this.attempt = attempt;
    this.attachChildListeners(attempt);

    try {
      await this.waitForSpawn(attempt);
    } catch (error) {
      if (this.attempt === attempt) this.attempt = null;
      if (shutdownEpoch !== this.shutdownEpoch) {
        throw new Error("The remote HTTP bridge was shut down while starting.", { cause: error });
      }
      throw error;
    }

    if (attempt.retired || shutdownEpoch !== this.shutdownEpoch) {
      this.retireAttempt(attempt);
      if (this.attempt === attempt) this.attempt = null;
      throw new Error("The remote HTTP bridge was shut down while starting.");
    }

    this.child = child;
    this.currentGeneration = generation;
    this.utilityStarts += 1;
    this.options.log?.(
      `[poracode] remote-http-bridge hostd started generation=${generation} pid=${child.pid ?? "unknown"}`,
    );
    this.scheduleIdleRetirement();
    return generation;
  }

  private attachChildListeners(attempt: BridgeProcessAttempt): void {
    const { child, generation } = attempt;
    const decoder = new StringDecoder("utf8");
    let remainder = "";

    const onStdoutData = (chunk: Buffer | string) => {
      if (attempt.retired) return;
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      remainder += text;
      let newlineIndex = remainder.indexOf("\n");
      while (newlineIndex !== -1) {
        const rawLine = remainder.slice(0, newlineIndex).replace(/\r$/, "");
        remainder = remainder.slice(newlineIndex + 1);
        if (rawLine.length > 0) {
          this.handleStdoutLine(attempt, rawLine);
        }
        newlineIndex = remainder.indexOf("\n");
      }
    };

    const onStdinError = () => {
      // Ignore EPIPE on child shutdown.
    };
    const onStdoutError = () => {
      // Handled via exit.
    };
    const onExit = (code: number | null) => {
      if (!attempt.ready) {
        attempt.rejectReady?.(
          new Error(`The remote HTTP bridge utility exited before start (code ${String(code)}).`),
        );
      }
      this.handleExit(attempt, code);
    };
    const onError = (error: Error) => {
      if (!attempt.ready) {
        attempt.rejectReady?.(
          new Error(`The remote HTTP bridge utility failed to start: ${error.message}`),
        );
      }
      this.handleExit(attempt, null);
    };

    child.stdin?.on("error", onStdinError);
    child.stdout?.on("error", onStdoutError);
    child.stdout?.on("data", onStdoutData);
    child.on("exit", onExit);
    child.on("error", onError);

    attempt.detach = () => {
      child.stdin?.off?.("error", onStdinError);
      child.stdout?.off?.("error", onStdoutError);
      child.stdout?.off?.("data", onStdoutData);
      child.off?.("exit", onExit as (...args: unknown[]) => void);
      child.off?.("error", onError as (...args: unknown[]) => void);
    };
    void generation;
  }

  private waitForSpawn(attempt: BridgeProcessAttempt): Promise<void> {
    if (attempt.ready) return Promise.resolve();
    const { child } = attempt;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimer(attempt.spawnTimer);
        attempt.spawnTimer = null;
        attempt.resolveReady = null;
        attempt.rejectReady = null;
      };
      attempt.resolveReady = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      attempt.rejectReady = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        attempt.retired = true;
        this.killChild(child);
        reject(error);
      };
      attempt.spawnTimer = setTimeout(() => {
        attempt.rejectReady?.(new Error("The remote HTTP bridge utility did not start."));
      }, this.spawnTimeoutMs);
      unrefTimer(attempt.spawnTimer);
    });
  }

  private handleStdoutLine(attempt: BridgeProcessAttempt, rawLine: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null) return;
    const msg = parsed as Record<string, unknown>;
    if (msg.v !== REMOTE_HTTP_BRIDGE_VERSION) return;

    if (msg.kind === "ready") {
      if (!attempt.ready && !attempt.retired) {
        attempt.ready = true;
        attempt.resolveReady?.();
      }
      return;
    }

    const generation = attempt.generation;
    if (attempt.retired || generation !== this.currentGeneration) return;
    if (msg.generation !== generation) return;

    if (msg.kind === "stats-reply") {
      if (!isRemoteHttpBridgeWorkerMessage(parsed) || parsed.kind !== "stats-reply") return;
      const resolve = this.statsQueries.get(parsed.queryId);
      if (resolve) {
        this.statsQueries.delete(parsed.queryId);
        resolve(parsed.stats);
      }
      return;
    }

    if (msg.kind === "settled") {
      if (!isRemoteHttpBridgeWorkerMessage(parsed) || parsed.kind !== "settled") return;
      const record = this.records.get(parsed.requestId);
      if (!record || record.generation !== generation) return;
      this.releaseRecord(record, { closePortNow: false });
      this.options.onSettled?.(parsed);
      return;
    }

    if (typeof msg.requestId !== "string") return;
    const record = this.records.get(msg.requestId);
    if (!record || record.generation !== generation || !record.port) return;

    if (msg.kind === "chunk") {
      if (typeof msg.dataBase64 !== "string") return;
      const raw = Buffer.from(msg.dataBase64, "base64");
      const data = new Uint8Array(raw.byteLength);
      data.set(raw);
      const downstream: RemoteHttpBridgePortDownstreamMessage = {
        v: REMOTE_HTTP_BRIDGE_VERSION,
        kind: "chunk",
        requestId: msg.requestId,
        generation,
        data,
      };
      this.safePortPost(record.port, downstream);
      return;
    }

    if (!isRemoteHttpBridgePortDownstreamMessage(msg)) return;
    this.safePortPost(record.port, msg);
    if (msg.kind === "end" || msg.kind === "error") {
      record.terminalPosted = true;
      this.schedulePortLinger(record);
    }
  }

  private safePortPost(
    port: MessagePortMain,
    message: RemoteHttpBridgePortDownstreamMessage,
  ): void {
    try {
      port.postMessage(message);
    } catch {
      // Closed port.
    }
  }

  private schedulePortLinger(record: ActiveRecord): void {
    const port = record.port;
    if (!port || record.lingerTimer !== null) return;
    const timer = setTimeout(() => {
      record.lingerTimer = null;
      this.safeClosePort(port);
    }, this.portLingerMs);
    unrefTimer(timer);
    record.lingerTimer = timer;
  }

  private safeClosePort(port: MessagePortMain | null): void {
    if (!port) return;
    try {
      port.close();
    } catch {
      // Already closed.
    }
  }

  /** Retire one attempt: detach listeners/timer without killing its child. */
  private releaseAttempt(attempt: BridgeProcessAttempt): void {
    attempt.retired = true;
    clearTimer(attempt.spawnTimer);
    attempt.spawnTimer = null;
    attempt.detach?.();
    attempt.detach = null;
    if (this.child === attempt.child) {
      clearTimer(this.idleTimer);
      this.idleTimer = null;
      this.child = null;
      this.currentGeneration = 0;
    }
  }

  /** Retire and kill one owned attempt (start failure, shutdown, restart). */
  private retireAttempt(attempt: BridgeProcessAttempt): void {
    const alreadyRetired = attempt.retired;
    this.releaseAttempt(attempt);
    if (!alreadyRetired) this.killChild(attempt.child);
  }

  private killChild(child: RemoteHttpBridgeChildProcessLike): void {
    try {
      child.kill();
    } catch (error) {
      this.options.log?.(
        `[poracode] remote-http-bridge kill failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private handleExit(attempt: BridgeProcessAttempt, code: number | null): void {
    if (this.child !== attempt.child && this.attempt !== attempt) return;
    // The child exited on its own; do not send it a redundant kill.
    this.releaseAttempt(attempt);
    if (this.attempt === attempt) this.attempt = null;
    const active = this.records.size;
    this.clearRecords();
    for (const resolve of this.statsQueries.values()) resolve(null);
    this.statsQueries.clear();
    this.options.log?.(
      `[poracode] remote-http-bridge hostd exited generation=${attempt.generation} code=${String(code)} activeRejected=${active}`,
    );
  }

  /**
   * Release one reservation exactly once. Fenced by expected-record identity:
   * a stale continuation, safety timer, or settlement path can never delete a
   * newer record that reused the same request id.
   */
  private releaseRecord(record: ActiveRecord, options: { readonly closePortNow: boolean }): void {
    if (this.records.get(record.requestId) !== record) return;
    this.records.delete(record.requestId);
    if (record.safetyTimer !== null) {
      clearTimeout(record.safetyTimer);
      record.safetyTimer = null;
    }
    record.detachPort?.();
    record.detachPort = null;
    if (options.closePortNow) {
      clearTimer(record.lingerTimer);
      record.lingerTimer = null;
      this.safeClosePort(record.port);
      record.port = null;
    } else if (!record.terminalPosted && record.port) {
      this.schedulePortLinger(record);
    }
    const count = (this.senderCounts.get(record.senderId) ?? 1) - 1;
    if (count <= 0) this.senderCounts.delete(record.senderId);
    else this.senderCounts.set(record.senderId, count);
    this.scheduleIdleRetirement();
  }

  private scheduleIdleRetirement(): void {
    if (this.records.size > 0 || !this.child || this.idleTimer !== null) return;
    const child = this.child;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.child !== child || this.records.size > 0) return;
      this.options.log?.("[poracode] remote-http-bridge hostd retired while idle");
      this.shutdown();
    }, IDLE_RETIREMENT_MS);
    unrefTimer(this.idleTimer);
  }

  /** Drop every reservation, clearing its safety timer (exit/shutdown paths). */
  private clearRecords(): void {
    for (const record of this.records.values()) {
      if (record.safetyTimer !== null) {
        clearTimeout(record.safetyTimer);
        record.safetyTimer = null;
      }
      clearTimer(record.lingerTimer);
      record.lingerTimer = null;
      record.detachPort?.();
      record.detachPort = null;
      this.safeClosePort(record.port);
      record.port = null;
    }
    this.records.clear();
    this.senderCounts.clear();
  }

  private postToChild(message: unknown): void {
    try {
      const stdin = this.child?.stdin;
      if (!stdin || stdin.destroyed || !stdin.writable) return;
      stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.options.log?.(
        `[poracode] remote-http-bridge post failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Stats for a supervisor with no live hostd bridge (diagnostics/test fallback). */
  static emptyStats(): RemoteHttpBridgeStats {
    return { ...EMPTY_STATS };
  }
}
