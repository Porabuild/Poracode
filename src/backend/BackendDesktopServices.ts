import { readDatabaseAsync } from "@/host/db/asyncReads";
import { settingsSubjectField } from "@/shared/settingsTransactions";
import { dbGetProject, dbGetProjects, dbGetThreads, onProjectThreadDataChanged } from "@/host/db";
import { ProjectIconRefreshCoordinator } from "@/host/projectIcons/projectIconCache";
import { callDatabaseRpc } from "@/host/db/databaseRpc";
import { persistedThreadPageSchema } from "@/shared/ipc/schemas";
import { resolveMcpLaunchSnapshot } from "@/shared/contracts";
import { saveUploadedAttachmentFile } from "@/host/attachments/attachmentStorage";
import { DesktopHostAdministration } from "./DesktopHostAdministration";
import { delegatedDesktopControl } from "./ownership/delegatedHostControl";
import { dirname, join } from "node:path";
import { recoverLiveThreads } from "./inactivateLiveThreads";
import { resolvePoracodePaths } from "@/shared/poracodePaths";
import { runOwnedExperimentWorktreePreparation } from "@/host/remote/experimentOwnership";
import {
  SupervisorUnavailableError,
  type SupervisorCallOptions,
} from "@/host/supervisor/SupervisorClient";
import type {
  IpcProcedurePayload,
  IpcProcedureResult,
  SupervisorEvent,
  SupervisorProcedureName,
} from "@/shared/ipc";
import {
  RUNTIME_GAP_ACKNOWLEDGED_RESYNC_REASON,
  createRuntimeHistoryGapPort,
} from "@/host/remote/runtimeHistoryGapComposition";
import {
  createDesktopRemoteAccessController,
  type DesktopRemoteAccessController,
} from "@/backend/remote/DesktopRemoteAccessController";
import { RemoteHttpError } from "@/host/remote/auth";
import { getRemoteAccessPairingInfo } from "@/host/remote/pairingInfo";
import {
  getProfileCoreStats,
  getProfileDevicesResponse,
  getProfileIdentityResponse,
  getProfileTokenStats,
  setProfileIdentityResponse,
} from "@/host/profile";
import type { SharedSettings } from "@/shared/settings";
import {
  type CreateExperimentWorktreesPayload,
  type RemoteThreadCommand,
} from "@/shared/contracts";
import { type RemoteHostUpdateStatus } from "@/shared/remote";
import type {
  BackendHostInitializePayload,
  BackendDatabaseCall,
  BackendNativeEvent,
  BackendNativeRequest,
  BackendServiceCall,
  BackendServiceProcedureName,
  BackendServiceResult,
  BackendSettingsProcedureName,
} from "@/shared/backendHostProtocol";
import { RevertCheckpointRefusedError, type BackendHostCore } from "./BackendHostCore";
import { BackendDurableServices } from "./BackendDurableServices";
import { BackendRemoteBrowserProxy } from "./BackendRemoteBrowserProxy";
import { generateImageCardVariant } from "@/host/remote/server/imageCardVariantGenerator";
import { generateImagePreview } from "@/host/remote/server/imagePreviewGenerator";
import { joinRuntimeShutdown } from "./joinRuntimeShutdown";
import { createBackendSettingsAccess, type BackendSettingsAccess } from "./BackendSettingsService";
import { type BackendSettingsNotifications } from "./BackendSettingsNotifications";
import type { EnvironmentRuntimeService } from "@/host/environments/environmentRuntimeService";
import { archiveTransferredThread, runDesktopAppThreadTransfer } from "./desktopAppThreadTransfer";
import { appDesktopActionNotStartedSchema } from "@/shared/contracts/appDesktopAction";
import { appMemorySyncResultSchema } from "@/shared/contracts/appMemorySync";
import { appCrossHostThreadReadResultSchema } from "@/shared/contracts/appCrossHostThreadRead";
import {
  CrossHostReadRelayError,
  CrossHostThreadReadRelay,
} from "@/host/remote/server/crossHostThreadReadRelay";
import { appLocalPortsResultSchema } from "@/shared/contracts/appLocalPorts";
import { appProviderLoginResultSchema } from "@/shared/contracts/appProviderAuth";
import { runDesktopAppExperiment } from "./desktopAppExperiment";
import { tryResolveHostDbWriterBinary } from "@/host/db/rustWriter";

export interface BackendDesktopServicesOptions {
  readonly hostId: string;
  initialize: BackendHostInitializePayload;
  host: BackendHostCore;
  /** Backend composition owns its disposal and data custody. */
  environments?: EnvironmentRuntimeService;
  requestNative(request: BackendNativeRequest): Promise<unknown>;
  emitNativeEvent(event: BackendNativeEvent): void;
  reportError(
    error: unknown,
    tags?: import("@/shared/diagnostics/sentryPrivacy").PoracodeDiagnosticTags,
  ): void;
}

/**
 * A2 interim: the remote server still reports its per-client interest union to
 * its composition, but nothing consumes it once the backend→main relay is
 * gone. The callback stays wired and this sink deliberately ignores it; the
 * remote-side removal belongs to the B3-owned `RemoteAccessServer` /
 * `remoteAccessServerWs` slice and is recorded as a remaining follow-up — it
 * is not claimed done.
 */
function ignoreRemoteEventInterests(): void {}

const SHELL_PROJECTION_DATABASE_CALLS: ReadonlySet<BackendDatabaseCall["name"]> = new Set([
  "dbUpsertProject",
  "dbDeleteProject",
  "dbUpsertThread",
  "dbDeleteThread",
  "dbSyncAll",
  "dbSyncChanges",
]);

