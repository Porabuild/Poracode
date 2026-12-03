import type {
  ManageAgentCredentialsPayload,
  ManageAgentCredentialsResult,
  ManageModelProvidersPayload,
  ManageModelProvidersResult,
  ManageAgentPluginsPayload,
  ManageAgentPluginsResult,
  AgentKind,
  AgentStatus,
  AgentStatusesResponse,
  AcpRegistryInstallTarget,
  AcpRegistryListResult,
  AcpRegistryMutationResult,
  GetAgentStatusesPayload,
  SelectedAgentProbePayload,
  AuthenticateAcpAgentPayload,
  ControlAcpAuthenticationPayload,
  InstallAcpRegistryAgentPayload,
  LogoutAcpAgentPayload,
  SetAcpRegistryAgentAuthPayload,
  UpdateAcpRegistryAgentPayload,
  UpdateAgentBinaryPayload,
  UpdateAgentBinaryResult,
  GetLatestAgentVersionPayload,
  GetLatestAgentVersionResult,
  GetAgentConfigDefaultsPayload,
  GetAgentConfigDefaultsResult,
  ResolveAgentAccountPayload,
  ResolveAgentAccountResult,
  RemoveAcpRegistryAgentPayload,
} from "@/shared/contracts";
import {
  acpGenericKind,
  extractAcpGenericInstanceId,
  controlAcpAuthenticationPayloadSchema,
} from "@/shared/contracts";
import type { ChildProcessLifetime } from "@/shared/childProcessLifetime";
import { joinRuntimeShutdown } from "@/shared/joinRuntimeShutdown";
import { withAcpAuthenticationOwnership } from "../agents/acp/probe";
import { msg } from "@/shared/messages";
import { verifyAcpGenericAuthentication } from "../agents/acp-generic";
import {
  dispatchAcpAuthenticate,
  dispatchAcpLogout,
  envContextFromPayload,
  isUnsupportedAcpLogoutError,
} from "../agents/acp";
import { buildAgentRegistryEntries } from "../agents/registry";
import { isMockAgentLaunchEnforced } from "../agentLaunchGuard";
import {
  autoUpdateAcpRegistryAgents,
  backfillAcpRegistryAgentIcons,
  cacheLocalAcpRegistryIcons,
  fetchAcpRegistry,
  installAcpRegistryAgent as installAcpRegistryAgentFromRegistry,
  persistAcpRegistrySettingsMigrations,
  pruneWslAcpRegistryPendingDeletes,
  readAcpRegistrySettings,
  repairAcpRegistryInstallLayouts,
  removeAcpRegistryAgent as removeAcpRegistryAgentFromRegistry,
  setAcpGenericAgentAuthAcknowledged,
  setAcpRegistryAgentAuth as setAcpRegistryAgentAuthInRegistry,
  updateAcpRegistryAgent as updateAcpRegistryAgentFromRegistry,
} from "../agents/acpRegistry";
import { pruneAcpRegistryPendingDeletes } from "../agents/acpRegistryInstallDir";
import {
  detectProbeLocation,
  readDetectedVersion,
  type AgentAdapter,
  type AgentEnvContext,
} from "../agents/base";
import {
  getLatestSupportedNpmPackageVersion,
  getLatestVersionForAdapter,
  runUpdateCommandWithFallback,
} from "../agents/updateAgent";
import { clearAgentBinaryPathCache } from "../agents/binaryResolver";
import { acpAutoInstallKey, collectFirstClassAcpAutoInstalls } from "./firstClassAcpAutoInstall";
import type { AgentStatusService } from "./agentStatusService";
import type { SupervisorSharedSettingsCache } from "./supervisorSharedSettings";
import type { SupervisorSettingsWriter } from "./supervisorSettingsWriter";

/**
 * Auto-install attempts per supervisor process lifetime. Each attempt of a
 * binary-backed registry agent downloads the provider's full archive, so a
 * deterministic failure must not loop: after this many failures the agent is
 * abandoned (in-memory) until the next app start, and the settings page's
 * manual install remains available throughout.
 */
const FIRST_CLASS_ACP_AUTO_INSTALL_MAX_ATTEMPTS = 3;
/**
 * Delay before the next attempt after failure N: base * 2^(N-1) — 15 min, then
 * 30 min. Long enough that polling cannot hammer a download, short enough that
 * a machine which was offline (or whose CDN fetch blipped) at launch reconciles
 * without restarting the app.
 */
const FIRST_CLASS_ACP_AUTO_INSTALL_RETRY_DELAY_MS = 15 * 60_000;

function firstClassAutoInstallRetryDelayMs(failures: number): number {
  return FIRST_CLASS_ACP_AUTO_INSTALL_RETRY_DELAY_MS * 2 ** (Math.max(failures, 1) - 1);
}

export interface AgentRegistryServiceDeps {
  adapters: Map<AgentKind, AgentAdapter>;
  settingsPath: string;
  /** Commits registry records through the canonical settings owner. */
  settingsWriter: SupervisorSettingsWriter;
  baseDir: string;
  acpIconsDir: string;
  sharedSettingsCache: SupervisorSharedSettingsCache;
  getAgentStatusService: () => AgentStatusService;
  getActiveWslProjectDistros: () => string[];
  /** Stop every live thread hosting `agentKind`. */
  closeThreadsForAgentKind: (agentKind: AgentKind) => Promise<void>;
}

