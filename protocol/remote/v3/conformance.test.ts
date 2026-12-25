import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  decodeTerminalBaseline,
  buildTerminalWatchResultMessage,
  readyResultFromSnapshot,
  canAppendTerminalCursorRange,
} from "../../../src/shared/remote/terminalCursorSync";
import { runtimeEventSchema } from "../../../src/shared/contracts/runtimeEvent";
import {
  PORACODE_REMOTE_PROTOCOL_VERSION,
  REMOTE_COMMAND_ID_HEADER,
  REMOTE_STANDARD_SCOPES,
  filterKnownRemoteAccessScopes,
  remoteAccessTokenResultSchema,
  remoteEnvironmentDescriptorSchema,
  remoteShellSnapshotSchema,
  remoteThreadSnapshotSchema,
  remoteTokenExchangePayloadSchema,
  remoteWebSocketClientMessageSchema,
  remoteWebSocketServerMessageSchema,
  TERMINAL_CURSOR_SYNC_VERSION,
  TERMINAL_CURSOR_SYNC_V2_VERSION,
} from "../../../src/shared/remote/protocol";
import { REMOTE_HTTP_ROUTES } from "../../../src/shared/remote/contract/routes";
import { readRemoteImageRef, remoteImageRefPath } from "../../../src/shared/remote/imageRef";
import { isRemoteOmittedField } from "../../../src/shared/remote/omittedPayload";
import { REMOTE_PROCEDURE_SPECS } from "../../../src/shared/remote/procedures";

const contractDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = join(contractDirectory, "../../..");

function readJson(name: string): unknown {
  return JSON.parse(readFileSync(join(contractDirectory, name), "utf8")) as unknown;
}

function readSource(relativePath: string): string {
  return readFileSync(join(repositoryRoot, relativePath), "utf8");
}

function readProtocolSource(): string {
  const protocolDir = join(repositoryRoot, "src/shared/remote/protocol");
  const parts = [
    readSource("src/shared/remote/protocol.ts"),
    ...readdirSync(protocolDir)
      .filter((name) => name.endsWith(".ts"))
      .sort()
      .map((name) => readFileSync(join(protocolDir, name), "utf8")),
  ];
  return parts.join("\n");
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort((left, right) => left.localeCompare(right));
}

const routeSchema = z
  .object({
    id: z.string().min(1),
    method: z.enum(["GET", "POST", "DELETE"]),
    path: z.string().startsWith("/"),
    auth: z.enum(["public", "pairing-token", "bearer", "bearer-or-query", "forward-enter-token"]),
    scopes: z.array(z.string().min(1)),
    scopeResolution: z.literal("procedure-defined").optional(),
    queryParameters: z.array(z.string().min(1)).optional(),
    legacy: z.boolean().optional(),
    idempotency: z
      .enum([
        "command-id-header",
        "command-id-header-for-start-kind",
        "command-id-header-unless-ensure-running",
        "command-id-header-for-start-and-catalog-kinds",
        "command-id-header-for-catalog-kinds",
      ])
      .optional(),
  })
  .strict();

const procedureSchema = z
  .object({
    name: z.string().min(1),
    scope: z.string().min(1),
    owner: z.enum([
      "none",
      "projectLocation",
      "worktreeLocation",
      "location",
      "parentLocation",
      "runtime",
      "optionalProjectLocation",
      "skillLocations",
      "thread",
      "project",
      "terminal",
      "desktop",
    ]),
    timeout: z.literal("long").optional(),
  })
  .strict();