export function affectsShellProjection(name: BackendDatabaseCall["name"]): boolean {
  return SHELL_PROJECTION_DATABASE_CALLS.has(name);
}

/**
 * Canonical desktop/headless-capable backend composition. All durable services
 * live beside the single SQLite connection and the Supervisor proxy; Electron
 * is reached only through the explicitly typed native request/event boundary.
 */
export class BackendDesktopServices {
  private disposal: Promise<void> | null = null;
  private readonly durable: BackendDurableServices;
  private readonly remote: DesktopRemoteAccessController | null;
  private readonly browser: BackendRemoteBrowserProxy;
  private readonly stopProjectionWatch: () => void;
  private readonly projectIconRefresher: ProjectIconRefreshCoordinator | null;
  private readonly settings: BackendSettingsAccess;
  private readonly ensureSettingsReady: () => Promise<void>;
  private readonly administration: DesktopHostAdministration | null;
  private updateStatus: RemoteHostUpdateStatus | null = null;
  private rendererWindowPresent = false;

  constructor(private readonly options: BackendDesktopServicesOptions) {
    const { initialize, host } = options;
    const desktop = initialize.desktop;
    let committedSettings: SharedSettings | undefined;
    let settingsCustody: ReturnType<BackendHostCore["getDataCustody"]> = null;
    let settingsGeneration: string | undefined;
    const captureSettingsCustody = () => {
      if (!desktop) throw new Error("Desktop services are not configured.");
      if (settingsCustody && settingsGeneration) return settingsCustody;
      const custody = host.getDataCustody();
      if (!custody) throw new Error("Desktop settings require active data custody.");
      custody.assertActive();
      settingsCustody = custody;
      settingsGeneration = custody.generation;
      return custody;
    };
    let settingsReady: Promise<void> | null = null;
    let settingsRevision = 0;
    const supervisor = host.supervisorClient;
    // Experiment authority: composed ONLY for the embedded desktop backend,
    // which owns the local-shell experiment worktree driver. The port reuses
    // the existing supervisor seams; its presence is the capability gate, so a
    // composition without it (headless/helper) advertises nothing and answers
    // 501 — never a `hostMode` branch.
    const experimentAuthority = desktop
      ? {
          runThreadMutation: <Result>(threadId: string, operation: () => Promise<Result>) =>
            supervisor.runThreadMutation(threadId, operation),
          retireThread: async (threadId: string): Promise<boolean> => {
            try {
              const result = await supervisor.call(
                "closeThreadConfirmed",
                { threadId },
                { startIfNeeded: false },
              );
              return result.confirmed;
            } catch (error) {
              if (
                error instanceof SupervisorUnavailableError &&
                supervisor.isSupervisorProvenAbsent()
              ) {
                return true;
              }
              throw error;
            }
          },
        }
      : undefined;
    const settingsNotifications: BackendSettingsNotifications = {
      onChanged: (settings, change) => {
        if (!settingsCustody || !settingsGeneration) return;
        const activeCustody = host.getDataCustody();
        if (!settingsGeneration || activeCustody?.generation !== settingsGeneration) return;
        try {
          activeCustody.assertActive(settingsGeneration);
        } catch {
          return;
        }
        committedSettings = structuredClone(settings);
        settingsRevision += 1;
        this.durable.observeMemorySettings(settings);
        const pluginInventoryChanged =
          change?.status === "committed" &&
          change.changes.some(
            ({ subject }) => settingsSubjectField(subject) === "installedPlugins",
          );
        options.emitNativeEvent({
          type: "shared-settings-changed",
          settings,
          ...(pluginInventoryChanged ? { pluginInventoryChanged: true } : {}),
        });
      },
      reportError: options.reportError,
    };
    this.settings = createBackendSettingsAccess({
      lease: () => {
        const custody = captureSettingsCustody();
        return {
          paths: { dataRoot: initialize.baseDir },
          generation: custody.generation,
          assertActive: (generation) => custody.assertActive(generation),
        };
      },
      assertPreparedDatabaseForWrite: () => host.assertPreparedDatabaseForWrite(initialize.baseDir),
      settingsPath: () => {
        if (!desktop) throw new Error("Desktop services are not configured.");
        return desktop.settingsPath;
      },
      ...settingsNotifications,
    });
    if (desktop) {
      this.ensureSettingsReady = () => {
        if (settingsReady) return settingsReady;
        const initialSnapshotRevision = settingsRevision;
        let snapshotLoaded = false;
        const opening = this.settings
          .call("getSharedSettings", undefined as never)
          .then((settings) => {
            snapshotLoaded = true;
            const custody = captureSettingsCustody();
            const generation = settingsGeneration;
            if (!generation) throw new Error("Desktop settings require active data custody.");
            custody.assertActive(generation);
            const activeCustody = host.getDataCustody();
            if (!activeCustody) throw new Error("Desktop settings require active data custody.");
            if (activeCustody.generation !== generation)
              throw new Error("Desktop settings custody generation changed.");
            activeCustody.assertActive(generation);
            if (settingsRevision === initialSnapshotRevision)
              committedSettings = structuredClone(settings);
          });
        settingsReady = opening;
        // The lazy startup snapshot can be initiated by a fire-and-forget
        // controller callback. Keep a rejection handler attached while still
        // returning the original rejecting promise to explicit awaiters.
        // Retry an open that failed before reading a snapshot, but keep a
        // rejected post-read generation check latched closed.
        void opening.catch(() => {
          if (!snapshotLoaded && settingsReady === opening) settingsReady = null;
        });
        return opening;
      };
    } else this.ensureSettingsReady = () => Promise.resolve();
    this.browser = new BackendRemoteBrowserProxy(options.requestNative, options.reportError);
    const publishProjectsChanged = (): void => {
      // The project data plane is the server's own `remote-projects-changed`
      // membership event (the desktop consumes its loopback WS); there is no
      // second bulk copy across the backend→main→renderer hop. The server
      // decides once whether the catalog must actually be read: with no legacy
      // subscriber it publishes the bounded signal alone.
      this.remote?.getServer()?.publishCatalogChanged();
    };
    this.projectIconRefresher = process.env.VITEST
      ? null
      : new ProjectIconRefreshCoordinator({
          getProjects: () => dbGetProjects(),
          onUpdated: () => {
            options.emitNativeEvent({ type: "database-projection-changed" });
            publishProjectsChanged();
          },
        });
    this.stopProjectionWatch = onProjectThreadDataChanged(() => {
      options.emitNativeEvent({ type: "database-projection-changed" });
      this.projectIconRefresher?.schedule();
    });
    this.projectIconRefresher?.schedule();
    const getSharedSettings = () => {
      if (!committedSettings) throw new Error("Managed shared settings are not ready.");
      if (!settingsCustody || !settingsGeneration)
        throw new Error("Desktop settings require active data custody.");
      settingsCustody.assertActive(settingsGeneration);
      const activeCustody = host.getDataCustody();
      if (!activeCustody) throw new Error("Desktop settings require active data custody.");
      if (activeCustody?.generation !== settingsGeneration)
        throw new Error("Desktop settings custody generation changed.");
      activeCustody.assertActive(settingsGeneration);
      return structuredClone(committedSettings);
    };
    const dispatchThreadCommand = async (command: RemoteThreadCommand): Promise<boolean> =>
      (await options.requestNative({ operation: "dispatch-thread-command", payload: command })) ===
      true;
    const sendThreadCommand = (command: RemoteThreadCommand): boolean => {
      void dispatchThreadCommand(command).catch(options.reportError);
      return true;
    };

    const { hostId } = options;
    const crossHostReadRelay = new CrossHostThreadReadRelay();
    this.durable = new BackendDurableServices({
      baseDir: initialize.baseDir,
      editCatalog: async (command, operationKey) => {
        const server = this.remote?.getServer();
        if (!server) throw new Error("The owning host is not ready to edit its catalog.");
        return server.editAppCatalog(command, operationKey);
      },
      ...(desktop
        ? {
            experiments: {
              read: () => {
                const server = this.remote?.getServer();
                if (!server) throw new Error("The owning host is not ready to read experiments.");
                return server.readAppExperiments();
              },
              edit: (edit) => {
                const server = this.remote?.getServer();
                if (!server) throw new Error("The owning host is not ready to edit experiments.");
                return server.editAppExperiment(edit);
              },
              run: (input, callerThreadId) =>
                runDesktopAppExperiment(
                  input,
                  callerThreadId,
                  () => {
                    const server = this.remote?.getServer();
                    if (!server)
                      throw new Error("The owning host is not ready to run experiments.");
                    return server.readAppExperiments();
                  },
                  options.requestNative,
                ),
            },
            localPorts: async (command) => {
              const reply = appLocalPortsResultSchema.parse(
                await options.requestNative({
                  operation: "local-ports",
                  payload: { version: 1, command },
                }),
              );
              if (reply.action !== command.action)
                throw new Error("The desktop returned a different port action.");
              return reply;
            },
            openProviderLogin: async (input) => {
              const response = await options.requestNative({
                operation: "provider-login",
                payload: { version: 1, input },
              });
              const refusal = appDesktopActionNotStartedSchema.safeParse(response);
              if (refusal.success) throw new Error(refusal.data.message);
              return appProviderLoginResultSchema.parse(response);
            },
            syncMemory: async () => {
              const response = await options.requestNative({
                operation: "memory-sync",
                payload: { version: 1 },
              });
              const refusal = appDesktopActionNotStartedSchema.safeParse(response);
              if (refusal.success) throw new Error(refusal.data.message);
              return appMemorySyncResultSchema.parse(response);
            },
            readCrossHostThread: async (request, receivingThreadId, signal) => {
              const responder = crossHostReadRelay.responder(receivingThreadId, request.threadId);
              if (responder === "relay")
                return crossHostReadRelay.read(receivingThreadId, request, signal);
              if (responder !== "managed") throw new CrossHostReadRelayError("unavailable");
              if (signal?.aborted) throw new CrossHostReadRelayError("cancelled");
              const nativeRequest = options.requestNative({
                operation: "cross-host-thread-read",
                payload: { ...request, receivingThreadId },
              });
              let onAbort: (() => void) | undefined;
              const response = signal
                ? await Promise.race([
                    nativeRequest,
                    new Promise<never>((_resolve, reject) => {
                      onAbort = () => reject(new CrossHostReadRelayError("cancelled"));
                      signal.addEventListener("abort", onAbort, { once: true });
                      if (signal.aborted) onAbort();
                    }),
                  ]).finally(() => {
                    if (onAbort) signal.removeEventListener("abort", onAbort);
                  })
                : await nativeRequest;
              const refusal = appDesktopActionNotStartedSchema.safeParse(response);
              if (refusal.success) throw new Error(refusal.data.message);
              const result = appCrossHostThreadReadResultSchema.parse(response);
              if (result.threadId !== request.threadId)
                throw new Error("The desktop returned a different thread.");
              if (
                result.messageCount !== result.items.length ||
                result.messageCount > (request.limit ?? 30) ||
                (result.items.length === 0 && result.nextCursor !== undefined) ||
                (result.nextCursor !== undefined &&
                  request.before !== undefined &&
                  result.nextCursor >= request.before)
              )
                throw new Error("The desktop returned an invalid thread page.");
              return result;
            },
            transferThread: (input) =>
              runDesktopAppThreadTransfer(hostId, input, options.requestNative, (source, owner) =>
                archiveTransferredThread(
                  supervisor,
                  source,
                  (threadId) => this.remote?.getServer()?.publishThreadsChanged([threadId]),
                  owner,
                ),
              ),
          }
        : {}),
      handoffThread: async (input) => {
        const server = this.remote?.getServer();
        if (!server) throw new Error("The owning host is not ready to hand off threads.");
        return server.handoffAppThread(
          input,
          resolvePoracodePaths(initialize.baseDir).attachmentsDir,
        );
      },
      moveThreadToWorktree: async (input) => {
        const server = this.remote?.getServer();
        if (!server) throw new Error("The owning host is not ready to move threads.");
        return server.moveAppThreadToWorktree(input);
      },
      reopenThread: async (threadId, initialSize) => {
        const server = this.remote?.getServer();
        if (!server) throw new Error("The owning host is not ready to reopen threads.");
        return server.reopenAppThread(threadId, initialSize);
      },
      importSession: async (input) => {
        const server = this.remote?.getServer();
        if (!server) throw new Error("The owning host is not ready to import sessions.");
        return server.importAppSession(input);
      },
      revertCheckpoint: (payload) => host.revertCheckpoint(payload),
      beginQueueActivity: (threadId) => this.remote?.getServer()?.beginAppQueueActivity(threadId),
      applyThreadLifecycle: async (command) => {
        const server = this.remote?.getServer();
        if (!server) throw new Error("The owning host is not ready to apply thread actions.");
        await server.applyAppThreadLifecycle(command);
      },
      appVersion: initialize.supervisor.appVersion,
      hostId,
      supervisor,
      // The local attachments root this backend child owns (the same promoted
      // root main writes into on managed): its durable services run the one
      // deleted-thread attachment reclaimer for it.
      attachmentsDir: resolvePoracodePaths(initialize.baseDir).attachmentsDir,
      ...(initialize.supervisor.bundledPluginsDir
        ? { deviceHubRoot: join(dirname(initialize.supervisor.bundledPluginsDir), "device-hub") }
        : {}),
      sendThreadCommand,
      emitRemoteThreadCommand: dispatchThreadCommand,
      getSharedSettings,
      reportError: options.reportError,
      publishProjectsChanged,
      publishThreadsChanged: (threadIds) => {
        // H3: the server's shared publisher bounds the membership batches, so
        // even an all-id host-local projection cannot emit an over-cap event.
        this.remote?.getServer()?.publishThreadsChanged(threadIds);
      },
      editSettingsField: (field, compute) => this.settings.editSettingsField(field, compute),
      editSettingsFields: (fields, compute) => this.settings.editSettingsFields(fields, compute),
      editPreferences: (compute) => this.settings.editPreferences(compute),
      commitOwnerSettingsEdits: (edits) => this.settings.commitOwnerEdits(edits),
      assertCanPersistSecrets: () => {
        const custody = host.getDataCustody();
        if (!custody) throw new Error("Plugin credentials require active desktop data custody.");
        custody.assertActive();
      },
      hasRendererWindow: () => this.rendererWindowPresent,
      openThreadInUi: (threadId) => {
        // Fire-and-forget: the durable side only needs the acknowledgment.
        // Without an explicit settlement a rejection would escape as an
        // unhandled rejection and tear down the shared backend process.
        void options.requestNative({ operation: "open-thread", payload: { threadId } }).then(
          () => undefined,
          (error: unknown) => {
            const detail = error instanceof Error ? error.message : String(error);
            options.reportError(
              new Error(`Failed to open thread "${threadId}" in the desktop UI: ${detail}`),
              {
                "poracode.feature_area": "remote-access",
              },
            );
          },
        );
        return true;
      },
      notifyUser: async (payload) => {
        const delivered = await options.requestNative({ operation: "notify-user", payload });
        return delivered === true
          ? { delivered: true }
          : { delivered: false, note: "The operating system did not show the notification." };
      },
      checkForUpdate: async () => {
        await options.requestNative({ operation: "check-for-update", payload: {} });
        return {
          supported: true,
          currentVersion: initialize.supervisor.appVersion,
          ...(this.updateStatus ? { status: this.updateStatus.type } : {}),
          ...((this.updateStatus?.type === "update-available" ||
            this.updateStatus?.type === "downloaded") &&
          "version" in this.updateStatus
            ? { availableVersion: this.updateStatus.version }
            : {}),
        };
      },
      onGitPatch: (patch) => {
        this.remote?.getServer()?.publishSupervisorEvent({ type: "remote-git-state", patch });
        options.emitNativeEvent({ type: "git-state-changed", patch });
      },
      onGitSummariesChanged: (summaries) => {
        this.remote?.updateGitSummaries(summaries);
      },
      onForgeActivity: (event) => {
        this.remote?.getServer()?.publishSupervisorEvent(event);
      },
      onPrMerged: (watch) =>
        options.emitNativeEvent({
          type: "pr-watch-merged",
          event: {
            projectId: watch.projectId,
            prNumber: watch.prNumber,
            ...(watch.worktreePath ? { worktreePath: watch.worktreePath } : {}),
          },
        }),
      onPrObserved: (watch, pr, details) => {
        options.emitNativeEvent({
          type: "pr-watch-status",
          event: {
            projectId: watch.projectId,
            prNumber: watch.prNumber,
            headBranch: watch.headBranch,
            ...(watch.worktreePath ? { worktreePath: watch.worktreePath } : {}),
            pr,
            ...(details ? { details } : {}),
          },
        });
      },
    });

    this.remote = desktop
      ? createDesktopRemoteAccessController({
          appVersion: initialize.supervisor.appVersion,
          channel: desktop.channel,
          paths: { baseDir: initialize.baseDir, settingsPath: desktop.settingsPath },
          ...(desktop.devServerUrl ? { devServerUrl: desktop.devServerUrl } : {}),
          ...(desktop.hostCapabilities
            ? {
                hostCapabilities: {
                  ...desktop.hostCapabilities,
                  ssh: Boolean(options.environments),
                },
              }
            : {}),
          ...(options.environments ? { environments: options.environments } : {}),
          readTerminalBaseline: (id) => host.readTerminalBaseline(id),
          callSupervisor: (...args) => supervisor.call(...args),
          peekResourceAdmissionStatus: () => supervisor.peekResourceAdmissionStatus(),
          truncateThreadRuntime: async (threadId, itemId) => {
            await host.truncateThreadRuntime(threadId, itemId);
          },
          // B1: the desktop backend host owns the durable gap/notice store, so
          // the remote server advertises the capability and serves real state.
          runtimeHistoryGap: createRuntimeHistoryGapPort(host),
          crossHostThreadReads: true,
          crossHostReadRelay,
          runThreadMutation: (threadId, operation) =>
            supervisor.runThreadMutation(threadId, operation),
          captureThreadControlState: (threadId, expectedControls) =>
            supervisor.captureThreadControlState(threadId, expectedControls),
          revertCheckpoint: async (input) => {
            try {
              return await host.revertCheckpoint(input);
            } catch (error) {
              if (error instanceof RevertCheckpointRefusedError) {
                throw new RemoteHttpError("thread_turn_active", error.message, 409);
              }
              throw error;
            }
          },
          ...(experimentAuthority ? { experimentAuthority } : {}),
          dispatchThreadCommand,
          browser: this.browser,
          readAgentVision: (threadId, preview, streaming) =>
            options.requestNative({
              operation: "agent-vision",
              payload: { threadId, preview, ...(streaming ? { streaming } : {}) },
            }) as Promise<import("@/shared/agentVision").AgentVision | null>,
          // The controller's settings patches commit through the same authority
          // as every other writer; the committed broadcast happens in the
          // authority's onCommitted hook.
          settingsWrites: {
            ready: () => this.ensureSettingsReady(),
            readSettings: getSharedSettings,
            commitCompatPatch: (patch) => this.settings.commitCompatPatch(patch),
            editSettingsField: (field, compute) => this.settings.editSettingsField(field, compute),
            editSettingsFields: (fields, compute) =>
              this.settings.editSettingsFields(fields, compute),
          },
          notifyRemoteAccessPairingChanged: (info) =>
            options.emitNativeEvent({ type: "remote-access-pairing-changed", info }),
          // Host-local project writes that do not pass through the HTTP command
          // routes (project-scoped MCP settings) publish the same bounded
          // membership event every other project mutation uses. The rows are
          // already in hand, so the declaration-aware publisher avoids a
          // duplicate read and skips the wire parse when nothing consumes the
          // full list. No full Project[] crosses the backend→main hop.
          notifyProjectStateChanged: (projects) => {
            this.remote?.getServer()?.publishCatalogChangedRows(projects);
          },
          notifyUserNotification: (notification) =>
            options.emitNativeEvent({ type: "user-notification", notification }),
          notifyEventInterestsChanged: ignoreRemoteEventInterests,
          imagePreviewGenerator: generateImagePreview,
          imageCardVariantGenerator: generateImageCardVariant,
          reportError: options.reportError,
          scheduleService: this.durable.scheduleService,
          deviceWorkspace: this.durable.deviceWorkspace,
          prWatchService: this.durable.prWatchService,
          gitStateService: this.durable.gitStateService,
          getGitSummaries: () => this.durable.gitSummaries.getSummaries(),
          projectWatchLeases: this.durable.projectWatchLeases,
          updates: {
            currentVersion: () => initialize.supervisor.appVersion,
            status: () => this.updateStatus,
            check: () =>
              options
                .requestNative({ operation: "check-for-update", payload: {} })
                .then(() => undefined),
            install: () => {
              // Fire-and-forget: the updater surfaces progress on its own; a
              // rejection here must still be settled so it cannot become an
              // unhandled rejection in the shared backend process.
              void options.requestNative({ operation: "install-update", payload: {} }).then(
                () => undefined,
                (error: unknown) => {
                  const detail = error instanceof Error ? error.message : String(error);
                  options.reportError(
                    new Error(`Failed to install the pending update: ${detail}`),
                    {
                      "poracode.feature_area": "updates",
                    },
                  );
                },
              );
            },
          },
        })
      : null;
    if (desktop?.localControl) {
      const custody = host.getDataCustody();
      if (!custody || !desktop.dataFencePath || !desktop.hostCapabilities)
        throw new Error(
          "Desktop administration requires existing data custody and composed host capabilities.",
        );
      const authority = delegatedDesktopControl({
        grant: desktop.localControl,
        dataRoot: initialize.baseDir,
        dataFencePath: desktop.dataFencePath,
        custody,
        ownerPid: process.ppid,
        assertParentActive: () => host.assertDesktopOwnerActive(),
      });
      this.administration = new DesktopHostAdministration({
        attachments: {
          save: (input) =>
            saveUploadedAttachmentFile(resolvePoracodePaths(initialize.baseDir), input),
        },
        statusCachePath: resolvePoracodePaths(initialize.baseDir).statusCachePath,
        authority,
        capabilities: { ...desktop.hostCapabilities, ssh: Boolean(options.environments) },
        call: (name, payload, callOptions) => this.callSupervisor(name, payload, callOptions),
        executionRetirementStatus: (threadId, operationId) =>
          host.executionRetirementStatus(threadId, operationId),
        server: () => {
          const server = this.remote?.getServer();
          if (!server)
            throw new Error("The desktop host listener is not ready. Retry after desktop startup.");
          return server;
        },
        settings: this.settings,
        readSettings: getSharedSettings,
        // Desktop initialization already provided its persistent sealing key;
        // settings writes retain the same authority/persistence guard as UI edits.
        assertCanPersistSecrets: () => authority.assertActive(),
        sessions: {
          readThread: (id) => readDatabaseAsync("thread", [id]),
          readPage: async (payload) =>
            persistedThreadPageSchema.parse(
              await callDatabaseRpc({ name: "dbGetThreadsPage", payload }),
            ),
        },
        // Legacy `path` field now carries the hostdb-writer binary spawned
        // with `--export-session`; empty defers to lazy resolution at start.
        sessionExportWorker: {
          path: tryResolveHostDbWriterBinary() ?? "",
          dbPath: initialize.dbPath,
        },
        resolveMcpLaunchSnapshot: (projectId) =>
          resolveMcpLaunchSnapshot(getSharedSettings(), dbGetProject(projectId)),
      });
    } else this.administration = null;
  }

