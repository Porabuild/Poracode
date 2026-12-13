import { rememberOpenCodeSessionDatabase } from "./database";
import { awaitOpenCodeActivation } from "./readiness";
import {
  openCodeSnapshotEvents,
  readOpenCodeRecovery,
  readOpenCodeSessionFailure,
} from "./recovery";
/**
 * OpenCode structured session.
 *
 * One class powers two flows:
 *  - **Terminal mode** (default): the runtime calls `activate` → `openThread`
 *    to allocate a session id from the shared `opencode serve`, captures it
 *    into `launchOptions.resumeThreadId`, then disposes the handle
 *    (`liveInputMode === "terminal"`). The TUI takes its own server lease and
 *    launches with `--server <url> --session <id>` on that configured server.
 *  - **GUI mode**: the handle stays alive for the thread's lifetime. The
 *    shared SSE stream routes V2 events through `eventMapping` → renderer
 *    chat items. `startTurn` calls `session.prompt`; a follow-up submitted
 *    while a turn is running goes native (`delivery: "steer"` — the server
 *    owns the merge, so no local interrupt/queue bookkeeping is needed).
 *
 * The server lease is taken in `create` so an unspawnable sidecar fails the
 * start with a classified message before any session exists.
 */

import type {
  BackgroundTask,
  PromptSegment,
  GoalItemPayload,
  ResolvedMcpServer,
  RuntimeEvent,
  SessionRef,
  ThreadAttention,
  ThreadConfig,
  ThreadGoalControl,
  ThreadServerRequestId,
  ThreadStatus,
} from "@/shared/contracts";
import { parseContextWindowTokens } from "@/shared/contextWindow";
import {
  createKnownSessionRef,
  type AcpSessionActionInfo,
  type AgentLaunchOptions,
  type CreateStructuredSessionInput,
  type StartTurnOptions,
  type StructuredSessionHandle,
  type StructuredSessionListener,
  type StructuredSessionUpdate,
  type StructuredTurnResult,
  type ThreadHistory,
} from "../base";
import { newItemId } from "../contextUsage";
import { OpenCodeBackgroundTasks } from "./backgroundTasks";
import {
  acquireOpenCodeServer,
  resolveOpenCodeSessionDirectory,
  type AcquiredOpenCodeServer,
} from "./client";
import type { OpenCodeClient, SessionInfo, SessionMessageInfo, V2Event } from "./clientTypes";
import { subscribeOpenCodeServerEvents, waitForOpenCodeServerEvents } from "./eventHub";
import {
  closeOpenCodeItems,
  createOpenCodeMapperState,
  readOpenCodeEventSessionID,
  setOpenCodeContextWindowTokens,
  settleOpenCodeTurnIfActive,
  setOpenCodeSessionId,
  steerOpenCodeTurn,
  type OpenCodeMapperState,
} from "./eventMapping";
import { readOpenCodeContextWindowTokens } from "./contextWindow";
import { classifyOpenCodeError, isOpenCodeConnectionLoss } from "./opencodeErrors";
import type { OpenCodeProfileRuntime } from "./profileConfig";
import { openCodeFormRequestId, openCodePermissionRequestId } from "./requestPayloads";
import { buildOpenCodePromptPayload } from "./promptText";
import { buildOpenCodeSessionPermissions } from "./permissions";
import { modelCatalogKey, modelRefKey, parseOpenCodeModelRef } from "./model";
import { parseFormAnswer, parsePermissionReply } from "./requestResponses";
import { readOpenCodeMessages, rollbackOpenCodeMessages, toThreadHistoryEntries } from "./history";
import { OpenCodeSubagents } from "./subagents";
import { readOpenCodeRecord } from "./readers";
import {
  openCodeGoalCommand,
  readOpenCodeGoalState,
  readOpenCodeNativeGoal,
  resolveOpenCodeGoalStatePath,
} from "./goals";
import {
  mapOpenCodeAgents,
  mapOpenCodeCommands,
  mapOpenCodeSkills,
  submitOpenCodePrompt,
  type OpenCodeCommand,
} from "./commands";

/** Tolerance for server-vs-supervisor clock skew when filtering replayed events. */
const OPENCODE_EVENT_CLOCK_TOLERANCE_MS = 5 * 60 * 1000;

/** The catalog answers locally; a slow reply must never hold a turn's prompt. */
const OPENCODE_CONTEXT_WINDOW_TIMEOUT_MS = 15_000;

interface PendingPermission {
  kind: "permission";
  requestID: string;
  sessionID: string;
}

interface PendingForm {
  kind: "form";
  formID: string;
  sessionID: string;
}

type PendingRequest = PendingPermission | PendingForm;

export class OpenCodeSession implements StructuredSessionHandle {
  launchOptions: AgentLaunchOptions;

  private readonly input: CreateStructuredSessionInput;
  private readonly threadId: string;
  private readonly isGui: boolean;
  private readonly directory: string;
  private readonly mapperState: OpenCodeMapperState;
  private readonly subagents: OpenCodeSubagents;
  private readonly backgroundTasks: OpenCodeBackgroundTasks;
  private listener: StructuredSessionListener | undefined;
  private acquired: AcquiredOpenCodeServer | undefined;
  private sessionId: string | undefined;
  private unsubscribeEvents: (() => void) | undefined;
  private unsubscribeServerExit: (() => void) | undefined;
  private unsubscribeDirectoryMcp: (() => void) | undefined;
  private reacquirePromise: Promise<void> | undefined;
  private bufferedRuntimeEvents: RuntimeEvent[] = [];
  private currentConfig: ThreadConfig | undefined;
  /** Composite key of the model/variant last applied via `switchModel`. */
  private appliedModelKey: string | undefined;
  /** Catalog key (`providerID/modelID`) of the announced context window. */
  private contextWindowModelKey: string | undefined;
  /** Orders overlapping window lookups; only the newest result may announce. */
  private contextWindowGeneration = 0;
  private appliedPermissionsKey: string | undefined;
  private appliedAgent: string | undefined;
  private selectedAgent: string | undefined;
  private disposed = false;
  private recoveredBefore = 0;
  private slashCommands: OpenCodeCommand[] = [];
  private slashCommandsReady: Promise<void> | undefined;
  private retireSlashCommands: (() => void) | undefined;
  private currentStatus: ThreadStatus = "idle";
  private currentAttention: ThreadAttention = "none";
  private readonly cancelledRequestIds = new Set<ThreadServerRequestId>();
  private pendingRequests = new Map<ThreadServerRequestId, PendingRequest>();
  /** Live MCP set; starts from the launch input, updated per turn or on settings save. */
  private mcpServers: readonly ResolvedMcpServer[] | undefined;
  private goalStateTimer: ReturnType<typeof setInterval> | undefined;
  private goalStatePath: Promise<string | undefined> | undefined;
  private readingGoalState = false;
  private fetchingNativeGoal = false;
  /** Set once the server answers the native goal RPC with an error (pre-2.2.1 servers). */
  private nativeGoalUnsupported = false;
  private readonly goalControlWaiters = new Set<{
    matches: (payload: GoalItemPayload) => boolean;
    resolve: () => void;
  }>();

