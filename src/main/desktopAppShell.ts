// Desktop native-shell bootstrap and the shared power/settings reactions.
// Split out of `desktopAppReady` along its first seam (V5 plan 1.4 / H8):
// this module owns everything between "lease admitted" and "backend host
// composition" — protocol handlers, browser session, launch-on-startup
// registration, the Windows job object, the secret-storage key and the
// bundled resource directories — plus the power-save and shared-settings
// reactions the backend host event path reuses.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { app, session as electronSession } from "electron";
import { BROWSER_SESSION_PARTITION } from "@/shared/browserPartition";
import type { PoracodePaths } from "@/shared/poracodePaths";
import { defaultSharedSettings, type SharedSettings } from "@/shared/settings";
import { configureSecretStorageKey } from "@/shared/secretStorage";
import { createWindowsJobObjectOwner } from "./windowsNativeJobObject";
import { captureMainException } from "./diagnostics/sentry";
import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";
import { installLocalFileProtocolHandler } from "./attachments/localFiles";
import { installPickerProtocolHandler } from "./browser/picker/pickerProtocol";
import { startUsageLoginCookieMirror } from "./usageLogin/UsageLoginCookieMirror";
import { readSharedSettingsFile } from "@/shared/host/sharedSettingsFile";
import { shouldStartMinimized, syncWindowsStartupRegistration } from "./startupSettings";
import { shouldPreventScreenLock, shouldPreventSystemSleep } from "./sleepPolicy";
import { safeStorageHealth } from "./safeStorageHealth";
import { resolveDesktopHelpers, type DesktopHelperBackend } from "./backend/desktopHelperBackend";
import {
  resolveDesktopBloodFrontend,
  type DesktopBloodFrontend,
} from "./backend/desktopBloodFrontend";
import { transformNativeCredentialKey } from "./backend/nativeCredentialCodec";
import { desktopApp, isDev, requirePoracodePaths } from "./desktopAppState";
import type { HostOwnerLease } from "@/shared/hostOwnership/hostOwnerLease";
import {
  getOwnedSecretStorageKey,
  type NativeSecretCodec,
} from "@/shared/hostOwnership/ownedSecretKey";
import {
  bundledCredStoreBinary,
  credStoreStatus,
  tryResolveCredStoreBinary,
  type CredStoreCallOptions,
} from "@/shared/hostOwnership/rustCredStore";
import {
  cutoverCredentialsToNativeOnly,
  migrateCredentialsToDualReady,
} from "@/shared/hostOwnership/credentialMigration";
import { readCredentialMigrationJournal } from "@/shared/hostOwnership/credentialMigrationJournal";
import {
  readHostCredentialState,
  writeHostCredentialState,
} from "@/shared/hostOwnership/hostCredentialState";
import type { NativeThreadActivityChange } from "@/shared/backendHostProtocol";

// setLoginItemSettings writes the HKCU Run registry key on Windows; skip it
// when launchAtStartup hasn't changed so routine settings saves stay cheap.
let lastAppliedLaunchAtStartup: boolean | null = null;

// Committed-settings read model (V2 A5). The settings authority
// (`src/backend/settings/`) remains the only writer; this cache is main's read
// model, seeded once from the parsed initial settings at native-shell
// preparation and repointed at the parsed object on every settings-changed
// event. Hot paths — above all the per-thread-state sleep reaction — must never
// touch the settings file, so the file is read at most once and only when the
// shell cache is still cold (startup order).
let committedSharedSettings: SharedSettings | null = null;

// Last values applied to the native power surfaces. A working-thread or
// settings-event storm that leaves the derived values unchanged is a no-op.
let lastAppliedPreventSleep: boolean | null = null;
let lastAppliedPreventScreenLock: boolean | null = null;

function resolveCommittedSharedSettings(): SharedSettings {
  if (committedSharedSettings) return committedSharedSettings;
  if (!desktopApp.poracodePaths) return defaultSharedSettings;
  // Startup order: no committed event has arrived yet, so read once and adopt
  // the result as the committed cache instead of re-reading on later calls.
  committedSharedSettings = readSharedSettingsFile(desktopApp.poracodePaths.settingsPath);
  return committedSharedSettings;
}

function syncStartupSettings(settings?: SharedSettings): void {
  if (!desktopApp.poracodePaths) return;
  try {
    const s = settings ?? resolveCommittedSharedSettings();
    if (s.launchAtStartup === lastAppliedLaunchAtStartup) return;
    syncWindowsStartupRegistration(app, s, process.platform, isDev);
    lastAppliedLaunchAtStartup = s.launchAtStartup;
  } catch (error) {
    console.warn("[poracode] failed to update Windows startup registration", error);
  }
}

