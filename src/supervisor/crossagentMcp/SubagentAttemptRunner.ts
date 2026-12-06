import type { ProjectLocation, RuntimeEvent, SessionRef } from "@/shared/contracts";
import { toError } from "@/shared/errorMessage";
import {
  primeProjectShellEnv,
  resolveAgentProjectLocation,
  type StructuredSessionHandle,
} from "@/supervisor/agents/base";
import type {
  HostResourceAdmission,
  HostResourceLease,
} from "@/supervisor/runtime/hostResourceAdmission";
import {
  STRUCTURED_DISPOSAL_TIMEOUT_MS,
  type StructuredDisposalCustody,
} from "@/supervisor/runtime/threadSession/structuredDisposalCustody";
import { SubagentAttemptCustody } from "./SubagentAttemptCustody";
import { bindHostDiagnosticsReader } from "../lsp/hostDiagnosticsReader";
import { runOneShotChild, type OneShotChildHandle } from "./oneShotChild";
import type { PreparedSubagentRun, ResolvedSpawnAttempt } from "./spawnPlan";
import type { SubagentRunHost, SubagentRunStatus } from "./types";

export interface AttemptExecutionState {
  parentThreadId: string;
  childThreadId: string;
  label: string;
  plan: PreparedSubagentRun;
  handle: StructuredSessionHandle | undefined;
  oneShot: OneShotChildHandle | undefined;
  /**
   * Mirror of the structured handle's whole cleanup custody. The runner also
   * retains that generation before creation/startup finishes, independently
   * of manager map eviction.
   */
  pendingDisposal?:
    | { handle: StructuredSessionHandle; custody: StructuredDisposalCustody }
    | undefined;
  /** Host execution slot for this attempt's child process, if admitted. */
  resourceLease?: HostResourceLease;
  cancelRequested: boolean;
  /** The provider has reported working or turn.started for the dispatched turn. */
  turnStarted: boolean;
  turnDispatched: boolean;
  /** The initial turn has been acknowledged, so native steering cannot launch a second one. */
  steerReady: boolean;
  /** Captured provider identity survives process disposal for a completed follow-up. */
  sessionRef?: SessionRef;
  /** Reopen exactly this session; never silently replace it with a fresh conversation. */
  resumeSessionRef?: SessionRef;
  /**
   * Execution location this attempt's provider process actually resolved.
   * Live settings are projected against it, so a steer never reads another
   * machine's values.
   */
  resolvedProjectLocation?: ProjectLocation;
}

interface AttemptCallbacks {
  isActive(): boolean;
  onWorking(): void;
  onRuntimeEvent(event: RuntimeEvent): void;
  onSettle(status: Exclude<SubagentRunStatus, "running">, errorMessage?: string): void;
}

export interface SubagentAttemptEnvironment {
  resolveAgentProjectLocation: typeof resolveAgentProjectLocation;
  primeProjectShellEnv: typeof primeProjectShellEnv;
}

/**
 * Provider-neutral projection of live host settings onto the keys a provider
 * explicitly declares for its structured child launches. Undeclared providers
 * get nothing, so this wiring cannot change their Crew behavior; declared keys
 * without a host value are omitted rather than sent as `undefined`.
 */
export function declaredSubagentAgentSettings(
  adapter: {
    capabilities: {
      agentSettingsDefaults?: Record<string, boolean | string> | undefined;
    };
    subagentAgentSettingKeys?: readonly string[] | undefined;
  },
  resolveSettings: () => Record<string, boolean | string>,
): Record<string, boolean | string> | undefined {
  const keys = adapter.subagentAgentSettingKeys;
  if (!keys || keys.length === 0) return undefined;
  const settings = resolveSettings();
  const forwarded: Record<string, boolean | string> = {};
  for (const key of keys) {
    const value = settings[key];
    if (value !== undefined) forwarded[key] = value;
  }
  return Object.keys(forwarded).length > 0 ? forwarded : undefined;
}