  private constructor(
    input: CreateStructuredSessionInput,
    private readonly profile?: OpenCodeProfileRuntime,
  ) {
    this.input = input;
    this.threadId = input.threadId;
    this.isGui = input.presentationMode === "gui";
    this.directory = resolveOpenCodeSessionDirectory(input.projectLocation);
    this.currentConfig = input.config;
    this.mcpServers = input.mcpServers;
    this.mapperState = createOpenCodeMapperState(input.threadId);
    this.subagents = new OpenCodeSubagents(this.mapperState);
    this.backgroundTasks = new OpenCodeBackgroundTasks(
      input.threadId,
      () =>
        !this.disposed && this.isGui && this.acquired && this.sessionId
          ? { client: this.acquired.client, sessionId: this.sessionId, directory: this.directory }
          : undefined,
      (events) => this.emitRuntimeEvents(events),
    );
    this.launchOptions = { suppressResumeConfigOverrides: true };
  }

  /**
   * Acquire the shared sidecar up front: a session id is only meaningful
   * while a server is around to serve it, so a failed spawn fails the start
   * before the runtime records anything.
   */
  static async create(
    input: CreateStructuredSessionInput,
    profile?: OpenCodeProfileRuntime,
  ): Promise<OpenCodeSession> {
    const session = new OpenCodeSession(input, profile);
    try {
      session.acquired = await acquireOpenCodeServer(await session.buildAcquireInput());
    } catch (cause) {
      throw new Error(classifyOpenCodeError({ cause, operation: "start opencode serve" }), {
        cause,
      });
    }
    session.startDirectoryMcpSync();
    // The event stream is subscribed BEFORE any prompt: the V2 API has no
    // replay (live-tail only), so a prompt sent ahead of the subscription
    // would drop its whole turn from the chat.
    if (session.isGui) {
      session.startEventStream();
      session.startServerExitRecovery();
    }
    return session;
  }

  async activate(): Promise<void> {
    if (this.disposed) throw new Error("OpenCodeSession was disposed before activation.");
  }

  ownsProviderSession(providerSessionId: string): boolean {
    return providerSessionId === this.sessionId || this.subagents.owns(providerSessionId);
  }

  setListener(listener: StructuredSessionListener): void {
    this.listener = listener;
    if (this.bufferedRuntimeEvents.length > 0 && listener.onRuntimeEvent) {
      const drain = this.bufferedRuntimeEvents;
      this.bufferedRuntimeEvents = [];
      for (const ev of drain) listener.onRuntimeEvent(ev);
    }
    if (this.sessionId) {
      this.emitUpdate({
        ...(this.pendingRequestStatus() ?? {
          status: this.currentStatus,
          attention: this.currentAttention,
        }),
        sessionRef: createKnownSessionRef(this.sessionId),
        ...(this.isGui ? { slashCommands: this.slashCommands } : {}),
      });
    }
  }

  getBackgroundTasks(): readonly BackgroundTask[] {
    return this.backgroundTasks.getTasks();
  }

  listSessionActions(): readonly AcpSessionActionInfo[] {
    return this.backgroundTasks.listActions();
  }

  invokeSessionAction(actionId: string, payload: unknown): Promise<Record<string, unknown>> {
    return this.backgroundTasks.invoke(actionId, payload);
  }

  async openThread(config: ThreadConfig, sessionRef?: SessionRef): Promise<string> {
    const acquired = this.requireAcquired();
    this.currentConfig = config;
    const location = { directory: this.directory };
    const signal = AbortSignal.timeout(60_000);
    const readiness = awaitOpenCodeActivation(acquired.client, { location }, { signal });
    if (this.isGui) {
      this.refreshSlashCommands(acquired, readiness);
    }
    await readiness;
    // Announce the model's own window before the first step sample. Non-blocking:
    // a display-only catalog read must not delay opening the thread.
    void this.applyContextWindow(config);

    const resumeSessionId =
      sessionRef?.providerSessionId ?? this.input.sessionRef?.providerSessionId;
    if (resumeSessionId) {
      let existing: SessionInfo | undefined;
      try {
        existing = await acquired.client.session.get({ sessionID: resumeSessionId });
      } catch (cause) {
        // Keep the reference and surface resume failures: silently replacing it
        // would discard the provider's conversation while keeping the GUI history.
        throw new Error(this.classifyError(cause, "session.get"), { cause });
      }
      if (!existing?.id) {
        throw new Error(
          `OpenCode session ${resumeSessionId} was not found. Resume cannot start a replacement conversation.`,
        );
      }
      this.selectedAgent = existing.agent;
      this.rememberSessionId(existing.id);
      setOpenCodeSessionId(this.mapperState, existing.id);
      if (this.isGui) {
        for (const message of await readOpenCodeMessages(acquired.client, existing.id)) {
          if (message.type === "assistant" && message.time.completed !== undefined)
            this.mapperState.completedMessages.add(message.id);
        }
        await this.syncPermissions(acquired, existing.id, config);
        await waitForOpenCodeServerEvents(acquired.client);
        await this.reconcileStream();
      } else await this.syncConfig(acquired, existing.id, config);
      return existing.id;
    }

    const createSession = (activeAcquired: AcquiredOpenCodeServer) =>
      activeAcquired.client.session.create({
        title: `poracode/${this.threadId.slice(0, 8)}`,
        location: { directory: this.directory },
        permissions: this.buildPermissionsInput(config, activeAcquired),
      });
    let created: SessionInfo;
    try {
      created = await createSession(acquired);
    } catch (cause) {
      if (!isOpenCodeConnectionLoss(cause)) {
        throw new Error(this.classifyError(cause, "session.create"), { cause });
      }
      await this.reacquireOpenCodeServer();
      try {
        created = await createSession(this.requireAcquired());
      } catch (retryCause) {
        throw new Error(this.classifyError(retryCause, "session.create"), { cause: retryCause });
      }
    }
    this.rememberSessionId(created.id);
    setOpenCodeSessionId(this.mapperState, created.id, { fresh: true });
    if (!this.isGui) await this.syncConfig(this.requireAcquired(), created.id, config);
    return created.id;
  }