/**
 * Owns the agent/ACP registry cluster: adapter rebuilds from persisted registry
 * settings, agent status queries, the ACP registry
 * list/install/update/remove/auth surface, agent binary updates, and ACP
 * authenticate/logout. Extracted verbatim from
 * `SupervisorRuntime`; the runtime keeps thin delegates so its public API is
 * unchanged.
 */
export class AgentRegistryService {
  private authenticationStopped = false;
  private readonly authentications = new Map<
    string,
    {
      controller: AbortController;
      pending: Promise<void>;
      processes: Set<ChildProcessLifetime>;
      settled: boolean;
    }
  >();
  // Fresh UUIDs are mandatory. Bound replay/cancel-before-start receipts without
  // expiring or evicting any live process custody.
  private readonly retiredAuthentications = new Set<string>();
  private readonly wslRegistryMaintenance = new Map<string, Promise<void>>();

  /** Short-lived per-kind cache for resolved provider accounts, so reopening
   * the settings page doesn't re-run a possibly process-spawning probe. */
  private readonly agentAccountCache = new Map<
    string,
    { value: NonNullable<ResolveAgentAccountResult["account"]>; at: number }
  >();

  /**
   * Auto-install bookkeeping for this supervisor process, keyed by agent id +
   * environment. In-memory only — every boot starts clean. Recorded before the
   * attempt so a status-query burst cannot start several downloads of the same
   * artifact. A failure schedules the next attempt exponentially later (see
   * {@link firstClassAutoInstallRetryDelayMs}); once
   * {@link FIRST_CLASS_ACP_AUTO_INSTALL_MAX_ATTEMPTS} attempts have failed the
   * entry is abandoned and never retried this process — a deterministic
   * post-extract failure used to re-download a provider's full archive every
   * cooldown forever.
   */
  private readonly acpAutoInstallSweeps = new Map<
    string,
    { at: number; installed: boolean; failures: number; abandoned: boolean }
  >();
  /** One skip note per process for the enforced-mock case (in-memory). */
  private mockAutoInstallSkipWarned = false;
  /** Settings files confirmed free of legacy Antigravity ACP state on disk. */
  private readonly aliasPersistCheckedPaths = new Set<string>();
  /**
   * Registry input that produced each live adapter, by kind. An adapter is
   * only replaced when this changes; otherwise the instance — and the runtime
   * state its `detectInstall` learned (e.g. which Antigravity runtimes exist,
   * which decides the Crossagents lane) — survives the per-poll rebuild.
   */
  private readonly adapterInputKeys = new Map<AgentKind, string>();
  /** First setup establishes input identity without discarding a valid warm cache. */
  private registryInitialized = false;

  constructor(private readonly deps: AgentRegistryServiceDeps) {}

  async manageAgentPlugins(payload: ManageAgentPluginsPayload): Promise<ManageAgentPluginsResult> {
    const adapter = this.deps.adapters.get(payload.agentKind);
    if (!adapter?.managePlugins)
      throw new Error("This provider does not support package management.");
    return adapter.managePlugins(payload);
  }

  async manageAgentCredentials(
    payload: ManageAgentCredentialsPayload,
  ): Promise<ManageAgentCredentialsResult> {
    const adapter = this.deps.adapters.get(payload.agentKind);
    if (!adapter?.manageCredentials)
      throw new Error("This provider does not support credential management.");
    return adapter.manageCredentials(payload);
  }

  async manageModelProviders(
    payload: ManageModelProvidersPayload,
  ): Promise<ManageModelProvidersResult> {
    const adapter = this.deps.adapters.get(payload.agentKind);
    if (!adapter?.manageModelProviders)
      throw new Error("This provider does not support model provider management.");
    return adapter.manageModelProviders(payload);
  }

  private get agentStatusService(): AgentStatusService {
    return this.deps.getAgentStatusService();
  }

  private firstClassAdapterForRegistryId(agentId: string): AgentAdapter | undefined {
    return [...this.deps.adapters.values()].find(
      (adapter) => adapter.firstClassAcpRegistryId === agentId,
    );
  }

  private adapterKindForRegistryId(agentId: string): AgentKind {
    return this.firstClassAdapterForRegistryId(agentId)?.kind ?? acpGenericKind(agentId);
  }

  private firstClassRegistryIdsByKind(): Map<AgentKind, string> {
    return new Map(
      [...this.deps.adapters.values()].flatMap((adapter) =>
        adapter.firstClassAcpRegistryId
          ? [[adapter.kind, adapter.firstClassAcpRegistryId] as const]
          : [],
      ),
    );
  }

  /** Run the reconciliation off the request path; it must never reject a status query. */
  scheduleFirstClassAcpAutoInstall(response: Pick<AgentStatusesResponse, "windows" | "wsl">): void {
    void this.autoInstallFirstClassAcpRuntimes(response).catch((error) => {
      console.warn("[supervisor] first-class ACP auto-install failed", error);
    });
  }

