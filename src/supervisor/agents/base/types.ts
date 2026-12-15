import type { NativeMcpConfigFile } from "../../mcp/nativeSetup/configFile";
import type { SessionImportSource } from "./sessionImport";
import type {
  ManageAgentCredentialsPayload,
  ManageAgentCredentialsResult,
  ManageModelProvidersPayload,
  ManageModelProvidersResult,
  ManageAgentPluginsPayload,
  ManageAgentPluginsResult,
  AgentAuthMethod,
  AgentCapability,
  AgentKind,
  AgentProviderMetadata,
  AgentSlashCommand,
  AgentStatus,
  AgentUpdateInfo,
  AuthState,
  BackgroundTask,
  ProjectLocation,
  PromptSegment,
  QuestionAnswerItemPayload,
  ProviderRevertAnchor,
  RuntimeEvent,
  SessionConfigOptions,
  SessionRef,
  SkillInvocation,
  ThreadAttention,
  ThreadConfig,
  ThreadPresentationMode,
  ThreadServerRequestId,
  ThreadStatus,
  ThreadGoalControl,
  McpTransportKind,
  ResolvedMcpServer,
} from "@/shared/contracts";
import type { ExecdAutoResponseRuleSpec, ExecdStatusRuleSpec } from "@/shared/contracts/execd";
import type { OscNotification, OscProgramStatus, OscShellEvent, OscTitle } from "@/shared/osc";
import type { McpThreadIdentity } from "@/shared/browserMcpThread";
import type { HostDiagnosticsSnapshot } from "@/shared/lsp";
import type { ModelSelection } from "@/shared/selectionBinding.schemas.ts";

/**
 * A value an adapter/installer may produce synchronously or through awaited
 * orchestration. Adapters stay free to keep synchronous implementations; the
 * runtime always awaits, so WSL staging (an async worker operation) can flow
 * through a signature that was previously synchronous without a provider
 * branch anywhere in shared code.
 */
export type Awaitable<T> = T | Promise<T>;

export interface CommandSpec {
  command: string;
  args: string[];
  cwd?: string;
  sessionRef?: SessionRef;
  /** Best-effort cleanup for per-launch resources such as temporary MCP configs. */
  cleanup?: () => Awaitable<void>;
  /**
   * Environment variables that should be set for the agent process.
   * For WSL commands these are baked into the shell script as `export` statements
   * because `wsl.exe` does not forward Windows env vars into the distro.
   */
  env?: Record<string, string>;
}

export interface AgentEnvContext {
  envKind: "windows" | "wsl" | "posix";
  wslDistro?: string;
  /** Cancels short-lived install, version, status, and capability probes. */
  signal?: AbortSignal;
  /**
   * Provider-global settings for this adapter. Detection receives the same
   * snapshot launch receives, allowing a provider with multiple structured
   * runtimes to probe only the selected runtime.
   */
  agentSettings?: Record<string, boolean | string>;
  /**
   * Poracode data base dir for native (non-WSL) plugin staging. Populated by
   * the supervisor so dev runs (`~/.poracode-dev`) stage plugins separately
   * from prod (`~/.poracode`). WSL plugin installs ignore this and stage
   * into the distro's `$HOME/.poracode/` via `resolveWslHomeDirectoryAsync`.
   */
  baseDir?: string;
  mcpServers?: readonly ResolvedMcpServer[];
  /**
   * Internal automatic-discovery hint: supplied only by the supervisor's
   * non-interactive startup sweep, never by explicit refreshes, scoped/selected
   * probes, login, or launch. Providers may use it to keep boot discovery cheap
   * (for example, reusing a previously accepted capability inventory) while
   * still resolving the binary, version, and metadata-only credential evidence.
   */
  startupDiscovery?: {
    /** Last accepted native status for the same adapter, when the cache held one. */
    previousStatus?: AgentStatus;
  };
}

export interface AgentLaunchOptions {
  suppressResumeConfigOverrides?: boolean;
  resumeThreadId?: string;
  agentSettings?: Record<string, boolean | string>;
  mcpServers?: readonly ResolvedMcpServer[];
  /**
   * Authoritative L1 status callback for terminal (CLI) launches backed by a
   * provider sidecar stream (e.g. `opencode serve` SSE events).
   */
  onTerminalStatusUpdate?: (change: { status: ThreadStatus; attention: ThreadAttention }) => void;
}

export interface StructuredSessionUpdate {
  status: ThreadStatus;
  attention: ThreadAttention;
  config?: ThreadConfig;
  sessionRef?: SessionRef;
  errorMessage?: string;
  slashCommands?: AgentSlashCommand[];
  /**
   * Live negotiated session config-option inventory, published changed-only
   * by structured sessions that negotiate one. `null` retires a previous
   * inventory; absence leaves any older state alone.
   */
  sessionConfigOptions?: SessionConfigOptions | null;
}

export interface StructuredSessionListener {
  onClose(): void;
  onError(errorMessage: string): void;
  onUpdate(update: StructuredSessionUpdate): void;
  onRuntimeEvent?(event: RuntimeEvent): void;
  /** Ephemeral live-conversation status, separate from persisted runtime events. */
  onVoiceEvent?(event: import("@/shared/contracts/liveVoice").LiveVoiceEvent): void;
}

export interface StartTurnOptions {
  userMessageItemId?: string;
  /** Canonical reply metadata to preserve when echoing the user's message. */
  questionAnswer?: QuestionAnswerItemPayload;
  /** Called after the provider accepts the prompt, including a retained follow-up. */
  onPromptSubmitted?: () => void;
  /** Called when queued input is definitively discarded before provider admission. */
  onPromptRejected?: (error: Error) => void;
  /**
   * Portable-skills fallback: inline SKILL.md instructions for invoked skills
   * the provider cannot load natively. Appended to the outgoing provider
   * payload only — never painted into the chat's user_message item.
   */
  inlineInstructions?: string;
  /**
   * Per-turn client context (for example the browser tab the user was looking
   * at when they sent this message), already rendered as untrusted metadata.
   * Only passed to a handle that declares `placesTurnContext`; every other
   * handle receives it at the front of `inlineInstructions`, except on a
   * prompt that invokes a command the session advertised in `slashCommands`.
   * Never painted into the chat's user_message item and never a skill
   * fallback.
   */
  turnContext?: string;
}

/** Result used by provider controls that complete without opening a turn. */
export interface StructuredTurnResult {
  outcome: "completed-without-turn";
}

export function isCompletedWithoutTurn(result: unknown): result is StructuredTurnResult {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as { outcome?: unknown }).outcome === "completed-without-turn"
  );
}

export interface ThreadHistoryEntry {
  messageId: string;
  role: "user" | "assistant";
  parts: ReadonlyArray<unknown>;
  info: unknown;
}

export interface ThreadHistory {
  providerSessionId: string;
  messages: ReadonlyArray<ThreadHistoryEntry>;
}

/** Why a structured turn is being interrupted. */
export type StructuredInterruptReason = "user-stop" | "steer";