  getSupervisorExtraEnv(): Record<string, string> {
    return this.durable.getSupervisorExtraEnv();
  }

  /**
   * Supervisor start-up must wait for the app-controls ingress: the child
   * resolves its extra env (the MCP URL/token) at spawn. Ownership is the
   * durable layer's single-flight start — a failed attempt is retried here on
   * the next supervisor start rather than latched off.
   */
  async prepareSupervisor(): Promise<void> {
    await this.ensureSettingsReady();
    await this.durable.startIngress();
  }

  async startBackgroundServices(): Promise<void> {
    await this.ensureSettingsReady();
    await this.durable.deviceWorkspace.preparePreview();
    this.durable.startBackgroundServices();
    // Reconnection is host-owned and bounded by the runtime, but unreachable
    // children must not hold the local listener or renderer startup hostage.
    void this.options.environments?.start().catch(this.options.reportError);
    await this.remote?.startIfEnabled();
    await this.administration?.start().catch(this.options.reportError);
  }

  observeSupervisorEvent(event: SupervisorEvent): boolean {
    this.administration?.observe(event);
    if (this.durable.observeSupervisorEvent(event)) return true;
    this.remote?.handleSupervisorEvent(event);
    return false;
  }

  /**
   * The supervisor process restarted; its in-session state is gone. Mirrors
   * the headless host: drop cached background-task levels so stale entries
   * cannot shadow the fresh supervisor's live reads.
   */
  handleSupervisorReset(): void {
    this.administration?.reset();
    this.durable.handleSupervisorReset();
    this.remote?.handleSupervisorReset();
  }

