import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeThreadActivityChange } from "@/shared/backendHostProtocol";
import { defaultSharedSettings, type SharedSettings } from "@/shared/settings";

const hoisted = vi.hoisted(() => {
  const state = {
    tray: { setUpdateLocale: vi.fn<(locale: string) => void>() },
    poracodePaths: {
      baseDir: "/tmp/poracode-shell-test",
      settingsPath: "/tmp/poracode-shell-test/settings.json",
    } as { baseDir: string; settingsPath: string } | null,
    workingThreads: new Set<string>(),
    computerUseThreads: new Set<string>(),
    sleepInhibitor: {
      setActive: vi.fn<(active: boolean) => void>(),
      dispose: vi.fn<() => void>(),
    },
    screenLockInhibitor: {
      setActive: vi.fn<(active: boolean) => void>(),
      dispose: vi.fn<() => void>(),
    },
    hostServices: null as {
      applyBrowserAllowFlags(settings: SharedSettings): void;
      agentVision: { stop(threadId: string): void; stopAll(): void };
    } | null,
    desktopOwnerLease: {
      generation: "test-owner-generation",
      paths: {
        dataRoot: "/tmp/poracode-shell-test/owned-root",
        profileNamespace: "/tmp/poracode-shell-test",
      },
      assertActive: () => {},
    },
  };
  return {
    state,
    readSharedSettingsFile: vi.fn<(path: string) => SharedSettings>(),
    syncWindowsStartupRegistration: vi.fn<() => void>(),
    shouldStartMinimized: vi.fn<() => boolean>(() => false),
    getOwnedSecretStorageKey: vi.fn<() => Promise<string>>(async () => "unused-test-key"),
    tryResolveCredStoreBinary: vi.fn<(options?: { binaryPath?: string }) => string | undefined>(
      () => undefined,
    ),
    credStoreStatus: vi.fn<() => Promise<{ available: boolean; backend: string }>>(async () => ({
      available: false,
      backend: "macos-keychain",
    })),
    readHostCredentialState: vi.fn<() => undefined>(() => undefined),
    configureSecretStorageKey: vi.fn<(key: string) => void>(),
    captureMainException: vi.fn<() => void>(),
    installLocalFileProtocolHandler: vi.fn<() => void>(),
    installPickerProtocolHandler: vi.fn<() => void>(),
    startUsageLoginCookieMirror: vi.fn<() => void>(),
  };
});

vi.mock("electron", () => ({
  app: { isPackaged: false, getPath: vi.fn<() => string>(() => "/tmp/poracode-shell-test") },
  session: {
    fromPartition: vi.fn<() => { setUserAgent: (agent: string) => void }>(() => ({
      setUserAgent: vi.fn<() => void>(),
    })),
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn<() => boolean>(() => true),
    getSelectedStorageBackend: vi.fn<() => string>(() => "gnome_libsecret"),
    decryptString: vi.fn<(value: Buffer) => string>(),
    encryptString: vi.fn<(value: string) => Buffer>(),
  },
}));

vi.mock("./desktopAppState", () => ({
  desktopApp: hoisted.state,
  isDev: false,
  requirePoracodePaths: () => hoisted.state.poracodePaths,
}));

// These shell tests never launch hostd. Resolve its path independently of
// another worktree's staged resources or an existing Cargo build.
vi.mock("@/shared/native/hostdBinary", () => ({
  tryResolveHostdBinary: () => "/tmp/poracode-shell-test/poracode-hostd",
}));
vi.mock("@/shared/host/sharedSettingsFile", () => ({
  readSharedSettingsFile: hoisted.readSharedSettingsFile,
}));

vi.mock("./startupSettings", () => ({
  syncWindowsStartupRegistration: hoisted.syncWindowsStartupRegistration,
  shouldStartMinimized: hoisted.shouldStartMinimized,
}));

vi.mock("@/shared/hostOwnership/rustCredStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/shared/hostOwnership/rustCredStore")>()),
  tryResolveCredStoreBinary: hoisted.tryResolveCredStoreBinary,
  credStoreStatus: hoisted.credStoreStatus,
}));

vi.mock("@/shared/hostOwnership/ownedSecretKey", () => ({
  getOwnedSecretStorageKey: hoisted.getOwnedSecretStorageKey,
}));

vi.mock("@/shared/hostOwnership/credentialMigration", () => ({
  migrateCredentialsToDualReady: vi.fn<() => Promise<undefined>>(async () => undefined),
  cutoverCredentialsToNativeOnly: vi.fn<() => Promise<undefined>>(async () => undefined),
}));

