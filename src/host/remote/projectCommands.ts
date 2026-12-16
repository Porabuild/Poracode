import { randomUUID } from "node:crypto";
import { basename, posix, win32 } from "node:path";
import type {
  CloneRepoSource,
  McpServer,
  Project,
  ProjectDraftConfig,
  ProjectLocation,
} from "@/shared/contracts";
import type { CatalogReorderPlacement } from "@/shared/catalogOrder";
import {
  buildScratchTargetPath,
  deriveLocationFromPath,
  validateProjectName,
} from "@/shared/createProject";
import type {
  RemoteProjectCommand,
  RemoteProjectCommandResponse,
  RemoteProjectCommandResult,
} from "@/shared/remote";
import { msg } from "@/shared/messages";
import { mapWithConcurrency } from "@/shared/concurrency";
import { parseProjectIcon } from "@/shared/projectIcon";
import { parseWslUncPath } from "@/shared/wsl";
import type { DbProjectReorderOutcome, CatalogIntentCommittedSignal } from "@/host/db";
import { REDACTED_VALUE, restoreRedactedTransport } from "@/host/mcpSettings";
import { RemoteHttpError } from "./auth";

/** Project removal retires sessions in small waves, not one supervisor burst. */
const PROJECT_REMOVAL_CLOSE_CONCURRENCY = 8;

/**
 * Bound each project-removal close so a pending thread start cannot hold the
 * destructive command past the client's request timeout.
 */
export const PROJECT_REMOVAL_CLOSE_TIMEOUT_MS = 5_000;

/**
 * Dependencies for {@link applyRemoteProjectCommand}, injected so the handler
 * stays pure and unit-testable (no DB, no filesystem, no supervisor).
 */
type ProjectRead<T> = T | Promise<T>;
export interface RemoteProjectCommandDeps {
  /** Complete catalog read. Legacy `complete` mode and consumers that need the
   *  authoritative full list call this; the bounded mode never does. */
  getProjects(): ProjectRead<Project[]>;
  getProject(projectId: string): ProjectRead<Project | null>;
  /** One location lookup, without materializing unrelated catalog settings. */
  findProjectByLocation(location: ProjectLocation): ProjectRead<Project | null>;
  /**
   * Acquire the shared in-process project-removal guard for the ENTIRE removal
   * span (experiment cleanup awaits, thread-close awaits, and the cascade) and
   * return the idempotent release. While held, experiment intents refuse new
   * same-project mutations, and experiment worktree preparation is refused and
   * drained, so no delayed preparation can outlive the worktree teardown.
   */
  beginProjectRemoval(projectId: string): () => void;
  removeProjectExperiments(project: Project): Promise<void>;
  hasRunningProjectThread(projectId: string): ProjectRead<boolean>;
  /**
   * Re-points the host runtime at a moved project folder: repairs its linked
   * worktrees (which also proves the folder is a git repository), drops
   * path-keyed caches, and re-watches it. Rejects without side effects on the
   * catalog row when the folder is not usable.
   */
  relocateProjectRuntime(projectId: string, location: ProjectLocation): Promise<void>;
  /** Thread ids belonging to a project, closed best-effort before removal. */
  listProjectThreadIds(projectId: string): ProjectRead<readonly string[]>;
  /** Returns the winning row when another registration already owns the path. */
  upsertProject(project: Project, sortOrder: number): Promise<Project | null>;
  updateProject(project: Project, previous: Project): Promise<Project>;
  deleteProject(projectId: string): Promise<void>;
  /**
   * Narrow relative reorder over the host's complete project order. Only the
   * named projects move; every other row keeps its position. `onCommitted`
   * fires after the atomic write commits and before the notification fan-out.
   */
  reorderProject(
    input: {
      projectId: string;
      targetProjectId: string;
      placement: CatalogReorderPlacement;
    },
    onCommitted?: CatalogIntentCommittedSignal,
  ): Promise<DbProjectReorderOutcome>;
  /** Single-column nullable workspace write; false when the row is gone. */
  setProjectWorkspace(
    projectId: string,
    workspaceId: string | null,
    onCommitted?: CatalogIntentCommittedSignal,
  ): Promise<boolean>;
  /** Single-column draft-config write; false when the row is gone. */
  setProjectLastDraftConfig(
    projectId: string,
    lastDraftConfig: ProjectDraftConfig | null,
    onCommitted?: CatalogIntentCommittedSignal,
  ): Promise<boolean>;
  /** Confirmed PTY/session teardown; an unconfirmed result is retried once. */
  closeThread(threadId: string): Promise<{ readonly confirmed: boolean }>;
  /** Delegates to the supervisor's `cloneRepo` procedure. */
  cloneRepo(input: {
    parentLocation: ProjectLocation;
    name: string;
    source: CloneRepoSource;
  }): Promise<{ path: string }>;
  /** Creates a single directory; throws if it already exists (non-recursive). */
  makeDirectory(path: string): void;
  /** Host platform — derives the platform-specific {@link ProjectLocation}. */
  readonly platform: NodeJS.Platform;
  /** ISO-timestamp source, injected for deterministic ordering in tests. */
  now(): string;
}

