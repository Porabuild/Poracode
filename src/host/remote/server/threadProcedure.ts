import { readDatabaseAsync } from "@/host/db/asyncReads";
import { REMOTE_AUDIT_LOG_VERSION } from "./auditLog";
import type { IncomingMessage } from "node:http";
import {
  REMOTE_PROCEDURE_SPECS,
  isRemoteProcedure,
  isThreadRuntimeLaunchProcedure,
  remoteGitCallPayloadSchema,
} from "@/shared/remote";
import type { IpcProcedurePayload, SupervisorProcedureName } from "@/shared/ipc";
import type { GitProjectSnapshotResult, GitWorktreeListResult } from "@/shared/contracts";
import { dbBeginWorktreeObservation, dbReconcileProjectWorktrees } from "@/host/db";
import { ipcProcedureMap, parseRemoteProcedureResultValue } from "@/shared/ipc";
import { resolveProviderRuntimeStart } from "@/shared/providerRuntimeSelection";
import { FILE_SAVE_CONFLICT_MESSAGE } from "@/shared/fileSaveErrors";
import { RemoteHttpError } from "../auth";
import { assertRemoteGitMutationExperimentSafe } from "../experimentOwnership";
import type { RemoteServerContext } from "./context";
import { remoteCommandId } from "./httpRouteHandlers.shared";
import { readJsonBody } from "./requestBody";
import { runRemoteCommand } from "./remoteCommandIdempotency";
import { authorizeProjectProcedurePayload } from "./projectProcedureAuthorization";
import { isProjectWatchProcedure, runProjectWatchProcedure } from "./projectWatchProcedure";
import { REMOTE_PROTOCOL_VERSION_HEADER } from "@/shared/remote";
import {
  assertOwnedThreadReopenRuntime,
  requireThreadRuntimeSelectionRoute,
} from "./threadRuntimeSelectionAdmission";
import { beginHostThreadActivityTouch } from "./touchThreadActivity";
import {
  applyRemoteThreadSwitch,
  isPlainThreadStartPreEffectFailure,
  rethrowPlainThreadStartRefusal,
} from "./threadSwitch";

/**
 * Generic desktop-supervisor passthrough. The PWA reuses desktop-backed
 * surfaces which call bridge methods directly; rather than a REST route per
 * method, the client posts `{ procedure, payload }` here. Only allowlisted
 * procedures are accepted, each gated by its required scope and validated
 * against its own payload schema before reaching the supervisor.
 */