  handleSupervisorStarted(): void {
    this.durable.handleSupervisorStarted();
  }

  /**
   * The supervisor shed terminal-output batches in transit, so those bytes
   * never persisted. Remote clients resync from the supervisor's
   * authoritative PTY scrollback through the WS `resync-required` path —
   * headless parity. There is no main-side consumer to notify: the former
   * `thread-scrollback-resync` relay event was dead after V6 B.6 and was
   * deleted with the relay (A2).
   */
  handleSupervisorOutputShed(): void {
    this.remote
      ?.getServer()
      ?.broadcastResyncRequired(
        "Terminal output was shed under backpressure; resynchronize from the host.",
      );
  }

  /**
   * B1: an applied runtime-gap acknowledgement committed in this backend host.
   * Publication only — the durable acknowledgement already cleared the episode,
   * the local renderer receives the core's `thread-reset`, and connected
   * remote clients are told to resync authoritative history (capable clients
   * render the notice; incapable readers are refused 409). This NEVER re-enters
   * supervisor-event persistence, so committed transcript bytes are untouched.
   */
  handleRuntimeGapAcknowledged(_threadId: string): void {
    this.remote?.getServer()?.broadcastResyncRequired(RUNTIME_GAP_ACKNOWLEDGED_RESYNC_REASON);
  }

