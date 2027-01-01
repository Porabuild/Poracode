import type { OpenCodeEvent, PermissionReply } from "@opencode/client";
import type { RemoteDesktopClient } from "@/shared/remote/client";
import { TUI_LAST_MODEL_VERSION } from "@/shared/tuiBootstrap";
import type { TuiBootstrap } from "../bootstrap";
import { EventStreamHub, type ThreadEventContext } from "./events";
import { createRouterState } from "./router/state";
import { createRevert, handleRevertRoutes } from "./router/revert";
import { createInbox, handleInboxRoutes } from "./router/inbox";
import { createGoals } from "./router/goals";
import { createRepositories, type LaunchRepositoryChoice } from "./router/repositories";
import { createCheckpoints } from "./router/checkpoints";
import { createShells, handleShellRoutes } from "./router/shells";
import { createSubagents } from "./router/subagents";
import { createTitles } from "./router/titles";
import { createCatalog } from "./router/catalog";
import { createThreads } from "./router/threads";
import { createProjects } from "./router/projects";
import { createRequests, handleRequestRoutes } from "./router/requests";
import { createPrompt } from "./router/prompt";
import type { RouteArgs, RouterContext } from "./router/context";
import { handleMetaRoutes } from "./router/routes/meta";
import { handleCatalogRoutes } from "./router/routes/catalog";
import { handleFileRoutes } from "./router/routes/files";
import { handleSessionRoutes } from "./router/routes/sessions";
import { handlePromptRoutes } from "./router/routes/prompts";
import { handleFallbackRoutes } from "./router/routes/fallback";
import { createRemoteEvents } from "./router/remoteEvents";
import { createFacade } from "./router/facade";
import { createCrews } from "./router/crewFacade";
import { RemoteClientError } from "@/shared/remote/clientErrors";
import { failure, json, record } from "./router/helpers";
import { logAdapterDebug, logAdapterError, summarizeAdapterInput } from "./diagnostics";

// Version 1 stays additive; unknown future versions must not be overwritten.
export const LAST_MODEL_VERSION = TUI_LAST_MODEL_VERSION;