  /**
   * Complete a half-installed first-class provider: its CLI is detected but the
   * ACP registry artifact backing chat is not, so chat would silently stay
   * unavailable. Best-effort and fire-and-forget — a failed install just leaves
   * the terminal runtime, and an agent the user explicitly removed stays
   * removed (`acpRegistryAutoInstallOptOuts`).
   */
  private async autoInstallFirstClassAcpRuntimes({
    windows,
    wsl,
  }: Pick<AgentStatusesResponse, "windows" | "wsl">): Promise<void> {
    // The sweep verifies each installed artifact with an ACP capability probe —
    // a `session-probe` lane launch. Under an enforced mock session that lane is
    // refused unconditionally, so the probe can never succeed and every attempt
    // would download the provider's full archive, extract it, refuse the probe,
    // and cleanse — forever (the 24 h soak's churn-loop). Skip the whole sweep
    // there; the settings page's manual install still surfaces the refusal.
    if (isMockAgentLaunchEnforced()) {
      if (!this.mockAutoInstallSkipWarned) {
        this.mockAutoInstallSkipWarned = true;
        console.warn(
          "[supervisor] mock agents enforced: skipping first-class ACP auto-install — " +
            "the artifact probe would be refused, so the download could never complete",
        );
      }
      return;
    }
    const candidates = collectFirstClassAcpAutoInstalls({
      statuses: [...windows, ...wsl],
      firstClassRegistryIds: this.firstClassRegistryIdsByKind(),
    });
    if (candidates.length === 0) return;

    const optedOut = new Set(
      readAcpRegistrySettings(this.deps.settingsPath).acpRegistryAutoInstallOptOuts,
    );
    const installedKinds = new Set<AgentKind>();
    for (const task of candidates) {
      const sweepKey = acpAutoInstallKey(task);
      const previous = this.acpAutoInstallSweeps.get(sweepKey);
      const now = Date.now();
      // A different discovery request can start this target while an earlier
      // target is installing. Check again immediately before claiming it.
      if (
        previous &&
        (previous.installed ||
          previous.abandoned ||
          now - previous.at < firstClassAutoInstallRetryDelayMs(previous.failures))
      ) {
        continue;
      }
      const sweep = {
        at: now,
        installed: false,
        failures: previous?.failures ?? 0,
        abandoned: false,
      };
      this.acpAutoInstallSweeps.set(sweepKey, sweep);
      // An opt-out is the user's decision, not a failure: settle it so the
      // backoff never reopens the question.
      if (optedOut.has(task.agentId)) {
        sweep.installed = true;
        continue;
      }
      try {
        await installAcpRegistryAgentFromRegistry({
          agentId: task.agentId,
          baseDir: this.deps.baseDir,
          settingsPath: this.deps.settingsPath,
          settingsWriter: this.deps.settingsWriter,
          iconsDir: this.deps.acpIconsDir,
          target: task.target,
          adapterKind: task.agentKind,
          installKind: "first-class",
          respectAutoInstallOptOut: true,
        });
        installedKinds.add(task.agentKind);
        sweep.installed = true;
      } catch (error) {
        sweep.failures += 1;
        const message = error instanceof Error ? error.message : String(error);
        if (sweep.failures >= FIRST_CLASS_ACP_AUTO_INSTALL_MAX_ATTEMPTS) {
          sweep.abandoned = true;
          console.warn(
            `[supervisor] auto-install of ${task.agentId} for ${task.agentKind} failed ` +
              `${sweep.failures} times; giving up until the next app start. ` +
              `Last error: ${message}. Its agent settings page offers a manual install.`,
          );
        } else {
          const retryDelayMs = firstClassAutoInstallRetryDelayMs(sweep.failures);
          console.warn(
            `[supervisor] auto-install of ${task.agentId} for ${task.agentKind} failed ` +
              `(attempt ${sweep.failures}/${FIRST_CLASS_ACP_AUTO_INSTALL_MAX_ATTEMPTS}): ${message}; ` +
              `retrying in ~${Math.round(retryDelayMs / 60_000)} minutes`,
          );
        }
      }
    }
    if (installedKinds.size === 0) return;
    this.deps.sharedSettingsCache.invalidate();
    this.refreshAgentRegistryAdapters();
    await this.refreshAffectedAgentStatuses([...installedKinds]);
  }

  private firstClassRegistryAgents(): Readonly<Record<string, AgentKind>> {
    return Object.fromEntries(
      [...this.deps.adapters.values()].flatMap((adapter) =>
        adapter.firstClassAcpRegistryId
          ? [[adapter.firstClassAcpRegistryId, adapter.kind] as const]
          : [],
      ),
    );
  }

  async listWslDistros(): Promise<string[]> {
    return this.agentStatusService.listWslDistros();
  }

  /**
   * Convert remote acp-generic icon URLs to locally-cached ones at launch so
   * the renderer receives `poracode-local://` icons this session (and
   * instantly on every future launch).
   */
  async cacheLocalAcpIconsOnLaunch(): Promise<void> {
    try {
      const changed = await cacheLocalAcpRegistryIcons({
        settingsPath: this.deps.settingsPath,
        settingsWriter: this.deps.settingsWriter,
        iconsDir: this.deps.acpIconsDir,
      });
      if (changed) await this.propagateAcpRegistryChange();
    } catch (error) {
      console.warn("[supervisor] launch ACP icon cache failed", error);
    }
  }