  async startTurn(
    prompt: string,
    config: ThreadConfig,
    segments?: PromptSegment[],
    options?: StartTurnOptions,
  ): Promise<void | StructuredTurnResult> {
    if (this.disposed) return;
    const payload = buildOpenCodePromptPayload(
      prompt,
      segments,
      this.input.projectLocation,
      options?.inlineInstructions,
    );
    if (payload.text.trim().length === 0 && payload.files.length === 0 && !payload.skills?.length)
      return;
    this.currentStatus = "working";
    this.currentAttention = "working";

    try {
      await this.reacquirePromise;
      if (this.isGui && payload.text.trimStart().startsWith("/")) await this.waitForSlashCommands();
      const acquired = this.requireAcquired();
      if (this.isGui) await waitForOpenCodeServerEvents(acquired.client);
      const sessionID = this.requireSessionId();
      this.currentConfig = config;
      if (await this.selectAgent(payload.text, config))
        return { outcome: "completed-without-turn" };
      if (this.input.resolveMcpServersForTurn) {
        const nextServers = await this.input.resolveMcpServersForTurn(
          config,
          () => !this.disposed && this.acquired === acquired,
        );
        if (this.disposed || this.acquired !== acquired) return;
        await this.updateMcpServers(nextServers);
      }
      const currentAcquired = this.requireAcquired();
      await this.syncConfig(currentAcquired, sessionID, config);
      // Hand the runtime's optimistic user_message id to the mapper so the
      // server's `session.inbox.enqueued` echo reuses it instead of minting a
      // duplicate row for the same prompt. Registered only once admission can
      // actually happen, so a no-op turn never eats a later echo.
      if (
        options?.userMessageItemId &&
        !(
          /^\/compact\s*$/.test(payload.text) &&
          this.slashCommands.some(
            (command) => command.id === "compact" && command.nativeAction === "compact",
          )
        )
      ) {
        this.mapperState.pendingUserMessageItemIds.push(options.userMessageItemId);
      }

      this.mapperState.turnActive = true;
      await submitOpenCodePrompt(currentAcquired.client, sessionID, payload, this.slashCommands);
      options?.onPromptSubmitted?.();
    } catch (cause) {
      this.currentStatus = "error";
      this.currentAttention = "error";
      this.mapperState.turnActive = false;
      if (options?.userMessageItemId) this.removePendingUserMessage(options.userMessageItemId);
      throw new Error(this.classifyError(cause, "session.prompt"), { cause });
    }
  }

  /**
   * V2 owns in-flight steering: the message is delivered onto the live
   * execution and merged server-side, so no in-flight work is preserved
   * locally and `prepareSteerInterrupt` is deliberately not implemented.
   * Idle sessions fall back to `startTurn` so turn accounting stays correct.
   */
  async steerTurn(
    prompt: string,
    config: ThreadConfig,
    segments?: PromptSegment[],
    options?: StartTurnOptions,
  ): Promise<void | StructuredTurnResult> {
    if (this.disposed) return;
    if (!this.mapperState.turnActive) return this.startTurn(prompt, config, segments, options);
    const payload = buildOpenCodePromptPayload(
      prompt,
      segments,
      this.input.projectLocation,
      options?.inlineInstructions,
    );
    if (payload.text.trim().length === 0 && payload.files.length === 0 && !payload.skills?.length)
      return;

    await this.reacquirePromise;
    if (this.isGui && payload.text.trimStart().startsWith("/")) await this.waitForSlashCommands();
    const acquired = this.requireAcquired();
    if (this.isGui) await waitForOpenCodeServerEvents(acquired.client);
    const sessionID = this.requireSessionId();
    this.currentConfig = config;
    if (await this.selectAgent(payload.text, config)) return { outcome: "completed-without-turn" };

    const userMessageItemId = options?.userMessageItemId ?? newItemId("user");
    // Paint the steer bubble immediately and register the id so the server's
    // inbox echo consumes it instead of opening a second row.
    this.emitRuntimeEvents(
      steerOpenCodeTurn(this.mapperState, prompt, segments, userMessageItemId),
    );
    this.mapperState.pendingUserMessageItemIds.push(userMessageItemId);

    try {
      // No model sync here: `switchModel` takes effect at a turn boundary and
      // the queued config applies when this turn settles.
      await submitOpenCodePrompt(acquired.client, sessionID, payload, this.slashCommands, "steer");
      options?.onPromptSubmitted?.();
    } catch (cause) {
      this.removePendingUserMessage(userMessageItemId);
      throw new Error(this.classifyError(cause, "session.steer"), { cause });
    }
  }

  async controlGoal(control: ThreadGoalControl): Promise<void> {
    await this.waitForSlashCommands();
    const acquired = this.requireAcquired();
    const sessionID = this.requireSessionId();
    // A native goal is controlled through the built-in `goal` command, never
    // through the plugin's (possibly renamed) command.
    const commandName =
      this.mapperState.goals.currentSource === "native"
        ? this.slashCommands.some((command) => command.id === "goal")
          ? "goal"
          : undefined
        : this.mapperState.goals.commandName;
    if (!commandName) {
      throw new Error("The goal plugin command is unavailable in this session.");
    }
    await waitForOpenCodeServerEvents(acquired.client);
    // `pause_goal` belongs to the prevalentWare plugin; a native goal pauses
    // through its own `/goal pause` even when the plugin is also installed.
    const pauseCommand =
      control.action === "pause" &&
      this.mapperState.goals.currentSource !== "native" &&
      this.slashCommands.some((command) => command.id === "pause_goal");
    const reflected = Promise.withResolvers<void>();
    const waiter = {
      resolve: () => reflected.resolve(),
      matches: (payload: GoalItemPayload) =>
        control.action === "edit"
          ? payload.objective === control.objective
          : control.action === "clear"
            ? payload.action === "cleared"
            : control.action === "resume"
              ? payload.status === "active"
              : payload.status === "paused" || payload.status === "budget_limited",
    };
    this.goalControlWaiters.add(waiter);
    const request = acquired.client.session.command({
      sessionID,
      name: pauseCommand ? "pause_goal" : commandName,
      text: pauseCommand
        ? ""
        : control.action === "edit"
          ? `edit ${control.objective}`
          : control.action,
    });
    let admitted = false;
    // Pursuing a resumed goal can hold the command RPC for its entire loop.
    // Release the UI once native state confirms the change, so Pause stays usable.
    void request.catch((cause) => {
      if (admitted && !this.disposed)
        this.listener?.onError(this.classifyError(cause, "goal command"));
    });
    try {
      await Promise.race([request, reflected.promise]);
      admitted = true;
      await this.refreshGoalState();
      await this.fetchNativeGoal();
    } finally {
      this.goalControlWaiters.delete(waiter);
    }
  }

  private async selectAgent(prompt: string, config: ThreadConfig): Promise<boolean> {
    const acquired = this.requireAcquired();
    const sessionID = this.requireSessionId();
    const agentCommand = /^\/agent\/(\S+)\s*$/.exec(prompt);
    if (
      agentCommand &&
      this.slashCommands.some(
        ({ id, nativeAction }) => id === `agent/${agentCommand[1]}` && nativeAction === "agent",
      )
    ) {
      const agent = agentCommand[1]!;
      await acquired.client.session.switchAgent({ sessionID, agent });
      this.selectedAgent = agent;
      this.appliedAgent = agent;
      this.currentConfig = { ...config, mode: agent === "plan" ? "plan" : "agent" };
      this.emitUpdate({
        status: this.mapperState.turnActive ? "working" : "idle",
        attention: this.mapperState.turnActive ? "working" : "none",
        config: this.currentConfig,
        ...this.sessionRefUpdate(),
      });
      return true;
    }
    return false;
  }

