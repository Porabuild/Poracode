import type { ProviderTransportProcess } from "@/shared/native/providerTransportClient";
import type {
  PromptSegment,
  RuntimeEvent,
  SessionRef,
  ThreadConfig,
  ThreadGoalControl,
  ThreadServerRequestId,
} from "@/shared/contracts";
import { buildPromptContentBlocks } from "@/shared/promptContent";
import {
  createKnownSessionRef,
  mergeSpawnEnv,
  type CreateStructuredSessionInput,
  type StartTurnOptions,
  type StructuredSessionHandle,
  type StructuredSessionListener,
  type StructuredTurnResult,
} from "../../base";
import { resolveAgentBinaryPath } from "../../binaryResolver";
import {
  closePlanAggregator,
  createPlanAggregator,
  replaceAllPlanTasks,
  type PlanStepStatus,
} from "../../planAggregator";
import { buildQuestionAnswerEvents } from "../../questionAnswerEvents";
import { buildMuseServeArgs, toMspApprovalMode } from "./argv";
import {
  MUSE_CONTRIBUTOR_MODE_ENV,
  museContributorModeOptedIn,
  museEffectiveContributorMode,
  museEffectiveModelId,
  museLaunchRequiresRestart,
  museStandardBaseModelId,
  museStandardModeEnv,
} from "../contributorMode";
import { isMuseContributorRejection } from "../contributorFallback";
import { MuseMspApprovalDecisions } from "./approvalDecisions";
import {
  aliasMuseMspItem,
  completeOpenMuseMspItems,
  createMuseMspItemMapperState,
  mapMuseMspDelta,
  mapMuseMspGoalChanged,
  type MuseMspItem,
} from "./canonicalMapping";
import { MuseMspClient, spawnMuseServeHost, type SpawnMuseServeHostOptions } from "./client";
import { stopMuseServeHost } from "./hostLifecycle";
import {
  assertMspSchemaVersion,
  MspRpcError,
  parseMspModelListResult,
  type MspModelListResult,
} from "./protocol";
import {
  buildMuseUserInputAnswers,
  isMuseCancelResponse,
  museApprovalRequestType,
  museRequestOutcome,
  readMuseQuestions,
  resolveMuseApprovalChoiceId,
  settledMuseQuestionAnswers,
  type PendingApproval,
  type PendingRequest,
  type PendingUserInput,
} from "./requestMapping";
import { mintMspCommandId } from "./uuidv7";
import { dispatchMuseGoalCommand } from "./goalCommands";
import {
  isMuseCompactCommand,
  museGoalCommandMethod,
  parseMuseGoalCommand,
  type MuseGoalCommand,
} from "./localCommands";
import { buildMuseTurnInput } from "./turnInput";
import { buildMuseMspMcpServers } from "../mcpLaunch";
import { MuseSubagentTranscripts, museHistoryItems } from "./subagentTranscripts";
import { MuseSubagentObserver } from "./subagentObserver";
import { MuseMspToolOutputs } from "./toolOutputs";
import { isMuseSubagentRun } from "./subagentMapping";
import { msg } from "@/shared/messages";
import { isFullBypassApprovalPolicy } from "@/shared/agents/unrestrictedPermissions";

/**
 * How long the `/compact` turn stays open waiting for the host's `compaction`
 * item. On a real host the item lands a few seconds after the command ack;
 * this is only a safety net so a silent host can never wedge the thread in
 * "working".
 */
const COMPACT_ITEM_TIMEOUT_MS = 30_000;

/** Best-effort budget for the optional `model/list` provider lookup at launch. */
const MSP_PROVIDER_LOOKUP_TIMEOUT_MS = 10_000;

/**
 * Provider-private notice that one settled turn failed with the exact
 * contributor rejection this host can retry in Standard. Delivered after the
 * turn's terminal is recorded, with everything the retry decision needs.
 */
export interface MuseContributorTurnRejection {
  readonly turnId: string;
  readonly modelId: string;
  readonly rejection: { kind: string; message: string; retryable: boolean };
  /** Canonical events this handle emitted for that attempt. */
  readonly events: readonly RuntimeEvent[];
}

/**
 * Synchronous decision handed to the provider-private observer *before* the
 * canonical failure is published. Returning `true` means recovery has taken
 * the attempt: the session then settles its own turn bookkeeping silently, so
 * no failed terminal, error, or idle status escapes into the thread. Returning
 * `false` keeps the ordinary path untouched.
 */
export type MuseContributorRejectionObserver = (rejection: MuseContributorTurnRejection) => boolean;

const NOOP_LISTENER: StructuredSessionListener = {
  onClose() {},
  onError() {},
  onUpdate() {},
};

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function turnState(value: unknown): "completed" | "failed" | "cancelled" {
  if (value === "failed") return "failed";
  if (value === "cancelled") return "cancelled";
  return "completed";
}

function approvalPolicyFromMspMode(
  mode: unknown,
  current: ThreadConfig["approvalPolicy"],
): ThreadConfig["approvalPolicy"] {
  if (mode === "promptUnmatched") return "untrusted";
  if (mode === "onRequest" || mode === "denyUnmatched") return "on-request";
  if (mode === "allowAll") {
    return current === "yolo" || current === "bypassPermissions" ? current : "never";
  }
  return current;
}

/**
 * The choice to take when the app answers an approval itself: a
 * session-scoped approval when the host offers one (it stops re-asking for
 * the same requirement), else a one-shot approval. Returns undefined when the
 * host offered no approving choice — such an approval must reach the user.
 */
function autoApproveChoiceId(choices: readonly Record<string, unknown>[]): string | undefined {
  const pick = (decision: string) =>
    stringValue(choices.find((choice) => choice["decision"] === decision)?.["choiceId"]);
  return pick("approvedForSession") ?? pick("approved");
}

function workspaceRoot(input: CreateStructuredSessionInput): string {
  return input.projectLocation.kind === "wsl"
    ? input.projectLocation.linuxPath
    : input.projectLocation.path;
}

/** Structured Muse Code GUI session backed by the installed `muse serve` MSP host. */
function readOnlyPermissionProfileId(result: Record<string, unknown>): string | undefined {
  const profiles = Array.isArray(result["profiles"]) ? result["profiles"] : [];
  for (const raw of profiles) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    const id = row["profileId"];
    if (typeof id !== "string") continue;
    if ((id === ":read-only" || id === "read-only") && row["available"] !== false) return id;
  }
  return undefined;
}