/**
 * Re-derives both native power channels (system sleep, screen lock) from the
 * committed settings, the working-thread set, and Computer Use activity.
 */
export function updatePowerSaveBlocker(): void {
  const settings = resolveCommittedSharedSettings();
  const activity = {
    workingThreadCount: desktopApp.workingThreads.size,
    computerUseActive: [...desktopApp.computerUseThreads].some((threadId) =>
      desktopApp.workingThreads.has(threadId),
    ),
  };
  const preventSleep = shouldPreventSystemSleep(settings, activity);
  if (preventSleep !== lastAppliedPreventSleep) {
    lastAppliedPreventSleep = preventSleep;
    desktopApp.sleepInhibitor.setActive(preventSleep);
  }
  const preventScreenLock = shouldPreventScreenLock(settings, activity);
  if (preventScreenLock !== lastAppliedPreventScreenLock) {
    lastAppliedPreventScreenLock = preventScreenLock;
    desktopApp.screenLockInhibitor.setActive(preventScreenLock);
  }
}

/** Computer Use session threads from the desktop overlay's activity reduction. */
export function setComputerUseThreads(threadIds: readonly string[]): void {
  desktopApp.computerUseThreads = new Set(threadIds);
  updatePowerSaveBlocker();
}

/**
 * Applies one coalesced `native-thread-activity` batch (A2). Main's working
 * set changes only by these deltas; the native power surface is re-derived
 * once per batch that actually moved the set. {@link resetThreadActivity}
 * clears the set on a child/supervisor restart, so a batch can never leave a
 * stale active flag behind.
 */
export function applyThreadActivity(changes: readonly NativeThreadActivityChange[]): void {
  let changed = false;
  for (const change of changes) {
    if (!change.active) desktopApp.hostServices?.agentVision.stop(change.threadId);
    if (change.active) {
      if (desktopApp.workingThreads.has(change.threadId)) continue;
      desktopApp.workingThreads.add(change.threadId);
      changed = true;
    } else if (desktopApp.workingThreads.delete(change.threadId)) {
      changed = true;
    }
  }
  if (changed) updatePowerSaveBlocker();
}

/**
 * Backend/supervisor reset (A2): the new child starts with an empty working
 * set and only emits transitions, so main must drop every previously active
 * thread here. Without this a restart could keep a stale sleep blocker.
 */
export function resetThreadActivity(): void {
  desktopApp.hostServices?.agentVision.stopAll();
  desktopApp.workingThreads.clear();
  updatePowerSaveBlocker();
}

export function handleSharedSettingsChanged(settings: SharedSettings): void {
  // Adopt the committed object before any reaction reads it: the backend host
  // announces a commit after the authority wrote it, and its preceding
  // `updatePowerSaveBlocker()` call still saw the previous cache.
  committedSharedSettings = settings;
  updatePowerSaveBlocker();
  // Browser allow gates live on the composed host services (embedded browser
  // + external Chrome bridge share the same settings gates).
  desktopApp.hostServices?.applyBrowserAllowFlags(settings);
  syncStartupSettings(settings);
}

/** Bundled resource directories, resolved once for the managed startup. */
export interface DesktopResourceDirs {
  /** Directory of the desktop main bundle (SSH runtime manifests live here). */
  readonly mainBundleDir: string;
  readonly supervisorPath: string;
  readonly backendHostPath: string;
  readonly wslHelpersDir: string;
  readonly bundledSkillsDir: string;
  readonly bundledPluginsDir: string;
  readonly agentPluginsDir: string;
  readonly computerUseHelperRoot: string;
}

function bundledOrResourcesDir(resource: string): string {
  return app.isPackaged
    ? join(process.resourcesPath, resource)
    : join(__dirname, "..", "..", "resources", resource);
}

export function resolveDesktopResourceDirs(): DesktopResourceDirs {
  const backendHostPath = tryResolveHostdBinary();
  if (!backendHostPath) {
    throw new Error("Could not locate the poracode-hostd binary.");
  }
  return {
    mainBundleDir: __dirname,
    supervisorPath: join(__dirname, "sidecarEntry.cjs"),
    backendHostPath,
    wslHelpersDir: bundledOrResourcesDir("wsl-helpers"),
    bundledSkillsDir: bundledOrResourcesDir("skills"),
    bundledPluginsDir: bundledOrResourcesDir("plugins"),
    agentPluginsDir: bundledOrResourcesDir("agent-plugins"),
    computerUseHelperRoot: bundledOrResourcesDir(
      isDev ? "computer-use-helper-dev" : "computer-use-helper",
    ),
  };
}