export function createRouter(input: {
  bootstrap: TuiBootstrap;
  client: RemoteDesktopClient;
  events: EventStreamHub;
  setThreadInterests: (ids: readonly string[]) => void | Promise<void>;
  /** Test seams for the cold-start status poll (ms). */
  statusPollIntervalMs?: number;
  statusPollDeadlineMs?: number;
  watchTerminal?: (id: string, onOutput: (data: string) => void) => void;
  unwatchTerminal?: (id: string) => void;
  translate: (event: unknown) => OpenCodeEvent[];
  recordPermissionReply: (threadId: string, requestId: string, reply: PermissionReply) => void;
  recordFormRequest: (threadId: string, requestId: string) => string;
  forgetFormRequest: (threadId: string, requestId: string) => void;
  resetThread: (threadId: string) => void;
  resetRuntime?: () => void;
  hasActiveRun: (sessionID: string) => boolean;
  resumeTurn?: ReturnType<typeof import("./events").createEventTranslator>["resumeTurn"];
  registerThreadContext: (threadId: string, context: ThreadEventContext) => void;
  launchRepositories?: LaunchRepositoryChoice;
}) {
  const ctx = createRouterState(input) as RouterContext;
  // Sequential assigns: prompt.ts destructures ctx at factory-eval time, so
  // every earlier factory's members must already be on ctx when it runs.
  Object.assign(ctx, createRevert(ctx));
  Object.assign(ctx, createInbox(ctx));
  Object.assign(ctx, createGoals(ctx));
  Object.assign(ctx, createCheckpoints(ctx));
  Object.assign(ctx, createShells(ctx));
  Object.assign(ctx, createSubagents(ctx));
  Object.assign(ctx, createTitles(ctx));
  Object.assign(ctx, createCatalog(ctx));
  // Replaces catalog's resolveProject with the request-scoped one; factories
  // below capture the scoped version.
  Object.assign(ctx, createProjects(ctx));
  Object.assign(ctx, createThreads(ctx));
  Object.assign(ctx, createRepositories(ctx));
  Object.assign(ctx, createCrews(ctx));
  Object.assign(ctx, createRequests(ctx));
  Object.assign(ctx, createPrompt(ctx));
  Object.assign(ctx, createRemoteEvents(ctx));
  const facade = createFacade(ctx);
  Object.assign(ctx, facade);
  const { takeDraftApproval: _takeDraftApproval, ...publicFacade } = facade;
  const {
    goalState,
    controlGoal,
    subscribeGoal,
    goalSupported,
    goalLine,
    disposeSubagentSubscriptions,
    disposeStatusPolling,
    sendPrompt,
    handleRemoteEvent,
    composerState,
    gitChanges,
    exportSession,
    startSideChat,
    threadRepositories,
    crewState,
    updateCrew,
    startNewCrew,
    setCrewLead,
    saveCrew,
    crewLine,
    crewSidebar,
    subscribeCrew,
  } = ctx;

  const handleRequest = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const method = request.method;
    const path = url.pathname;
    let inputSummary: unknown = {
      queryKeys: [...url.searchParams.keys()],
      contentType: request.headers.get("content-type"),
      contentLength: request.headers.get("content-length"),
      hasBody: request.body !== null,
    };
    const readRequestBody = async () => {
      const body = record(await request.json());
      inputSummary = summarizeAdapterInput(body);
      return body;
    };
    try {
      const args: RouteArgs = {
        ctx,
        request,
        url,
        method,
        path,
        readBody: readRequestBody,
        inputSummary: () => inputSummary,
      };
      const response = await ctx.runInRequestScope(
        url,
        async () =>
          (await handleMetaRoutes(args)) ??
          (await handleCatalogRoutes(args)) ??
          (await handleFileRoutes(args)) ??
          (await handleSessionRoutes(args)) ??
          (await handleInboxRoutes(args)) ??
          (await handlePromptRoutes(args)) ??
          (await handleRequestRoutes(args)) ??
          (await handleRevertRoutes(args)) ??
          (await handleShellRoutes(args)) ??
          (await handleFallbackRoutes(args)),
      );
      if (response !== undefined) return response;
    } catch (error) {
      const remote = error instanceof RemoteClientError ? error : undefined;
      const status = remote && remote.status >= 400 && remote.status < 600 ? remote.status : 500;
      await logAdapterError({
        home: input.bootstrap.home,
        method,
        route: path,
        responseStatus: status,
        input: inputSummary,
        error,
      }).catch(() => undefined);
      return failure(
        {
          code: remote?.code ?? "adapter_error",
          message: error instanceof Error ? error.message : String(error),
        },
        status,
      );
    }
    await logAdapterError({
      home: input.bootstrap.home,
      method,
      route: path,
      responseStatus: 404,
      input: inputSummary,
      error: new Error("Route not found"),
    });
    return json({ error: { code: "not_found", message: "Route not found" } }, 404);
  };

  // PORACODE_TUI_DEBUG=1: one debug line per adapter request (method, route
  // with ids elided, status, duration).
  const handle = async (request: Request): Promise<Response> => {
    const started = Date.now();
    const response = await handleRequest(request);
    if (ctx.debug)
      void logAdapterDebug(input.bootstrap.home, {
        source: "request",
        method: request.method,
        // Route shape, not masked segments — literal words stay, id-like
        // segments become ":id" (/api/session/:id/prompt).
        path: new URL(request.url).pathname.replace(/[^/]+/gu, (segment) =>
          /^[a-z-]+$/u.test(segment) ? segment : ":id",
        ),
        status: response.status,
        ms: Date.now() - started,
      });
    return response;
  };

  return {
    ...publicFacade,
    handle,
    handleRemoteEvent,
    reconnect() {
      // Events missed during the outage may have ended turns, replaced
      // approvals or drained queued work. Rebuild projections on resync.
      ctx.states.clear();
      ctx.inbox.clear();
      ctx.pending.clear();
      input.resetRuntime?.();
      input.events.resync();
    },
    // Plugin calls bypass `handle`; run them in their session's project.
    composerState: (...args: Parameters<typeof composerState>) =>
      ctx.runInSessionScope(args[0], () => composerState(...args)),
    gitChanges: (...args: Parameters<typeof gitChanges>) =>
      ctx.runInSessionScope(args[0], () => gitChanges(...args)),
    threadRepositories,
    exportSession: (...args: Parameters<typeof exportSession>) =>
      ctx.runInSessionScope(args[0], () => exportSession(...args)),
    goalState,
    controlGoal,
    subscribeGoal,
    goalLine,
    goalSupported,
    sendPrompt: (...args: Parameters<typeof sendPrompt>) =>
      ctx.runInSessionScope(args[0], () => sendPrompt(...args)),
    startSideChat: (...args: Parameters<typeof startSideChat>) =>
      ctx.runInSessionScope(args[0], () => startSideChat(...args)),
    crewState,
    updateCrew,
    startNewCrew,
    setCrewLead,
    saveCrew,
    crewLine,
    crewSidebar,
    subscribeCrew,
    disposeSubagentSubscriptions,
    disposeStatusPolling,
  };
}