  /**
   * Propagate an acp-generic settings change (icon localization, registry
   * update): invalidate the settings cache, rebuild adapters, and refresh the
   * affected acp-generic statuses so the renderer picks up fresh icons/auth.
   * Best-effort — refresh failures are swallowed so callers stay resilient.
   */
  private async propagateAcpRegistryChange(): Promise<void> {
    this.deps.sharedSettingsCache.invalidate();
    this.refreshAgentRegistryAdapters();
    const settings = readAcpRegistrySettings(this.deps.settingsPath);
    const acpKinds = Object.entries(settings.agentInstances)
      .filter(([, instance]) => instance.driver === "acp-generic")
      .map(([id]) => this.adapterKindForRegistryId(id));
    if (acpKinds.length === 0) return;
    try {
      await this.agentStatusService.refreshAgentStatuses({
        wslDistros: this.deps.getActiveWslProjectDistros(),
        scope: { agentKinds: acpKinds },
      });
    } catch (error) {
      console.warn("[supervisor] refresh after acp-generic settings change failed", error);
    }
  }

  refreshAgentRegistryAdapters(): void {
    // The migration persist reads and parses the whole settings file; once it
    // reports the file clean, skip it on every later status poll. Reads
    // normalize the alias in memory, so the build below never waits on it.
    const settingsPath = this.deps.settingsPath;
    if (!this.aliasPersistCheckedPaths.has(settingsPath)) {
      this.aliasPersistCheckedPaths.add(settingsPath);
      void persistAcpRegistrySettingsMigrations(this.deps).then(
        (migrated) => {
          if (!migrated) return;
          // Recheck on the next poll so a clean file is confirmed, not assumed.
          this.aliasPersistCheckedPaths.delete(settingsPath);
          this.deps.sharedSettingsCache.invalidate();
        },
        // Retried next launch; reads keep normalizing the alias meanwhile.
        (error: unknown) =>
          console.warn("[supervisor] ACP alias settings migration was not saved", error),
      );
    }
    const settings = readAcpRegistrySettings(this.deps.settingsPath);
    const entries = buildAgentRegistryEntries(Object.values(settings.agentInstances));
    const nextKinds = new Set(entries.map((entry) => entry.adapter.kind));
    const changedKinds: string[] = [];
    for (const kind of [...this.deps.adapters.keys()]) {
      if (!nextKinds.has(kind)) {
        this.deps.adapters.delete(kind);
        this.adapterInputKeys.delete(kind);
        changedKinds.push(kind);
      }
    }
    for (const { adapter, inputKey } of entries) {
      const existing = this.deps.adapters.get(adapter.kind);
      if (existing && this.adapterInputKeys.get(adapter.kind) === inputKey) continue;
      this.deps.adapters.set(adapter.kind, adapter);
      this.adapterInputKeys.set(adapter.kind, inputKey);
      changedKinds.push(adapter.kind);
    }
    if (this.registryInitialized) this.agentStatusService.reconcileAgentRegistry(changedKinds);
    this.registryInitialized = true;
  }

  private async refreshAffectedAgentStatus(agentKind: string): Promise<void> {
    await this.refreshAffectedAgentStatuses([agentKind]);
  }

  private async refreshAffectedAgentStatuses(agentKinds: AgentKind[]): Promise<void> {
    try {
      await this.agentStatusService.refreshAgentStatuses({
        wslDistros: this.deps.getActiveWslProjectDistros(),
        scope: { agentKinds },
      });
    } catch (error) {
      console.warn(
        `[supervisor] refreshAffectedAgentStatuses failed for ${agentKinds.join(", ")}`,
        error,
      );
    }
  }

  private sharedInstallationAgentKinds(
    updatedStatus: AgentStatus,
    candidateStatuses: readonly AgentStatus[],
  ): AgentKind[] {
    const executablePath = updatedStatus.executablePath;
    if (!executablePath) return [updatedStatus.kind];
    const kinds = [
      ...new Set(
        candidateStatuses
          .filter(
            (candidate) =>
              candidate.installed &&
              candidate.executablePath === executablePath &&
              candidate.envKind === updatedStatus.envKind &&
              candidate.envDistro === updatedStatus.envDistro,
          )
          .map((candidate) => candidate.kind),
      ),
    ];
    return kinds.length > 0 ? kinds : [updatedStatus.kind];
  }

  async getAgentStatuses(payload: GetAgentStatusesPayload): Promise<AgentStatusesResponse> {
    this.deps.sharedSettingsCache.invalidate();
    this.refreshAgentRegistryAdapters();
    const response = await this.agentStatusService.getAgentStatuses(payload);
    this.scheduleFirstClassAcpAutoInstall(response);
    return response;
  }

  cancelAgentDiscovery(): AgentStatusesResponse {
    return this.agentStatusService.cancelAgentDiscovery();
  }

  async refreshAgentStatuses(payload: GetAgentStatusesPayload): Promise<AgentStatusesResponse> {
    this.deps.sharedSettingsCache.invalidate();
    this.refreshAgentRegistryAdapters();
    const response = await this.agentStatusService.refreshAgentStatuses(payload);
    if (!payload.scope) this.scheduleFirstClassAcpAutoInstall(response);
    return response;
  }

