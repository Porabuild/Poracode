import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { controlledThreadLaunchSchema } from "@/shared/contracts/threadExecution";
import {
  assertIpcProcedureMapVersion,
  IPC_PROCEDURE_MAP_VERSION,
  ipcProcedureMap,
  ipcProcedureMapFingerprint,
  IpcProcedureMapVersionError,
  type IpcProcedureName,
} from "./procedureMap";
import { PREVIOUS_IPC_PROCEDURE_MAP_VERSION } from "../clientHostHop";
import { REMOTE_PROCEDURE_SPECS, isRemoteProcedure } from "../remote/procedures";

/**
 * Compat pin for the procedure map (V5 plan 2.6): `<version>:<sha256>`. ANY
 * change to the map's wire-visible shape (procedure added/removed, transport
 * changed) alters the hash and fails this suite, forcing the compat review
 * recorded on `IPC_PROCEDURE_MAP_VERSION`. The version itself only bumps for
 * changes an already-published peer cannot accept; additive names that every
 * peer loud-rejects by name may keep the version after that review.
 */
// V6 A.1: `probeTlsCertificateFingerprint` added (additive main-local name —
// every peer loud-rejects unknown names, so the version stays 1; the
// fingerprint moves to force exactly this review). Optional viewer preset on
// `refreshRemoteAccessPairing` is payload-only and does not change the map.
// V2 A2: `setRendererEventInterests` removed with the backend relay; the
// renderer's loopback WS reads its own registry, so the IPC sync is gone and
// the hop moved to 15 (a version-14 peer still speaks the removed procedure).
// Resource admission PHASE1: additive internal supervisor procedure
// `getResourceAdmissionStatus` (not in the remote allowlist and not part of
// any renderer call path). Every peer loud-rejects unknown names, so the map
// version stays 15; the fingerprint moved to force this review.
// V2 host correction: additive internal supervisor procedure
// `closeThreadConfirmed` (confirmed-retirement close used by host housekeeping;
// an older supervisor loud-rejects the name and the caller keeps the row). No
// existing name, payload, or transport changed, so the map version stays 15.
// V2 experiment writer retirement: `dbPersistExperimentState` removed — the
// renderer experiment store is a memory-only projection and the host
// experiment authority (capabilities.experiments v1) owns persistence. The
// renderer had no live caller left. A published hop-15 peer still dispatches
// the removed main-local name, so the hop moved 15→16 and the fingerprint
// moved with the removal (see `clientHostHop.test.ts` hop-15 regression).
// Optional session actions: two additive supervisor names. Enumeration is the
// capability query; callers invoke only listed ids and hide controls when an
// older peer rejects the query by name. Existing names/payloads are unchanged,
// so hop 16 remains compatible and the reviewed fingerprint moves.
// Selection-binding integration (remote13/hop17): the hop moved 16→17 for the
// checked invocation envelope (renderer-supplied version, asserted by main
// before dispatch). No procedure was added, removed, or re-transported, so the
// wire-visible fingerprint is unchanged — the version prefix moves to force
// exactly this review.
// Supervisor settings owner: additive internal supervisor procedure
// `confirmSupervisorSettingsEdits` (the backend settings authority's answer to
// a supervisor `settings-edits-requested` event; not in the remote allowlist,
// no renderer call path). Every peer loud-rejects unknown names and no
// existing name, payload, or transport changed, so hop 17 stays.
// Master integration: additive session-import supervisor names use the existing
// checked envelope. Older peers loud-reject unknown names; no existing name,
// transport or payload changed. Local filesystem import stays outside the remote
// allowlist, so hop 17 remains compatible after this explicit map review.
// Agent discovery cancellation: additive local supervisor name; older peers
// reject unknown names explicitly. Existing payloads, remote allowlist and
// persisted status shapes are unchanged, so hop 17 remains compatible.
// Schedule automation (remote14/hop18): run statuses and schedule payloads now
// include automation policies and typed results. Old readers have closed enums,
// so every client/host leg refuses the previous generation before dispatch.
// Evaluation helpers are additive host-only names; they never enter the remote
// procedure allowlist.
// Browser management adds only main-local procedure names and optional tab
// metadata. Existing payloads and transports remain valid; old peers reject
// unknown names before side effects, so hop 18 stays compatible. Browser import
// and decrypted passwords are intentionally absent from the remote allowlist.
// Guarded PR merges add a host-only name. Older supervisors reject that name;
// the remote allowlist and existing merge payload stay unchanged, so hop 18 stays compatible.
// Network access adds a main-local name. Existing names and payloads stay valid;
// older peers reject the new name before dispatch, so the hop version stays 18.
// Account-scoped forge reviews and watch saves use distinct additive names.
// Old peers reject them before effects; callers never retry an identity-scoped
// mutation through an older unscoped name, so the hop stays 18.
// Model-provider management adds one supervisor name, outside the remote
// allowlist. Existing peers reject unknown names before effects; hop 18 stays.
// Plugin catalogs/accounts add local supervisor names only. Older peers reject
// them before effects; existing payloads and the remote allowlist stay unchanged.
// Scoped authentication adds one supervisor-only name with a closed version-1
// start/cancel payload. Legacy authenticateAcpAgent is unchanged; old peers
// reject the new name before spawning. Remote allowlists and hop 18 stay valid.
// Controlled integration OAuth is another supervisor-only, closed version-1
// name. Legacy MCP/plugin payloads stay unchanged; old peers reject the new name
// before discovery. It is absent from the remote allowlist; hop 18 stays valid.
// Controlled thread execution is additive and supervisor-local. Its closed v1
// prepare/start/cancel envelope carries an opaque reservation id; old supervisors
// reject the distinct name before reservation or spawn. Existing thread payloads
// and remote allowlists are unchanged, so hop 18 remains compatible.
// Selected native status probing is a distinct supervisor-local v1 read. It
// neither triggers baseline discovery/auto-install nor alters cache versions.
// Older peers reject the new name; existing payloads/remote allowlists and hop 18 stay valid.
// Nonce-addressable reservations add a supervisor-only closed v1 name. Legacy
// execution control v1 and public allowlists stay unchanged; older peers reject
// the new name before reservation or spawn, so hop 18 remains compatible.
// Controlled request replies add only a supervisor-local name. Unknown names
// loud-refuse before launch; old control/reservation schemas and hop18 stay valid.
// Synced review marks, owned-comment edits and guides add capability-gated names.
// Existing shapes remain valid; older peers reject new names before effects.
// Review labels, reviewers, reactions, line-comment drafts, commit diffs, draft
// conversion and state lists add new names plus optional result fields and
// capabilities. Older peers reject the names before effects; hop 18 stays.
// Prompt rail: `dbGetThreadPromptIndex` is an additive read routed to the
// owning host through the remote IPC adapter (`thread-history-prompts`). An
// older main/host rejects the unknown name, and an older paired host answers
// 404 for the route, before any effect; the renderer treats both as "no index"
// (the rail shows the loaded transcript), so hop 18 stays compatible.
// Per-thread token usage adds one main-local database read name. Older peers
// reject the unknown name before any effect, existing names and payloads are
// unchanged, and it stays out of the remote allowlist, so hop 18 stays compatible.
// Agent config defaults: `getAgentConfigDefaults` is an additive supervisor-local,
// read-only name with a closed `{ agentKind }` request. It is outside the remote
// allowlist (the browser bridge answers empty), and an older supervisor rejects
// the name before effects; Settings treats that as "no config.toml hints", so
// hop 18 stays compatible.
// Hex voice is another additive supervisor-owned name. Old peers reject the
// unknown name before dispatch; existing payloads and the hop remain unchanged.
// Background PR polling adds a read name; old remote-14 hosts reject it by name,
// and the renderer falls back only on that typed refusal. Hop 18 remains compatible.
// Lightcode import retirement removes its main-local name; hop 19 rejects old callers.
// Locked Computer Use adds three main-local names (status, install,
// uninstall). Older peers reject unknown names before any effect, existing
// names and payloads are unchanged, and none enters the remote allowlist, so
// hop 19 stays compatible.
// Client draft imports/PDF previews add two same-bundle main-local names.
// Older dispatchers reject those names before I/O; public remote contracts and
// all existing payloads remain valid, so the hop stays unchanged.
// Link metadata adds a read-only supervisor name. Older peers reject the unknown
// name and clients keep their local labels, so hop 19 stays compatible.
// Thread transfer adds five supervisor-only Git names (`threadTransfer*`) that
// only the owning backend calls. Older supervisors reject unknown names before
// any effect, none enters the remote allowlist, and existing names and payloads
// are unchanged, so hop 19 stays compatible.
// Local port management adds two same-bundle main-local names. Older peers
// reject unknown names; no existing payload or remote allowlist changes.
// Poracode memory adds `memoryCommand` (main-local, not on the remote
// allowlist) and `generateMemoryText` (supervisor-local). Older peers reject
// both names before any effect. Existing payloads stay valid, so hop 19 stays.
// Workspace terminal control adds one scoped supervisor-only name. Older peers
// reject it before accessing a shell. Existing terminal transports stay valid.
// Batched worktree source-branch lookup adds one read-only supervisor name
// (`gitWorktreeSourceBranchBatch`); older hosts reject it by name with 403 and
// callers fall back to `gitGetWorktreeSourceBranch`, so hop 19 stays.
// Pooled MCP session identity adds one internal supervisor-only name
// (`resolveMcpSessionIdentity`, outside the remote allowlist); older supervisors
// reject the unknown name before lookup and callers fall back to unscoped ingress,
// so hop 19 stays compatible.
// Native OS emoji picker adds one additive main-local name (`showEmojiPanel`,
// outside the remote allowlist); older peers reject the unknown name before any
// effect and the menu only offers it on supported native shells, so hop 19 stays.
// Stale remote-tracking ref repair adds one supervisor-only name
// (`gitReconcileTrackingRef`, outside the remote allowlist) that only the owning
// host's git-state service calls. Older supervisors reject the unknown name before
// any effect and the caller treats that as "no repair", so hop 19 stays compatible.
// App-controls adds supervisor-only names. Older supervisors reject them
// before effects, and existing procedure payloads and transports are unchanged.
const gitTools = [
  "gitStagePaths",
  "gitGetLog",
  "gitGetRangeDiff",
  "ghGetWorkflowRunLog",
  "forgeAttachPrFiles",
  "forgeSetPrAutoMerge",
] as const;
// Merge queue & stacked PRs: 6 additive supervisor-backed forge procedures.
// Older peers reject unknown names before side effects and all new fields are
// optional, so hop 19 stays compatible after this map review.
const mergeQueueAndStackProcedures = [
  "forgeEnqueuePr",
  "forgeDequeuePr",
  "forgeGetPrStack",
  "forgeLinkPrStack",
  "forgeRestackPr",
  "forgeMergePrStack",
] as const;
// Multi-repository projects: 11 additive supervisor-backed procedures. Older
// peers reject unknown names before side effects. Existing payloads gained only
// optional fields that name repositories of the same host, so hop 19 stays
// compatible after this map review.
const repositoryProcedures = [
  "listProjectRepositories",
  "updateProjectRepository",
  "addProjectRepository",
  "removeProjectRepository",
  "createProjectFromFolders",
  "listWorktreeRepositories",
  "inspectWorktreeRemoval",
  "createRepositoryWorktree",
  "addWorktreeRepositories",
  "moveThreadToRepositoryWorktree",
  "restoreRepositoryBranch",
] as const;
const repositoryScopes: Record<(typeof repositoryProcedures)[number], string> = {
  listProjectRepositories: "session:read",
  updateProjectRepository: "projects:manage",
  addProjectRepository: "projects:manage",
  removeProjectRepository: "projects:manage",
  createProjectFromFolders: "projects:manage",
  listWorktreeRepositories: "session:read",
  inspectWorktreeRemoval: "session:read",
  createRepositoryWorktree: "session:operate",
  addWorktreeRepositories: "session:operate",
  moveThreadToRepositoryWorktree: "session:operate",
  restoreRepositoryBranch: "session:operate",
};
const beforeWslProjectParent = (line: string) => !line.startsWith("resolveWslProjectParent:");
const beforeRepositories = (line: string) =>
  beforeWslProjectParent(line) && !repositoryProcedures.some((name) => line.startsWith(name + ":"));
