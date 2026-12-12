/**
 * Launch and drive the Rust `poracode-hostd` process over its authenticated
 * framed IPC channel.
 *
 * Startup contract (mirrors `native/hostd/src/main.rs`): `--serve --root <dir>`
 * prints one ready JSON line on stdout and binds a loopback framed IPC
 * listener. The client generates the shared session token, passes it with
 * `--framed-ipc-token`, captures the ready line's `custody` and `framedIpc`
 * coordinates, and connects with role `supervisor` over the shared versioned
 * transport in `src/shared/ipc/transport/framedIpcTransport.ts`.
 *
 * Requests use the hostd envelope `{ id, operation, payload }`; responses are
 * `{ id, ok: true, result }` or `{ id, ok: false, error: { code, message } }`.
 * Closing stdin (`--exit-on-stdin-eof`) requests the hostd graceful shutdown
 * path so the data fence and owner lease are released cleanly.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { threadAttentionSchema, threadStatusSchema } from "@/shared/contracts/common";
import { FramedIpcTransport } from "@/shared/ipc/transport/framedIpcTransport";

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000;
const KILL_ESCALATION_TIMEOUT_MS = 5_000;
const STDERR_TAIL_CHARS = 8_192;
const MAX_TCP_PORT = 65_535;

const thisDirectory =
  typeof __dirname !== "undefined" ? __dirname : dirname(fileURLToPath(import.meta.url));

export interface HostdCustody {
  readonly hostRootId: string;
  readonly fencingEpoch: number;
}

export interface HostdFramedIpcAddress {
  readonly transport: string;
  readonly host: string;
  readonly port: number;
  readonly token?: string;
  readonly tokenGenerated?: boolean;
}

/** The one JSON line `poracode-hostd --serve` prints before accepting traffic. */
export interface HostdReadyLine {
  readonly type: "ready";
  readonly host: string;
  readonly port: number;
  readonly ownerGeneration?: string;
  readonly custody: HostdCustody;
  readonly framedIpc: HostdFramedIpcAddress;
  readonly schemaVersion?: number;
}

export interface HostdPingResult {
  readonly pong: boolean;
  readonly hostRootId: string;
  readonly fencingEpoch: number;
}

export interface HostdExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

const hostdProviderManifestSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  binary: z.string(),
  acpArgs: z.array(z.string()),
  supportsMcp: z.boolean(),
  supportsSteering: z.boolean(),
  supportsSessionResume: z.boolean(),
  hookSupported: z.boolean(),
});

export type HostdProviderManifest = z.infer<typeof hostdProviderManifestSchema>;

const hostdProviderLaunchPlanSchema = z.object({
  providerId: z.string(),
  instanceId: z.string().nullable(),
  class: z.enum(["class1_acp", "class2_native", "class3_node_sidecar"]),
  lane: z.string(),
  manifest: hostdProviderManifestSchema.nullable(),
});

/** Wire projection of one resolved provider launch decision. */
export type HostdProviderLaunchPlan = z.infer<typeof hostdProviderLaunchPlanSchema>;

const hostdSupervisorSessionSchema = z.object({
  threadId: z.string(),
  providerId: z.string(),
  instanceId: z.string().nullable(),
  runtimeLane: z.string(),
  /** 32-character hex execution generation that owns the session. */
  generation: z.string(),
  status: threadStatusSchema,
  attention: threadAttentionSchema,
  startedAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});

/** One live supervisor session as hostd projects it. */
export type HostdSupervisorSession = z.infer<typeof hostdSupervisorSessionSchema>;

const hostdSupervisorSessionListSchema = z.object({
  sessions: z.array(hostdSupervisorSessionSchema),
});

/** The atomic session returned by registration and state updates. */
const hostdSupervisorSessionEnvelopeSchema = z.object({
  session: hostdSupervisorSessionSchema,
});

const hostdSupervisorRemovedSessionSchema = z.object({
  session: hostdSupervisorSessionSchema,
});

const hostdProviderLaunchPlanEnvelopeSchema = z.object({
  plan: hostdProviderLaunchPlanSchema,
});

