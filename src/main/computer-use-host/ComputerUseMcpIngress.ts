import type { McpThreadIdentity } from "@/shared/browserMcpThread";
import type { AgentVisionService } from "@/main/hostServices/AgentVisionService";
import { AsyncWorkTracker } from "@/shared/asyncWorkTracker";
import { joinRuntimeShutdown } from "@/shared/joinRuntimeShutdown";
import type { ComputerUseLockedUseStatus } from "@/shared/contracts/computerUse";
import {
  createComputerUseDriver,
  type CreateComputerUseDriverOptions,
} from "@/shared/host/computer-use/drivers";
import {
  LockedUseCoordinator,
  type LockedUseCoordinatorOptions,
} from "./lockedUse/LockedUseCoordinator";
import type { ComputerUseDriver, ComputerUseWindow } from "@/shared/host/computer-use/mcp/types";
import {
  StreamableHttpMcpIngress,
  type PooledMcpIdentityResolver,
  type StreamableHttpMcpIngressInfo,
} from "@/main/hostServices/StreamableHttpMcpIngress";
import type { ShellListenerControl } from "@/shared/host/remote/managedListener";
import {
  COMPUTER_USE_MCP_INSTRUCTIONS,
  TOOLS,
  dispatchTool,
  formatToolResult,
  isInteractiveToolName,
  isKnownToolName,
  normalizeToolName,
  resolveActivityDelivery,
  type ToolContext,
} from "./mcp/toolRegistry";

export type ComputerUseMcpIngressInfo = StreamableHttpMcpIngressInfo;

export interface ComputerUseTargetBounds {
  height: number;
  width: number;
  x: number;
  y: number;
}

export type ComputerUseActivityEvent =
  | { kind: "session"; threadId: string; active: boolean }
  | {
      kind: "action";
      threadId: string;
      active: boolean;
      toolName: string;
      delivery: "background" | "foreground";
      target?: string;
      targetBounds?: ComputerUseTargetBounds;
    };

export interface ComputerUseMcpIngressOptions {
  listenerScope: ShellListenerControl;
  vision?: AgentVisionService;
  resolvePooledIdentity?: PooledMcpIdentityResolver;
  driver?: ComputerUseDriver;
  driverOptions?: CreateComputerUseDriverOptions;
  onActivity?: (event: ComputerUseActivityEvent) => void;
  /**
   * Overrides the pre-observation settle (see `OBSERVATION_SETTLE_MS`). Only
   * tests set it, so they do not wait out a real app's reporting lag.
   */
  observationSettleMs?: number;
  /**
   * Locked Computer Use gates (macOS). Absent means the ingress never unlocks
   * a locked Mac. The coordinator drives this ingress's own driver.
   */
  lockedUse?: Omit<LockedUseCoordinatorOptions, "driver">;
}

export class ComputerUseMcpIngress {
  private backendNotes: string[] = [];
  /**
   * Bumped every time computer use is ended or torn down. Contexts capture the
   * value they were built with, so a pending pre-observation settle can tell
   * that the user exited while it was sleeping and stand down instead of
   * respawning the helper to capture the screen.
   */
  private generation = 0;
  /** Threads whose computer use the user has ended (Escape or badge exit). */
  private readonly exitedThreads = new Set<string>();
  private readonly driver: ComputerUseDriver;
  private readonly lockedUse: LockedUseCoordinator | null;
  /** Locked-use notes keyed by the tool result they belong to. */
  private readonly resultNotes = new WeakMap<object, string>();
  private readonly ingress: StreamableHttpMcpIngress<ToolContext>;
  private readonly prewarm = new AsyncWorkTracker();
  private starting: Promise<ComputerUseMcpIngressInfo> | undefined;
  private closing: Promise<void> | undefined;
  private stopping = false;