export async function runRemoteProcedure(
  ctx: RemoteServerContext,
  req: IncomingMessage,
  versionedRoute = false,
): Promise<unknown> {
  // Reject unauthenticated callers BEFORE reading/parsing the body or revealing
  // whether a procedure is allowlisted. Otherwise an unauthenticated request can
  // distinguish a known-but-invalid procedure (403) from a known one (401) — a
  // pre-auth enumeration oracle — and forces the server to buffer+parse up to
  // 1MB per unauthenticated request. `[]` requires only a valid token (no scope);
  // the per-procedure scope is still enforced below once the procedure is known.
  const accessToken = ctx.security.requireBearer(req, []);
  const { procedure, payload } = remoteGitCallPayloadSchema.parse(await readJsonBody(req));
  if (!isRemoteProcedure(procedure)) {
    throw new RemoteHttpError(
      "git_procedure_not_allowed",
      `Procedure "${procedure}" is not available to remote clients.`,
      403,
    );
  }
  // The procedure, unlike a fixed route, is only known after parsing the envelope.
  const admitted = (await ctx.options.managedRouteDispatch!("procedure", {
    procedure,
    accessToken,
    generation: req.headers?.[REMOTE_PROTOCOL_VERSION_HEADER],
  })) as { sessionId: string } | { error: { code: string; message: string; status: number } };
  if ("error" in admitted) {
    const { code, message, status } = admitted.error;
    throw new RemoteHttpError(code, message, status);
  }
  const current = ctx.security.requireBearerSession(req, [REMOTE_PROCEDURE_SPECS[procedure].scope]);
  if (current.session.sessionId !== admitted.sessionId)
    throw new RemoteHttpError("invalid_access_token", "Invalid access token.", 401);
  const isRuntimeLaunch = isThreadRuntimeLaunchProcedure(procedure);
  if (isRuntimeLaunch || versionedRoute) {
    requireThreadRuntimeSelectionRoute(isRuntimeLaunch ? payload : undefined, versionedRoute);
  }
  // Deep-review fix (S7 coverage): the procedure passthrough is the remote
  // surface's most powerful route (pushes, PR merges, project/file writes,
  // deletions) and previously recorded no audit line while far weaker events
  // did. One line per call, attributed to the authenticated session.
  ctx.options.audit?.record({
    v: REMOTE_AUDIT_LOG_VERSION,
    at: new Date().toISOString(),
    kind: "procedure",
    sessionId: current.session.sessionId,
    detail: { procedure },
  });
  // R1: the allowlist is supervisor-typed (`REMOTE_PROCEDURE_SPECS` is
  // constrained to `SupervisorProcedureName`), so no main-local IPC procedure
  // can reach this dispatch anymore. The check below is the fail-closed
  // runtime backstop for that invariant: if a future regression re-admits a
  // main-local name, it is refused typed instead of being cast to a supervisor
  // procedure the supervisor cannot answer (the old silent HTTP 500).
  if (ipcProcedureMap[procedure].transport !== "supervisor") {
    throw new RemoteHttpError(
      "git_procedure_not_allowed",
      `Procedure "${procedure}" is not a supervisor procedure.`,
      403,
    );
  }
  // Annotated (not cast) on purpose: the assignment only type-checks while the
  // allowlist stays supervisor-typed.
  const name: SupervisorProcedureName = procedure;
  const parsedPayload = withHostWorktreePlacement(
    ctx,
    name,
    ipcProcedureMap[name].payloadSchema.parse(payload) as IpcProcedurePayload<typeof name>,
  );
  if (versionedRoute && name === "ensureThreadRunning") {
    const requested = parsedPayload as IpcProcedurePayload<"ensureThreadRunning">;
    assertOwnedThreadReopenRuntime(
      requested,
      requested.threadId ? await readDatabaseAsync("thread", [requested.threadId]) : undefined,
    );
  }
  await assertRemoteGitMutationExperimentSafe(procedure, parsedPayload);
  await authorizeProjectProcedurePayload(procedure, parsedPayload, () =>
    ctx.security.requireBearerSession(req, []).session.scopes.includes("projects:manage"),
  );
  const resultSchema = ipcProcedureMap[name].resultSchema;
  if (!resultSchema) {
    throw new RemoteHttpError(
      "git_procedure_result_schema_missing",
      `Procedure "${procedure}" is missing an authoritative result schema.`,
      500,
    );
  }
  const observedLocation =
    name === "gitProjectSnapshot" || name === "gitListWorktrees"
      ? (parsedPayload as IpcProcedurePayload<"gitListWorktrees">).projectLocation
      : undefined;
  const observedProject = observedLocation
    ? await readDatabaseAsync("projectByLocation", [observedLocation])
    : null;
  ctx.security.requireBearer(req, [REMOTE_PROCEDURE_SPECS[procedure].scope]);
  const observation = observedProject
    ? dbBeginWorktreeObservation(observedProject.id, observedProject.location)
    : undefined;
  const activityThreadId =
    name === "queueThreadFollowUp"
      ? (parsedPayload as IpcProcedurePayload<"queueThreadFollowUp">).threadId
      : undefined;
  const finishActivityTouch = activityThreadId
    ? await beginHostThreadActivityTouch(ctx, activityThreadId, { forceBroadcast: true })
    : undefined;
  let raw: unknown;
  try {
    // `startThread` is delivered through this generic passthrough on the
    // managed-loopback and browser legs. Wrap that one effect in the same
    // crash-aware receipt authority its dedicated route uses, keyed by the
    // client's stable command id and this session: a crash after dispatch
    // surfaces as the typed uncertain outcome and is never blindly repeated.
    // No reconcile hook exists for a start (no durable provider-acceptance
    // proof), so an unresolved receipt stays uncertain. Every other procedure
    // keeps the existing unwrapped passthrough semantics.
    if (name === "startThread") {
      // `name === "startThread"` already selected the start payload schema, so
      // the validated union narrows to the start payload here.
      const requested = parsedPayload as IpcProcedurePayload<"startThread">;
      const saved = requested.threadId
        ? await readDatabaseAsync("thread", [requested.threadId])
        : undefined;
      const {
        selection: startPayload,
        refusal,
        ownerChanged,
      } = resolveProviderRuntimeStart(
        requested,
        saved ?? undefined,
        requested.providerSwitch !== undefined,
      );
      if (refusal) {
        throw new RemoteHttpError(
          "unsupported_runtime_selection",
          refusal,
          ownerChanged ? 409 : 400,
        );
      }
      const principalId = ctx.security.requireBearerSession(req, []).session.sessionId;
      try {
        raw = await runRemoteCommand({
          commandId: remoteCommandId(req),
          route: `procedure:${name}`,
          principalId,
          requestPayload: requested,
          // A plain start has no effect before supervisor admission. A switch
          // retargets the durable row first, so a later refusal is uncertain.
          ...(startPayload.providerSwitch
            ? {}
            : { isPreEffectFailure: isPlainThreadStartPreEffectFailure }),
          operation: (markDispatched) => {
            if (startPayload.providerSwitch) {
              if (!startPayload.threadId) {
                throw new RemoteHttpError(
                  "thread_id_required",
                  "A provider switch requires an existing thread id.",
                  400,
                );
              }
              return applyRemoteThreadSwitch(
                ctx,
                { ...startPayload, threadId: startPayload.threadId },
                markDispatched,
                undefined,
                true,
              );
            }
            markDispatched();
            return ctx.options.callSupervisor("startThread", startPayload, {
              trustedUserPrompt: true,
            });
          },
        });
      } catch (error) {
        rethrowPlainThreadStartRefusal(error, startPayload.providerSwitch);
      }
    } else if (isProjectWatchProcedure(procedure)) {
      // The supervisor's project watcher is shared by every client; these
      // procedures go through the host's per-owner leases instead. The guard
      // narrows `procedure`, keeping `name` paired with its payload below.
      raw = await runProjectWatchProcedure(ctx, req, procedure, parsedPayload);
    } else {
      const trustedPrompt = name === "queueThreadFollowUp" || name === "editQueuedThreadFollowUp";
      raw = await ctx.options.callSupervisor(
        name,
        parsedPayload,
        trustedPrompt ? { trustedUserPrompt: true } : undefined,
      );
    }
    await finishActivityTouch?.();
  } catch (error) {
    throw mapSupervisorProcedureError(name, error);
  }
  let result: unknown;
  try {
    // `unknown` is explicit: the schema here is the supervisor allowlist's
    // result-schema union, and inference over that union is not stable — the
    // route's own return type is `unknown` anyway.
    result = parseRemoteProcedureResultValue<unknown>(resultSchema, raw);
  } catch {
    throw new RemoteHttpError(
      "invalid_procedure_result",
      `Procedure "${procedure}" returned a result that does not match its contract.`,
      500,
    );
  }
  // Desktop and browser refreshes use this passthrough directly, while native
  // interests use GitStateService. Both observations repair the host's saved links.
  if (
    observedProject &&
    observedLocation &&
    (await readDatabaseAsync("projectByLocation", [observedLocation]))?.id === observedProject.id
  ) {
    const { worktrees } = result as GitProjectSnapshotResult | GitWorktreeListResult;
    if (worktrees) {
      const changedIds = await dbReconcileProjectWorktrees(
        observedProject.id,
        worktrees,
        observation,
      );
      if (changedIds?.length) ctx.publishThreadsChanged(changedIds);
    }
  }
  return result;
}

