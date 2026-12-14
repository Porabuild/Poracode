import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { spawnWslLineChild, type WslLineChildOpts } from "../wslChild";
import { stageWslexecHelper } from "./helper";

const HELLO_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 30_000;
const DISPOSE_TIMEOUT_MS = 2_000;
const MAX_REQUEST_FRAME_BYTES = 2 * 1024 * 1024 + 1_024;
const MAX_RESPONSE_FRAME_BYTES = 2 * 1024 * 1024 + 1_024;
const MAX_PENDING_PER_DISTRO = 256;
const RECONNECT_DELAYS_MS = [100, 250, 500, 1_000, 2_000, 4_000, 8_000] as const;

export type WslWatchScope = "git" | "worktree" | "unknown";

export interface WslWatchEvent {
  subscriptionId: string;
  scope: WslWatchScope;
  paths: string[];
}

export interface WslWatchRequest {
  projectRoot: string;
  paths: { path: string; scope: WslWatchScope }[];
  ignore?: string[];
}

export interface WslWatchClientOptions {
  spawn?: (options: WslLineChildOpts) => ChildProcess;
  deploy?: (
    distro: string,
    files: { src: string; relDest: string }[],
  ) => Promise<{ home: string; linuxBaseDir: string } | null>;
  probeArch?: (distro: string) => Promise<"x64" | "arm64" | null>;
  helpersDir?: string;
  helloTimeoutMs?: number;
  disposeTimeoutMs?: number;
  reconnectDelaysMs?: readonly number[];
  onError?: (message: string, error?: unknown) => void;
}

interface WatchState {
  readonly distro: string;
  readonly child: ChildProcess;
  readonly ready: Promise<void>;
  resolveReady: () => void;
  rejectReady: (error: Error) => void;
  readySettled: boolean;
  closed: boolean;
  retirement?: Promise<void>;
}