  constructor(private readonly options: ComputerUseMcpIngressOptions) {
    const configuredWarn = options.driverOptions?.warn;
    this.driver =
      options.driver ??
      createComputerUseDriver({
        ...options.driverOptions,
        warn: (message) => {
          this.backendNotes = [message];
          configuredWarn?.(message);
        },
      });
    this.lockedUse = options.lockedUse
      ? new LockedUseCoordinator({ ...options.lockedUse, driver: this.driver })
      : null;
    this.ingress = new StreamableHttpMcpIngress<ToolContext>({
      // Computer-use drives the host's real mouse/keyboard/windows, so the ingress
      // must never be reachable off the machine — bind loopback only (unlike the
      // browser ingress, which binds 0.0.0.0 for WSL reachability).
      bindHost: "127.0.0.1",
      serverId: "computer-use",
      listenerScope: options.listenerScope,
      ...(options.resolvePooledIdentity
        ? { resolvePooledIdentity: options.resolvePooledIdentity }
        : {}),
      serverInfo: { name: "computer_use", version: "0.2.0" },
      instructions: COMPUTER_USE_MCP_INSTRUCTIONS,
      tools: TOOLS,
      isKnownToolName,
      buildContext: (identity) => this.buildContext(identity),
      dispatchTool: (name, args, ctx) => this.dispatch(name, args, ctx),
      formatToolResult: (name, result) =>
        formatToolResult(name, result, { notes: this.notesFor(result) }),
    });
  }

  setResolvePooledIdentity(resolver: PooledMcpIdentityResolver | undefined): void {
    this.ingress.setResolvePooledIdentity(resolver);
  }

  start(): Promise<ComputerUseMcpIngressInfo> {
    if (this.stopping) return Promise.reject(new Error("Computer-use ingress is stopping."));
    if (this.starting) return this.starting;
    const barrier = Promise.withResolvers<ComputerUseMcpIngressInfo>();
    this.starting = barrier.promise;
    void this.ingress
      .start()
      .then((info) => {
        if (this.stopping) throw new Error("Computer-use ingress is stopping.");
        void this.prewarm.run(() => this.driver.describeStatus()).catch(() => {});
        if (this.stopping) throw new Error("Computer-use ingress is stopping.");
        return info;
      })
      .then(barrier.resolve, (error: unknown) => {
        if (!this.stopping) this.starting = undefined;
        barrier.reject(error);
      });
    return barrier.promise;
  }

  getInfo(): ComputerUseMcpIngressInfo | null {
    return this.ingress.getInfo();
  }

  /**
   * Turn start/end for a thread, from supervisor thread state. A stopped or
   * interrupted thread reports inactive too, which ends its locked session.
   */
  setThreadTurnActive(threadId: string, active: boolean): void {
    this.lockedUse?.setTurnActive(threadId, active);
  }

  /** Supervisor restart: every turn is gone. */
  resetThreadTurns(): void {
    this.lockedUse?.resetTurns();
  }

  /** Apply user intent immediately, including pending-unlock revocation. */
  async setLockedUseSetting(enabled: boolean): Promise<void> {
    await this.lockedUse?.settingChanged(enabled);
  }

  /** The helper's locked-use status; null when no helper can answer. */
  async lockedUseStatus(): Promise<ComputerUseLockedUseStatus | null> {
    if (this.stopping || !this.driver.lockedUseStatus) return null;
    return await this.driver.lockedUseStatus();
  }

  interruptActiveActions(threadIds: readonly string[] = []): void {
    if (this.stopping) return;
    this.lockedUse?.revokeThreads(threadIds);
    this.generation += 1;
    for (const threadId of threadIds) this.exitedThreads.add(threadId);
    for (const threadId of threadIds) this.options.vision?.stop(threadId);
    this.driver.dispose();
  }