export class MuseMspStructuredSession implements StructuredSessionHandle {
  private pendingTurnStartState: { interrupted: boolean } | undefined;
  readonly launchOptions;
  private listener: StructuredSessionListener = NOOP_LISTENER;
  private readonly mapper;
  private readonly toolOutputs;
  private readonly subagents;
  private readonly subagentObserver;
  private readonly planAggregator;
  private readonly approvalDecisions;
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private readonly pendingUserItems = new Map<string, string>();
  private readonly emittedTurnIds = new Set<string>();
  private readonly completedTurnIds = new Set<string>();
  private readonly ownedSessionIds = new Set<string>();
  private bufferedEvents: RuntimeEvent[] = [];
  private currentConfig: ThreadConfig;
  private sessionId: string | undefined;
  /**
   * Model id most recently sent to the host (`session/start`, resume echo, or
   * `session/setModel`). Compared instead of the requested config so a saved
   * `-contributor` alias downgraded for Standard mode is not re-sent on every
   * turn.
   */
  private hostModelId: string | undefined;
  private activeTurnId: string | undefined;
  private pendingTurnStart: Promise<void> | undefined;
  private status: "idle" | "working" | "needs_approval" | "needs_reply" | "error" = "idle";
  private attention: "none" | "working" | "needs_approval" | "needs_reply" = "none";
  private activated = false;
  private disposed = false;
  private disposePromise: Promise<void> | undefined;
  private releaseHostPromise: Promise<void> | undefined;
  private transportErrorReported = false;
  private transportCloseReported = false;
  private pendingCompact: { turnId: string; timer: NodeJS.Timeout } | undefined;
  private usageEpoch = 0;
  private usageScopeFresh = false;
  /** True once a completion reported unsplit `cachedTokens` without read/write breakdown. */
  private hasUnsplitCachedUsage = false;
  /** MSP `config.mcpServers` for this launch; undefined when the set is empty. */
  private readonly sessionMcpServers;
  /** Whether the host granted `sessionMcp` at initialize. */
  private sessionMcpGranted = false;
  /** Exact host-catalog profile id admitted for this session's read-only launch. */
  private readOnlyPermissionProfile: string | undefined;
  /**
   * Contributor mode fixed on this host process at launch. `MUSE_CONTRIBUTOR_MODE`
   * is read when `muse serve` starts and cannot change afterward, so a later
   * model/mode change needs a fresh process.
   */
  /** Launch model's base id and opt-in snapshot, paired with the mode above. */
  private readonly launchBaseModelId: string;
  private readonly launchOptedIn: boolean;
  /** Contributor mode this process actually launched with. */
  private readonly launchMode: boolean;
  /** True when this handle is a Standard successor (pinned for its lifetime). */
  private readonly forcedStandard: boolean;
  /**
   * Latest turn this handle knows closed `completed`, from the live terminal or
   * a resume's `.lastTurn`. A cold fork cuts here; anything else fails safe.
   */
  private lastCompletedTurnId: string | undefined;
  /**
   * Provider-private observer for the exact contributor rejection, called after
   * the turn's terminal is recorded. Carries the turn identity and the
   * canonical events this handle emitted for it.
   */
  private contributorRejectionObserver: MuseContributorRejectionObserver | undefined;
  /** Canonical events emitted since the newest `turn.started`. */
  private attemptEvents: RuntimeEvent[] = [];
  /** Cold-fork source this successor must open from, when one was provided. */
  private readonly forkSource: { sessionId: string; lastTurnId: string } | undefined;
  /**
   * What this handle knows about the history behind its session. A Standard
   * successor may only cut a fork at a completed turn; a fresh session may
   * start new, and an unverifiable resume must never be replayed.
   */
  private historyTrust: "empty" | "completed-turn" | "unknown" = "empty";
  private constructor(
    private readonly input: CreateStructuredSessionInput,
    private readonly child: ProviderTransportProcess,
    private readonly client: MuseMspClient,
    private readonly hostCookie: string,
    observerOptions: SpawnMuseServeHostOptions,
    launch: {
      modelId: string;
      contributorMode: boolean;
      forcedStandard?: boolean;
      forkSource?: { sessionId: string; lastTurnId: string };
    },
  ) {
    this.forkSource = launch.forkSource;
    this.launchOptions = {
      suppressResumeConfigOverrides: true,
      ...(input.agentSettings ? { agentSettings: input.agentSettings } : {}),
    };
    this.currentConfig = input.config;
    this.launchBaseModelId = museStandardBaseModelId(launch.modelId);
    this.launchOptedIn = museContributorModeOptedIn(input.agentSettings);
    this.launchMode = launch.contributorMode;
    this.forcedStandard = launch.forcedStandard === true;
    const mcpServers = buildMuseMspMcpServers(input.mcpServers ?? []);
    this.sessionMcpServers = Object.keys(mcpServers).length > 0 ? mcpServers : undefined;
    this.toolOutputs = new MuseMspToolOutputs(input.projectLocation, input.threadId, (event) => {
      if (!this.disposed && !this.transportCloseReported) this.emit(event);
    });
    this.mapper = createMuseMspItemMapperState(input.threadId, (itemId, item) => {
      if (this.sessionId) void this.toolOutputs.observe(this.sessionId, itemId, item);
    });
    this.subagentObserver = new MuseSubagentObserver(
      input.projectLocation,
      observerOptions,
      (method, params) => this.subagents.handleNotification(method, params),
      () => this.subagents.onViewDisconnected(),
      client,
    );
    this.subagents = new MuseSubagentTranscripts(
      input.projectLocation,
      this.subagentObserver,
      this.mapper,
      (events) => this.emitMany(events),
      this.toolOutputs,
    );
    this.planAggregator = createPlanAggregator(input.threadId, "muse-plan");
    this.approvalDecisions = new MuseMspApprovalDecisions(
      client,
      () => this.requireSessionId(),
      (approvalId, decision) => this.resolveRequestFromNotification(approvalId, decision),
    );
    client.onNotification((method, params) => this.handleNotification(method, params));
    client.onError((error) => this.handleTransportError(error));
    client.onServerRequest(({ method, params }) => this.handleServerRequest(method, params));
    child.once("close", (code, signal) => this.handleTransportClose(code, signal));
    child.once("error", (error) => this.handleTransportError(error));
  }

  static async create(input: CreateStructuredSessionInput): Promise<MuseMspStructuredSession> {
    const model = museEffectiveModelId(input.config.model, input.agentSettings, true);
    return MuseMspStructuredSession.spawn(input, {
      modelId: model,
      contributorMode: museEffectiveContributorMode(input.config.model, input.agentSettings, true),
    });
  }

  /**
   * A writer whose contributor mode is forced OFF regardless of the user's
   * opt-in. The Standard successor of a rejected Contributor attempt uses
   * this; the model id resolves from the tables alone. With `forkSource` it
   * opens a cold fork from that source's last completed turn instead of a
   * fresh session — the source host is never resumed or replayed.
   */
  static async createStandard(
    input: CreateStructuredSessionInput,
    forkSource?: { sessionId: string; lastTurnId: string },
  ): Promise<MuseMspStructuredSession> {
    return MuseMspStructuredSession.spawn(
      input,
      {
        modelId: museStandardBaseModelId(input.config.model),
        contributorMode: false,
        forcedStandard: true,
      },
      forkSource,
    );
  }

  private static async spawn(
    input: CreateStructuredSessionInput,
    launch: { modelId: string; contributorMode: boolean; forcedStandard?: boolean },
    forkSource?: { sessionId: string; lastTurnId: string },
  ): Promise<MuseMspStructuredSession> {
    const executablePath = resolveAgentBinaryPath(input.projectLocation, "muse");
    const extraEnv = mergeSpawnEnv(input.baseSpawnEnv, input.env);
    // Contributor mode is the user's opt-in (Poracode's `allowModelTraining`
    // setting), and Ember is Standard-only. The writer host always gets an
    // explicit mode for its launch model — including a downgraded model id for
    // a saved `-contributor` alias — so an inherited env value can never opt a
    // thread in on the user's behalf.
    const writerEnv = {
      ...extraEnv,
      [MUSE_CONTRIBUTOR_MODE_ENV]: launch.contributorMode ? "1" : "0",
    };
    const hosted = await spawnMuseServeHost(input.projectLocation, {
      ...(executablePath ? { executablePath } : {}),
      serveArgs: buildMuseServeArgs(input.config.approvalPolicy),
      extraEnv: writerEnv,
      label: "[muse-msp]",
      isolateCwd: false,
    });
    return new MuseMspStructuredSession(
      input,
      hosted.child,
      new MuseMspClient(hosted.transport),
      hosted.hostCookie,
      {
        ...(executablePath ? { executablePath } : {}),
        // The observer host only reads transcripts: Standard mode, always.
        extraEnv: museStandardModeEnv(extraEnv),
        serveArgs: buildMuseServeArgs(undefined),
        label: "[muse-subagent-view]",
      },
      { ...launch, ...(forkSource ? { forkSource } : {}) },
    );
  }

  /** Latest completed turn this handle can safely fork from, if any. */
  latestCompletedTurnId(): string | undefined {
    return this.lastCompletedTurnId;
  }

  /**
   * How a Standard successor may carry this session's history forward:
   * `fork` at the named completed turn, `fresh` only when the session is known
   * to have none, or `none` when the history cannot be verified — in which
   * case the wrapper must fail safe rather than replay it.
   */
  successorHistory():
    | { kind: "fork"; sessionId: string; lastTurnId: string }
    | { kind: "fresh" }
    | { kind: "none" } {
    if (this.historyTrust === "unknown") return { kind: "none" };
    const sessionId = this.sessionId;
    if (this.historyTrust === "completed-turn" && sessionId && this.lastCompletedTurnId) {
      return { kind: "fork", sessionId, lastTurnId: this.lastCompletedTurnId };
    }
    if (this.historyTrust === "empty") return { kind: "fresh" };
    return { kind: "none" };
  }

  /** Stable ref for the session this host currently has open. */
  getSessionRef(): SessionRef | undefined {
    return this.sessionId ? createKnownSessionRef(this.sessionId) : undefined;
  }

  /** Watch for the exact contributor rejection on the next settled turn. */
  observeContributorRejection(observer: MuseContributorRejectionObserver | undefined): void {
    this.contributorRejectionObserver = observer;
  }

  ownsProviderSession(providerSessionId: string): boolean {
    return this.ownedSessionIds.has(providerSessionId) || this.subagents.owns(providerSessionId);
  }