  publishBrowserEvent(event: import("@/shared/backendHostProtocol").BackendBrowserEvent): void {
    this.browser.publish(event);
  }

  async markLiveThreadsInactive(): Promise<SupervisorEvent[]> {
    const { queueEvents, inactiveEvents, blockedEvents } = await recoverLiveThreads(
      await this.options.host.recoveryBlockedThreadIds(),
    );
    return [...queueEvents, ...inactiveEvents, ...blockedEvents];
  }

  databaseChanged(call: BackendDatabaseCall): void {
    if (!affectsShellProjection(call.name)) return;
    // A row-scoped sync (dbSyncChanges) may carry only a view update; the
    // payload tells whether any project or thread rows actually changed.
    const changedProjects =
      call.name === "dbUpsertProject" ||
      call.name === "dbDeleteProject" ||
      call.name === "dbSyncAll" ||
      (call.name === "dbSyncChanges" &&
        (call.payload.projects.length > 0 || call.payload.deletedProjectIds.length > 0));
    const changedThreads =
      call.name === "dbUpsertThread" ||
      call.name === "dbDeleteThread" ||
      call.name === "dbSyncAll" ||
      (call.name === "dbSyncChanges" &&
        (call.payload.threads.length > 0 || call.payload.deletedThreadIds.length > 0));
    if (changedProjects) {
      this.remote?.getServer()?.publishCatalogChanged();
    }
    if (changedThreads) {
      this.remote
        ?.getServer()
        ?.publishThreadsChanged(dbGetThreads("activity").map((thread) => thread.id));
    }
  }