  dispose(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopping = true;
    this.generation += 1;
    const barrier = Promise.withResolvers<void>();
    this.closing = barrier.promise;
    // Close external admission and cancel native work before waiting for tool
    // callbacks: those callbacks may need native cancellation to settle.
    void joinRuntimeShutdown(
      [
        () => this.ingress.dispose(),
        // Relock before the helper goes away; its stdin EOF relocks too.
        async () => {
          await this.lockedUse?.shutdown();
          await this.driver.close();
        },
        () =>
          this.starting?.then(
            () => undefined,
            () => undefined,
          ),
        () => this.prewarm.drain(),
      ],
      "Computer-use shutdown is unconfirmed.",
    ).then(barrier.resolve, barrier.reject);
    return barrier.promise;
  }

  private buildContext(identity: McpThreadIdentity): ToolContext {
    const { threadId } = identity;
    const generation = this.generation;
    return {
      driver: this.driver,
      // Two ways to be stale: computer use was ended while this context was in
      // flight (any generation but the current one), or it was ended for this
      // thread outright — a call that starts after the exit captures the new
      // generation, so the per-thread mark is what keeps its observations from
      // respawning the helper. Re-enabling the thread clears the mark.
      interrupted: () =>
        this.generation !== generation ||
        (threadId !== undefined && this.exitedThreads.has(threadId)),
      ...(this.options.observationSettleMs === undefined
        ? {}
        : { observationSettleMs: this.options.observationSettleMs }),
      ...(threadId
        ? {
            threadId,
            setSessionActive: (active: boolean) => {
              if (active) this.exitedThreads.delete(threadId);
              this.lockedUse?.setSessionEnabled(threadId, active);
              this.options.onActivity?.({
                kind: "session",
                threadId,
                active,
              });
            },
          }
        : {}),
    };
  }

  private notesFor(result: unknown): string[] {
    const note = result && typeof result === "object" ? this.resultNotes.get(result) : undefined;
    return note ? [...this.backendNotes, note] : this.backendNotes;
  }