  /**
   * Contributor mode is a per-process env value, so a config whose effective
   * mode differs from this host's launch mode needs a fresh `muse serve`.
   * The same launch model keeps the live process — including a Standard
   * fallback pin — and only a changed opt-in or a different model restarts.
   */
  requiresRestartForConfig(
    config: ThreadConfig,
    agentSettings: Record<string, boolean | string> | undefined,
  ): boolean {
    return museLaunchRequiresRestart(
      {
        baseModelId: this.launchBaseModelId,
        optedIn: this.launchOptedIn,
        contributorMode: this.launchMode,
        ...(this.forcedStandard ? { forcedStandardModelId: this.launchBaseModelId } : {}),
      },
      config.model,
      agentSettings,
    );
  }

  setListener(listener: StructuredSessionListener): void {
    this.listener = listener;
    if (listener.onRuntimeEvent && this.bufferedEvents.length > 0) {
      const events = this.bufferedEvents;
      this.bufferedEvents = [];
      for (const event of events) listener.onRuntimeEvent(event);
    }
    this.publishUpdate();
  }

  async activate(): Promise<void> {
    if (this.disposed) throw new Error("Muse MSP session was disposed before activation.");
    // Per-session MCP config sits behind the grantable `sessionMcp`
    // capability; hosts that predate it simply never grant it, and the
    // session then starts without an MCP config instead of failing.
    const usesReadOnlyProfile = this.currentConfig.approvalPolicy === "read-only";
    // The experimental fork wire (with `modelId`) is gated the same way; a
    // Standard successor must negotiate it before `session/fork`.
    const needsExperimentalApi = usesReadOnlyProfile || this.forkSource !== undefined;
    const requestedCapabilities = this.sessionMcpServers ? ["sessionMcp"] : undefined;
    const result = needsExperimentalApi
      ? await this.client.initialize("poracode", "1.0.0", requestedCapabilities, {
          experimentalApi: true,
        })
      : await this.client.initialize("poracode", "1.0.0", requestedCapabilities);
    assertMspSchemaVersion(result.schema.version);
    this.sessionMcpGranted = result.grantedCapabilities.includes("sessionMcp");
    if (usesReadOnlyProfile) {
      let profiles: Record<string, unknown>;
      try {
        profiles = await this.client.request("permissionProfile/list", {});
      } catch {
        throw new Error(
          "Muse read-only permissions require a host with the read-only permission profile",
        );
      }
      this.readOnlyPermissionProfile = readOnlyPermissionProfileId(profiles);
      if (!this.readOnlyPermissionProfile) {
        throw new Error(
          "Muse read-only permissions require a host with the read-only permission profile",
        );
      }
    }
    this.activated = true;
  }

  async openThread(config: ThreadConfig, sessionRef = this.input.sessionRef): Promise<string> {
    if (!this.activated) throw new Error("Muse MSP session is not initialized.");
    if (config.approvalPolicy === "read-only" && !this.readOnlyPermissionProfile) {
      throw new Error(
        "Muse read-only permissions require a host with the read-only permission profile",
      );
    }
    this.currentConfig = config;
    const resumeId = sessionRef?.providerSessionId;
    // Session MCP servers live only in this host process's session runtime,
    // so a resume on a fresh host must supply the same config again.
    const sessionConfig =
      this.sessionMcpGranted && this.sessionMcpServers
        ? { config: { mcpServers: this.sessionMcpServers } }
        : {};
    if (this.forkSource?.lastTurnId) {
      return this.openForkedThread(config, this.forkSource, sessionConfig);
    }
    return this.openResumedOrFreshThread(config, resumeId, sessionConfig);
  }

  /**
   * Cold-fork a successor session from a source session's last completed turn
   * (verified live on 1.4.25 with `experimentalApi: true`): the fork carries
   * the prior context without resuming the source or replaying its rejected
   * prompt. The experimental wire accepts `modelId`, so the successor is born
   * on the safe Standard base; the reported model is still compared and
   * reconciled before dispatch. Never called without a known safe boundary —
   * the caller starts a fresh session instead.
   */
  private async openForkedThread(
    config: ThreadConfig,
    source: { sessionId: string; lastTurnId: string },
    sessionConfig: Record<string, unknown>,
  ): Promise<string> {
    const modelId = this.outboundModelId(config.model);
    const result = await this.client.request("session/fork", {
      commandId: mintMspCommandId(),
      sessionId: source.sessionId,
      cutPoint: { lastTurnId: source.lastTurnId },
      modelId,
      ...sessionConfig,
    });
    const session = recordOf(result["session"]);
    const sessionId = stringValue(session?.["sessionId"]);
    if (!sessionId) throw new Error("Muse MSP did not return a fork session id.");
    this.sessionId = sessionId;
    // Honest comparison: the fork must report the safe model we asked for.
    // A host that ignored the parameter keeps that reported binding, and
    // applyConfig below sends `session/setModel` before any turn.
    this.hostModelId = stringValue(session?.["modelId"]);
    this.toolOutputs.open(sessionId, session?.["path"]);
    this.ownedSessionIds.add(sessionId);
    this.usageScopeFresh = true;
    this.hasUnsplitCachedUsage = false;
    this.activeTurnId = stringValue(session?.["activeTurnId"]);
    // A fork inherits exactly the source's completed prefix, so a further
    // successor may cut at that same boundary again if it completes nothing.
    this.lastCompletedTurnId = source.lastTurnId;
    this.historyTrust = "completed-turn";
    await this.applyConfig({ ...config, model: modelId });
    this.currentConfig = { ...config };
    this.refreshWorkingState();
    this.emit({ type: "session.started", threadId: this.input.threadId });
    this.hydrateResumeSnapshot(result);
    this.subagents.open(sessionId, result);
    this.publishUpdate();
    return sessionId;
  }

  private async openResumedOrFreshThread(
    config: ThreadConfig,
    resumeId: string | undefined,
    sessionConfig: Record<string, unknown>,
  ): Promise<string> {
    const result = resumeId
      ? await this.client.request("session/resume", {
          commandId: mintMspCommandId(),
          sessionId: resumeId,
          // Snapshot, not items: no transcript replay, but the folded view
          // state carries the retained goal/todo blocks (see below).
          history: "snapshot",
          // Resolved before the retained binding is restored, so an opted-out
          // legacy `-contributor` alias can never be re-bound, and a resume
          // across a contributor-mode boundary starts on the target model.
          // Older hosts that refuse the override keep their recorded model,
          // which the post-resume reconciliation below still corrects.
          modelId: this.outboundModelId(config.model),
          ...(this.currentConfig.approvalPolicy === "read-only" && this.readOnlyPermissionProfile
            ? { permissionProfile: this.readOnlyPermissionProfile }
            : {}),
          ...sessionConfig,
        })
      : await this.client.request("session/start", {
          commandId: mintMspCommandId(),
          workspaceRoot: workspaceRoot(this.input),
          modelId: this.outboundModelId(config.model),
          ...(await this.resolveModelProviderId(this.outboundModelId(config.model))),
          approvalMode: toMspApprovalMode(config.approvalPolicy),
          ...(config.approvalPolicy === "read-only" && this.readOnlyPermissionProfile
            ? { permissionProfile: this.readOnlyPermissionProfile }
            : {}),
          ...sessionConfig,
        });
    const session = recordOf(result["session"]);
    const sessionId = stringValue(session?.["sessionId"]);
    if (!sessionId) throw new Error("Muse MSP did not return a session id.");
    this.sessionId = sessionId;
    // What the host reports is authoritative: a resumed session may still be
    // running a saved `-contributor` alias, which the config sync below then
    // downgrades when the effective mode is off. A resume that reports no
    // model leaves the binding unknown — that is not proof the override took
    // effect — so hostModelId stays undefined and applyConfig sends
    // `session/setModel` for the resolved safe id before the first turn.
    this.hostModelId = resumeId
      ? stringValue(session?.["modelId"])
      : (stringValue(session?.["modelId"]) ?? this.outboundModelId(config.model));
    this.toolOutputs.open(sessionId, session?.["path"]);
    // A session this host just created knows its own history: empty now, and
    // each completed turn refreshes the fork boundary as it lands.
    if (!resumeId) this.historyTrust = "empty";
    if (resumeId) {
      // `.lastTurn` (or `.session.lastTurn` when folded) is the only trustworthy
      // record of how the prior host's last turn ended. A completed turn is the
      // one safe cold-fork boundary; anything else leaves the history
      // unverifiable so a successor must not replay it.
      const lastTurn = recordOf(result["lastTurn"]) ?? recordOf(session?.["lastTurn"]);
      const turnId = stringValue(lastTurn?.["turnId"]);
      if (stringValue(lastTurn?.["terminal"]) === "completed" && turnId) {
        this.lastCompletedTurnId = turnId;
        this.historyTrust = "completed-turn";
      } else {
        this.historyTrust = "unknown";
      }
      for (const item of museHistoryItems(result)) {
        const itemId = stringValue(item["itemId"]);
        if (itemId) void this.toolOutputs.observe(sessionId, itemId, item);
        const name = stringValue(item["tool"]);
        if (itemId && name?.startsWith("subagent_") && !isMuseSubagentRun(name)) {
          for (const event of this.subagents.mapItem(
            item,
            item["status"] === "inProgress" ? "updated" : "completed",
          )) {
            if (event.type === "item.started" || event.type === "item.updated") {
              this.emit({
                type: "item.updated",
                threadId: this.input.threadId,
                itemId,
                payload: event.payload,
              });
            }
          }
        }
      }
    }
    this.ownedSessionIds.add(sessionId);
    this.usageScopeFresh = !resumeId;
    this.hasUnsplitCachedUsage = false;
    this.activeTurnId = stringValue(session?.["activeTurnId"]);
    if (resumeId) {
      const approvalMode = recordOf(session?.["approvalMode"]);
      this.currentConfig = {
        ...config,
        model: stringValue(session?.["modelId"]) ?? config.model,
        approvalPolicy:
          config.approvalPolicy === "read-only"
            ? "read-only"
            : approvalPolicyFromMspMode(approvalMode?.["mode"], config.approvalPolicy),
      };
      await this.applyConfig(config);
    }
    this.refreshWorkingState();
    this.emit({ type: "session.started", threadId: this.input.threadId });
    if (session && "goal" in session && session["goal"]) {
      this.emitMany(mapMuseMspGoalChanged(this.mapper, { goal: session["goal"] }));
    }
    if (session && "todoList" in session && session["todoList"]) {
      this.applyTodoListChanged({ todoList: session["todoList"] });
    }
    this.hydrateResumeSnapshot(result);
    this.subagents.open(sessionId, result);
    if (this.activeTurnId) this.emitTurnStarted(this.activeTurnId);
    this.publishUpdate();
    return sessionId;
  }