  private removePendingUserMessage(itemId: string): void {
    const pending = this.mapperState.pendingUserMessageItemIds;
    const index = pending.indexOf(itemId);
    if (index >= 0) pending.splice(index, 1);
  }

  async interruptTurn(): Promise<void> {
    if (!this.acquired || !this.sessionId) return;
    const client = this.acquired.client;
    // Taken before the parent is interrupted: once the parent reports it, the
    // agents are settled and forgotten, and they would never be interrupted.
    const agents = this.subagents.heldSessionIds();
    try {
      await client.session.interrupt({ sessionID: this.sessionId });
    } catch {
      // Best-effort — the server may already be torn down.
    }
    // The server interrupts only the session it is given, and OpenCode's own
    // terminal client stops a thread without touching its background
    // subagents (it offers a separate interrupt per subagent). Poracode has
    // no per-agent control, so Stop ends the agents too; otherwise they keep
    // working after their rows were settled as cancelled.
    await Promise.all(
      agents.map(async (sessionID) => {
        try {
          await client.session.interrupt({ sessionID });
        } catch {
          // Best-effort per agent: one refusal must not spare the others.
        }
      }),
    );
  }

  forceCompleteTurn(): void {
    this.currentStatus = "idle";
    this.currentAttention = "none";
    this.emitRuntimeEvents([
      ...this.backgroundTasks.reset(),
      ...this.subagents.close(),
      ...closeOpenCodeItems(this.mapperState),
    ]);
    this.cancelPendingRequests();
  }

  async resolveServerRequest(requestId: ThreadServerRequestId, response: unknown): Promise<void> {
    const acquired = this.requireAcquired();
    const pending = this.pendingRequests.get(requestId);
    if (!pending) return;
    if (pending.kind === "permission") {
      await acquired.client.permission.reply({
        sessionID: pending.sessionID,
        requestID: pending.requestID,
        decision: parsePermissionReply(response),
      });
    } else if (
      response &&
      typeof response === "object" &&
      ["cancel", "decline"].includes(String((response as { action?: unknown }).action))
    ) {
      await acquired.client.session.form.cancel({
        sessionID: pending.sessionID,
        formID: pending.formID,
      });
    } else {
      const answer = parseFormAnswer(response);
      if (!answer) throw new Error("A form answer is required.");
      await acquired.client.session.form.reply({
        sessionID: pending.sessionID,
        formID: pending.formID,
        answer,
      });
    }
    // Keep a failed request available for retry; the server event owns the
    // canonical resolution and may have already removed it during the RPC.
    if (this.pendingRequests.delete(requestId)) this.emitUpdateAfterRequestResolution();
  }

  /**
   * Dump the server's view of this session's messages. User text lives at the
   * top level of the message record (unlike the inbox payload); assistant
   * messages carry their typed `content` parts. Auxiliary records
   * (agent-switched / model-switched / system / skill / shell / synthetic /
   * compaction) are dropped before projecting thread history entries.
   */
  async readThread(): Promise<ThreadHistory> {
    const acquired = this.requireAcquired();
    const sessionID = this.requireSessionId();
    try {
      const messages = await readOpenCodeMessages(acquired.client, sessionID);
      return { providerSessionId: sessionID, messages: toThreadHistoryEntries(messages) };
    } catch (cause) {
      throw new Error(this.classifyError(cause, "message.list"), { cause });
    }
  }

  async rollbackThread(numTurns: number): Promise<ThreadHistory> {
    if (this.mapperState.turnActive || this.pendingRequests.size > 0)
      throw new Error("Wait for the current turn before reverting the conversation.");
    await rollbackOpenCodeMessages(
      this.requireAcquired().client,
      this.requireSessionId(),
      numTurns,
    );
    this.emitRuntimeEvents([...this.subagents.close(), ...closeOpenCodeItems(this.mapperState)]);
    return this.readThread();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.goalStateTimer);
    this.goalStateTimer = undefined;
    for (const waiter of this.goalControlWaiters) waiter.resolve();
    this.goalControlWaiters.clear();
    this.retireSlashCommands?.();
    this.retireSlashCommands = undefined;

    this.cancelPendingRequests();
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = undefined;
    this.unsubscribeServerExit?.();
    this.unsubscribeServerExit = undefined;
    this.unsubscribeDirectoryMcp?.();
    this.unsubscribeDirectoryMcp = undefined;

    const backgroundReset = this.backgroundTasks.reset();
    if (this.listener?.onRuntimeEvent) {
      const closing = [
        ...backgroundReset,
        ...this.subagents.close(),
        ...closeOpenCodeItems(this.mapperState),
      ];
      for (const ev of closing) this.listener.onRuntimeEvent(ev);
    }

    if (this.acquired) {
      const acquired = this.acquired;
      this.acquired = undefined;
      // The lease is fully released here: a GUI thread closing its handle has
      // no follow-up request to keep the sidecar warm for.
      await acquired.dispose({ closeServerIfIdle: true });
    }

