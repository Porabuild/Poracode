import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_AGENTS_ENV } from "@/supervisor/agentLaunchGuard";
import { CursorSdkWorkerRpcError } from "./sdkWorkerClient";
import type { CursorSdkWorkerProbeResult } from "./sdkWorkerProtocol";
import type { AgentStatus } from "@/shared/contracts";
import { agentStatusForPresentation, runtimeVariantForSession } from "@/shared/agentSelection";
import { probeCursorSdkRuntime, probeGrokSdkRuntime, applyGrokSdkProbe } from "./sdkDetection";
import { readCursorSdkInstallPin, recordCursorSdkInstallPin } from "./sdkInstallPin";

function worker(input: {
  probe: () => Promise<
    Pick<
      CursorSdkWorkerProbeResult,
      "models" | "sdkVersion" | "source" | "authenticatedAs" | "packageRoot"
    >
  >;
}) {
  return {
    probe: vi.fn<typeof input.probe>(input.probe),
    dispose: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  };
}

describe("probeCursorSdkRuntime", () => {
  let profileDir = "";
  let pinsPath = "";

  /** A directory the durable-install store accepts as a real installation. */
  function installedPackageDir(version: string): string {
    const root = mkdtempSync(join(tmpdir(), "poracode-cursor-installed-"));
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "@cursor/sdk", version }),
      "utf8",
    );
    return root;
  }

  /** The record detection writes for a native install resolved via global npm. */
  function recordNativeInstall(packageRoot: string, version = "1.0.31"): void {
    recordCursorSdkInstallPin({ packageRoot, source: "global-npm", version }, { pinsPath });
  }

  beforeEach(() => {
    // Point the supervisor data-dir seam at a scratch profile: a developer's own
    // recorded installation must neither steer these assertions nor be written
    // to by the code under test.
    profileDir = mkdtempSync(join(tmpdir(), "poracode-cursor-detection-"));
    pinsPath = join(profileDir, "package-install-pins.json");
    vi.stubEnv("PORACODE_DATA_DIR", profileDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("records the resolved installation for session launches and detection fallback", async () => {
    const packageRoot = installedPackageDir("1.0.31");
    const handle = worker({
      probe: async () => ({
        models: [],
        sdkVersion: "1.0.31",
        source: "global-npm",
        packageRoot,
      }),
    });

    await probeCursorSdkRuntime({ envKind: "posix" }, { spawnWorker: async () => handle });

    expect(readCursorSdkInstallPin({ pinsPath })).toEqual({
      packageRoot,
      source: "global-npm",
      version: "1.0.31",
    });
  });

  it("does not record anything for an explicitly supplied entry", async () => {
    const handle = worker({
      probe: async () => ({
        models: [],
        sdkVersion: "1.0.31",
        source: "explicit-entry",
        packageRoot: "/somewhere/from-an-explicit-entry",
      }),
    });

    await probeCursorSdkRuntime({ envKind: "posix" }, { spawnWorker: async () => handle });

    // Nothing was discovered, so there is no location worth remembering.
    expect(readCursorSdkInstallPin({ pinsPath })).toBeUndefined();
  });

  it("records a PATH-derived global resolution even when npm was reachable", async () => {
    const packageRoot = installedPackageDir("1.0.31");
    const handle = worker({
      probe: async () => ({
        models: [],
        sdkVersion: "1.0.31",
        source: "global-inferred",
        packageRoot,
      }),
    });

    await probeCursorSdkRuntime({ envKind: "posix" }, { spawnWorker: async () => handle });

    expect(readCursorSdkInstallPin({ pinsPath })).toEqual({
      packageRoot,
      source: "global-inferred",
      version: "1.0.31",
    });
  });

  it("does not record an install every pass re-derives for free", async () => {
    const packageRoot = installedPackageDir("1.0.31");
    const handle = worker({
      probe: async () => ({
        models: [],
        sdkVersion: "1.0.31",
        source: "project",
        packageRoot,
      }),
    });

    await probeCursorSdkRuntime({ envKind: "posix" }, { spawnWorker: async () => handle });

    // A project checkout is found deterministically on every pass; pinning it
    // would only freeze a stale copy ahead of fresher installs.
    expect(readCursorSdkInstallPin({ pinsPath })).toBeUndefined();
  });

  it("keeps the native record intact when a WSL probe proves nothing is installed there", async () => {
    const packageRoot = installedPackageDir("1.0.31");
    recordNativeInstall(packageRoot);
    const missingInDistro = worker({
      probe: async () => {
        throw new CursorSdkWorkerRpcError({
          name: "CursorSdkWorkerError",
          message: "No external Grok Build SDK package was found.",
          code: "package_missing",
        });
      },
    });
    const spawnWorker = vi.fn<(_options: unknown) => Promise<typeof missingInDistro>>(
      async () => missingInDistro,
    );

    await expect(
      probeCursorSdkRuntime({ envKind: "wsl", wslDistro: "Ubuntu" }, { spawnWorker }),
    ).resolves.toMatchObject({
      installed: false,
      authState: "unknown",
      diagnosticCode: "package_missing",
    });

    // The distro's verdict says nothing about this host; dropping the record
    // on it would erase the native install every detection cycle.
    expect(readCursorSdkInstallPin({ pinsPath })).toEqual({
      packageRoot,
      source: "global-npm",
      version: "1.0.31",
    });
    expect(spawnWorker.mock.calls[0]?.[0]).not.toHaveProperty("pinnedRoot");
  });

  it("does not record a distro installation into the native slot", async () => {
    const linuxRoot = installedPackageDir("1.0.31");
    const handle = worker({
      probe: async () => ({
        models: [],
        sdkVersion: "1.0.31",
        source: "global-npm",
        packageRoot: linuxRoot,
      }),
    });

    await probeCursorSdkRuntime(
      { envKind: "wsl", wslDistro: "Ubuntu" },
      {
        spawnWorker: async () => handle,
      },
    );

    // A root resolved inside the distro is not a path this host can use.
    expect(readCursorSdkInstallPin({ pinsPath })).toBeUndefined();
  });

  it("does not report a distro install from the native record when its probe fails", async () => {
    const packageRoot = installedPackageDir("1.0.31");
    recordNativeInstall(packageRoot);

    await expect(
      probeCursorSdkRuntime(
        { envKind: "wsl", wslDistro: "Ubuntu" },
        {
          spawnWorker: async () => {
            throw new Error("WSL distro has no usable Node");
          },
        },
      ),
    ).resolves.toMatchObject({ installed: false });
  });

  it("passes the recorded installation to the worker as a fallback during detection", async () => {
    const packageRoot = installedPackageDir("1.0.31");
    recordNativeInstall(packageRoot);
    const handle = worker({
      probe: async () => ({ models: [], sdkVersion: "1.0.31", source: "global-npm" }),
    });
    const spawnWorker = vi.fn<(_options: unknown) => Promise<typeof handle>>(async () => handle);

    await probeCursorSdkRuntime({ envKind: "posix" }, { spawnWorker });

    expect(spawnWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        pinnedRoot: { packageRoot, source: "global-npm", version: "1.0.31" },
        pinFallbackOnly: true,
      }),
    );
  });

  it("supersedes a pre-upgrade v1 pin when detection discovers a newer global root", async () => {
    const oldRoot = installedPackageDir("1.3.1");
    const newRoot = installedPackageDir("1.4.2");
    writeFileSync(
      pinsPath,
      JSON.stringify({
        version: 1,
        pins: {
          "cursor-sdk": {
            packageName: "@cursor/sdk",
            packageRoot: oldRoot,
            version: "1.3.1",
            source: "global-npm",
            resolvedAt: "2026-11-06T01:43:14.923Z",
          },
        },
      }),
      "utf8",
    );
    const handle = worker({
      probe: async () => ({
        models: [],
        sdkVersion: "1.4.2",
        source: "global-npm",
        packageRoot: newRoot,
      }),
    });
    const spawnWorker = vi.fn<(_options: unknown) => Promise<typeof handle>>(async () => handle);

    const probe = await probeCursorSdkRuntime({ envKind: "posix" }, { spawnWorker });

    expect(spawnWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        pinnedRoot: { packageRoot: oldRoot, source: "global-npm", version: "1.3.1" },
        pinFallbackOnly: true,
      }),
    );
    expect(probe).toMatchObject({ installed: true, version: "1.4.2", source: "global-npm" });
    expect(readCursorSdkInstallPin({ pinsPath })).toEqual({
      packageRoot: newRoot,
      source: "global-npm",
      version: "1.4.2",
    });
  });

  it("updates the pin and reports the newer version when auth or catalog fails after discovery", async () => {
    const oldRoot = installedPackageDir("1.3.1");
    const newRoot = installedPackageDir("1.4.2");
    recordNativeInstall(oldRoot, "1.3.1");

    const authMissingWorker = worker({
      probe: async () => {
        throw new CursorSdkWorkerRpcError({
          name: "CursorSdkWorkerError",
          code: "auth_missing",
          message: "Cursor API key required",
          sdk: {
            sdkVersion: "1.4.2",
            source: "global-npm",
            packageRoot: newRoot,
          },
        });
      },
    });
    const missingProbe = await probeCursorSdkRuntime(
      { envKind: "posix" },
      { spawnWorker: async () => authMissingWorker },
    );

    expect(missingProbe).toMatchObject({
      installed: true,
      authState: "missing",
      version: "1.4.2",
      source: "global-npm",
      diagnosticCode: "auth_missing",
    });
    expect(readCursorSdkInstallPin({ pinsPath })).toEqual({
      packageRoot: newRoot,
      source: "global-npm",
      version: "1.4.2",
    });

    recordNativeInstall(oldRoot, "1.3.1");
    const authInvalidWorker = worker({
      probe: async () => {
        throw new CursorSdkWorkerRpcError({
          name: "CursorSdkWorkerError",
          code: "auth_invalid",
          message: "API key rejected",
          sdk: {
            sdkVersion: "1.4.2",
            source: "global-npm",
            packageRoot: newRoot,
          },
        });
      },
    });
    const invalidProbe = await probeCursorSdkRuntime(
      { envKind: "posix" },
      { spawnWorker: async () => authInvalidWorker },
    );

    expect(invalidProbe).toMatchObject({
      installed: true,
      authState: "missing",
      version: "1.4.2",
      source: "global-npm",
      diagnosticCode: "auth_invalid",
    });
    expect(readCursorSdkInstallPin({ pinsPath })).toEqual({
      packageRoot: newRoot,
      source: "global-npm",
      version: "1.4.2",
    });
  });

  it("keeps a recorded SDK installed when the probe never reaches a verdict", async () => {
    const packageRoot = installedPackageDir("1.0.31");
    recordNativeInstall(packageRoot);

    // The worker helper failing to boot, or the host environment being
    // rejected, says nothing about the package. It must not read as uninstalled.
    await expect(
      probeCursorSdkRuntime(undefined, {
        spawnWorker: async () => {
          throw new Error("worker helper missing");
        },
      }),
    ).resolves.toMatchObject({
      installed: true,
      authState: "unknown",
      version: "1.0.31",
      source: "global-npm",
      models: [],
      diagnosticMessage: "worker helper missing",
    });
  });

  it("keeps an auth failure an auth failure when an SDK is recorded", async () => {
    const packageRoot = installedPackageDir("1.0.31");
    recordNativeInstall(packageRoot);
    const missingAuth = worker({
      probe: async () => {
        throw new CursorSdkWorkerRpcError({
          name: "CursorSdkWorkerError",
          message: "The Grok Build SDK requires an API key.",
          code: "auth_missing",
        });
      },
    });

    // The package loaded and asked for a key: remembering the install must not
    // swallow the prompt that lets the user add one.
    await expect(
      probeCursorSdkRuntime(undefined, { spawnWorker: async () => missingAuth }),
    ).resolves.toMatchObject({
      installed: true,
      authState: "missing",
      version: "1.0.31",
      source: "global-npm",
      diagnosticCode: "auth_missing",
    });
  });

  it("drops the record once discovery proves the package is gone", async () => {
    const packageRoot = installedPackageDir("1.0.31");
    recordNativeInstall(packageRoot);
    const missingPackage = worker({
      probe: async () => {
        throw new CursorSdkWorkerRpcError({
          name: "CursorSdkWorkerError",
          message: "No external Grok Build SDK package was found.",
          code: "package_missing",
        });
      },
    });

    await expect(
      probeCursorSdkRuntime(undefined, { spawnWorker: async () => missingPackage }),
    ).resolves.toMatchObject({ installed: false, diagnosticCode: "package_missing" });

    expect(readCursorSdkInstallPin({ pinsPath })).toBeUndefined();
  });

  it("probes models inside the target runtime and always disposes the worker", async () => {
    const handle = worker({
      probe: async () => ({
        models: [{ id: "composer-2.5", displayName: "Composer 2.5" }],
        sdkVersion: "1.0.24",
        source: "global-npm",
      }),
    });
    const spawnWorker = vi.fn<() => Promise<typeof handle>>(async () => handle);

    await expect(
      probeCursorSdkRuntime(
        {
          envKind: "wsl",
          wslDistro: "Ubuntu",
          agentSettings: { sdkApiKey: "stored-key" },
        },
        { spawnWorker },
      ),
    ).resolves.toEqual({
      installed: true,
      authState: "authenticated",
      models: [{ id: "composer-2.5", displayName: "Composer 2.5" }],
      version: "1.0.24",
      source: "global-npm",
    });
    expect(spawnWorker).toHaveBeenCalledWith({
      projectLocation: expect.objectContaining({
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/tmp",
      }),
    });
    expect(handle.probe).toHaveBeenCalledWith("stored-key");
    expect(handle.dispose).toHaveBeenCalledOnce();
  });

  it("forwards the SDK account email from Cursor.me()", async () => {
    const handle = worker({
      probe: async () => ({
        models: [],
        sdkVersion: "1.0.24",
        source: "global-npm",
        authenticatedAs: "work@example.com",
      }),
    });

    await expect(
      probeCursorSdkRuntime({ envKind: "posix" }, { spawnWorker: async () => handle }, "crsr_work"),
    ).resolves.toMatchObject({
      authState: "authenticated",
      authenticatedAs: "work@example.com",
    });
  });

  it("uses an explicit profile key instead of the base Cursor setting", async () => {
    const handle = worker({
      probe: async () => ({
        models: [],
        sdkVersion: "1.0.24",
        source: "global-npm",
      }),
    });

    await probeCursorSdkRuntime(
      { envKind: "posix", agentSettings: { sdkApiKey: "base-key" } },
      { spawnWorker: async () => handle },
      "profile-key",
    );

    expect(handle.probe).toHaveBeenCalledWith("profile-key");
  });

  it("reports a missing or rejected SDK API key as missing authentication", async () => {
    const missingAuth = worker({
      probe: async () => {
        throw new CursorSdkWorkerRpcError({
          name: "CursorSdkWorkerError",
          message: "The Grok Build SDK requires an API key.",
          code: "auth_missing",
        });
      },
    });
    await expect(
      probeCursorSdkRuntime(undefined, { spawnWorker: async () => missingAuth }),
    ).resolves.toMatchObject({
      installed: true,
      authState: "missing",
      models: [],
      diagnosticCode: "auth_missing",
    });

    const invalidAuth = worker({
      probe: async () => {
        throw new CursorSdkWorkerRpcError({
          name: "CursorSdkWorkerError",
          message: "Grok Build rejected the configured SDK API key.",
          code: "auth_invalid",
        });
      },
    });
    await expect(
      probeCursorSdkRuntime(undefined, { spawnWorker: async () => invalidAuth }),
    ).resolves.toMatchObject({
      installed: true,
      authState: "missing",
      models: [],
      diagnosticCode: "auth_invalid",
    });

    const missingPackage = worker({
      probe: async () => {
        throw new CursorSdkWorkerRpcError({
          name: "CursorSdkWorkerError",
          message: "No external Grok Build SDK package was found.",
          code: "package_missing",
        });
      },
    });
    await expect(
      probeCursorSdkRuntime(undefined, { spawnWorker: async () => missingPackage }),
    ).resolves.toMatchObject({
      installed: false,
      authState: "unknown",
      models: [],
      diagnosticCode: "package_missing",
    });
  });

  it("reports an SDK as unavailable when automatic package discovery fails", async () => {
    const missingPackage = worker({
      probe: async () => {
        throw new CursorSdkWorkerRpcError({
          name: "CursorSdkWorkerError",
          message: "No external Grok Build SDK package was found.",
          code: "package_missing",
        });
      },
    });
    const spawnWorker = vi.fn<(_options: unknown) => Promise<typeof missingPackage>>(
      async () => missingPackage,
    );

    await expect(
      probeCursorSdkRuntime({ envKind: "posix" }, { spawnWorker }),
    ).resolves.toMatchObject({
      installed: false,
      authState: "unknown",
      diagnosticCode: "package_missing",
    });
    await expect(
      probeCursorSdkRuntime({ envKind: "wsl", wslDistro: "Ubuntu" }, { spawnWorker }),
    ).resolves.toMatchObject({
      installed: false,
      authState: "unknown",
      diagnosticCode: "package_missing",
    });

    expect(spawnWorker).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        projectLocation: expect.objectContaining({
          kind: process.platform === "win32" ? "windows" : "posix",
        }),
      }),
    );
    expect(spawnWorker).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        projectLocation: expect.objectContaining({
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/tmp",
        }),
      }),
    );
  });

  it("classifies model-catalog 401s as missing API-key authentication", async () => {
    const handle = worker({
      probe: async () => {
        throw Object.assign(new Error("Unauthorized"), { code: 401 });
      },
    });
    await expect(
      probeCursorSdkRuntime(undefined, { spawnWorker: async () => handle }),
    ).resolves.toMatchObject({
      installed: true,
      authState: "missing",
      diagnosticCode: "401",
    });
  });

  it.each(["UNAUTHENTICATED", "BAD_API_KEY", "BAD_USER_API_KEY"])(
    "classifies SDK auth code %s case-insensitively",
    async (code) => {
      const handle = worker({
        probe: async () => {
          throw Object.assign(new Error("Unauthorized"), { code });
        },
      });
      await expect(
        probeCursorSdkRuntime(undefined, { spawnWorker: async () => handle }),
      ).resolves.toMatchObject({
        installed: true,
        authState: "missing",
        diagnosticCode: code,
      });
    },
  );

  it("keeps unclassified worker boot failures unavailable and privacy-safe", async () => {
    await expect(
      probeCursorSdkRuntime(undefined, {
        spawnWorker: async () => {
          throw new Error("worker helper missing");
        },
      }),
    ).resolves.toEqual({
      installed: false,
      authState: "unknown",
      models: [],
      diagnosticMessage: "worker helper missing",
    });
  });

  it("keeps an installed SDK available when only its catalog request is offline", async () => {
    const handle = worker({
      probe: async () => {
        throw new Error("catalog network unavailable");
      },
    });
    await expect(
      probeCursorSdkRuntime(undefined, { spawnWorker: async () => handle }),
    ).resolves.toEqual({
      installed: true,
      authState: "unknown",
      models: [],
      diagnosticMessage: "catalog network unavailable",
    });
  });

  it("terminates a pending worker probe when detection is cancelled", async () => {
    const abort = new AbortController();
    let rejectProbe: ((error: Error) => void) | undefined;
    const handle = {
      probe: vi.fn<() => Promise<never>>(
        () =>
          new Promise<never>((_resolve, reject) => {
            rejectProbe = reject;
          }),
      ),
      terminate: vi.fn<() => void>(() => rejectProbe?.(new Error("worker terminated"))),
      dispose: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    };
    const pending = probeCursorSdkRuntime(
      { envKind: "wsl", wslDistro: "Ubuntu", signal: abort.signal },
      { spawnWorker: async () => handle },
    );
    await vi.waitFor(() => expect(handle.probe).toHaveBeenCalledOnce());

    abort.abort();
    await pending;

    expect(handle.terminate).toHaveBeenCalledOnce();
    expect(handle.dispose).toHaveBeenCalledOnce();
  });

  it("refuses to spawn the SDK worker in a mock QA session", async () => {
    vi.stubEnv(MOCK_AGENTS_ENV, "1");
    vi.stubEnv("PORACODE_IS_DEV", "1");
    const spawnWorker = vi.fn<
      () => Promise<{
        probe: () => Promise<never>;
        dispose: () => Promise<void>;
      }>
    >();

    await expect(probeCursorSdkRuntime({ envKind: "posix" }, { spawnWorker })).resolves.toEqual({
      installed: false,
      authState: "unknown",
      models: [],
      diagnosticMessage: expect.stringContaining(MOCK_AGENTS_ENV),
    });
    expect(spawnWorker).not.toHaveBeenCalled();
  });

  it("still spawns the SDK worker without the flag (real-mode parity)", async () => {
    vi.stubEnv(MOCK_AGENTS_ENV, "");
    const handle = worker({
      probe: async () => ({
        models: [{ id: "composer-2.5", displayName: "Composer 2.5" }],
        sdkVersion: "1.0.24",
        source: "global-npm",
      }),
    });
    const spawnWorker = vi.fn<() => Promise<typeof handle>>(async () => handle);

    await expect(
      probeCursorSdkRuntime({ envKind: "posix" }, { spawnWorker }),
    ).resolves.toMatchObject({ installed: true, models: [{ id: "composer-2.5" }] });
    expect(spawnWorker).toHaveBeenCalledOnce();
    expect(handle.dispose).toHaveBeenCalledOnce();
  });
});

