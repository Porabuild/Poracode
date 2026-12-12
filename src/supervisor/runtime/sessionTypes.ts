import type { IPty } from "../pty/managedPty";
import type {
  AgentKind,
  AgentSlashCommand,
  ProjectLocation,
  PromptSegment,
  QuestionAnswerItemPayload,
  SessionConfigOptions,
  SessionRef,
  TerminalSize,
  TerminalGenerationBoundary,
  ThreadAttention,
  ThreadConfig,
  ThreadPresentationMode,
  ThreadStatus,
  ThreadTurnInterruption,
  McpLaunchSnapshot,
} from "@/shared/contracts";
import type { TranscriptBuffer } from "@/shared/transcriptBuffer";
import type { HostResourceLease } from "./hostResourceAdmission";
import type { StructuredDisposalCustody } from "./threadSession/structuredDisposalCustody";
import type {
  AgentAdapter,
  AgentNativePlugin,
  StructuredSessionHandle,
  TerminalStatusHint,
} from "../agents/base";

import type { ApprovedThreadWorkspaceScope } from "./workspaceScope";
export type { ApprovedThreadWorkspaceScope, StartThreadRuntimeInput } from "./workspaceScope";

export interface QueuedStructuredTurn {
  prompt: string;
  config: ThreadConfig;
  segments?: PromptSegment[];
  /** Original renderer segments used for the durable/optimistic user message. */
  displaySegments?: PromptSegment[];
  /** Private host-origin provenance, never passed to a provider. */
  trustedUserPrompt?: true;
  userMessageItemId?: string;
  /** Renderer-allocated `model_switch` divider id painted with this turn's prompt. */
  modelSwitchItemId?: string;
  questionAnswer?: QuestionAnswerItemPayload;
  /**
   * The prompt was sent on the user's behalf (see `SendThreadInputPayload.automaticPrompt`):
   * the painted user_message carries `automatic: true`.
   */
  automatic?: boolean;
  /** Inlined SKILL.md instructions for skills the provider can't load natively. */
  inlineInstructions?: string;
  /**
   * Rendered client context captured when this turn was submitted. Owned by
   * this turn only: it rides a queued, staged or restarted turn unchanged and
   * is never stored on the session.
   */
  turnContext?: string;
}

/**
 * Single staged steer message held while we wait for the agent to ack the
 * cancel notification (the gap between `connection.cancel` / `turn/interrupt`
 * fire and the in-flight prompt resolving with `cancelled` stopReason).
 *
 * Replace-latest semantics: a second submit-while-working overwrites the slot
 * rather than queueing. There is no multi-message queue surface — the user's
 * intent is "redirect", and stacking redirects is rarely what they want.
 */
export interface PendingSteerSlot extends QueuedStructuredTurn {
  /** Stable id allocated at stage time. Used by edit/clear IPC and renderer dedupe. */
  id: string;
  /** Wall-clock timestamp the slot was staged or last edited. */
  stagedAt: number;
}

/**
 * Retained custody of a structured handle whose disposal is the one pending
 * process effect for this session. Set by the force-stop watchdog (and by
 * retirement itself); every later retirement joins this exact operation, so a
 * cleared `structuredSession` can never be read as "retired".
 */
export interface PendingStructuredDisposal {
  readonly handle: StructuredSessionHandle;
  readonly custody: StructuredDisposalCustody;
}

