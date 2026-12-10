import { existsSync } from "node:fs";
import { join } from "node:path";
import { HostOwnerController } from "@/backend/ownership/HostOwnerController";
import { acquireHostDataFenceWithWait } from "@/backend/ownership/hostDataFence";
import { readHostCredentialState } from "@/backend/ownership/hostCredentialState";
import { migrateHeadlessCredentialsToNativeOnly } from "@/backend/ownership/credentialMigration";
import {
  credStoreStatus,
  tryResolveCredStoreBinary,
  type CredStoreCallOptions,
} from "@/backend/ownership/rustCredStore";
import { resolvePoracodeBaseDir } from "@/shared/poracodePaths";
import { configureSecretStorageKey } from "@/shared/secretStorage";
import type { HostBuildIdentity } from "@/shared/hostControlProtocol";
import type { SupervisorEvent } from "@/shared/ipc";
import type { ComposedHostServices } from "@/host/hostServices/composeHostServices";
import type { RemoteAccessServer, RemoteAccessServerInfo } from "@/host/remote/RemoteAccessServer";
import {
  composeHeadlessRemoteHost,
  HeadlessCompositionShutdownError,
} from "./headlessRemoteComposition";
export { resolveLocalProxyBase } from "./headlessProxyBase";

/**
 * Boots the remote-access server outside Electron.
 *
 * This is the headless counterpart to the desktop-managed backend: it owns
 * the profile lease, SQLite database and a lazily forked supervisor, then constructs the
 * **same** {@link RemoteAccessServer} the desktop uses. The desktop injects a browser
 * gateway and a renderer-dispatch callback; the headless host injects neither.
 * Both authorities compose the SAME host services
 * ({@link ../../host/hostServices/composeHostServices.ts}): SSH environments,
 * the Chrome bridge and the computer-use ingress are Electron-free, so a
 * standalone server constructs them whenever its install ships the inputs;
 * only the WebContentsView browser panel and overlays stay desktop-only.
 *
 * Without a renderer, the SQLite DB is the source of truth — remote thread
 * commands take the DB-backed path inside `RemoteAccessServer`
 * (`applyRemoteThreadCommand`), and renderer-only side effects are simply
 * unavailable (see {@link ../../docs/REMOTE_ARCHITECTURE.md}, Phase 2).
 */