  async startTurn(
    prompt: string,
    config: ThreadConfig,
    segments?: PromptSegment[],
    options?: StartTurnOptions,
  ): Promise<void | StructuredTurnResult> {
    const state = { interrupted: false };
    this.pendingTurnStartState = state;
    const start = this.startTurnRequest(state, prompt, config, segments, options);
    // Goal submissions resolve with `completed-without-turn`; the
    // in-flight gate only needs completion, not the outcome.
    const pending = start.then(
      () => undefined,
      () => undefined,
    );
    this.pendingTurnStart = pending;
    try {
      return await start;
    } finally {
      if (this.pendingTurnStart === pending) {
        this.pendingTurnStart = undefined;
        this.pendingTurnStartState = undefined;
      }
    }
  }

  private async startTurnRequest(
    state: { interrupted: boolean },
    prompt: string,
    config: ThreadConfig,
    segments?: PromptSegment[],
    options?: StartTurnOptions,
  ): Promise<void | StructuredTurnResult> {
    const sessionId = this.requireSessionId();
    // Direct callers can bypass the runtime's restart gate. Fail before any
    // user item or inference submission instead of silently running the wrong
    // contributor posture on this process.
    this.assertContributorModeMatches(config);
    // Transition to working before config sync so applyConfig() and server
    // session/modelChanged notifications never echo the previous turn's settled
    // idle or error status after the supervisor already marked this turn working.
    this.status = "working";
    this.attention = "working";
    try {
      await this.applyConfig(config);
    } catch (error) {
      if (!this.disposed) this.refreshWorkingState();
      throw error;
    }
    if (state.interrupted || this.disposed) return this.settleInterruptedStart();
    if (isMuseCompactCommand(prompt)) {
      await this.compactSession(sessionId);
      return;
    }
    const goalCommand = parseMuseGoalCommand(prompt);
    if (goalCommand) {
      return this.runGoalCommand(sessionId, goalCommand);
    }
    const input = await buildMuseTurnInput(prompt, options?.inlineInstructions);
    if (state.interrupted || this.disposed) return this.settleInterruptedStart();
    const commandId = mintMspCommandId();
    this.pendingUserItems.set(commandId, options?.userMessageItemId ?? `user-${commandId}`);
    this.publishUpdate();
    try {
      const result = await this.client.request("turn/start", {
        commandId,
        sessionId,
        input,
        displayText: prompt,
        ...(config.effort ? { reasoningEffort: config.effort } : {}),
      });
      const turnId = stringValue(result["turnId"]) ?? commandId;
      options?.onPromptSubmitted?.();
      if (result["disposition"] === "started" && !this.completedTurnIds.has(turnId)) {
        this.activeTurnId = turnId;
        this.emitTurnStarted(turnId);
      }
      if (state.interrupted && this.activeTurnId === turnId) await this.interruptTurn();
    } catch (error) {
      this.pendingUserItems.delete(commandId);
      this.failTurn(commandId, errorMessage(error));
      throw error;
    }
  }

  private settleInterruptedStart(): StructuredTurnResult {
    if (!this.disposed) {
      this.refreshWorkingState();
      this.publishUpdate();
    }
    return { outcome: "completed-without-turn" };
  }

  /**
   * `/compact` is a session command, not a turn: the host acknowledges it
   * immediately and streams whatever it produces as ordinary view items, so
   * the session must fall straight back to idle instead of waiting for a
   * `turn/completed` that will never arrive.
   */
  private async compactSession(sessionId: string): Promise<void> {
    const commandId = mintMspCommandId();
    // Run the compaction as a full local turn. Two reasons:
    //  * The submitting renderer paints the thread "working" optimistically and
    //    only a *changed* supervisor thread status clears it, so this path has
    //    to actually leave and re-enter idle — publishing idle from idle is a
    //    no-op that leaves the composer stuck on "Working for Ns" with a Stop
    //    button forever.
    //  * The shared structured-turn queue opens a synthetic turn to carry the
    //    optimistic user message, and only `turn.completed` closes it.
    // `session/compact` reports no host turn of its own (it acks immediately and
    // the `compaction` item lands seconds later, tagged with the PREVIOUS
    // turn's id), so the turn is opened and closed here instead.
    this.activeTurnId = commandId;
    this.status = "working";
    this.attention = "working";
    this.emitTurnStarted(commandId);
    this.publishUpdate();
    try {
      const result = await this.client.request("session/compact", { commandId, sessionId });
      if (result["status"] === "noop") {
        this.emit({
          type: "warning",
          threadId: this.input.threadId,
          message: stringValue(result["reason"]) ?? msg("thread.compact.noop"),
        });
        this.completeTurn(commandId, "completed");
        return;
      }
      // Accepted: stay working until the compaction item reports completion, so
      // its `item.started` / `item.completed` pair lands *inside* this turn.
      // Trailing item events after `turn.completed` are what re-open a settled
      // GUI turn in the renderer, and nothing would close it a second time.
      this.pendingCompact = {
        turnId: commandId,
        timer: setTimeout(() => {
          this.pendingCompact = undefined;
          this.completeTurn(commandId, "completed");
        }, COMPACT_ITEM_TIMEOUT_MS),
      };
      this.pendingCompact.timer.unref?.();
    } catch (error) {
      this.clearPendingCompact();
      this.failTurn(commandId, errorMessage(error));
      throw error;
    }
  }

  /**
   * Close the compact turn once the host's `compaction` item reaches a terminal
   * state. Called after the item's canonical events are emitted so the item is
   * complete before `turn.completed`.
   */
  private settleCompactItem(item: Record<string, unknown>, phase: string): void {
    const pending = this.pendingCompact;
    if (!pending) return;
    // Only a phase that already closed the item may close the turn. The host
    // sends `item/started` for the compaction with `status: "completed"`
    // already set, but its own `item/completed` still follows — closing the
    // turn on the started phase would put that trailing item event *after*
    // `turn.completed`, which is exactly what re-opens a settled GUI turn.
    const terminal =
      phase === "completed" ||
      (phase === "updated" && (item["status"] === "completed" || item["outcome"] !== undefined));
    if (!terminal) return;
    this.clearPendingCompact();
    this.completeTurn(pending.turnId, "completed");
  }

  private clearPendingCompact(): void {
    if (!this.pendingCompact) return;
    clearTimeout(this.pendingCompact.timer);
    this.pendingCompact = undefined;
  }