  async probeSelectedAgent(payload: SelectedAgentProbePayload) {
    this.deps.sharedSettingsCache.invalidate();
    this.refreshAgentRegistryAdapters();
    return this.agentStatusService.probeSelectedAgent(payload);
  }

  /**
   * Delete native install directories parked while an agent binary was locked.
   * WSL cleanup waits until the distro is requested.
   */
  async pruneAcpRegistryLeftoversOnLaunch(): Promise<void> {
    await pruneAcpRegistryPendingDeletes(this.deps.baseDir);
  }

  async prepareWslRegistryInstallations(distro: string): Promise<void> {
    let maintenance = this.wslRegistryMaintenance.get(distro);
    if (!maintenance) {
      maintenance = (async () => {
        const records = readAcpRegistrySettings(this.deps.settingsPath).acpRegistryInstalledAgents;
        if (!Object.values(records).some((record) => record.installations?.wsl?.[distro])) return;
        await pruneWslAcpRegistryPendingDeletes(distro).catch((error) => {
          console.warn(`[supervisor] WSL ACP leftover sweep failed for ${distro}`, error);
        });
        await repairAcpRegistryInstallLayouts({
          settingsPath: this.deps.settingsPath,
          settingsWriter: this.deps.settingsWriter,
          wslDistros: [distro],
        }).catch((error) => {
          console.warn(`[supervisor] WSL ACP install layout repair failed for ${distro}`, error);
        });
      })();
      this.wslRegistryMaintenance.set(distro, maintenance);
    }
    await maintenance;
  }

  /**
   * Bring already-extracted registry artifacts up to the current install
   * layout (see `ACP_REGISTRY_INSTALL_LAYOUT_VERSION`) and refresh the affected
   * statuses when a repair landed, so a chat runtime that failed its first
   * probe for a layout reason recovers this session.
   */
  async repairAcpRegistryInstallLayoutsOnLaunch(): Promise<void> {
    try {
      const changed = await repairAcpRegistryInstallLayouts({
        settingsPath: this.deps.settingsPath,
        settingsWriter: this.deps.settingsWriter,
        wslDistros: [],
      });
      if (changed) await this.propagateAcpRegistryChange();
    } catch (error) {
      console.warn("[supervisor] launch ACP install layout repair failed", error);
    }
  }

  async listAcpRegistry(): Promise<AcpRegistryListResult> {
    const registry = await fetchAcpRegistry();
    let changed = await backfillAcpRegistryAgentIcons({
      registry,
      settingsPath: this.deps.settingsPath,
      settingsWriter: this.deps.settingsWriter,
      iconsDir: this.deps.acpIconsDir,
    });
    const autoUpdate = await autoUpdateAcpRegistryAgents({
      registry,
      baseDir: this.deps.baseDir,
      settingsPath: this.deps.settingsPath,
      settingsWriter: this.deps.settingsWriter,
      iconsDir: this.deps.acpIconsDir,
      firstClassAgents: this.firstClassRegistryAgents(),
      wslDistros: this.deps.getActiveWslProjectDistros(),
    });
    if (autoUpdate.changed.length > 0) changed = true;
    if (changed) await this.propagateAcpRegistryChange();
    return registry;
  }

  /**
   * Payload additions shared by install/update: the requested environment plus
   * the first-class alias bookkeeping when a built-in adapter adopts this id.
   */
  private registryInstallOverrides(payload: {
    agentId: string;
    target?: AcpRegistryInstallTarget | undefined;
  }) {
    return {
      ...(payload.target ? { target: payload.target } : {}),
      ...(this.firstClassAdapterForRegistryId(payload.agentId)
        ? {
            adapterKind: this.adapterKindForRegistryId(payload.agentId),
            installKind: "first-class" as const,
          }
        : {}),
    };
  }

  async installAcpRegistryAgent(
    payload: InstallAcpRegistryAgentPayload,
  ): Promise<AcpRegistryMutationResult> {
    const installed = await installAcpRegistryAgentFromRegistry({
      agentId: payload.agentId,
      baseDir: this.deps.baseDir,
      settingsPath: this.deps.settingsPath,
      settingsWriter: this.deps.settingsWriter,
      iconsDir: this.deps.acpIconsDir,
      ...this.registryInstallOverrides(payload),
    });
    this.deps.sharedSettingsCache.invalidate();
    this.refreshAgentRegistryAdapters();
    await this.refreshAffectedAgentStatus(this.adapterKindForRegistryId(payload.agentId));
    return { installed };
  }

  async updateAcpRegistryAgent(
    payload: UpdateAcpRegistryAgentPayload,
  ): Promise<AcpRegistryMutationResult> {
    const installed = await updateAcpRegistryAgentFromRegistry({
      agentId: payload.agentId,
      baseDir: this.deps.baseDir,
      settingsPath: this.deps.settingsPath,
      settingsWriter: this.deps.settingsWriter,
      iconsDir: this.deps.acpIconsDir,
      ...this.registryInstallOverrides(payload),
    });
    this.deps.sharedSettingsCache.invalidate();
    this.refreshAgentRegistryAdapters();
    await this.refreshAffectedAgentStatus(this.adapterKindForRegistryId(payload.agentId));
    return { installed };
  }