export interface StructuredSessionHandle {
  launchOptions: AgentLaunchOptions;
  /** Complete provider reference, including opaque resume-scope metadata, after open. */
  getSessionRef?(): SessionRef | undefined;
  /**
   * Declares that `startTurn`/`steerTurn` place `StartTurnOptions.turnContext`
   * themselves. Set it when the provider infers meaning from the presence of
   * `inlineInstructions` or must keep context out of a position the provider
   * protocol reserves. Absent: the runtime prepends the context to
   * `inlineInstructions`, which every handle already delivers, and withholds
   * it from a prompt that invokes an advertised non-skill slash command.
   */
  readonly placesTurnContext?: boolean;
  /** Whether a provider-native root or child session belongs to this thread. */
  ownsProviderSession?(providerSessionId: string): boolean;
  activate?(): Promise<void>;
  /**
   * Disposal can retire this handle while openThread is pending. A late open
   * result must neither adopt session state nor acquire new process resources.
   * Absent: startup joins openThread before disposal.
   */
  readonly supportsOpenCancellation?: boolean;
  openThread?(config: ThreadConfig, sessionRef?: SessionRef): Promise<string>;
  ensureResumeArtifacts?(): Promise<void>;
  waitForRolloutFile?(timeoutMs?: number): Promise<void>;
  startTurn?(
    prompt: string,
    config: ThreadConfig,
    segments?: PromptSegment[],
    options?: StartTurnOptions,
  ): Promise<void | StructuredTurnResult>;
  /**
   * Steer the in-flight turn: enqueue a new user message onto the running
   * turn WITHOUT interrupting it (no subagents killed, no error result). The
   * message either steers the current turn or is answered in the next one.
   * Providers that expose this let the runtime skip the interrupt-drain steer
   * path. When no turn is in flight, implementations fall back to `startTurn`
   * semantics so turn accounting stays correct.
   *
   * Resolving this promise or calling `onPromptSubmitted` acknowledges input
   * acceptance. The callback can acknowledge a retained follow-up before this
   * promise settles; later failures still belong to the runtime. Existing
   * handles without the callback keep their promise-based acceptance contract.
   * If an accepted input awaits a subsequent turn inside the provider, keep
   * status `working` across
   * the preceding turn's completion and emit `turn.started` for the new reply.
   * Do not report `idle` until that accepted work finishes: runtime schedulers
   * use settled status to decide when another ordinary startTurn is safe.
   */
  steerTurn?(
    prompt: string,
    config: ThreadConfig,
    segments?: PromptSegment[],
    options?: StartTurnOptions,
  ): Promise<void | StructuredTurnResult>;
  /**
   * Best-effort provider preparation immediately before the shared runtime
   * interrupts an in-flight turn for steering. Providers can preserve work
   * that should survive the turn boundary (for example, by backgrounding
   * foreground tasks). The runtime still owns the interrupt, watchdog, staged
   * prompt, and fresh `startTurn` accounting.
   */
  prepareSteerInterrupt?(): Promise<void>;
  /**
   * Whether the next config needs a fresh provider process rather than a live
   * settings update. Called before a submission so the runtime can restart
   * (retiring this handle and resuming the provider session) instead of
   * steering into a process whose launch-time posture disagrees. Providers
   * whose launch posture is env/process fixed declare it; everything else
   * keeps the ordinary live-update path. Must be false when the effective
   * posture is unchanged.
   */
  requiresRestartForConfig?(
    config: ThreadConfig,
    agentSettings: Record<string, boolean | string> | undefined,
  ): boolean;
  /**
   * Delivers hidden client guidance (`text`) into the turn in flight, such as
   * the crew lead's delegation reminder. It never interrupts that turn, never
   * starts one, and never shows or echoes the text as a user message: not
   * live, and not on reload, resume, import or terminal replay. Resolves once
   * the provider took the text into the running turn; rejects when no turn is
   * running or the provider refuses it, and the runtime then keeps the
   * guidance for the next prompt. Absent: guidance always waits for the next
   * prompt.
   */
  steerContext?(text: string): Promise<void>;
  /** Authoritative provider-reported background work still live in this session. */
  getBackgroundTasks?(): readonly BackgroundTask[];
  /**
   * True while the provider admits other work the user's targeted interrupt did
   * not ask to stop. The force-stop watchdog must not dispose the shared
   * session while such a sibling is live; it re-arms instead. Providers with
   * one turn per session omit this and keep the default force-stop behavior.
   */
  hasUninterruptedActiveTurns?(): boolean;
  /**
   * True while a user-targeted interrupt is still in flight or its targeted
   * turn remains active. False means Stop reached a terminal provider state;
   * any remaining work belongs to a sibling and the watchdog must release the
   * interrupt request instead of disposing the shared session. Providers
   * without concurrent turns omit this and keep the default force-stop path.
   */
  hasUnsettledInterruptedTurns?(): boolean;
  /**
   * True when the active work can only be stopped by closing this provider
   * session. `reason` separates an explicit user Stop from an internal steer
   * interrupt: a provider that must preserve other work for a steer returns
   * false for `"steer"`. Providers that ignore the reason keep their previous
   * behavior for both.
   */
  requiresSessionCloseForInterrupt?(reason?: StructuredInterruptReason): boolean;
  interruptTurn?(): Promise<void>;
  controlGoal?(control: ThreadGoalControl): Promise<void>;
  /** Negotiate live audio on this structured thread without launching another agent. */
  connectVoice?(
    input: Omit<import("@/shared/contracts/liveVoice").ConnectThreadVoicePayload, "threadId">,
  ): Promise<import("@/shared/contracts/liveVoice").ConnectThreadVoiceResult>;
  disconnectVoice?(connectionId: string): Promise<void>;
  /**
   * Close the provider's current canonical turn locally before a forced
   * process disposal. Implementations should complete any open items and mark
   * the turn cancelled without waiting for the provider transport.
   */
  forceCompleteTurn?(): void;
  /**
   * After a forced stop, resolve with a user-facing message when provider-owned
   * work could not be confirmed stopped. Process cleanup still proceeds; this
   * is diagnostic and must not be treated as a disposal failure. Resolves
   * `undefined` when every known unit of work was confirmed.
   */
  forcedStopWarning?(): Promise<string | undefined>;
  resolveServerRequest?(requestId: ThreadServerRequestId, response: unknown): Promise<void>;
  /**
   * Swap the live session onto a new resolved MCP set (provider-level MCP
   * settings changed). Implementations restart or re-sync their backing
   * server; sessions without this hook pick the new set up on next launch.
   */
  updateMcpServers?(mcpServers: readonly ResolvedMcpServer[]): Promise<void>;
  readThread?(): Promise<ThreadHistory>;
  rollbackThread?(numTurns: number, config?: ThreadConfig): Promise<ThreadHistory>;
  /**
   * WS2 stage 3: compute an ABSOLUTE revert target for the last `numTurns`
   * completed turns without mutating session or provider state. The returned
   * anchor is durable JSON the backend journals before any restore side
   * effect, so a resumed operation restores from the stored anchor instead of
   * recomputing against a possibly-mutated conversation (the over-rollback
   * window). Implementations declare this capability by defining the method;
   * sessions without it fall back to the relative `rollbackThread` contract.
   */
  createRevertAnchor?(numTurns: number, config?: ThreadConfig): Promise<ProviderRevertAnchor>;
  /**
   * Applies a previously created anchor. Must be idempotent: re-issuing an
   * anchor that was already applied converges on the same conversation
   * position instead of rolling back further. Receives the turn config
   * alongside the anchor because providers re-derive launch overrides from it
   * on a resume.
   */
  restoreToRevertAnchor?(
    anchor: ProviderRevertAnchor,
    config?: ThreadConfig,
  ): Promise<ThreadHistory>;
  setListener(listener: StructuredSessionListener): void;
  dispose(): Promise<void>;
  /**
   * Neutral catalog of outbound session actions the provider declared for
   * this session. Empty when the provider declares none — an absent catalog
   * is a capability statement, not an error.
   */
  listSessionActions?(): readonly AcpSessionActionInfo[];
  /**
   * Invoke a declared session action by its neutral id with a payload the
   * provider's own validator accepts. Addresses only registered actions —
   * there is deliberately no raw-method variant, so host callers can never
   * tunnel arbitrary RPCs to the agent.
   */
  invokeSessionAction?(actionId: string, payload: unknown): Promise<Record<string, unknown>>;
}