  /**
   * `/goal …` is a session command, not a turn: the supervisor already
   * painted the optimistic user row (and opened its synthetic turn) before
   * this runs. Verbs that never wake a turn (`pause`, `clear`, `view`,
   * `editUsage`) settle back here with `completed-without-turn` — goal
   * items are excluded from the renderer's turn-reopen, so the trailing
   * `goalChanged` item events are safe outside any turn. Verbs that may
   * wake one (`set`, `edit`, `resume`) adopt the ack-named turn exactly
   * like `turn/start` acks; the host's own `turn/completed` then closes
   * the submission.
   */
  private async runGoalCommand(
    sessionId: string,
    command: MuseGoalCommand,
  ): Promise<void | StructuredTurnResult> {
    // The renderer paints Working optimistically on submit, and only a
    // *changed* supervisor status clears it — leave and re-enter the
    // settled state so a command-only submission can never stick the
    // composer (same trap `/compact` works around with a local turn).
    this.status = "working";
    this.attention = "working";
    this.publishUpdate();
    const method = museGoalCommandMethod(command.kind);
    if (!method) {
      if (command.kind === "editUsage") {
        this.emit({
          type: "warning",
          threadId: this.input.threadId,
          message: msg("thread.goal.editUsage"),
        });
      } else if (!this.mapper.goalItemId) {
        this.emit({
          type: "warning",
          threadId: this.input.threadId,
          message: msg("thread.goal.none"),
        });
      }
      this.settleCommandOnlySubmission();
      return { outcome: "completed-without-turn" };
    }
    let turnId: string | undefined;
    try {
      ({ turnId } = await dispatchMuseGoalCommand(
        this.client,
        sessionId,
        method,
        "objective" in command ? command.objective : undefined,
      ));
    } catch (error) {
      // A failed dispatch owns no host turn: report inline. Throwing here
      // would fail the whole structured session, not just the command.
      this.emit({ type: "error", threadId: this.input.threadId, message: errorMessage(error) });
      this.settleCommandOnlySubmission();
      return { outcome: "completed-without-turn" };
    }
    if (turnId && turnId !== this.activeTurnId && !this.completedTurnIds.has(turnId)) {
      this.activeTurnId = turnId;
      this.emitTurnStarted(turnId);
      this.publishUpdate();
      // The host owns the turn lifecycle from here.
      return;
    }
    if (turnId) {
      // Busy admission: the ack names the already-running turn, whose own
      // `turn/completed` closes this submission.
      return;
    }
    this.settleCommandOnlySubmission();
    return { outcome: "completed-without-turn" };
  }

  /**
   * Settle a submission that runs no model turn. Recomputed (not forced):
   * a still-running turn keeps working, and pending approvals/questions
   * keep their attention — only a truly settled thread falls back to idle.
   */
  private settleCommandOnlySubmission(): void {
    this.refreshWorkingState();
    this.publishUpdate();
  }

  /**
   * Enqueue input onto the running turn. `turn/steer` carries no `displayText`
   * (unlike `turn/start`), so the steered prompt only reaches the transcript
   * through the server's `userMessage` echo — and registering the optimistic
   * alias below makes the mapper suppress that echo's `item.started`. Paint the
   * row here, before the round-trip, so the message is visible immediately and
   * survives a wedged or silent provider turn. The id stays stable across the
   * `startTurn` fallbacks so the re-emitted row is deduped, not duplicated.
   */
  async steerTurn(
    prompt: string,
    config: ThreadConfig,
    segments?: PromptSegment[],
    options?: StartTurnOptions,
  ): Promise<void | StructuredTurnResult> {
    // Same guard as startTurn: a steer is inference too, and it must not reach
    // a process launched with a different contributor posture.
    this.assertContributorModeMatches(config);
    const userItemId = options?.userMessageItemId ?? `user-${mintMspCommandId()}`;
    const steerOptions: StartTurnOptions = { ...options, userMessageItemId: userItemId };
    if (prompt.length > 0) {
      this.emitMany([
        {
          type: "item.started",
          threadId: this.input.threadId,
          itemId: userItemId,
          itemType: "user_message",
          payload: { content: buildPromptContentBlocks(prompt, segments) },
        },
        { type: "item.completed", threadId: this.input.threadId, itemId: userItemId },
      ]);
    }
    for (;;) {
      if (!this.activeTurnId && this.pendingTurnStart) await this.pendingTurnStart;
      if (!this.activeTurnId) {
        // A native steer can become a fresh turn after preparation. Publish
        // working before its next settings sync, as shared ordinary starts do.
        this.status = "working";
        this.attention = "working";
        this.publishUpdate();
        return this.startTurn(prompt, config, segments, steerOptions);
      }
      const expectedTurnId = this.activeTurnId;
      await this.applyConfig(config);
      const input = await buildMuseTurnInput(prompt, options?.inlineInstructions);
      // Completion can arrive while settings/input are being prepared. Recheck
      // before sending so the follow-up starts a fresh turn (or steers the new
      // live turn), rather than being submitted to the completed predecessor.
      if (this.activeTurnId !== expectedTurnId) continue;
      const commandId = mintMspCommandId();
      this.pendingUserItems.set(commandId, userItemId);
      try {
        await this.client.request("turn/steer", {
          commandId,
          sessionId: this.requireSessionId(),
          expectedTurnId,
          input,
          ...(config.effort ? { reasoningEffort: config.effort } : {}),
        });
        options?.onPromptSubmitted?.();
        return;
      } catch (error) {
        this.pendingUserItems.delete(commandId);
        if (error instanceof MspRpcError && error.kind === "commandRejected") {
          if (this.activeTurnId && this.activeTurnId !== expectedTurnId) {
            continue;
          }
          if (this.activeTurnId === expectedTurnId) this.activeTurnId = undefined;
          continue;
        }
        throw error;
      }
    }
  }

  async interruptTurn(): Promise<void> {
    if (!this.sessionId || this.disposed) return;
    if (!this.activeTurnId) {
      if (this.pendingTurnStartState) this.pendingTurnStartState.interrupted = true;
      return;
    }
    // The compact turn is local — the host knows no turn by that id and would
    // reject `turn/interrupt`. Stop just closes it.
    if (this.pendingCompact?.turnId === this.activeTurnId) {
      const turnId = this.pendingCompact.turnId;
      this.clearPendingCompact();
      this.completeTurn(turnId, "cancelled");
      return;
    }
    await this.client.request("turn/interrupt", {
      commandId: mintMspCommandId(),
      sessionId: this.sessionId,
      turnId: this.activeTurnId,
      retract: false,
    });
  }

  forceCompleteTurn(): void {
    if (!this.activeTurnId) return;
    this.completeTurn(this.activeTurnId, "cancelled");
  }

  /**
   * Goal dock controls (`edit`, `pause`, `resume`, `clear`) run straight
   * `goal/*` RPCs — no submission lifecycle is involved, and the host's
   * `session/goalChanged` repaints the dock. A woken goal-driving turn is
   * adopted like a `turn/start` ack so Stop and steer target it; rejections
   * (pre-goal host, cleared goal) surface through the shared toast path.
   */
  async controlGoal(control: ThreadGoalControl): Promise<void> {
    const method = museGoalCommandMethod(control.action);
    if (!method) throw new Error(msg("thread.goal.unsupported"));
    const { turnId } = await dispatchMuseGoalCommand(
      this.client,
      this.requireSessionId(),
      method,
      control.action === "edit" ? control.objective : undefined,
    );
    if (turnId && turnId !== this.activeTurnId && !this.completedTurnIds.has(turnId)) {
      this.activeTurnId = turnId;
      this.status = "working";
      this.attention = "working";
      this.emitTurnStarted(turnId);
      this.publishUpdate();
    }
  }

  async resolveServerRequest(requestId: ThreadServerRequestId, response: unknown): Promise<void> {
    const id = String(requestId);
    if (this.approvalDecisions.isResolved(id)) return;
    const pending = this.pendingRequests.get(id);
    if (!pending) throw new Error(`Muse MSP request ${id} is no longer pending.`);
    if (pending.kind === "approval") {
      await this.resolveApproval(pending, response);
      return;
    }
    await this.resolveUserInput(pending, response);
  }

  dispose(): Promise<void> {
    this.disposePromise ??= this.disposeOnce().catch((error: unknown) => {
      this.disposePromise = undefined;
      throw error;
    });
    return this.disposePromise;
  }