export interface SessionRuntime {
  instanceId: string;
  /** Incremented on user Stop to fence asynchronous prompt admission. */
  stopGeneration?: number;
  /** Private provider-admission fences; never included in client state. */
  pendingPromptAdmissions?: Set<{ promise: Promise<boolean>; cancel(): void }>;
  threadId: string;
  agentKind: AgentKind;
  adapter: AgentAdapter;
  pty?: IPty;
  /**
   * Host execution-slot reservation for this session generation. Acquired
   * before any process effect, activated when the runtime is published, and
   * released only from observed retirement (PTY exit / structured close /
   * confirmed disposal). Optional for harnesses that seed runtimes directly.
   */
  resourceLease?: HostResourceLease;
  /** User-visible project location before any provider execution fallback. */
  logicalProjectLocation?: ProjectLocation;
  projectLocation: ProjectLocation;
  /** Immutable logical approval and resolved execution coordinates for this generation. */
  readonly workspaceScope?: ApprovedThreadWorkspaceScope;
  readonly executionWorkspaceScope?: ApprovedThreadWorkspaceScope;
  config: ThreadConfig;
  /** Fingerprint last delivered with an admitted structured prompt. */
  crewBriefDelivered?: string | undefined;
  /**
   * The crew lead edited files itself since its last submitted prompt; the
   * next prompt carries a one-time reminder to delegate. In memory only; a
   * restart's replacement session keeps it.
   */
  crewLeadEditedFiles?: boolean | undefined;
  /**
   * Monotonic count of the session's lead edits. A submitted prompt that
   * carried the reminder from these files may clear the flag only while this
   * token is unchanged, so an edit made while the prompt was in flight keeps
   * the reminder for the next one.
   */
  crewLeadEditGeneration?: number | undefined;
  crossagentsMcpAttached?: boolean | undefined;
  crossagentsMcpAvailable?: boolean | undefined;
  /** Effective provider launch config with globally disabled MCP cleared. */
  launchConfig?: ThreadConfig;
  /** MCP launch snapshot reused by restart and recovery paths. */
  mcpLaunchSnapshot: McpLaunchSnapshot;
  /** First-line prompt fallback title for pooled built-in MCP calls. */
  mcpTitle?: string | undefined;
  /** True only when the resolved launch server set contains app-controls/read_thread. */
  threadMentionToolsAvailable?: boolean;
  crossHostThreadReadsAvailable?: boolean;
  /** Provider-native plugin packages that replace matching Poracode contributions. */
  nativePlugins?: readonly AgentNativePlugin[];
  sessionRef?: SessionRef;
  slashCommands?: AgentSlashCommand[];
  /**
   * Live negotiated config-option inventory of the current session
   * incarnation: descriptors once the session has ingested options, `null`
   * from attach until then and after retirement — a successor must never
   * inherit the predecessor's controls. Absence only before publication.
   */
  sessionConfigOptions?: SessionConfigOptions | null;
  status: ThreadStatus;
  /** Latest runtime error reason while `status` is `error`; cleared on any other status. */
  errorMessage?: string;
  attention: ThreadAttention;
  canResumeWithConfig: boolean;
  terminalSize: TerminalSize;
  launchPrompt: string;
  /** Retained until the first provider turn accepts the inherited conversation. */
  pendingInitialInstructions?: string | undefined;
  mcpAppContext?: (() => string | undefined) | undefined;
  initialInstructionsApplied?: true;
  onInitialInstructionsApplied?: () => void;
  outputLength: number;
  structuredSession?: StructuredSessionHandle | undefined;
  /**
   * Confirmed structured-side retirement: its `dispose()` resolved or the
   * transport reported `onClose`. Required (together with the PTY exit) for a
   * mixed session to release capacity.
   */
  structuredRetired?: boolean | undefined;
  /** See {@link PendingStructuredDisposal}. */
  pendingStructuredDisposal?: PendingStructuredDisposal | undefined;
  /** Releases temporary resources created specifically for this PTY launch. */
  launchCleanup?: (() => void | Promise<void>) | undefined;
  /** Mode the thread was launched in. Preserved for restart / recovery flows. */
  presentationMode?: ThreadPresentationMode;
  ignoreExit?: boolean;
  ptyExited?: boolean;
  autoResponseEmitted?: boolean;
  sessionRefDiscoveryStarted?: boolean;
  stopSessionRefWatcher?: (() => void) | undefined;
  pendingLaunchPrompt?: string | undefined;
  pendingTerminalPreInputs?: string[][] | undefined;
  pendingTerminalWriteInFlight?: boolean | undefined;
  pendingTerminalPrompt?: string | undefined;
  pendingTerminalAdmission?:
    | {
        promise: Promise<boolean>;
        cancel(): void;
        submitFinal(write: () => void, onWritten: () => void): void;
      }
    | undefined;
  pendingTerminalSegments?: PromptSegment[] | undefined;
  pendingCrossHostTurn?: QueuedStructuredTurn | undefined;
  /**
   * Single staged steer message. Set when the user submits while the thread
   * is `working`; cleared when the in-flight turn resolves with `cancelled`
   * stopReason and the slot is drained as the next prompt, or when the user
   * explicitly aborts via `clearPendingSteer`. Replace-latest on edit.
   */
  pendingSteer?: PendingSteerSlot | undefined;
  structuredTurnInterruptRequested?: boolean | undefined;
  /**
   * The last turn ended unfinished without the user pressing Stop. `null` once
   * a turn starts; absent until this session has said either, so a fresh
   * session never retires a marker the host kept across a restart.
   */
  interruptedTurn?: ThreadTurnInterruption | null | undefined;
  /** The marker value this session last told the host. */
  reportedInterruptedTurn?: ThreadTurnInterruption | null | undefined;
  /**
   * The user pressed Stop on this turn. Unlike
   * `structuredTurnInterruptRequested` it outlives the settling status, so a
   * failure the provider reports while winding down still reads as a Stop.
   * The next turn clears it.
   */
  turnStopRequested?: boolean | undefined;
  /**
   * Force-stop watchdog for a structured (GUI) turn. Armed when the user
   * requests a stop and reset on any inbound sign of life (status update or
   * runtime event) while the interrupt is still pending. If it fires, the
   * session is treated as stale/disconnected: the structured session is
   * disposed and the thread is forced into a stopped `error` state so the UI
   * does not hang on "waiting for agent to stop" forever.
   * Cleared on stop-acknowledged, PTY exit, teardown, and `clearSessionTimers`.
   */
  structuredInterruptWatchdog?: ReturnType<typeof setTimeout> | undefined;
  /**
   * GUI submissions optimistically enter `working` before provider admission.
   * Suppress empty idle updates from open/configuration sync until provider
   * activity, completion, or Stop settles the optimistic startup window.
   */
  suppressInitialStructuredIdle?: boolean | undefined;
  prevChunk: string;
  /**
   * ANSI-stripped text from the **latest** PTY `data` chunk (post OSC extract).
   * Used for `detectTerminalStatus` / `getLatestTerminalStatusHint` so L2 never
   * scans merged scrollback from `prevChunk`.
   */
  lastStrippedPtyChunk: string;
  /**
   * Bytes held between PTY `data` events when an OSC 9/777/99 sequence is
   * split across reads (no BEL/ST yet in this chunk).
   */
  ptyOscCarry?: string;
  lastStatusChangeAt?: number | undefined;
  pendingStatusHint?:
    | {
        status: ThreadStatus;
        attention: ThreadAttention;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  workingSilenceTimer?: ReturnType<typeof setTimeout> | undefined;
  /**
   * Bounded in-memory copy of this terminal's output for scrollback/snapshot
   * reads. Legacy PTYs retain the full 200 KB tail; executor-backed streams
   * retain only a short status/prompt tail because the durable transcript
   * lives in Rust (see `EXECUTOR_TRANSCRIPT_TAIL_MAX_CHARS`). Released on
   * close/dispose.
   */
  outputTranscript?: TranscriptBuffer | undefined;
  generationBoundaries?: TerminalGenerationBoundary[] | undefined;
  /**
   * True when `PORACODE_HOOK_URL` (and related vars) were injected into the
   * agent PTY at spawn (L1 path: host or WSL bridge → HookIngress). Used so the
   * UI can show Enhanced (Hooks) before the first routed hook event. If the CLI
   * blocks hooks from running, OSC/title hints can promote the session back to
   * terminal parsing until a real hook event arrives. Cleared on PTY exit.
   */
  cliHookEnvInjected?: boolean;
  /**
   * Set the first time we receive a CLI hook plugin event (hook POST) for this
   * session. Once true, terminal status from TUI parsing (L2 /
   * `detectTerminalStatus`) is disabled — hooks own thread status. Cleared on
   * PTY exit.
   */
  hasCliHookPluginActivity?: boolean;
  /** Timestamp of the last CLI hook plugin event — diagnostic / cache freshness. */
  lastCliHookPluginActivityAt?: number;
  /**
   * True after OSC/title status hints prove that hook env was injected but no
   * hook event is actually arriving. While this is true, L2 terminal parsing is
   * allowed again; any real hook event takes ownership back.
   */
  cliHookTerminalFallbackActive?: boolean;
  cliHookTerminalFallbackTimer?: ReturnType<typeof setTimeout> | undefined;
  /**
   * Armed when the user sends an interrupt keystroke (Esc alone, or Ctrl+C)
   * while hooks are active and the session is in a busy status. Claude Code
   * emits no hook on user interrupts (`Stop` is suppressed on user interrupt
   * per docs; `PostToolUseFailure` only fires if a tool was executing), so
   * without this fallback the UI stays stuck. If no hook event flips state
   * within the grace window, we transition to `idle` locally.
   * Cleared by `applyCliHookPluginState`, PTY exit, and `clearSessionTimers`.
   */
  userInterruptRecoveryTimer?: ReturnType<typeof setTimeout> | undefined;
}

export interface ShellSessionRuntime {
  instanceId: string;
  shellId: string;
  pty: IPty;
  /** Host execution-slot reservation for this shell generation. See SessionRuntime. */
  resourceLease?: HostResourceLease;
  projectLocation: ProjectLocation;
  outputLength: number;
  outputTranscript: TranscriptBuffer;
  worktreePath?: string;
  startInHome?: true;
  reportWorkspaceClose?: true;
  ptyExited?: boolean;
  ignoreExit?: boolean;
}

export interface ThreadOutputPipelineCallbacks {
  onRecoverInvalidSessionRef(session: SessionRuntime): void;
  onStartQueuedLaunchPrompt(session: SessionRuntime): void;
  onStartSessionRefDiscovery(session: SessionRuntime): void;
}

export interface ThreadOutputPipelineHooks extends ThreadOutputPipelineCallbacks {
  emitState(session: SessionRuntime, errorMessage?: string): void;
  getLatestTerminalStatusHint(session: SessionRuntime): TerminalStatusHint | null;
}

/** Spreadable `logicalProjectLocation` for session/spawn inputs (WSL fallback). */
export function withLogicalProjectLocation<T extends { logicalProjectLocation?: ProjectLocation }>(
  source: T,
): { logicalProjectLocation: ProjectLocation } | Record<string, never> {
  return source.logicalProjectLocation
    ? { logicalProjectLocation: source.logicalProjectLocation }
    : {};
}

/** User-visible location when present, otherwise the execution location. */
export function effectiveProjectLocation<
  T extends { projectLocation: ProjectLocation; logicalProjectLocation?: ProjectLocation },
>(source: T): ProjectLocation {
  return source.logicalProjectLocation ?? source.projectLocation;
}