export type ResolveExecutablePath = (command: string) => string | undefined;

/**
 * Provider-supplied normalizer for one ACP session's advertised config
 * options. See {@link CreateStructuredSessionInput.acpConfigOptionsNormalizer}.
 */
export type AcpConfigOptionsNormalizer = (configOptions: readonly unknown[]) => readonly unknown[];

export interface CreateStructuredSessionInput {
  threadId: string;
  projectLocation: ProjectLocation;
  /** User-approved roots on the same execution host; immutable for this runtime. */
  additionalDirectories?: readonly ProjectLocation[];
  config: ThreadConfig;
  /** The caller keeps the launch approval policy for the lifetime of this session. */
  fixedApprovalPolicy?: true;
  agentSettings?: Record<string, boolean | string>;
  env?: Record<string, string>;
  /**
   * {@link AgentMetadata.baseSpawnEnv}, supplied by the shared runtime so the
   * ACP session factory can apply it without every ACP provider remembering to
   * put it on its own launch argv.
   */
  baseSpawnEnv?: Record<string, string>;
  mcpIdentity?: McpThreadIdentity;
  mcpServers?: readonly ResolvedMcpServer[];
  /**
   * Resolve live built-in MCP access for a turn, honoring the launch snapshot's
   * disables and tool restrictions. External servers retain their launch scope.
   * Sessions with live MCP controls may call this before admitting new input.
   * Fence every side effect with isCurrent after asynchronous preparation.
   */
  resolveMcpServersForTurn?(
    config: ThreadConfig,
    isCurrent: () => boolean,
  ): Promise<readonly ResolvedMcpServer[]>;
  sessionRef?: SessionRef;
  presentationMode?: ThreadPresentationMode;
  /**
   * Read the owning project's live language-server diagnostics. An absent
   * source returns undefined; an available source can legitimately be empty.
   * Provider hooks translate this neutral host data into their own protocol.
   * The caller's signal fences requests retired by the session lifecycle.
   */
  readHostDiagnostics?: (signal: AbortSignal) => Promise<HostDiagnosticsSnapshot | undefined>;
  /**
   * The runtime may call `StructuredSessionHandle.steerContext` on this
   * session. The shared launch pipeline sets it for every GUI launch with
   * Crossagents attached, whether or not the crew currently has a role that may
   * edit: the provider installs the hook once per session, so a crew that
   * qualifies later must be steerable without a relaunch. Firing stays gated on
   * the live crew state by the crew lead edit monitor. A provider whose
   * `steerContext` costs something on every turn (a hook the provider calls
   * after each tool batch, say) installs it, and exposes `steerContext`, only
   * when this is set; providers whose delivery costs nothing until used may
   * ignore it.
   */
  mayReceiveContextSteers?: boolean;
  loadSessionErrorRewriter?: (error: unknown, sessionId: string) => Error;
  /**
   * Provider-boundary guard for ACP agents that can incorrectly return a
   * successful `end_turn` without emitting any agent activity.
   */
  acpEmptyResponseErrorResolver?: AcpEmptyResponseErrorResolver;
  /**
   * Per-adapter hook to normalize a provider's ACP `session/update` wire
   * payload before the shared generic mapper consumes it. Use only to bridge
   * provider-specific quirks (e.g. Cursor's near-empty tool_call payloads) —
   * the shared mapper must remain provider-agnostic.
   */
  acpSessionUpdateTransform?: AcpSessionUpdateTransform;
  /**
   * Enable canonical goal lifecycle events for providers whose ACP server
   * implements the `/goal` command family. Kept opt-in so unsupported ACP
   * providers do not paint an optimistic goal dock for an unknown command.
   */
  acpGoalCommands?: boolean;
  /**
   * Translate a vendor ACP extension notification into a standard
   * `session/update` before canonical mapping. This is for providers that put
   * lifecycle boundaries on an extension method instead of the ACP stream.
   */
  acpExtensionSessionUpdateTransform?: AcpExtensionSessionUpdateTransform;
  /** Vendor metadata added to the ACP `initialize` request. */
  acpInitializeMeta?: Record<string, unknown>;
  /**
   * Extra keys merged into `initialize.clientCapabilities._meta`. Agents that
   * gate Session Config Options on an undocumented client capability
   * advertise them here.
   */
  acpClientCapabilitiesMeta?: Record<string, unknown>;
  /**
   * Handle vendor ACP extension notifications (e.g. Cursor's `cursor/task`)
   * that carry metadata absent from the standard `session/update` stream.
   */
  acpExtensionNotificationHandler?: AcpExtensionNotificationHandler;
  /**
   * Answer agent-initiated ACP extension *requests* with typed results and
   * explicit handled/unhandled outcomes. Without it, extension requests that
   * do not carry a standard session-notification payload are answered with a
   * real `method not found` JSON-RPC error instead of a fabricated success.
   */
  acpExtensionRequestHandler?: AcpExtensionRequestHandler;
  /**
   * Bound for pending agent-initiated extension requests, in milliseconds.
   * On expiry the agent receives a cancelled error exactly once and a late
   * handler resolution is discarded. Defaults to the shared ACP lifecycle
   * default; raise it for handlers that wait on slow human input.
   */
  acpExtensionRequestTimeoutMs?: number;
  /**
   * Outbound session actions this provider supports, declared as neutral
   * descriptors with provider-owned payload validation and invocation.
   * Invoked through the structured session by neutral id only — never by
   * raw wire method — so host code cannot tunnel arbitrary RPCs to the agent.
   */
  acpSessionActions?: readonly AcpSessionActionDescriptor[] | AcpSessionActionBuilder;
  /**
   * Advertise the ACP client capability for `type: "boolean"` session config
   * options. Default `false`: the shared session records boolean options it
   * observes, but host plumbing to render or set a generic boolean control
   * does not exist yet, so no provider should advertise what it cannot honor.
   */
  acpBooleanConfigOptions?: boolean;
  /**
   * Provider-supplied normalizer for one ACP session's advertised config
   * options. Applied consistently wherever the shared session ingests an
   * option list — `session/new` / `session/load` / `resumeSession` snapshots,
   * agent-owned `config_option_update` notifications, and
   * `session/set_config_option` replies — so the retained cache, the typed
   * descriptor inventory, the confirmation checks, and the config reduction
   * all see the same normalized view. Receives the raw wire array exactly as
   * the agent sent it and must return the same wire shape (option ids, value
   * ids, labels, groups and `_meta` preserved); the default is pass-through.
   * Must be pure and must not throw: a throwing normalizer keeps the
   * previously retained options instead of corrupting the cache.
   */
  acpConfigOptionsNormalizer?: AcpConfigOptionsNormalizer;
  /**
   * Home-relative directories (posix-style, e.g. ".kimi-code") this provider
   * may read and write through the ACP fs bridge even though they live outside
   * the project root. For agents that keep internal session state (plan files,
   * profiles) under their own home dir and route every text read/write through
   * the client once fs capability is advertised — without a carve-out the
   * bridge rejects those paths and provider features like plan mode break.
   */
  acpFsAgentHomeDirs?: readonly string[];
  /**
   * Advertise the ACP `fs.readTextFile` / `fs.writeTextFile` client
   * capabilities (default `true`). Set `false` for providers that proxy *all*
   * text IO — including their own internal state files — through the client
   * and then mis-handle the JSON-RPC errors that come back: a client can only
   * answer a read for a missing file with an error, and an agent that expects
   * an errno-shaped `ENOENT` there treats it as a hard failure. Poracode holds
   * no unsaved editor buffers, so the on-disk content the agent reads locally
   * is the same content the bridge would have served.
   */
  /** Disable client-hosted terminal operations for agents executing outside the host's filesystem. */
  acpTerminalCapability?: boolean;
  acpFsTextCapability?: boolean;
  /**
   * When `false`, do not read host files to inline agent-origin image
   * references (a uri-only image block, or a completed read-kind tool call's
   * locations, including a path outside the workspace). Image bytes already
   * inline in the tool result stay. Approved outgoing prompt attachments are
   * unaffected. Default `true`. Independent of {@link acpFsTextCapability}.
   */
  acpLocalResourceResolution?: boolean;
  /**
   * Optional presentation copy of an elicitation request. The shared session
   * shows this copy and keeps the original request for reply normalization.
   * The default is the request unchanged.
   */
  acpElicitationPresentation?: (
    request: import("@agentclientprotocol/sdk/unstable").CreateElicitationRequest,
  ) => import("@agentclientprotocol/sdk/unstable").CreateElicitationRequest;
  /**
   * MCP transports relayed optimistically: included in the first
   * `session/new` / `session/load` attempt and dropped from the retry set if
   * opening fails with a protocol compatibility error. Use for agents that
   * fail session-open on a transport the ACP schema gives them no way to
   * decline (stdio has no capability flag): the worst case is one failed
   * roundtrip per launch, and an agent that grows support for the transport
   * picks its servers up with no code change here.
   */
  acpOptimisticMcpTransports?: readonly McpTransportKind[];
}