export interface DesktopNativeShellBootstrap {
  readonly paths: PoracodePaths;
  readonly initialSettings: SharedSettings;
  readonly showMainWindowOnReady: boolean;
  readonly jobObjectReady: Promise<void>;
  readonly secretStorageKey: string;
  readonly helperBackend: DesktopHelperBackend;
  readonly bloodFrontendReady: Promise<DesktopBloodFrontend>;
  readonly dirs: DesktopResourceDirs;
}

const LEGACY_SAFE_STORAGE_KEY_FILE = "secret-key.safe";

/**
 * Electron `safeStorage` as the owned-key codec. `transformNativeCredentialKey`
 * fences every transform to the lease generation and the latched health
 * probe; this is the ONLY legacy-custody surface left in desktop startup.
 */
function electronSecretCodec(lease: HostOwnerLease): NativeSecretCodec {
  const generation = lease.generation;
  return {
    seal: async (request) => transformNativeCredentialKey("seal", request, generation),
    unseal: async (request) => transformNativeCredentialKey("unseal", request, generation),
  };
}

function unsealLegacyBlobWithSafeStorage(lease: HostOwnerLease): (sealedBase64: string) => string {
  const generation = lease.generation;
  return (sealedBase64) =>
    transformNativeCredentialKey(
      "unseal",
      { ownerGeneration: generation, value: sealedBase64 },
      generation,
    ).value;
}

/**
 * Whether the desktop may explicitly activate a fresh credential key for
 * this owned root despite its existing database. Desktop admission already
 * promoted/activated the root under this lease (`ensureDesktopOwnedRoot`);
 * the promotion's `fresh-key-sign-in-again` outcome deliberately leaves a
 * database with neither a credential-state file nor any `secret-key.*`
 * file, expecting the shell to mint the first key moments later. That —
 * and only that — shape is authorized here; the owned-key guard itself
 * re-checks the no-key-file condition, and headless/unclaimed roots are
 * never authorized by the desktop shell.
 */
function desktopAllowsExistingUnclaimedDatabase(lease: HostOwnerLease): boolean {
  if (readHostCredentialState(lease)) return false;
  try {
    return readdirSync(lease.paths.dataRoot).every((name) => !name.startsWith("secret-key."));
  } catch {
    return false;
  }
}

const MOCK_CREDSTORE_VAULT_DIRNAME = "credstore-test-vault";

/**
 * Credstore call options for desktop startup. Real launches use the real
 * OS store. Mock-agent launches (`PORACODE_MOCK_AGENTS=1`, the smoke
 * profile) instead seal into a disposable file-backed test vault inside
 * the owned root, so a smoke session can never write a record into the
 * developer's real macOS Keychain; the vault disappears with the
 * disposable smoke root. An explicitly selected
 * `PORACODE_CREDSTORE_TEST_VAULT_DIR` always wins.
 */
function desktopCredStoreOptions(lease: HostOwnerLease, binaryPath: string): CredStoreCallOptions {
  const explicitVaultDir = process.env.PORACODE_CREDSTORE_TEST_VAULT_DIR;
  if (explicitVaultDir) {
    return { binaryPath, env: { PORACODE_CREDSTORE_TEST_VAULT_DIR: explicitVaultDir } };
  }
  if (process.env.PORACODE_MOCK_AGENTS === "1") {
    return {
      binaryPath,
      env: {
        PORACODE_CREDSTORE_TEST_VAULT_DIR: resolve(
          lease.paths.dataRoot,
          MOCK_CREDSTORE_VAULT_DIRNAME,
        ),
      },
    };
  }
  return { binaryPath };
}

/**
 * Legacy desktop roots created by the old shell carry `secret-key.safe`
 * without a credential-state file (or with the promotion's session-only
 * placeholder). Migration requires an initialized `os-sealed` state, so
 * settle that provenance first: unseal the sole legacy blob through
 * safeStorage and record its fingerprint. Any other recorded custody is
 * left untouched; a failed unseal propagates and preserves the blob.
 */