/**
 * Post-command state handed to the HTTP route. Legacy kinds return the
 * authoritative full project list (used for the `remote-projects-changed`
 * broadcast and the embedding mirror); bounded catalog kinds deliberately
 * return ONLY the bounded response, so a bounded-only mutation never forces a
 * catalog read.
 */
export type RemoteProjectCommandApplication =
  | {
      readonly kind: "complete";
      readonly projects: readonly Project[];
      readonly response: RemoteProjectCommandResult;
    }
  | {
      readonly kind: "bounded";
      readonly response: RemoteProjectCommandResponse;
    };

/**
 * Per-request execution options for {@link applyRemoteProjectCommand}.
 *
 * `resultMode` is the wire-declared response contract: `complete` (the
 * historical default) materializes the authoritative full project list for the
 * response; `bounded` returns only the acknowledgement plus the affected row
 * (for registration id mapping) and never reads an unrelated project row.
 *
 * `onEffectBoundary` fires at the command's true effect boundary — the first
 * point after which an exception means the command may already have taken
 * effect (create: after the directory exists, before registration; clone:
 * before the clone call; update/relocate/register: immediately before the row
 * write; remove: before the worktree/experiment teardown). A validation
 * refusal or a failed directory creation before that point stays a definite
 * failure. Catalog kinds keep their own post-commit signal through the DB
 * intent hooks.
 */
export interface RemoteProjectCommandOptions {
  readonly resultMode?: "complete" | "bounded";
  readonly onEffectBoundary?: () => void;
}

/** Folder name from an absolute path, used when the client omits a project name. */
function nameFromPath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const name = basename(trimmed) || trimmed;
  // Roots and OS-valid folder names may not be valid portable display labels.
  return validateProjectName(name) ? "Project" : name;
}

/**
 * Restore redaction markers in an incoming project MCP list from the stored
 * list (matched by server id). Throws when a marker survives without a stored
 * source — the same contract the MCP settings gateway enforces on upsert.
 */
function restoreProjectMcpServers(incoming: McpServer[], stored: McpServer[]): McpServer[] {
  const restored = incoming.map((server) => {
    const existing = stored.find((candidate) => candidate.id === server.id);
    return existing
      ? { ...server, transport: restoreRedactedTransport(server.transport, existing.transport) }
      : server;
  });
  if (JSON.stringify(restored).includes(REDACTED_VALUE)) {
    throw new RemoteHttpError(
      "mcp_redaction_without_existing_secret",
      "The MCP server change is invalid.",
      400,
    );
  }
  return restored;
}

function assertValidName(name: string): void {
  const error = validateProjectName(name);
  if (error) {
    throw new RemoteHttpError("invalid_project_name", msg("remote.project.invalidName"), 400);
  }
}

/**
 * Reject `..` path segments. `projects:manage` intentionally lets a paired
 * client register/create/clone projects at server paths (it's "add a project
 * from the system"), so an explicit absolute path is allowed — but a traversal
 * segment is never legitimate for a project root and only serves to disguise
 * the real target, so we forbid it. Covers posix `/`, windows `\`, and the `.`
 * directory. The server operator's trust boundary is the scope grant itself.
 */