  private async disposeOnce(): Promise<void> {
    this.disposed = true;
    this.emitMany(this.subagents.dispose());
    this.clearPendingCompact();
    this.emitMany(closePlanAggregator(this.planAggregator));
    for (const requestId of this.pendingRequests.keys()) {
      this.emit({
        type: "request.resolved",
        threadId: this.input.threadId,
        requestId,
        outcome: "cancelled",
      });
    }
    this.pendingRequests.clear();
    if (this.activeTurnId) this.completeTurn(this.activeTurnId, "cancelled");
    await this.releaseHost();
    this.emit({ type: "session.exited", threadId: this.input.threadId, reason: "disposed" });
    this.listener.onClose();
  }

  /**
   * Tear down everything the host owned: the client (failing its pending
   * requests), the local process group, and on WSL the Linux-side host a dead
   * `wsl.exe` wrapper can leave behind. Shared by `dispose` and an unexpected
   * transport close, so a crash cleans up even when nothing disposes the
   * retired handle; a failed attempt clears the memo so a later call retries.
   */
  private releaseHost(): Promise<void> {
    this.releaseHostPromise ??= this.releaseHostOnce().catch((error: unknown) => {
      this.releaseHostPromise = undefined;
      throw error;
    });
    return this.releaseHostPromise;
  }

  private async releaseHostOnce(): Promise<void> {
    this.toolOutputs.dispose();
    this.emitMany(completeOpenMuseMspItems(this.mapper, true));
    this.emitMany(this.subagents.dispose());
    const stops = await Promise.allSettled([
      stopMuseServeHost(this.input.projectLocation, this.child, this.client, this.hostCookie),
      this.subagentObserver.dispose(),
    ]);
    const failures = stops.filter((stop) => stop.status === "rejected");
    if (failures.length) {
      throw new AggregateError(
        failures.map((stop) => stop.reason),
        "Muse MSP shutdown failed.",
      );
    }
  }

  private requireSessionId(): string {
    if (this.disposed) throw new Error("Muse MSP session is closed.");
    if (!this.sessionId) throw new Error("Muse MSP session is not open.");
    return this.sessionId;
  }

  /**
   * The model catalog's provider route for the requested model. The CLI always
   * routes through this table, but `session/start` without `providerId` falls
   * back to the server default — a different route whose retained-history
   * policy rejects media ("retained media history is unsupported"), so as soon
   * as the agent reads an attached image the whole turn fails. Best-effort:
   * when the catalog is unavailable, omit the field and keep the server
   * default. Short timeout — this lookup is optional and must not stall the
   * launch when the host is wedged.
   */
  private async resolveModelProviderId(modelId: string): Promise<Record<string, string>> {
    try {
      const catalog = parseMspModelListResult(
        await this.client.request("model/list", {}, MSP_PROVIDER_LOOKUP_TIMEOUT_MS),
      );
      const providerId = this.catalogProviderId(catalog, modelId);
      return providerId ? { providerId } : {};
    } catch {
      return {};
    }
  }

  /** Catalog route for a model: its own entry's provider, else the catalog default. */
  private catalogProviderId(catalog: MspModelListResult, modelId: string): string {
    return (
      catalog.models.find((model) => model.modelId === modelId)?.providerId || catalog.providerId
    );
  }

  /**
   * Model id this session may send to the host. Contributor mode is fixed for
   * the host process at launch, so a Standard handle — the default, or the
   * successor of a rejected Contributor attempt — always downgrades a saved
   * `-contributor` alias to its Standard base, on start and on every later
   * model switch.
   */
  private outboundModelId(model: string): string {
    if (this.forcedStandard) return museStandardBaseModelId(model);
    return museEffectiveModelId(model, this.input.agentSettings, true);
  }

  /**
   * Refuse a submission whose effective contributor mode differs from this
   * host's launch mode. The runtime restarts for the supported path; this
   * protects direct callers that skip that gate.
   */
  private assertContributorModeMatches(config: ThreadConfig): void {
    if (!this.requiresRestartForConfig(config, this.input.agentSettings)) return;
    throw new Error(
      "Muse contributor mode changed for this model. Restart the thread to apply it.",
    );
  }

  private async applyConfig(config: ThreadConfig): Promise<void> {
    const sessionId = this.requireSessionId();
    // Contributor mode is fixed for the launch process, so a saved alias
    // selected at runtime must not be sent while the effective mode is off.
    const outboundModel = this.outboundModelId(config.model);
    if (outboundModel !== this.hostModelId) {
      const catalog = parseMspModelListResult(
        await this.client.request("model/list", { sessionId }),
      );
      const providerId = this.catalogProviderId(catalog, outboundModel);
      await this.client.request("session/setModel", {
        commandId: mintMspCommandId(),
        sessionId,
        model: {
          modelId: outboundModel,
          ...(providerId ? { providerId } : {}),
          ...(catalog.profileId ? { profileId: catalog.profileId } : {}),
        },
      });
      this.hostModelId = outboundModel;
    }
    if (config.approvalPolicy !== this.currentConfig.approvalPolicy) {
      const crossesReadOnly =
        (config.approvalPolicy === "read-only") !==
        (this.currentConfig.approvalPolicy === "read-only");
      if (crossesReadOnly) {
        throw new Error(
          "Muse read-only permissions are fixed when the session launches; start a new thread to change them",
        );
      }
      await this.client.request("session/setApprovalMode", {
        commandId: mintMspCommandId(),
        sessionId,
        mode: toMspApprovalMode(config.approvalPolicy),
      });
    }
    this.currentConfig = config;
    this.publishUpdate();
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (!this.disposed && this.subagents.handleNotification(method, params)) return;
    if (this.disposed || (this.sessionId && params["sessionId"] !== this.sessionId)) return;
    switch (method) {
      case "turn/started": {
        const turnId = stringValue(params["turnId"]);
        if (!turnId) return;
        this.activeTurnId = turnId;
        this.status = "working";
        this.attention = "working";
        this.emitTurnStarted(turnId);
        this.publishUpdate();
        return;
      }
      case "turn/completed": {
        const turnId = stringValue(params["turnId"]);
        if (!turnId) return;
        const state = turnState(params["terminal"]);
        const error = state === "failed" ? recordOf(params["error"]) : undefined;
        // The typed rejection is decided BEFORE any canonical failure is
        // published: recovery must be able to take the attempt without the
        // thread ever seeing its failed terminal, error, or idle status.
        const rejection = state === "failed" ? this.contributorRejectionFor(error) : undefined;
        if (rejection && this.notifyContributorRejection(turnId, rejection)) {
          this.settleRecoveredTurn(turnId);
          return;
        }
        if (state === "failed") {
          const message = stringValue(error?.["message"]) ?? stringValue(params["reason"]);
          if (message) this.emit({ type: "error", threadId: this.input.threadId, message });
        }
        this.completeTurn(turnId, state);
        if (state === "completed") {
          this.lastCompletedTurnId = turnId;
          this.historyTrust = "completed-turn";
        }
        return;
      }
      case "item/started":
      case "item/updated":
      case "item/completed": {
        const item = recordOf(params["item"]);
        if (!item) return;
        const childSessionId = stringValue(item["childSessionId"]);
        if (childSessionId) this.ownedSessionIds.add(childSessionId);
        const providerItemId = stringValue(item["itemId"]);
        const commandId = stringValue(item["commandId"]);
        const optimisticId = commandId ? this.pendingUserItems.get(commandId) : undefined;
        if (providerItemId && optimisticId) {
          aliasMuseMspItem(this.mapper, providerItemId, optimisticId);
          this.pendingUserItems.delete(commandId!);
        }
        const phase =
          method === "item/started"
            ? "started"
            : method === "item/updated"
              ? "updated"
              : "completed";
        this.emitMany(this.subagents.mapItem(item as MuseMspItem, phase));
        if (stringValue(item["kind"]) === "compaction") this.settleCompactItem(item, phase);
        return;
      }
      case "item/delta":
        this.emitMany(mapMuseMspDelta(this.mapper, params));
        return;
      case "approval/requested":
      case "approval/updated":
        this.openApproval(params);
        return;
      case "approval/resolved": {
        const approvalId = stringValue(params["approvalId"]);
        if (approvalId) this.approvalDecisions.markResolved(approvalId);
        this.resolveRequestFromNotification(approvalId, params["decision"]);
        return;
      }
      case "userInput/requested":
        this.openUserInput(params);
        return;
      case "userInput/settled":
        this.resolveRequestFromNotification(
          stringValue(params["userInputId"]),
          params["outcome"],
          params,
        );
        return;
      case "session/contextUsage": {
        const usedTokens = numberValue(params["usedTokens"]);
        const maxTokens = numberValue(params["windowTokens"]);
        if (usedTokens === undefined && maxTokens === undefined) return;
        this.emit({
          type: "context.updated",
          threadId: this.input.threadId,
          usage: {
            ...(usedTokens !== undefined ? { usedTokens } : {}),
            ...(maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {}),
          },
        });
        return;
      }
      case "session/tokenUsage":
        this.handleUsage(params);
        return;
      case "session/modelChanged": {
        const model = recordOf(params["model"]);
        const modelId = stringValue(model?.["modelId"]) ?? stringValue(params["modelId"]);
        if (modelId) {
          this.currentConfig = { ...this.currentConfig, model: modelId };
          this.hostModelId = modelId;
        }
        this.publishUpdate();
        return;
      }
      case "session/approvalModeChanged":
        this.currentConfig = {
          ...this.currentConfig,
          approvalPolicy:
            this.currentConfig.approvalPolicy === "read-only" && this.readOnlyPermissionProfile
              ? "read-only"
              : approvalPolicyFromMspMode(params["mode"], this.currentConfig.approvalPolicy),
        };
        this.publishUpdate();
        return;
      case "session/goalChanged":
        this.emitMany(mapMuseMspGoalChanged(this.mapper, params));
        return;
      case "session/todoListChanged": {
        this.applyTodoListChanged(params);
        return;
      }
    }
  }