  async updateAgentBinary(payload: UpdateAgentBinaryPayload): Promise<UpdateAgentBinaryResult> {
    const adapter = this.deps.adapters.get(payload.agentKind);
    if (!adapter) {
      return {
        ok: false,
        strategy: "unsupported",
        output: `No adapter registered for agent kind "${payload.agentKind}".`,
      };
    }

    const envContext: AgentEnvContext = {
      envKind: payload.envKind,
      ...(payload.wslDistro ? { wslDistro: payload.wslDistro } : {}),
      baseDir: this.deps.baseDir,
    };

    const wslDistros = payload.envKind === "wsl" && payload.wslDistro ? [payload.wslDistro] : [];
    const statuses = await this.agentStatusService.refreshAgentStatuses({
      wslDistros,
      scope: {
        agentKinds: [payload.agentKind],
        envs:
          payload.envKind === "wsl" && payload.wslDistro
            ? [{ kind: "wsl", distro: payload.wslDistro }]
            : [{ kind: "native" }],
      },
    });
    const pool = payload.envKind === "wsl" ? statuses.wsl : statuses.windows;
    const status = pool.find(
      (entry) =>
        entry.kind === payload.agentKind &&
        (payload.envKind !== "wsl" || entry.envDistro === payload.wslDistro),
    );
    if (!status || !status.installed) {
      return {
        ok: false,
        strategy: "unsupported",
        output: `${adapter.label} is not installed in the requested environment.`,
      };
    }

    const verifyBuiltInVersionChange = (status.update ?? adapter.update)
      ?.verifyBuiltInVersionChange;
    const result =
      verifyBuiltInVersionChange && status.version
        ? await runUpdateCommandWithFallback(adapter, status, envContext, {
            verifyBuiltInSuccess: async () => {
              const refreshedVersion = await readDetectedVersion(
                detectProbeLocation(envContext),
                status.executablePath,
                ["--version"],
              );
              return refreshedVersion !== undefined && refreshedVersion !== status.version;
            },
          })
        : await runUpdateCommandWithFallback(adapter, status, envContext);
    // A failed update of an adapter that verifies its install may still have
    // changed it on disk (a launcher that no longer starts), and the result does
    // not say which failure it was, so re-detect instead of serving the status
    // from before the update.
    const installMayHaveChanged =
      result.ok ||
      (adapter.postUpdateHealthArgs !== undefined && result.strategy !== "unsupported");
    if (installMayHaveChanged) {
      // Drop the cached executable path so the next detection probe runs a
      // fresh `command -v` / `where.exe`. Without this we keep returning the
      // old path; for most package managers the path doesn't change after
      // an update, but for nvm/fnm/asdf and similar version-managed setups
      // the new binary can land at a different prefix and the cached entry
      // would resolve to a stale shim.
      clearAgentBinaryPathCache();
      await this.refreshAffectedAgentStatuses(this.sharedInstallationAgentKinds(status, pool));
    }
    return result;
  }

  async getLatestAgentVersion(
    payload: GetLatestAgentVersionPayload,
  ): Promise<GetLatestAgentVersionResult> {
    // A provider-managed package (Cursor's SDK, for example) has its own
    // release window, independent of the agent's CLI channel.
    if (payload.npmPackage) {
      return getLatestSupportedNpmPackageVersion(payload.npmPackage);
    }
    const adapter = this.deps.adapters.get(payload.agentKind);
    if (!adapter) return { source: "unknown" };
    const { agentKind, wslDistro } = payload;
    const cached = wslDistro
      ? this.agentStatusService.getCachedWslStatus(agentKind, wslDistro)
      : this.agentStatusService.getCachedNativeStatus?.(agentKind);
    let status = cached;
    if (
      !status &&
      (adapter.resolveLatestVersionUpdateInfo || (wslDistro && adapter.update?.brew))
    ) {
      const refreshed = await this.agentStatusService.refreshAgentStatuses({
        wslDistros: wslDistro ? [wslDistro] : [],
        scope: {
          agentKinds: [agentKind],
          envs: [wslDistro ? { kind: "wsl", distro: wslDistro } : { kind: "native" }],
        },
      });
      status = (wslDistro ? refreshed.wsl : refreshed.windows).find(
        (entry) =>
          entry.kind === agentKind &&
          (!wslDistro || entry.envDistro?.toLowerCase() === wslDistro.toLowerCase()),
      );
    }
    return getLatestVersionForAdapter(adapter, {
      getStatus: () => status,
      ...(wslDistro ? { wslDistro } : {}),
      baseDir: this.deps.baseDir,
    });
  }

  async getAgentConfigDefaults(
    payload: GetAgentConfigDefaultsPayload,
  ): Promise<GetAgentConfigDefaultsResult> {
    const adapter = this.deps.adapters.get(payload.agentKind);
    if (!adapter?.readConfigDefaults) return { defaults: {} };
    const defaults = await adapter.readConfigDefaults().catch((error) => {
      console.warn(`[supervisor] ${payload.agentKind} config defaults read failed:`, error);
      return {};
    });
    return { defaults };
  }