const manifestSchema = z
  .object({
    formatVersion: z.literal(1),
    contract: z.literal("poracode.remote"),
    protocolVersion: z.number().int().positive(),
    wireFormat: z
      .object({
        http: z.literal("application/json"),
        webSocket: z.literal("json-text-frames"),
        webSocketPath: z.literal("/ws"),
        webSocketQueryParameters: z.array(z.string().min(1)),
        commandIdHeader: z.string().min(1),
      })
      .strict(),
    compatibility: z
      .object({
        versionPolicy: z.literal("exact"),
        minimumAcceptedProtocolVersion: z.number().int().positive(),
        maximumAcceptedProtocolVersion: z.number().int().positive(),
        unknownObjectFields: z.literal("ignore"),
        unknownAdvertisedScopes: z.literal("filter"),
        unknownClientRequestedScopes: z.literal("reject"),
        unknownWebSocketEventPayloads: z.literal("accept-envelope-and-ignore-unknown-event"),
        endpointPathPolicy: z.literal("append-to-preserved-base-path"),
        discoveryFallback: z.array(z.string().startsWith("/")),
        sequencePolicy: z
          .object({
            snapshotSeqIsLastAppliedEvent: z.literal(true),
            sendZeroLastSeenSeq: z.literal(true),
            missingReplayWindow: z.literal("resync-required"),
            serverSequenceRegression: z.literal("resync-required"),
          })
          .strict(),
        terminalOutput: z
          .object({
            replayable: z.literal(false),
            reconnectRecovery: z.literal("fetch-thread-scrollback-then-watch"),
            cursorSync: z
              .object({
                capability: z.literal("terminalCursorSync"),
                versions: z.array(z.number().int().positive()).min(1),
                optIn: z.literal(true),
                reliableCongestion: z.literal("disconnect"),
                legacyCongestion: z.literal("lossy-skip"),
                v2: z
                  .object({
                    baselineDelivery: z.literal("chunked"),
                    chunkByteBounds: z.object({
                      min: z.number().int().positive(),
                      max: z.number().int().positive(),
                      default: z.number().int().positive(),
                    }),
                    windowByteBounds: z.object({
                      min: z.number().int().positive(),
                      max: z.number().int().positive(),
                      default: z.number().int().positive(),
                    }),
                    ackMessages: z.literal(true),
                    resume: z.literal("generation-and-cursor"),
                    controlFrameBypass: z.literal("half-window"),
                  })
                  .strict()
                  .optional(),
              })
              .strict()
              .optional(),
          })
          .strict(),
        pairingCredential: z
          .object({
            singleUse: z.literal(true),
            transport: z.literal("url-fragment-or-request-body"),
          })
          .strict(),
        // Desktop-internal loopback stream (V5 plan 2.5): the admission-gated
        // second replayable sequence only the co-located desktop renderer
        // consumes.
        desktopInternalStream: z
          .object({
            admission: z.literal("loopback-origin-upgrade-opt-in"),
            optInParameter: z.string().min(1),
            resumeCursorParameter: z.string().min(1),
            serverMessages: z.array(z.string().min(1)).min(1),
            replayable: z.literal(true),
            sequencePolicy: z.object({
              independentOfSharedEventSeq: z.literal(true),
              snapshotSeqIsLastAppliedEvent: z.literal(false),
              sendZeroLastSeenSeq: z.literal(true),
              missingReplayWindow: z.literal("resync-required"),
              serverSequenceRegression: z.literal("resync-required"),
            }),
            externalVisibility: z.literal("never"),
          })
          .strict(),
      })
      .strict(),
    scopes: z.array(z.string().min(1)),
    httpRoutes: z.array(routeSchema),
    procedures: z.array(procedureSchema),
    webSocket: z
      .object({
        clientMessages: z.array(z.string().min(1)),
        serverMessages: z.array(z.string().min(1)),
        replayableEventTypes: z.array(z.string().min(1)),
        runtimeEventTypes: z.array(z.string().min(1)),
        outOfBandMessages: z.array(z.string().min(1)),
      })
      .strict(),
  })
  .strict();

const manifest = manifestSchema.parse(readJson(join("generated", "manifest.json")));