function assertNoTraversal(path: string): void {
  const segments = path.split(/[\\/]+/);
  if (segments.includes("..")) {
    throw new RemoteHttpError("invalid_project_path", msg("remote.project.invalidPath"), 400);
  }
}

/**
 * Reject icon values that would escape the project folder when rendered. A
 * paired client can set a project's icon, and a `file:` icon resolves against
 * the project root on the desktop that displays it, so traversal or absolute
 * values from a peer are never legitimate.
 */
function assertValidIcon(icon: string): void {
  if (parseProjectIcon(icon) === undefined) {
    throw new RemoteHttpError("invalid_project_path", msg("remote.project.invalidPath"), 400);
  }
}

function assertAbsolutePath(path: string, platform: NodeJS.Platform): void {
  const isAbsolute =
    parseWslUncPath(path) !== null ||
    (platform === "win32" ? win32.isAbsolute(path) : posix.isAbsolute(path));
  if (!isAbsolute) {
    throw new RemoteHttpError("invalid_project_path", msg("remote.project.invalidPath"), 400);
  }
}

function assertValidProjectPath(path: string, platform: NodeJS.Platform): void {
  assertNoTraversal(path);
  assertAbsolutePath(path, platform);
}

/**
 * Safe git remote transports. `git clone` treats an unrecognized `foo::bar`
 * prefix as a *remote helper* (`git-remote-foo`), and the built-in `ext::`
 * helper runs an arbitrary shell command — so an unvalidated clone URL is
 * remote code execution. A leading `-` is argument injection (the URL is
 * consumed as a `git clone` flag). We allow only the ordinary network
 * transports plus scp-style `user@host:path`, and reject everything else.
 */
const SAFE_CLONE_URL_SCHEMES = new Set(["https", "http", "ssh", "git", "ftps", "ftp"]);
// scp-style shorthand: `[user@]host:path` (host has no `/` before the colon and
// the whole thing is not a `scheme://...` or `helper::...` URL).
const SCP_LIKE_URL = /^[^/\\:]+@[^/\\:]+:.+$/;

function assertSafeCloneUrl(rawUrl: string): void {
  const url = rawUrl.trim();
  const reject = (): never => {
    throw new RemoteHttpError("invalid_clone_url", msg("remote.project.invalidCloneUrl"), 400);
  };
  if (!url) {
    reject();
  }
  // Argument injection: git would parse a leading-dash URL as a flag.
  if (url.startsWith("-")) {
    reject();
  }
  // Remote-helper transports (`ext::`, `fd::`, any `<helper>::…`) run external
  // programs; `ext::` in particular executes an arbitrary shell command.
  // Reject the whole `<helper>::` family, including a bare leading `::`.
  if (/^[a-z0-9+.-]*::/i.test(url)) {
    reject();
  }
  // A `scheme://…` URL: the scheme must be an allowlisted network transport.
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url);
  if (schemeMatch) {
    const scheme = (schemeMatch[1] ?? "").toLowerCase();
    if (scheme === "file") {
      reject();
    }
    if (!SAFE_CLONE_URL_SCHEMES.has(scheme)) {
      reject();
    }
    return;
  }
  // A `scheme:` prefix without `//` (e.g. `file:/path`) — reject any that
  // isn't scp-style shorthand.
  const bareSchemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(url);
  if (bareSchemeMatch && !SCP_LIKE_URL.test(url)) {
    reject();
  }
  // Otherwise it must be scp-style `user@host:path`.
  if (!SCP_LIKE_URL.test(url)) {
    reject();
  }
}

function makeProject(
  location: ProjectLocation,
  name: string,
  createdAt: string,
  workspaceId?: string,
): Project {
  return { id: randomUUID(), name, location, createdAt, ...(workspaceId ? { workspaceId } : {}) };
}

type ProjectRegistrationDeps = Pick<
  RemoteProjectCommandDeps,
  "platform" | "findProjectByLocation" | "upsertProject" | "updateProject" | "getProjects" | "now"
>;

