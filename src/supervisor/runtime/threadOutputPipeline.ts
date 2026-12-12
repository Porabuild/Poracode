import { setTimeout as sleep } from "node:timers/promises";
import { stripAnsiPreservingLayout } from "@/shared/ansi";
import type {
  TerminalSnapshot,
  ThreadAttention,
  ThreadStatus,
  ThreadStatusSource,
} from "@/shared/contracts";
import type {
  ExecdTerminalAutoResponseFrame,
  ExecdTerminalOscFrame,
  ExecdTerminalStatusFrame,
} from "@/shared/contracts/execd";
import {
  extractOscEventsFromPtyStream,
  type OscExtractionResult,
  type OscNotification,
  type OscProgramStatus,
  type OscShellEvent,
  type OscTitle,
} from "@/shared/osc";
import { knownTerminalColumns } from "@/shared/terminalColumnHistory";
import { TranscriptBuffer } from "@/shared/transcriptBuffer";
import { isThreadConfigEqual, isThreadTurnActive } from "@/shared/contracts";
import type { TerminalStatusHint } from "../agents/base";
import { execdStreamCommitOf, execdTerminalOscOf } from "../pty/execdWindowsPty";
import { BufferedLogWriter } from "./bufferedLogWriter";
import type {
  SessionRuntime,
  ShellSessionRuntime,
  ThreadOutputPipelineCallbacks,
} from "./sessionTypes";
import { snapshotFromLiveSession } from "./retainedShellSnapshots";
import { writeSubmittedPrompt } from "./threadSessionManager";
import { grantCrossHostPrompt, trackPromptAdmission } from "./threadSession/crossHostPromptGrant";
import type { ThreadSessionManagerOptions } from "./threadSession/managerOptions";

const STATUS_STABILIZATION_DELAY: Partial<Record<ThreadStatus, number>> = {
  working: 150,
  idle: 300,
};

const UNCORROBORATED_EXTRA_DELAY: Partial<Record<ThreadStatus, number>> = {
  idle: 200,
};

const DEFAULT_WORKING_SILENCE_TIMEOUT = 2000;
const CLI_HOOK_FIRST_EVENT_GRACE_MS = 600;

/** Retained tail for legacy PTYs whose output no other process owns durably. */
const TERMINAL_TRANSCRIPT_MAX_CHARS = 200_000;

/**
 * In-memory tail kept when executor-owned custody already retains the full PTY
 * stream durably in Rust (`execd` and `wslexec` v2). Status and prompt
 * inspection only read a short tail, so duplicating the whole 200 KB transcript
 * in the Node heap for every live terminal is pure waste. 16 KiB trails the
 * largest status/prompt probe and leaves the full stream replayable from the
 * executor's ledger.
 */
export const EXECUTOR_TRANSCRIPT_TAIL_MAX_CHARS = 16_384;

/**
 * Drop the completion of a split OSC sequence held from the previous chunk.
 * Executor-extracted streams never buffer a local carry themselves, but a
 * carry can survive from chunks scanned before the executor proved extraction.
 * Its body is not valid status text, so remove it through the terminator.
 */
function stripOscCarryRemainder(carry: string, data: string): string {
  if (!carry) return data;
  const bel = data.indexOf("\x07");
  const st = data.indexOf("\x1b\\");
  if (bel < 0 && st < 0) return "";
  if (st < 0 || (bel >= 0 && bel < st)) return data.slice(bel + 1);
  return data.slice(st + 2);
}

function isPoracodeOscDebugEnabled(): boolean {
  const v = process.env.PORACODE_DEBUG_OSC;
  return v === "1" || v === "true" || v === "yes";
}

type OscEventGroups = Pick<
  OscExtractionResult,
  "notifications" | "titles" | "shell" | "programStatus"
>;