export interface HeadlessRemoteHostOptions {
  readonly appVersion: string;
  readonly isDev?: boolean;
  /** Path to the bundled `supervisor.cjs` the host should fork. */
  readonly supervisorPath: string;
  readonly databaseReadWorkerPath?: string;
  readonly sessionExportWorkerPath?: string;
  /** Directory of in-WSL helper assets; forwarded to the supervisor for parity. */
  readonly wslHelpersDir: string;
  /** Directory of app-bundled read-only skills; forwarded to the supervisor. */
  readonly bundledSkillsDir?: string;
  /** Directory of app-bundled plugins; forwarded to the supervisor. */
  readonly bundledPluginsDir?: string;
  /**
   * Staged SSH agent-plugins directory (V5 plan 1.1). When present, the host
   * composes the SAME `SshConnectionManager` the desktop uses (SSH
   * capability `true`); runtime staging failures surface loudly on the first
   * connect. Absence declares no SSH environments.
   */
  readonly agentPluginsDir?: string;
  /**
   * Root of the staged computer-use helper binaries (V5 plan 1.1). When
   * present and a binary resolves for this platform/arch, the host composes
   * the computer-use MCP ingress; otherwise the capability stays `false`.
   */
  readonly computerUseHelperRoot?: string;
  /**
   * Register the per-user Chrome native messaging host and publish this
   * host's bridge token through it. The CLI sets it for production runs (or
   * `PORACODE_CHROME_NATIVE_HOST=1`, see `chromeNativeHostEnabled`); fixtures
   * leave it unset so they never write into the user's browser profiles.
   */
  readonly registerChromeNativeHost?: boolean;
  /** Explicit base64 32-byte key injection; absence uses the owned key file. */
  readonly environmentKey?: string;
  /**
   * D4: immutable build identity published on the authenticated status call.
   * Absent computes it from the running bundle's layout.
   */
  readonly buildIdentity?: HostBuildIdentity;
  /**
   * D4: start with remote admission held. The process opens its database (and
   * runs pending migrations) and serves the local authenticated control
   * surface, but does not start the remote listener until an authenticated
   * `admit` proves the exact expected build. An upgrade candidate is started
   * this way so a failed qualification can never have accepted user writes.
   */
  readonly staging?: boolean;
  /** In-process task owner: local authenticated administration without paired access or background jobs. */
  readonly localAdministrationOnly?: boolean;
  /**
   * Begin the process's bounded graceful drain. When provided, the owner
   * answers the authenticated host-control `shutdown` operation with it
   * (Windows cannot signal a drain); absent, that operation is unsupported.
   */
  readonly requestShutdown?: () => void;
  /** Bounded staging admission deadline; defaults to 15 minutes. */
  readonly stagingDeadlineMs?: number;
  /** Profile namespace; the owned server root is its versioned sibling. */
  readonly baseDir?: string;
  readonly host?: string;
  readonly port?: number;
  readonly advertisedHost?: string;
  readonly pairingAppUrl?: string;
  /**
   * Ports a paired client may forward (Gate 6 shared allowlist; defaults to
   * the curated dev-port list). Tests use this to admit ephemeral fixture
   * ports; operators use it to scope the surface.
   */
  readonly forwardablePorts?: readonly number[];
  /** Close startup admission on cancellation; disposal still joins owned work. */
  readonly signal?: AbortSignal;
  /**
   * Optional relay (docs/REMOTE_ARCHITECTURE.md, Phase 5). When set, the host
   * dials this relay's `/host` control endpoint and registers under its
   * identity's desktopId, so devices can reach it across networks at
   * `<relay>/s/<desktopId>/` without inbound ports. `relaySecret` proves
   * ownership of the id to the relay.
   */
  readonly relayUrl?: string;
  readonly relaySecret?: string;
  /** Notified with the public relay URL once registered. */
  onRelayRegistered?(publicUrl: string): void;
  /** Sink for supervisor-side errors (Sentry, structured logs). */
  reportError?(error: unknown): void;
  /** Optional observer of the supervisor event stream (e.g. logging/metrics). */
  onSupervisorEvent?(event: SupervisorEvent): void;
}

export interface HeadlessRemoteHost {
  readonly profileNamespace: string;
  readonly dataRoot: string;
  readonly ownerGeneration: string;
  /** The server instance, for session inspection (listAccessSessions, …). */
  readonly server: RemoteAccessServer;
  /**
   * The host's dedicated persistent forward origin secret (canonical base64url
   * of 32 random bytes). Exposed for the relay v2 composition integration —
   * relay registration will carry it so the relay can derive/validate the
   * forward owner label. Never logged; same trust boundary as the data dir.
   */
  readonly forwardOriginSecret: string;
  /**
   * The composed host services (V5 plan 1.1): the same SSH manager, Chrome
   * bridge and computer-use ingress the desktop constructs, plus the
   * host-declared capabilities the describe publishes.
   */
  readonly hostServices: ComposedHostServices;
  /** Starts the HTTP/WS server. The supervisor starts on its first call. Idempotent. */
  start(): Promise<RemoteAccessServerInfo>;
  startLocalAdministration(): Promise<void>;
  /** Stops the server, kills the supervisor, and closes the database. */
  dispose(): Promise<void>;
}

// SQLite and the configured credential key are process-owned singletons.
let activeOwner: HostOwnerController | undefined;

/**
 * Decide whether this installation starts in OS-native custody
 * (`poracode-credstore`), migrating an existing headless-file installation
 * first when the OS credential store is available (the headless counterpart
 * of the desktop shell's dual-ready → native-only flow: the existing key is
 * sealed into native custody, verified, journaled to `native-only`, and only
 * then is `secret-key.headless` retired). Migration fails soft whenever the
 * store is unavailable or the native record cannot be verified: the legacy
 * headless key and recorded headless mode are preserved and startup proceeds
 * with the previous `headless` initialization. An injected environment key
 * and environment/session-only recorded modes are never migrated. Unit tests
 * are skipped unless a test vault is explicitly selected, so they never
 * touch the developer's real OS store.
 */