export function registerExistingProjectDirectory(
  command: Extract<RemoteProjectCommand, { kind: "add-existing" }>,
  deps: ProjectRegistrationDeps,
  options: RemoteProjectCommandOptions = {},
): Promise<RemoteProjectCommandApplication> {
  assertValidProjectPath(command.path, deps.platform);
  const name = command.name?.trim() || nameFromPath(command.path);
  assertValidName(name);
  return register(
    deps,
    deriveLocationFromPath(command.path, deps.platform),
    name,
    Boolean(command.name?.trim()),
    command.workspaceId,
    options,
  );
}

/**
 * Applies a remote project command against the DB (and, for clone, the
 * supervisor). New projects sort to the top via a descending-timestamp
 * `sortOrder`, mirroring how the server orders freshly-created threads. Returns
 * the full updated project list so the caller can answer the client and
 * broadcast a `remote-projects-changed` event without a second read.
 */
export async function applyRemoteProjectCommand(
  command: RemoteProjectCommand,
  deps: RemoteProjectCommandDeps,
  options: RemoteProjectCommandOptions = {},
): Promise<RemoteProjectCommandApplication> {
  const bounded = options.resultMode === "bounded";
  switch (command.kind) {
    case "add-existing": {
      return registerExistingProjectDirectory(command, deps, options);
    }
    case "create": {
      assertValidProjectPath(command.parentPath, deps.platform);
      assertValidName(command.name);
      const parentLocation = deriveLocationFromPath(command.parentPath, deps.platform);
      const targetPath = buildScratchTargetPath(
        command.parentPath,
        command.name,
        parentLocation.kind,
      );
      try {
        deps.makeDirectory(targetPath);
      } catch {
        // The directory was not created: this is a definite pre-effect refusal.
        throw new RemoteHttpError(
          "project_directory_failed",
          msg("remote.project.directoryFailed"),
          400,
        );
      }
      // The directory exists now, so from here on a failure may leave a real
      // effect behind (an unregistered directory) and must not be classified
      // as a definite failure.
      options.onEffectBoundary?.();
      const location = deriveLocationFromPath(targetPath, deps.platform);
      return register(deps, location, command.name, true, undefined, options);
    }
    case "clone": {
      assertValidProjectPath(command.parentPath, deps.platform);
      assertValidName(command.name);
      // A free-form clone URL reaches `git clone` directly; validate the
      // transport before we hand it to the supervisor (github sources clone
      // via `gh` from a `nameWithOwner` and carry no free URL).
      if (command.source.kind === "url") {
        assertSafeCloneUrl(command.source.url);
      }
      const parentLocation = deriveLocationFromPath(command.parentPath, deps.platform);
      // A failed clone can leave a partial checkout, so the boundary is BEFORE
      // the clone call: the effect is not blindly replayable.
      options.onEffectBoundary?.();
      const { path } = await deps.cloneRepo({
        parentLocation,
        name: command.name,
        source: command.source,
      });
      const location = deriveLocationFromPath(path, deps.platform);
      return register(deps, location, command.name, true, undefined, options);
    }
    case "update": {
      if (bounded) {
        // The bounded mode never reads an unrelated project row: the response
        // needs only this row, read by primary key.
        const project = await deps.getProject(command.projectId);
        if (!project) {
          throw new RemoteHttpError("project_not_found", msg("remote.project.notFound"), 404);
        }
        const next = applyProjectPatch(project, command.patch);
        options.onEffectBoundary?.();
        const updated = await deps.updateProject(next, project);
        return boundedResult({ ok: true, project: updated });
      }
      const projects = await deps.getProjects();
      const project = projects.find((candidate) => candidate.id === command.projectId);
      if (!project) {
        throw new RemoteHttpError("project_not_found", msg("remote.project.notFound"), 404);
      }
      const next = applyProjectPatch(project, command.patch);
      options.onEffectBoundary?.();
      const updated = await deps.updateProject(next, project);
      return completeResult({
        projects: projects.map((candidate) => (candidate.id === updated.id ? updated : candidate)),
        project: updated,
      });
    }
    case "relocate": {
      assertValidProjectPath(command.path, deps.platform);
      const assertRelocatable = async (project: Project) => {
        if (await deps.hasRunningProjectThread(project.id)) {
          throw new RemoteHttpError(
            "project_has_running_threads",
            msg("remote.project.runningThreads"),
            409,
          );
        }
      };
      const relocate = (project: Project): Project => ({
        ...project,
        location: deriveLocationFromPath(command.path, deps.platform),
      });
      const assertUniqueLocation = async (project: Project, location: ProjectLocation) => {
        const conflict = await deps.findProjectByLocation(location);
        if (conflict && conflict.id !== project.id) {
          throw new RemoteHttpError(
            "project_location_conflict",
            msg("project.locationConflict"),
            409,
          );
        }
      };
      if (bounded) {
        const project = await deps.getProject(command.projectId);
        if (!project) {
          throw new RemoteHttpError("project_not_found", msg("remote.project.notFound"), 404);
        }
        const next = relocate(project);
        await assertUniqueLocation(project, next.location);
        await assertRelocatable(project);
        // A runtime repair that refuses (a folder that is not a repository) is
        // a definite failure: the effect boundary is the row write after it.
        await deps.relocateProjectRuntime(project.id, next.location);
        options.onEffectBoundary?.();
        const updated = await deps.updateProject(next, project);
        return boundedResult({ ok: true, project: updated });
      }
      const projects = await deps.getProjects();
      const project = projects.find((candidate) => candidate.id === command.projectId);
      if (!project) {
        throw new RemoteHttpError("project_not_found", msg("remote.project.notFound"), 404);
      }
      const next = relocate(project);
      await assertUniqueLocation(project, next.location);
      await assertRelocatable(project);
      await deps.relocateProjectRuntime(project.id, next.location);
      options.onEffectBoundary?.();
      const updated = await deps.updateProject(next, project);
      return completeResult({
        projects: projects.map((candidate) => (candidate.id === updated.id ? updated : candidate)),
        project: updated,
      });
    }
    case "remove": {
      const project = bounded
        ? await deps.getProject(command.projectId)
        : (await deps.getProjects()).find((candidate) => candidate.id === command.projectId);
      if (!project) {
        throw new RemoteHttpError("project_not_found", msg("remote.project.notFound"), 404);
      }
      // The experiment/worktree teardown can partially land, so the effect
      // boundary precedes it; the row cascade follows and is never replayed
      // blindly. The shared removal guard spans the teardown, every close
      // await, and the final cascade, so a same-project experiment committed
      // concurrently can neither survive the record phase nor slip a delayed
      // worktree preparation past the teardown.
      options.onEffectBoundary?.();
      const release = deps.beginProjectRemoval(command.projectId);
      try {
        await deps.removeProjectExperiments(project);
        // Tear down running sessions before the cascade drops their rows. A
        // close that cannot confirm retirement gets one bounded retry so the
        // execution slot is not stranded after the thread row disappears.
        await mapWithConcurrency(
          await deps.listProjectThreadIds(command.projectId),
          PROJECT_REMOVAL_CLOSE_CONCURRENCY,
          async (threadId) => {
            const close = () => deps.closeThread(threadId).catch(() => undefined);
            const first = await close();
            if (first?.confirmed) return;
            await close();
          },
        );
        await deps.deleteProject(command.projectId);
      } finally {
        release();
      }
      if (bounded) return boundedResult({ ok: true });
      return completeResult({ projects: await deps.getProjects() });
    }
    // ── Narrow catalog mutations (bounded responses, no catalog read) ────
    case "reorder": {
      const outcome = await deps.reorderProject({
        projectId: command.projectId,
        targetProjectId: command.targetProjectId,
        placement: command.placement,
      });
      // A no-op is a successful command with zero row writes: a target that is
      // missing from the host's order is a stale-projection refusal instead.
      if (outcome.status === "project_missing" || outcome.status === "target_missing") {
        throw new RemoteHttpError("project_not_found", msg("remote.project.notFound"), 404);
      }
      return { kind: "bounded", response: { ok: true } };
    }
    case "set-workspace": {
      if (!(await deps.setProjectWorkspace(command.projectId, command.workspaceId))) {
        throw new RemoteHttpError("project_not_found", msg("remote.project.notFound"), 404);
      }
      return boundedProjectApplication(deps, command.projectId);
    }
    case "set-draft-config": {
      if (!(await deps.setProjectLastDraftConfig(command.projectId, command.lastDraftConfig))) {
        throw new RemoteHttpError("project_not_found", msg("remote.project.notFound"), 404);
      }
      return boundedProjectApplication(deps, command.projectId);
    }
  }
}