const EXPECTED_PROCEDURE_NAMES = [
  "hexVoice",
  "getProviderUsage",
  "getAvailableWindowsShells",
  "refreshProviderUsage",
  "resolveLinkMetadata",
  "listImportableSessions",
  "getLatestAgentVersion",
  "resolveAgentAccount",
  "getAgentConfigDefaults",
  "getNativeMcpSetup",
  "applyNativeMcpSetup",
  "reloadAgentMcpServers",
  "getAgentHookPluginStatuses",
  "installAgentHookPlugin",
  "uninstallAgentHookPlugin",
  "manageAgentPlugins",
  "manageAgentCredentials",
  "manageModelProviders",
  "refreshAgentStatuses",
  "listAcpRegistry",
  "installAcpRegistryAgent",
  "removeAcpRegistryAgent",
  "updateAgentBinary",
  "updateAcpRegistryAgent",
  "setAcpRegistryAgentAuth",
  "authenticateAcpAgent",
  "logoutAcpAgent",
  "listThreadSessionActions",
  "invokeThreadSessionAction",
  "rollbackThreadConversation",
  "queueThreadFollowUp",
  "removeQueuedThreadFollowUp",
  "reorderQueuedThreadFollowUp",
  "editQueuedThreadFollowUp",
  "steerQueuedThreadFollowUp",
  "pauseThreadFollowUps",
  "resumeThreadFollowUps",
  "getThreadFollowUpQueue",
  "createFileCheckpoint",
  "finalizeFileCheckpoint",
  "listFileCheckpoints",
  "restoreFileCheckpoint",
  "subagentSubscribe",
  "subagentUnsubscribe",
  "stageThreadInput",
  "workflowGetRun",
  "workflowAgentChat",
  "controlMcpApp",
  "scanSkills",
  "listSkillMarketplace",
  "setSkillEnabled",
  "deleteSkill",
  "importSkills",
  "installMarketplaceSkill",
  "listPlugins",
  "refreshPlugins",
  "pluginCatalog",
  "pluginAccounts",
  "discoverExternalMcpServers",
  "probeMcpServer",
  "getMcpOauthStatus",
  "beginMcpServerOauth",
  "waitMcpServerOauth",
  "clearMcpServerOauth",
  "searchProjectFiles",
  "listProjectTree",
  "browseHostDirectory",
  "searchProjectTree",
  "readProjectFile",
  "readAbsoluteFile",
  "readExternalFile",
  "writeProjectFile",
  "writeExternalFile",
  "createProjectEntry",
  "renameProjectEntry",
  "moveProjectEntry",
  "deleteProjectEntry",
  "detectSetupScript",
  "getGitStatus",
  "getGitDiff",
  "getGitDiffBatch",
  "getGitFileContent",
  "gitListBranches",
  "gitListWorktrees",
  "gitProjectSnapshot",
  "gitWorktreeStatusBatch",
  "gitGetWorktreeSourceBranch",
  "gitWorktreeSourceBranchBatch",
  "gitGetWorktreeOwner",
  "ghCheckAvailable",
  "ghGetPrForBranch",
  "ghPollPullRequests",
  "ghListPrs",
  "forgeGetRepository",
  "forgeGetPrViewedFiles",
  "forgeGetPrReviewGuide",
  "forgeWritePrReviewGuide",
  "forgeSetPrFileViewed",
  "forgeEditPrComment",
  "forgeGetPrForBranch",
  "forgeListPrs",
  "forgeListPullRequests",
  "forgeGetPrChecks",
  "forgeGetPrFiles",
  "forgeGetPrDiff",
  "forgeGetPrDetails",
  "forgeGetPrReviewComments",
  "forgeListPullRequestsInState",
  "forgeListPrLabelCandidates",
  "forgeListPrReviewerCandidates",
  "forgeGetPrCommitDiff",
  "ghListPullRequests",
  "ghGetPrChecks",
  "ghGetPrFiles",
  "ghGetPrDiff",
  "ghGetPrDetails",
  "ghGetPrReviewComments",
  "ghListAccounts",
  "ghListRepos",
  "ghListWorkflows",
  "ghListWorkflowRuns",
  "ghGetWorkflowRun",
  "ghGetWorkflowDefinition",
  "gitStage",
  "gitUnstage",
  "gitRevert",
  "gitStageAll",
  "gitUnstageAll",
  "gitRevertAll",
  "gitCommit",
  "gitInit",
  "gitAddRemote",
  "generateCommitMessage",
  "generateTitle",
  "generatePrSummary",
  "gitFetch",
  "gitPull",
  "gitPullRebase",
  "gitPush",
  "gitSync",
  "gitSyncRebase",
  "gitSwitchBranch",
  "gitDeleteBranch",
  "gitAddWorktree",
  "gitRemoveWorktree",
  "gitPruneWorktrees",
  "gitMergeToSource",
  "gitPullFromSource",
  "gitAbortMerge",
  "gitFinishMerge",
  "ghCreatePr",
  "forgeCreatePr",
  "forgeMergePr",
  "forgeMergePrAtHead",
  "forgeClosePr",
  "forgeReopenPr",
  "forgeMarkPrReady",
  "forgeSubmitPrReview",
  "forgeUpdatePrBranch",
  "forgePostPrComment",
  "forgeEditPr",
  "forgeSetPrLabels",
  "forgeRequestPrReviewers",
  "forgeConvertPrToDraft",
  "forgeSetPrReaction",
  "forgeSubmitPrReviewDraft",
  "forgeEnqueuePr",
  "forgeDequeuePr",
  "forgeGetPrStack",
  "forgeLinkPrStack",
  "forgeRestackPr",
  "forgeMergePrStack",
  "ghMergePr",
  "ghClosePr",
  "ghReopenPr",
  "ghMarkPrReady",
  "ghSubmitPrReview",
  "ghUpdatePrBranch",
  "ghPostPrComment",
  "ghDispatchWorkflow",
  "ghRerunWorkflowRun",
  "ghCancelWorkflowRun",
  "ghDeleteWorkflowRun",
  "gitWatchProject",
  "gitWatchWorktrees",
  "gitUnwatchProject",
  "startThread",
  "ensureThreadRunning",
  "createRevertAnchor",
  "restoreToRevertAnchor",
  "relocateProject",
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
  "cloneRepo",
  "extractContext",
  "cancelExtractContext",
  "connectThreadVoice",
  "disconnectThreadVoice",
  "lspStart",
  "readTerminalScrollback",
  "readTerminalSize",
  "readTerminalSnapshot",
  "readThreadBackgroundTasks",
] as const;

function routeKey(route: { readonly method: string; readonly path: string }): string {
  return `${route.method} ${route.path}`;
}

function literalTypesInSchema(source: string, declarationName: string): string[] {
  const start = source.indexOf(`export const ${declarationName}`);
  if (start < 0) throw new Error(`Missing schema declaration ${declarationName}.`);
  const end = source.indexOf("]);", start);
  if (end < 0) throw new Error(`Unterminated schema declaration ${declarationName}.`);
  return [...source.slice(start, end).matchAll(/type:\s*z\.literal\("([^"]+)"\)/g)].map(
    (match) => match[1]!,
  );
}