async function ensureOsSealedStateForLegacySecretKey(lease: HostOwnerLease): Promise<void> {
  const state = readHostCredentialState(lease);
  if (state?.mode === "os-sealed") return;
  if (state && state.mode !== "session-only") return;
  const health = safeStorageHealth(process.platform);
  if (health.kind === "inspection-failed") {
    throw new Error("Unable to inspect OS-backed secret storage.");
  }
  if (health.kind === "unavailable") {
    throw new Error(
      "OS-backed secret storage is unavailable; the existing sealed credential key was preserved.",
    );
  }
  const sealed = readFileSync(
    join(lease.paths.dataRoot, LEGACY_SAFE_STORAGE_KEY_FILE),
    "utf8",
  ).trim();
  const key = unsealLegacyBlobWithSafeStorage(lease)(sealed);
  lease.assertActive();
  writeHostCredentialState(lease, "os-sealed", key);
}

async function resolveSecretKeyWithCredStore(
  lease: HostOwnerLease,
  credStore: CredStoreCallOptions,
): Promise<string> {
  const journal = readCredentialMigrationJournal(lease.paths);
  const legacyExists = existsSync(join(lease.paths.dataRoot, LEGACY_SAFE_STORAGE_KEY_FILE));
  if (legacyExists && journal?.phase !== "native-only") {
    await ensureOsSealedStateForLegacySecretKey(lease);
    const deps = { ...credStore, unsealLegacyBlob: unsealLegacyBlobWithSafeStorage(lease) };
    if (journal?.phase !== "dual-ready" && journal?.phase !== "cutover-prepared") {
      await migrateCredentialsToDualReady(lease, deps);
    }
    await cutoverCredentialsToNativeOnly(lease, deps);
  }
  return getOwnedSecretStorageKey(lease, {
    mode: "os-native",
    credStore,
    ...(desktopAllowsExistingUnclaimedDatabase(lease)
      ? { allowExistingUnclaimedDatabase: true }
      : {}),
  });
}

/**
 * Fallback for launches where `poracode-credstore` is genuinely unavailable
 * (headless Linux without Secret Service, test environments without native
 * binaries): keep the previous safeStorage custody through the owned-key
 * machinery instead of crashing startup.
 */
async function resolveLegacyDesktopSecretKey(lease: HostOwnerLease): Promise<string> {
  const health = safeStorageHealth(process.platform);
  if (health.kind === "inspection-failed") {
    throw new Error("Unable to inspect OS-backed secret storage.");
  }
  const state = readHostCredentialState(lease);
  if (state?.mode === "headless-file" || state?.mode === "headless-environment") {
    const environmentKey = process.env.PORACODE_SECRET_STORAGE_KEY?.trim();
    return getOwnedSecretStorageKey(lease, {
      mode: "headless",
      ...(environmentKey ? { environmentKey } : {}),
    });
  }
  const legacyExists = existsSync(join(lease.paths.dataRoot, LEGACY_SAFE_STORAGE_KEY_FILE));
  const allowUnclaimed = desktopAllowsExistingUnclaimedDatabase(lease)
    ? { allowExistingUnclaimedDatabase: true as const }
    : {};
  if (health.kind === "unavailable") {
    return getOwnedSecretStorageKey(lease, { mode: "session-only", ...allowUnclaimed });
  }
  if (state?.mode === "session-only" && !legacyExists) {
    return getOwnedSecretStorageKey(lease, { mode: "session-only", ...allowUnclaimed });
  }
  if (legacyExists && (!state || state.mode === "session-only")) {
    await ensureOsSealedStateForLegacySecretKey(lease);
  }
  return getOwnedSecretStorageKey(lease, {
    mode: "os-sealed",
    codec: electronSecretCodec(lease),
    // Recomputed after any legacy state settlement above: a just-written
    // state makes this false, and the guard then passes on the state alone.
    ...(desktopAllowsExistingUnclaimedDatabase(lease)
      ? { allowExistingUnclaimedDatabase: true }
      : {}),
  });
}