/** Complete legacy result: the full list doubles as the wire response. */
function completeResult(result: RemoteProjectCommandResult): RemoteProjectCommandApplication {
  return { kind: "complete", projects: result.projects, response: result };
}

/** Bounded result: only the acknowledgement plus the affected row. */
function boundedResult(response: RemoteProjectCommandResponse): RemoteProjectCommandApplication {
  return { kind: "bounded", response };
}

/**
 * Validates and merges one `update` patch onto the stored row. Shared by both
 * result modes so legacy callers and bounded callers apply the identical
 * patch semantics (name/icon validation, explicit-null removal, and the
 * masked-MCP-marker round trip).
 */
export function applyProjectPatch(
  project: Project,
  patch: Extract<RemoteProjectCommand, { kind: "update" }>["patch"],
): Project {
  if (patch.name !== undefined) assertValidName(patch.name);
  if (typeof patch.icon === "string") assertValidIcon(patch.icon);
  let updated: Project = {
    ...project,
    ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== null)),
  };
  // `GET /api/projects/{id}/settings` masks MCP credential values, so a
  // client echoing that read back inside a whole-list patch carries the
  // «redacted» markers. Restore each marker from the stored server (same
  // round-trip as the MCP settings gateway) and refuse markers that have
  // no stored source — a new server cannot be defined by a masked value.
  if (Array.isArray(patch.mcpServers)) {
    updated = {
      ...updated,
      mcpServers: restoreProjectMcpServers(patch.mcpServers, project.mcpServers ?? []),
    };
  }
  for (const key of [
    "icon",
    "scripts",
    "searchSettings",
    "worktreeLocation",
    "mcpServers",
    "ghAccount",
    "worktreeBaseBranch",
    "pinnedBranches",
    "pluginOverrides",
  ] as const) {
    if (patch[key] !== null) continue;
    const { [key]: _, ...rest } = updated;
    updated = rest;
  }
  return updated;
}