/** A new supervisor session registration; hostd resolves the runtime lane. */
export interface HostdSupervisorSessionRegistration {
  readonly threadId: string;
  readonly providerId: string;
  /** Provider instance; hostd refuses one that conflicts with the plan's. */
  readonly instanceId?: string;
  /** 32-character hex execution generation that owns the session. */
  readonly generation: string;
  /** Wall-clock start in Unix milliseconds; hostd defaults to now. */
  readonly startedAtMs?: number;
}

/** A generation-fenced supervisor session status/attention update. */
export interface HostdSupervisorSessionStateUpdate {
  readonly threadId: string;
  /** Generation that must still own the session. */
  readonly generation: string;
  readonly status: z.infer<typeof threadStatusSchema>;
  readonly attention: z.infer<typeof threadAttentionSchema>;
  /** Wall-clock update in Unix milliseconds; hostd defaults to now. */
  readonly updatedAtMs?: number;
}

export interface HostdClientOptions {
  /** Host root directory owned by the launched hostd process. */
  readonly dataDir: string;
  /** Explicit binary; otherwise `tryResolveHostdBinary()` runs. */
  readonly binaryPath?: string;
  /** How long to wait for the ready line. Defaults to 15s. */
  readonly startupTimeoutMs?: number;
  /** How long to wait for the graceful stdin-EOF exit. Defaults to 15s. */
  readonly shutdownTimeoutMs?: number;
}

export class HostdRpcError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "HostdRpcError";
    this.code = code;
  }
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

function executableName(): string {
  return process.platform === "win32" ? "poracode-hostd.exe" : "poracode-hostd";
}

function stagedTargetIds(): string[] {
  if (process.platform === "darwin") {
    // macOS helpers are staged as one universal binary; also accept the
    // per-arch ids so a hand-staged darwin-<arch> artifact resolves.
    return ["darwin-universal", `darwin-${process.arch}`];
  }
  if (process.platform === "win32") return [`win32-${process.arch}`];
  if (process.platform === "linux") return [`linux-${process.arch}`];
  return [`${process.platform}-${process.arch}`];
}

function packagedBinaryPaths(): string[] {
  // Packaged Electron layout: extraResources land in
  // <resources>/hostd/<platformDir>/<binary> beside the app.
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (!resourcesPath) return [];
  return stagedTargetIds().map((id) => join(resourcesPath, "hostd", id, executableName()));
}

/**
 * Install roots that can carry a staged `resources/hostd` tree. A standalone
 * server runs `<root>/lib/server.cjs` (or `<prefix>/current/lib`), the source
 * tree lives three ancestors below the repo root, and the bundled Node sits at
 * `<root>/runtime/node`. `process.cwd()` stays first so a launch from the repo
 * still prefers the checkout's staged artifact.
 */