vi.mock("@/shared/hostOwnership/credentialMigrationJournal", () => ({
  readCredentialMigrationJournal: vi.fn<() => undefined>(() => undefined),
}));

vi.mock("@/shared/hostOwnership/hostCredentialState", () => ({
  readHostCredentialState: hoisted.readHostCredentialState,
  writeHostCredentialState: vi.fn<() => void>(),
}));

vi.mock("@/shared/secretStorage", () => ({
  configureSecretStorageKey: hoisted.configureSecretStorageKey,
}));

vi.mock("./diagnostics/sentry", () => ({
  captureMainException: hoisted.captureMainException,
}));

vi.mock("./windowsJobObject", () => ({
  WindowsJobObjectManager: class WindowsJobObjectManager {
    start = vi.fn<() => Promise<void>>(async () => {});
  },
}));

vi.mock("./windowsNativeJobObject", () => ({
  createWindowsJobObjectOwner: vi.fn<() => { start(): Promise<void> }>(() => ({
    start: vi.fn<() => Promise<void>>(async () => {}),
  })),
}));

vi.mock("./attachments/localFiles", () => ({
  installLocalFileProtocolHandler: hoisted.installLocalFileProtocolHandler,
}));

vi.mock("./browser/picker/pickerProtocol", () => ({
  installPickerProtocolHandler: hoisted.installPickerProtocolHandler,
}));

vi.mock("./usageLogin/UsageLoginCookieMirror", () => ({
  startUsageLoginCookieMirror: hoisted.startUsageLoginCookieMirror,
}));

function settings(overrides: Partial<SharedSettings> = {}): SharedSettings {
  return { ...defaultSharedSettings, ...overrides };
}

function activity(threadId: string, active: boolean): NativeThreadActivityChange {
  return { threadId, active };
}

async function loadShell(): Promise<typeof import("./desktopAppShell")> {
  return import("./desktopAppShell");
}

beforeEach(() => {
  vi.resetModules();
  hoisted.state.poracodePaths = {
    baseDir: "/tmp/poracode-shell-test",
    settingsPath: "/tmp/poracode-shell-test/settings.json",
  };
  hoisted.state.workingThreads = new Set<string>();
  hoisted.state.computerUseThreads = new Set<string>();
  hoisted.state.hostServices = null;
  hoisted.state.sleepInhibitor.setActive.mockClear();
  hoisted.state.screenLockInhibitor.setActive.mockClear();
  // Every case starts from a committed settings value of its own, so a case
  // that only triggers a power re-derivation never borrows a reader value left
  // behind by an earlier test (and passes when run on its own).
  hoisted.readSharedSettingsFile.mockReturnValue(settings());
  hoisted.tryResolveCredStoreBinary.mockReturnValue(undefined);
  hoisted.credStoreStatus.mockClear();
  hoisted.credStoreStatus.mockResolvedValue({ available: false, backend: "macos-keychain" });
  hoisted.state.desktopOwnerLease.paths.dataRoot = "/tmp/poracode-shell-test/owned-root";
  hoisted.state.desktopOwnerLease.paths.profileNamespace = "/tmp/poracode-shell-test";
  hoisted.getOwnedSecretStorageKey.mockClear();
  hoisted.getOwnedSecretStorageKey.mockResolvedValue("unused-test-key");
  hoisted.readHostCredentialState.mockReturnValue(undefined);
  hoisted.configureSecretStorageKey.mockClear();
});