  /**
   * Guarded pass-through for renderer-initiated supervisor calls. The only
   * guarded procedure is the experiment worktree preparation: the renderer
   * persists the experiment record before invoking it, so an ownership check
   * refuses a DELAYED preparation whose record was removed (creating its
   * worktrees would orphan them), registers an IN-FLIGHT preparation with the
   * project-removal guard (so a concurrent removal drains it before its own
   * worktree teardown), and refuses a preparation for a project already being
   * removed. Everything else is a plain supervisor call.
   */
  callSupervisor<Name extends SupervisorProcedureName>(
    name: Name,
    payload: IpcProcedurePayload<Name>,
    options?: Pick<SupervisorCallOptions, "assertLaunchCurrent" | "trustedUserPrompt">,
  ): Promise<IpcProcedureResult<Name>> {
    const dispatch = (): Promise<IpcProcedureResult<Name>> =>
      options
        ? this.options.host.supervisorClient.call(name, payload, options)
        : this.options.host.supervisorClient.call(name, payload);
    if (name !== "createExperimentWorktrees") return dispatch();
    return runOwnedExperimentWorktreePreparation(
      payload as CreateExperimentWorktreesPayload,
      dispatch,
    );
  }

  call<Name extends BackendServiceProcedureName>(
    name: Name,
    payload: Extract<BackendServiceCall, { name: Name }>["payload"],
  ): BackendServiceResult<Name> | Promise<BackendServiceResult<Name>> {
    switch (name) {
      case "getSharedSettings":
      case "setSharedSettings":
      case "settingsTransactionMutate":
      case "settingsTransactionSnapshot":
      case "setAgentSecretSetting":
      case "removeCrossagentRoutingOverride":
      case "removeCrossagentMemoryEntry":
      case "updateCrossagentMemoryEntryTags":
      case "setProfileEnvironment":
      case "createProfile":
        return this.settings.call(
          name as BackendSettingsProcedureName,
          payload as never,
        ) as unknown as BackendServiceResult<Name>;
      case "getRemoteAccessPairing":
        // User-facing pairing surface: the always-on loopback-only instance
        // reports `disabled` so it stays undiscoverable (V5 plan 2.5).
        return (this.remote?.getPairingInfo() ??
          getRemoteAccessPairingInfo(null)) as BackendServiceResult<Name>;
      case "getManagedLoopbackBootstrap":
        return (
          this.remote?.getManagedLoopbackBootstrap(
            (payload as { browserExtension?: boolean } | undefined)?.browserExtension === true
              ? { browserExtension: true }
              : undefined,
          ) ?? (Promise.resolve(null) as Promise<BackendServiceResult<Name>>)
        );
      case "refreshRemoteAccessPairing": {
        // Refresh mints/rotates the DISPLAYED QR credential — only meaningful
        // when remote access is user-enabled (V5 plan 2.5 gating).
        if (!this.remote?.isUserEnabled()) {
          return (
            this.remote?.getPairingInfo() ??
            (getRemoteAccessPairingInfo(null) as BackendServiceResult<Name>)
          );
        }
        const server = this.remote?.getServer();
        const preset = (payload as { preset?: "operator" | "viewer" }).preset;
        return Promise.resolve(
          server?.issuePairingUrl("Settings QR", preset ? { preset } : undefined),
        ).then(
          () =>
            (this.remote?.getPairingInfo() ??
              getRemoteAccessPairingInfo(server ?? null)) as BackendServiceResult<Name>,
        );
      }
      case "setRemoteAccessEnabled":
        return this.requireRemote().setEnabled(
          (payload as { enabled: boolean }).enabled,
        ) as Promise<BackendServiceResult<Name>>;
      case "getRemoteAccessTailscaleStatus":
        return this.requireRemote().getTailscaleStatus() as Promise<BackendServiceResult<Name>>;
      case "setRemoteAccessLanEnabled":
        // Retired: the Remote Access switch is the only exposure gate. The
        // procedure stays so a published peer still resolves it (removing it
        // would move the client/host hop); it changes nothing.
        return this.requireRemote().getPairingInfo() as BackendServiceResult<Name>;
      case "setRemoteAccessTailscaleHttps":
        return this.requireRemote().setTailscaleHttps(
          (payload as { enabled: boolean }).enabled,
        ) as Promise<BackendServiceResult<Name>>;
      case "startTailscale":
        return this.requireRemote().startTailscale() as Promise<BackendServiceResult<Name>>;
      case "setRemoteAccessAdvertisedUrl":
        return this.requireRemote().setAdvertisedUrl((payload as { url: string }).url) as Promise<
          BackendServiceResult<Name>
        >;
      case "revokeRemoteAccessSession": {
        const server = this.remote?.getServer();
        if (!server) return { revoked: false } as BackendServiceResult<Name>;
        return Promise.resolve(
          server.revokeAccessSession((payload as { sessionId: string }).sessionId),
        ).then((revoked) => ({ revoked }) as BackendServiceResult<Name>);
      }
      case "publishRemoteGitSummaries":
        this.durable.gitSummaries.setSupplementalSummaries(
          (payload as { summaries: never }).summaries,
        );
        return undefined as BackendServiceResult<Name>;
      case "getAutomationsSnapshot":
        return this.durable.scheduleService.snapshot(payload as never) as Promise<
          BackendServiceResult<Name>
        >;
      case "getScheduleRunInbox":
        return this.durable.scheduleService.inbox(payload as never) as Promise<
          BackendServiceResult<Name>
        >;
      case "updateScheduleRunState":
        return this.durable.scheduleService.updateRunState(payload as never) as Promise<
          BackendServiceResult<Name>
        >;
      case "cancelScheduleRun":
        return this.durable.scheduleService.cancelRun(
          (payload as { id: string }).id,
        ) as BackendServiceResult<Name>;
      case "getSchedules":
        return this.durable.scheduleService.list() as Promise<BackendServiceResult<Name>>;
      case "createSchedule":
      case "updateSchedule":
      case "runScheduleNow": {
        const service = this.durable.scheduleService;
        const input = payload as { id: string; task: never };
        const task =
          name === "createSchedule"
            ? service.create(payload as never)
            : name === "updateSchedule"
              ? service.update(input.id, input.task)
              : service.runNow(input.id);
        const receipt = service.pending?.(task.id);
        return (receipt ? receipt.then(() => task) : task) as
          | BackendServiceResult<Name>
          | Promise<BackendServiceResult<Name>>;
      }
      case "deleteSchedule": {
        const id = (payload as { id: string }).id;
        const service = this.durable.scheduleService;
        service.delete(id);
        return service.pending?.(id) as
          | BackendServiceResult<Name>
          | Promise<BackendServiceResult<Name>>;
      }
      case "getPrWatch": {
        const input = payload as { projectId: string; prNumber: number };
        return this.durable.prWatchService.get(
          input.projectId,
          input.prNumber,
        ) as BackendServiceResult<Name>;
      }
      case "checkPrWatch": {
        const input = payload as { projectId: string; prNumber: number };
        this.durable.prWatchService.requestCheck(input.projectId, input.prNumber);
        return undefined as BackendServiceResult<Name>;
      }
      case "upsertPrWatch":
        return this.durable.prWatchService.upsert(payload as never) as Promise<
          BackendServiceResult<Name>
        >;
      case "upsertForgePrWatch":
        return this.durable.prWatchService.upsertScoped(payload as never) as Promise<
          BackendServiceResult<Name>
        >;
      case "deletePrWatch": {
        const input = payload as { projectId: string; prNumber: number };
        return this.durable.prWatchService.delete(input.projectId, input.prNumber) as Promise<
          BackendServiceResult<Name>
        >;
      }
      case "syncPrWatchAgent":
        return this.durable.prWatchService.syncAgent(payload as never) as Promise<
          BackendServiceResult<Name>
        >;
      case "getProfileCoreStats":
        return getProfileCoreStats(payload as never) as Promise<BackendServiceResult<Name>>;
      case "getProfileTokenStats":
        return getProfileTokenStats(payload as never) as Promise<BackendServiceResult<Name>>;
      case "getProfileDevices":
        return getProfileDevicesResponse() as Promise<BackendServiceResult<Name>>;
      case "getProfileIdentity":
        return getProfileIdentityResponse() as Promise<BackendServiceResult<Name>>;
      case "setProfileIdentity":
        return setProfileIdentityResponse(payload as never) as Promise<BackendServiceResult<Name>>;
      case "updateStatusChanged":
        this.updateStatus = (payload as { status: RemoteHostUpdateStatus | null }).status;
        return undefined as BackendServiceResult<Name>;
      case "setRendererWindowPresent":
        this.rendererWindowPresent = (payload as { present: boolean }).present;
        // Renderer-pushed summaries are only refreshed while a window polls.
        if (!this.rendererWindowPresent) this.durable.gitSummaries.clearSupplementalSummaries();
        return undefined as BackendServiceResult<Name>;
    }
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    const barrier = Promise.withResolvers<void>();
    this.disposal = barrier.promise;
    void joinRuntimeShutdown(
      [
        () => this.stopProjectionWatch(),
        () => this.projectIconRefresher?.dispose(),
        () => this.administration?.dispose(),
        () => this.durable.dispose(),
        () => this.browser.dispose(),
        () => this.remote?.dispose(),
        // Drains any queued authority commit before the process closes the file.
        () => this.settings.dispose(),
      ],
      "Backend desktop services did not shut down cleanly.",
    ).then(barrier.resolve, barrier.reject);
    return this.disposal;
  }

  private requireRemote(): DesktopRemoteAccessController {
    if (!this.remote) throw new Error("Desktop remote access is not configured.");
    return this.remote;
  }
}