describe("language-neutral remote protocol v3 contract", () => {
  it("keeps manifest version, scopes, envelopes, and events aligned with authoritative source", () => {
    expect(manifest.protocolVersion).toBe(PORACODE_REMOTE_PROTOCOL_VERSION);
    expect(manifest.compatibility.minimumAcceptedProtocolVersion).toBe(
      PORACODE_REMOTE_PROTOCOL_VERSION,
    );
    expect(manifest.compatibility.maximumAcceptedProtocolVersion).toBe(
      PORACODE_REMOTE_PROTOCOL_VERSION,
    );
    expect(manifest.wireFormat.commandIdHeader).toBe(REMOTE_COMMAND_ID_HEADER);
    expect(sorted(manifest.scopes)).toEqual(sorted(REMOTE_STANDARD_SCOPES));

    expect(sorted(manifest.webSocket.clientMessages)).toEqual(
      sorted(remoteWebSocketClientMessageSchema.options.map((option) => option.shape.type.value)),
    );
    expect(sorted(manifest.webSocket.serverMessages)).toEqual(
      sorted(remoteWebSocketServerMessageSchema.options.map((option) => option.shape.type.value)),
    );

    const runtimeEventSource = readSource("src/shared/contracts/runtimeEvent.ts");
    expect(sorted(manifest.webSocket.runtimeEventTypes)).toEqual(
      sorted(literalTypesInSchema(runtimeEventSource, "runtimeEventSchema")),
    );

    const wsScopingSource = readSource("native/hostd/src/ws_scoping.rs");
    const replayableStart = wsScopingSource.indexOf("pub const REMOTELY_CONSUMED_EVENT_TYPES:");
    const replayableArrayStart = wsScopingSource.indexOf(
      "[",
      wsScopingSource.indexOf("=", replayableStart),
    );
    const replayableEnd = wsScopingSource.indexOf("];", replayableArrayStart);
    expect(replayableStart).toBeGreaterThanOrEqual(0);
    expect(replayableArrayStart).toBeGreaterThan(replayableStart);
    expect(replayableEnd).toBeGreaterThan(replayableArrayStart);
    const replayableTypes = [
      ...wsScopingSource.slice(replayableArrayStart, replayableEnd).matchAll(/^\s*"([^"]+)",?$/gm),
    ].map((match) => match[1]!);
    expect(sorted(manifest.webSocket.replayableEventTypes)).toEqual(sorted(replayableTypes));

    expect(
      manifest.webSocket.outOfBandMessages.every((type) =>
        manifest.webSocket.serverMessages.includes(type),
      ),
    ).toBe(true);
  });

  it("keeps the complete generic procedure inventory and metadata aligned", () => {
    const manifestNames = manifest.procedures.map((procedure) => procedure.name);
    const authoritativeNames = Object.keys(REMOTE_PROCEDURE_SPECS);
    expect(EXPECTED_PROCEDURE_NAMES).toHaveLength(212);
    expect(new Set(EXPECTED_PROCEDURE_NAMES).size).toBe(EXPECTED_PROCEDURE_NAMES.length);
    expect(new Set(manifestNames).size).toBe(manifestNames.length);
    expect(manifestNames).toEqual([...EXPECTED_PROCEDURE_NAMES]);
    expect(authoritativeNames).toEqual([...EXPECTED_PROCEDURE_NAMES]);

    const authoritativeProcedures = Object.entries(REMOTE_PROCEDURE_SPECS).map(
      // Delivery intent is client-local; only authorization/routing metadata crosses this boundary.
      ([name, specification]) => ({
        name,
        scope: specification.scope,
        owner: specification.owner,
        ...("timeout" in specification ? { timeout: specification.timeout } : {}),
      }),
    );
    expect(manifest.procedures).toEqual(authoritativeProcedures);
    expect(
      manifest.procedures.every((procedure) => manifest.scopes.includes(procedure.scope)),
    ).toBe(true);
    expect(manifest.httpRoutes.find((route) => route.id === "procedure-call")).toMatchObject({
      scopeResolution: "procedure-defined",
    });
  });

  it.each([
    { name: "getProviderUsage", scope: "session:read", owner: "desktop" },
    { name: "refreshProviderUsage", scope: "session:operate", owner: "desktop" },
  ] as const)("pins the owning-host usage contract for $name", (expected) => {
    expect(manifest.procedures.find((procedure) => procedure.name === expected.name)).toEqual(
      expected,
    );
    expect(REMOTE_PROCEDURE_SPECS[expected.name]).toEqual({
      scope: expected.scope,
      owner: expected.owner,
      ...(expected.name === "getProviderUsage" ? { retryableRead: true } : {}),
    });
  });

  it("keeps the complete HTTP route inventory aligned with the authoritative registry", () => {
    const routeIds = manifest.httpRoutes.map((route) => route.id);
    const routeKeys = manifest.httpRoutes.map(routeKey);
    expect(new Set(routeIds).size).toBe(routeIds.length);
    expect(new Set(routeKeys).size).toBe(routeKeys.length);

    for (const route of manifest.httpRoutes) {
      expect(route.scopes.every((scope) => manifest.scopes.includes(scope))).toBe(true);
      const isBearerAuth = route.auth === "bearer" || route.auth === "bearer-or-query";
      // Unauthenticated routes must declare no scopes.
      expect(isBearerAuth || route.scopes.length === 0).toBe(true);
      // Bearer routes either defer scope selection to the procedure or declare ≥1.
      expect(
        !isBearerAuth || route.scopeResolution === "procedure-defined" || route.scopes.length > 0,
      ).toBe(true);
    }

    // The manifest is GENERATED from the contract registry, and the HTTP router
    // dispatches from that same registry through an exhaustive per-route handler
    // table, so manifest↔router drift is a typecheck error rather than something
    // a source-text regex can miss. This assertion only has to pin the committed
    // artifact to the registry projection.
    expect(manifest.httpRoutes).toEqual(
      REMOTE_HTTP_ROUTES.map((route) => ({
        id: route.id,
        method: route.method,
        path: route.path,
        auth: route.auth,
        scopes: [...route.scopes],
        ...(route.scopeResolution ? { scopeResolution: route.scopeResolution } : {}),
        ...(route.queryParameters ? { queryParameters: [...route.queryParameters] } : {}),
        ...(route.legacy ? { legacy: true } : {}),
        ...(route.idempotency ? { idempotency: route.idempotency } : {}),
      })),
    );
  });

  it("parses every core golden response, request, runtime event, and socket envelope", () => {
    remoteEnvironmentDescriptorSchema.parse(readJson("fixtures/environment.json"));
    remoteTokenExchangePayloadSchema.parse(readJson("fixtures/pairing-token-request.json"));
    remoteAccessTokenResultSchema.parse(readJson("fixtures/pairing-token-response.json"));
    remoteShellSnapshotSchema.parse(readJson("fixtures/shell-snapshot.json"));
    remoteThreadSnapshotSchema.parse(readJson("fixtures/thread-history.json"));

    const runtimeEvents = z
      .array(runtimeEventSchema)
      .parse(readJson("fixtures/runtime-events.json"));
    // Goldens may include multiple variants of the same discriminator type
    // (e.g. turn.completed completed+failed). Coverage is the unique type set:
    // every manifest type has ≥1 golden. Duplicate golden variants of an allowed
    // type are fine; extra unique discriminator types beyond the manifest are not.
    const goldenTypes = new Set(runtimeEvents.map((event) => event.type));
    const manifestTypes = new Set(manifest.webSocket.runtimeEventTypes);
    expect(sorted([...goldenTypes])).toEqual(sorted([...manifestTypes]));
    for (const type of manifest.webSocket.runtimeEventTypes) {
      expect(goldenTypes.has(type)).toBe(true);
    }
    // Explicitly retain both turn.completed variants (completed + failed).
    expect(
      runtimeEvents
        .filter((event) => event.type === "turn.completed")
        .map((event) => {
          if (event.type !== "turn.completed") return null;
          return event.state;
        }),
    ).toEqual(["completed", "failed"]);

    for (const fixtureName of [
      "ws-ready.json",
      "ws-event.json",
      "ws-resync-required.json",
      "ws-pong.json",
    ]) {
      remoteWebSocketServerMessageSchema.parse(readJson(`fixtures/${fixtureName}`));
    }
    const eventEnvelope = readJson("fixtures/ws-event.json") as {
      readonly event: { readonly event: unknown };
    };
    runtimeEventSchema.parse(eventEnvelope.event.event);
  });

  it("parses terminal cursor-sync goldens and keeps legacy frames free of metadata", () => {
    const withCapability = remoteEnvironmentDescriptorSchema.parse(
      readJson("fixtures/environment-terminal-cursor-sync.json"),
    );
    expect(withCapability.capabilities?.terminalCursorSync?.versions).toContain(
      TERMINAL_CURSOR_SYNC_VERSION,
    );

    const legacyWatch = remoteWebSocketClientMessageSchema.parse(
      readJson("fixtures/ws-client-terminal-watch-legacy.json"),
    );
    expect(legacyWatch).toEqual({ type: "terminal-watch", id: "terminal-fixture-001" });

    const syncWatch = remoteWebSocketClientMessageSchema.parse(
      readJson("fixtures/ws-client-terminal-watch-cursor-sync-v1.json"),
    );
    expect(syncWatch).toMatchObject({
      type: "terminal-watch",
      cursorSync: { version: 1, watchId: "watch-fixture-001" },
    });

    // Request parsing accepts any positive version (server rejects unsupported).
    const futureWatch = remoteWebSocketClientMessageSchema.parse({
      type: "terminal-watch",
      id: "terminal-fixture-001",
      cursorSync: { version: 99, watchId: "watch-future" },
    });
    expect(futureWatch).toMatchObject({
      type: "terminal-watch",
      cursorSync: { version: 99, watchId: "watch-future" },
    });
    expect(
      remoteWebSocketClientMessageSchema.safeParse({
        type: "terminal-watch",
        id: "t",
        cursorSync: { version: 0, watchId: "w" },
      }).success,
    ).toBe(false);
    expect(
      remoteWebSocketClientMessageSchema.safeParse({
        type: "terminal-watch",
        id: "t",
        cursorSync: { version: -1, watchId: "w" },
      }).success,
    ).toBe(false);

    for (const fixtureName of [
      "ws-server-terminal-watch-result-live.json",
      "ws-server-terminal-watch-result-persisted.json",
      "ws-server-terminal-watch-result-error.json",
      "ws-server-terminal-output-legacy.json",
      "ws-server-terminal-output-cursor-sync-v1.json",
    ]) {
      remoteWebSocketServerMessageSchema.parse(readJson(`fixtures/${fixtureName}`));
    }

    // Snapshot/ready fixtures: toCursor - fromCursor === JS code-unit length(data).
    for (const fixtureName of [
      "ws-server-terminal-watch-result-live.json",
      "ws-server-terminal-watch-result-persisted.json",
    ]) {
      const message = remoteWebSocketServerMessageSchema.parse(
        readJson(`fixtures/${fixtureName}`),
      ) as {
        type: "terminal-watch-result";
        cursorSync: {
          result: {
            status: "ready";
            fromCursor: number;
            toCursor: number;
            data: string;
          };
        };
      };
      const { fromCursor, toCursor, data } = message.cursorSync.result;
      expect(fromCursor).toBeGreaterThanOrEqual(0);
      expect(toCursor).toBeGreaterThanOrEqual(fromCursor);
      expect(toCursor - fromCursor).toBe(data.length);
    }

    // Unicode code-unit semantics: astral + combining mark are opaque JS units.
    const unicodeData = "a\u{1F600}e\u0301";
    expect(unicodeData.length).toBe(5); // a + surrogate pair + e + combining
    const unicodeOutput = remoteWebSocketServerMessageSchema.parse({
      type: "terminal-output",
      id: "t",
      data: unicodeData,
      cursorSync: {
        version: TERMINAL_CURSOR_SYNC_VERSION,
        watchId: "w",
        generation: "g",
        fromCursor: 10,
        toCursor: 10 + unicodeData.length,
      },
    }) as {
      cursorSync: { fromCursor: number; toCursor: number };
      data: string;
    };
    expect(unicodeOutput.cursorSync.toCursor - unicodeOutput.cursorSync.fromCursor).toBe(
      unicodeOutput.data.length,
    );

    const legacyOutput = remoteWebSocketServerMessageSchema.parse(
      readJson("fixtures/ws-server-terminal-output-legacy.json"),
    );
    expect(legacyOutput).toEqual({
      type: "terminal-output",
      id: "terminal-fixture-001",
      data: "legacy frame",
    });
    expect(legacyOutput).not.toHaveProperty("cursorSync");

    expect(manifest.compatibility.terminalOutput.cursorSync).toMatchObject({
      capability: "terminalCursorSync",
      versions: [TERMINAL_CURSOR_SYNC_VERSION, TERMINAL_CURSOR_SYNC_V2_VERSION],
      optIn: true,
    });
  });

  it("parses terminal cursor-sync v2 goldens with chunk invariants", () => {
    const v2 = readJson("fixtures/ws-terminal-cursor-sync-v2.json") as {
      watchV2: unknown;
      watchV2Resume: unknown;
      ack: unknown;
      chunks: unknown[];
      resumeUpToDateChunk: unknown;
    };

    const watchV2 = remoteWebSocketClientMessageSchema.parse(v2.watchV2) as {
      cursorSync: { version: number; maxChunkBytes: number; maxWindowBytes: number };
    };
    expect(watchV2.cursorSync).toMatchObject({ version: 2, maxChunkBytes: 4096 });

    const watchResume = remoteWebSocketClientMessageSchema.parse(v2.watchV2Resume) as {
      cursorSync: { resume: { generation: string; cursor: number } };
    };
    expect(watchResume.cursorSync.resume).toEqual({
      generation: "instance-fixture-aaa",
      cursor: 108,
    });

    const ack = remoteWebSocketClientMessageSchema.parse(v2.ack) as {
      type: string;
      cursorSync: { version: number; throughCursor: number };
    };
    expect(ack.type).toBe("terminal-watch-baseline-ack");
    expect(ack.cursorSync).toMatchObject({ version: 2, throughCursor: 106 });

    const chunks = v2.chunks.map((chunk) => remoteWebSocketServerMessageSchema.parse(chunk)) as {
      type: string;
      cursorSync: {
        chunkIndex: number;
        chunkCount: number;
        fromCursor: number;
        toCursor: number;
        data: string;
      };
    }[];
    expect(chunks).toHaveLength(3);
    for (const [index, message] of chunks.entries()) {
      expect(message.type).toBe("terminal-watch-baseline-chunk");
      const { fromCursor, toCursor, data } = message.cursorSync;
      expect(message.cursorSync.chunkIndex).toBe(index);
      expect(toCursor - fromCursor).toBe(data.length);
      // Contiguity: each chunk starts where the previous one ended (the first
      // chunk anchors only itself).
      const previousEnd = index > 0 ? chunks[index - 1]!.cursorSync.toCursor : fromCursor;
      expect(fromCursor).toBe(previousEnd);
    }
    expect(chunks[2]!.cursorSync.chunkIndex).toBe(chunks[2]!.cursorSync.chunkCount - 1);

    const upToDate = remoteWebSocketServerMessageSchema.parse(v2.resumeUpToDateChunk) as {
      cursorSync: {
        chunkCount: number;
        fromCursor: number;
        toCursor: number;
        data: string;
        resumeServed: boolean;
      };
    };
    expect(upToDate.cursorSync.chunkCount).toBe(1);
    expect(upToDate.cursorSync.fromCursor).toBe(upToDate.cursorSync.toCursor);
    expect(upToDate.cursorSync.data).toBe("");
    expect(upToDate.cursorSync.resumeServed).toBe(true);

    expect(
      remoteWebSocketClientMessageSchema.safeParse({
        type: "terminal-watch-baseline-ack",
        id: "t",
        cursorSync: { version: 1, watchId: "w", throughCursor: 1 },
      }).success,
    ).toBe(false);
  });

  it("locks terminal cursor-sync capability versions across manifest, constants, and server", () => {
    expect(TERMINAL_CURSOR_SYNC_VERSION).toBe(1);
    expect(manifest.protocolVersion).toBe(PORACODE_REMOTE_PROTOCOL_VERSION);
    expect(manifest.formatVersion).toBe(1);
    expect(manifest.compatibility.terminalOutput.cursorSync?.versions).toEqual([
      TERMINAL_CURSOR_SYNC_VERSION,
      TERMINAL_CURSOR_SYNC_V2_VERSION,
    ]);

    const withCapability = remoteEnvironmentDescriptorSchema.parse(
      readJson("fixtures/environment-terminal-cursor-sync.json"),
    );
    expect(withCapability.capabilities?.terminalCursorSync?.versions).toEqual([
      TERMINAL_CURSOR_SYNC_VERSION,
    ]);

    const cursorSyncSource = readSource("src/shared/remote/terminalCursorSync.ts");
    expect(cursorSyncSource).toMatch(
      /export const TERMINAL_CURSOR_SYNC_SUPPORTED_VERSIONS = \[\s*TERMINAL_CURSOR_SYNC_VERSION,\s*TERMINAL_CURSOR_SYNC_V2_VERSION,?\s*\]/,
    );
    expect(cursorSyncSource).toContain("isSupportedTerminalCursorSyncVersion");
    const wsScopingSource = readSource("native/hostd/src/ws_scoping.rs");
    expect(wsScopingSource).toContain(
      `pub const TERMINAL_CURSOR_SYNC_VERSION: u32 = ${TERMINAL_CURSOR_SYNC_VERSION};`,
    );
    expect(wsScopingSource).toContain(
      `pub const TERMINAL_CURSOR_SYNC_V2_VERSION: u32 = ${TERMINAL_CURSOR_SYNC_V2_VERSION};`,
    );
    expect(wsScopingSource).toContain("pub fn is_supported_terminal_cursor_sync_version");
    // A persisted baseline crosses the Rust bridge without a live generation.
    // Both the public envelope and the append decision must preserve that.
    const snapshot = decodeTerminalBaseline("terminal", {
      threadId: "terminal",
      fromCursor: 10,
      toCursor: 12,
      utf16le: Buffer.from("🌐", "utf16le").toString("base64"),
    });
    expect(snapshot).not.toBeNull();
    const ready = readyResultFromSnapshot(snapshot!);
    const message = buildTerminalWatchResultMessage("terminal", "watch", ready);
    expect(remoteWebSocketServerMessageSchema.parse(message)).toMatchObject({
      cursorSync: {
        version: TERMINAL_CURSOR_SYNC_VERSION,
        result: {
          data: "🌐",
          generation: null,
          fromCursor: 10,
          toCursor: 12,
          processState: "exited",
        },
      },
    });
    expect(canAppendTerminalCursorRange(ready, { generation: "live", fromCursor: 12 })).toBe(false);
    expect(canAppendTerminalCursorRange({ generation: "live", toCursor: 10 }, ready)).toBe(false);
    expect(canAppendTerminalCursorRange(ready, { generation: null, fromCursor: 12 })).toBe(false);

    const protocolSource = readProtocolSource();
    expect(protocolSource).toContain(
      `export const TERMINAL_CURSOR_SYNC_VERSION = ${TERMINAL_CURSOR_SYNC_VERSION} as const`,
    );
    expect(protocolSource).toContain(
      `export const TERMINAL_CURSOR_SYNC_V2_VERSION = ${TERMINAL_CURSOR_SYNC_V2_VERSION} as const`,
    );
    // Request schema accepts positive versions (not only literal 1).
    expect(protocolSource).toContain("remoteTerminalCursorSyncRequestSchema");
    expect(protocolSource).toMatch(
      /remoteTerminalCursorSyncRequestSchema = z\.object\(\{[\s\S]*?version:\s*z\.number\(\)\.int\(\)\.positive\(\)/,
    );

    const sessionSource = readSource("native/hostd/src/http_v3/session.rs");
    expect(sessionSource).toContain('"terminalCursorSync"');
    expect(sessionSource).toMatch(/"terminalCursorSync"[\s\S]*?"versions":\s*\[\s*1,\s*2\s*\]/);

    // Live/output cursor-sync frames still advertise the supported server version.
    const liveOutput = remoteWebSocketServerMessageSchema.parse(
      readJson("fixtures/ws-server-terminal-output-cursor-sync-v1.json"),
    ) as { cursorSync: { version: number; fromCursor: number; toCursor: number }; data: string };
    expect(liveOutput.cursorSync.version).toBe(TERMINAL_CURSOR_SYNC_VERSION);
    expect(liveOutput.cursorSync.toCursor - liveOutput.cursorSync.fromCursor).toBe(
      liveOutput.data.length,
    );
  });

  it("locks forward-additive, prefixed-endpoint, image-ref, and omitted-field behavior", () => {
    const futureEnvironment = readJson("fixtures/environment-forward-compatible.json");
    const parsedFutureEnvironment = remoteEnvironmentDescriptorSchema.parse(futureEnvironment);
    expect(parsedFutureEnvironment.auth.scopes).toEqual(["session:read", "future:observe"]);
    expect(filterKnownRemoteAccessScopes(parsedFutureEnvironment.auth.scopes)).toEqual([
      "session:read",
    ]);
    expect(parsedFutureEnvironment).not.toHaveProperty("futureCapability");
    expect(parsedFutureEnvironment.auth).not.toHaveProperty("futureAuthMetadata");

    const prefixedEndpoint = z
      .object({
        endpoint: z.string().url(),
        httpPath: z.string().startsWith("/"),
        expectedHttpUrl: z.string().url(),
        webSocketPath: z.string().startsWith("/"),
        ticket: z.string().min(1),
        lastSeenSeq: z.number().int().nonnegative(),
        expectedWebSocketUrl: z.string().url(),
      })
      .parse(readJson("fixtures/prefixed-endpoint.json"));
    const base = new URL(prefixedEndpoint.endpoint);
    if (!base.pathname.endsWith("/")) base.pathname = `${base.pathname}/`;
    const resolvedHttp = new URL(prefixedEndpoint.httpPath.replace(/^\/+/, ""), base);
    expect(resolvedHttp.toString()).toBe(prefixedEndpoint.expectedHttpUrl);
    const resolvedSocket = new URL(prefixedEndpoint.webSocketPath.replace(/^\/+/, ""), base);
    resolvedSocket.protocol = "wss:";
    resolvedSocket.searchParams.set("ticket", prefixedEndpoint.ticket);
    resolvedSocket.searchParams.set("lastSeenSeq", String(prefixedEndpoint.lastSeenSeq));
    expect(resolvedSocket.toString()).toBe(prefixedEndpoint.expectedWebSocketUrl);

    const clientSource = [
      readSource("src/shared/remote/client.ts"),
      ...readdirSync(join(repositoryRoot, "src/shared/remote"))
        .filter(
          (name) => name.startsWith("client") && name.endsWith(".ts") && name !== "client.test.ts",
        )
        .sort()
        .map((name) => readSource(`src/shared/remote/${name}`)),
    ].join("\n");
    expect(clientSource).toContain('if (!base.pathname.endsWith("/"))');
    expect(clientSource).toContain('path.replace(/^\\/+/, "")');

    const imageRef = readRemoteImageRef(readJson("fixtures/image-ref.json"));
    expect(imageRef).not.toBeNull();
    expect(remoteImageRefPath(imageRef!)).toContain(
      "/api/threads/thread-fixture-001/items/item-fixture-image/image?",
    );
    expect(isRemoteOmittedField(readJson("fixtures/omitted-field.json"))).toBe(true);
  });
});