describe("desktopAppShell committed settings cache", () => {
  it("seeds the cache from native-shell startup and never re-reads on thread events", async () => {
    hoisted.readSharedSettingsFile.mockReturnValue(settings({ preventSleepWhen: ["working"] }));
    const shell = await loadShell();

    await shell.prepareDesktopNativeShell();

    expect(hoisted.readSharedSettingsFile).toHaveBeenCalledTimes(1);
    expect(hoisted.configureSecretStorageKey).toHaveBeenCalledWith("unused-test-key");

    shell.applyThreadActivity([activity("t1", true), activity("t2", true)]);
    shell.applyThreadActivity([activity("t1", false)]);
    shell.updatePowerSaveBlocker();

    expect(hoisted.readSharedSettingsFile).toHaveBeenCalledTimes(1);
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenLastCalledWith(true);
  });

  it("falls back to one read when a reaction runs before the shell seeds the cache", async () => {
    hoisted.readSharedSettingsFile.mockReturnValue(settings({ preventSleepWhen: ["always"] }));
    const shell = await loadShell();

    shell.updatePowerSaveBlocker();
    shell.updatePowerSaveBlocker();

    expect(hoisted.readSharedSettingsFile).toHaveBeenCalledTimes(1);
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenLastCalledWith(true);
  });

  it("revokes vision capture when a thread stops and when the supervisor resets", async () => {
    const shell = await loadShell();
    const stop = vi.fn<(threadId: string) => void>();
    const stopAll = vi.fn<() => void>();
    hoisted.state.hostServices = {
      applyBrowserAllowFlags: vi.fn<(settings: SharedSettings) => void>(),
      agentVision: { stop, stopAll },
    };
    shell.applyThreadActivity([activity("vision-thread", false)]);
    expect(stop).toHaveBeenCalledWith("vision-thread");
    shell.resetThreadActivity();
    expect(stopAll).toHaveBeenCalledOnce();
  });

  it("applies settings commits and makes unchanged thread-state events no-ops", async () => {
    const shell = await loadShell();

    shell.handleSharedSettingsChanged(settings({ preventSleepWhen: ["working"] }));
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenCalledTimes(1);
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenLastCalledWith(false);

    // The first working thread moves the derived value -> one apply.
    shell.applyThreadActivity([activity("t1", true)]);
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenCalledTimes(2);
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenLastCalledWith(true);

    // More working threads and repeats change the aggregate but not the
    // derived value, so nothing reaches the native surfaces again.
    shell.applyThreadActivity([activity("t2", true), activity("t1", true), activity("t3", false)]);
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenCalledTimes(2);

    shell.applyThreadActivity([activity("t1", false), activity("t2", false)]);
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenCalledTimes(3);
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenLastCalledWith(false);
  });

  it("recalculates the sleep aggregate when a settings commit changes the policy", async () => {
    const shell = await loadShell();

    shell.handleSharedSettingsChanged(settings({ preventSleepWhen: ["working"] }));
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenLastCalledWith(false);

    shell.handleSharedSettingsChanged(settings({ preventSleepWhen: ["always"] }));
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenLastCalledWith(true);

    shell.handleSharedSettingsChanged(
      settings({
        preventSleepWhen: ["working", "remote-access"],
        remoteAccessEnabled: false,
      }),
    );
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenLastCalledWith(false);

    shell.handleSharedSettingsChanged(
      settings({ preventSleepWhen: ["working", "remote-access"], remoteAccessEnabled: true }),
    );
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenLastCalledWith(true);
  });

  it("clears the working set on reset so no stale active flag survives a restart", async () => {
    hoisted.readSharedSettingsFile.mockReturnValue(settings({ preventSleepWhen: ["working"] }));
    const shell = await loadShell();

    shell.applyThreadActivity([activity("t1", true), activity("t2", true)]);
    expect(hoisted.state.workingThreads.size).toBe(2);
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenLastCalledWith(true);

    shell.resetThreadActivity();

    expect(hoisted.state.workingThreads.size).toBe(0);
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenLastCalledWith(false);
  });

  it("keeps the no-paths (attach) fallback on working threads", async () => {
    hoisted.state.poracodePaths = null;
    const shell = await loadShell();
    hoisted.state.workingThreads.add("t1");

    shell.updatePowerSaveBlocker();

    expect(hoisted.readSharedSettingsFile).not.toHaveBeenCalled();
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenLastCalledWith(true);
  });

  it("drives the screen-lock channel from its own conditions", async () => {
    const shell = await loadShell();

    // Default: screen lock is never prevented, system sleep follows work.
    shell.handleSharedSettingsChanged(settings());
    shell.applyThreadActivity([activity("t1", true)]);
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenLastCalledWith(true);
    expect(hoisted.state.screenLockInhibitor.setActive).toHaveBeenCalledExactlyOnceWith(false);

    shell.handleSharedSettingsChanged(settings({ preventScreenLockWhen: ["working"] }));
    expect(hoisted.state.screenLockInhibitor.setActive).toHaveBeenLastCalledWith(true);

    shell.applyThreadActivity([activity("t1", false)]);
    expect(hoisted.state.screenLockInhibitor.setActive).toHaveBeenLastCalledWith(false);
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenLastCalledWith(false);
  });

  it("re-evaluates both channels when Computer Use activity changes", async () => {
    const shell = await loadShell();
    shell.handleSharedSettingsChanged(
      settings({ preventSleepWhen: ["computer-use"], preventScreenLockWhen: ["computer-use"] }),
    );
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenLastCalledWith(false);
    expect(hoisted.state.screenLockInhibitor.setActive).toHaveBeenLastCalledWith(false);

    // A session on a thread that is not working does not count.
    shell.setComputerUseThreads(["t1"]);
    expect(hoisted.state.screenLockInhibitor.setActive).toHaveBeenLastCalledWith(false);

    shell.applyThreadActivity([activity("t1", true)]);
    shell.setComputerUseThreads(["t1"]);
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenLastCalledWith(true);
    expect(hoisted.state.screenLockInhibitor.setActive).toHaveBeenLastCalledWith(true);
    expect(hoisted.state.screenLockInhibitor.setActive).toHaveBeenCalledTimes(2);

    shell.setComputerUseThreads([]);
    expect(hoisted.state.sleepInhibitor.setActive).toHaveBeenLastCalledWith(false);
    expect(hoisted.state.screenLockInhibitor.setActive).toHaveBeenLastCalledWith(false);
  });

  it("releases Computer Use keep-awake when the session outlives its thread", async () => {
    const shell = await loadShell();
    shell.handleSharedSettingsChanged(settings({ preventScreenLockWhen: ["computer-use"] }));
    shell.applyThreadActivity([activity("t1", true)]);
    shell.setComputerUseThreads(["t1"]);
    expect(hoisted.state.screenLockInhibitor.setActive).toHaveBeenLastCalledWith(true);

    // The agent ended its turn without `disable`; the overlay still lists it.
    shell.applyThreadActivity([activity("t1", false)]);
    expect(hoisted.state.screenLockInhibitor.setActive).toHaveBeenLastCalledWith(false);

    // A backend reset clears the working set while the stale session remains.
    shell.applyThreadActivity([activity("t1", true)]);
    expect(hoisted.state.screenLockInhibitor.setActive).toHaveBeenLastCalledWith(true);
    shell.resetThreadActivity();
    expect(hoisted.state.screenLockInhibitor.setActive).toHaveBeenLastCalledWith(false);
  });

  // A desktop root promoted from a plain profile whose database predates
  // any credential key: state.sqlite present, no host-credentials.json and
  // no secret-key.* (the promotion's fresh-key outcome).
  function promotedFreshRoot(extraFiles: readonly string[] = []): string {
    const dataRoot = mkdtempSync(join(tmpdir(), "poracode-shell-promoted-"));
    writeFileSync(join(dataRoot, "state.sqlite"), "synthetic promoted database");
    for (const name of extraFiles) writeFileSync(join(dataRoot, name), "synthetic key file");
    hoisted.state.desktopOwnerLease.paths.dataRoot = dataRoot;
    return dataRoot;
  }

  it.each(["rust", "blood"] as const)(
    "keeps stale credential paths out of a %s launch using Rust",
    async (override) => {
      const dataRoot = promotedFreshRoot();
      const helpers = await import("./backend/desktopHelperBackend");
      const stale = join(dataRoot, "blood-helpers", "poracode-credstore");
      const selected = new helpers.DesktopHelperBackend(
        dataRoot,
        override,
        override === "blood"
          ? {
              credstore: stale,
              execd: "",
              relay: "",
              "git-helper": "",
              "mcp-relay": "",
              "usage-scanner": "",
              hook: "",
              "chrome-native-host": "",
            }
          : undefined,
      );
      const resolve = vi.spyOn(helpers, "resolveDesktopHelpers").mockResolvedValue(selected);
      try {
        vi.stubEnv("PORACODE_HELPER_BACKEND", override);
        vi.stubEnv("PORACODE_CREDSTORE_BIN", stale);
        hoisted.tryResolveCredStoreBinary.mockImplementationOnce(
          (options) => options?.binaryPath ?? stale,
        );
        if (override === "blood")
          hoisted.credStoreStatus.mockRejectedValueOnce(new Error("offline"));
        hoisted.credStoreStatus.mockResolvedValue({ available: true, backend: "macos-keychain" });
        const shell = await loadShell();
        await shell.prepareDesktopNativeShell();
        expect(selected.blood).toBe(false);
        const arch =
          process.platform === "darwin"
            ? "darwin-universal"
            : `${process.platform}-${process.arch}`;
        const name = process.platform === "win32" ? "poracode-credstore.exe" : "poracode-credstore";
        const binaryPath = join(dataRoot, "credstore", arch, name);
        expect(hoisted.credStoreStatus).toHaveBeenLastCalledWith(
          expect.objectContaining({ binaryPath }),
        );
        expect(hoisted.getOwnedSecretStorageKey).toHaveBeenCalledTimes(1);
        expect(hoisted.getOwnedSecretStorageKey).toHaveBeenCalledWith(
          hoisted.state.desktopOwnerLease,
          expect.objectContaining({ credStore: expect.objectContaining({ binaryPath }) }),
        );
      } finally {
        resolve.mockRestore();
        vi.unstubAllEnvs();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    },
  );

  it("unlocks the shell without starting the optional frontend probe", async () => {
    const dataRoot = promotedFreshRoot();
    const frontend = await import("./backend/desktopBloodFrontend");
    const spy = vi.spyOn(frontend, "resolveDesktopBloodFrontend");
    try {
      hoisted.tryResolveCredStoreBinary.mockReturnValue("/fake/poracode-credstore");
      hoisted.credStoreStatus.mockResolvedValue({ available: true, backend: "macos-keychain" });
      await (await loadShell()).prepareDesktopNativeShell();
      expect(spy).not.toHaveBeenCalled();
      expect(hoisted.getOwnedSecretStorageKey).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it("authorizes a fresh os-native key for a promoted database root on the real OS store", async () => {
    const dataRoot = promotedFreshRoot();
    try {
      hoisted.tryResolveCredStoreBinary.mockReturnValue("/fake/poracode-credstore");
      hoisted.credStoreStatus.mockResolvedValue({ available: true, backend: "macos-keychain" });
      vi.stubEnv("PORACODE_MOCK_AGENTS", "0");
      vi.stubEnv("PORACODE_CREDSTORE_TEST_VAULT_DIR", "");
      const shell = await loadShell();

      await shell.prepareDesktopNativeShell();

      expect(hoisted.credStoreStatus).toHaveBeenCalledWith({
        binaryPath: "/fake/poracode-credstore",
        rootDir: dataRoot,
      });
      expect(hoisted.getOwnedSecretStorageKey).toHaveBeenCalledWith(
        hoisted.state.desktopOwnerLease,
        {
          mode: "os-native",
          credStore: { binaryPath: "/fake/poracode-credstore" },
          allowExistingUnclaimedDatabase: true,
        },
      );
    } finally {
      vi.unstubAllEnvs();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it("seals mock-agent credstore records into a disposable vault inside the owned root", async () => {
    const dataRoot = promotedFreshRoot();
    try {
      hoisted.tryResolveCredStoreBinary.mockReturnValue("/fake/poracode-credstore");
      hoisted.credStoreStatus.mockResolvedValue({ available: true, backend: "macos-keychain" });
      vi.stubEnv("PORACODE_MOCK_AGENTS", "1");
      vi.stubEnv("PORACODE_CREDSTORE_TEST_VAULT_DIR", "");
      const shell = await loadShell();

      await shell.prepareDesktopNativeShell();

      const vaultDir = join(dataRoot, "credstore-test-vault");
      expect(hoisted.credStoreStatus).toHaveBeenCalledWith({
        binaryPath: "/fake/poracode-credstore",
        env: { PORACODE_CREDSTORE_TEST_VAULT_DIR: vaultDir },
        rootDir: dataRoot,
      });
      expect(hoisted.getOwnedSecretStorageKey).toHaveBeenCalledWith(
        hoisted.state.desktopOwnerLease,
        {
          mode: "os-native",
          credStore: {
            binaryPath: "/fake/poracode-credstore",
            env: { PORACODE_CREDSTORE_TEST_VAULT_DIR: vaultDir },
          },
          allowExistingUnclaimedDatabase: true,
        },
      );
    } finally {
      vi.unstubAllEnvs();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it("does not authorize an unclaimed database that still carries a secret-key file", async () => {
    const dataRoot = promotedFreshRoot(["secret-key.headless"]);
    try {
      hoisted.tryResolveCredStoreBinary.mockReturnValue("/fake/poracode-credstore");
      hoisted.credStoreStatus.mockResolvedValue({ available: true, backend: "macos-keychain" });
      vi.stubEnv("PORACODE_MOCK_AGENTS", "0");
      vi.stubEnv("PORACODE_CREDSTORE_TEST_VAULT_DIR", "");
      const shell = await loadShell();

      await shell.prepareDesktopNativeShell();

      expect(hoisted.getOwnedSecretStorageKey).toHaveBeenCalledWith(
        hoisted.state.desktopOwnerLease,
        { mode: "os-native", credStore: { binaryPath: "/fake/poracode-credstore" } },
      );
      expect(hoisted.getOwnedSecretStorageKey).not.toHaveBeenCalledWith(
        hoisted.state.desktopOwnerLease,
        expect.objectContaining({ allowExistingUnclaimedDatabase: true }),
      );
    } finally {
      vi.unstubAllEnvs();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});

it("propagates committed locale changes to the desktop tray", async () => {
  const shell = await loadShell();
  shell.handleSharedSettingsChanged(settings({ locale: "de" }));
  expect(hoisted.state.tray.setUpdateLocale).toHaveBeenLastCalledWith("de");
});