export type AcpEmptyResponseErrorResolver = (input: {
  stopReason: string;
  stderr: readonly string[];
}) => Error | undefined;

export type AcpSessionUpdateTransform = (
  notification: import("@agentclientprotocol/sdk/unstable").SessionNotification,
) => import("@agentclientprotocol/sdk/unstable").SessionNotification;

export type AcpExtensionSessionUpdateTransform = (
  method: string,
  params: Record<string, unknown>,
  ctx?: {
    request: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  },
) =>
  | import("@agentclientprotocol/sdk/unstable").SessionNotification
  | readonly import("@agentclientprotocol/sdk/unstable").SessionNotification[]
  | undefined
  | Promise<
      | import("@agentclientprotocol/sdk/unstable").SessionNotification
      | readonly import("@agentclientprotocol/sdk/unstable").SessionNotification[]
      | undefined
    >;

export type AcpExtensionNotificationHandler = (
  method: string,
  params: Record<string, unknown>,
  ctx: {
    threadId: string;
    /** Current native session owner; absent before a session opens. */
    readonly sessionId?: string;
    /** Canonical foreground turn owner; absent between completed turns. */
    readonly turnId?: string;
    resolveToolCallItemId: (toolCallId: string) => string | undefined;
  },
) => import("@/shared/contracts").RuntimeEvent[];

/**
 * Context handed to a provider-owned handler for one agent-initiated ACP
 * extension request (a JSON-RPC request outside the ACP v1 method set).
 */
export interface AcpExtensionRequestContext {
  /** Poracode thread that owns the ACP session the request arrived on. */
  readonly threadId: string;
  /** Live ACP session id, or `undefined` while the session is not open. */
  readonly sessionId: string | undefined;
  /**
   * Aborted when the request times out, pending requests are cancelled
   * (interrupt / transport loss / session identity change), or the session
   * disposes. A resolution that arrives after the abort is discarded — the
   * agent has already received a cancelled error exactly once.
   */
  readonly signal: AbortSignal;
}

/**
 * Explicit outcome of a provider-owned extension request handler. Returning
 * `{ handled: false }` lets the request fall through (and eventually answer
 * the agent with a real `method not found` error); there is deliberately no
 * silent empty-success shape — an unclaimed request must never be ACKed
 * behind the provider's back.
 */
export type AcpExtensionRequestOutcome =
  | { readonly handled: true; readonly result: Record<string, unknown> }
  | { readonly handled: false };

/**
 * Handler an adapter supplies to answer agent-initiated ACP extension
 * requests with typed results/errors. Must return an explicit
 * {@link AcpExtensionRequestOutcome}; throwing surfaces a typed bounded
 * JSON-RPC error to the agent instead of a fabricated success.
 */
export type AcpExtensionRequestHandler = (
  method: string,
  params: Record<string, unknown>,
  ctx: AcpExtensionRequestContext,
) => AcpExtensionRequestOutcome | Promise<AcpExtensionRequestOutcome>;

/** Context handed to a provider-owned outbound session action invocation. */
export interface AcpSessionActionContext {
  /** Poracode thread that owns the ACP session the action runs against. */
  readonly threadId: string;
  /** Live ACP session id, or `undefined` while the session is not open. */
  readonly sessionId: string | undefined;
  /** Aborted when pending actions are cancelled or the session disposes. */
  readonly signal: AbortSignal;
}

/**
 * One provider-declared outbound session action. The provider owns the
 * payload validation and the invocation (typically one vendor extension RPC
 * behind a stable neutral id). The shared session only ever addresses these
 * by `id` with a validated payload — never with a raw wire method and
 * parameters, so no caller gets an arbitrary RPC tunnel into the agent.
 */
export interface AcpSessionActionDescriptor {
  /** Stable neutral action id the provider validates invocations against. */
  readonly id: string;
  /**
   * Validate and normalize an inbound payload; throw to reject it. Omit for
   * actions that accept an empty object payload.
   */
  readonly validatePayload?: (payload: unknown) => Record<string, unknown>;
  /** Run the action; must resolve to a JSON-object result. */
  readonly invoke: (
    payload: Record<string, unknown>,
    ctx: AcpSessionActionContext,
  ) => Promise<Record<string, unknown>>;
}

/** Consumer-facing projection of a declared session action (metadata only). */
export interface AcpSessionActionInfo {
  readonly id: string;
}

/** Internal provider composition hook; only declared action callbacks receive
 * this transport. Host/renderer callers address validated action ids. */