/** Executes one resolved structured or one-shot attempt for a logical run. */
export class SubagentAttemptRunner {
  private readonly attempts = new WeakMap<AttemptExecutionState, SubagentAttemptCustody>();
  /**
   * Enumerable custody from the start of cleanup until confirmed retirement.
   * Entries own attempt generations, so even a reused child key cannot replace
   * an older pending cleanup or let its observer remove a successor's custody.
   */
  private readonly retainedRetirements = new Set<SubagentAttemptCustody>();

  constructor(
    private readonly host: SubagentRunHost,
    private readonly admission?: HostResourceAdmission,
    private readonly structuredDisposalTimeoutMs: number = STRUCTURED_DISPOSAL_TIMEOUT_MS,
    private readonly onRetired?: (parentThreadId: string) => void,
    private readonly environment: SubagentAttemptEnvironment = {
      resolveAgentProjectLocation,
      primeProjectShellEnv,
    },
  ) {}

  run(
    state: AttemptExecutionState,
    attemptIndex: number,
    attempt: ResolvedSpawnAttempt,
    callbacks: AttemptCallbacks,
  ): void {
    const resources = this.createCustody(state);
    void this.runResolved(state, resources, attemptIndex, attempt, callbacks);
  }

  hasLiveResources(state: AttemptExecutionState): boolean {
    return (
      this.attempts.get(state)?.hasLiveResources ??
      Boolean(
        state.handle ||
        state.oneShot ||
        (state.resourceLease && state.resourceLease.state !== "released"),
      )
    );
  }

  teardown(state: AttemptExecutionState): Promise<void> {
    const resources = this.attempts.get(state) ?? this.createCustody(state, true);
    // Enumerable from the start, including held creation/startup/interrupt.
    // Retries join this captured generation, never whichever attempt is next.
    if (resources.handle)
      state.pendingDisposal = {
        handle: resources.handle,
        custody: resources.disposal,
      };
    return this.retire(resources);
  }

  private retire(resources: SubagentAttemptCustody): Promise<void> {
    if (!resources.retired) this.retainedRetirements.add(resources);
    return resources.teardown();
  }

  private createCustody(state: AttemptExecutionState, adopt = false): SubagentAttemptCustody {
    const resources = new SubagentAttemptCustody(
      state.parentThreadId,
      state.childThreadId,
      this.structuredDisposalTimeoutMs,
      () => {
        if (this.attempts.get(state) === resources) {
          if (state.handle === resources.handle) state.handle = undefined;
          if (state.oneShot === resources.oneShot) state.oneShot = undefined;
          if (state.pendingDisposal?.custody === resources.disposal)
            state.pendingDisposal = undefined;
        }
        this.retainedRetirements.delete(resources);
        this.onRetired?.(resources.parentThreadId);
      },
    );
    this.attempts.set(state, resources);
    if (adopt) {
      resources.lease = state.resourceLease;
      if (state.handle) resources.setHandle(state.handle);
      if (state.oneShot) resources.setOneShot(state.oneShot);
    }
    return resources;
  }