  /**
   * Restore the goal dock (and plan) when resuming a session whose goal
   * outlived the previous host. Verified live on 1.3.0: the `session`
   * object carries no goal and no `session/goalChanged` replay follows the
   * resume — the folded `history.snapshot.state` goal block is the only
   * read-back. Present since 1.0.2, so older hosts either serve it or
   * downgrade to `none` (same as before); a null goal is a no-op.
   */
  private hydrateResumeSnapshot(result: Record<string, unknown>): void {
    const history = recordOf(result["history"]);
    const snapshot = recordOf(history?.["snapshot"]);
    const state = recordOf(snapshot?.["state"]);
    if (!state) return;
    if ("goal" in state && state["goal"] !== undefined) {
      this.emitMany(mapMuseMspGoalChanged(this.mapper, { goal: state["goal"] }));
    }
    if (state["todoList"] !== undefined) {
      this.applyTodoListChanged({ todoList: state["todoList"] });
    }
  }

  private applyTodoListChanged(params: Record<string, unknown>): void {
    const rawItems = params["items"] ?? (recordOf(params["todoList"])?.["items"] as unknown);
    const items = Array.isArray(rawItems) ? rawItems : [];
    const tasks = items.map((raw, index) => {
      const item = recordOf(raw);
      let text =
        stringValue(item?.["activeForm"]) ?? stringValue(item?.["text"]) ?? `Task ${index + 1}`;
      const statusRaw = stringValue(item?.["status"]);
      // The plan dock has no cancelled state — a cancelled todo is done-not-done,
      // so it lands on "completed" with the cancellation kept in the label.
      const cancelled = statusRaw === "cancelled";
      if (cancelled) text = `${text} (cancelled)`;
      const status: PlanStepStatus = cancelled
        ? "completed"
        : statusRaw === "inProgress" || statusRaw === "in_progress"
          ? "in_progress"
          : statusRaw === "completed"
            ? "completed"
            : "pending";
      return { key: `task-${index}`, description: text, status };
    });
    this.emitMany(replaceAllPlanTasks(this.planAggregator, tasks));
  }

  private handleServerRequest(
    method: string,
    params: Record<string, unknown>,
  ): Record<string, unknown> {
    if (method === "approval/request") {
      if (!this.pendingRequests.has(stringValue(params["approvalId"]) ?? "")) {
        this.openApproval(params);
      }
      return {};
    }
    if (method === "userInput/request") {
      if (!this.pendingRequests.has(stringValue(params["userInputId"]) ?? "")) {
        this.openUserInput(params);
      }
      return {};
    }
    throw new Error(`Unsupported Muse MSP server request: ${method}`);
  }

  private emitTurnStarted(turnId: string): void {
    if (this.emittedTurnIds.has(turnId)) return;
    this.emittedTurnIds.add(turnId);
    // A fresh attempt owns a fresh event record for the retry decision.
    this.attemptEvents = [];
    this.emit({ type: "turn.started", threadId: this.input.threadId, turnId });
  }

  /** The exact contributor rejection carried by a failed terminal, if any. */
  private contributorRejectionFor(
    error: Record<string, unknown> | undefined,
  ): MuseContributorTurnRejection["rejection"] | undefined {
    if (!error) return undefined;
    const kind = stringValue(error["kind"]);
    const message = stringValue(error["message"]);
    const retryable = error["retryable"];
    if (!kind || !message || typeof retryable !== "boolean") return undefined;
    return isMuseContributorRejection(
      { kind, message, retryable },
      this.outboundModelId(this.currentConfig.model),
    )
      ? { kind, message, retryable }
      : undefined;
  }

  /** @returns true when recovery has taken the attempt. */
  private notifyContributorRejection(
    turnId: string,
    rejection: MuseContributorTurnRejection["rejection"],
  ): boolean {
    const observer = this.contributorRejectionObserver;
    if (!observer) return false;
    return observer({
      turnId,
      modelId: this.outboundModelId(this.currentConfig.model),
      rejection,
      events: [...this.attemptEvents],
    });
  }

  /**
   * Close the recovered attempt locally without publishing anything: no
   * `turn.completed`, no error, no idle status. The successor handle owns the
   * visible turn, and this process is about to be retired.
   */
  private settleRecoveredTurn(turnId: string): void {
    if (this.completedTurnIds.has(turnId)) return;
    this.completedTurnIds.add(turnId);
    this.emittedTurnIds.add(turnId);
    if (this.activeTurnId === turnId) this.activeTurnId = undefined;
    // Stay "working": the replacement turn is about to run on the successor.
    this.status = "working";
    this.attention = "working";
  }

  private completeTurn(turnId: string, state: "completed" | "failed" | "cancelled"): void {
    if (this.completedTurnIds.has(turnId)) return;
    this.completedTurnIds.add(turnId);
    this.emitTurnStarted(turnId);
    this.emitMany(completeOpenMuseMspItems(this.mapper));
    this.emit({ type: "turn.completed", threadId: this.input.threadId, turnId, state });
    if (this.activeTurnId === turnId) this.activeTurnId = undefined;
    this.status = state === "failed" ? "error" : "idle";
    this.attention = "none";
    this.publishUpdate();
  }

  private failTurn(turnId: string, message: string): void {
    this.emit({ type: "error", threadId: this.input.threadId, message });
    this.completeTurn(turnId, "failed");
  }

  private openApproval(params: Record<string, unknown>): void {
    const approvalId = stringValue(params["approvalId"]);
    const requirementId = recordOf(params["currentRequirementId"]);
    const choices = Array.isArray(params["availableChoices"])
      ? params["availableChoices"].flatMap((choice) =>
          recordOf(choice) ? [recordOf(choice)!] : [],
        )
      : [];
    if (
      !approvalId ||
      !requirementId ||
      choices.length === 0 ||
      this.approvalDecisions.isResolved(approvalId)
    )
      return;
    // Verified against `muse` 1.0.3: even with the session in `allowAll`
    // approval mode, the host still raises an approval for shell pipelines it
    // cannot statically parse (heredocs, `… | head`, … — the subject arrives
    // with an empty `stages` list). `muse serve` has no `--disable-approval`
    // switch, so under a full-bypass policy the only way to honour "never ask"
    // is to decide on the user's behalf. Ask-style policies are untouched.
    if (isFullBypassApprovalPolicy(this.currentConfig.approvalPolicy)) {
      const autoChoiceId = autoApproveChoiceId(choices);
      if (autoChoiceId) {
        this.autoDecideApproval(approvalId, requirementId, autoChoiceId);
        return;
      }
    }
    this.pendingRequests.set(approvalId, { kind: "approval", approvalId, requirementId, choices });
    const subject = recordOf(params["subject"]);
    const toolName =
      stringValue(params["toolName"]) ?? stringValue(subject?.["toolName"]) ?? "Tool";
    this.emit({
      type: "request.opened",
      threadId: this.input.threadId,
      requestId: approvalId,
      requestType: museApprovalRequestType(subject),
      payload: {
        summary: stringValue(subject?.["command"]) ?? stringValue(subject?.["path"]) ?? toolName,
        details: {
          toolName,
          displayName: toolName,
          input: subject ?? params["rawArgs"],
          toolUseID: stringValue(params["toolCallId"]),
        },
        options: choices.flatMap((choice) => {
          const id = stringValue(choice["choiceId"]);
          const label = stringValue(choice["label"]);
          return id && label ? [{ optionId: id, label }] : [];
        }),
      },
    });
    this.resumeWorkingState();
  }