function installRoots(): string[] {
  const roots = new Set<string>([resolve()]);
  const addAncestors = (start: string, depth: number): void => {
    let current = resolve(start);
    for (let index = 0; index <= depth; index += 1) {
      roots.add(current);
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  };
  addAncestors(thisDirectory, 4);
  addAncestors(dirname(process.execPath), 2);
  return [...roots];
}

function stagedResourceBinaryPaths(): string[] {
  const paths: string[] = [];
  for (const root of installRoots()) {
    for (const id of stagedTargetIds()) {
      paths.push(join(root, "resources", "hostd", id, executableName()));
    }
  }
  return paths;
}

function cargoTargetDirectory(): string {
  const targetDirectory = process.env.CARGO_TARGET_DIR?.trim();
  if (!targetDirectory) return join(resolve("native"), "target");
  return isAbsolute(targetDirectory) ? targetDirectory : resolve("native", targetDirectory);
}

function repoDebugBinaryPath(): string {
  return join(cargoTargetDirectory(), "debug", executableName());
}

function candidateBinaryPaths(): string[] {
  return [...packagedBinaryPaths(), ...stagedResourceBinaryPaths(), repoDebugBinaryPath()];
}

/**
 * Resolve the packaged/staged/debug `poracode-hostd` executable without ever
 * running cargo. `PORACODE_HOSTD_BIN` wins; a missing override returns
 * `undefined` rather than falling through to a different binary.
 */
export function tryResolveHostdBinary(): string | undefined {
  const override = process.env.PORACODE_HOSTD_BIN?.trim();
  if (override) return existsSync(override) ? override : undefined;
  for (const candidate of candidateBinaryPaths()) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseHostdResult<T>(schema: z.ZodType<T>, result: unknown, what: string): T {
  const parsed = schema.safeParse(result);
  if (!parsed.success) {
    throw new Error(`poracode-hostd ${what} returned an invalid payload.`);
  }
  return parsed.data;
}

/**
 * Parse the `--serve` ready line. Returns `undefined` for anything that is not
 * a complete ready document with custody and framed IPC coordinates.
 */
export function parseHostdReadyLine(line: string): HostdReadyLine | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.type !== "ready") return undefined;
  const custody = parsed.custody;
  if (!isRecord(custody)) return undefined;
  if (typeof custody.hostRootId !== "string") return undefined;
  if (typeof custody.fencingEpoch !== "number" || !Number.isInteger(custody.fencingEpoch)) {
    return undefined;
  }
  const framedIpc = parsed.framedIpc;
  if (!isRecord(framedIpc)) return undefined;
  if (typeof framedIpc.host !== "string") return undefined;
  if (
    typeof framedIpc.port !== "number" ||
    !Number.isInteger(framedIpc.port) ||
    framedIpc.port < 1 ||
    framedIpc.port > MAX_TCP_PORT
  ) {
    return undefined;
  }
  return parsed as unknown as HostdReadyLine;
}

interface ReadyWaitState {
  stderr: string;
}

function stderrDetail(state: ReadyWaitState): string {
  return state.stderr ? ` stderr: ${state.stderr.trim()}` : "";
}

function waitForReadyLine(
  child: ChildProcessWithoutNullStreams,
  state: ReadyWaitState,
  timeoutMs: number,
): Promise<HostdReadyLine> {
  child.stdout.setEncoding("utf8");
  return new Promise<HostdReadyLine>((resolveReady, rejectReady) => {
    let buffer = "";
    let timer: NodeJS.Timeout | undefined;
    let settled = false;

    const finish = (): void => {
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      child.stdout.off("data", onData);
      child.stdout.off("close", onStdoutClose);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      finish();
      rejectReady(error);
    };
    const onData = (chunk: string): void => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        const ready = parseHostdReadyLine(line);
        if (!ready) {
          fail(new Error(`poracode-hostd printed an unexpected ready line: ${line.slice(0, 512)}`));
          return;
        }
        finish();
        resolveReady(ready);
        return;
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      fail(
        new Error(
          `poracode-hostd exited before its ready line (code ${String(code)}, signal ${String(signal)}).${stderrDetail(state)}`,
        ),
      );
    };
    const onError = (error: Error): void => {
      fail(new Error(`Failed to launch poracode-hostd: ${error.message}`));
    };
    const onStdoutClose = (): void => {
      fail(new Error(`poracode-hostd closed stdout before its ready line.${stderrDetail(state)}`));
    };

    timer = setTimeout(() => {
      fail(
        new Error(
          `poracode-hostd did not print a ready line within ${timeoutMs}ms.${stderrDetail(state)}`,
        ),
      );
    }, timeoutMs);
    child.stdout.on("data", onData);
    child.stdout.on("close", onStdoutClose);
    child.on("exit", onExit);
    child.on("error", onError);
  });
}

function waitForExit(exit: Promise<HostdExit>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolveWait) => {
    const timer = setTimeout(() => resolveWait(false), timeoutMs);
    void exit.then(() => {
      clearTimeout(timer);
      resolveWait(true);
    });
  });
}

/**
 * A launched `poracode-hostd` owner. `launch()` resolves only after the ready
 * line is parsed and the authenticated framed IPC handshake completed.
 */
export class HostdClient {
  readonly readyInfo: HostdReadyLine;
  readonly custody: HostdCustody;