/** The only procedures whose known domain error is mapped for remote clients. */
const FILE_SAVE_PROCEDURES = new Set<string>(["writeProjectFile", "writeExternalFile"]);

/**
 * Supervisor IPC preserves typed admission refusals and otherwise serializes
 * failures as plain `error.message` strings (see `handleSupervisorIpcFailure`).
 * Typed admission errors pass through for the central HTTP mapper. For the
 * editor-save procedures only, the save-conflict domain message is recognized
 * by exact equality with the canonical constant and re-emitted as an
 * actionable `409 file_save_conflict`. Every other failure is returned
 * untouched so `writeError` keeps redacting it as a generic 500; supervisor
 * internals must never leak through this boundary.
 */
/**
 * A new worktree requested without a placement lands where this host places
 * worktrees (its settings and the project's override), whichever client asked.
 */
function withHostWorktreePlacement<Name extends SupervisorProcedureName>(
  ctx: RemoteServerContext,
  name: Name,
  payload: IpcProcedurePayload<Name>,
): IpcProcedurePayload<Name> {
  if (name !== "gitAddWorktree") return payload;
  const add = payload as IpcProcedurePayload<"gitAddWorktree">;
  if (add.path !== undefined || add.worktreeRoot !== undefined) return payload;
  const placement = ctx.options.resolveWorktreePlacement?.(add.projectLocation);
  if (!placement) return payload;
  return {
    ...add,
    ...(placement.root ? { worktreeRoot: placement.root } : {}),
    ...(placement.omitRepoDir ? { worktreeOmitRepoDir: true } : {}),
  } as IpcProcedurePayload<Name>;
}

function mapSupervisorProcedureError(procedure: string, error: unknown): unknown {
  if (
    FILE_SAVE_PROCEDURES.has(procedure) &&
    error instanceof Error &&
    error.message === FILE_SAVE_CONFLICT_MESSAGE
  ) {
    return new RemoteHttpError("file_save_conflict", FILE_SAVE_CONFLICT_MESSAGE, 409);
  }
  return error;
}
