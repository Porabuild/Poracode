import { threadCrewBinding } from "@/shared/crew";
import { normalizeProviderRuntimeSelection } from "@/shared/providerRuntimeSelection";
import { parseTuiModel, tuiGuiChoices, tuiGuiStatus, tuiModelKey } from "./modelRuntime";
import type { Thread } from "@/shared/contracts";
import type { RemoteProject } from "@/shared/remote";
import { gitBranchListResultSchema, gitStatusResultSchema } from "@/shared/contracts/gitResults";
import { resolveProjectLocation } from "@/shared/worktree";
import { hostSupportsThreadLaunchMetadata } from "@/shared/remote/protocol/threadLaunchMetadata";
import { sideChatLaunchInput } from "@/shared/sideChatLaunchInput";
import { stripAnsiPreservingLayout } from "@/shared/ansi";
import { assistantDisplayText } from "@/shared/assistantMessageText";
import { historyMessagePage } from "../history";
import { parseSubSessionId, sessionId, threadId } from "../ids";
import { guiModelReasoning, guiModels, record, supportsGui } from "./helpers";
import type { RouterContext } from "./context";

/** Plugin-facing API surface returned to the TUI plugin entry point. */
export function createFacade(ctx: RouterContext) {
  const {
    input,
    sessions,
    threadCache,
    inboxEntry,
    seedInbox,
    resolveProject,
    persistLastModel,
    agentStatuses,
    hasGuiAuthentication,
    toSession,
    listThreadItems,
    isGuiThread,
    guiThreads,
    statusListNow,
    visibleThread,
    threadListPage,
    listThreads,
    cachedThreadById,
  } = ctx;
  let draftApproval:
    | { providerID: string; runtimeVariant: string | undefined; policy: string }
    | undefined;
  let draftWorktree: { projectId: string; startPoint: string } | undefined;
  const optionsFor = async (
    providerID: string | undefined,
    model?: string,
    runtimeVariant?: string,
  ) => {
    const source = (await agentStatuses()).find((value) => value.kind === providerID);
    const status = source && tuiGuiStatus(source, runtimeVariant);
    const caps = status?.capabilities.presentationCapabilities?.gui ?? status?.capabilities;
    const fastModels = caps?.fastModels ?? status?.capabilities.fastModels ?? [];
    const thinkingModels = caps?.thinkingModels ?? status?.capabilities.thinkingModels ?? [];
    const workflowModels = caps?.workflowModels ?? status?.capabilities.workflowModels ?? [];
    return {
      approvalPolicies: (caps?.approvalPolicies ??
        status?.capabilities.approvalPolicies ??
        []) as readonly { id: string; label: string }[],
      sandboxModes: (caps?.sandboxModes ?? status?.capabilities.sandboxModes ?? []) as readonly {
        id: string;
        label: string;
      }[],
      fast: {
        offered: model !== undefined && fastModels.includes(model),
        disabledReason: caps?.fastDisabledReason ?? status?.capabilities.fastDisabledReason,
      },
      thinking: { offered: model !== undefined && thinkingModels.includes(model) },
      workflows: {
        offered: model !== undefined && workflowModels.includes(model),
        label: caps?.workflowLabel ?? status?.capabilities.workflowLabel ?? "Workflows",
      },
      contextSizes: (caps?.contextSizes ?? status?.capabilities.contextSizes ?? []) as readonly {
        id: string;
        label: string;
      }[],
      defaults: {
        approvalPolicy: caps?.defaultApprovalPolicy ?? status?.capabilities.defaultApprovalPolicy,
        sandboxMode: caps?.defaultSandboxMode ?? status?.capabilities.defaultSandboxMode,
      },
    };
  };

  const sessionOptions = async (session: string, remoteThread?: Thread | null) => {
    const current = sessions.get(session);
    const remote =
      remoteThread === undefined
        ? (await listThreads()).find((value) => value.id === threadId(session))
        : (remoteThread ?? undefined);
    return optionsFor(
      current?.providerID ?? remote?.agentKind ?? ctx.activeProviderID,
      current?.model ?? remote?.config.model,
      current?.runtimeVariant ??
        (remote ? normalizeProviderRuntimeSelection(remote).config.runtimeVariant : undefined),
    );
  };

  function approvalState(offered: Awaited<ReturnType<typeof optionsFor>>, preferred?: string) {
    const options = offered.approvalPolicies;
    const option =
      options.find((entry) => entry.id === preferred) ??
      options.find((entry) => entry.id === offered.defaults.approvalPolicy) ??
      options[0];
    return option && { current: option.id, label: option.label, options };
  }

  const draftProjectInfo = (project: RemoteProject) => ({
    id: project.id,
    name: project.name,
    directory: ctx.directoryOf(project.location),
    defaultBranch: project.worktreeBaseBranch,
  });

  const setSessionOptions: RouterContext["setSessionOptions"] = async (session, choice) => {
    let current = sessions.get(session);
    // A thread opened from the session list was never prompted in this run,
    // so it has no record; look the remote thread up once (as composerState
    // does) and seed a record so option mutations have somewhere to land.
    const remote = current
      ? undefined
      : (await listThreads()).find((value) => value.id === threadId(session));
    const offered = current
      ? await sessionOptions(session)
      : await sessionOptions(session, remote ?? null);
    if (
      choice.approvalPolicy &&
      offered.approvalPolicies.length > 0 &&
      !offered.approvalPolicies.some((option) => option.id === choice.approvalPolicy)
    )
      return { error: `Unknown approval policy: ${choice.approvalPolicy}`, status: 400 };
    if (
      choice.sandboxMode &&
      offered.sandboxModes.length > 0 &&
      !offered.sandboxModes.some((option) => option.id === choice.sandboxMode)
    )
      return { error: `Unknown sandbox mode: ${choice.sandboxMode}`, status: 400 };
    if (choice.fast !== undefined && !offered.fast.offered)
      return { error: "Fast mode is not offered for this session's model", status: 400 };
    if (choice.thinking !== undefined && !offered.thinking.offered)
      return {
        error: "Thinking mode is not offered for this session's model",
        status: 400,
      };
    if (choice.workflows !== undefined && !offered.workflows.offered)
      return {
        error: `${offered.workflows.label} is not offered for this session's model`,
        status: 400,
      };
    if (
      choice.contextSize &&
      offered.contextSizes.length > 0 &&
      !offered.contextSizes.some((option) => option.id === choice.contextSize)
    )
      return { error: `Unknown context size: ${choice.contextSize}`, status: 400 };
    if (!current) {
      if (!remote) return { error: "Unknown session", status: 404 };
      current = {
        threadId: threadId(session),
        projectId: remote.projectId,
        providerID: remote.agentKind,
        model: remote.config.model,
        runtimeVariant: normalizeProviderRuntimeSelection(remote).config.runtimeVariant,
        remoteStarted: true,
      };
      sessions.set(session, current);
    }
    const updated = {
      ...current,
      ...(choice.approvalPolicy ? { approvalPolicy: choice.approvalPolicy } : {}),
      ...(choice.sandboxMode ? { sandboxMode: choice.sandboxMode } : {}),
      ...(choice.fast !== undefined ? { fast: choice.fast } : {}),
      ...(choice.thinking !== undefined ? { thinking: choice.thinking } : {}),
      ...(choice.workflows !== undefined ? { workflows: choice.workflows } : {}),
      ...(choice.contextSize ? { contextSize: choice.contextSize } : {}),
    };
    sessions.set(session, updated);
    await persistLastModel({
      ...(updated.providerID ? { provider: updated.providerID } : {}),
      ...(updated.model ? { model: updated.model } : {}),
      runtimeVariant: updated.runtimeVariant,
      ...(updated.effort ? { effort: updated.effort } : {}),
      ...(updated.fast !== undefined ? { fast: updated.fast } : {}),
      ...(updated.thinking !== undefined ? { thinking: updated.thinking } : {}),
      ...(updated.contextSize ? { contextSize: updated.contextSize } : {}),
      ...(choice.approvalPolicy ? { approvalPolicy: choice.approvalPolicy } : {}),
      ...(choice.sandboxMode ? { sandboxMode: choice.sandboxMode } : {}),
    });
    return { ok: true as const };
  };

  // Composer metadata chips — the desktop composer control state for one
  // session. Each key appears only when the provider offers it; the current
  // choice is the session record's value, then the remote thread's config,
  // then the offered default.
  const composerState = async (session: string) => {
    const current = sessions.get(session);
    const remote = (await listThreads()).find((value) => value.id === threadId(session));
    const remoteConfig = record(remote?.config);
    const remoteBool = (key: string) =>
      typeof remoteConfig[key] === "boolean" ? (remoteConfig[key] as boolean) : undefined;
    const remoteString = (key: string) =>
      typeof remoteConfig[key] === "string" ? (remoteConfig[key] as string) : undefined;
    const offered = await sessionOptions(session, remote ?? null);
    const state: {
      approval?: {
        current: string;
        label: string;
        options: readonly { id: string; label: string }[];
      };
      fast?: { on: boolean; disabledReason?: string };
      thinking?: { on: boolean };
      workflows?: { on: boolean; label: string };
      context?: {
        current?: string;
        label?: string;
        options: readonly { id: string; label: string }[];
      };
    } = {};
    const approval = approvalState(
      offered,
      current?.approvalPolicy ?? remoteString("approvalPolicy"),
    );
    if (approval) state.approval = approval;
    if (offered.fast.offered) {
      state.fast = {
        on: current?.fast ?? remoteBool("fast") ?? false,
        ...(offered.fast.disabledReason ? { disabledReason: offered.fast.disabledReason } : {}),
      };
    }
    if (offered.thinking.offered)
      state.thinking = { on: current?.thinking ?? remoteBool("thinking") ?? false };
    if (offered.workflows.offered)
      state.workflows = {
        on: current?.workflows ?? remoteBool("workflows") ?? false,
        label: offered.workflows.label,
      };
    if (offered.contextSizes.length > 0) {
      const contextSize = current?.contextSize ?? remoteString("contextSize") ?? undefined;
      const option = offered.contextSizes.find((entry) => entry.id === contextSize);
      state.context = {
        ...(contextSize ? { current: contextSize } : {}),
        ...(option ? { label: option.label } : {}),
        options: offered.contextSizes,
      };
    }
    return state;
  };

  // The thread checkout's git totals for the composer changes chip; undefined
  // when the thread is not in a repo or the host cannot answer.
  const gitChanges = async (session: string) => {
    try {
      // worktreePath is immutable per thread, so the cached lookup (kept
      // current by listThreads/refreshChangedThreads, paging only on a cold
      // miss) avoids a host page on every poll.
      const remote = await cachedThreadById(threadId(session));
      if (!remote) return undefined;
      const currentProject = await resolveProject();
      const status = gitStatusResultSchema.parse(
        await input.client.callRemoteProcedure("getGitStatus", {
          projectLocation: resolveProjectLocation(currentProject.location, remote.worktreePath),
        }),
      );
      if (!status.isRepo) return undefined;
      const worktree = remote.worktreePath?.split(/[\\/]/u).filter(Boolean).at(-1);
      return {
        insertions: status.totalInsertions,
        deletions: status.totalDeletions,
        ...(worktree ? { worktree } : {}),
      };
    } catch {
      return undefined;
    }
  };

  // exportSession assembles a full transcript through the existing history
  // projection — every bounded page — in the SessionTransferData shape the
  // generated client expects.
  const exportSession = async (session: string, remoteThread?: Thread) => {
    const thread =
      remoteThread ?? (await guiThreads()).find((value) => value.id === threadId(session));
    if (!thread) throw new Error(`Unknown session: ${session}`);
    await input.setThreadInterests([thread.id]);
    const messages = [];
    let cursor: string | undefined;
    while (true) {
      const page = await historyMessagePage(thread, 100, cursor, async (beforePosition, pageSize) =>
        input.client.threadRuntimeItemsPage({
          threadId: thread.id,
          ...(beforePosition !== undefined ? { beforePosition } : {}),
          limit: pageSize,
          targetTimelineEntryCount: 100,
        }),
      );
      messages.push(...page.data);
      if (page.cursor.next === null) break;
      cursor = page.cursor.next;
    }
    const currentProject = await resolveProject();
    return { info: toSession(thread, currentProject), messages };
  };

  // offeredProviders lists installed GUI providers with their first enabled
  // model so the plugin's switch command can create a bound session.
  const offeredProviders = async () =>
    (await agentStatuses())
      .filter(supportsGui)
      .filter(hasGuiAuthentication)
      .flatMap(tuiGuiChoices)
      .map(({ status, runtimeVariant }) => {
        const model = guiModels(status)[0]?.id;
        return {
          id: status.kind,
          label: runtimeVariant
            ? `${status.label} · ${runtimeVariant.toUpperCase()}`
            : status.label,
          model: model ? tuiModelKey(model, runtimeVariant) : undefined,
        };
      });

  // threadFlags reads the cached thread metadata (star/done) for the plugin's
  // toggle commands; a cache miss refreshes through the thread list once.
  const threadFlags = async (session: string) => {
    const rawId = threadId(session);
    let thread = threadCache.get(rawId);
    if (!thread) thread = (await listThreads()).find((value) => value.id === rawId);
    if (!thread) return undefined;
    return { starred: Boolean(thread.starred), done: Boolean(thread.done) };
  };
  const setStarred = async (session: string, starred: boolean) => {
    await input.client.sendThreadCommand({
      kind: "set-starred",
      threadId: threadId(session),
      starred,
    });
    await listThreads();
    return threadFlags(session);
  };
  const setDone = async (session: string, done: boolean) => {
    await input.client.sendThreadCommand({
      kind: "set-done",
      threadId: threadId(session),
      done,
    });
    await listThreads();
    return threadFlags(session);
  };

  // A paused follow-up queue means a desktop user is editing an item;
  // resumeThreadFollowUps unpauses it. Report whether anything resumed.
  const resumeQueue = async (session: string) => {
    const rawId = threadId(session);
    await seedInbox(rawId);
    const entry = inboxEntry(rawId);
    if (!entry.paused) return { resumed: false as const };
    await input.client.callRemoteProcedure("resumeThreadFollowUps", { threadId: rawId });
    entry.paused = false;
    return { resumed: true as const };
  };

  // Side chat — a hidden GUI child thread that inherits the source thread's
  // project/provider/config, painted with the question only; the transcript
  // rides privately in clientContext.conversationSnapshot.
  const startSideChat = async (sessionID: string, question: string) => {
    const remoteThread = await visibleThread(threadId(sessionID));
    if (!remoteThread) throw new Error("Session not found");
    const currentProject = await resolveProject();
    const tail = (text: string) => {
      const plain = stripAnsiPreservingLayout(text);
      return plain.length > 6000 ? `[output truncated]\n${plain.slice(-6000)}` : plain;
    };
    const rows: string[] = [];
    for (const item of await listThreadItems(remoteThread.id)) {
      if (item.parentItemId) continue; // top-level only
      if (item.type === "user_message") {
        const text = String(record(item.payload).text ?? record(item.payload).prompt ?? "");
        if (text.trim()) rows.push(`User: ${tail(text)}`);
      } else if (item.type === "assistant_message") {
        const text = assistantDisplayText(item) ?? String(record(item.payload).text ?? "");
        if (text.trim()) rows.push(`Assistant: ${tail(text)}`);
      }
    }
    const transcript = rows.join("\n\n");
    const launched = sideChatLaunchInput(
      question,
      [{ kind: "text", content: question }],
      transcript || undefined,
    );
    const host =
      typeof input.client.describeHost === "function"
        ? await input.client.describeHost().catch(() => ({}))
        : {};
    const supportsMetadata = hostSupportsThreadLaunchMetadata(
      record(record(host).capabilities).threadLaunchMetadata as
        | { readonly versions: readonly number[] }
        | undefined,
    );
    const childId = crypto.randomUUID();
    const selection = normalizeProviderRuntimeSelection(remoteThread);
    const crew = threadCrewBinding(selection.config);
    await input.client.startNewThread({
      threadId: childId,
      projectId: currentProject.id,
      agentKind: selection.agentKind,
      config: crew ? { ...selection.config, crew } : selection.config,
      prompt: launched.prompt,
      segments: launched.segments,
      presentationMode: "gui",
      title: `Side chat · ${question.slice(0, 40)}`,
      ...(remoteThread.worktreePath ? { worktreePath: remoteThread.worktreePath } : {}),
      ...(remoteThread.worktreeBranch ? { worktreeBranch: remoteThread.worktreeBranch } : {}),
      ...(launched.clientContext ? { clientContext: launched.clientContext } : {}),
      ...(supportsMetadata ? { parentThreadId: remoteThread.id } : {}),
    });
    return sessionId(childId);
  };
  // Installed GUI providers that aren't authenticated — the login hint's
  // candidates. agentStatuses already honors the Windows/WSL selection.
  // Bridged for route modules under router/routes/.
  ctx.sessionOptions = sessionOptions;
  ctx.setSessionOptions = setSessionOptions;
  ctx.exportSession = exportSession;

  const loginCandidates = async () =>
    (await agentStatuses())
      .filter((status) => supportsGui(status) && !hasGuiAuthentication(status))
      .map((status) => ({
        kind: status.kind,
        label: record(status).label ?? status.kind,
        ...(typeof record(status).wslDistro === "string"
          ? { wslDistro: String(record(status).wslDistro) }
          : {}),
      }));
  // Provider usage & limits — the host polls providers on their own cadence;
  // an unsupported host or a failed collect surfaces as undefined.
  const providerUsage = async () => {
    try {
      return await input.client.providerUsage?.();
    } catch {
      return undefined;
    }
  };
  // this project's archived GUI threads — pages through the host list the
  // same way the session list does (archived threads age off the first page).
  const archivedThreads = async () => {
    const currentProject = await resolveProject();
    const statusList = await statusListNow();
    const output: Thread[] = [];
    let continuation: { cursor: string; after: unknown } | undefined;
    for (let page = 0; page < 10; page += 1) {
      const result = await threadListPage(continuation);
      for (const thread of result.threads)
        if (
          isGuiThread(thread, statusList) &&
          thread.projectId === currentProject.id &&
          thread.archived
        )
          output.push(thread);
      continuation = result.next;
      if (!continuation) break;
    }
    return output;
  };
  // Provider session actions — the host exposes per-thread actions a client
  // can invoke (listThreadSessionActions / invokeThreadSessionAction). An
  // unsupported host or error surfaces as an empty list / thrown error.
  const sessionActions = async (sessionID: string) => {
    if (parseSubSessionId(sessionID)) return [];
    const result = await input.client
      .callRemoteProcedure("listThreadSessionActions", { threadId: threadId(sessionID) })
      .catch(() => null);
    const actions = record(result).actions;
    if (!Array.isArray(actions)) return [];
    return actions
      .map((value) => record(value))
      .filter((entry) => typeof entry.id === "string")
      .map((entry) => ({ id: String(entry.id) }));
  };
  const invokeSessionAction = async (sessionID: string, actionId: string) => {
    if (parseSubSessionId(sessionID)) throw new Error("Subagent transcripts are read-only.");
    return input.client.callRemoteProcedure("invokeThreadSessionAction", {
      threadId: threadId(sessionID),
      actionId,
      payload: {},
    });
  };
  return {
    sessionOptions,
    setSessionOptions,
    composerState,
    async draftProjects() {
      return [...(await ctx.projectInventory()).values()].map(draftProjectInfo);
    },
    async draftProject(directory: string) {
      return draftProjectInfo(await ctx.projectForDirectory(directory));
    },
    async newsLineSettings() {
      const { newsLineEnabled, newsLineActivity, usage } = await input.client.settings();
      return {
        enabled: newsLineEnabled !== false,
        activity: newsLineActivity !== false,
        disabledProviders: usage?.disabledProviders ?? [],
      };
    },
    async draftBranches(projectId: string) {
      const project = await ctx.projectById(projectId);
      if (!project) return;
      const result = await input.client.callRemoteProcedure("gitListBranches", {
        projectLocation: project.location,
        includeRemote: true,
      });
      return gitBranchListResultSchema.safeParse(result).data;
    },
    setDraftWorktree(projectId: string, startPoint?: string) {
      draftWorktree = startPoint ? { projectId, startPoint } : undefined;
    },
    draftWorktreeStartPoint(projectId: string) {
      return draftWorktree?.projectId === projectId ? draftWorktree.startPoint : undefined;
    },
    async modelReasoning(providerID: string, modelID: string) {
      const picked = parseTuiModel(providerID, modelID);
      const source = (await agentStatuses()).find((value) => value.kind === picked.providerID);
      const status = source && tuiGuiStatus(source, picked.runtimeVariant);
      return status && guiModelReasoning(status, picked.model);
    },
    async draftApprovalState(providerID: string, modelID?: string) {
      const picked = parseTuiModel(providerID, modelID ?? "");
      const offered = await optionsFor(picked.providerID, picked.model, picked.runtimeVariant);
      return approvalState(
        offered,
        draftApproval?.providerID === picked.providerID &&
          draftApproval.runtimeVariant === picked.runtimeVariant
          ? draftApproval.policy
          : undefined,
      );
    },
    async setDraftApproval(providerID: string, policy: string, modelID?: string) {
      const picked = parseTuiModel(providerID, modelID ?? "");
      const offered = await optionsFor(picked.providerID, picked.model, picked.runtimeVariant);
      if (offered.approvalPolicies.some((option) => option.id === policy))
        draftApproval = {
          providerID: picked.providerID,
          runtimeVariant: picked.runtimeVariant,
          policy,
        };
    },
    takeDraftApproval(providerID: string, runtimeVariant?: string) {
      const pending = draftApproval;
      draftApproval = undefined;
      return pending?.providerID === providerID && pending.runtimeVariant === runtimeVariant
        ? pending.policy
        : undefined;
    },
    gitChanges,
    exportSession,
    offeredProviders,
    threadFlags,
    setStarred,
    setDone,
    resumeQueue,
    startSideChat,
    loginCandidates,
    providerUsage,
    archivedThreads,
    sessionActions,
    invokeSessionAction,
  };
}