  readonly #child: ChildProcessWithoutNullStreams;
  readonly #transport: FramedIpcTransport;
  readonly #shutdownTimeoutMs: number;
  readonly #exit: Promise<HostdExit>;
  readonly #pending = new Map<number, PendingRequest>();
  #nextId = 1;
  #stderr = "";
  #closed = false;
  #closePromise: Promise<void> | undefined;

  private constructor(
    child: ChildProcessWithoutNullStreams,
    transport: FramedIpcTransport,
    readyInfo: HostdReadyLine,
    exit: Promise<HostdExit>,
    options: HostdClientOptions,
  ) {
    this.#child = child;
    this.#transport = transport;
    this.#exit = exit;
    this.#shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    this.readyInfo = readyInfo;
    this.custody = readyInfo.custody;

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-STDERR_TAIL_CHARS);
    });
    child.on("error", (error: Error) => this.#rejectPending(error));
    this.#transport.onMessage((message) => this.#handleMessage(message));
    this.#transport.onClose((error) => {
      this.#rejectPending(error ?? new Error("poracode-hostd framed IPC channel closed."));
    });
    void this.#exit.then(({ code, signal }) => {
      this.#rejectPending(
        new Error(
          `poracode-hostd exited (code ${String(code)}, signal ${String(signal)}).${stderrDetail({ stderr: this.#stderr })}`,
        ),
      );
    });
  }

  /** Spawn hostd, wait for its ready line, and authenticate the framed IPC channel. */
  static async launch(options: HostdClientOptions): Promise<HostdClient> {
    const binary = options.binaryPath ?? tryResolveHostdBinary();
    if (!binary) {
      throw new Error(
        "poracode-hostd binary was not found. Build it with `cargo build -p poracode-hostd` or set PORACODE_HOSTD_BIN.",
      );
    }
    const dataDir = resolve(options.dataDir);
    const token = randomBytes(32).toString("hex");
    const child = spawn(
      binary,
      [
        "--serve",
        "--root",
        dataDir,
        "--framed-ipc",
        "--framed-ipc-token",
        token,
        "--exit-on-stdin-eof",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    // A process that exits before close() ends stdin can emit EPIPE here.
    child.stdin.on("error", () => undefined);
    const exit = new Promise<HostdExit>((resolveExit) => {
      child.once("exit", (code, signal) => resolveExit({ code, signal }));
    });
    const state: ReadyWaitState = { stderr: "" };
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      state.stderr = (state.stderr + chunk).slice(-STDERR_TAIL_CHARS);
    });

    let transport: FramedIpcTransport | undefined;
    try {
      const readyInfo = await waitForReadyLine(
        child,
        state,
        options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      );
      const socket = createConnection({
        host: readyInfo.framedIpc.host,
        port: readyInfo.framedIpc.port,
      });
      transport = new FramedIpcTransport(socket, { role: "supervisor", token });
      await transport.ready;
      return new HostdClient(child, transport, readyInfo, exit, options);
    } catch (error) {
      transport?.close();
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      throw error;
    }
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  /** Exit status once the process has exited; `null` while it is running. */
  get exitCode(): number | null {
    return this.#child.exitCode;
  }

  async ping(): Promise<HostdPingResult> {
    const result = await this.callProcedure("ping", null);
    if (
      !isRecord(result) ||
      result.pong !== true ||
      typeof result.hostRootId !== "string" ||
      typeof result.fencingEpoch !== "number" ||
      !Number.isInteger(result.fencingEpoch)
    ) {
      throw new Error("poracode-hostd ping returned an invalid payload.");
    }
    return {
      pong: true,
      hostRootId: result.hostRootId,
      fencingEpoch: result.fencingEpoch,
    };
  }

  /** Run one `poracode-hostdb-writer` op through hostd's `db.op` envelope. */
  async executeDbOp(op: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return this.callProcedure("db.op", { op, params });
  }

  /** Every live supervisor session, ordered by thread id. */
  async listSupervisorSessions(): Promise<HostdSupervisorSession[]> {
    const result = await this.callProcedure("supervisor.listSessions", null);
    return parseHostdResult(hostdSupervisorSessionListSchema, result, "supervisor.listSessions")
      .sessions;
  }

  /** Resolve a provider id (including `provider:instance`) to its launch plan. */
  async resolveProviderPlan(providerId: string): Promise<HostdProviderLaunchPlan> {
    const result = await this.callProcedure("supervisor.resolveProvider", { providerId });
    return parseHostdResult(
      hostdProviderLaunchPlanEnvelopeSchema,
      result,
      "supervisor.resolveProvider",
    ).plan;
  }

  /** Register a live session; hostd resolves the provider's runtime lane. */
  async registerSupervisorSession(
    input: HostdSupervisorSessionRegistration,
  ): Promise<HostdSupervisorSession> {
    const result = await this.callProcedure("supervisor.registerSession", {
      threadId: input.threadId,
      providerId: input.providerId,
      generation: input.generation,
      ...(input.instanceId === undefined ? {} : { instanceId: input.instanceId }),
      ...(input.startedAtMs === undefined ? {} : { startedAtMs: input.startedAtMs }),
    });
    return parseHostdResult(
      hostdSupervisorSessionEnvelopeSchema,
      result,
      "supervisor.registerSession",
    ).session;
  }

  /** Apply a generation-fenced status/attention transition to a live session. */
  async updateSupervisorSessionState(
    input: HostdSupervisorSessionStateUpdate,
  ): Promise<HostdSupervisorSession> {
    const result = await this.callProcedure("supervisor.updateSessionState", {
      threadId: input.threadId,
      generation: input.generation,
      status: input.status,
      attention: input.attention,
      ...(input.updatedAtMs === undefined ? {} : { updatedAtMs: input.updatedAtMs }),
    });
    return parseHostdResult(
      hostdSupervisorSessionEnvelopeSchema,
      result,
      "supervisor.updateSessionState",
    ).session;
  }

  /** Remove a live session, fenced by the generation that owns it. */
  async removeSupervisorSession(
    threadId: string,
    generation: string,
  ): Promise<HostdSupervisorSession> {
    const result = await this.callProcedure("supervisor.removeSession", { threadId, generation });
    return parseHostdResult(hostdSupervisorRemovedSessionSchema, result, "supervisor.removeSession")
      .session;
  }

  /** Send one typed framed IPC procedure request. */
  callProcedure(operation: string, payload: unknown = null): Promise<unknown> {
    if (this.#closed) {
      return Promise.reject(new Error("poracode-hostd client is closed."));
    }
    const id = this.#nextId;
    this.#nextId += 1;
    return new Promise<unknown>((resolveRequest, rejectRequest) => {
      this.#pending.set(id, { resolve: resolveRequest, reject: rejectRequest });
      this.#transport.send({ id, operation, payload }, (error) => {
        if (!error) return;
        const pending = this.#pending.get(id);
        if (!pending) return;
        this.#pending.delete(id);
        pending.reject(error);
      });
    });
  }

  /** Request the graceful stdin-EOF shutdown and await process exit. Idempotent. */
  close(): Promise<void> {
    this.#closePromise ??= this.#shutdown();
    return this.#closePromise;
  }

  async #shutdown(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#transport.close();
    this.#rejectPending(new Error("poracode-hostd client is closed."));
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) return;
    if (!this.#child.stdin.destroyed) this.#child.stdin.end();
    if (await waitForExit(this.#exit, this.#shutdownTimeoutMs)) return;
    this.#child.kill("SIGTERM");
    if (await waitForExit(this.#exit, KILL_ESCALATION_TIMEOUT_MS)) return;
    this.#child.kill("SIGKILL");
    await this.#exit;
  }

  #rejectPending(error: Error): void {
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }

  #handleMessage(message: unknown): void {
    if (!isRecord(message)) return;
    if (typeof message.id !== "number") return;
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    if (message.ok === true) {
      pending.resolve(message.result ?? null);
      return;
    }
    const error = isRecord(message.error) ? message.error : {};
    const code = typeof error.code === "string" ? error.code : "error";
    const text =
      typeof error.message === "string" ? error.message : "poracode-hostd request failed";
    pending.reject(new HostdRpcError(code, text));
  }
}