  async resolveAgentAccount(
    payload: ResolveAgentAccountPayload,
  ): Promise<ResolveAgentAccountResult> {
    const adapter = this.deps.adapters.get(payload.agentKind);
    if (!adapter?.resolveAccount) return {};

    const ACCOUNT_TTL_MS = 5 * 60_000;
    const cached = this.agentAccountCache.get(payload.agentKind);
    if (cached && Date.now() - cached.at < ACCOUNT_TTL_MS) return { account: cached.value };

    const wslDistros = payload.wslDistros ?? [];
    const { windows, wsl } = await this.agentStatusService.getAgentStatuses({ wslDistros });
    const detected =
      windows.find((status) => status.kind === payload.agentKind && status.installed) ??
      wsl.find((status) => status.kind === payload.agentKind && status.installed);
    const account = await adapter
      .resolveAccount({ ...(detected ? { status: detected } : {}), wslDistros })
      .catch((error) => {
        console.warn(`[supervisor] ${payload.agentKind} account probe failed:`, error);
        return undefined;
      });
    if (account) {
      this.agentAccountCache.set(payload.agentKind, { value: account, at: Date.now() });
    }
    return account ? { account } : {};
  }

  async removeAcpRegistryAgent(
    payload: RemoveAcpRegistryAgentPayload,
  ): Promise<AcpRegistryMutationResult> {
    // Stopping live threads is the removal's first effect, so a settings owner
    // that would refuse the record must refuse before it. The registry admits
    // again before deleting install dirs.
    await this.deps.settingsWriter.admit();
    // A thread still hosting the agent keeps its process alive, and on Windows
    // the running binary locks its own install directory — the delete would
    // fail with EPERM after the agent was already dropped from settings.
    await this.deps.closeThreadsForAgentKind(this.adapterKindForRegistryId(payload.agentId));
    const installed = await removeAcpRegistryAgentFromRegistry({
      agentId: payload.agentId,
      baseDir: this.deps.baseDir,
      settingsPath: this.deps.settingsPath,
      settingsWriter: this.deps.settingsWriter,
    });
    this.deps.sharedSettingsCache.invalidate();
    this.refreshAgentRegistryAdapters();
    void this.refreshAffectedAgentStatus(this.adapterKindForRegistryId(payload.agentId));
    return { installed };
  }

  async setAcpRegistryAgentAuth(
    payload: SetAcpRegistryAgentAuthPayload,
  ): Promise<AcpRegistryMutationResult> {
    const installed = await setAcpRegistryAgentAuthInRegistry({
      agentId: payload.agentId,
      environment: payload.environment,
      settingsPath: this.deps.settingsPath,
      settingsWriter: this.deps.settingsWriter,
    });
    this.deps.sharedSettingsCache.invalidate();
    this.refreshAgentRegistryAdapters();
    void this.refreshAffectedAgentStatus(this.adapterKindForRegistryId(payload.agentId));
    return { installed };
  }

  async controlAcpAuthentication(input: ControlAcpAuthenticationPayload): Promise<void> {
    const payload = controlAcpAuthenticationPayloadSchema.parse(input);
    const remember = () => {
      this.retiredAuthentications.add(payload.operationId);
      if (this.retiredAuthentications.size > 128)
        this.retiredAuthentications.delete(this.retiredAuthentications.values().next().value!);
    };
    if (payload.action === "cancel") {
      const active = this.authentications.get(payload.operationId);
      if (!active) {
        // A cancel can overtake an async supervisor-start preparation.
        remember();
        return;
      }
      active.controller.abort(new Error("Provider login cancelled."));
      await Promise.allSettled([active.pending]);
      await joinRuntimeShutdown([...active.processes].map((process) => () => process.stop()));
      return;
    }
    if (this.authenticationStopped) throw new Error("Provider authentication is shutting down.");
    if (
      this.authentications.has(payload.operationId) ||
      this.retiredAuthentications.has(payload.operationId)
    )
      throw new Error("Authentication operation ID was already used; start a new login.");
    if (payload.envKind === "wsl" || payload.wslDistro)
      throw new Error(
        "Cancellable ACP login is unavailable in WSL. Run provider login directly in the selected distro, or choose a terminal authentication method.",
      );
    if (this.authentications.size >= 8) throw new Error("Too many active provider logins.");
    const controller = new AbortController();
    const processes = new Set<ChildProcessLifetime>();
    const retire = () => {
      if (active.settled && processes.size === 0) {
        this.authentications.delete(payload.operationId);
        remember();
      }
    };
    const control = {
      signal: controller.signal,
      onProcess: (process: ChildProcessLifetime) => {
        processes.add(process);
        void process.closed.then(() => {
          processes.delete(process);
          retire();
        });
      },
    };
    const pending = Promise.resolve().then(() =>
      withAcpAuthenticationOwnership(control, () => this.authenticateAcpAgent(payload, control)),
    );
    const active = { controller, pending, processes, settled: false };
    this.authentications.set(payload.operationId, active);
    void pending
      .finally(() => {
        active.settled = true;
        retire();
        // Status refresh is an ordinary background read, outside auth custody.
        void this.refreshAffectedAgentStatus(payload.agentKind);
      })
      .catch(() => undefined);
    return pending;
  }

