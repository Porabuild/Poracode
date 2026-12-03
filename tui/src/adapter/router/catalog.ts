import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  TUI_LAST_MODEL_FILE_NAME,
  TUI_LAST_MODEL_LEGACY_VERSION,
  TUI_LAST_MODEL_VERSION,
  tuiRuntimeLastModelSchema,
} from "@/shared/tuiBootstrap";
import { getProjectAgentStatuses } from "@/shared/agentStatus";
import { agentStatusSchema, type AgentStatus, type ProjectLocation } from "@/shared/contracts";
import { deriveLocationFromPath } from "@/shared/createProject";
import { projectIdentityKey } from "@/shared/projectIdentity";
import type { RemoteAgentStatuses } from "@/shared/remote";
import { openCodeEvent } from "../events";
import { logAdapterDebug } from "../diagnostics";
import { guiModelEfforts, guiModels, record, supportsGui, summarizeAgentStatus } from "./helpers";
import { parseTuiModel, tuiGuiChoices, tuiGuiStatus, tuiModelKey } from "./modelRuntime";
import type { RouterContext } from "./context";

/**
 * Project resolution, the last-model preference file, agent status caching,
 * and the refresh events a status change publishes to the vendored TUI.
 */
export function createCatalog(ctx: RouterContext) {
  const LAST_MODEL_VERSION = TUI_LAST_MODEL_VERSION;
  const launchLocation = deriveLocationFromPath(ctx.input.bootstrap.directory, process.platform);
  const statusesInProject = (snapshot: RemoteAgentStatuses, location: ProjectLocation) =>
    getProjectAgentStatuses(location, snapshot.windows, snapshot.wsl).filter(
      (status) => status.installed,
    );
  const usableStatus = (status: AgentStatus) =>
    status.installed &&
    supportsGui(status) &&
    hasGuiAuthentication(status) &&
    tuiGuiChoices(status).some((choice) => guiModels(choice.status).length > 0);

  // The vendored TUI resolves its default from the location config documents
  // (/api/config): the last-used model wins, else the first usable provider in
  // host order (its configured agentSettings model, else its first GUI model).
  const resolveDefaultSelection = async (
    location?: ProjectLocation,
  ): Promise<{ providerID: string; model: string; variant?: string } | undefined> => {
    const usable = (await agentStatuses(location)).filter(usableStatus);
    const home = process.env.PORACODE_TUI_HOME;
    if (home) {
      const preference = tuiRuntimeLastModelSchema.safeParse(
        await Bun.file(join(home, TUI_LAST_MODEL_FILE_NAME))
          .json()
          .catch(() => undefined),
      );
      if (preference.success) {
        const last = preference.data;
        const choice = parseTuiModel(
          last.provider,
          last.model,
          last.version === TUI_LAST_MODEL_VERSION ? last.runtimeVariant : undefined,
        );
        const root = usable.find((value) => value.kind === choice.providerID);
        const status = root && tuiGuiStatus(root, choice.runtimeVariant);
        if (root && status && guiModels(status).some((option) => option.id === last.model)) {
          const variant =
            last.effort && guiModelEfforts(status, last.model).includes(last.effort)
              ? last.effort
              : undefined;
          const runtimeVariant =
            choice.runtimeVariant ??
            tuiGuiChoices(root).find((entry) => entry.status.capabilities === status.capabilities)
              ?.runtimeVariant;
          ctx.defaultModel = { providerID: choice.providerID, model: last.model, runtimeVariant };
          return {
            providerID: choice.providerID,
            model: tuiModelKey(last.model, runtimeVariant),
            ...(variant ? { variant } : {}),
          };
        }
        if (choice.runtimeVariant) {
          ctx.defaultModel = undefined;
          return undefined;
        }
      }
    }
    const first = usable[0];
    if (!first) {
      ctx.defaultModel = undefined;
      return undefined;
    }
    const settings = await ctx.input.client.settings();
    const preferred = String(record(settings.agentSettings[first.kind]).model ?? "");
    const choices = tuiGuiChoices(first);
    const defaultStatus = tuiGuiStatus(first);
    const selected =
      choices.find(
        (entry) =>
          entry.status.capabilities === defaultStatus?.capabilities &&
          guiModels(entry.status).length > 0,
      ) ?? choices.find((entry) => guiModels(entry.status).length > 0)!;
    const chosen =
      guiModels(selected.status).find((option) => option.id === preferred)?.id ??
      guiModels(selected.status)[0]!.id;
    ctx.defaultModel = {
      providerID: first.kind,
      model: chosen,
      runtimeVariant: selected.runtimeVariant,
    };
    return { providerID: first.kind, model: tuiModelKey(chosen, selected.runtimeVariant) };
  };

  // The vendored client picks the default on first prompt; resolve it lazily
  // here so a fresh profile's first send binds a provider without needing a
  // /api/model/default round-trip first. Recomputed on every call - statuses
  // arrive progressively, so a permanent cache would freeze stale results.
  const resolveDefaultModel = async (location?: ProjectLocation) => {
    const selection = await resolveDefaultSelection(location);
    return selection ? { providerID: selection.providerID, model: selection.model } : undefined;
  };

  const resolveProject = async () => {
    if (ctx.project) return ctx.project;
    const page = await ctx.input.client.boundedProjectListPage({
      mode: "inventory",
      projectLimit: 100,
    });
    const projects = page.projects;
    if (ctx.input.bootstrap.projectId)
      ctx.project = projects.find((value) => value.id === ctx.input.bootstrap.projectId);
    const location = deriveLocationFromPath(ctx.input.bootstrap.directory, process.platform);
    ctx.project ??= projects.find(
      (value) =>
        projectIdentityKey(value) ===
        projectIdentityKey({
          location: { ...location, remoteServerId: value.location.remoteServerId },
          remoteServerId: value.remoteServerId,
        }),
    );
    if (!ctx.project) {
      const added = await ctx.input.client.projectCommand({
        kind: "add-existing",
        path: ctx.input.bootstrap.directory,
      });
      ctx.project =
        added.project ??
        (await ctx.input.client.boundedProjectListPage({ mode: "inventory" })).projects.find(
          (value) => projectIdentityKey(value) === projectIdentityKey({ location }),
        );
    }
    if (!ctx.project) throw new Error("The current folder is not registered on the Poracode host");
    return ctx.project;
  };

  // The vendored data layer publishes every location-scoped catalog under
  // locationKey(response.location); echo the requested directory so a
  // worktree session finds lists answered for its own location.
  const requestLocation = (url: URL) => ({
    directory:
      url.searchParams.get("location[directory]") ??
      url.searchParams.get("location.directory") ??
      ctx.input.bootstrap.directory,
  });

  // last-model.json is a convenience preference, never a prompt blocker:
  // parse failures and write errors are logged, never thrown.
  const persistLastModel = async (patch: Record<string, unknown>) => {
    const home = process.env.PORACODE_TUI_HOME;
    if (!home) return;
    try {
      await mkdir(home, { recursive: true });
      const preferencePath = join(home, TUI_LAST_MODEL_FILE_NAME);
      const previous = record(
        await Bun.file(preferencePath)
          .json()
          .catch(() => undefined),
      );
      if (
        previous.version !== undefined &&
        previous.version !== TUI_LAST_MODEL_LEGACY_VERSION &&
        previous.version !== LAST_MODEL_VERSION
      ) {
        if (ctx.debug)
          await logAdapterDebug(home, {
            source: "last-model.write-skipped",
            version: previous.version,
          });
        return;
      }
      const next = tuiRuntimeLastModelSchema.parse({
        ...previous,
        version: patch.runtimeVariant ? LAST_MODEL_VERSION : TUI_LAST_MODEL_LEGACY_VERSION,
        runtimeVariant: undefined,
        ...patch,
        updatedAt: new Date().toISOString(),
      });
      const temporary = `${preferencePath}.tmp`;
      await writeFile(temporary, `${JSON.stringify(next)}\n`, "utf8");
      await rename(temporary, preferencePath);
    } catch (error) {
      if (ctx.debug)
        await logAdapterDebug(home, {
          source: "last-model.write-failed",
          error: error instanceof Error ? error.message : String(error),
        });
    }
  };

  // Replaces the cached snapshot only when a relevant list actually changed;
  // emits the refresh events so the vendored TUI refetches its catalogs.
  const applyStatusesSnapshot = (fetched: RemoteAgentStatuses): boolean => {
    const current = ctx.statuses ?? emptyStatuses();
    const changed =
      statusSignature(fetched.windows) !== statusSignature(current.windows) ||
      statusSignature(fetched.wsl) !== statusSignature(current.wsl);
    if (!changed) return false;
    ctx.statuses = {
      windows: fetched.windows,
      wsl: fetched.wsl,
      updatedAt: fetched.updatedAt ?? new Date().toISOString(),
    };
    emitProviderRefresh();
    return true;
  };

  // Cold start: the first HTTP snapshot is usually empty while provider probes
  // finish one by one and only the bulk event refreshes the client. Poll the
  // host until the bulk event for the active environment lands so the model
  // picker fills progressively instead of showing "No items available".
  const startStatusPoll = () => {
    if (ctx.statusPollAbort) return;
    const abort = (ctx.statusPollAbort = new AbortController());
    const interval = ctx.input.statusPollIntervalMs ?? 1_000;
    const deadline = Date.now() + (ctx.input.statusPollDeadlineMs ?? 60_000);
    const started = Date.now();
    void (async () => {
      while (!abort.signal.aborted && !ctx.statusesSettled && Date.now() < deadline) {
        const revision = ctx.statusesRevision;
        try {
          const fetched = await ctx.input.client.agentStatuses({ omitSlashCommands: true });
          if (ctx.debug)
            await logAdapterDebug(ctx.input.bootstrap.home, {
              source: "agent-statuses-poll",
              elapsedMs: Date.now() - started,
              statuses: [...fetched.windows, ...fetched.wsl].map(summarizeAgentStatus),
            });
          // A status event that landed while this poll was in flight wins.
          if (!abort.signal.aborted && !ctx.statusesSettled && ctx.statusesRevision === revision)
            applyStatusesSnapshot(fetched);
        } catch (error) {
          if (ctx.debug)
            await logAdapterDebug(ctx.input.bootstrap.home, {
              source: "agent-statuses-poll-error",
              error: error instanceof Error ? error.message : String(error),
            });
        }
        if (ctx.statusesSettled || abort.signal.aborted || Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, interval));
      }
    })();
  };

  const agentStatuses = async (location = ctx.project?.location ?? launchLocation) => {
    if (!ctx.statuses) {
      const fetched = await ctx.input.client.agentStatuses({ omitSlashCommands: true });
      ctx.statuses ??= fetched;
      if (ctx.debug)
        await logAdapterDebug(ctx.input.bootstrap.home, {
          source: "agent-statuses-http",
          windows: fetched.windows.map(summarizeAgentStatus),
          wsl: fetched.wsl.map(summarizeAgentStatus),
        });
      const usable = statusesInProject(ctx.statuses, location).some(usableStatus);
      if (!ctx.statusesSettled && !usable) startStatusPoll();
    }
    return statusesInProject(ctx.statuses, location);
  };
  const hasGuiAuthentication = (status: AgentStatus) =>
    status.runtimeVariants
      ? tuiGuiChoices(status).length > 0
      : (status.presentationAuthStates?.gui ?? status.authState) === "authenticated";
  ctx.agentStatuses = agentStatuses;
  ctx.hasGuiAuthentication = hasGuiAuthentication;

  const emptyStatuses = (): RemoteAgentStatuses => ({
    windows: [],
    wsl: [],
    updatedAt: new Date().toISOString(),
  });

  // A ctx.statuses change can unlock Plan and new models — emit the vendored
  // list-refresh events, never resync() (that tears down the event stream
  // and the composer stops submitting).
  const emitProviderRefresh = () => {
    for (const type of [
      "integration.updated",
      "provider.updated",
      "model.updated",
      "agent.updated",
      // config.updated makes the TUI re-read the location config documents
      // (and with them the default model) as providers keep arriving.
      "config.updated",
    ] as const)
      ctx.input.events.emit(
        openCodeEvent(type, {}, { location: { directory: ctx.input.bootstrap.directory } }),
      );
  };
  const statusSignature = (list: AgentStatus[]) => JSON.stringify(list);
  const handleAgentStatusEvent = (value: Record<string, unknown>) => {
    if (value.type === "windows-agent-statuses" || value.type === "wsl-agent-statuses") {
      const parsed = z.array(agentStatusSchema).safeParse(value.statuses);
      if (!parsed.success) return false;
      const current = ctx.statuses ?? emptyStatuses();
      const before = statusSignature(
        value.type === "windows-agent-statuses" ? current.windows : current.wsl,
      );
      ctx.statuses =
        value.type === "windows-agent-statuses"
          ? { ...current, windows: parsed.data, updatedAt: new Date().toISOString() }
          : { ...current, wsl: parsed.data, updatedAt: new Date().toISOString() };
      ctx.statusesRevision += 1;
      // The bulk event for the active environment ends discovery.
      if ((value.type === "wsl-agent-statuses") === ctx.wslLocation) ctx.statusesSettled = true;
      if (ctx.debug)
        void logAdapterDebug(ctx.input.bootstrap.home, {
          source: value.type,
          statuses: parsed.data.map(summarizeAgentStatus),
        });
      if (statusSignature(parsed.data) !== before) emitProviderRefresh();
      return true;
    }
    if (value.type !== "agent-status-updated") return false;
    const parsed = agentStatusSchema.safeParse(value.status);
    if (!parsed.success) return false;
    const status = parsed.data;
    const isWsl = status.envKind === "wsl";
    const current = ctx.statuses ?? emptyStatuses();
    const field = isWsl ? "wsl" : "windows";
    const previous = current[field];
    const index = previous.findIndex(
      (entry) => entry.kind === status.kind && (!isWsl || entry.envDistro === status.envDistro),
    );
    const updated =
      index < 0
        ? [...previous, status]
        : previous.map((entry, currentIndex) => (currentIndex === index ? status : entry));
    const previousSignature = statusSignature(previous);
    ctx.statuses = { ...current, [field]: updated, updatedAt: new Date().toISOString() };
    ctx.statusesRevision += 1;
    if (ctx.debug)
      void logAdapterDebug(ctx.input.bootstrap.home, {
        source: value.type,
        statuses: [summarizeAgentStatus(status)],
      });
    if (statusSignature(current[field]) !== previousSignature) emitProviderRefresh();
    return true;
  };
  const disposeStatusPolling = () => ctx.statusPollAbort?.abort();

  return {
    resolveDefaultModel,
    resolveDefaultSelection,
    applyStatusesSnapshot,
    disposeStatusPolling,
    resolveProject,
    requestLocation,
    persistLastModel,
    agentStatuses,
    hasGuiAuthentication,
    emptyStatuses,
    emitProviderRefresh,
    statusSignature,
    handleAgentStatusEvent,
  };
}