  private async dispatch(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<unknown> {
    const threadId = ctx.threadId;
    if (!this.lockedUse || !threadId) return await this.dispatchObserved(name, args, ctx);
    const toolName = normalizeToolName(name);
    // A locked Mac is unlocked before the tool runs; when it stays locked the
    // tool still runs and is refused normally, with a note saying why.
    const note = ctx.interrupted?.() ? null : await this.lockedUse.prepare(threadId, toolName);
    const result = await this.dispatchObserved(name, args, ctx);
    if (toolName === "disable") await this.lockedUse.end(threadId, "disabled");
    if (note && result && typeof result === "object") this.resultNotes.set(result, note);
    return result;
  }

  private async dispatchObserved(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<unknown> {
    // Refused calls from the continuing agent must not revive the overlay or
    // vision preview after the user has ended computer use.
    if (ctx.interrupted?.()) return await dispatchTool(name, args, ctx);
    if (!this.options.vision || !ctx.threadId || ["api", "status", "list_apps"].includes(name))
      return this.dispatchAction(name, args, ctx);
    if (name === "disable") {
      this.options.vision?.stop(ctx.threadId);
      return this.dispatchAction(name, args, ctx);
    }
    let window = args.window as ComputerUseWindow | undefined;
    const capture = async () => {
      const observedWindow = window;
      if (!observedWindow?.app || typeof observedWindow.id !== "number" || ctx.interrupted?.())
        return null;
      const state = await this.driver.getWindowState({
        window: observedWindow,
        include_screenshot: true,
        include_text: false,
        format: "jpeg",
        max_dimension: 960,
      });
      const shot = state.screenshots[0];
      return shot ? { image: `data:${shot.mimeType};base64,${shot.data}` } : null;
    };
    const activity = this.options.vision.begin(ctx.threadId, "computer", normalizeToolName(name), {
      ...(window?.app && typeof window.id === "number"
        ? { target: window.title || window.app, capture }
        : {}),
    });
    try {
      const result = await this.dispatchAction(name, args, ctx);
      window =
        result && typeof result === "object" && "window" in result
          ? (result as { window: ComputerUseWindow }).window
          : window;
      activity?.finish({
        failed: Boolean(
          result && typeof result === "object" && "ok" in result && result.ok === false,
        ),
        ...(window?.app ? { target: window.title || window.app } : {}),
        capture,
      });
      return result;
    } catch (error) {
      activity?.finish({ failed: true });
      throw error;
    }
  }

  private async dispatchAction(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<unknown> {
    if (!ctx.threadId || !isInteractiveToolName(name)) {
      return await dispatchTool(name, args, ctx);
    }
    const delivery = resolveActivityDelivery(name, args);
    const target = this.readTarget(args);
    const event = {
      threadId: ctx.threadId,
      toolName: normalizeToolName(name),
      delivery,
    };
    this.options.onActivity?.({ kind: "action", ...event, active: true });
    // The activity window covers the input, not the optional post-action
    // observation: `dispatchTool` settles as soon as the input is delivered so a
    // capture cannot hold the takeover border up or keep Escape suppressed, and
    // so an unexpected foreground escalation surfaces immediately. `finally`
    // still settles the paths that never reach the hook (a thrown tool).
    let settled = false;
    const settle = (result: unknown): void => {
      if (settled) return;
      settled = true;
      let completedTarget: string | undefined;
      let completedTargetBounds: ComputerUseTargetBounds | undefined;
      if (delivery === "background" && this.wasDelivered(result, "background")) {
        completedTarget = target;
        completedTargetBounds = this.readTargetBounds(result) ?? this.readTargetBounds(args);
      }
      if (delivery === "background" && this.wasDelivered(result, "foreground")) {
        const escalated = { ...event, delivery: "foreground" as const };
        this.options.onActivity?.({ kind: "action", ...escalated, active: true });
        this.options.onActivity?.({ kind: "action", ...escalated, active: false });
      }
      this.options.onActivity?.({
        kind: "action",
        ...event,
        ...(completedTarget ? { target: completedTarget } : {}),
        ...(completedTargetBounds ? { targetBounds: completedTargetBounds } : {}),
        active: false,
      });
    };
    try {
      return await dispatchTool(name, args, { ...ctx, onInputSettled: settle });
    } finally {
      settle(undefined);
    }
  }

  private readTarget(args: Record<string, unknown>): string | undefined {
    const window =
      args.window && typeof args.window === "object"
        ? (args.window as Record<string, unknown>)
        : undefined;
    const app =
      typeof window?.app === "string" ? window.app : typeof args.app === "string" ? args.app : "";
    if (!app) return undefined;
    const leaf = app.split(/[\\/]/u).at(-1) ?? app;
    return leaf.replace(/\.[^.]+$/u, "") || leaf;
  }

  private readTargetBounds(value: unknown): ComputerUseTargetBounds | undefined {
    if (!value || typeof value !== "object") return undefined;
    const window = (value as { window?: unknown }).window;
    if (!window || typeof window !== "object") return undefined;
    const { x, y, width, height } = window as Record<string, unknown>;
    if (![x, y, width, height].every((part) => typeof part === "number" && Number.isFinite(part))) {
      return undefined;
    }
    if ((width as number) <= 0 || (height as number) <= 0) return undefined;
    return { x: x as number, y: y as number, width: width as number, height: height as number };
  }

  private wasDelivered(result: unknown, expected: "background" | "foreground"): boolean {
    if (!result || typeof result !== "object") return false;
    const record = result as { delivery?: unknown; steps?: unknown };
    const delivery = record.delivery;
    if (
      Boolean(delivery) &&
      typeof delivery === "object" &&
      (delivery as { delivered?: unknown }).delivered === expected
    ) {
      return true;
    }
    return (
      Array.isArray(record.steps) &&
      record.steps.some(
        (step) =>
          step &&
          typeof step === "object" &&
          this.wasDelivered((step as { result?: unknown }).result, expected),
      )
    );
  }
}