const beforeGitTools = (line: string) => !gitTools.some((name) => line.startsWith(name + ":"));
const beforeMergeQueueAndStacks = (line: string) =>
  beforeRepositories(line) &&
  !mergeQueueAndStackProcedures.some((name) => line.startsWith(name + ":"));
const HOP_PIN = `${IPC_PROCEDURE_MAP_VERSION}:6e21f17ea40c3336211c381d026f98e80649b0006cc4e1ec5dacc6b827d2ebf4`;

const preWorkspaceTerminalMap = (line: string) =>
  beforeGitTools(line) &&
  beforeMergeQueueAndStacks(line) &&
  !/^(controlWorkspaceTerminal|appThreadRequests|gitWorktreeSourceBranchBatch|resolveMcpSessionIdentity|showEmojiPanel|gitReconcileTrackingRef):/u.test(
    line,
  );

describe("IPC procedure map versioning", () => {
  it("adds a local WSL folder probe without changing existing procedures", () => {
    const previous = ipcProcedureMapFingerprint()
      .split("\n")
      .filter(beforeWslProjectParent)
      .join("\n");
    expect(createHash("sha256").update(previous).digest("hex")).toBe(
      "943be2a9c19981293c0bf33a5770088db1fbf0be9c41cfb45165a72ef1561a95",
    );
    expect(ipcProcedureMap.resolveWslProjectParent.transport).toBe("supervisor");
    expect(isRemoteProcedure("resolveWslProjectParent")).toBe(false);
  });

  it("keeps the previous map intact and Git tool procedures off remote transports", () => {
    const previous = ipcProcedureMapFingerprint()
      .split("\n")
      .filter(beforeGitTools)
      .filter(beforeMergeQueueAndStacks)
      .join("\n");
    expect(createHash("sha256").update(previous).digest("hex")).toBe(
      "84f948f99b5e14674dbf4d2d95aaade77b1bfdee16038daa4f1e8b42184ee818",
    );
    for (const name of gitTools) {
      expect(ipcProcedureMap[name].transport).toBe("supervisor");
      expect(isRemoteProcedure(name)).toBe(false);
    }
  });
  it("preserves earlier procedures and keeps live request reply custody on the supervisor", () => {
    const prior = ipcProcedureMapFingerprint()
      .split("\n")
      .filter(beforeGitTools)
      .filter(beforeMergeQueueAndStacks)
      .filter(
        (line) =>
          !/^(appThreadRequests|gitWorktreeSourceBranchBatch|resolveMcpSessionIdentity|showEmojiPanel|gitReconcileTrackingRef):/u.test(
            line,
          ),
      )
      .join("\n");
    expect(createHash("sha256").update(prior).digest("hex")).toBe(
      "2baa89a686dc74f6a2f2dd2acf8cd4a778a958590e754969eb8e014cdb62dad9",
    );
    expect(ipcProcedureMap.appThreadRequests.transport).toBe("supervisor");
    expect(isRemoteProcedure("appThreadRequests")).toBe(false);
    expect(ipcProcedureMap.resolveMcpSessionIdentity.transport).toBe("supervisor");
    expect(isRemoteProcedure("resolveMcpSessionIdentity")).toBe(false);
    expect(ipcProcedureMap.showEmojiPanel.transport).toBe("main-local");
    expect(isRemoteProcedure("showEmojiPanel")).toBe(false);
  });
  it("preserves the pre-ports map while keeping port termination off remote transports", () => {
    const previous = ipcProcedureMapFingerprint()
      .split("\n")
      .filter(preWorkspaceTerminalMap)
      .filter(
        (line) => !/^(listLocalPorts|closeLocalPort|memoryCommand|generateMemoryText):/.test(line),
      )
      .join("\n");
    expect(createHash("sha256").update(previous).digest("hex")).toBe(
      "e7d56779b0a1910e7bf1b1e1a877255af172c66dec31b92512f223dc7250f2c9",
    );
    for (const name of ["listLocalPorts", "closeLocalPort"] as const) {
      expect(ipcProcedureMap[name].transport).toBe("main-local");
      expect(isRemoteProcedure(name)).toBe(false);
    }
    const schema = ipcProcedureMap.closeLocalPort.payloadSchema;
    expect(schema.safeParse({ port: 3000 }).success).toBe(false);
    expect(
      schema.safeParse({ port: 3000, address: "127.0.0.1", pid: 4, processStartedAt: "old" })
        .success,
    ).toBe(false);
    expect(
      schema.safeParse({ port: 3000, address: "127.0.0.1", pid: 1234, processStartedAt: "old" })
        .success,
    ).toBe(true);
  });

  it("the pre-memory procedure map keeps its fingerprint and local transports", () => {
    const previous = ipcProcedureMapFingerprint()
      .split("\n")
      .filter(preWorkspaceTerminalMap)
      .filter((line) => !/^(memoryCommand|generateMemoryText):/.test(line))
      .join("\n");
    expect(createHash("sha256").update(previous).digest("hex")).toBe(
      "faa92559ca82d8af9dd1a5c87e7832d9000b326519f2ee986ec4b05727bf47c1",
    );
    expect(ipcProcedureMap.memoryCommand.transport).toBe("main-local");
    expect(ipcProcedureMap.generateMemoryText.transport).toBe("supervisor");
  });

  it("isRemoteProcedure rejects memoryCommand", () => {
    expect(isRemoteProcedure("memoryCommand")).toBe(false);
  });

  it("isRemoteProcedure rejects generateMemoryText", () => {
    expect(isRemoteProcedure("generateMemoryText")).toBe(false);
  });

  it("preserves the previous map and keeps scoped terminal control supervisor-only", () => {
    const previous = ipcProcedureMapFingerprint()
      .split("\n")
      .filter(preWorkspaceTerminalMap)
      .join("\n");
    expect(createHash("sha256").update(previous).digest("hex")).toBe(
      "33c7cbfa7f7f3db692bbce4db2377b5a50f1beec400f2d4a93d12cada6eb5f23",
    );
    const procedure = ipcProcedureMap.controlWorkspaceTerminal;
    const payload = {
      version: 1,
      projectLocation: { kind: "posix", path: "/fixture" },
      terminalId: "shell:one",
      command: { action: "write", data: "pwd\r" },
    };
    expect(procedure.transport).toBe("supervisor");
    expect(isRemoteProcedure("controlWorkspaceTerminal")).toBe(false);
    expect(procedure.payloadSchema.parse(payload)).toEqual(payload);
    expect(procedure.payloadSchema.safeParse({ ...payload, version: 2 }).success).toBe(false);
    expect(
      procedure.payloadSchema.safeParse({ ...payload, command: { action: "start" } }).success,
    ).toBe(false);
  });
  it("routes Hex voice through the supervisor as an additive procedure", () => {
    expect(ipcProcedureMap.hexVoice.transport).toBe("supervisor");
    expect(
      ipcProcedureMap.hexVoice.payloadSchema.safeParse({ action: "list", language: "en" }).success,
    ).toBe(true);
  });

  it("keeps nonce reservations local, closed and distinct from legacy execution control", () => {
    const procedure = ipcProcedureMap.reserveThreadExecution;
    expect(procedure.transport).toBe("supervisor");
    expect(isRemoteProcedure("reserveThreadExecution")).toBe(false);
    const payload = {
      version: 1,
      action: "prepare",
      operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      threadId: "thread",
    };
    expect(procedure.payloadSchema.parse(payload)).toEqual(payload);
    const oldReply = {
      version: 1,
      operationId: payload.operationId,
      threadId: payload.threadId,
      state: "prepared",
    };
    expect(procedure.resultSchema!.parse(oldReply)).toEqual(oldReply);
    expect(procedure.resultSchema!.safeParse({ ...oldReply, version: 2 }).success).toBe(false);
    expect(ipcProcedureMap.controlThreadExecution.payloadSchema.safeParse(payload).success).toBe(
      false,
    );
    for (const change of [
      { version: 2 },
      { signal: {} },
      { operationId: "invalid" },
      { action: "start" },
      { agentKind: "foreign" },
    ])
      expect(procedure.payloadSchema.safeParse({ ...payload, ...change }).success).toBe(false);
  });
  it("keeps native selected probes local and refuses future, WSL or widened inputs", () => {
    const procedure = ipcProcedureMap.probeSelectedAgent;
    expect(procedure.transport).toBe("supervisor");
    expect(isRemoteProcedure("probeSelectedAgent")).toBe(false);
    expect(procedure.payloadSchema.parse({ version: 1, agentKind: "selected" })).toEqual({
      version: 1,
      agentKind: "selected",
    });
    for (const input of [
      { version: 2 },
      { wslDistro: "Other" },
      { scope: { agentKinds: ["foreign"] } },
      { credentialKey: "foreign" },
    ])
      expect(
        procedure.payloadSchema.safeParse({ version: 1, agentKind: "selected", ...input }).success,
      ).toBe(false);
  });
  it("keeps controlled execution local and refuses future or widened envelopes", () => {
    const requests = ipcProcedureMap.controlledThreadRequest;
    expect(requests.transport).toBe("supervisor");
    expect(isRemoteProcedure("controlledThreadRequest")).toBe(false);
    const qualify = {
      version: 2,
      action: "qualify",
      operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      threadId: "thread",
    };
    expect(requests.payloadSchema.safeParse(qualify).success).toBe(true);
    for (const extra of [
      { version: 1 },
      { version: 3 },
      { signal: {} },
      { response: {} },
      { credentialKey: "foreign" },
    ])
      expect(requests.payloadSchema.safeParse({ ...qualify, ...extra }).success).toBe(false);
    const answer = { ...qualify, action: "respond", requestId: "ask", response: {} };
    expect(requests.payloadSchema.safeParse(answer).success).toBe(false);
    expect(
      requests.payloadSchema.safeParse({
        ...answer,
        requestToken: "a17686b0-0441-4df4-b40b-fbd58bbce2d5",
      }).success,
    ).toBe(true);
    const procedure = ipcProcedureMap.controlThreadExecution;
    expect(procedure.transport).toBe("supervisor");
    expect(isRemoteProcedure("controlThreadExecution")).toBe(false);
    const prepare = { version: 2, action: "prepare", threadId: "thread" };
    expect(procedure.payloadSchema.safeParse(prepare).success).toBe(true);
    for (const input of [
      { ...prepare, version: 1 },
      { ...prepare, version: 3 },
      { ...prepare, operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d" },
      { ...prepare, signal: {} },
      { ...prepare, action: "replace" },
    ])
      expect(procedure.payloadSchema.safeParse(input).success).toBe(false);
    expect(
      procedure.payloadSchema.safeParse({ version: 2, action: "cancel", operationId: "not-a-uuid" })
        .success,
    ).toBe(false);
    expect(
      procedure.payloadSchema.safeParse({
        version: 2,
        action: "cancel",
        operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
        threadId: "foreign",
      }).success,
    ).toBe(false);
  });
  it("rejects v1 controlled starts on the new boundary and v2 starts on the v1 boundary", () => {
    const operationId = "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d";
    const launch = {
      threadId: "thread",
      agentKind: "fixture",
      projectLocation: { kind: "posix", path: "/fixture" },
      config: { model: "model" },
      prompt: "",
      initialSize: { cols: 80, rows: 24 },
    };
    const v1 = z.strictObject({
      version: z.literal(1),
      action: z.literal("start"),
      operationId: z.uuid(),
      launch: controlledThreadLaunchSchema,
    });
    const oldRequest = { version: 1, action: "start", operationId, launch };
    const nextRequest = {
      ...oldRequest,
      version: 2,
      executionIdentity: {
        operationSeq: 1,
        executionGenerationId: operationId,
        leaseId: "29d45701-4ff7-4e31-b9ed-d9a80cb1bf7b",
        scopeKey: "thread",
      },
    };
    const current = ipcProcedureMap.controlThreadExecution.payloadSchema;
    expect(v1.safeParse(oldRequest).success).toBe(true);
    expect(v1.safeParse(nextRequest).success).toBe(false);
    expect(current.safeParse(oldRequest).success).toBe(false);
    expect(current.safeParse(nextRequest).success).toBe(true);
    expect(
      current.safeParse({
        ...nextRequest,
        launch: { ...launch, executionIdentity: nextRequest.executionIdentity },
      }).success,
    ).toBe(false);
  });
  it("keeps integration OAuth control local and refuses unknown versions or credential selectors", () => {
    expect(isRemoteProcedure("controlMcpAuthentication")).toBe(false);
    const procedure = ipcProcedureMap.controlMcpAuthentication;
    expect(procedure.transport).toBe("supervisor");
    const start = {
      version: 1,
      action: "start",
      operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      target: {
        scope: "plugin-service",
        pluginName: "fixture",
        serverName: "tools",
        label: "Work",
      },
    };
    expect(procedure.payloadSchema.safeParse(start).success).toBe(true);
    expect(procedure.payloadSchema.safeParse({ ...start, version: 2 }).success).toBe(false);
    expect(procedure.payloadSchema.safeParse({ ...start, signal: {} }).success).toBe(false);
    expect(
      procedure.payloadSchema.safeParse({
        ...start,
        target: { ...start.target, credentialKey: "private" },
      }).success,
    ).toBe(false);
    expect(
      procedure.payloadSchema.safeParse({
        version: 1,
        action: "cancel",
        operationId: start.operationId,
        target: start.target,
      }).success,
    ).toBe(false);
  });
  it("keeps scoped authentication local and refuses future/extended control envelopes", () => {
    expect(isRemoteProcedure("controlAcpAuthentication")).toBe(false);
    const procedure = ipcProcedureMap.controlAcpAuthentication;
    expect(procedure.transport).toBe("supervisor");
    const start = {
      version: 1,
      action: "start",
      operationId: "d41082c9-a0ae-49cd-a9e4-8ee7bce11f3d",
      agentKind: "fixture",
      methodId: "approval",
    };
    expect(procedure.payloadSchema.safeParse(start).success).toBe(true);
    expect(procedure.payloadSchema.safeParse({ ...start, version: 2 }).success).toBe(false);
    expect(procedure.payloadSchema.safeParse({ ...start, signal: {} }).success).toBe(false);
    expect(
      procedure.payloadSchema.safeParse({
        version: 1,
        action: "cancel",
        operationId: start.operationId,
        agentKind: "other",
      }).success,
    ).toBe(false);
    expect(
      ipcProcedureMap.authenticateAcpAgent.payloadSchema.safeParse({
        agentKind: "fixture",
        methodId: "approval",
      }).success,
    ).toBe(true);
  });
  it("exposes agent settings procedures to read-scoped or operate-scoped remote clients", () => {
    for (const [name, scope] of [
      ["getAgentConfigDefaults", "session:read"],
      ["getNativeMcpSetup", "session:read"],
      ["applyNativeMcpSetup", "session:operate"],
      ["reloadAgentMcpServers", "session:operate"],
      ["getAgentHookPluginStatuses", "session:read"],
      ["installAgentHookPlugin", "session:operate"],
      ["uninstallAgentHookPlugin", "session:operate"],
      ["manageAgentPlugins", "session:operate"],
      ["manageAgentCredentials", "session:operate"],
      ["manageModelProviders", "session:operate"],
    ] as const) {
      expect(ipcProcedureMap[name].transport).toBe("supervisor");
      expect(isRemoteProcedure(name)).toBe(true);
      expect(REMOTE_PROCEDURE_SPECS[name].scope).toBe(scope);
      expect(REMOTE_PROCEDURE_SPECS[name].owner).toBe("desktop");
    }
    expect(REMOTE_PROCEDURE_SPECS.manageAgentPlugins.timeout).toBe("long");
  });

  it("exposes plugin listing to read-scoped and catalog/account custody to operate-scoped remote clients", () => {
    for (const [name, scope] of [
      ["listPlugins", "session:read"],
      ["refreshPlugins", "session:read"],
      ["pluginCatalog", "session:operate"],
      ["pluginAccounts", "session:operate"],
    ] as const) {
      expect(ipcProcedureMap[name].transport).toBe("supervisor");
      expect(isRemoteProcedure(name)).toBe(true);
      expect(REMOTE_PROCEDURE_SPECS[name].scope).toBe(scope);
    }
    expect(REMOTE_PROCEDURE_SPECS.pluginCatalog.timeout).toBe("long");
  });

  it("keeps guarded merges internal and requires their expected head", () => {
    expect(isRemoteProcedure("ghMergePrAtHead")).toBe(false);
    expect(ipcProcedureMap.ghMergePrAtHead.transport).toBe("supervisor");
    expect(
      ipcProcedureMap.ghMergePrAtHead.payloadSchema.safeParse({
        projectLocation: { kind: "posix", path: "/repo" },
        prNumber: 12,
      }).success,
    ).toBe(false);
  });

  it("keeps device-local draft reads and PDF staging out of the public remote allowlist", () => {
    for (const name of ["readClientDraftFile", "browserPreviewClientPdf"] as const) {
      expect(isRemoteProcedure(name)).toBe(false);
      expect(ipcProcedureMap[name].transport).toBe("main-local");
    }
  });

  it("registers additive repository procedures on the supervisor with explicit scopes", () => {
    const previous = ipcProcedureMapFingerprint().split("\n").filter(beforeRepositories).join("\n");
    expect(createHash("sha256").update(previous).digest("hex")).toBe(
      "9b06523b410682a74714bdb668ea20cc0221dd17f72cad44ce49fbe1beacdb9a",
    );
    for (const name of repositoryProcedures) {
      expect(ipcProcedureMap[name].transport).toBe("supervisor");
      expect(isRemoteProcedure(name)).toBe(true);
      expect(REMOTE_PROCEDURE_SPECS[name].scope).toBe(repositoryScopes[name]);
    }
  });

  it("registers additive merge-queue and stack forge procedures on the supervisor with explicit scopes", () => {
    for (const [name, scope] of [
      ["forgeEnqueuePr", "session:operate"],
      ["forgeDequeuePr", "session:operate"],
      ["forgeGetPrStack", "session:read"],
      ["forgeLinkPrStack", "session:operate"],
      ["forgeRestackPr", "session:operate"],
      ["forgeMergePrStack", "session:operate"],
    ] as const) {
      expect(ipcProcedureMap[name].transport).toBe("supervisor");
      expect(isRemoteProcedure(name)).toBe(true);
      expect(REMOTE_PROCEDURE_SPECS[name].scope).toBe(scope);
    }
  });

  it("keeps the procedure-map fingerprint pinned so any map change forces a compat review", () => {
    const sha256 = createHash("sha256").update(ipcProcedureMapFingerprint()).digest("hex");
    expect(`${IPC_PROCEDURE_MAP_VERSION}:${sha256}`).toBe(HOP_PIN);
  });

  it("fingerprints are deterministic, order-independent, and cover every procedure", () => {
    const fingerprint = ipcProcedureMapFingerprint();
    expect(fingerprint).toBe(ipcProcedureMapFingerprint());
    const lines = fingerprint.split("\n");
    expect(lines).toEqual([...lines].sort());
    expect(lines).toHaveLength(Object.keys(ipcProcedureMap).length);
    for (const line of lines) {
      const separator = line.lastIndexOf(":");
      const name = line.slice(0, separator) as IpcProcedureName;
      const transport = line.slice(separator + 1);
      expect(ipcProcedureMap[name].transport).toBe(transport);
    }
  });

  it("accepts the current version", () => {
    expect(() => assertIpcProcedureMapVersion(IPC_PROCEDURE_MAP_VERSION)).not.toThrow();
  });

  it("rejects a legacy peer that cannot declare a version, typed", () => {
    // Old-reader test: a peer built before the map carried a version declares
    // nothing (undefined on the wire). It must be refused typed — never
    // accepted with guessed semantics and never dropped silently.
    const caught = (() => {
      try {
        assertIpcProcedureMapVersion(undefined);
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(caught).toBeInstanceOf(IpcProcedureMapVersionError);
    const mismatch = caught as IpcProcedureMapVersionError;
    expect(mismatch).toBeInstanceOf(Error);
    expect(mismatch.name).toBe("IpcProcedureMapVersionError");
    expect(mismatch.peerVersion).toBe(0);
    expect(mismatch.localVersion).toBe(IPC_PROCEDURE_MAP_VERSION);
    expect(mismatch.message).toContain("peer 0");
  });

  it("rejects the previously published IPC map version after the hop collapse", () => {
    expect(() => assertIpcProcedureMapVersion(PREVIOUS_IPC_PROCEDURE_MAP_VERSION)).toThrow(
      IpcProcedureMapVersionError,
    );
  });

  it("rejects older and newer peers typed", () => {
    expect(() => assertIpcProcedureMapVersion(IPC_PROCEDURE_MAP_VERSION - 1)).toThrow(
      IpcProcedureMapVersionError,
    );
    expect(() => assertIpcProcedureMapVersion(IPC_PROCEDURE_MAP_VERSION + 1)).toThrow(
      IpcProcedureMapVersionError,
    );
    expect(() => assertIpcProcedureMapVersion(999)).toThrow(IpcProcedureMapVersionError);
  });

  it("rejects malformed declarations typed", () => {
    for (const malformed of [null, "1", -1, 1.5, Number.NaN, {}]) {
      expect(() => assertIpcProcedureMapVersion(malformed)).toThrow(IpcProcedureMapVersionError);
    }
  });
});