async function resolveDesktopSecretStorageKey(
  lease: HostOwnerLease,
  backend: DesktopHelperBackend,
): Promise<string> {
  if (backend.credstore) {
    const blood = desktopCredStoreOptions(lease, backend.credstore);
    const available = await credStoreStatus({ ...blood, rootDir: lease.paths.dataRoot }).then(
      (s) => s.available,
      () => false,
    );
    // Only switch before the first stateful operation. An existing migration
    // journal or vault error must never cause a second key to be minted.
    if (available) return resolveSecretKeyWithCredStore(lease, blood);
    backend.fallback("credentials");
  }
  // A stale PORACODE_CREDSTORE_BIN cannot undo a forced or fallback Rust
  // selection. Ordinary launches keep the existing developer override.
  const bundled = bundledCredStoreBinary(backend.resources);
  const binaryPath =
    tryResolveCredStoreBinary(backend.pinsHelperPaths() ? { binaryPath: bundled } : {}) ??
    (process.env.PORACODE_MOCK_AGENTS === "1" && existsSync(bundled) ? bundled : undefined);
  if (binaryPath) {
    const credStore = desktopCredStoreOptions(lease, binaryPath);
    let available = false;
    try {
      const status = await credStoreStatus({ ...credStore, rootDir: lease.paths.dataRoot });
      available = status.available;
    } catch {
      // A failed probe is an availability verdict, not a custody failure:
      // fall through to the legacy fallback. Once the store reports
      // available, custody errors below propagate loudly.
      available = false;
    }
    if (available) {
      return resolveSecretKeyWithCredStore(lease, credStore);
    }
  }
  return resolveLegacyDesktopSecretKey(lease);
}

/**
 * Install the native shell (protocol handlers, browser session, cookie
 * mirror, launch registration, job object, secret key) after the owner lease
 * is admitted. Pure native-shell setup: no backend process starts here. The
 * secret-storage key resolves asynchronously through `poracode-credstore`
 * OS-native custody (with one-time legacy safeStorage migration), so callers
 * must await this bootstrap.
 */
export async function prepareDesktopNativeShell(): Promise<DesktopNativeShellBootstrap> {
  installLocalFileProtocolHandler();
  installPickerProtocolHandler();
  // Keep the pre-rebrand partition so browser cookies and sign-ins survive.
  const paths = requirePoracodePaths();
  const browserSession = electronSession.fromPartition(BROWSER_SESSION_PARTITION);
  browserSession.setUserAgent(desktopApp.browserUserAgent);

  // Re-seal an already-signed-in provider's cookie whenever the live jar
  // refreshes it, so providers with session-scoped auth cookies (Alibaba's
  // console) don't age out of the one snapshot taken at sign-in.
  startUsageLoginCookieMirror({ cacheDir: paths.cacheDir, session: browserSession });
  const initialSettings = readSharedSettingsFile(paths.settingsPath);
  committedSharedSettings = initialSettings;
  syncStartupSettings(initialSettings);
  const showMainWindowOnReady = !shouldStartMinimized(
    initialSettings,
    process.argv,
    process.platform,
  );
  let helperBackend: DesktopHelperBackend | undefined;
  let jobObjectReady: Promise<void> = Promise.resolve();
  if (process.platform === "win32") {
    const manager = createWindowsJobObjectOwner(
      bundledOrResourcesDir("pty-job-owner"),
      process.arch,
      // Asked per assignment, so a later fallback also returns to Rust here.
      () => helperBackend?.jobOwnerRoot,
    );
    desktopApp.windowsJobObjectManager = manager;
    jobObjectReady = manager.start().catch((error) => {
      console.error(
        "[poracode] Windows Job Object helper unavailable:",
        error instanceof Error ? error.message : String(error),
      );
      captureMainException(error, { "poracode.feature_area": "process-lifecycle" });
      if (desktopApp.windowsJobObjectManager === manager) {
        desktopApp.windowsJobObjectManager = null;
      }
    });
  }

  const lease = desktopApp.desktopOwnerLease;
  if (!lease) {
    throw new Error(
      "The desktop host owner lease is required before secret-storage initialization.",
    );
  }
  const dirs = resolveDesktopResourceDirs();
  const resourcesRoot = bundledOrResourcesDir("");
  // Hashing and probing an optional UI must not delay custody or host startup.
  const bloodFrontendReady = resolveDesktopBloodFrontend({
    resourcesDir: resourcesRoot,
    savedBloodFrontend: initialSettings.bloodFrontend,
  });
  // Observe a failure even if startup exits before the controller is consumed.
  void bloodFrontendReady.catch(() => undefined);
  helperBackend = await resolveDesktopHelpers(
    dirs.backendHostPath,
    resourcesRoot,
    initialSettings.bloodHelpersBackend,
  );
  lease.assertActive();
  const secretStorageKey = await resolveDesktopSecretStorageKey(lease, helperBackend);
  // Configure the same key in main so it can seal captured secrets (e.g. usage
  // login cookies); the supervisor configures it from the env var it receives.
  configureSecretStorageKey(secretStorageKey);

  return {
    paths,
    initialSettings,
    showMainWindowOnReady,
    jobObjectReady,
    secretStorageKey,
    dirs,
    helperBackend,
    bloodFrontendReady,
  };
}