function parseExecdOscPayload(payload: string | null): Record<string, unknown> | undefined {
  if (payload === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(payload);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {
    // The executor only serializes valid JSON object payloads.
  }
  return undefined;
}

function execdOscEventGroups(frames: readonly ExecdTerminalOscFrame[]): OscEventGroups {
  const notifications: OscNotification[] = [];
  const titles: OscTitle[] = [];
  const shell: OscShellEvent[] = [];
  const programStatus: OscProgramStatus[] = [];
  for (const frame of frames) {
    for (const event of frame.events) {
      switch (event.kind) {
        case "title":
          titles.push({ code: event.code, text: event.text });
          break;
        case "cwd":
          // Shared OSC extraction never consumed OSC 7; keep that behavior.
          break;
        case "notification":
          notifications.push({
            code: event.code,
            title: event.title,
            body: event.body,
            payload: parseExecdOscPayload(event.payload),
          });
          break;
        case "shell": {
          const shellEvent = event.event;
          switch (shellEvent.kind) {
            case "prompt-start":
            case "prompt-end":
            case "command-pre-exec":
              shell.push({ code: event.code, kind: shellEvent.kind });
              break;
            case "command-finished":
              shell.push({
                code: event.code,
                kind: shellEvent.kind,
                exitCode: shellEvent.exitCode ?? undefined,
              });
              break;
            case "command-line":
              // The executor only emits marker E for OSC 633.
              shell.push({
                code: 633,
                kind: shellEvent.kind,
                command: shellEvent.command,
                nonce: shellEvent.nonce ?? undefined,
              });
              break;
            case "property":
              shell.push({
                code: 633,
                kind: shellEvent.kind,
                key: shellEvent.key,
                value: shellEvent.value,
              });
              break;
          }
          break;
        }
        case "program-status":
          programStatus.push({
            code: 7501,
            state: event.state,
            kind: event.reason ?? undefined,
            app: event.app ?? undefined,
          });
          break;
      }
    }
  }
  return { notifications, titles, shell, programStatus };
}

/**
 * Convert an executor `terminal-status` frame into the shared hint shape. The
 * executor already evaluated the provider's declarative rules in Rust, so the
 * match is the provider-normalized result Node detection would have produced.
 */
function execdTerminalStatusHint(match: ExecdTerminalStatusFrame): TerminalStatusHint {
  return {
    status: match.status,
    attention: match.attention,
    ...(match.planMode !== undefined ? { planMode: match.planMode } : {}),
    ...(match.approvalPolicy !== undefined ? { approvalPolicy: match.approvalPolicy } : {}),
    ...(match.model !== undefined ? { model: match.model } : {}),
    ...(match.effort !== undefined ? { effort: match.effort } : {}),
    ...(match.corroborated !== undefined ? { corroborated: match.corroborated } : {}),
  };
}

export interface ThreadOutputPipelineOptions extends ThreadOutputPipelineCallbacks {
  grantCrossHostThreadReads?: NonNullable<ThreadSessionManagerOptions["grantCrossHostThreadReads"]>;
  activateCrossHostThreadReads?: NonNullable<
    ThreadSessionManagerOptions["activateCrossHostThreadReads"]
  >;
  revokeCrossHostThreadReads?: NonNullable<
    ThreadSessionManagerOptions["revokeCrossHostThreadReads"]
  >;
  isCurrentSession?(session: SessionRuntime): boolean;
  emit(event: import("@/shared/ipc").SupervisorEvent): void;
  isDev: boolean;
  logWriter: BufferedLogWriter;
  resolveLogPath(threadId: string): string;
  resolveHintLogPath(threadId: string): string;
  /**
   * Dev override: when true, report `terminal_parse` for terminal threads even
   * when hook env was injected, so the "Enhanced (Hooks)" badge flips back to
   * "Basic (CLI)" while the `disableCliHookPlugin` toggle is on. Returns the
   * current value on each call so flipping the switch in Settings reflects in
   * the next `thread-state` emit without restart.
   */
  readDisableCliHookPlugin(): boolean;
}

export function resolveThreadStatusSource(
  session: SessionRuntime,
  disableCliHookPlugin: boolean = false,
): ThreadStatusSource {
  const presentationMode =
    session.presentationMode ?? session.adapter.capabilities.presentationMode;
  if (presentationMode !== "terminal" || session.structuredSession) {
    return "server";
  }
  if (disableCliHookPlugin) {
    return "terminal_parse";
  }
  if (session.hasCliHookPluginActivity) {
    return "cli_hook";
  }
  if (session.cliHookTerminalFallbackActive) {
    return "terminal_parse";
  }
  if (session.cliHookEnvInjected) {
    return "cli_hook";
  }
  return "terminal_parse";
}

export class ThreadOutputPipeline {
  /**
   * Executor `terminal-status` matches buffered for the output chunk they
   * describe. The executor delivers them synchronously ahead of that chunk, so
   * `handlePtyData` drains them exactly where Node detection would run — after
   * the launching flip and invalid-session-ref check. A buffered match is also
   * the per-chunk marker that status detection was executor-owned.
   */
  private readonly executorStatusMatches = new WeakMap<
    SessionRuntime,
    ExecdTerminalStatusFrame[]
  >();

  constructor(private readonly options: ThreadOutputPipelineOptions) {}

  private cliHookOwnsStatus(session: SessionRuntime, disableCliHookPlugin?: boolean): boolean {
    if (session.adapter.partialL1) {
      return false;
    }
    const presentationMode =
      session.presentationMode ?? session.adapter.capabilities.presentationMode;
    return (
      presentationMode === "terminal" &&
      !session.structuredSession &&
      !(disableCliHookPlugin ?? this.options.readDisableCliHookPlugin()) &&
      session.hasCliHookPluginActivity === true
    );
  }

  private shouldSuppressLaunchWorkingHint(
    session: SessionRuntime,
    hint: TerminalStatusHint,
  ): boolean {
    if (session.status !== "launching" || hint.status !== "working") {
      return false;
    }
    if (session.hasCliHookPluginActivity) {
      return false;
    }
    return (
      session.launchPrompt.trim().length === 0 &&
      !session.pendingLaunchPrompt &&
      !session.pendingTerminalPrompt
    );
  }

  clearSessionTimers(
    session: SessionRuntime,
    options: { preserveCliHookTerminalFallback?: boolean } = {},
  ): void {
    if (session.pendingStatusHint) {
      clearTimeout(session.pendingStatusHint.timer);
      session.pendingStatusHint = undefined;
    }
    if (!options.preserveCliHookTerminalFallback) {
      this.clearPendingCliHookTerminalFallback(session);
      session.cliHookTerminalFallbackActive = false;
    }
    if (session.workingSilenceTimer) {
      clearTimeout(session.workingSilenceTimer);
      session.workingSilenceTimer = undefined;
    }
    if (session.userInterruptRecoveryTimer) {
      clearTimeout(session.userInterruptRecoveryTimer);
      session.userInterruptRecoveryTimer = undefined;
    }
    if (session.structuredInterruptWatchdog) {
      clearTimeout(session.structuredInterruptWatchdog);
      session.structuredInterruptWatchdog = undefined;
    }
  }

  getLatestTerminalStatusHint(session: SessionRuntime): TerminalStatusHint | null {
    const presentationMode =
      session.presentationMode ?? session.adapter.capabilities.presentationMode;
    if (
      this.cliHookOwnsStatus(session) ||
      presentationMode !== "terminal" ||
      !session.adapter.detectTerminalStatus ||
      session.lastStrippedPtyChunk.length === 0
    ) {
      return null;
    }
    return session.adapter.detectTerminalStatus(session.lastStrippedPtyChunk);
  }

  readTerminalScrollback(session: SessionRuntime | ShellSessionRuntime | undefined): string {
    if (!session?.outputTranscript) {
      return "";
    }
    return session.outputTranscript.readTail(100_000);
  }

  /**
   * Remote cursor-sync snapshot for an agent terminal. `releaseSessionBuffers`
   * drops the transcript at the close/dispose boundary, so an exited session
   * that already settled `inactive` has no in-memory copy left. Report `null`
   * there: the remote server then falls back to durable SQLite scrollback
   * instead of an empty snapshot that would shadow it on reconnect. A running
   * session without output yet keeps its empty generation so persisted history
   * from a predecessor generation is not replayed over the live stream.
   */
  readTerminalSnapshot(
    session: SessionRuntime,
    processState: "running" | "exited",
  ): TerminalSnapshot | null {
    if (processState === "exited" && session.outputTranscript === undefined) {
      return null;
    }
    return snapshotFromLiveSession(session, processState);
  }

  /**
   * Release the per-session output copy and parse carries at the close/dispose
   * boundary. An executor-backed terminal's durable transcript already lives in
   * Rust, and a closed session can never append or be inspected again, so
   * holding its tail (or a legacy 200 KB copy) only leaks heap until the
   * session object itself is dropped. Once released, an exited session reports
   * no cursor-sync snapshot (see `readTerminalSnapshot`) so callers fall back to
   * durable SQLite scrollback.
   */
  releaseSessionBuffers(session: SessionRuntime): void {
    session.outputTranscript = undefined;
    session.prevChunk = "";
    session.lastStrippedPtyChunk = "";
    session.ptyOscCarry = "";
    this.executorStatusMatches.delete(session);
  }

  emitState(
    session: SessionRuntime,
    errorMessage?: string,
    options: { forceCloseActiveTurn?: boolean } = {},
  ): void {
    // Only a change is news: the host keeps the marker, and a rewind can
    // retire it there without this session knowing.
    const changedInterruptedTurn =
      session.presentationMode === "gui" && session.turnStopRequested
        ? null
        : session.interruptedTurn !== session.reportedInterruptedTurn
          ? session.interruptedTurn
          : undefined;
    session.reportedInterruptedTurn = session.interruptedTurn;
    this.options.emit({
      type: "thread-state",
      threadId: session.threadId,
      ...(session.initialInstructionsApplied ? { initialInstructionsApplied: true } : {}),
      status: session.status,
      attention: session.attention,
      agentKind: session.agentKind,
      config: session.config,
      ...(session.launchConfig ? { launchConfig: session.launchConfig } : {}),
      ...(session.sessionRef ? { sessionRef: session.sessionRef } : {}),
      ...(session.slashCommands ? { slashCommands: session.slashCommands } : {}),
      // Unlike slash commands, `null` is a meaningful retirement and must
      // survive; only "never stated for this incarnation" stays absent.
      ...(session.sessionConfigOptions !== undefined
        ? { sessionConfigOptions: session.sessionConfigOptions }
        : {}),
      ...(changedInterruptedTurn !== undefined ? { interruptedTurn: changedInterruptedTurn } : {}),
      ...(session.presentationMode === "gui" && session.turnStopRequested
        ? { turnStopRequested: true }
        : {}),
      // Ride along on every state change so the renderer learns whether this
      // session resolved `read_thread` as soon as it launches. Without this the
      // flag only travelled in pulled snapshots, which a client refetches on
      // navigation — so a fresh thread looked tool-less until the user
      // happened to switch views, and its handoff fell back to a context file.
      ...(session.threadMentionToolsAvailable !== undefined
        ? { threadMentionToolsAvailable: session.threadMentionToolsAvailable }
        : {}),
      ...(session.crossHostThreadReadsAvailable !== undefined
        ? { crossHostThreadReadsAvailable: session.crossHostThreadReadsAvailable }
        : {}),
      canResumeWithConfig: session.canResumeWithConfig,
      threadStatusSource: resolveThreadStatusSource(
        session,
        this.options.readDisableCliHookPlugin(),
      ),
      ...(errorMessage ? { errorMessage } : {}),
      ...(options.forceCloseActiveTurn ? { forceCloseActiveTurn: true } : {}),
    });
  }

  /**
   * A routed hook event, including bookkeeping-only events, means L1 is real.
   * Cancel the pre-first-hook L2 fallback probe and restore the source badge if
   * this session had already demoted itself to terminal parsing.
   */
  noteCliHookPluginActivity(session: SessionRuntime): void {
    const wasTerminalFallbackActive = session.cliHookTerminalFallbackActive === true;
    this.clearPendingCliHookTerminalFallback(session);
    session.cliHookTerminalFallbackActive = false;
    if (wasTerminalFallbackActive) {
      this.emitState(session);
    }
  }

  updateState(
    session: SessionRuntime,
    status: ThreadStatus,
    attention: ThreadAttention,
    errorMessage?: string,
    options: { forceCloseActiveTurn?: boolean } = {},
  ): void {
    // `inactive` is the close/dispose boundary. Release the duplicated
    // transcript and parse carries here, and even on a repeated close, so a
    // retired terminal never keeps its output tail alive in the Node heap.
    if (status === "inactive") {
      this.releaseSessionBuffers(session);
    }
    if (
      session.status === status &&
      session.attention === attention &&
      errorMessage === undefined
    ) {
      return;
    }

    this.clearSessionTimers(session, { preserveCliHookTerminalFallback: true });
    if (session.workingSilenceTimer && status !== "working") {
      clearTimeout(session.workingSilenceTimer);
      session.workingSilenceTimer = undefined;
    }

    if (status === "working" && session.status !== "working") {
      session.interruptedTurn = null;
      session.turnStopRequested = false;
    } else if (
      status === "error" &&
      isThreadTurnActive(session.status) &&
      session.structuredTurnInterruptRequested !== true &&
      session.turnStopRequested !== true
    ) {
      session.interruptedTurn = "error";
    }
    session.status = status;
    if (status !== "error") delete session.errorMessage;
    else if (errorMessage !== undefined) session.errorMessage = errorMessage;
    session.attention = attention;
    session.lastStatusChangeAt = Date.now();
    this.emitState(session, errorMessage, options);
  }

  /**
   * A provider can report a failed turn and then settle `idle` instead of
   * `error` (Claude API and rate-limit failures do). Remember the cut-off turn
   * unless the user asked to stop it.
   */
  noteTurnFailed(session: SessionRuntime): void {
    if (session.structuredTurnInterruptRequested === true || session.turnStopRequested === true) {
      return;
    }
    if (session.interruptedTurn === "error") return;
    session.interruptedTurn = "error";
    // While the turn is still live, the settling state carries the marker.
    if (!isThreadTurnActive(session.status)) this.emitState(session);
  }

  /**
   * Apply a CLI hook plugin state transition. Hook events are treated as 100%
   * authoritative — we bypass L2 stabilization timers and emit immediately.
   * Once a routed hook has posted, L2 does not run, so idle-gated terminal
   * writes are flushed here on hook idle.
   */
  applyCliHookPluginState(
    session: SessionRuntime,
    change: { status: ThreadStatus; attention: ThreadAttention },
  ): void {
    if (session.ignoreExit) return;
    if (isPoracodeOscDebugEnabled()) {
      console.log(
        `[poracode-osc] L1 hook thread=${session.threadId} kind=${session.agentKind} ` +
          `-> status=${change.status} attention=${change.attention} (Hooks own status; not OSC)`,
      );
    }
    // A real hook event beat the user-interrupt fallback — cancel it.
    if (session.userInterruptRecoveryTimer) {
      clearTimeout(session.userInterruptRecoveryTimer);
      session.userInterruptRecoveryTimer = undefined;
    }
    const wasTerminalFallbackActive = session.cliHookTerminalFallbackActive === true;
    this.clearPendingCliHookTerminalFallback(session);
    session.cliHookTerminalFallbackActive = false;
    const statusChanged =
      session.status !== change.status || session.attention !== change.attention;
    this.updateState(session, change.status, change.attention);
    if (wasTerminalFallbackActive && !statusChanged) {
      this.emitState(session);
    }
    if (change.status === "idle") {
      this.flushPendingTerminalWritesIfIdle(session);
    }
    if (
      statusChanged &&
      session.adapter.discoverSessionRef &&
      !session.sessionRef &&
      !session.sessionRefDiscoveryStarted &&
      !session.pendingTerminalPrompt
    ) {
      session.sessionRefDiscoveryStarted = true;
      this.options.onStartSessionRefDiscovery(session);
    }
  }

  private flushPendingTerminalWritesIfIdle(session: SessionRuntime): void {
    if (!session.pty) {
      return;
    }
    const pty = session.pty;
    if (session.pendingTerminalPreInputs?.length && !session.pendingTerminalWriteInFlight) {
      const chunks = session.pendingTerminalPreInputs.shift()!;
      if (!session.pendingTerminalPreInputs.length) {
        session.pendingTerminalPreInputs = undefined;
      }
      session.pendingTerminalWriteInFlight = true;
      void sleep(500)
        .then(() => writeSubmittedPrompt(pty, chunks, session.projectLocation))
        .then(() => {
          session.pendingTerminalWriteInFlight = false;
        });
      return;
    }
    if (session.pendingTerminalPrompt && !session.pendingTerminalWriteInFlight) {
      const prompt = session.pendingTerminalPrompt;
      const segments = session.pendingTerminalSegments;
      const pendingTurn = session.pendingCrossHostTurn;
      const stopGeneration = session.stopGeneration ?? 0;
      const isCurrent = () =>
        (session.stopGeneration ?? 0) === stopGeneration &&
        (!this.options.isCurrentSession || this.options.isCurrentSession(session));
      // Keep later inputs behind the deferred prompt, including grant staging.
      const admission =
        session.pendingTerminalAdmission ?? trackPromptAdmission(session, this.options, isCurrent);
      session.pendingTerminalAdmission = admission;
      session.pendingTerminalPrompt = undefined;
      session.pendingTerminalSegments = undefined;
      session.pendingCrossHostTurn = undefined;
      session.pendingTerminalWriteInFlight = true;
      void sleep(500)
        .then(async () => {
          if (!isCurrent()) return;
          const grant = pendingTurn
            ? grantCrossHostPrompt(this.options, session.threadId, pendingTurn)
            : undefined;
          const staged = grant ? await grant : undefined;
          if (!isCurrent()) {
            if (staged)
              await this.options.revokeCrossHostThreadReads!(session.threadId, staged.grantId);
            return;
          }
          try {
            await writeSubmittedPrompt(
              pty,
              session.adapter.buildDirectInput?.(
                prompt,
                segments,
                session.config,
                session.projectLocation,
              ) ?? [prompt, "\r"],
              session.projectLocation,
              isCurrent,
              (write) =>
                admission.submitFinal(write, () => {
                  if (staged)
                    this.options.activateCrossHostThreadReads!(session.threadId, staged.grantId);
                }),
            );
          } catch (error) {
            if (staged)
              await this.options.revokeCrossHostThreadReads!(session.threadId, staged.grantId);
            throw error;
          }
        })
        .catch((error: unknown) => {
          if (isCurrent())
            this.updateState(
              session,
              "error",
              "none",
              error instanceof Error ? error.message : String(error),
            );
        })
        .finally(() => {
          admission.cancel();
          if (session.pendingTerminalAdmission === admission)
            session.pendingTerminalAdmission = undefined;
          session.pendingTerminalWriteInFlight = false;
        });
    }
  }

  handlePtyData(session: SessionRuntime, data: string): void {
    const fromCursor = session.outputLength;
    const columns = knownTerminalColumns(session.pty?.cols);
    // Executor-backed streams carry their durable commit position with the
    // chunk. Synchronous emission order makes the read exact: the scan runs
    // before decode in the same frame processing, so this position is the
    // byte boundary through which the chunk's text is durably decodable. Its
    // presence also proves an executor owns this stream durably, so the Node
    // transcript only needs a tail for status and prompt inspection.
    const streamCommit = session.pty ? execdStreamCommitOf(session.pty) : undefined;
    session.outputLength += data.length;
    session.outputTranscript ??= new TranscriptBuffer(
      streamCommit ? EXECUTOR_TRANSCRIPT_TAIL_MAX_CHARS : TERMINAL_TRANSCRIPT_MAX_CHARS,
    );
    session.outputTranscript.append(data, { fromCursor, columns });

    if (this.options.isDev) {
      this.options.logWriter.append(this.options.resolveLogPath(session.threadId), data);
    }

    this.options.emit({
      type: "thread-output",
      threadId: session.threadId,
      data,
      outputLength: session.outputLength,
      terminalInstanceId: session.instanceId,
      ...(columns !== null ? { terminalColumns: columns } : {}),
      ...(streamCommit ? { streamCommit } : {}),
    });

    const ptyCarryIn = session.ptyOscCarry;
    const executorOsc = session.pty ? execdTerminalOscOf(session.pty) : undefined;
    const preExtractedFrames = executorOsc?.take() ?? [];
    const disableCliHookPlugin = this.options.readDisableCliHookPlugin();
    const hookOwnsStatus = this.cliHookOwnsStatus(session, disableCliHookPlugin);
    let dataAfterOsc = data;
    if (preExtractedFrames.length > 0 || executorOsc?.extracted) {
      // The executor scanned this PTY stream in Rust and sent the events in
      // `terminal-osc` frames, so never rescan the raw bytes for OSC here.
      session.ptyOscCarry = "";
      if (ptyCarryIn) {
        // A split sequence held from a locally scanned chunk still completes
        // inside this chunk; strip its body before ANSI stripping so it never
        // reaches status detection as plain text.
        dataAfterOsc = stripOscCarryRemainder(ptyCarryIn, data);
      }
      if (preExtractedFrames.length > 0)
        this.handlePreExtractedOscEvents(session, preExtractedFrames);
    } else {
      const extracted = extractOscEventsFromPtyStream(ptyCarryIn, data);
      dataAfterOsc = extracted.cleaned;
      session.ptyOscCarry = extracted.carryOut;
      this.applyOscEvents(session, extracted);
      if (isPoracodeOscDebugEnabled()) {
        if (
          (ptyCarryIn && ptyCarryIn.length > 0) ||
          (extracted.carryOut && extracted.carryOut.length > 0)
        ) {
          console.log(
            `[poracode-osc] PTY thread=${session.threadId} kind=${session.agentKind} ` +
              `oscCarryInBytes=${(ptyCarryIn ?? "").length} oscCarryOutBytes=${extracted.carryOut.length} (split OSC reassembly)`,
          );
        }
      }
    }

    // Executor `terminal-status` frames arrive immediately before the output
    // chunk they describe. Drain them for this chunk so status already
    // evaluated in Rust is applied where Node detection would have run.
    const executorStatusMatches = this.takeExecutorStatusMatches(session);

    // Invalid-session-ref detection must run BEFORE the launching→idle flip
    // below: both are gated on `launching`, and `updateState` mutates status
    // synchronously, so a check placed after the flip can never match.
    if (this.detectsInvalidSessionRefOnLaunch(session, dataAfterOsc)) {
      this.options.onRecoverInvalidSessionRef(session);
      return;
    }

    if (session.status === "launching") {
      this.updateState(session, "idle", "none");
    }

    const strippedData = stripAnsiPreservingLayout(dataAfterOsc);
    session.lastStrippedPtyChunk = strippedData;
    const usesTerminalPresentation =
      (session.presentationMode ?? session.adapter.capabilities.presentationMode) === "terminal";

    if (
      usesTerminalPresentation &&
      session.adapter.detectAutoResponse &&
      !session.autoResponseEmitted
    ) {
      const key = session.adapter.detectAutoResponse(strippedData);
      if (key) {
        session.autoResponseEmitted = true;
        session.pty?.write(key);
      }
    }

    if (
      usesTerminalPresentation &&
      (session.adapter.isReadyForInitialPrompt || session.adapter.detectTerminalStatus)
    ) {
      // Hook-owned fast path: keep streaming + launch-queue + invalid session
      // ref recovery only — skip general status parsing / timers once a real
      // hook event has landed for this spawn.
      if (hookOwnsStatus) {
        if (session.workingSilenceTimer) {
          clearTimeout(session.workingSilenceTimer);
          session.workingSilenceTimer = undefined;
        }
        if (session.pendingStatusHint) {
          clearTimeout(session.pendingStatusHint.timer);
          session.pendingStatusHint = undefined;
        }
        if (
          session.pendingLaunchPrompt &&
          session.adapter.isReadyForInitialPrompt?.(strippedData)
        ) {
          this.options.onStartQueuedLaunchPrompt(session);
        }
        // Without this the deferred-to-terminal initial prompt (text +
        // attachments path) sits unsent on posix: L2 idle detection is skipped
        // and L1 hooks don't emit until the user does something.
        if (
          session.pendingTerminalPrompt &&
          session.adapter.isReadyForInitialPrompt?.(strippedData)
        ) {
          this.flushPendingTerminalWritesIfIdle(session);
        }
        const shouldApplyHookFallback = session.adapter.shouldApplyTerminalStatusWhileHookActive;
        const rawHint =
          executorStatusMatches.length === 0 &&
          shouldApplyHookFallback &&
          session.adapter.detectTerminalStatus
            ? session.adapter.detectTerminalStatus(strippedData)
            : null;
        const hookFallbackHint =
          rawHint &&
          shouldApplyHookFallback &&
          !this.shouldSuppressLaunchWorkingHint(session, rawHint) &&
          shouldApplyHookFallback(rawHint)
            ? rawHint
            : null;
        if (hookFallbackHint) {
          this.applyImmediateTerminalHint(session, hookFallbackHint, strippedData);
        }
        for (const match of executorStatusMatches) {
          const hint = execdTerminalStatusHint(match);
          if (!shouldApplyHookFallback?.(hint)) continue;
          if (this.shouldSuppressLaunchWorkingHint(session, hint)) continue;
          this.applyImmediateTerminalHint(session, hint, match.line);
        }
        return;
      }

      const lastHome = Math.max(
        dataAfterOsc.lastIndexOf("\x1b[H"),
        dataAfterOsc.lastIndexOf("\x1b[1;1H"),
      );
      const combined =
        lastHome >= 0 ? dataAfterOsc.slice(lastHome) : session.prevChunk + dataAfterOsc;
      session.prevChunk = combined.length > 8192 ? combined.slice(-8192) : combined;

      let terminalHint: TerminalStatusHint | null = null;
      if (executorStatusMatches.length > 0) {
        // The executor evaluated the provider's declarative rules for this
        // chunk in Rust; Node detection must not run again for it.
        for (const match of executorStatusMatches) {
          const hint = execdTerminalStatusHint(match);
          if (this.shouldSuppressLaunchWorkingHint(session, hint)) continue;
          terminalHint = hint;
          this.applyTerminalStatusHint(session, hint, match.line);
        }
      } else {
        // L2 `detectTerminalStatus` must see only this `data` chunk — not
        // `stripped` from merged `prevChunk` + chunk, or old "Working" rows in
        // scrollback re-flip `working` after idle.
        const rawHint = session.adapter.detectTerminalStatus?.(strippedData) ?? null;
        const hint =
          rawHint && this.shouldSuppressLaunchWorkingHint(session, rawHint) ? null : rawHint;
        terminalHint = hint;
        if (hint) {
          this.applyTerminalStatusHint(session, hint, strippedData);
        }
      }

      if (session.workingSilenceTimer) {
        clearTimeout(session.workingSilenceTimer);
        session.workingSilenceTimer = undefined;
      }
      const workingSilenceTimeoutMs =
        session.adapter.workingSilenceTimeoutMs === undefined
          ? DEFAULT_WORKING_SILENCE_TIMEOUT
          : session.adapter.workingSilenceTimeoutMs;
      if (
        session.status === "working" &&
        workingSilenceTimeoutMs !== null &&
        workingSilenceTimeoutMs > 0
      ) {
        session.workingSilenceTimer = setTimeout(() => {
          session.workingSilenceTimer = undefined;
          if (session.status === "working") {
            const latestHint = this.getLatestTerminalStatusHint(session);
            if (latestHint && latestHint.status !== "idle" && latestHint.corroborated !== false) {
              return;
            }
            this.updateState(session, "idle", "none");
          }
        }, workingSilenceTimeoutMs);
      }

      if (session.pendingLaunchPrompt && session.adapter.isReadyForInitialPrompt?.(strippedData)) {
        this.options.onStartQueuedLaunchPrompt(session);
      }

      // Mirror the hook-owned fallback (lines 461-466): adapters without
      // `detectTerminalStatus` (e.g. grok) rely on `isReadyForInitialPrompt`
      // to flush the deferred initial prompt, otherwise it sits unsent.
      if (
        session.pendingTerminalPrompt &&
        session.adapter.isReadyForInitialPrompt?.(strippedData)
      ) {
        this.flushPendingTerminalWritesIfIdle(session);
      }

      if (terminalHint?.status === "idle") {
        this.flushPendingTerminalWritesIfIdle(session);
      }
    }
  }

  /**
   * Record a `terminal-status` frame the executor evaluated in Rust. The
   * executor delivers it synchronously before the output chunk it describes,
   * so the match is buffered and applied in `handlePtyData` at the position
   * where Node detection would run. Buffering also keeps the `launching`→
   * `idle` flip and invalid-session-ref recovery ahead of the hint, exactly as
   * the local detection path does.
   */
  handleExecutorTerminalStatus(session: SessionRuntime, match: ExecdTerminalStatusFrame): void {
    const pending = this.executorStatusMatches.get(session);
    if (pending) pending.push(match);
    else this.executorStatusMatches.set(session, [match]);
  }

  /**
   * Apply an executor `terminal-auto-response` match through the same
   * once-per-generation latch as Node-detected auto responses. The executor
   * never writes the response itself; the host owns the PTY write-back.
   */
  handleExecutorAutoResponse(session: SessionRuntime, match: ExecdTerminalAutoResponseFrame): void {
    if (
      (session.presentationMode ?? session.adapter.capabilities.presentationMode) !== "terminal"
    ) {
      return;
    }
    if (session.autoResponseEmitted) return;
    session.autoResponseEmitted = true;
    session.pty?.write(match.response);
  }

  private takeExecutorStatusMatches(session: SessionRuntime): ExecdTerminalStatusFrame[] {
    const matches = this.executorStatusMatches.get(session);
    if (matches === undefined) return [];
    this.executorStatusMatches.delete(session);
    return matches;
  }

  private syncConfigFromTerminalStateHint(
    session: SessionRuntime,
    hint: TerminalStatusHint,
  ): boolean {
    const nextConfig = session.adapter.syncConfigFromTerminalState?.({
      config: session.config,
      previousStatus: session.status,
      previousAttention: session.attention,
      hint,
    });
    if (nextConfig === undefined || isThreadConfigEqual(nextConfig, session.config)) {
      return false;
    }
    session.config = nextConfig;
    return true;
  }

  /**
   * Apply a hint synchronously, as hook-era fallbacks do: no stabilization
   * delay because the hook path owns status timing.
   */
  private applyImmediateTerminalHint(
    session: SessionRuntime,
    hint: TerminalStatusHint,
    sourceText: string,
  ): void {
    const configChanged = this.syncConfigFromTerminalStateHint(session, hint);
    if (session.status !== hint.status || session.attention !== hint.attention) {
      this.updateState(session, hint.status, hint.attention);
    } else if (configChanged) {
      this.emitState(session);
    }
    this.writeHintLog(session, sourceText, hint);
  }

  /**
   * Apply one detected terminal status hint through the shared stabilization,
   * config sync, and session-ref discovery flow. Used by both Node detection
   * and executor-evaluated matches.
   */
  private applyTerminalStatusHint(
    session: SessionRuntime,
    hint: TerminalStatusHint,
    sourceText: string,
  ): void {
    this.armCliHookTerminalFallback(session);

    const configChanged = this.syncConfigFromTerminalStateHint(session, hint);

    const suppressHint = session.pendingTerminalPrompt && hint.status !== "idle";
    if (!suppressHint && (session.status !== hint.status || session.attention !== hint.attention)) {
      const baseDelay = STATUS_STABILIZATION_DELAY[hint.status] ?? 0;
      const extraDelay =
        !hint.corroborated && baseDelay > 0 ? (UNCORROBORATED_EXTRA_DELAY[hint.status] ?? 0) : 0;

      const recentlyBecameIdle =
        session.status === "idle" &&
        hint.status === "working" &&
        session.lastStatusChangeAt !== undefined &&
        Date.now() - session.lastStatusChangeAt < 2000;
      const delay = recentlyBecameIdle
        ? Math.max(baseDelay + extraDelay, 800)
        : baseDelay + extraDelay;

      if (delay === 0) {
        if (session.pendingStatusHint) {
          clearTimeout(session.pendingStatusHint.timer);
          session.pendingStatusHint = undefined;
        }
        this.updateState(session, hint.status, hint.attention);
      } else if (
        session.pendingStatusHint &&
        session.pendingStatusHint.status === hint.status &&
        session.pendingStatusHint.attention === hint.attention
      ) {
        // keep timer
      } else if (
        session.pendingStatusHint &&
        session.pendingStatusHint.status !== session.status &&
        hint.status === session.status
      ) {
        // keep pending transition
      } else {
        if (session.pendingStatusHint) {
          clearTimeout(session.pendingStatusHint.timer);
        }
        session.pendingStatusHint = {
          status: hint.status,
          attention: hint.attention,
          timer: setTimeout(() => {
            session.pendingStatusHint = undefined;
            if (session.status !== hint.status || session.attention !== hint.attention) {
              this.updateState(session, hint.status, hint.attention);
            }
          }, delay),
        };
      }

      if (
        session.adapter.discoverSessionRef &&
        !session.sessionRef &&
        !session.sessionRefDiscoveryStarted &&
        !session.pendingTerminalPrompt
      ) {
        session.sessionRefDiscoveryStarted = true;
        this.options.onStartSessionRefDiscovery(session);
      }
    } else {
      if (session.pendingStatusHint && session.pendingStatusHint.status !== hint.status) {
        clearTimeout(session.pendingStatusHint.timer);
        session.pendingStatusHint = undefined;
      }
      if (configChanged) {
        this.emitState(session);
      }
    }

    this.writeHintLog(session, sourceText, hint);
  }

  /**
   * Apply OSC events the executor already extracted for a PTY output chunk.
   * This is the pre-extracted counterpart of the local
   * `extractOscEventsFromPtyStream` path: it feeds the same hint, title, shell,
   * and program-status handlers without rescanning raw PTY bytes.
   */
  handlePreExtractedOscEvents(
    session: SessionRuntime,
    frames: readonly ExecdTerminalOscFrame[],
  ): void {
    if (frames.length === 0) return;
    this.applyOscEvents(session, execdOscEventGroups(frames));
  }

  private applyOscEvents(session: SessionRuntime, events: OscEventGroups): void {
    const disableCliHookPlugin = this.options.readDisableCliHookPlugin();
    const hookOwnsStatus = this.cliHookOwnsStatus(session, disableCliHookPlugin);

    const applyOscHint = (hint: TerminalStatusHint): void => {
      if (this.shouldSuppressLaunchWorkingHint(session, hint)) {
        return;
      }
      this.armCliHookTerminalFallback(session);
      if (hookOwnsStatus) {
        return;
      }
      this.updateState(session, hint.status, hint.attention);
    };

    for (const notification of events.notifications) {
      this.options.emit({
        type: "thread-osc-notification",
        threadId: session.threadId,
        title: notification.title,
        body: notification.body,
      });

      const oscHint = session.adapter.handleOscNotification?.(notification);
      if (isPoracodeOscDebugEnabled()) {
        const j = (s: string, max: number) =>
          s.length <= max ? JSON.stringify(s) : `${JSON.stringify(s.slice(0, max))}…`;
        const hintText = oscHint
          ? `hint=${oscHint.status}/${oscHint.attention} corroborated=${String(oscHint.corroborated)}`
          : "hint=(null — event not mapped to Poracode status)";
        console.log(
          `[poracode-osc] PTY thread=${session.threadId} kind=${session.agentKind} ` +
            `code=${notification.code} title=${j(notification.title, 64)} body=${j(notification.body, 200)} ` +
            `${hintText}`,
        );
      }
      if (oscHint) {
        applyOscHint(oscHint);
      }
    }

    for (const title of events.titles) {
      const titleHint = session.adapter.handleOscTitle?.(title);
      if (isPoracodeOscDebugEnabled()) {
        const j = (s: string, max: number) =>
          s.length <= max ? JSON.stringify(s) : `${JSON.stringify(s.slice(0, max))}…`;
        const hintText = titleHint
          ? `hint=${titleHint.status}/${titleHint.attention}`
          : "hint=(null — title not mapped)";
        console.log(
          `[poracode-osc] PTY thread=${session.threadId} kind=${session.agentKind} ` +
            `titleCode=${title.code} text=${j(title.text, 160)} ${hintText}`,
        );
      }
      if (titleHint) {
        applyOscHint(titleHint);
      }
    }

    for (const shellEvent of events.shell) {
      this.options.emit({
        type: "thread-osc-shell",
        threadId: session.threadId,
        event: shellEvent,
      });

      const shellHint = session.adapter.handleOscShellEvent?.(shellEvent);
      if (isPoracodeOscDebugEnabled()) {
        const summary =
          shellEvent.kind === "command-finished"
            ? `${shellEvent.kind} exit=${shellEvent.exitCode ?? "?"}`
            : shellEvent.kind === "command-line"
              ? `${shellEvent.kind} cmd=${JSON.stringify(shellEvent.command.slice(0, 160))}`
              : shellEvent.kind === "property"
                ? `${shellEvent.kind} ${shellEvent.key}=${JSON.stringify(shellEvent.value.slice(0, 160))}`
                : shellEvent.kind;
        const hintText = shellHint
          ? `hint=${shellHint.status}/${shellHint.attention}`
          : "hint=(null — shell event not mapped)";
        console.log(
          `[poracode-osc] PTY thread=${session.threadId} kind=${session.agentKind} ` +
            `osc=633 ${summary} ${hintText}`,
        );
      }
      if (shellHint) {
        applyOscHint(shellHint);
      }
    }

    for (const status of events.programStatus) {
      const statusHint = session.adapter.handleOscProgramStatus?.(status);
      if (isPoracodeOscDebugEnabled()) {
        const hintText = statusHint
          ? `hint=${statusHint.status}/${statusHint.attention}`
          : "hint=(null — program status not mapped)";
        console.log(
          `[poracode-osc] PTY thread=${session.threadId} kind=${session.agentKind} ` +
            `osc=7501 state=${status.state} kind=${status.kind ?? "-"} app=${status.app ?? "-"} ` +
            hintText,
        );
      }
      if (statusHint) {
        applyOscHint(statusHint);
      }
    }
  }

  /**
   * A resume spawn whose session ref the provider no longer recognizes prints
   * an error banner instead of a TUI. Detect that banner while the thread is
   * still `launching` so the manager can respawn without the stale ref.
   * `prevChunk` is intentionally NOT persisted here — the terminal-observer
   * block later in `handlePtyData` owns that write.
   */
  private detectsInvalidSessionRefOnLaunch(session: SessionRuntime, dataAfterOsc: string): boolean {
    if (
      session.status !== "launching" ||
      !session.sessionRef ||
      !session.adapter.detectInvalidSessionRef ||
      (session.presentationMode ?? session.adapter.capabilities.presentationMode) !== "terminal"
    ) {
      return false;
    }
    const lastHome = Math.max(
      dataAfterOsc.lastIndexOf("\x1b[H"),
      dataAfterOsc.lastIndexOf("\x1b[1;1H"),
    );
    const combined =
      lastHome >= 0 ? dataAfterOsc.slice(lastHome) : session.prevChunk + dataAfterOsc;
    return session.adapter.detectInvalidSessionRef(stripAnsiPreservingLayout(combined));
  }

  private writeHintLog(
    session: SessionRuntime,
    stripped: string,
    hint: { status: string; attention: string } | null,
  ): void {
    if (!this.options.isDev) {
      return;
    }
    const tail = stripped.slice(-300);
    const timestamp = new Date().toISOString();
    const entry = [
      `--- ${timestamp} status=${session.status} hint=${hint?.status ?? "null"} ---`,
      tail,
      "",
    ].join("\n");
    this.options.logWriter.append(this.options.resolveHintLogPath(session.threadId), entry);
  }

  private clearPendingCliHookTerminalFallback(session: SessionRuntime): void {
    if (!session.cliHookTerminalFallbackTimer) {
      return;
    }
    clearTimeout(session.cliHookTerminalFallbackTimer);
    session.cliHookTerminalFallbackTimer = undefined;
  }

  private armCliHookTerminalFallback(session: SessionRuntime): void {
    if (
      !session.cliHookEnvInjected ||
      session.hasCliHookPluginActivity ||
      session.cliHookTerminalFallbackActive ||
      session.cliHookTerminalFallbackTimer ||
      this.options.readDisableCliHookPlugin()
    ) {
      return;
    }

    const timer = setTimeout(() => {
      session.cliHookTerminalFallbackTimer = undefined;

      if (
        !session.cliHookEnvInjected ||
        session.hasCliHookPluginActivity ||
        this.options.readDisableCliHookPlugin()
      ) {
        return;
      }

      session.cliHookTerminalFallbackActive = true;
      this.emitState(session);
    }, CLI_HOOK_FIRST_EVENT_GRACE_MS);
    (timer as { unref?: () => void }).unref?.();

    session.cliHookTerminalFallbackTimer = timer;
  }
}