export interface AcpSessionActionTransport {
  request(
    method: string,
    params: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  /**
   * Detached, bounded snapshot (≤512 KiB, depth ≤64) of the live session's
   * config options exactly as normalized when they were retained — never
   * writable aliases into session state. Compose descriptors from it with the
   * shared `describeConfigOptions` helper. Read-only cache view: it does not
   * touch the wire and reports the last known state even while the session
   * is closing.
   */
  getConfigOptions?(): readonly unknown[];
  /**
   * Set one advertised config option through the standard ACP
   * `session/set_config_option` wire method — never an extension RPC. The
   * shared session validates the exact advertised id and value (including
   * legitimate empty-string select values; booleans only when the boolean
   * capability was negotiated, sent with `type: "boolean"`), sends the write
   * exactly once, requires full echoed/confirmed state before resolving, and
   * reconciles the thread config through the normal config listener. Fails
   * with a typed error before any wire send when the option is unknown,
   * removed, unsupported, or the value is invalid, and with a conflict error
   * while another config write is in progress or a foreground prompt owns the
   * session (unless the provider's behavior opts into prompt-time writes).
   */
  setConfigOption?(
    configId: string,
    value: AcpSessionConfigOptionWriteValue,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
}
/** A value writable to one advertised session config option: a select value id, or a boolean for negotiated boolean options. */
export type AcpSessionConfigOptionWriteValue = string | boolean;
export type AcpSessionActionBuilder = (
  transport: AcpSessionActionTransport,
) => readonly AcpSessionActionDescriptor[];

export interface AgentArgvSpec {
  binary: string;
  args: string[];
  env?: Record<string, string>;
  sessionRef?: SessionRef;
  preferShell?: boolean;
  cleanup?: () => Awaitable<void>;
}

export interface DetectProbeCtx {
  location: ProjectLocation;
  executablePath: string | undefined;
  version?: string | undefined;
  signal?: AbortSignal;
  agentSettings?: Record<string, boolean | string>;
  /**
   * The merged {@link DetectionSpec.baseSpawnEnv} + {@link DetectionSpec.probeEnv},
   * so `capabilitiesProbe`/`statusProbe` can forward it to their own spawns.
   */
  probeEnv?: Record<string, string> | undefined;
}

export type AuthProbe = (ctx: DetectProbeCtx) => Promise<AuthState | undefined>;

export interface StatusProbeResult {
  authState?: AuthState;
  providerMetadata?: AgentProviderMetadata;
}

export type StatusProbe = (ctx: DetectProbeCtx) => Promise<StatusProbeResult | undefined>;

/**
 * Return shape for {@link DetectionSpec.capabilitiesProbe}. Bundles the
 * capability partial with optional ACP auth bits so a single ACP probe can
 * surface both `models/efforts/modes` and `authMethods/authLogoutSupported`
 * without round-tripping the agent twice.
 *
 * `authState` is the ACP-protocol-native auth signal: `"authenticated"` when
 * the probe's `newSession` call succeeded, `"missing"` when it returned the
 * `auth_required` JSON-RPC error. When set, `detectAgentInstall` honors it
 * over the spec's heuristic `authProbes` so post-logout state is reflected
 * without depending on env-var or config-dir checks the agent doesn't clear.
 */
export type CapabilitiesProbeResult = Partial<AgentCapability> & {
  authMethods?: AgentAuthMethod[];
  authLogoutSupported?: boolean;
  authState?: AuthState;
  providerMetadata?: AgentProviderMetadata;
  /** Prefer the terminal `loginCommand` over agent-owned auth methods in login UIs. */
  preferTerminalLogin?: boolean;
};

export interface DetectionSpec {
  kind: AgentKind;
  label: string;
  binary: string;
  /**
   * Optional WSL home used by providers whose official installer does not put
   * the binary on PATH. Detection checks `<home>/bin/<binary>` after
   * `command -v`, honoring the provider's distro-side home override.
   */
  wslBinaryHome?: {
    env: string;
    defaultSubpath: string;
  };
  loginCommand?: string | ((ctx: DetectProbeCtx) => string | undefined);
  capabilities: AgentCapability;
  update?: AgentUpdateInfo;
  versionArgs?: string[];
  /**
   * Detection-only env layered ON TOP of {@link DetectionSpec.baseSpawnEnv} for
   * the `--version` probe spawn. Use this for overlays that must not leak into
   * interactive sessions (a unique probe cache dir, a probe-only flag).
   * Updater/telemetry opt-outs belong on `baseSpawnEnv` — they have to ride
   * every spawn, not just detection. Exposed to `capabilitiesProbe`/`statusProbe`
   * via {@link DetectProbeCtx.probeEnv} as the already-merged map so they can
   * forward it to their own `readAgentCommandOutput` calls.
   */
  probeEnv?: Record<string, string>;
  /**
   * Env applied to EVERY spawn of this CLI that Poracode makes, in every lane:
   * detection probes, terminal login, PTY thread launches, launch/resume argv,
   * one-shot generation, context extraction, and subagent children. Shared
   * runtime merges it at each launch point, so a provider declares its
   * updater/telemetry opt-outs once here and a NEW launch point picks them up
   * for free — instead of every command builder having to remember its own
   * `env`. Deliberately NOT applied to `update` commands, so an explicit
   * "update agent" action can still reach the CLI's own updater.
   *
   * The adapter re-exposes the same map as {@link AgentMetadata.baseSpawnEnv}
   * for the lanes that run off the adapter rather than the detection spec.
   */
  baseSpawnEnv?: Record<string, string>;
  /** Provider-specific version probe for CLIs whose Windows shim cannot be spawned safely. */
  versionProbe?: (ctx: DetectProbeCtx) => Promise<string | undefined>;
  statusProbe?: StatusProbe;
  authProbes?: AuthProbe[];
  capabilitiesProbe?: (ctx: DetectProbeCtx) => Promise<CapabilitiesProbeResult | undefined>;
}

export interface AgentMetadata {
  kind: AgentKind;
  label: string;
  binary?: string;
  capabilities: AgentCapability;
  update?: AgentUpdateInfo;
  /** ACP Registry artifact adopted as a runtime of this built-in provider. */
  firstClassAcpRegistryId?: string;
  spawnEnv?: {
    native?: Record<string, string>;
    wsl?: Record<string, string>;
  };
  /**
   * {@link DetectionSpec.baseSpawnEnv}, re-exposed so the adapter-driven lanes
   * (PTY launch, one-shots, context extraction, subagent children) can apply it
   * without reaching for the detection spec. Providers must derive it with
   * `...inheritBaseSpawnEnv(spec)` rather than repeating the literal, so the
   * two can never drift.
   */
  baseSpawnEnv?: Record<string, string>;
}

export interface AgentLauncher {
  /**
   * May be synchronous or async; the runtime awaits. An adapter that stages
   * launch helpers (e.g. WSL MCP extensions) returns a promise instead of
   * blocking the supervisor control loop.
   */
  buildLaunchArgv(
    location: ProjectLocation,
    config: ThreadConfig,
    prompt: string,
    sessionRef?: SessionRef,
    launchOptions?: AgentLaunchOptions,
  ): Awaitable<AgentArgvSpec>;
  buildResumeArgv(
    location: ProjectLocation,
    config: ThreadConfig,
    prompt: string,
    sessionRef: SessionRef,
    launchOptions?: AgentLaunchOptions,
  ): Awaitable<AgentArgvSpec>;
  /**
   * Index at which hook-launch extra CLI args are inserted into the argv.
   * Omit to append at the end. Adapters whose CLIs read trailing tokens as
   * positionals (session id, prompt) return an index before them so
   * `--enable <feature>`-style flags stay in the option section.
   */
  extraArgsPosition?(args: string[], prompt: string, sessionRef?: SessionRef): number;
  /**
   * Rewrite the launch argv for per-thread config flags that must be folded
   * into an existing flag's payload instead of appended — e.g. Claude merges
   * ultracode / fast-mode into the hook plugin's `--settings` file because
   * the CLI keeps only the first `--settings` it sees. Return `args`
   * unchanged when nothing applies.
   */
  rewriteLaunchArgsForConfig?(
    args: string[],
    config: ThreadConfig,
    projectLocation: ProjectLocation,
  ): Promise<string[]>;
}

export interface AgentDetector {
  detectInstall(ctx?: AgentEnvContext): Promise<AgentStatus>;
  /**
   * Resolve the provider's signed-in account when it isn't part of the
   * detected status. `status` is the provider's freshest native
   * detection result (undefined when not installed). Implementations must
   * never trigger an interactive auth flow.
   */
  resolveAccount?(input: {
    status?: AgentStatus;
    wslDistros: string[];
  }): Promise<AgentProviderMetadata | undefined>;
  /**
   * Read-only values the provider's own config file already sets on this
   * machine, keyed by the agent-setting key each backs (plus any
   * provider-defined hint keys), so Settings can show what applies when the
   * user leaves a setting empty. Must never write, and resolves to an empty
   * record when the file is missing or unreadable.
   */
  readConfigDefaults?(): Promise<Record<string, string>>;
}

/**
 * Optional contract implemented by ACP-speaking adapters so the supervisor can
 * spawn the agent in ACP mode for `authenticate()` / `logout()` calls
 * (separate from the long-running structured session). Each adapter knows the
 * exact flags + executable path resolution for its own binary; returning the
 * same CommandSpec used during `probeAcpCapabilities` keeps the auth handshake
 * consistent with detection.
 */
export interface AgentAcpAuth {
  buildAcpAuthCommand(ctx?: AgentEnvContext): Promise<CommandSpec | undefined>;
  /**
   * Adapter-owned post-authentication verification for runtimes not backed by
   * the first-class ACP registry instance. Return a boolean when this adapter
   * fully owns verification for the selected runtime; return undefined to use
   * the generic registry-instance verification and acknowledgement flow.
   */
  verifyAcpAuthentication?(ctx?: AgentEnvContext): Promise<boolean | undefined>;
  /**
   * Build the CLI fallback that signs the agent out. Must stay side-effect
   * free — callers inspect the spec without running it, so a builder that
   * logs out on its own would sign the user out just for being asked.
   */
  buildAcpLogoutCommand?(ctx?: AgentEnvContext): Promise<CommandSpec | undefined>;
  /**
   * Try the ACP `logout` RPC (over `buildAcpAuthCommand`) before running
   * `buildAcpLogoutCommand`. For agents whose engine owns the credential but
   * whose older releases only ever wrote a token file: the RPC is the native
   * path, the command is the fallback, and both are safe to run in sequence.
   * A failing RPC never blocks the command — the command is what the adapter
   * relied on before the RPC existed.
   */
  preferAcpLogoutRpc?: boolean;
}

export interface AgentPromptFormatter {
  shouldDeferPromptToTerminal?(config: ThreadConfig): boolean;
  buildTerminalPreInputs?(config: ThreadConfig): string[][] | undefined;
  /** Translate a canonical goal control into the provider's native prompt command. */
  buildGoalControlPrompt?(control: ThreadGoalControl): string | undefined;
  /**
   * The provider has no goal pause verb; interrupting its running turn pauses
   * the active goal, so route canonical `pause` control to thread interruption.
   */
  goalPauseInterruptsTurn?: boolean;
  buildDirectInput?(
    prompt: string,
    segments?: PromptSegment[],
    config?: ThreadConfig,
    projectLocation?: ProjectLocation,
  ): string[];
  formatPromptSegments?(segments: PromptSegment[]): string;
}

export interface AgentTerminalObserver {
  isReadyForInitialPrompt?(text: string): boolean;
  detectTerminalStatus?(text: string): TerminalStatusHint | null;
  /**
   * Spoof `TERM_PROGRAM=iTerm.app` in the agent PTY so the CLI emits iTerm2
   * OSC 9;4 progress sequences for L2 status detection. Suppressed while the
   * CLI hook plugin owns status (hook env injected and not disabled).
   * Partial-L1 adapters (`partialL1`) keep the spoof on unconditionally —
   * their hooks never emit a turn-finished event, so OSC stays load-bearing.
   */
  readonly spoofsIterm2StatusEnv?: boolean;
  shouldApplyTerminalStatusWhileHookActive?(hint: TerminalStatusHint): boolean;
  detectInvalidSessionRef?(text: string): boolean;
  detectAutoResponse?(text: string): string | null;
  /**
   * Declarative terminal-status table evaluated in Rust by `execd` for every
   * stripped output line. Providers that declare it mirror what
   * `detectTerminalStatus` returns; the hook stays for the Node-side fallback
   * and for terminals that do not run through the executor.
   */
  terminalStatusRules?: readonly ExecdStatusRuleSpec[];
  /**
   * Declarative auto-response table evaluated in Rust by `execd`. Providers
   * that declare it mirror what `detectAutoResponse` returns; the host still
   * owns the PTY write-back and its once-per-launch latch.
   */
  terminalAutoResponseRules?: readonly ExecdAutoResponseRuleSpec[];
  workingSilenceTimeoutMs?: number | null;
  /**
   * Set `working` optimistically the moment the user submits a prompt to a live
   * terminal session, instead of waiting for a status signal. Command Code (and
   * any CLI whose hooks/OSC emit no turn-START event — it only has
   * PreToolUse/Stop) has no reliable `working` edge for a pure-text turn
   * otherwise; the authoritative `Stop` hook clears it back to `idle`. Only
   * honored while a CLI hook plugin is active (`cliHookEnvInjected`) so a
   * missing turn-finished signal can never strand the thread in `working`.
   */
  optimisticWorkingOnSubmit?: boolean;
  handleOscNotification?(notification: OscNotification): TerminalStatusHint | null;
  handleOscTitle?(title: OscTitle): TerminalStatusHint | null;
  handleOscShellEvent?(event: OscShellEvent): TerminalStatusHint | null;
  /** Map an OSC 7501 Program Status update to a terminal status hint. */
  handleOscProgramStatus?(status: OscProgramStatus): TerminalStatusHint | null;
  oscHintsDeferToHookPlugin?: boolean;
  syncConfigFromTerminalState?(input: SyncConfigFromTerminalStateInput): ThreadConfig | undefined;
}

export interface AgentSessionTracker {
  /** Internal opt-in: the structured GUI factory consumes approved additionalDirectories
   * without dropping them on open/resume. Native negotiation remains authoritative.
   * This does not qualify terminal, one-shot, child fallback, or public capability UI.
   */
  supportsStructuredWorkspaceDirectories?: boolean;
  createInitialSessionRef(): SessionRef | undefined;
  createStructuredSession?(
    input: CreateStructuredSessionInput,
  ): Promise<StructuredSessionHandle | undefined>;
  /**
   * Parse trusted MCP call metadata into a provider-native session id. The
   * supervisor still verifies that this adapter owns the root or child session;
   * returning an id never authorizes a call on its own. Legacy routing remains
   * available to providers without this hook.
   */
  readMcpSessionId?(metadata: Readonly<Record<string, unknown>>): string | undefined;
  discoverSessionRef?(location: ProjectLocation): Promise<SessionRef | undefined>;
  initialSessionRefDiscoveryDelayMs?: number;
  watchSessionRef?(location: ProjectLocation, onChanged: () => void): (() => void) | undefined;
}

export interface RunOneShotInput {
  location: ProjectLocation;
  /**
   * Canonical complete utility selection. Replaces the former scalar
   * model/effort/fast triple so one full tuple travels through every lane:
   * empty effort and false Fast survive transport exactly, thinking/context
   * carriers reach providers that map them (or refuse them visibly), and a
   * recognized selection binding rides only with its own selection. An empty
   * `model` follows the existing implicit/default-model convention.
   */
  selection: ModelSelection;
  /** Allow only filesystem read/search/list tools inside the supplied workspace. */
  readOnlyWorkspace?: boolean | undefined;
  prompt: string;
  signal?: AbortSignal | undefined;
}

/** Input for {@link AgentOneShotRunner.buildSubagentOneShotCommand}. */
export interface SubagentOneShotCommandInput {
  model: string;
  effort?: string | undefined;
  prompt: string;
  /** Parent thread's project location — the child runs in this cwd (WSL-aware). */
  location: ProjectLocation;
}

export interface OneShotCommand {
  command: string;
  args: string[];
  stdin?: string;
  pty?: boolean;
  env?: Record<string, string>;
}

/**
 * A CLI invocation for a one-shot subagent child. Deliberately omits
 * `isolateCwd` (used by title/commit generation to avoid clobbering the session
 * cache): a subagent child MUST run in the parent's real project directory to do
 * useful work. Providers append their unlocked/bypass-permissions flag here (the
 * child has no interactive approval channel — it must never block waiting for
 * input).
 */
export type OneShotChildCommand = OneShotCommand;

export interface OneShotGenerationCommand extends OneShotCommand {
  isolateCwd?: boolean;
}

export interface OneShotGenerationOptions {
  /** The cwd is an isolated artifact workspace that must remain read-only. */
  readOnlyWorkspace?: boolean | undefined;
  /**
   * Canonical complete utility selection. When present, a builder validates
   * its model/effort/fast positionals against it before any effect and
   * refuses disagreement as a visible input error; when absent, the builder
   * constructs the unstamped selection its scalars represent. Never a second
   * independently mutable model choice, and never a metadata-only flag: the
   * positionals stay the executed values.
   */
  selection?: ModelSelection | undefined;
}

export interface AgentOneShotRunner {
  /** Explicit child-lane choice when an adapter supports both structured and one-shot execution. */
  readonly subagentExecutionPreference?: "structured" | "one-shot";
  defaultOneShotModel?: string;
  /** Allow CLI adapters to omit `--model` and use the target environment's own live default. */
  allowsImplicitOneShotModel?: boolean;
  /**
   * Build a bypass-permissions CLI invocation so an agent can be spawned as a
   * one-shot subagent child. Implemented by CLI-only providers and providers
   * that explicitly retain their CLI child lane. Distinct from
   * {@link buildOneShotCommand} — that lane is read-only title/commit generation
   * and may isolate the cwd; this one runs real work in the project cwd with
   * permissions unlocked.
   */
  buildSubagentOneShotCommand?(input: SubagentOneShotCommandInput): OneShotChildCommand | undefined;
  buildOneShotCommand?(
    model: string,
    effort?: string,
    prompt?: string,
    location?: ProjectLocation,
    fast?: boolean,
    options?: OneShotGenerationOptions,
  ): Awaitable<OneShotGenerationCommand | undefined>;
  runOneShot?(input: RunOneShotInput): Promise<string>;
  /**
   * Build a provider-enforced text-only one-shot invocation. Unlike the
   * general one-shot lane, this must disable every tool, MCP, plugin, and hook
   * surface rather than relying on prompt instructions or approval policy.
   * Takes the SAME optional {@link OneShotGenerationOptions} argument 6 as
   * {@link buildOneShotCommand} — the full selection rides argument 6 on both
   * builder lanes; there is no argument 7.
   */
  buildTextOnlyOneShotCommand?(
    model: string,
    effort?: string,
    prompt?: string,
    location?: ProjectLocation,
    fast?: boolean,
    options?: OneShotGenerationOptions,
  ): Awaitable<OneShotGenerationCommand | undefined>;
  /** Run a provider-enforced text-only one-shot through a structured runtime. */
  runTextOnlyOneShot?(input: RunOneShotInput): Promise<string>;
  /**
   * Build the `--resume`-style context-extraction invocation for one session.
   * The scalar `model` is only the checked projection of
   * `options.selection` (a supplied selection must agree with it; a missing
   * options argument is the unstamped legacy direct call), and the FULL
   * selection rides {@link OneShotGenerationOptions} at this argument 4 so the
   * implementation can map or visibly refuse every carrier before its command
   * is built or spawned — the same policy its one-shot builder lane enforces.
   * There is no argument 5.
   */
  buildContextExtractionCommand?(
    sessionRef: SessionRef,
    location: ProjectLocation,
    model?: string,
    options?: OneShotGenerationOptions,
  ): Awaitable<
    { command: string; args: string[]; stdin?: string; env?: Record<string, string> } | undefined
  >;
}

/**
 * Optional per-adapter contract for updating the installed agent binary in a
 * given environment (Windows / WSL distro). Adapters that wrap a CLI with a
 * built-in self-updater (e.g. `claude update`, `opencode upgrade`) return that
 * spec; others may return `undefined` to let the supervisor fall back to
 * package-manager detection (npm / brew / winget) or a re-run of the install
 * script.
 *
 * Commands are executed by the supervisor via the standard agent command
 * runner, so they inherit the same login-shell / WSL routing used for detection.
 */
export interface AgentUpdaterCommand {
  /** Executable name or absolute path (e.g. "agent-cli", "npm", "brew"). */
  binary: string;
  args: string[];
  /** Optional environment overrides merged onto the parent process env. */
  env?: Record<string, string>;
  /** Strategy label surfaced to the renderer for telemetry / messaging. */
  strategy:
    | "built-in"
    | "npm-global"
    | "pnpm-global"
    | "bun-global"
    | "brew"
    | "winget"
    | "installer";
}

export interface AgentUpdater {
  /**
   * Build the update command for a given (env, installed-status) pair. Return
   * `undefined` to defer to the shared package-manager fallback.
   *
   * Implementations should be cheap — only synchronous probing or path
   * inspection. Heavy work (network, version comparison) lives in detect /
   * status probes.
   */
  buildUpdateCommand?(
    ctx: AgentEnvContext,
    status: AgentStatus,
    /** Resolved installation target, when the launcher is a symlink. */
    installPath?: string,
  ): AgentUpdaterCommand | undefined;
  /** Keep self-updater failures on their own install channel. */
  readonly disableBuiltInUpdateFallback?: boolean;
  /** Select the version feed for the detected installation's release channel. */
  resolveLatestVersionUpdateInfo?(
    status: AgentStatus | undefined,
    installPath: string | undefined,
  ): AgentUpdateInfo | undefined;
  /**
   * Arguments that start the installed binary and exit 0 only when the install
   * is usable (typically `["--version"]`). After a package-manager update that
   * reported success, the supervisor runs them against the detected executable.
   * A failure means the package manager left a broken install (for example a
   * launcher whose optional native dependency was silently skipped), so the same
   * update command is re-run once to repair it before the update is reported.
   *
   * Declare it for CLIs that ship as a thin launcher plus a platform package.
   * Not part of the wire contract: it never reaches clients.
   */
  readonly postUpdateHealthArgs?: readonly string[];
}

export interface AgentCliHookPluginSupport {
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly minProtocolVersion: number;
  readonly partialL1?: boolean;
  isPluginSupported?(ctx: AgentEnvContext): Promise<boolean>;
  isPluginInstalled(ctx: AgentEnvContext): Promise<{ installed: boolean; version?: string }>;
  installPlugin(
    ctx: AgentEnvContext,
  ): Promise<{ ok: true; version: string } | { ok: false; reason: string }>;
  uninstallPlugin?(ctx: AgentEnvContext): Promise<void>;
  pluginLaunchExtras?(
    ctx: AgentEnvContext,
  ): Promise<{ args?: string[]; env?: Record<string, string> } | undefined>;
}

export interface AgentNativePlugin {
  name: string;
  /** Absolute package root reported by the provider. */
  root: string;
}

export interface AgentNativePluginSupport {
  /** Enabled Agent Plugins already loaded by the provider in this environment. */
  listNativePlugins(ctx: AgentEnvContext): Promise<readonly AgentNativePlugin[]>;
}

export interface AgentSkillRootSpec {
  readonly id: string;
  readonly label: string;
  readonly globalPath?: string;
  readonly projectPath?: string;
  /** Read-only provider-owned skills below this root, such as Codex `.system`. */
  readonly builtInPath?: string;
  /** Adapter-specific config root, such as a named Claude profile directory. */
  readonly globalBasePath?: string;
  readonly globalOverride?: {
    readonly env: string;
    readonly path: string;
  };
  /**
   * Minimum provider version that can follow a linked skill directory at this
   * projection root. Older or unknown versions receive a copied projection.
   */
  readonly linkProjectionFromVersion?: string;
}

export interface AgentSkillSupport {
  /** Provider-owned roots discovered by the Skills manager. `.agents/skills` is canonical. */
  readonly roots: readonly AgentSkillRootSpec[];
  /** Provider roots that need a Poracode-owned copy of canonical skills. */
  readonly projectionRoots?: readonly AgentSkillRootSpec[];
  /** How the provider invokes a named skill from its composer. */
  readonly invocation: SkillInvocation;
  /**
   * Per-skill override of `invocation`, read from the scalar fields of the
   * skill's SKILL.md frontmatter. Use it when some skills cannot take the
   * provider's default form, for example a skill only the model may start.
   * Return `undefined` to keep the default.
   */
  readonly invocationForSkill?: (
    frontmatter: Readonly<Record<string, string>>,
  ) => SkillInvocation | undefined;
  /** Provider-native duplicate resolution, using root ids plus canonical `agents`. */
  readonly precedence?: {
    readonly scopeOrder?: readonly ("global" | "project")[];
    readonly global?: readonly string[];
    readonly project?: readonly string[];
  };
}

/** Execution context used to pin capabilities to a launch or reconnect. */
export interface AgentLaunchCapabilityContext {
  location: ProjectLocation;
  presentationMode?: ThreadPresentationMode;
  config?: ThreadConfig;
  sessionRef?: SessionRef;
}

export interface AgentAdapter
  extends
    AgentMetadata,
    AgentLauncher,
    AgentDetector,
    AgentPromptFormatter,
    AgentTerminalObserver,
    AgentSessionTracker,
    AgentOneShotRunner,
    AgentUpdater,
    Partial<AgentAcpAuth>,
    Partial<AgentCliHookPluginSupport>,
    Partial<AgentNativePluginSupport> {
  /** Resolve the negotiated surface for this environment and runtime. */
  resolveLaunchCapabilities?(input: AgentLaunchCapabilityContext): AgentCapability;

  /** Stable normalized payload format of this actual producer, independent of thread/profile routing. */
  readonly runtimePayloadFormatOwnerKey?: string;

  /** Manage native provider package plugins in the selected execution environment. */
  managePlugins?(
    input: Omit<ManageAgentPluginsPayload, "agentKind">,
  ): Promise<ManageAgentPluginsResult>;

  /**
   * List and remove per-upstream-provider credentials. Implemented by agents
   * that authenticate against several AI providers instead of one account.
   */
  manageCredentials?(
    input: Omit<ManageAgentCredentialsPayload, "agentKind">,
  ): Promise<ManageAgentCredentialsResult>;

  /** Manage upstream model routes through the provider's native settings authority. */
  manageModelProviders?(input: ManageModelProvidersPayload): Promise<ManageModelProvidersResult>;

  readonly skillSupport?: AgentSkillSupport;
  /** Release provider-owned shared processes after all thread sessions have closed. */
  shutdown?(): void | Promise<void>;

  /** Share one directory-scoped MCP URL per pooled runtime and isolate callers by session permissions + request metadata. */
  readonly poolsDirectoryMcp?: boolean;

  /** Route stdio MCPs with an explicit cwd through the proxy when the native runtime ignores cwd. */
  readonly mcpRequiresStdioCwdProxy?: boolean;

  /** Isolate user/plugin MCP connection failures instead of aborting GUI turns. */
  readonly mcpRequiresConnectionFailureIsolation?: boolean;

  /** Omit malformed Unicode regex constraints when a model gateway rejects the entire tool catalog. */
  readonly mcpRequiresPortableSchemaPatterns?: boolean;

  /** Maximum object/array nesting accepted in advertised tool input schemas. */
  readonly mcpMaxSchemaDepth?: number;

  /**
   * Agent-setting keys this provider needs on a structured Crossagents child
   * launch. Declaring a key opts the provider in: the run host reads the live
   * value for the child's own execution location and forwards exactly these
   * keys. Undeclared providers get no settings, so a Crew child never
   * inherits a launch-time snapshot of unrelated configuration.
   */
  readonly subagentAgentSettingKeys?: readonly string[];

  /**
   * Maximum duration (ms) a blocking host MCP tool call may hold an HTTP
   * response open for this provider. Declare this when the provider's native
   * HTTP MCP client enforces a hard request timeout shorter than Poracode's
   * default wait window and ignores per-server timeout configuration.
   */
  readonly mcpMaxBlockingCallMs?: number;

  /**
   * Refresh shared OAuth on MCP connection instead of before launch. Requires a
   * qualified connection budget and tools becoming usable after delayed startup.
   * Other providers retain eager authorization so native connection deadlines
   * do not consume the OAuth refresh budget.
   */
  readonly supportsDeferredMcpAuthorization?: boolean;

  /** Read-only native configuration location. Writes require an explicit settings action. */
  nativeMcpConfig?(ctx: AgentEnvContext): NativeMcpConfigFile | undefined;

  /**
   * Existing CLI transcripts the user can import as threads. Discovery is
   * user-initiated and read-only; it never becomes a second thread index.
   */
  readonly sessionImport?: SessionImportSource;
}

export interface TerminalStatusHint {
  status: ThreadStatus;
  attention: ThreadAttention;
  planMode?: boolean | undefined;
  approvalPolicy?: string | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  corroborated?: boolean | undefined;
}

export interface SyncConfigFromTerminalStateInput {
  config: ThreadConfig;
  previousStatus: ThreadStatus;
  previousAttention: ThreadAttention;
  hint: TerminalStatusHint;
}

export interface HintEntry {
  re: RegExp;
  strong?: boolean;
}

export interface FindBestHintOptions {
  weakTailWindow?: number;
}