  async disposeAcpAuthentications(): Promise<void> {
    this.authenticationStopped = true;
    const active = [...this.authentications.values()];
    for (const operation of active)
      operation.controller.abort(new Error("Provider authentication is shutting down."));
    await Promise.allSettled(active.map((operation) => operation.pending));
    await joinRuntimeShutdown(
      active.flatMap((operation) =>
        [...operation.processes].map((process) => () => process.stop()),
      ),
    );
  }

  async authenticateAcpAgent(
    payload: AuthenticateAcpAgentPayload,
    control?: {
      signal: AbortSignal;
      onProcess: (process: ChildProcessLifetime) => void;
    },
  ): Promise<void> {
    control?.signal.throwIfAborted();
    const adapter = this.deps.adapters.get(payload.agentKind);
    if (!adapter) {
      throw new Error(`Unknown agent: ${payload.agentKind}`);
    }
    const ctx = envContextFromPayload(
      payload.envKind ??
        (control ? (process.platform === "win32" ? "windows" : "posix") : undefined),
      payload.wslDistro,
    );
    if (ctx && control) ctx.signal = control.signal;
    const executionCtx = await dispatchAcpAuthenticate({
      adapter,
      methodId: payload.methodId,
      ...(payload.envKind ? { envKind: payload.envKind } : {}),
      ...(payload.wslDistro ? { wslDistro: payload.wslDistro } : {}),
      ...(control ? { signal: control.signal, onProcess: control.onProcess } : {}),
    });
    control?.signal.throwIfAborted();
    // Generic ACP instances persist a per-env login acknowledgement so the
    // detection probe (which can't always tell whether the agent is signed in)
    // reports `authState: "authenticated"` on the next refresh. Native ACP
    // adapters (copilot/gemini/cursor) probe their own auth state directly
    // and don't need an ack.
    const instanceId =
      extractAcpGenericInstanceId(payload.agentKind) ?? adapter.firstClassAcpRegistryId;
    const adapterVerified = await adapter.verifyAcpAuthentication?.(executionCtx ?? ctx);
    control?.signal.throwIfAborted();
    if (adapterVerified !== undefined) {
      if (!adapterVerified) {
        this.deps.sharedSettingsCache.invalidate();
        this.refreshAgentRegistryAdapters();
        if (!control) void this.refreshAffectedAgentStatus(payload.agentKind);
        throw new Error(msg("acp.authenticationUnverified", { agent: adapter.label }));
      }
    } else if (instanceId !== undefined) {
      const instance = readAcpRegistrySettings(this.deps.settingsPath).agentInstances[instanceId];
      const verified =
        instance !== undefined &&
        (await verifyAcpGenericAuthentication(instance, executionCtx ?? ctx));
      control?.signal.throwIfAborted();
      if (!verified) {
        await setAcpGenericAgentAuthAcknowledged(this.deps, instanceId, executionCtx ?? ctx, false);
        this.deps.sharedSettingsCache.invalidate();
        this.refreshAgentRegistryAdapters();
        if (!control) void this.refreshAffectedAgentStatus(payload.agentKind);
        throw new Error(msg("acp.authenticationUnverified", { agent: adapter.label }));
      }
      await setAcpGenericAgentAuthAcknowledged(this.deps, instanceId, executionCtx ?? ctx, true);
    } else {
      const status = await adapter.detectInstall(executionCtx);
      control?.signal.throwIfAborted();
      if (status.authState === "missing") {
        if (!control) void this.refreshAffectedAgentStatus(payload.agentKind);
        throw new Error(msg("acp.authenticationUnverified", { agent: adapter.label }));
      }
    }
    this.deps.sharedSettingsCache.invalidate();
    this.refreshAgentRegistryAdapters();
    if (!control) void this.refreshAffectedAgentStatus(payload.agentKind);
  }

  async logoutAcpAgent(payload: LogoutAcpAgentPayload): Promise<void> {
    const adapter = this.deps.adapters.get(payload.agentKind);
    if (!adapter) {
      throw new Error(`Unknown agent: ${payload.agentKind}`);
    }
    const ctx = envContextFromPayload(payload.envKind, payload.wslDistro);
    const instanceId =
      extractAcpGenericInstanceId(payload.agentKind) ?? adapter.firstClassAcpRegistryId;
    // Best-effort ACP-side logout only applies to generic ACP instances. The
    // local ack is their source of truth, so unsupported ACP logout can still
    // clear the UI state. Native adapters must not report success unless the
    // agent actually accepts the logout request.
    try {
      const executionCtx = await dispatchAcpLogout({
        adapter,
        ...(payload.envKind ? { envKind: payload.envKind } : {}),
        ...(payload.wslDistro ? { wslDistro: payload.wslDistro } : {}),
      });
      if (instanceId !== undefined) {
        await setAcpGenericAgentAuthAcknowledged(this.deps, instanceId, executionCtx ?? ctx, false);
      }
    } catch (error) {
      if (instanceId === undefined || !isUnsupportedAcpLogoutError(error)) throw error;
      await setAcpGenericAgentAuthAcknowledged(this.deps, instanceId, ctx, false);
    }
    this.deps.sharedSettingsCache.invalidate();
    this.refreshAgentRegistryAdapters();
    void this.refreshAffectedAgentStatus(payload.agentKind);
  }
}