async function resolveHeadlessOsNativeCustody(
  owner: HostOwnerController,
  options: HeadlessRemoteHostOptions,
): Promise<CredStoreCallOptions | undefined> {
  if (options.environmentKey !== undefined) return undefined;
  if (process.env.PORACODE_SECRET_STORAGE_KEY?.trim()) return undefined;
  const inUnitTest = Boolean(process.env.VITEST) || process.env.NODE_ENV === "test";
  const testVaultDir = process.env.PORACODE_CREDSTORE_TEST_VAULT_DIR;
  if (inUnitTest && !testVaultDir) return undefined;
  const dataRoot = owner.lease.paths.dataRoot;
  const binaryPath = tryResolveCredStoreBinary();
  if (!binaryPath) return undefined;
  const credStore: CredStoreCallOptions = {
    binaryPath,
    ...(testVaultDir ? { env: { PORACODE_CREDSTORE_TEST_VAULT_DIR: testVaultDir } } : {}),
  };
  try {
    const status = await credStoreStatus({ ...credStore, rootDir: dataRoot });
    if (!status.available) return undefined;
  } catch {
    return undefined;
  }
  try {
    const migrated = await migrateHeadlessCredentialsToNativeOnly(owner.lease, credStore);
    if (migrated) return credStore;
  } catch {
    // Fail soft before any retirement: the legacy headless key file and its
    // recorded mode stay authoritative for this boot.
    return undefined;
  }
  if (existsSync(join(dataRoot, "secret-key.headless"))) return undefined;
  const state = readHostCredentialState(owner.lease);
  if (
    state?.mode === "headless-file" ||
    state?.mode === "headless-environment" ||
    state?.mode === "session-only"
  ) {
    return undefined;
  }
  return credStore;
}

export async function createHeadlessRemoteHost(
  options: HeadlessRemoteHostOptions,
): Promise<HeadlessRemoteHost> {
  options.signal?.throwIfAborted();
  if (
    options.localAdministrationOnly &&
    (options.staging || options.relayUrl !== undefined || options.registerChromeNativeHost)
  )
    throw new Error(
      "Local task ownership cannot stage an upgrade, register a browser host or use a relay.",
    );
  if (activeOwner) throw new Error("This process already owns a headless host.");
  const owner = HostOwnerController.acquire(
    options.baseDir ?? resolvePoracodeBaseDir(),
    "headless",
  );
  activeOwner = owner;
  const cancelStartup = () => owner.cancelStartup();
  options.signal?.addEventListener("abort", cancelStartup, { once: true });
  const closeOwner = async () => {
    await owner.close();
    options.signal?.removeEventListener("abort", cancelStartup);
    if (activeOwner === owner) activeOwner = undefined;
  };
  try {
    // An orphaned desktop backend can retain data custody after its owner exits.
    // Probe before root/key preparation; our held kernel lease closes the gap
    // after releasing the probe and protects the in-process headless database.
    const dataFence = await acquireHostDataFenceWithWait(owner.lease.paths.dataFencePath);
    dataFence.release();
    options.signal?.throwIfAborted();
    const osNativeCustody = await resolveHeadlessOsNativeCustody(owner, options);
    options.signal?.throwIfAborted();
    const runtime = await owner.initialize(
      osNativeCustody
        ? { mode: "os-native", credStore: osNativeCustody }
        : {
            mode: "headless",
            ...(options.environmentKey !== undefined
              ? { environmentKey: options.environmentKey }
              : {}),
          },
    );
    options.signal?.throwIfAborted();
    configureSecretStorageKey(runtime.secretStorageKey);
    const composition = await composeHeadlessRemoteHost(options, runtime);
    let ready = false;
    return {
      ...composition,
      profileNamespace: owner.lease.paths.profileNamespace,
      dataRoot: runtime.paths.baseDir,
      ownerGeneration: owner.lease.generation,
      hostServices: composition.hostServices,
      async start() {
        options.signal?.throwIfAborted();
        const info = await composition.start();
        options.signal?.throwIfAborted();
        if (!ready) {
          owner.markReady();
          ready = true;
        }
        return info;
      },
      async startLocalAdministration() {
        options.signal?.throwIfAborted();
        await composition.startLocalAdministration();
        options.signal?.throwIfAborted();
        if (!ready) {
          owner.markReady();
          ready = true;
        }
      },
      async dispose() {
        owner.cancelStartup();
        await composition.dispose();
        await closeOwner();
      },
    };
  } catch (error) {
    // A partial runtime must confirm its joins before ownership can be released.
    // Active leases are retained even when the caller abandons this failure.
    if (!(error instanceof HeadlessCompositionShutdownError)) await closeOwner();
    throw error;
  }
}