/**
 * Bounded catalog-mutation result: only the acknowledgement plus the affected
 * row (read by primary key) — never the catalog. The route's change
 * publication decides separately whether the full list is needed at all.
 */
async function boundedProjectApplication(
  deps: RemoteProjectCommandDeps,
  projectId: string,
): Promise<RemoteProjectCommandApplication> {
  const project = await deps.getProject(projectId);
  return {
    kind: "bounded",
    response: { ok: true, ...(project ? { project } : {}) },
  };
}

async function register(
  deps: ProjectRegistrationDeps,
  location: ProjectLocation,
  name: string,
  nameOverride: boolean,
  workspaceId?: string,
  options: RemoteProjectCommandOptions = {},
): Promise<RemoteProjectCommandApplication> {
  let existing = await deps.findProjectByLocation(location);
  let project: Project;
  if (!existing) {
    project = makeProject(location, name, deps.now(), workspaceId);
    options.onEffectBoundary?.();
    // Rust repeats the location check under the writer lock. A concurrent
    // winner still receives only the caller's explicit overrides.
    existing = await deps.upsertProject(project, -Date.parse(project.createdAt));
    if (!existing) {
      return options.resultMode === "bounded"
        ? boundedResult({ ok: true, project, created: true })
        : completeResult({ projects: await deps.getProjects(), project, created: true });
    }
  }
  project = existing;
  const changesName = nameOverride && existing.name !== name;
  const changesWorkspace = workspaceId !== undefined && existing.workspaceId !== workspaceId;
  if (changesName || changesWorkspace) {
    options.onEffectBoundary?.();
    project = await deps.updateProject(
      {
        ...existing,
        ...(changesName ? { name } : {}),
        ...(changesWorkspace ? { workspaceId } : {}),
      },
      existing,
    );
  }
  return options.resultMode === "bounded"
    ? boundedResult({ ok: true, project, created: false })
    : completeResult({ projects: await deps.getProjects(), project, created: false });
}