const cliStatus: AgentStatus = {
  kind: "grok",
  label: "Grok Build",
  installed: true,
  authState: "authenticated",
  loginCommand: "grok login",
  executablePath: "/usr/bin/grok",
  providerMetadata: { authenticatedAs: "cli@example.com" },
  presentationAuthStates: { gui: "missing" },
  version: "2026.07.23",
  capabilities: {
    models: [{ id: "cli-model", label: "CLI Model" }],
    efforts: [],
    modelEfforts: { "cli-model": [] },
    modes: ["agent", "plan"],
    approvalPolicies: [{ id: "never", label: "YOLO" }],
    sandboxModes: [],
    supportsResume: true,
    supportsOneShot: true,
    supportsDirectInput: true,
    liveInputMode: "terminal",
    presentationMode: "terminal",
    presentationModes: ["terminal", "gui"],
    settingDefs: [],
  },
};

const installedSdkProbe: Awaited<ReturnType<typeof probeGrokSdkRuntime>> = {
  installed: true,
  authState: "authenticated",
  version: "1.5.3",
  source: "global-npm",
  authenticatedAs: "sdk@example.com",
  models: [{ id: "sdk-model", displayName: "SDK Model" }],
};

describe("applyGrokSdkProbe", () => {
  it("keeps the existing Grok provider identity and publishes independent runtime lanes", () => {
    const status = applyGrokSdkProbe(cliStatus, installedSdkProbe);
    const discoveredAt = "2026-07-27T00:00:00.000Z";
    const sdkRef = { providerSessionId: "sdk:agent-1", discoveredAt };
    const acpRef = { providerSessionId: "grok-acp-1", discoveredAt };

    expect(status).toMatchObject({
      kind: "grok",
      label: "Grok Build",
      version: cliStatus.version,
      loginCommand: "grok login",
      authState: "authenticated",
      capabilities: { presentationModes: ["terminal", "gui"] },
    });
    expect(agentStatusForPresentation(status, "gui", acpRef)).toMatchObject({
      authState: "missing",
      providerMetadata: { authenticatedAs: "cli@example.com" },
      capabilities: { runtimeLabel: "ACP", models: [{ id: "cli-model" }] },
    });
    expect(runtimeVariantForSession(status, "gui", sdkRef)).toMatchObject({
      authState: "authenticated",
      authUsesProviderLogin: false,
      version: "1.5.3",
      installationSource: "global-npm",
      providerMetadata: { authenticatedAs: "sdk@example.com" },
      capabilities: {
        runtimeLabel: "SDK",
        presentationModes: ["gui"],
        liveInputMode: "server",
        supportsOneShot: false,
        supportsDirectInput: false,
        mcpScope: { gui: "always" },
        models: [{ id: "sdk-model", label: "SDK Model" }],
      },
    });
    expect(agentStatusForPresentation(status, "gui", sdkRef).loginCommand).toBeUndefined();
  });

  it("keeps a named provider's ACP lane available when the SDK key is missing", () => {
    const status = applyGrokSdkProbe(
      { ...cliStatus, kind: "grok:work", label: "Grok Build Work" },
      {
        installed: true,
        authState: "missing",
        models: [],
      },
    );
    expect(status).toMatchObject({
      kind: "grok:work",
      label: "Grok Build Work",
      installed: true,
      runtimeVariants: { acp: { installed: true }, sdk: { authState: "missing" } },
      capabilities: { presentationModes: ["terminal", "gui"] },
    });
  });

  it("offers only Chat when SDK is ready and the CLI is absent", () => {
    const status = applyGrokSdkProbe({ ...cliStatus, installed: false }, installedSdkProbe);
    expect(status).toMatchObject({
      installed: true,
      authState: "authenticated",
      runtimeVariants: { acp: { installed: false }, sdk: { installed: true } },
      capabilities: { presentationMode: "gui", presentationModes: ["gui"] },
    });
    expect(agentStatusForPresentation(status, "gui").capabilities.models).toEqual([
      { id: "sdk-model", label: "SDK Model" },
    ]);
  });
});

describe("probeGrokSdkRuntime", () => {
  it("uses the supplied Grok settings for base probes and named credentials for profile probes", async () => {
    const handle = worker({
      probe: async () => ({
        models: [],
        sdkVersion: "1.5.3",
        source: "explicit-entry",
      }),
    });
    const spawnWorker = vi.fn<() => Promise<typeof handle>>(async () => handle);
    const ctx = { envKind: "posix" as const, agentSettings: { sdkApiKey: "base-grok-key" } };

    await probeGrokSdkRuntime(ctx, { kind: "base" }, { spawnWorker });
    await probeGrokSdkRuntime(ctx, { kind: "profile", apiKey: "profile-key" }, { spawnWorker });
    await expect(
      probeGrokSdkRuntime(ctx, { kind: "profile" }, { spawnWorker }),
    ).resolves.toMatchObject({
      installed: true,
      authState: "missing",
      diagnosticCode: "auth_missing",
    });

    expect(handle.probe.mock.calls).toEqual([
      ["base-grok-key"],
      ["profile-key"],
      [undefined, true],
    ]);
  });
});