  /**
   * Answer an approval on the user's behalf without ever surfacing it. Runs
   * from a notification/server-request handler, so failures are reported on
   * the session error channel rather than thrown.
   */
  private autoDecideApproval(
    approvalId: string,
    requirementId: Record<string, unknown>,
    choiceId: string,
  ): void {
    void this.approvalDecisions
      .decide({ approvalId, requirementId }, choiceId)
      .catch((error: unknown) => {
        this.emit({ type: "error", threadId: this.input.threadId, message: errorMessage(error) });
      });
  }

  private openUserInput(params: Record<string, unknown>): void {
    const userInputId = stringValue(params["userInputId"]);
    const questions = readMuseQuestions(params);
    if (!userInputId || questions.length === 0) return;
    this.pendingRequests.set(userInputId, { kind: "userInput", userInputId, questions });
    this.emit({
      type: "request.opened",
      threadId: this.input.threadId,
      requestId: userInputId,
      requestType: "tool_user_input",
      payload: {
        summary: questions[0]!.question,
        details: {
          userInputForm: {
            questions: questions.map((question) => ({
              id: question.id,
              header: question.header,
              question: question.question,
              multiSelect: question.multiSelect,
              options: question.options,
            })),
          },
        },
      },
    });
    this.resumeWorkingState();
  }

  private async resolveApproval(pending: PendingApproval, response: unknown): Promise<void> {
    const choiceId = resolveMuseApprovalChoiceId(pending, response);
    if (!choiceId) throw new Error("Muse MSP approval supplied no usable choice.");
    await this.approvalDecisions.decide(pending, choiceId);
  }

  private async resolveUserInput(pending: PendingUserInput, response: unknown): Promise<void> {
    if (isMuseCancelResponse(response)) {
      await this.client.request("userInput/cancel", {
        commandId: mintMspCommandId(),
        sessionId: this.requireSessionId(),
        userInputId: pending.userInputId,
        reason: "User cancelled the request.",
      });
      return;
    }
    const answers = buildMuseUserInputAnswers(response, pending.questions);
    await this.client.request("userInput/answer", {
      commandId: mintMspCommandId(),
      sessionId: this.requireSessionId(),
      userInputId: pending.userInputId,
      answers,
    });
  }

  private resolveRequestFromNotification(
    requestId: string | undefined,
    outcome: unknown,
    params?: Record<string, unknown>,
  ): void {
    if (!requestId) return;
    const pending = this.pendingRequests.get(requestId);
    if (!pending || !this.pendingRequests.delete(requestId)) return;
    this.emit({
      type: "request.resolved",
      threadId: this.input.threadId,
      requestId,
      outcome: museRequestOutcome(outcome),
    });
    if (pending.kind === "userInput" && outcome === "answered") {
      this.emitMany(
        buildQuestionAnswerEvents({
          threadId: this.input.threadId,
          itemId: `muse-question-${mintMspCommandId()}`,
          questions: pending.questions.map((question) => ({
            keys: [question.id, question.question],
            header: question.header,
            question: question.question,
            options: question.options,
          })),
          answers: settledMuseQuestionAnswers(params?.["answers"]),
        }),
      );
    }
    this.resumeWorkingState();
  }

  private refreshWorkingState(): void {
    const requests = [...this.pendingRequests.values()];
    if (requests.some((request) => request.kind === "userInput")) {
      this.status = "needs_reply";
      this.attention = "needs_reply";
    } else if (requests.some((request) => request.kind === "approval")) {
      this.status = "needs_approval";
      this.attention = "needs_approval";
    } else {
      this.status = this.activeTurnId ? "working" : "idle";
      this.attention = this.activeTurnId ? "working" : "none";
    }
  }

  private resumeWorkingState(): void {
    this.refreshWorkingState();
    this.publishUpdate();
  }

  private handleUsage(params: Record<string, unknown>): void {
    const cumulative = recordOf(params["cumulative"]);
    const counter = numberValue(cumulative?.["totalTokens"]);
    if (!this.sessionId || counter === undefined || !Number.isSafeInteger(counter)) return;

    const rawUsage = recordOf(params["usage"]);
    const rawCached = numberValue(rawUsage?.["cachedTokens"]);
    if (
      rawCached !== undefined &&
      rawCached > 0 &&
      rawUsage?.["cacheReadTokens"] === undefined &&
      rawUsage?.["cacheWriteTokens"] === undefined
    ) {
      this.hasUnsplitCachedUsage = true;
    }

    const readOptionalSafeInt = (value: unknown): number | undefined => {
      if (value === undefined || value === null) return 0;
      const num = numberValue(value);
      return num !== undefined && Number.isSafeInteger(num) ? num : undefined;
    };

    const promptTokens = numberValue(cumulative?.["promptTokens"]);
    const outputTokens = numberValue(cumulative?.["outputTokens"]);
    const cacheRead = readOptionalSafeInt(cumulative?.["cacheReadTokens"]);
    const cacheWrite = readOptionalSafeInt(cumulative?.["cacheWriteTokens"]);
    const tokens =
      !this.hasUnsplitCachedUsage &&
      promptTokens !== undefined &&
      outputTokens !== undefined &&
      cacheRead !== undefined &&
      cacheWrite !== undefined &&
      Number.isSafeInteger(promptTokens) &&
      Number.isSafeInteger(outputTokens) &&
      promptTokens >= cacheRead + cacheWrite &&
      promptTokens + outputTokens === counter
        ? {
            input: promptTokens - cacheRead - cacheWrite,
            output: outputTokens,
            cacheRead,
            cacheWrite,
          }
        : undefined;
    const costRecord = recordOf(cumulative?.["cost"]);
    const costUsd = numberValue(costRecord?.["usd"]);
    const cost =
      costRecord?.["partial"] === false && costUsd !== undefined
        ? { amount: costUsd, currency: "USD" }
        : undefined;
    this.emit({
      type: "usage.spent",
      threadId: this.input.threadId,
      usage: {
        counterKind: "cumulative",
        counter,
        ...(tokens ? { tokens } : {}),
        ...(cost ? { cost } : {}),
        scopeId: this.sessionId,
        epoch: this.usageEpoch,
        ...(this.usageScopeFresh ? { fresh: true } : {}),
        sampleId: `${this.sessionId}:${this.usageEpoch}:${counter}`,
        ...(stringValue(params["turnId"]) ? { turnId: stringValue(params["turnId"]) } : {}),
        ...(stringValue(params["modelId"]) ? { model: stringValue(params["modelId"]) } : {}),
      },
    });
    this.usageScopeFresh = false;
  }

  private publishUpdate(): void {
    this.listener.onUpdate({
      status: this.status,
      attention: this.attention,
      config: this.currentConfig,
      ...(this.sessionId ? { sessionRef: createKnownSessionRef(this.sessionId) } : {}),
    });
  }

  private emitMany(events: readonly RuntimeEvent[]): void {
    for (const event of events) this.emit(event);
  }

  private emit(event: RuntimeEvent): void {
    if (this.attemptEvents.length < 512) this.attemptEvents.push(event);
    if (!this.listener.onRuntimeEvent) {
      this.bufferedEvents.push(event);
      return;
    }
    this.listener.onRuntimeEvent(event);
  }

  private handleTransportError(error: Error): void {
    if (this.disposed || this.transportErrorReported) return;
    this.transportErrorReported = true;
    this.clearPendingCompact();
    this.listener.onError(error.message);
  }

  private handleTransportClose(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.disposed || this.transportCloseReported) return;
    this.transportCloseReported = true;
    // Nothing can settle a pending compaction once the host is gone; drop the
    // timer now instead of retaining the session graph until it fires.
    this.clearPendingCompact();
    if (this.activeTurnId) this.completeTurn(this.activeTurnId, "failed");
    const detail = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
    this.emit({ type: "session.exited", threadId: this.input.threadId, reason: "exited" });
    this.listener.onError(`Muse MSP server exited unexpectedly (${detail}).`);
    this.listener.onClose();
    // The runtime retires this handle on close without disposing it, so the
    // crash path owns the host teardown (process group, surviving WSL host).
    void this.releaseHost().catch((error: unknown) => {
      console.warn("[muse-msp] host cleanup after unexpected exit failed:", error);
    });
  }
}