interface PendingRequest {
  readonly state: WatchState;
  readonly resolve: (data: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface Subscription {
  readonly distro: string;
  readonly id: string;
  readonly body: Record<string, unknown>;
  readonly listener: (event: WslWatchEvent) => void;
  active: boolean;
  everRegistered: boolean;
  state?: WatchState | undefined;
  registering?: Promise<void> | undefined;
}

interface WatchHello {
  helper: "poracode-wslexec";
  protocolVersion: 1;
  mode: "watch";
}

interface WatchResponse {
  id: string;
  ok: boolean;
  data?: unknown;
  code?: string;
  message?: string;
}

function asError(error: unknown, fallback: string): Error {
  return error instanceof Error ? error : new Error(fallback);
}

/** Maintains typed filesystem watch subscriptions over native wslexec. */
export class WslWatchClient {
  private readonly states = new Map<string, WatchState>();
  private readonly starting = new Map<string, Promise<WatchState>>();
  private readonly retiring = new Map<string, Promise<void>>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly pendingIds = new Map<WatchState, Set<string>>();
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly closedChildren = new WeakSet<ChildProcess>();
  private disposed = false;
  private disposePromise: Promise<void> | undefined;
  private reconnectAttempt = new Map<string, number>();

  constructor(private readonly options: WslWatchClientOptions = {}) {}

  async subscribe(
    distro: string,
    subscriptionId: string,
    request: WslWatchRequest,
    listener: (event: WslWatchEvent) => void,
  ): Promise<void> {
    if (this.disposed) throw new Error("WSL watch client is disposed.");
    if (!distro || !subscriptionId)
      throw new Error("WSL watch requires a distro and subscription id.");
    const existing = this.subscriptions.get(subscriptionId);
    if (existing) {
      if (existing.distro !== distro)
        throw new Error("WSL watch subscription id is already in use.");
      if (existing.registering) await existing.registering;
      if (this.disposed || !existing.active || this.subscriptions.get(subscriptionId) !== existing)
        throw new Error("WSL watch subscription is no longer active.");
      return;
    }
    const entry: Subscription = {
      distro,
      id: subscriptionId,
      body: { ...request, subscriptionId, ignore: request.ignore ?? [] },
      listener,
      active: true,
      everRegistered: false,
    };
    this.subscriptions.set(subscriptionId, entry);
    const registering = this.registerSubscription(entry);
    entry.registering = registering;
    try {
      await registering;
    } catch (error) {
      await this.removeSubscription(entry, 0);
      throw error;
    } finally {
      if (entry.registering === registering) entry.registering = undefined;
    }
  }

  async unsubscribe(distro: string, subscriptionId: string): Promise<void> {
    const entry = this.subscriptions.get(subscriptionId);
    if (!entry || entry.distro !== distro) return;
    await this.removeSubscription(entry, REQUEST_TIMEOUT_MS);
  }

  dispose(): Promise<void> {
    this.disposePromise ??= this.disposeOnce();
    return this.disposePromise;
  }

  private async registerSubscription(entry: Subscription): Promise<void> {
    const state = await this.ensureHelper(entry.distro);
    if (!entry.active || this.subscriptions.get(entry.id) !== entry) return;
    if (entry.state === state) return;
    entry.state = state;
    try {
      await this.sendRequest(state, "/v1/watch/subscribe", entry.body, REQUEST_TIMEOUT_MS);
    } catch (error) {
      if (entry.state === state) entry.state = undefined;
      throw error;
    }
    if (!entry.active || state.closed) return;
    entry.state = state;
    entry.everRegistered = true;
  }

  private async ensureHelper(distro: string): Promise<WatchState> {
    if (this.disposed) throw new Error("WSL watch client is disposed.");
    const retirement = this.retiring.get(distro);
    if (retirement) {
      try {
        await retirement;
      } catch (error) {
        if (this.retiring.get(distro) === retirement) throw error;
      }
    }
    if (this.disposed) throw new Error("WSL watch client is disposed.");
    const current = this.states.get(distro);
    if (current && !current.closed) return current;
    const existing = this.starting.get(distro);
    if (existing) {
      const state = await existing;
      if (this.disposed) throw new Error("WSL watch client is disposed.");
      return state;
    }
    const starting = this.startHelper(distro)
      .then(async (state) => {
        await this.restoreSubscriptions(state);
        if (state.closed) throw new Error(`WSL watch helper exited in distro "${distro}".`);
        return state;
      })
      .finally(() => this.starting.delete(distro));
    this.starting.set(distro, starting);
    return starting;
  }

  private async startHelper(distro: string): Promise<WatchState> {
    const { linuxBinary } = await stageWslexecHelper(distro, this.options);
    if (this.disposed) throw new Error("WSL watch client is disposed.");

    let state: WatchState | undefined;
    const earlyLines: string[] = [];
    const spawn = this.options.spawn ?? spawnWslLineChild;
    const child = spawn({
      distro,
      argv: [linuxBinary, "--watch-v1"],
      stdin: "pipe",
      onLine: (line) => {
        if (state) this.onLine(state, line);
        else earlyLines.push(line);
      },
      onError: () => {
        if (state) this.failHelper(state, new Error("WSL watch helper process failed."), false);
      },
    });
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    void ready.catch(() => undefined);
    state = {
      distro,
      child,
      ready,
      resolveReady,
      rejectReady,
      readySettled: false,
      closed: false,
    };
    this.states.set(distro, state);
    this.pendingIds.set(state, new Set());
    child.stdin?.on("error", () =>
      this.failHelper(state!, new Error("WSL watch helper input pipe failed."), false),
    );
    child.once("exit", () => this.onChildExit(state!));
    child.once("close", () => {
      this.closedChildren.add(child);
      if (this.retiring.get(distro) === state!.retirement) this.retiring.delete(distro);
      this.onChildExit(state!);
    });
    for (const line of earlyLines) this.onLine(state, line);

    const timer = setTimeout(() => {
      if (!state!.readySettled) {
        this.failHelper(
          state!,
          new Error(`WSL watch helper hello timed out in distro "${distro}".`),
          true,
        );
      }
    }, this.options.helloTimeoutMs ?? HELLO_TIMEOUT_MS);
    timer.unref?.();
    try {
      await ready;
    } catch (error) {
      throw asError(error, "WSL watch helper failed to start.");
    } finally {
      clearTimeout(timer);
    }
    return state;
  }

  private async restoreSubscriptions(state: WatchState): Promise<void> {
    const entries = [...this.subscriptions.values()].filter(
      (entry) => entry.active && entry.distro === state.distro && entry.everRegistered,
    );
    await Promise.all(
      entries.map(async (entry) => {
        entry.state = state;
        try {
          await this.sendRequest(state, "/v1/watch/subscribe", entry.body, REQUEST_TIMEOUT_MS);
        } catch (error) {
          if (entry.state === state) entry.state = undefined;
          this.options.onError?.(`could not restore WSL watch ${entry.id}`, error);
          if (entry.active && this.subscriptions.get(entry.id) === entry) {
            const failure = asError(error, "WSL watch subscription restoration failed.");
            this.failHelper(state, failure, true);
            throw failure;
          }
        }
      }),
    );
  }

  private sendRequest<T>(
    state: WatchState,
    op: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<T> {
    if (state.closed || !this.isWritable(state.child))
      return Promise.reject(
        new Error(`WSL watch helper is unavailable for distro "${state.distro}".`),
      );
    const id = randomUUID();
    const line = `${JSON.stringify({ id, op, body })}\n`;
    if (Buffer.byteLength(line, "utf8") > MAX_REQUEST_FRAME_BYTES)
      return Promise.reject(new Error("WSL watch request exceeds the frame limit."));
    const ids = this.pendingIds.get(state) ?? new Set<string>();
    this.pendingIds.set(state, ids);
    if (ids.size >= MAX_PENDING_PER_DISTRO)
      return Promise.reject(
        new Error(`WSL watch helper is overloaded in distro "${state.distro}".`),
      );

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(id);
          ids.delete(id);
          reject(
            Object.assign(new Error(`WSL watch request timed out for operation "${op}".`), {
              code: "ETIMEOUT",
            }),
          );
          this.failHelper(
            state,
            new Error("WSL watch helper stopped after an operation timeout."),
            true,
          );
        },
        Math.max(1, timeoutMs),
      );
      timer.unref?.();
      this.pending.set(id, { state, resolve: (data) => resolve(data as T), reject, timer });
      ids.add(id);
      try {
        state.child.stdin!.write(line, (error?: Error | null) => {
          if (error) this.failHelper(state, new Error("WSL watch helper input pipe failed."), true);
        });
      } catch {
        this.failHelper(state, new Error("WSL watch helper input pipe failed."), true);
      }
    });
  }

  private onLine(state: WatchState, line: string): void {
    if (Buffer.byteLength(line, "utf8") > MAX_RESPONSE_FRAME_BYTES) {
      this.failHelper(state, new Error("WSL watch response exceeded the frame limit."), true);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.failHelper(state, new Error("WSL watch helper emitted invalid JSON."), true);
      return;
    }
    if (!state.readySettled) {
      const hello = parsed as Partial<WatchHello> | null;
      if (
        !hello ||
        hello.helper !== "poracode-wslexec" ||
        hello.protocolVersion !== 1 ||
        hello.mode !== "watch"
      ) {
        this.failHelper(
          state,
          new Error(`WSL watch protocol mismatch in distro "${state.distro}".`),
          true,
        );
        return;
      }
      state.readySettled = true;
      state.resolveReady();
      return;
    }
    const event = parsed as {
      type?: unknown;
      subscriptionId?: unknown;
      scope?: unknown;
      paths?: unknown;
    } | null;
    if (event?.type === "watch") {
      this.onWatchEvent(state, event);
      return;
    }
    const response = parsed as Partial<WatchResponse> | null;
    if (
      !response ||
      typeof response.id !== "string" ||
      typeof response.ok !== "boolean" ||
      (response.ok === false &&
        (typeof response.code !== "string" || typeof response.message !== "string"))
    ) {
      this.failHelper(state, new Error("WSL watch helper emitted a malformed response."), true);
      return;
    }
    const pending = this.pending.get(response.id);
    if (!pending || pending.state !== state) return;
    this.pending.delete(response.id);
    this.pendingIds.get(state)?.delete(response.id);
    clearTimeout(pending.timer);
    if (response.ok) pending.resolve(response.data);
    else pending.reject(Object.assign(new Error(response.message), { code: response.code }));
  }

  private onWatchEvent(
    state: WatchState,
    raw: { subscriptionId?: unknown; scope?: unknown; paths?: unknown },
  ): void {
    if (typeof raw.subscriptionId !== "string" || !Array.isArray(raw.paths)) return;
    const entry = this.subscriptions.get(raw.subscriptionId);
    if (!entry || !entry.active || entry.distro !== state.distro || entry.state !== state) return;
    const paths = raw.paths.filter((path): path is string => typeof path === "string");
    const scope: WslWatchScope =
      raw.scope === "git" || raw.scope === "worktree" || raw.scope === "unknown"
        ? raw.scope
        : "unknown";
    try {
      entry.listener({ subscriptionId: entry.id, scope, paths });
    } catch (error) {
      this.options.onError?.(`WSL watch listener ${entry.id} failed`, error);
    }
  }

  private onChildExit(state: WatchState): void {
    if (state.closed) return;
    this.failHelper(
      state,
      new Error(`WSL watch helper exited in distro "${state.distro}".`),
      false,
    );
    if (
      [...this.subscriptions.values()].some(
        (entry) => entry.active && entry.distro === state.distro,
      )
    ) {
      this.scheduleReconnect(state.distro);
    }
  }

  private failHelper(state: WatchState, error: Error, kill: boolean): void {
    if (state.closed) return;
    state.closed = true;
    if (!state.readySettled) {
      state.readySettled = true;
      state.rejectReady(error);
    }
    if (this.states.get(state.distro) === state) this.states.delete(state.distro);
    for (const [id, pending] of this.pending) {
      if (pending.state !== state) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      this.pendingIds.get(state)?.delete(id);
      pending.reject(error);
    }
    for (const entry of this.subscriptions.values()) {
      if (entry.state === state) entry.state = undefined;
    }
    this.pendingIds.delete(state);
    const retirement = kill
      ? this.terminateChild(state.child)
      : this.waitForChildClose(
          state.child,
          this.options.disposeTimeoutMs ?? DISPOSE_TIMEOUT_MS,
        ).then((closed) => {
          if (!closed) throw new Error("WSL watch helper did not close after process exit.");
        });
    state.retirement = retirement;
    this.retiring.set(state.distro, retirement);
    void retirement.then(
      () => {
        if (this.retiring.get(state.distro) === retirement) this.retiring.delete(state.distro);
      },
      (retirementError) =>
        this.options.onError?.(
          `could not stop WSL watch helper in ${state.distro}`,
          retirementError,
        ),
    );
    if (
      !this.disposed &&
      [...this.subscriptions.values()].some(
        (entry) => entry.active && entry.distro === state.distro,
      )
    ) {
      this.scheduleReconnect(state.distro);
    }
  }

  private scheduleReconnect(distro: string): void {
    if (this.disposed || this.reconnectTimers.has(distro)) return;
    if (![...this.subscriptions.values()].some((entry) => entry.active && entry.distro === distro))
      return;
    const attempt = this.reconnectAttempt.get(distro) ?? 0;
    const delays = this.options.reconnectDelaysMs ?? RECONNECT_DELAYS_MS;
    const delay = delays[Math.min(attempt, Math.max(0, delays.length - 1))] ?? 1_000;
    this.reconnectAttempt.set(distro, attempt + 1);
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(distro);
      void this.ensureHelper(distro)
        .then(() => this.reconnectAttempt.delete(distro))
        .catch((error) => {
          this.options.onError?.(`WSL watch helper reconnect failed in ${distro}`, error);
          this.scheduleReconnect(distro);
        });
    }, delay);
    timer.unref?.();
    this.reconnectTimers.set(distro, timer);
  }

  private async removeSubscription(entry: Subscription, timeoutMs: number): Promise<void> {
    if (this.subscriptions.get(entry.id) !== entry) return;
    entry.active = false;
    this.subscriptions.delete(entry.id);
    const state = entry.state;
    entry.state = undefined;
    if (state && !state.closed) {
      await this.sendRequest(
        state,
        "/v1/watch/unsubscribe",
        { subscriptionId: entry.id },
        timeoutMs,
      ).catch((error) => this.options.onError?.(`WSL watch unsubscribe ${entry.id} failed`, error));
    }
    if (
      ![...this.subscriptions.values()].some(
        (other) => other.active && other.distro === entry.distro,
      )
    ) {
      const timer = this.reconnectTimers.get(entry.distro);
      if (timer) clearTimeout(timer);
      this.reconnectTimers.delete(entry.distro);
      this.reconnectAttempt.delete(entry.distro);
    }
  }

  private async disposeOnce(): Promise<void> {
    this.disposed = true;
    for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
    this.reconnectTimers.clear();
    await Promise.all(
      [...this.subscriptions.values()].map((entry) =>
        this.removeSubscription(entry, DISPOSE_TIMEOUT_MS),
      ),
    );
    const states = [...this.states.values()];
    for (const state of states)
      this.failHelper(state, new Error("WSL watch client disposed."), true);
    const starts = [...this.starting.values()].map((start) =>
      start.catch((error: unknown) => {
        if (error instanceof Error && error.message === "WSL watch client is disposed.") return;
        throw error;
      }),
    );
    const results = await Promise.allSettled([
      ...this.retiring.values(),
      ...starts,
      ...states.map((state) =>
        this.waitForChildClose(
          state.child,
          this.options.disposeTimeoutMs ?? DISPOSE_TIMEOUT_MS,
        ).then((closed) => {
          if (!closed) throw new Error("WSL watch helper did not confirm close during disposal.");
        }),
      ),
    ]);
    this.states.clear();
    this.subscriptions.clear();
    this.pending.clear();
    this.pendingIds.clear();
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failure) throw failure.reason;
  }

  private async terminateChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      if (
        await this.waitForChildClose(child, this.options.disposeTimeoutMs ?? DISPOSE_TIMEOUT_MS)
      )
        return;
      throw new Error("WSL watch helper did not close after process exit.");
    }
    if (this.closedChildren.has(child)) {
      return;
    }
    try {
      child.stdin?.end();
    } catch {
      // Continue to bounded process-tree shutdown.
    }
    if (await this.waitForChildClose(child, this.options.disposeTimeoutMs ?? DISPOSE_TIMEOUT_MS))
      return;
    try {
      child.kill("SIGTERM");
    } catch {
      // Confirm closure below.
    }
    if (await this.waitForChildClose(child, this.options.disposeTimeoutMs ?? DISPOSE_TIMEOUT_MS))
      return;
    try {
      child.kill("SIGKILL");
    } catch {
      // Confirm closure below.
    }
    if (!(await this.waitForChildClose(child, 1_000)))
      throw new Error("WSL watch helper did not confirm exit after SIGKILL.");
  }

  private waitForChildClose(child: ChildProcess, timeoutMs: number): Promise<boolean> {
    if (this.closedChildren.has(child)) return Promise.resolve(true);
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (timer !== undefined) clearTimeout(timer);
        child.off("close", finish);
        resolve(true);
      };
      child.once("close", finish);
      timer = setTimeout(() => {
        child.off("close", finish);
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
    });
  }

  private isWritable(child: ChildProcess): boolean {
    return Boolean(
      child.stdin &&
      !child.stdin.destroyed &&
      child.stdin.writable &&
      child.exitCode === null &&
      child.signalCode === null &&
      !child.killed,
    );
  }
}