    this.listener?.onClose();
  }

  // ── Internal helpers ─────────────────────────────────────────────────

  private buildPermissionsInput(config: ThreadConfig, acquired: AcquiredOpenCodeServer) {
    const enabledServers = this.mcpServers ?? [];
    const enabledNames = new Set(enabledServers.map((server) => server.name));
    const deniedMcpServers = acquired
      .getDirectoryMcpNames()
      .filter((name) => !enabledNames.has(name));
    const disabledMcpTools = enabledServers.flatMap((server) =>
      (server.disabledTools ?? []).map((tool) => ({ server: server.name, tool })),
    );
    return buildOpenCodeSessionPermissions(config.approvalPolicy, {
      deniedMcpServers,
      disabledMcpTools,
    });
  }

  private startDirectoryMcpSync(): void {
    const acquired = this.requireAcquired();
    this.unsubscribeDirectoryMcp?.();
    this.unsubscribeDirectoryMcp = acquired.onDirectoryMcpChanged(() => {
      if (this.disposed || this.acquired !== acquired || !this.sessionId) return;
      const config = this.currentConfig;
      if (!config) return;
      void this.syncPermissions(acquired, this.sessionId, config).catch((error) => {
        if (!this.disposed) {
          console.warn("[opencode] failed to refresh MCP permissions after sibling change:", error);
        }
      });
    });
  }

  private refreshSlashCommands(acquired: AcquiredOpenCodeServer, readiness: Promise<void>): void {
    this.retireSlashCommands?.();
    const retired = Promise.withResolvers<void>();
    const controller = new AbortController();
    const location = { directory: this.directory };
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
    const discovery = readiness
      .then(() =>
        Promise.all([
          acquired.client.command.list({ location }, { signal }),
          acquired.client.skill.list({ location }, { signal }),
          acquired.client.agent.list({ location }, { signal }),
          // Goal discovery must not blank the slash-command catalog.
          acquired.client.config.get({ location }, { signal }).catch((error: unknown) => {
            console.warn("[opencode] goal config discovery failed:", error);
            return [];
          }),
          acquired.client.plugin.list({ location }, { signal }).catch((error: unknown) => {
            console.warn("[opencode] goal plugin discovery failed:", error);
            return { data: [] } as unknown as Awaited<ReturnType<OpenCodeClient["plugin"]["list"]>>;
          }),
        ]),
      )
      .then(([commands, skills, agents, config, plugins]) => {
        if (this.disposed || this.acquired !== acquired || this.slashCommandsReady !== refresh)
          return;
        this.slashCommands = [
          ...mapOpenCodeCommands(commands.data),
          ...mapOpenCodeSkills(skills.data, this.directory),
          ...mapOpenCodeAgents(agents.data),
        ];
        this.mapperState.goals.commandName = openCodeGoalCommand(config, commands.data);
        const hasGoals =
          this.mapperState.goals.commandName ||
          plugins.data.some((plugin) => plugin.id === "local.goal-mode.server");
        if (hasGoals) {
          // A fresh discovery (attach or reacquire) re-probes native goal support.
          this.nativeGoalUnsupported = false;
          void this.fetchNativeGoal();
        }
        if (!this.goalStateTimer && hasGoals) {
          this.goalStateTimer = setInterval(() => void this.refreshGoalState(), 1000);
          this.goalStateTimer.unref();
          void this.refreshGoalState();
        }
        this.emitUpdate({
          status: this.currentStatus,
          attention: this.currentAttention,
          slashCommands: this.slashCommands,
        });
      });
    const refresh = Promise.race([discovery, retired.promise]);
    this.slashCommandsReady = refresh;
    this.retireSlashCommands = () => {
      retired.resolve();
      controller.abort();
    };
    void refresh.catch((error) => {
      if (this.disposed || this.slashCommandsReady !== refresh) return;
      console.warn("[opencode] command catalog discovery failed:", error);
    });
  }

  private async waitForSlashCommands(): Promise<void> {
    for (;;) {
      const recovery = this.reacquirePromise;
      await recovery;
      if (recovery !== this.reacquirePromise) continue;
      this.requireAcquired();
      const refresh = this.slashCommandsReady;
      try {
        await refresh;
      } catch (error) {
        if (refresh === this.slashCommandsReady && !this.reacquirePromise) throw error;
      }
      if (this.reacquirePromise) continue;
      this.requireAcquired();
      if (refresh === this.slashCommandsReady) return;
    }
  }

  private rememberSessionId(id: string): void {
    if (this.sessionId !== id) {
      this.appliedPermissionsKey = undefined;
      this.appliedModelKey = undefined;
      this.appliedAgent = undefined;
    }
    rememberOpenCodeSessionDatabase(
      this.input.projectLocation,
      id,
      this.requireAcquired().database,
    );
    this.sessionId = id;
    if (this.goalStateTimer) {
      void this.refreshGoalState();
      void this.fetchNativeGoal();
    }
    this.launchOptions = { ...this.launchOptions, resumeThreadId: id };
  }

  /**
   * Fetch the session's built-in goal once; `rpc.opencode.goal.changed`
   * events keep it current afterwards. Servers without the native goal RPC
   * reject the call, which marks it unsupported until the next discovery.
   */
  private async fetchNativeGoal(): Promise<void> {
    if (
      this.disposed ||
      !this.sessionId ||
      !this.acquired ||
      this.nativeGoalUnsupported ||
      this.fetchingNativeGoal
    )
      return;
    this.fetchingNativeGoal = true;
    const sessionID = this.sessionId;
    const acquired = this.acquired;
    try {
      const goal = await readOpenCodeNativeGoal(acquired.client, this.directory, sessionID);
      if (goal === undefined) {
        this.nativeGoalUnsupported = true;
        return;
      }
      if (!this.disposed && this.sessionId === sessionID && this.acquired === acquired)
        this.emitRuntimeEvents(this.mapperState.goals.mapNative(goal, sessionID));
    } catch (error) {
      // A timeout or abort says nothing about support; only an answered-and-
      // rejected RPC latches until the next discovery or reconnect.
      if (!(error instanceof Error) || !/^(TimeoutError|AbortError)$/.test(error.name))
        this.nativeGoalUnsupported = true;
    } finally {
      this.fetchingNativeGoal = false;
    }
  }

  private async refreshGoalState(): Promise<void> {
    if (this.disposed || !this.sessionId || this.readingGoalState) return;
    this.readingGoalState = true;
    const sessionID = this.sessionId;
    const revision = this.mapperState.goals.revision;
    try {
      this.goalStatePath ??= resolveOpenCodeGoalStatePath(this.input.projectLocation);
      const path = await this.goalStatePath;
      // A missed WSL lookup must be retried; caching the failure stops the dock forever.
      if (!path) this.goalStatePath = undefined;
      if (!path || this.disposed) return;
      const goal = await readOpenCodeGoalState(this.input.projectLocation, path, sessionID);
      if (
        !this.disposed &&
        this.sessionId === sessionID &&
        this.mapperState.goals.revision === revision
      ) {
        this.emitRuntimeEvents(this.mapperState.goals.map(goal, sessionID));
      }
    } catch (error) {
      this.goalStatePath = undefined;
      console.warn("[opencode] goal state refresh failed:", error);
    } finally {
      this.readingGoalState = false;
    }
  }

  private requireAcquired(): AcquiredOpenCodeServer {
    if (this.disposed || !this.acquired) {
      throw new Error("OpenCodeSession is not active.");
    }
    return this.acquired;
  }

  private requireSessionId(): string {
    if (!this.sessionId) {
      throw new Error("OpenCodeSession.openThread has not completed.");
    }
    return this.sessionId;
  }

  private async syncPermissions(
    acquired: AcquiredOpenCodeServer,
    sessionID: string,
    config: ThreadConfig,
  ): Promise<void> {
    const permissions = this.buildPermissionsInput(config, acquired);
    const key = JSON.stringify(permissions);
    if (key === this.appliedPermissionsKey) return;
    await acquired.client.session.update({ sessionID, permissions });
    this.appliedPermissionsKey = key;
  }

  /**
   * Apply the configured permissions, model/variant, and agent when they differ
   * from the last applied values. V2 applies model switches at the next turn
   * boundary, so this never disturbs an in-flight turn.
   */
  private async syncConfig(
    acquired: AcquiredOpenCodeServer,
    sessionID: string,
    config: ThreadConfig,
  ): Promise<void> {
    await this.syncPermissions(acquired, sessionID, config);
    await this.syncModel(acquired, sessionID, config);
    const agent =
      config.mode === "plan"
        ? "plan"
        : this.selectedAgent === "plan"
          ? "build"
          : (this.selectedAgent ?? "build");
    if (agent !== this.appliedAgent) {
      await acquired.client.session.switchAgent({ sessionID, agent });
      this.appliedAgent = agent;
    }
  }

  private async syncModel(
    acquired: AcquiredOpenCodeServer,
    sessionID: string,
    config: ThreadConfig,
  ): Promise<void> {
    const model = parseOpenCodeModelRef(
      this.profile?.model ?? config.model,
      this.profile ? undefined : config.effort,
    );
    if (!model) return;
    const windowKey = modelCatalogKey(model);
    const key = modelRefKey(model);
    if (key !== this.appliedModelKey) {
      await acquired.client.session.switchModel({ sessionID, model });
      this.appliedModelKey = key;
      // A window announced for a different model is meaningless now. Clearing it
      // stops later samples from stamping the old model's limit; the dock keeps
      // the last reported window until the new one lands.
      if (this.contextWindowModelKey !== windowKey) {
        this.contextWindowModelKey = undefined;
        setOpenCodeContextWindowTokens(this.mapperState, undefined);
      }
    }
    // Display-only: the catalog read never holds the prompt behind it.
    if (this.contextWindowModelKey !== windowKey) void this.applyContextWindow(config);
  }

  /**
   * Resolve the session model's context window from the V2 catalog and publish
   * it, falling back to the thread's configured context size when the catalog
   * has no answer. Display-only: a failure never fails a turn, and a superseded
   * lookup is dropped so a late reply cannot describe a model the session has
   * already left.
   */
  private async applyContextWindow(config: ThreadConfig): Promise<void> {
    const model = parseOpenCodeModelRef(
      this.profile?.model ?? config.model,
      this.profile ? undefined : config.effort,
    );
    if (!this.isGui || !model) return;
    const acquired = this.acquired;
    if (!acquired) return;
    const windowKey = modelCatalogKey(model);
    const generation = ++this.contextWindowGeneration;
    let catalogTokens: number | undefined;
    try {
      catalogTokens = await readOpenCodeContextWindowTokens(
        acquired.client,
        this.directory,
        windowKey,
        AbortSignal.timeout(OPENCODE_CONTEXT_WINDOW_TIMEOUT_MS),
      );
    } catch (error) {
      if (!this.disposed) console.warn("[opencode] context window lookup failed:", error);
    }
    if (
      this.disposed ||
      this.acquired !== acquired ||
      generation !== this.contextWindowGeneration
    ) {
      return;
    }
    // Only a catalog value describes the model; the configured size is the
    // thread's own intent, used when the catalog cannot answer for it.
    if (catalogTokens !== undefined) this.contextWindowModelKey = windowKey;
    this.emitRuntimeEvents(
      setOpenCodeContextWindowTokens(
        this.mapperState,
        catalogTokens ?? parseContextWindowTokens(config.contextSize ?? ""),
      ),
    );
  }

  private sessionRefUpdate(): { sessionRef: SessionRef } | Record<string, never> {
    return this.sessionId ? { sessionRef: createKnownSessionRef(this.sessionId) } : {};
  }

  /** Resolve the pending server requests of one session, or of all of them. */
  private cancelPendingRequests(sessionID?: string): void {
    for (const [requestId, request] of this.pendingRequests) {
      if (sessionID !== undefined && request.sessionID !== sessionID) continue;
      this.cancelledRequestIds.add(requestId);
      this.emitRuntimeEvents([
        {
          type: "request.resolved",
          threadId: this.threadId,
          requestId: String(requestId),
          outcome: "cancelled",
        },
      ]);
      this.pendingRequests.delete(requestId);
    }
  }

  private pendingRequestStatus(): { status: ThreadStatus; attention: ThreadAttention } | undefined {
    let hasForm = false;
    for (const pending of this.pendingRequests.values()) {
      if (pending.kind === "permission") {
        return { status: "needs_approval", attention: "needs_approval" };
      }
      hasForm = true;
    }
    return hasForm ? { status: "needs_reply", attention: "needs_reply" } : undefined;
  }

  private emitPendingRequestUpdate(): void {
    const pending = this.pendingRequestStatus();
    if (!pending) return;
    this.emitUpdate({ ...pending, ...this.sessionRefUpdate() });
  }

  private emitUpdateAfterRequestResolution(): void {
    const pending = this.pendingRequestStatus();
    this.emitUpdate({
      ...(pending ?? { status: "working", attention: "working" }),
      ...this.sessionRefUpdate(),
    });
  }

  private startEventStream(): void {
    const acquired = this.requireAcquired();
    this.unsubscribeEvents = subscribeOpenCodeServerEvents({
      client: acquired.client,
      subscription: {
        sessionId: () => this.sessionId,
        acceptsEvent: (event) =>
          this.subagents.accepts(event) || this.backgroundTasks.accepts(event),
        onEvent: (event) => {
          // Server timestamps come from the `opencode serve` clock, which can
          // lag the supervisor clock (notably WSL clock skew). Allow tolerance
          // so legitimate live events — including `permission.asked` — are
          // never dropped as pre-recovery replays.
          if (
            !this.disposed &&
            (!("created" in event) ||
              typeof event.created !== "number" ||
              event.created + OPENCODE_EVENT_CLOCK_TOLERANCE_MS > this.recoveredBefore)
          )
            this.handleSseEvent(event);
        },
        onReconnect: () => this.reconcileStream(),
      },
    });
  }

  private async reconcileStream(): Promise<void> {
    if (this.disposed || !this.sessionId) return;
    const acquired = this.requireAcquired();
    const sessionIDs = [this.sessionId];
    let recoveredBefore = Date.now();
    for (const sessionID of sessionIDs) {
      const snapshot = await readOpenCodeRecovery(acquired.client, sessionID);
      if (this.disposed || acquired !== this.acquired) return;
      this.recordSnapshotJobLabels(snapshot.messages);
      for (const event of openCodeSnapshotEvents(sessionID, snapshot.messages))
        this.handleSseEvent(event);
      // A child the server no longer runs has ended the run its launch row tracks.
      if (sessionID !== this.sessionId)
        this.emitRuntimeEvents(
          this.subagents.reconcile(sessionID, {
            active: snapshot.active,
            outcome: snapshot.outcome,
            error:
              snapshot.outcome === "failed"
                ? readOpenCodeSessionFailure(snapshot.messages)
                : undefined,
          }),
        );
      const pending = new Set<string>();
      for (const permission of snapshot.permissions) {
        const id = openCodePermissionRequestId(permission.id);
        pending.add(id);
        if (!this.pendingRequests.has(id))
          this.handleSseEvent({ type: "permission.asked", data: permission } as V2Event);
      }
      for (const form of snapshot.forms) {
        const id = openCodeFormRequestId(form.id);
        pending.add(id);
        if (!this.pendingRequests.has(id))
          this.handleSseEvent({ type: "form.created", data: { form } } as V2Event);
      }
      for (const [id, request] of this.pendingRequests) {
        if (request.sessionID !== sessionID || pending.has(String(id))) continue;
        this.pendingRequests.delete(id);
        this.emitRuntimeEvents([
          {
            type: "request.resolved",
            threadId: this.threadId,
            requestId: String(id),
            outcome: "cancelled",
          },
        ]);
      }
      if (sessionID === this.sessionId && snapshot.active && !this.mapperState.turnActive) {
        this.handleSseEvent({ type: "session.execution.started", data: { sessionID } } as V2Event);
      }
      if (sessionID === this.sessionId && !snapshot.active) {
        this.emitRuntimeEvents(
          settleOpenCodeTurnIfActive(
            this.mapperState,
            snapshot.outcome === "failed"
              ? "failed"
              : snapshot.outcome === "interrupted"
                ? "interrupted"
                : "completed",
          ),
        );
      }
      recoveredBefore = Math.min(recoveredBefore, snapshot.since);
      for (const childID of this.subagents.sessionIds())
        if (!sessionIDs.includes(childID)) sessionIDs.push(childID);
      if (sessionID === this.sessionId)
        this.emitUpdate({
          ...(this.pendingRequestStatus() ??
            (snapshot.active
              ? { status: "working", attention: "working" }
              : { status: "idle", attention: "none" })),
          ...this.sessionRefUpdate(),
        });
    }
    await this.backgroundTasks.sync();
    // Keep pending optimistic user-message ids across reconnects: the server's
    // `session.inbox.enqueued` echo can arrive after recovery, and clearing
    // here would mint a duplicate user row for the same prompt.
    this.recoveredBefore = recoveredBefore;
    // Goal changes published while the stream was down were missed; a failed
    // probe on the dead stream must not latch support off for this one.
    this.nativeGoalUnsupported = false;
    void this.fetchNativeGoal();
  }

  private startServerExitRecovery(): void {
    const acquired = this.requireAcquired();
    this.unsubscribeServerExit = acquired.onServerExit?.(() => {
      if (this.disposed || this.acquired !== acquired) return;
      this.emitRuntimeEvents([
        ...this.backgroundTasks.reset(),
        ...this.subagents.close(),
        ...closeOpenCodeItems(this.mapperState),
      ]);
      this.cancelPendingRequests();
      this.appliedPermissionsKey = undefined;
      this.appliedModelKey = undefined;
      this.appliedAgent = undefined;
      this.emitUpdate({ status: "idle", attention: "none", ...this.sessionRefUpdate() });
      void this.reacquireOpenCodeServer().catch((cause) => {
        if (this.disposed) return;
        const message = classifyOpenCodeError({ cause, operation: "restart opencode serve" });
        this.emitRuntimeEvents([{ type: "error", threadId: this.threadId, message }]);
        this.listener?.onError(message);
      });
    });
  }

  private reacquireOpenCodeServer(): Promise<void> {
    if (this.reacquirePromise) return this.reacquirePromise;
    let tracked: Promise<void>;
    tracked = this.replaceOpenCodeServer().finally(() => {
      if (this.reacquirePromise === tracked) this.reacquirePromise = undefined;
    });
    this.reacquirePromise = tracked;
    return tracked;
  }

  private async replaceOpenCodeServer(): Promise<void> {
    const previous = this.acquired;
    this.retireSlashCommands?.();
    this.retireSlashCommands = undefined;
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = undefined;
    this.unsubscribeServerExit?.();
    this.unsubscribeServerExit = undefined;
    this.unsubscribeDirectoryMcp?.();
    this.unsubscribeDirectoryMcp = undefined;
    this.emitRuntimeEvents(this.backgroundTasks.reset());
    this.acquired = undefined;
    // A fresh server handle has no in-memory session state: force the next
    // turn to re-apply the permission policy, model, and agent instead of
    // skipping them as unchanged.
    this.appliedPermissionsKey = undefined;
    this.appliedModelKey = undefined;
    this.appliedAgent = undefined;
    this.contextWindowModelKey = undefined;
    setOpenCodeContextWindowTokens(this.mapperState, undefined);
    await previous?.dispose().catch((error) => {
      console.warn("[opencode] failed to dispose previous session:", error);
    });
    if (this.disposed) return;

    const acquired = await acquireOpenCodeServer(await this.buildAcquireInput());
    if (this.disposed) {
      await acquired.dispose({ closeServerIfIdle: true });
      return;
    }
    this.acquired = acquired;
    this.startDirectoryMcpSync();
    if (this.isGui) {
      this.refreshSlashCommands(
        acquired,
        awaitOpenCodeActivation(acquired.client, { location: { directory: this.directory } }),
      );
      this.startEventStream();
      this.startServerExitRecovery();
      // Fresh hubs skip onReconnect on first connect; recover before the next prompt.
      if (this.sessionId) {
        await waitForOpenCodeServerEvents(acquired.client);
        if (this.disposed || this.acquired !== acquired) return;
        await this.reconcileStream();
      }
    }
  }

  /**
   * Assemble a provider-neutral acquisition for this session. The shared
   * server owns the directory-scoped client and MCP state. A profile's config/
   * DB environment is resolved for this execution runtime so native and WSL
   * projects never share a leaked path.
   */
  private async buildAcquireInput() {
    const { mcpServers } = this;
    const resumeSessionId = this.sessionId ?? this.input.sessionRef?.providerSessionId;
    const profile = this.profile
      ? {
          key: this.profile.key,
          env: await this.profile.env(this.input.projectLocation),
        }
      : undefined;
    return {
      projectLocation: this.input.projectLocation,
      ...(resumeSessionId ? { resumeSessionId } : {}),
      ...(mcpServers !== undefined ? { mcpServers } : {}),
      ...(profile ? { profile } : {}),
    };
  }

  /**
   * Apply a new per-thread MCP set to this directory instance without replacing
   * the acquisition or the SSE stream. No-op before `openThread` — the launch
   * path already uses the latest set.
   */
  async updateMcpServers(mcpServers: readonly ResolvedMcpServer[]): Promise<void> {
    this.mcpServers = mcpServers;
    if (this.disposed || !this.acquired) return;
    try {
      await this.acquired.updateMcpServers(mcpServers);
    } catch (cause) {
      if (!isOpenCodeConnectionLoss(cause)) throw cause;
      await this.reacquireOpenCodeServer();
    }
  }

  private classifyError(cause: unknown, operation: string): string {
    const message = classifyOpenCodeError({
      cause,
      operation,
      serverUrl: this.acquired?.baseUrl,
    });
    const output = this.acquired?.handle.formatOutput().trim();
    return output ? `${message}\n${output}` : message;
  }

  private handleSseEvent(event: V2Event): void {
    const state = this.mapperState;
    const sessionID = readOpenCodeEventSessionID(event);
    if (!sessionID) return;

    if (event.type === "experimental.job.updated") {
      const data = readOpenCodeRecord(event.data);
      this.emitRuntimeEvents(this.backgroundTasks.observe(data?.info, event.location?.directory));
      return;
    }

    const resolvedRequestId =
      event.type === "permission.replied"
        ? openCodePermissionRequestId(event.data.requestID)
        : event.type === "form.replied" || event.type === "form.cancelled"
          ? openCodeFormRequestId(event.data.id)
          : undefined;
    if (resolvedRequestId && this.cancelledRequestIds.delete(resolvedRequestId)) return;
    if (sessionID !== state.sessionID) {
      this.emitRuntimeEvents(this.subagents.map(event));
      this.recordToolJobLabel(sessionID, event);
      this.handleRequestLifecycleEvent(event);
      return;
    }

    // Rows first: the status handler's defensive turn settle must observe the
    // mapper's own lifecycle output, not race it.
    this.emitRuntimeEvents(this.subagents.map(event));
    this.recordToolJobLabel(sessionID, event);

    this.handleRequestLifecycleEvent(event);
    this.handleThreadStatusEvent(event);
  }

  private recordSnapshotJobLabels(messages: readonly SessionMessageInfo[]): void {
    for (const message of messages) {
      if (message.type !== "assistant") continue;
      for (const part of message.content) {
        if (
          part.type !== "tool" ||
          part.name.trim().toLowerCase() !== "execute" ||
          part.state.status === "streaming"
        ) {
          continue;
        }
        const metadata = part.state.metadata as { jobID?: unknown } | undefined;
        const jobID = typeof metadata?.jobID === "string" ? metadata.jobID : "";
        if (!jobID) continue;
        const code = readOpenCodeRecord(part.state.input)?.code;
        if (typeof code === "string") {
          this.emitRuntimeEvents(this.backgroundTasks.recordJobLabel(jobID, code));
        }
      }
    }
  }

  private recordToolJobLabel(sessionID: string, event: V2Event): void {
    if (event.type !== "session.tool.progress" && event.type !== "session.tool.success") return;
    const metadata = event.data.metadata as { jobID?: unknown } | undefined;
    const jobID = typeof metadata?.jobID === "string" ? metadata.jobID : "";
    if (!jobID) return;
    const tool =
      sessionID === this.mapperState.sessionID
        ? this.mapperState.messages.get(event.data.assistantMessageID)?.tools.get(event.data.id)
        : this.subagents.lookupTool(sessionID, event.data.assistantMessageID, event.data.id);
    if (!tool || tool.name.trim().toLowerCase() !== "execute") return;
    const code = tool.input?.code;
    if (typeof code !== "string") return;
    this.emitRuntimeEvents(this.backgroundTasks.recordJobLabel(jobID, code));
  }

  /** Track open server requests so `resolveServerRequest` can route replies. */
  private handleRequestLifecycleEvent(event: V2Event): void {
    switch (event.type) {
      case "permission.asked": {
        const requestId = openCodePermissionRequestId(event.data.id) as ThreadServerRequestId;
        this.pendingRequests.set(requestId, {
          kind: "permission",
          requestID: event.data.id,
          sessionID: event.data.sessionID,
        });
        this.emitPendingRequestUpdate();
        return;
      }
      case "permission.replied": {
        const requestId = openCodePermissionRequestId(
          event.data.requestID,
        ) as ThreadServerRequestId;
        if (this.pendingRequests.delete(requestId)) this.emitUpdateAfterRequestResolution();
        return;
      }
      case "form.created": {
        const form = event.data.form;
        const requestId = openCodeFormRequestId(form.id) as ThreadServerRequestId;
        this.pendingRequests.set(requestId, {
          kind: "form",
          formID: form.id,
          sessionID: form.sessionID,
        });
        this.emitPendingRequestUpdate();
        return;
      }
      case "form.replied":
      case "form.cancelled": {
        const requestId = openCodeFormRequestId(event.data.id) as ThreadServerRequestId;
        if (this.pendingRequests.delete(requestId)) this.emitUpdateAfterRequestResolution();
        return;
      }
      default:
        return;
    }
  }

  /** Thread status is session-level chrome, kept out of the mapper. */
  private handleThreadStatusEvent(event: V2Event): void {
    switch (event.type) {
      case "session.execution.started":
        this.emitUpdate({ status: "working", attention: "working" });
        return;
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted":
      case "session.idle": {
        // `session.idle` is also the safety net for a turn whose terminal
        // execution event was dropped by the beta stream.
        const settled = settleOpenCodeTurnIfActive(this.mapperState, "completed");
        if (settled.length > 0) this.emitRuntimeEvents(settled);
        // An interrupted parent takes its background agents with it (Stop
        // interrupts them too). A failed parent leaves them running, so their
        // rows keep tracking the runs and only the parent's own requests close.
        if (event.type === "session.execution.interrupted") {
          this.emitRuntimeEvents(this.subagents.close());
          this.cancelPendingRequests();
        } else if (event.type === "session.execution.failed") {
          this.cancelPendingRequests(this.sessionId);
        }
        this.emitUpdate({
          ...(this.pendingRequestStatus() ?? { status: "idle", attention: "none" }),
          ...this.sessionRefUpdate(),
        });
        return;
      }
      case "session.status": {
        // Retrying keeps the turn working; session.retry.scheduled emits a
        // non-fatal warning, while step/execution failures own error rows.
        const next: { status: ThreadStatus; attention: ThreadAttention } =
          event.data.status.type === "idle"
            ? { status: "idle", attention: "none" }
            : { status: "working", attention: "working" };
        this.emitUpdate({ ...(this.pendingRequestStatus() ?? next), ...this.sessionRefUpdate() });
        return;
      }
      default:
        return;
    }
  }

  private emitUpdate(update: StructuredSessionUpdate): void {
    this.currentStatus = update.status;
    this.currentAttention = update.attention;
    this.listener?.onUpdate(update);
  }

  private emitRuntimeEvents(events: RuntimeEvent[]): void {
    if (events.length === 0) return;
    for (const event of events) {
      if (
        (event.type === "item.started" ||
          event.type === "item.updated" ||
          event.type === "item.completed") &&
        event.itemId.startsWith("opencode-goal-")
      ) {
        const payload = event.payload as GoalItemPayload | undefined;
        if (payload)
          for (const waiter of this.goalControlWaiters)
            if (waiter.matches(payload)) waiter.resolve();
      }
    }
    if (!this.listener?.onRuntimeEvent) {
      this.bufferedRuntimeEvents.push(...events);
      return;
    }
    for (const ev of events) this.listener.onRuntimeEvent(ev);
  }
}