  /**
   * Join/retry every child retirement that still holds capacity. Each join is
   * bounded; a still-hanging disposal keeps its custody instead of being
   * cancelled, so its eventual completion releases the slot exactly once.
   * Pass `parentThreadId` to retry only one parent's retained custody (an
   * explicit Stop must not touch another thread's children).
   */
  async retryRetirements(parentThreadId?: string): Promise<void> {
    let firstError: unknown;
    for (const resources of [...this.retainedRetirements]) {
      if (parentThreadId !== undefined && resources.parentThreadId !== parentThreadId) continue;
      if (!resources.hasLiveResources) {
        this.retainedRetirements.delete(resources);
        continue;
      }
      try {
        await resources.teardown();
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) throw toError(firstError);
  }

  private async runResolved(
    state: AttemptExecutionState,
    resources: SubagentAttemptCustody,
    attemptIndex: number,
    attempt: ResolvedSpawnAttempt,
    callbacks: AttemptCallbacks,
  ): Promise<void> {
    // Admit before any provider process: pending counts against the class
    // limit, so held starts cannot overshoot it. A refusal settles this
    // attempt as failed without launching anything.
    try {
      const lease = this.admission?.tryAcquire({
        resourceClass: "agent-session",
        key: resources.childThreadId,
      });
      if (lease) {
        resources.lease = lease;
        state.resourceLease = lease;
      }
      const projectLocation = await this.environment.resolveAgentProjectLocation(
        state.plan.projectLocation,
        attempt.config.executionEnvironment,
      );
      // Remember the real execution location for this generation so a later
      // steer projects live settings against the same machine.
      state.resolvedProjectLocation = projectLocation;
      if (projectLocation.kind !== "wsl") {
        await this.environment.primeProjectShellEnv(projectLocation.path);
      }
      if (!this.isActive(state, resources, callbacks)) return;
      if (attempt.execution === "one-shot") {
        await this.runOneShot(state, resources, attemptIndex, attempt, projectLocation, callbacks);
        return;
      }
      await this.runStructured(state, resources, attempt, projectLocation, callbacks);
    } catch (error) {
      if (this.isActive(state, resources, callbacks)) {
        callbacks.onSettle("failed", error instanceof Error ? error.message : String(error));
      }
    } finally {
      // Early returns before handle creation must never strand a pending slot.
      resources.releaseUnstarted();
    }
  }

  private isActive(
    state: AttemptExecutionState,
    resources: SubagentAttemptCustody,
    callbacks: AttemptCallbacks,
  ): boolean {
    return (
      this.attempts.get(state) === resources &&
      !resources.retiring &&
      !resources.retired &&
      callbacks.isActive() &&
      !state.cancelRequested
    );
  }

  private async runStructured(
    state: AttemptExecutionState,
    resources: SubagentAttemptCustody,
    attempt: ResolvedSpawnAttempt,
    projectLocation: ProjectLocation,
    callbacks: AttemptCallbacks,
  ): Promise<void> {
    const { adapter, config } = attempt;
    const resumeSessionRef = state.resumeSessionRef;
    const prompt = state.plan.prompt;
    const active = () => this.isActive(state, resources, callbacks);
    try {
      const mcpAccess = await this.host.resolveParentMcpAccess?.(
        resources.parentThreadId,
        { threadId: resources.childThreadId, title: state.label },
        adapter.kind,
        projectLocation,
      );
      if (!active()) return;

      // Opt-in only: a provider that declares keys gets their LIVE host values
      // for this child's own execution location; every other provider's input
      // stays byte-identical to before.
      const declaredSettings = this.host.resolveAgentSettings
        ? declaredSubagentAgentSettings(adapter, () =>
            this.host.resolveAgentSettings!(adapter, projectLocation),
          )
        : undefined;

      const handle = await resources.acquire(
        async () =>
          adapter.createStructuredSession?.({
            threadId: resources.childThreadId,
            projectLocation,
            config,
            fixedApprovalPolicy: true,
            presentationMode: "gui",
            ...(this.host.readHostDiagnostics
              ? {
                  readHostDiagnostics: bindHostDiagnosticsReader(
                    projectLocation,
                    this.host.readHostDiagnostics,
                  ),
                }
              : {}),
            ...(resumeSessionRef ? { sessionRef: resumeSessionRef } : {}),
            // Same contract as SpawnPipeline.createStructuredSession: the shared
            // runtime — not the provider — supplies `baseSpawnEnv`, so a structured
            // subagent child spawns with the provider's updater/telemetry opt-outs.
            ...(adapter.baseSpawnEnv ? { baseSpawnEnv: adapter.baseSpawnEnv } : {}),
            ...(declaredSettings ? { agentSettings: declaredSettings } : {}),
            ...(mcpAccess ?? {}),
          }),
        (created) => {
          if (!created) return;
          resources.setHandle(created);
          if (this.attempts.get(state) === resources) {
            state.handle = created;
            if (resources.retiring)
              state.pendingDisposal = {
                handle: created,
                custody: resources.disposal,
              };
          }
        },
      );
      if (!handle) {
        if (active()) callbacks.onSettle("failed", "Failed to create subagent session");
        return;
      }
      if (!active()) {
        // A superseded generation must retire its own late acquisition.
        await this.retire(resources);
        return;
      }

      handle.setListener({
        onClose: () => {
          const wasActive = active();
          resources.closed(handle);
          if (wasActive)
            callbacks.onSettle("failed", "Subagent session closed before the turn completed");
        },
        onError: (message) => {
          if (active()) callbacks.onSettle("failed", message);
        },
        onUpdate: (update) => {
          if (active() && update.sessionRef) state.sessionRef = update.sessionRef;
          if (active() && update.status === "working") {
            if (state.turnDispatched) state.turnStarted = true;
            callbacks.onWorking();
          }
          if (active() && state.turnStarted && update.status === "idle") {
            state.turnStarted = false;
            callbacks.onSettle("completed");
          }
        },
        // Opening a resumed session can replay history. Only the new turn belongs
        // to this run's result, cursor and synthetic tile.
        onRuntimeEvent: (event) => {
          if (active() && state.turnDispatched) {
            if (event.type === "turn.started") state.turnStarted = true;
            callbacks.onRuntimeEvent(
              captureRuntimePayloadOrigin(event, adapter.runtimePayloadFormatOwnerKey),
            );
          }
        },
      });

      if (!active()) return;
      if (handle.activate) await resources.start(() => handle.activate!());
      if (!active()) return;
      if (resumeSessionRef && !handle.openThread) {
        throw new Error("This subagent cannot reopen its completed session");
      }
      if (handle.openThread) {
        await resources.start(async () => {
          const sessionId = await handle.openThread!(config, resumeSessionRef);
          if (resumeSessionRef && sessionId !== resumeSessionRef.providerSessionId) {
            throw new Error("Subagent resumed a different session; follow-up was not sent");
          }
          if (active() && sessionId) {
            state.sessionRef = handle.getSessionRef?.() ?? {
              providerSessionId: sessionId,
              discoveredAt: new Date().toISOString(),
            };
          }
        });
      }
      if (!active()) return;
      if (!handle.startTurn) {
        callbacks.onSettle("failed", "Subagent session cannot start a turn");
        return;
      }
      state.turnDispatched = true;
      await handle.startTurn(prompt, config);
      if (active()) state.steerReady = true;
    } catch (error) {
      if (active())
        callbacks.onSettle("failed", error instanceof Error ? error.message : String(error));
    }
  }

  private async runOneShot(
    state: AttemptExecutionState,
    resources: SubagentAttemptCustody,
    attemptIndex: number,
    attempt: ResolvedSpawnAttempt,
    projectLocation: ProjectLocation,
    callbacks: AttemptCallbacks,
  ): Promise<void> {
    const { adapter, config } = attempt;
    const active = () => this.isActive(state, resources, callbacks);
    const prompt = state.plan.prompt;
    const itemId = `attempt-${attemptIndex + 1}-oneshot-out`;
    let opened = false;
    const ensureOpen = () => {
      if (opened) return;
      opened = true;
      callbacks.onRuntimeEvent({
        type: "item.started",
        threadId: resources.childThreadId,
        itemId,
        itemType: "assistant_message",
      });
    };

    await resources.acquire(
      () =>
        runOneShotChild({
          adapter,
          projectLocation,
          model: config.model,
          effort: config.effort,
          prompt,
          onTextDelta: (delta) => {
            if (!active()) return;
            ensureOpen();
            callbacks.onRuntimeEvent({
              type: "content.delta",
              threadId: resources.childThreadId,
              itemId,
              stream: "assistant_text",
              delta,
            });
          },
          onSettle: ({ status, errorMessage }) => {
            if (!active()) return;
            if (opened) {
              callbacks.onRuntimeEvent({
                type: "item.completed",
                threadId: resources.childThreadId,
                itemId,
              });
            }
            callbacks.onSettle(status, errorMessage);
          },
        }),
      (handle) => {
        resources.setOneShot(handle);
        if (this.attempts.get(state) === resources) {
          state.turnDispatched = true;
          state.oneShot = handle;
        }
      },
    );
    if (!active() && !resources.retired) {
      await this.retire(resources);
    }
  }
}
import { captureRuntimePayloadOrigin } from "@/shared/runtimePayloadOriginProtocol";
