import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acpRegistryListResultSchema, type AcpRegistryListResult } from "@/shared/contracts";
import { REGISTRY_INSTALL_PROBE_TIMEOUT_MS } from "./acp-generic";

const probeAcpGenericInstanceMock = vi.hoisted(() =>
  vi
    .fn<
      (...args: unknown[]) => Promise<
        | {
            authState: string;
            authMethods: Array<{ id: string; name: string }>;
          }
        | undefined
      >
    >()
    .mockResolvedValue({
      authState: "missing",
      authMethods: [{ id: "login", name: "Login" }],
    }),
);

const execFileMock = vi.hoisted(() =>
  vi
    .fn<(...args: unknown[]) => Promise<{ stdout: string; stderr: string }>>()
    .mockResolvedValue({ stdout: "", stderr: "" }),
);
const downloadToFileMock = vi.hoisted(() =>
  vi.fn<(url: string, dest: string, options?: { sha256?: string }) => Promise<void>>(),
);

vi.mock("@/shared/native/runNativeCommand", () => ({ runNativeCommand: execFileMock }));
vi.mock("../runtime/download", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime/download")>()),
  downloadToFile: downloadToFileMock,
}));

vi.mock("./publicRegistryTransport", () => ({
  fetchPublicRegistry: async (): Promise<{ status: number; body: Buffer }> => {
    const response = (await fetch(
      "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json",
    )) as Response & { json?: () => Promise<unknown> };
    const body =
      typeof response.arrayBuffer === "function"
        ? Buffer.from(await response.arrayBuffer())
        : Buffer.from(JSON.stringify(await response.json?.()) ?? "null");
    return { status: response.status ?? (response.ok ? 200 : 500), body };
  },
}));

const resolveWslHomeDirectoryAsyncMock = vi.hoisted(() =>
  vi.fn<(distro: string) => Promise<string | undefined>>().mockResolvedValue(undefined),
);

const batchWslCommandsAsyncMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => unknown>());

const toWslUncPathMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => string>());

vi.mock("./base", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./base")>();
  // Delegate to the real implementation unless a test overrides it, so WSL
  // command routing stays real except where a test drives the environment.
  batchWslCommandsAsyncMock.mockImplementation((...args: unknown[]) =>
    (actual.batchWslCommandsAsync as (...batchArgs: unknown[]) => unknown)(...args),
  );
  return {
    ...actual,
    resolveWslHomeDirectoryAsync: resolveWslHomeDirectoryAsyncMock,
    batchWslCommandsAsync: batchWslCommandsAsyncMock,
  };
});

vi.mock("@/shared/wsl", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/wsl")>();
  toWslUncPathMock.mockImplementation((...args: unknown[]) =>
    (actual.toWslUncPath as (...uncArgs: unknown[]) => string)(...args),
  );
  return { ...actual, toWslUncPath: toWslUncPathMock };
});

vi.mock("./acp-generic", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./acp-generic")>();
  return {
    ...actual,
    probeAcpGenericInstance: probeAcpGenericInstanceMock,
  };
});

import { lock } from "@/shared/atomicDirLock";
import {
  ACP_REGISTRY_RECOVERY_PREFIX,
  ACP_REGISTRY_STAGING_PREFIX,
  autoUpdateAcpRegistryAgents,
  backfillAcpRegistryAgentIcons,
  cacheLocalAcpRegistryIcons,
  fetchAcpRegistry,
  installAcpRegistryAgent,
  persistAcpRegistrySettingsMigrations,
  readAcpRegistrySettings,
  rememberArchiveDigests,
  removeAcpRegistryAgent,
  repairAcpRegistryInstallLayouts,
  setAcpGenericAgentAuthAcknowledged,
  setAcpRegistryAgentAuth,
  updateAcpRegistryAgent,
  wslAcpRegistryAgentInstallDir,
} from "./acpRegistry";
import { PENDING_DELETE_PREFIX, pruneAcpRegistryPendingDeletes } from "./acpRegistryInstallDir";
import { isEncryptedSecret } from "../secretStorage";
import { fileSettingsTarget } from "../runtime/supervisorSettingsWriter.testFixtures";

const testTempDirs = new Set<string>();

function makeTestDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  testTempDirs.add(dir);
  return dir;
}

afterEach(async () => {
  const dirs = [...testTempDirs];
  testTempDirs.clear();
  const results = await Promise.allSettled(
    dirs.map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })),
  );
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason as unknown] : [],
  );
  if (failures.length > 0) {
    throw new AggregateError(failures, "Failed to remove test temp directories");
  }
});

describe("ACP registry installs", () => {
  beforeEach(() => {
    execFileMock.mockClear();
    downloadToFileMock.mockReset().mockImplementation(async (url, dest, options) => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status} fetching runtime download.`);
      const body = Buffer.from(await response.arrayBuffer());
      if (options?.sha256) {
        const actual = createHash("sha256").update(body).digest("hex");
        if (actual.toLowerCase() !== options.sha256.toLowerCase()) {
          throw Object.assign(new Error("SHA256 mismatch for runtime download."), {
            code: "sha256-mismatch",
          });
        }
      }
      writeFileSync(dest, body);
    });
    probeAcpGenericInstanceMock.mockClear();
    batchWslCommandsAsyncMock.mockClear();
    toWslUncPathMock.mockClear();
  });

  it("still removes an agent when a recorded WSL distro can no longer be resolved", async () => {
    const dir = makeTestDir("poracode-acp-remove-");
    const settingsPath = join(dir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify({
        agentInstances: {
          "codex-acp": {
            id: "codex-acp",
            driver: "acp-generic",
            config: { binary: "codex-acp" },
          },
        },
        acpRegistryInstalledAgents: {
          "codex-acp": {
            id: "codex-acp",
            name: "Codex ACP",
            version: "1.0.0",
            installedAt: new Date(0).toISOString(),
            adapterKind: "acp-generic:codex-acp",
            installKind: "generic",
            installations: {
              wsl: {
                Ubuntu: {
                  version: "1.0.0",
                  target: "linux-x86_64",
                  installedAt: "now",
                },
              },
            },
          },
        },
      }),
      "utf8",
    );
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", {
      value: "win32",
      configurable: true,
    });
    resolveWslHomeDirectoryAsyncMock.mockResolvedValueOnce(undefined);
    try {
      // A deleted distro must not strand the agent in settings forever.
      const installed = await removeAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
      });

      expect(installed).toEqual([]);
      expect(readAcpRegistrySettings(settingsPath).agentInstances["codex-acp"]).toBeUndefined();
    } finally {
      Object.defineProperty(process, "platform", {
        value: originalPlatform,
        configurable: true,
      });
    }
  });

  it("resolves the distro-local agent root used to remove WSL registry artifacts", () => {
    expect(wslAcpRegistryAgentInstallDir("Ubuntu", "/home/demo", "antigravity-acp")).toBe(
      "\\\\wsl.localhost\\Ubuntu\\home\\demo\\.poracode\\acp-registry\\antigravity-acp",
    );
  });

  const nativeTarget = `${
    process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux"
  }-${process.arch === "arm64" ? "aarch64" : "x86_64"}`;

  /** Bare file name of the fixture binary inside its archive (no `./` prefix). */
  const binaryCmdName = process.platform === "win32" ? "codex-acp.exe" : "codex-acp";

  /** A parsed registry whose raw manifest published `digest` for the native binary target. */
  function registryWithDigest(version: string, digest: unknown): AcpRegistryListResult {
    const raw = codexBinaryRegistry(version) as unknown as {
      agents: [{ distribution: { binary: Record<string, Record<string, unknown>> } }];
    };
    raw.agents[0]!.distribution.binary[nativeTarget]!.sha256 = digest;
    const registry = acpRegistryListResultSchema.parse(raw);
    rememberArchiveDigests(registry, raw);
    return registry;
  }

  function expectFailedInstallIsClean(dir: string, settingsPath: string): void {
    const versionDir = join(dir, "acp-registry", "codex-acp", "1.0.0");
    expect(
      existsSync(versionDir) ? readdirSync(versionDir).filter((name) => name.endsWith(".zip")) : [],
    ).toEqual([]);
    expect(existsSync(join(versionDir, "bin"))).toBe(false);
    expect(readAcpRegistrySettings(settingsPath).agentInstances["codex-acp"]).toBeUndefined();
  }

  /**
   * Binary-distribution fixture for the generic install machinery. The retired
   * `antigravity-acp` artifact can never be installed again, so these tests
   * exercise the archive/digest/staging logic through `codex-acp` instead.
   */
  function codexBinaryRegistry(version: string): AcpRegistryListResult {
    return {
      version: "1.0.0",
      agents: [
        {
          id: "codex-acp",
          name: "Codex ACP",
          version,
          description: "Codex via ACP",
          authors: ["OpenAI"],
          license: "proprietary",
          distribution: {
            binary: {
              [nativeTarget]: {
                archive: `https://example.com/codex-acp/codex-acp-${version}.zip`,
                cmd: `./${binaryCmdName}`,
              },
            },
          },
        },
      ],
    };
  }

  it.each([
    ["antigravity-acp", "antigravity", "Antigravity"],
    ["cursor", "cursor", "Cursor"],
  ])("refuses to install the retired %s registry artifact", async (agentId, adapterKind, label) => {
    const dir = makeTestDir("poracode-acp-retired-");
    const settingsPath = join(dir, "settings.json");
    const retiredRegistry: AcpRegistryListResult = {
      version: "1.0.0",
      agents: [
        {
          id: agentId,
          name: label,
          version: "1.0.0",
          description: "Retired ACP server",
          distribution: {
            binary: {
              [nativeTarget]: {
                archive: "https://dl.google.com/antigravity/antigravity-acp-1.0.0.zip",
                cmd: "./agy_acp_server.par",
              },
            },
          },
        },
      ],
    };

    // The registry still lists the artifact and the machine could download it —
    // the refusal is the retirement, not a missing manifest entry, so no
    // download or settings write may happen.
    await expect(
      installAcpRegistryAgent({
        agentId,
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
        iconsDir: join(dir, "acp-icons"),
        registry: retiredRegistry,
        adapterKind,
        installKind: "first-class",
      }),
    ).rejects.toThrow(`The standalone ${label} ACP server is retired`);
    expect(readAcpRegistrySettings(settingsPath).acpRegistryInstalledAgents).toEqual({});
    expect(readAcpRegistrySettings(settingsPath).agentInstances).toEqual({});
    expect(existsSync(join(dir, "acp-registry", agentId))).toBe(false);
  });

  it("fresh-installs a binary artifact as a first-class runtime", async () => {
    const dir = makeTestDir("poracode-codex-acp-");
    const settingsPath = join(dir, "settings.json");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    );
    try {
      const installed = await installAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
        iconsDir: join(dir, "acp-icons"),
        registry: codexBinaryRegistry("1.0.0"),
        adapterKind: "codex",
        installKind: "first-class",
      });

      expect(installed).toMatchObject([
        {
          id: "codex-acp",
          version: "1.0.0",
          adapterKind: "codex",
          installKind: "first-class",
          installations: { native: { version: "1.0.0", target: nativeTarget } },
        },
      ]);
      expect(readAcpRegistrySettings(settingsPath).agentInstances["codex-acp"]).toMatchObject({
        driver: "acp-generic",
        config: {
          environmentCommands: { native: { version: "1.0.0" } },
        },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("installs an archive whose digest matches the registry manifest", async () => {
    const dir = makeTestDir("poracode-codex-acp-sha-");
    const settingsPath = join(dir, "settings.json");
    const digest = createHash("sha256")
      .update(new Uint8Array([1]))
      .digest("hex");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    );
    try {
      const installed = await installAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
        iconsDir: join(dir, "acp-icons"),
        registry: registryWithDigest("1.0.0", digest),
        adapterKind: "codex",
        installKind: "first-class",
      });

      expect(installed).toMatchObject([
        {
          id: "codex-acp",
          version: "1.0.0",
          adapterKind: "codex",
          installKind: "first-class",
          installations: { native: { version: "1.0.0", target: nativeTarget } },
        },
      ]);
      expect(readAcpRegistrySettings(settingsPath).agentInstances["codex-acp"]).toMatchObject({
        driver: "acp-generic",
        config: { environmentCommands: { native: { version: "1.0.0" } } },
      });

      // An uppercase digest is the same digest.
      const upperDir = makeTestDir("poracode-codex-acp-sha-upper-");
      const upperSettings = join(upperDir, "settings.json");
      const upperInstalled = await installAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: upperDir,
        ...fileSettingsTarget(upperSettings),
        iconsDir: join(upperDir, "acp-icons"),
        registry: registryWithDigest("1.0.0", digest.toUpperCase()),
        adapterKind: "codex",
        installKind: "first-class",
      });
      expect(upperInstalled).toMatchObject([{ id: "codex-acp", version: "1.0.0" }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves a preexisting same-version install when a staged archive fails verification", async () => {
    const dir = makeTestDir("poracode-codex-acp-sha-preserve-");
    const settingsPath = join(dir, "settings.json");
    const binDir = join(dir, "acp-registry", "codex-acp", "1.0.0", "bin");
    const existingCommand = join(binDir, binaryCmdName);
    mkdirSync(binDir, { recursive: true });
    writeFileSync(existingCommand, "previously installed artifact");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    );
    try {
      await expect(
        installAcpRegistryAgent({
          agentId: "codex-acp",
          baseDir: dir,
          ...fileSettingsTarget(settingsPath),
          iconsDir: join(dir, "acp-icons"),
          registry: registryWithDigest("1.0.0", "0".repeat(64)),
          adapterKind: "codex",
          installKind: "first-class",
        }),
      ).rejects.toThrow(/SHA-256 mismatch/);

      expect(readFileSync(existingCommand, "utf8")).toBe("previously installed artifact");
      const versionDir = join(dir, "acp-registry", "codex-acp", "1.0.0");
      expect(
        readdirSync(versionDir).filter(
          (name) => name.startsWith(ACP_REGISTRY_STAGING_PREFIX) || name.endsWith(".zip"),
        ),
      ).toEqual([]);
      expect(readAcpRegistrySettings(settingsPath).agentInstances["codex-acp"]).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("serializes concurrent installs on the shared version destination", async () => {
    const dir = makeTestDir("poracode-acp-install-lock-");
    const settingsPath = join(dir, "settings.json");
    const versionDir = join(dir, "acp-registry", "codex-acp", "1.0.0");
    mkdirSync(versionDir, { recursive: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    );
    const release = await lock(versionDir, { realpath: false, stale: 120_000 });
    let settled = false;
    let observed: Promise<unknown> | undefined;
    try {
      const pending = installAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
        iconsDir: join(dir, "acp-icons"),
        registry: registryWithDigest("1.0.0", "0".repeat(64)),
        adapterKind: "codex",
        installKind: "first-class",
      }).finally(() => {
        settled = true;
      });
      observed = pending.catch((error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(settled).toBe(false);
      await release();
      await expect(observed).resolves.toBeInstanceOf(Error);
    } finally {
      try {
        await release().catch(() => {});
        await observed;
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });

  it("never sweeps active staging or recovery directories", async () => {
    const dir = makeTestDir("poracode-acp-scratch-sweep-");
    const versionDir = join(dir, "acp-registry", "antigravity-acp", "1.0.0");
    const stagingDir = join(versionDir, `${ACP_REGISTRY_STAGING_PREFIX}active`);
    const recoveryDir = join(versionDir, `${ACP_REGISTRY_RECOVERY_PREFIX}backup-bin-active`);
    const pendingDir = join(versionDir, `${PENDING_DELETE_PREFIX}bin-stale`);
    mkdirSync(stagingDir, { recursive: true });
    mkdirSync(recoveryDir, { recursive: true });
    mkdirSync(pendingDir, { recursive: true });

    await pruneAcpRegistryPendingDeletes(dir);

    expect(existsSync(stagingDir)).toBe(true);
    expect(existsSync(recoveryDir)).toBe(true);
    expect(existsSync(pendingDir)).toBe(false);
  });

  it("restores an orphaned newest recovery backup before downloading", async () => {
    const dir = makeTestDir("poracode-acp-recovery-");
    const settingsPath = join(dir, "settings.json");
    const versionDir = join(dir, "acp-registry", "codex-acp", "1.0.0");
    const backupDir = join(versionDir, `${ACP_REGISTRY_RECOVERY_PREFIX}backup-bin-orphan`);
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, binaryCmdName), "recovered install");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    );
    try {
      await expect(
        installAcpRegistryAgent({
          agentId: "codex-acp",
          baseDir: dir,
          ...fileSettingsTarget(settingsPath),
          iconsDir: join(dir, "acp-icons"),
          registry: registryWithDigest("1.0.0", "0".repeat(64)),
          adapterKind: "codex",
          installKind: "first-class",
        }),
      ).rejects.toThrow(/SHA-256 mismatch/);

      expect(readFileSync(join(versionDir, "bin", binaryCmdName), "utf8")).toBe(
        "recovered install",
      );
      expect(existsSync(backupDir)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("age-sweeps abandoned scratch trees but leaves young ones", async () => {
    const dir = makeTestDir("poracode-acp-scratch-age-");
    const settingsPath = join(dir, "settings.json");
    const versionDir = join(dir, "acp-registry", "codex-acp", "1.0.0");
    const binDir = join(versionDir, "bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, binaryCmdName), "existing install");
    const staleStaging = join(versionDir, `${ACP_REGISTRY_STAGING_PREFIX}stale`);
    const youngStaging = join(versionDir, `${ACP_REGISTRY_STAGING_PREFIX}young`);
    const staleBackup = join(versionDir, `${ACP_REGISTRY_RECOVERY_PREFIX}backup-bin-stale`);
    for (const path of [staleStaging, youngStaging, staleBackup]) {
      mkdirSync(path, { recursive: true });
    }
    const old = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(staleStaging, old, old);
    utimesSync(staleBackup, old, old);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    );
    try {
      await expect(
        installAcpRegistryAgent({
          agentId: "codex-acp",
          baseDir: dir,
          ...fileSettingsTarget(settingsPath),
          iconsDir: join(dir, "acp-icons"),
          registry: registryWithDigest("1.0.0", "0".repeat(64)),
          adapterKind: "codex",
          installKind: "first-class",
        }),
      ).rejects.toThrow(/SHA-256 mismatch/);

      expect(existsSync(staleStaging)).toBe(false);
      expect(existsSync(staleBackup)).toBe(false);
      expect(existsSync(youngStaging)).toBe(true);
      expect(readFileSync(join(binDir, binaryCmdName), "utf8")).toBe("existing install");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses an archive whose digest does not match the registry manifest", async () => {
    const dir = makeTestDir("poracode-codex-acp-sha-bad-");
    const settingsPath = join(dir, "settings.json");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    );
    try {
      await expect(
        installAcpRegistryAgent({
          agentId: "codex-acp",
          baseDir: dir,
          ...fileSettingsTarget(settingsPath),
          iconsDir: join(dir, "acp-icons"),
          registry: registryWithDigest("1.0.0", "0".repeat(64)),
          adapterKind: "codex",
          installKind: "first-class",
        }),
      ).rejects.toThrow(/SHA-256 mismatch/);

      expectFailedInstallIsClean(dir, settingsPath);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses an archive whose published digest is malformed", async () => {
    const dir = makeTestDir("poracode-codex-acp-sha-malformed-");
    const settingsPath = join(dir, "settings.json");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    );
    try {
      await expect(
        installAcpRegistryAgent({
          agentId: "codex-acp",
          baseDir: dir,
          ...fileSettingsTarget(settingsPath),
          iconsDir: join(dir, "acp-icons"),
          registry: registryWithDigest("1.0.0", "abc"),
          adapterKind: "codex",
          installKind: "first-class",
        }),
      ).rejects.toThrow(/malformed sha256/);

      expectFailedInstallIsClean(dir, settingsPath);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("verifies only a registry that carried its digests", async () => {
    const dir = makeTestDir("poracode-codex-acp-sha-unremembered-");
    const settingsPath = join(dir, "settings.json");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    );
    try {
      const raw = codexBinaryRegistry("1.0.0") as unknown as {
        agents: [{ distribution: { binary: Record<string, Record<string, unknown>> } }];
      };
      raw.agents[0]!.distribution.binary[nativeTarget]!.sha256 = "0".repeat(64);
      const registry = acpRegistryListResultSchema.parse(raw);

      const installed = await installAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
        iconsDir: join(dir, "acp-icons"),
        registry,
        adapterKind: "codex",
        installKind: "first-class",
      });

      expect(installed).toMatchObject([{ id: "codex-acp", version: "1.0.0" }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("verifies archives installed from fetchAcpRegistry", async () => {
    const dir = makeTestDir("poracode-codex-acp-sha-fetch-");
    const settingsPath = join(dir, "settings.json");
    const raw = codexBinaryRegistry("1.0.0") as unknown as {
      agents: [{ distribution: { binary: Record<string, Record<string, unknown>> } }];
    };
    raw.agents[0]!.distribution.binary[nativeTarget]!.sha256 = "0".repeat(64);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) =>
        String(input).endsWith("/registry.json")
          ? new Response(JSON.stringify(raw), { status: 200 })
          : new Response(new Uint8Array([1]), { status: 200 }),
      ),
    );
    try {
      const registry = await fetchAcpRegistry();
      await expect(
        installAcpRegistryAgent({
          agentId: "codex-acp",
          baseDir: dir,
          ...fileSettingsTarget(settingsPath),
          iconsDir: join(dir, "acp-icons"),
          registry,
          adapterKind: "codex",
          installKind: "first-class",
        }),
      ).rejects.toThrow(/SHA-256 mismatch/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("pairs archive SHA-256 digests by agent id after filtering retired registry entries", async () => {
    const dir = makeTestDir("poracode-codex-acp-sha-after-retired-");
    const settingsPath = join(dir, "settings.json");
    const codex = codexBinaryRegistry("1.0.0").agents[0]!;
    const codexArchiveSha256 = createHash("sha256")
      .update(new Uint8Array([1]))
      .digest("hex");
    const raw = {
      version: "1.0.0",
      agents: [
        {
          id: "antigravity-acp",
          name: "Antigravity ACP",
          version: "1.0.0",
          description: "Retired standalone ACP server",
          distribution: {
            binary: {
              [nativeTarget]: {
                archive: "https://example.invalid/antigravity.tar.gz",
                cmd: "./antigravity-acp",
                sha256: "f".repeat(64),
              },
            },
          },
        },
        {
          ...codex,
          distribution: {
            binary: {
              [nativeTarget]: {
                ...codex.distribution.binary![nativeTarget]!,
                // SHA-256 of Uint8Array([1]) — must match codex-acp, not antigravity-acp's "f".repeat(64).
                sha256: codexArchiveSha256,
              },
            },
          },
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) =>
        String(input).endsWith("/registry.json")
          ? new Response(JSON.stringify(raw), { status: 200 })
          : new Response(new Uint8Array([1]), { status: 200 }),
      ),
    );
    try {
      const registry = await fetchAcpRegistry();
      expect(registry.agents.map((agent) => agent.id)).toEqual(["codex-acp"]);
      const installed = await installAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
        iconsDir: join(dir, "acp-icons"),
        registry,
        adapterKind: "codex",
        installKind: "first-class",
      });
      expect(installed).toMatchObject([{ id: "codex-acp", version: "1.0.0" }]);
      const archiveDownload = downloadToFileMock.mock.calls.find(([url]) =>
        String(url).includes("codex-acp"),
      );
      expect(archiveDownload?.[2]).toEqual({ sha256: codexArchiveSha256 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("records a removal opt-out and clears it on the next install", async () => {
    const dir = makeTestDir("poracode-codex-acp-optout-");
    const settingsPath = join(dir, "settings.json");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    );
    try {
      const install = () =>
        installAcpRegistryAgent({
          agentId: "codex-acp",
          baseDir: dir,
          ...fileSettingsTarget(settingsPath),
          iconsDir: join(dir, "acp-icons"),
          registry: codexBinaryRegistry("1.0.0"),
          adapterKind: "codex",
          installKind: "first-class",
        });
      await install();
      await removeAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
      });

      // Auto-install reads this list, so a manual removal has to stick.
      expect(readAcpRegistrySettings(settingsPath).acpRegistryAutoInstallOptOuts).toEqual([
        "codex-acp",
      ]);

      await install();

      expect(readAcpRegistrySettings(settingsPath).acpRegistryAutoInstallOptOuts).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves concurrent settings and honors an opt-out added during auto-install", async () => {
    const dir = makeTestDir("poracode-codex-acp-race-");
    const settingsPath = join(dir, "settings.json");
    const probeGate = Promise.withResolvers<{
      authState: string;
      authMethods: Array<{ id: string; name: string }>;
    }>();
    let finishProbe: (() => void) | undefined;
    probeAcpGenericInstanceMock.mockImplementationOnce(() => {
      finishProbe = () =>
        probeGate.resolve({
          authState: "missing",
          authMethods: [{ id: "login", name: "Login" }],
        });
      return probeGate.promise;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    );
    const install = installAcpRegistryAgent({
      agentId: "codex-acp",
      baseDir: dir,
      ...fileSettingsTarget(settingsPath),
      iconsDir: join(dir, "acp-icons"),
      registry: codexBinaryRegistry("1.0.0"),
      adapterKind: "codex",
      installKind: "first-class",
      respectAutoInstallOptOut: true,
    });
    const installSettled = install.catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(finishProbe).toBeTypeOf("function"));
      writeFileSync(
        settingsPath,
        JSON.stringify({
          collapseTerminalComposer: true,
          acpRegistryAutoInstallOptOuts: ["codex-acp"],
        }),
        "utf8",
      );
      finishProbe?.();

      await expect(install).rejects.toThrow("auto-install was disabled");
      const settings = readAcpRegistrySettings(settingsPath);
      expect(settings.collapseTerminalComposer).toBe(true);
      expect(settings.acpRegistryAutoInstallOptOuts).toEqual(["codex-acp"]);
      expect(settings.acpRegistryInstalledAgents).toEqual({});
      expect(settings.agentInstances).toEqual({});
    } finally {
      try {
        probeGate.resolve({
          authState: "missing",
          authMethods: [{ id: "login", name: "Login" }],
        });
        await installSettled;
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });

  it("drops the retired standalone Antigravity ACP install while keeping first-class settings", async () => {
    const dir = makeTestDir("poracode-antigravity-acp-migration-");
    const settingsPath = join(dir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify({
        acpRegistryInstalledAgents: {
          "antigravity-acp": {
            id: "antigravity-acp",
            name: "Google Antigravity",
            version: "1.0.0",
            installedAt: "2026-08-01T00:00:00.000Z",
            adapterKind: "acp-generic:antigravity-acp",
            installKind: "generic",
          },
        },
        agentInstances: {
          "antigravity-acp": {
            id: "antigravity-acp",
            driver: "acp-generic",
            version: "1.0.0",
            config: { binary: "agy_acp_server.par", authMode: "none" },
          },
          unrelated: {
            id: "unrelated",
            driver: "acp-generic",
            environment: {
              API_KEY: { value: "lc-safe:v1:invalid:payload", sensitive: true },
            },
            config: { binary: "unrelated" },
          },
        },
        providerConfigs: { "acp-generic:antigravity-acp": { model: "gemini" } },
      }),
    );
    // The retired artifact is a re-downloadable cache, never user data: the
    // migration removes it together with the registration records.
    const artifactDir = join(dir, "acp-registry", "antigravity-acp");
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(join(artifactDir, "agy_acp_server.par"), "retired artifact");

    await expect(
      persistAcpRegistrySettingsMigrations(fileSettingsTarget(settingsPath)),
    ).resolves.toBe(true);
    const migrated = readAcpRegistrySettings(settingsPath);
    // The install record and the instance registration are gone — not rewritten
    // to first-class: the built-in `agy acp` server needs neither.
    expect(migrated.acpRegistryInstalledAgents["antigravity-acp"]).toBeUndefined();
    expect(migrated.agentInstances["antigravity-acp"]).toBeUndefined();
    // User settings already rewritten to the first-class `antigravity` kind survive.
    expect(migrated.providerConfigs.antigravity).toMatchObject({
      model: "gemini",
    });
    expect(migrated.providerConfigs["acp-generic:antigravity-acp"]).toBeUndefined();
    expect(migrated.agentInstances.unrelated).toBeDefined();
    expect(existsSync(artifactDir)).toBe(false);
    const raw = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      agentInstances: Record<string, { environment?: Record<string, { value: string }> }>;
      acpRegistryInstalledAgents: Record<string, unknown>;
    };
    expect(raw.agentInstances.unrelated?.environment?.API_KEY?.value).toBe(
      "lc-safe:v1:invalid:payload",
    );
    expect(raw.agentInstances["antigravity-acp"]).toBeUndefined();
    expect(raw.acpRegistryInstalledAgents?.["antigravity-acp"]).toBeUndefined();
    // Idempotent: nothing left to migrate on the second pass.
    await expect(
      persistAcpRegistrySettingsMigrations(fileSettingsTarget(settingsPath)),
    ).resolves.toBe(false);
  });

  it("does not persist a schema-collapsed collection when migrating", async () => {
    const dir = makeTestDir("poracode-antigravity-acp-collapse-");
    const settingsPath = join(dir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify({
        // The provider order is the migration trigger; the malformed instance
        // key ("Bad Id!") makes the whole agentInstances map fail its schema
        // parse. The persist overlay must keep the raw map instead of writing
        // the collapsed default over every instance and its secrets.
        providerOrder: ["claude", "acp-generic:antigravity-acp"],
        agentInstances: {
          "antigravity-acp": {
            id: "antigravity-acp",
            driver: "acp-generic",
            config: { binary: "agy_acp_server.par", authMode: "none" },
          },
          "Bad Id!": {
            id: "Bad Id!",
            driver: "acp-generic",
            config: { binary: "x" },
          },
        },
        acpRegistryInstalledAgents: {
          "antigravity-acp": {
            id: "antigravity-acp",
            name: "Google Antigravity",
            version: "1.0.0",
            installedAt: "2026-08-01T00:00:00.000Z",
            adapterKind: "acp-generic:antigravity-acp",
            installKind: "generic",
          },
        },
      }),
      "utf8",
    );

    await expect(
      persistAcpRegistrySettingsMigrations(fileSettingsTarget(settingsPath)),
    ).resolves.toBe(true);
    const raw = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      agentInstances: Record<string, unknown>;
      providerOrder: string[];
    };
    expect(Object.keys(raw.agentInstances)).toContain("antigravity-acp");
    expect(raw.providerOrder).toEqual(["claude", "antigravity"]);
  });

  it("does not adopt a first-class binary whose ACP initialization probe fails", async () => {
    const dir = makeTestDir("poracode-codex-acp-probe-");
    const settingsPath = join(dir, "settings.json");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    );
    probeAcpGenericInstanceMock.mockResolvedValueOnce(undefined);
    // A refused/failed probe used to fail the install silently — the 24 h soak
    // churn-loop stayed invisible because no log named the failing stage.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        installAcpRegistryAgent({
          agentId: "codex-acp",
          baseDir: dir,
          ...fileSettingsTarget(settingsPath),
          iconsDir: join(dir, "acp-icons"),
          registry: codexBinaryRegistry("1.0.0"),
          adapterKind: "codex",
          installKind: "first-class",
        }),
      ).rejects.toThrow("ACP server did not complete initialization");
      expect(readAcpRegistrySettings(settingsPath).acpRegistryInstalledAgents).toEqual({});
      expect(readAcpRegistrySettings(settingsPath).agentInstances).toEqual({});
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("install probe for codex-acp"));
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("returned no capability result"),
      );
    } finally {
      warnSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("keeps a same-version artifact when the first-class install probe fails", async () => {
    const dir = makeTestDir("poracode-codex-acp-repair-");
    const settingsPath = join(dir, "settings.json");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    );
    try {
      await installAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
        iconsDir: join(dir, "acp-icons"),
        registry: codexBinaryRegistry("1.0.0"),
        adapterKind: "codex",
        installKind: "first-class",
      });

      // A repair reinstall of the exact recorded command must survive a flaky
      // probe — deleting the dir would take out the only working binary while
      // settings keep pointing at it.
      probeAcpGenericInstanceMock.mockResolvedValueOnce(undefined);
      const installed = await installAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
        iconsDir: join(dir, "acp-icons"),
        registry: codexBinaryRegistry("1.0.0"),
        adapterKind: "codex",
        installKind: "first-class",
      });

      expect(installed[0]).toMatchObject({
        version: "1.0.0",
        installKind: "first-class",
      });
      expect(readAcpRegistrySettings(settingsPath).agentInstances["codex-acp"]).toMatchObject({
        enabled: true,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("installs a WSL-targeted artifact into the distro home and records the installation", async () => {
    const dir = makeTestDir("poracode-codex-acp-wsl-");
    const settingsPath = join(dir, "settings.json");
    const distroRoot = makeTestDir("poracode-wsl-home-");
    const originalPlatform = process.platform;
    const originalToWslUncPath = toWslUncPathMock.getMockImplementation();
    if (!originalToWslUncPath) {
      throw new Error("toWslUncPathMock has no implementation to restore");
    }
    Object.defineProperty(process, "platform", {
      value: "win32",
      configurable: true,
    });
    const registry = codexBinaryRegistry("1.0.0");
    registry.agents[0]!.distribution.binary!["linux-x86_64"] = {
      archive: "https://example.com/codex-acp/codex-acp-1.0.0.zip",
      cmd: "./codex-acp",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    );
    resolveWslHomeDirectoryAsyncMock.mockResolvedValueOnce("/home/tester");
    batchWslCommandsAsyncMock.mockResolvedValueOnce([{ ok: true, stdout: "x86_64" }]);
    batchWslCommandsAsyncMock.mockResolvedValueOnce([{ ok: true, stdout: "" }]);
    try {
      toWslUncPathMock.mockImplementation((_distro: unknown, ...rest: unknown[]) =>
        join(distroRoot, rest[0] as string),
      );
      const installed = await installAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
        iconsDir: join(dir, "acp-icons"),
        registry,
        adapterKind: "codex",
        installKind: "first-class",
        target: { kind: "wsl", distro: "Ubuntu" },
      });

      expect(installed[0]).toMatchObject({
        version: "1.0.0",
        installations: {
          wsl: {
            Ubuntu: {
              version: "1.0.0",
              target: "linux-x86_64",
              layoutVersion: 2,
            },
          },
        },
      });
      expect(readAcpRegistrySettings(settingsPath).agentInstances["codex-acp"]).toMatchObject({
        config: {
          environmentCommands: {
            wsl: {
              Ubuntu: {
                binary: "/home/tester/.poracode/acp-registry/codex-acp/1.0.0/bin/codex-acp",
              },
            },
          },
        },
      });
      expect(batchWslCommandsAsyncMock).toHaveBeenCalledWith("Ubuntu", [
        expect.stringContaining("chmod -R 755 '/home/tester/.poracode/acp-registry/"),
      ]);
    } finally {
      toWslUncPathMock.mockImplementation(originalToWslUncPath);
      Object.defineProperty(process, "platform", {
        value: originalPlatform,
        configurable: true,
      });
      vi.unstubAllGlobals();
    }
  });

  it("updates a first-class binary artifact while preserving auth and provider settings", async () => {
    const dir = makeTestDir("poracode-codex-acp-update-");
    const settingsPath = join(dir, "settings.json");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
    );
    try {
      await installAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
        iconsDir: join(dir, "acp-icons"),
        registry: codexBinaryRegistry("1.0.0"),
        adapterKind: "codex",
        installKind: "first-class",
      });
      await setAcpRegistryAgentAuth({
        agentId: "codex-acp",
        environment: { OPENAI_API_KEY: "secret" },
        ...fileSettingsTarget(settingsPath),
      });
      await setAcpGenericAgentAuthAcknowledged(
        fileSettingsTarget(settingsPath),
        "codex-acp",
        undefined,
        true,
      );
      const before = readAcpRegistrySettings(settingsPath);
      writeFileSync(
        settingsPath,
        JSON.stringify({
          ...before,
          providerConfigs: { codex: { model: "gpt-5" } },
        }),
      );

      const installed = await updateAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
        iconsDir: join(dir, "acp-icons"),
        registry: codexBinaryRegistry("1.1.0"),
        adapterKind: "codex",
        installKind: "first-class",
      });

      expect(installed[0]).toMatchObject({
        version: "1.1.0",
        installations: { native: { version: "1.1.0", target: nativeTarget } },
      });
      const settings = readAcpRegistrySettings(settingsPath);
      expect(settings.agentInstances["codex-acp"]).toMatchObject({
        authAcknowledged: { native: true },
        environment: { OPENAI_API_KEY: { value: "secret", sensitive: true } },
        config: { environmentCommands: { native: { version: "1.1.0" } } },
      });
      expect(settings.providerConfigs.codex).toMatchObject({ model: "gpt-5" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects unsupported-platform binary artifacts without recording an install", async () => {
    const dir = makeTestDir("poracode-codex-acp-unsupported-");
    const settingsPath = join(dir, "settings.json");
    const registry = codexBinaryRegistry("1.0.0");
    registry.agents[0]!.distribution.binary = {
      "unsupported-x86_64": {
        archive: "https://example.com/codex-acp/unsupported.zip",
        cmd: "./codex-acp",
      },
    };

    await expect(
      installAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
        iconsDir: join(dir, "acp-icons"),
        registry,
        adapterKind: "codex",
        installKind: "first-class",
      }),
    ).rejects.toThrow(`does not publish a binary for ${nativeTarget}`);
    expect(readAcpRegistrySettings(settingsPath).acpRegistryInstalledAgents).toEqual({});
  });

  it("does not record a first-class install when the registry artifact download fails", async () => {
    const dir = makeTestDir("poracode-codex-acp-download-");
    const settingsPath = join(dir, "settings.json");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("failed", { status: 503 })),
    );
    try {
      await expect(
        installAcpRegistryAgent({
          agentId: "codex-acp",
          baseDir: dir,
          ...fileSettingsTarget(settingsPath),
          iconsDir: join(dir, "acp-icons"),
          registry: codexBinaryRegistry("1.0.0"),
          adapterKind: "codex",
          installKind: "first-class",
        }),
      ).rejects.toThrow("HTTP 503 fetching runtime download.");
      expect(readAcpRegistrySettings(settingsPath).acpRegistryInstalledAgents).toEqual({});
      expect(readAcpRegistrySettings(settingsPath).agentInstances).toEqual({});
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("installs Factory Droid with direct ACP mode", async () => {
    const dir = makeTestDir("poracode-acp-registry-");
    const settingsPath = join(dir, "settings.json");
    const registry: AcpRegistryListResult = {
      version: "1.0.0",
      agents: [
        {
          id: "factory-droid",
          name: "Factory Droid",
          version: "0.170.0",
          description: "Factory Droid",
          distribution: {
            npx: {
              package: "droid@0.170.0",
              args: ["exec", "--output-format", "acp-daemon"],
            },
          },
        },
      ],
    };

    await installAcpRegistryAgent({
      agentId: "factory-droid",
      baseDir: dir,
      ...fileSettingsTarget(settingsPath),
      iconsDir: join(dir, "acp-icons"),
      registry,
    });

    expect(
      readAcpRegistrySettings(settingsPath).agentInstances["factory-droid"]?.config,
    ).toMatchObject({
      args: ["-y", "droid@0.170.0", "exec", "--output-format", "acp"],
    });
  });

  it("installs known ACP wrappers as generic ACP instances", async () => {
    const dir = makeTestDir("poracode-acp-registry-");
    const settingsPath = join(dir, "settings.json");
    const registry: AcpRegistryListResult = {
      version: "1.0.0",
      agents: [
        {
          id: "codex-acp",
          name: "Codex ACP",
          version: "1.0.0",
          description: "Codex via ACP",
          distribution: { npx: { package: "codex-acp@1.0.0" } },
        },
      ],
    };
    const fetchMock = vi
      .fn<
        () => Promise<{
          ok: boolean;
          json: () => Promise<AcpRegistryListResult>;
        }>
      >()
      .mockResolvedValue({
        ok: true,
        json: async () => registry,
      });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const installed = await installAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
        iconsDir: join(dir, "acp-icons"),
      });

      expect(installed).toMatchObject([
        {
          id: "codex-acp",
          adapterKind: "acp-generic:codex-acp",
          installKind: "generic",
        },
      ]);
      const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
        agentInstances: Record<string, { driver?: string; config?: { binary?: string } }>;
      };
      expect(settings.agentInstances["codex-acp"]).toMatchObject({
        driver: "acp-generic",
        version: "1.0.0",
        config: { binary: "npx" },
      });
      expect(probeAcpGenericInstanceMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: "codex-acp", driver: "acp-generic" }),
        undefined,
        {
          timeoutMs: REGISTRY_INSTALL_PROBE_TIMEOUT_MS,
          onFailureDetail: expect.any(Function),
        },
      );
      expect(execFileMock).toHaveBeenCalledOnce();
      const [command, args, options] = execFileMock.mock.calls[0] ?? [];
      const invocation = [String(command), ...(Array.isArray(args) ? args.map(String) : [])].join(
        " ",
      );
      expect(invocation).toContain("npx");
      expect(invocation).toContain("codex-acp@1.0.0");
      expect(invocation).toContain("--help");
      expect(options).toMatchObject({ timeout: 120_000 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.runIf(process.platform === "win32")(
    "passes Windows binary archive paths to PowerShell through the child environment",
    async () => {
      const dir = makeTestDir("poracode acp registry-");
      const settingsPath = join(dir, "settings.json");
      const registry: AcpRegistryListResult = {
        version: "1.0.0",
        agents: [
          {
            id: "binary-agent",
            name: "Binary Agent",
            version: "1.0.0",
            description: "Binary agent via ACP",
            distribution: {
              binary: {
                "windows-x86_64": {
                  archive: "https://example.com/agent.zip",
                  cmd: "agent.exe",
                },
              },
            },
          },
        ],
      };
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
      );
      vi.stubEnv("PSModulePath", "C:\\Program Files\\PowerShell\\7\\Modules");
      try {
        await installAcpRegistryAgent({
          agentId: "binary-agent",
          baseDir: dir,
          ...fileSettingsTarget(settingsPath),
          iconsDir: join(dir, "acp-icons"),
          registry,
        });

        expect(execFileMock).toHaveBeenCalledOnce();
        const [command, args, options] = execFileMock.mock.calls[0] ?? [];
        expect(command).toBe("powershell.exe");
        expect(args).toEqual([
          "-NoLogo",
          "-NoProfile",
          "-Command",
          "$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath $env:PORACODE_ACP_ARCHIVE_PATH -DestinationPath $env:PORACODE_ACP_INSTALL_DIR -Force",
        ]);
        const env = (options as { env: NodeJS.ProcessEnv }).env;
        expect(Object.keys(env).some((name) => name.toUpperCase() === "PSMODULEPATH")).toBe(false);
        expect(options).toMatchObject({
          env: {
            PORACODE_ACP_ARCHIVE_PATH: join(
              dir,
              "acp-registry",
              "binary-agent",
              "1.0.0",
              "agent.zip",
            ),
            PORACODE_ACP_INSTALL_DIR: join(dir, "acp-registry", "binary-agent", "1.0.0", "bin"),
          },
        });
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    },
  );

  it("backfills registry icons into existing generic installs and caches them locally", async () => {
    const dir = makeTestDir("poracode-acp-registry-");
    const settingsPath = join(dir, "settings.json");
    const iconsDir = join(dir, "acp-icons");
    writeFileSync(
      settingsPath,
      JSON.stringify({
        acpRegistryInstalledAgents: {
          "glm-acp-agent": {
            id: "glm-acp-agent",
            name: "GLM Agent",
            version: "1.1.3",
            installedAt: new Date(0).toISOString(),
            adapterKind: "acp-generic:glm-acp-agent",
            installKind: "generic",
          },
        },
        agentInstances: {
          "glm-acp-agent": {
            id: "glm-acp-agent",
            driver: "acp-generic",
            displayName: "GLM Agent",
            enabled: true,
            config: {
              binary: "npx",
              args: ["-y", "glm-acp-agent@1.1.3"],
              authMode: "none",
            },
          },
        },
      }),
      "utf8",
    );
    const registry: AcpRegistryListResult = {
      version: "1.0.0",
      agents: [
        {
          id: "glm-acp-agent",
          name: "GLM Agent",
          version: "1.1.3",
          description: "GLM",
          icon: "https://cdn.agentclientprotocol.com/registry/v1/latest/glm-acp-agent.svg",
          distribution: { npx: { package: "glm-acp-agent@1.1.3" } },
        },
      ],
    };

    const fetchMock = vi.fn<(url: string) => Promise<Response>>(async (url: string) => {
      if (url.endsWith(".svg")) {
        return new Response("<svg/>", {
          status: 200,
          headers: { "content-type": "image/svg+xml" },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(
        backfillAcpRegistryAgentIcons({
          registry,
          ...fileSettingsTarget(settingsPath),
          iconsDir,
        }),
      ).resolves.toBe(true);
      const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
        acpRegistryInstalledAgents: Record<string, { icon?: string; version?: string }>;
        agentInstances: Record<string, { icon?: string; version?: string }>;
      };

      const installedIcon = settings.acpRegistryInstalledAgents["glm-acp-agent"]?.icon;
      const instanceIcon = settings.agentInstances["glm-acp-agent"]?.icon;
      expect(installedIcon).toMatch(/^poracode-local:\/\//);
      expect(installedIcon).toContain("glm-acp-agent.svg");
      expect(instanceIcon).toBe(installedIcon);

      // Calling backfill again with the same registry should be a no-op
      // because the cached entry already resolves to the stored local URL.
      await expect(
        backfillAcpRegistryAgentIcons({
          registry,
          ...fileSettingsTarget(settingsPath),
          iconsDir,
        }),
      ).resolves.toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("localizes remote acp-generic icons at launch without a registry fetch", async () => {
    const dir = makeTestDir("poracode-acp-registry-");
    const settingsPath = join(dir, "settings.json");
    const iconsDir = join(dir, "acp-icons");
    const remoteIcon = "https://cdn.agentclientprotocol.com/registry/v1/latest/glm-acp-agent.svg";
    writeFileSync(
      settingsPath,
      JSON.stringify({
        acpRegistryInstalledAgents: {
          "glm-acp-agent": {
            id: "glm-acp-agent",
            name: "GLM Agent",
            version: "1.1.3",
            icon: remoteIcon,
            installedAt: new Date(0).toISOString(),
            adapterKind: "acp-generic:glm-acp-agent",
            installKind: "generic",
          },
        },
        agentInstances: {
          "glm-acp-agent": {
            id: "glm-acp-agent",
            driver: "acp-generic",
            displayName: "GLM Agent",
            icon: remoteIcon,
            enabled: true,
            config: {
              binary: "npx",
              args: ["-y", "glm-acp-agent@1.1.3"],
              authMode: "none",
            },
          },
        },
      }),
      "utf8",
    );

    const fetchMock = vi.fn<(url: string) => Promise<Response>>(async (url: string) => {
      if (url.endsWith(".svg")) {
        return new Response("<svg/>", {
          status: 200,
          headers: { "content-type": "image/svg+xml" },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(
        cacheLocalAcpRegistryIcons({
          ...fileSettingsTarget(settingsPath),
          iconsDir,
        }),
      ).resolves.toBe(true);
      const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
        acpRegistryInstalledAgents: Record<string, { icon?: string }>;
        agentInstances: Record<string, { icon?: string }>;
      };
      const installedIcon = settings.acpRegistryInstalledAgents["glm-acp-agent"]?.icon;
      const instanceIcon = settings.agentInstances["glm-acp-agent"]?.icon;
      expect(installedIcon).toMatch(/^poracode-local:\/\//);
      expect(installedIcon).toContain("glm-acp-agent.svg");
      expect(instanceIcon).toBe(installedIcon);
      // Only the icon SVG is fetched — never the registry JSON.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(remoteIcon);

      // Second launch: every icon is already local, so it's a no-op with no
      // further network access.
      fetchMock.mockClear();
      await expect(
        cacheLocalAcpRegistryIcons({
          ...fileSettingsTarget(settingsPath),
          iconsDir,
        }),
      ).resolves.toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stores ACP registry auth env vars on the installed generic instance", async () => {
    const dir = makeTestDir("poracode-acp-registry-");
    const settingsPath = join(dir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify({
        acpRegistryInstalledAgents: {
          "glm-acp-agent": {
            id: "glm-acp-agent",
            name: "GLM Agent",
            version: "1.1.3",
            installedAt: new Date(0).toISOString(),
            adapterKind: "acp-generic:glm-acp-agent",
            installKind: "generic",
          },
        },
        agentInstances: {
          "glm-acp-agent": {
            id: "glm-acp-agent",
            driver: "acp-generic",
            displayName: "GLM Agent",
            enabled: true,
            config: {
              binary: "npx",
              args: ["-y", "glm-acp-agent@1.1.3"],
              authMode: "none",
            },
          },
        },
      }),
      "utf8",
    );

    await setAcpRegistryAgentAuth({
      agentId: "glm-acp-agent",
      environment: { Z_AI_API_KEY: "sk-test" },
      ...fileSettingsTarget(settingsPath),
    });
    const raw = readFileSync(settingsPath, "utf8");
    expect(raw).not.toContain("sk-test");
    const settings = JSON.parse(raw) as {
      agentInstances: Record<string, { environment?: Record<string, unknown> }>;
    };
    const environment = settings.agentInstances["glm-acp-agent"]?.environment;
    expect(environment).toBeDefined();
    expect(isEncryptedSecret((environment!.Z_AI_API_KEY as { value: string }).value)).toBe(true);

    expect(
      readAcpRegistrySettings(settingsPath).agentInstances["glm-acp-agent"]?.environment,
    ).toEqual({
      Z_AI_API_KEY: { value: "sk-test", sensitive: true },
    });
  });

  it("keeps registered adapters when one stored secret can no longer be decrypted", () => {
    const dir = makeTestDir("poracode-acp-registry-");
    const settingsPath = join(dir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify({
        agentInstances: {
          "factory-droid": {
            id: "factory-droid",
            driver: "acp-generic",
            enabled: true,
            config: { binary: "npx", args: ["-y", "droid-acp"] },
          },
          "z-ai": {
            id: "z-ai",
            driver: "claude",
            displayName: "z.ai",
            environment: {
              ANTHROPIC_BASE_URL: { value: "https://api.z.ai/api/anthropic" },
              ANTHROPIC_AUTH_TOKEN: {
                value: "lc-safe:v1:invalid:invalid:invalid",
                sensitive: true,
              },
            },
            config: { configDir: "~/.poracode/claude-profiles/z-ai" },
          },
        },
      }),
      "utf8",
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const settings = readAcpRegistrySettings(settingsPath);

    expect(Object.keys(settings.agentInstances)).toEqual(["factory-droid", "z-ai"]);
    expect(settings.agentInstances["factory-droid"]?.driver).toBe("acp-generic");
    expect(settings.agentInstances["z-ai"]?.environment).toEqual({
      ANTHROPIC_BASE_URL: { value: "https://api.z.ai/api/anthropic" },
    });
    expect(warn).toHaveBeenCalledWith(
      "[agents] could not decrypt ANTHROPIC_AUTH_TOKEN for z-ai; omitting the unusable secret",
    );
    warn.mockRestore();
  });

  it("updates an installed ACP agent to a new registry version while preserving credentials", async () => {
    const dir = makeTestDir("poracode-acp-registry-");
    const settingsPath = join(dir, "settings.json");
    const initialRegistry: AcpRegistryListResult = {
      version: "1.0.0",
      agents: [
        {
          id: "codex-acp",
          name: "Codex ACP",
          version: "1.0.0",
          description: "Codex via ACP",
          distribution: { npx: { package: "codex-acp@1.0.0" } },
        },
      ],
    };
    const updatedRegistry: AcpRegistryListResult = {
      version: "1.0.0",
      agents: [
        {
          id: "codex-acp",
          name: "Codex ACP",
          version: "1.1.0",
          description: "Codex via ACP",
          distribution: { npx: { package: "codex-acp@1.1.0" } },
        },
      ],
    };

    const fetchMock = vi.fn<
      () => Promise<{
        ok: boolean;
        json: () => Promise<AcpRegistryListResult>;
      }>
    >();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => initialRegistry,
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => updatedRegistry,
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await installAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
        iconsDir: join(dir, "acp-icons"),
      });
      await setAcpRegistryAgentAuth({
        agentId: "codex-acp",
        environment: { OPENAI_API_KEY: "sk-secret" },
        ...fileSettingsTarget(settingsPath),
      });

      const installed = await updateAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
        iconsDir: join(dir, "acp-icons"),
      });
      expect(installed).toMatchObject([{ id: "codex-acp", version: "1.1.0" }]);

      const settings = readAcpRegistrySettings(settingsPath);
      expect(settings.agentInstances["codex-acp"]?.version).toBe("1.1.0");
      expect(settings.agentInstances["codex-acp"]?.config).toMatchObject({
        binary: "npx",
        args: ["-y", "codex-acp@1.1.0"],
      });
      expect(settings.agentInstances["codex-acp"]?.environment).toEqual({
        OPENAI_API_KEY: { value: "sk-secret", sensitive: true },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects updates for agents that are not installed", async () => {
    const dir = makeTestDir("poracode-acp-registry-");
    const settingsPath = join(dir, "settings.json");
    await expect(
      updateAcpRegistryAgent({
        agentId: "codex-acp",
        baseDir: dir,
        ...fileSettingsTarget(settingsPath),
        iconsDir: join(dir, "acp-icons"),
      }),
    ).rejects.toThrow(/not installed/i);
  });

  it("auto-updates installed agents whose registry version differs", async () => {
    const dir = makeTestDir("poracode-acp-registry-");
    const settingsPath = join(dir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify({
        acpRegistryInstalledAgents: {
          "codex-acp": {
            id: "codex-acp",
            name: "Codex ACP",
            version: "1.0.0",
            installedAt: new Date(0).toISOString(),
            adapterKind: "acp-generic:codex-acp",
            installKind: "generic",
          },
        },
        agentInstances: {
          "codex-acp": {
            id: "codex-acp",
            driver: "acp-generic",
            displayName: "Codex ACP",
            version: "1.0.0",
            enabled: true,
            config: {
              binary: "npx",
              args: ["-y", "codex-acp@1.0.0"],
              authMode: "none",
            },
          },
        },
      }),
      "utf8",
    );

    const registry: AcpRegistryListResult = {
      version: "1.0.0",
      agents: [
        {
          id: "codex-acp",
          name: "Codex ACP",
          version: "1.2.0",
          description: "Codex via ACP",
          distribution: { npx: { package: "codex-acp@1.2.0" } },
        },
      ],
    };

    const result = await autoUpdateAcpRegistryAgents({
      registry,
      wslDistros: [],
      baseDir: dir,
      ...fileSettingsTarget(settingsPath),
      iconsDir: join(dir, "acp-icons"),
    });
    expect(result.updated).toEqual(["codex-acp"]);
    expect(result.changed).toEqual(["codex-acp"]);
    expect(result.failed).toEqual([]);

    const settings = readAcpRegistrySettings(settingsPath);
    expect(settings.acpRegistryInstalledAgents["codex-acp"]?.version).toBe("1.2.0");
    expect(settings.agentInstances["codex-acp"]?.version).toBe("1.2.0");
    expect(settings.agentInstances["codex-acp"]?.config).toMatchObject({
      args: ["-y", "codex-acp@1.2.0"],
    });
  });

  it("leaves first-class aliases for their built-in update route", async () => {
    const dir = makeTestDir("poracode-acp-registry-");
    const settingsPath = join(dir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify({
        acpRegistryInstalledAgents: {
          "codex-acp": {
            id: "codex-acp",
            name: "Codex ACP",
            version: "0.9.0",
            installedAt: new Date(0).toISOString(),
            adapterKind: "codex",
            installKind: "first-class",
          },
        },
        agentInstances: {
          "codex-acp": {
            id: "codex-acp",
            driver: "acp-generic",
            displayName: "Codex ACP",
            version: "0.9.0",
            enabled: true,
            config: { binary: "codex-acp", authMode: "none" },
          },
        },
      }),
      "utf8",
    );

    const result = await autoUpdateAcpRegistryAgents({
      registry: codexBinaryRegistry("1.0.0"),
      wslDistros: [],
      baseDir: dir,
      ...fileSettingsTarget(settingsPath),
      iconsDir: join(dir, "acp-icons"),
      firstClassAgents: { "codex-acp": "codex" },
    });

    expect(result).toEqual({ updated: [], changed: [], failed: [] });
    expect(
      readAcpRegistrySettings(settingsPath).acpRegistryInstalledAgents["codex-acp"],
    ).toMatchObject({ version: "0.9.0", installKind: "first-class" });
  });

  it.each([{ wslDistros: [] }, { wslDistros: ["Ubuntu"] }])(
    "limits automatic updates to active WSL distros: $wslDistros",
    async ({ wslDistros }) => {
      const dir = makeTestDir("poracode-acp-registry-");
      const settingsPath = join(dir, "settings.json");
      writeFileSync(
        settingsPath,
        JSON.stringify({
          acpRegistryInstalledAgents: {
            "binary-agent": {
              id: "binary-agent",
              name: "Binary Agent",
              version: "0.9.0",
              installedAt: new Date(0).toISOString(),
              adapterKind: "acp-generic:binary-agent",
              installKind: "generic",
              installations: {
                native: {
                  version: "0.9.0",
                  target: nativeTarget,
                  installedAt: new Date(0).toISOString(),
                },
                wsl: {
                  Ubuntu: {
                    version: "0.9.0",
                    target: "linux-x86_64",
                    installedAt: new Date(0).toISOString(),
                  },
                },
              },
            },
          },
          agentInstances: {
            "binary-agent": {
              id: "binary-agent",
              driver: "acp-generic",
              displayName: "Binary Agent",
              version: "0.9.0",
              enabled: true,
              config: { binary: "binary-agent", authMode: "none" },
            },
          },
        }),
        "utf8",
      );
      const registry: AcpRegistryListResult = {
        version: "1.0.0",
        agents: [
          {
            id: "binary-agent",
            name: "Binary Agent",
            version: "1.0.0",
            description: "Binary agent via ACP",
            distribution: {
              binary: {
                [nativeTarget]: {
                  archive: "https://example.com/binary-agent.zip",
                  cmd: process.platform === "win32" ? "binary-agent.exe" : "binary-agent",
                },
              },
            },
          },
        ],
      };
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
      );
      try {
        const result = await autoUpdateAcpRegistryAgents({
          registry,
          wslDistros,
          baseDir: dir,
          ...fileSettingsTarget(settingsPath),
          iconsDir: join(dir, "acp-icons"),
        });

        expect(result.updated).toEqual(wslDistros.length === 0 ? ["binary-agent"] : []);
        expect(result.changed).toEqual(["binary-agent"]);
        const failure = expect.objectContaining({
          id: "binary-agent",
          error: expect.any(String),
        });
        expect(result.failed).toEqual(wslDistros.length === 0 ? [] : [failure]);
        expect(
          batchWslCommandsAsyncMock.mock.calls.every(([distro]) =>
            wslDistros.includes(String(distro)),
          ),
        ).toBe(true);
        expect(
          readAcpRegistrySettings(settingsPath).acpRegistryInstalledAgents["binary-agent"]
            ?.installations,
        ).toMatchObject({
          native: { version: "1.0.0" },
          wsl: { Ubuntu: { version: "0.9.0" } },
        });
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("auto-update skips installs that are already current", async () => {
    const dir = makeTestDir("poracode-acp-registry-");
    const settingsPath = join(dir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify({
        acpRegistryInstalledAgents: {
          "codex-acp": {
            id: "codex-acp",
            name: "Codex ACP",
            version: "1.0.0",
            installedAt: new Date(0).toISOString(),
            adapterKind: "acp-generic:codex-acp",
            installKind: "generic",
          },
        },
        agentInstances: {
          "codex-acp": {
            id: "codex-acp",
            driver: "acp-generic",
            displayName: "Codex ACP",
            version: "1.0.0",
            enabled: true,
            config: {
              binary: "npx",
              args: ["-y", "codex-acp@1.0.0"],
              authMode: "none",
            },
          },
        },
      }),
      "utf8",
    );

    const registry: AcpRegistryListResult = {
      version: "1.0.0",
      agents: [
        {
          id: "codex-acp",
          name: "Codex ACP",
          version: "1.0.0",
          description: "Codex via ACP",
          distribution: { npx: { package: "codex-acp@1.0.0" } },
        },
      ],
    };

    const result = await autoUpdateAcpRegistryAgents({
      registry,
      wslDistros: [],
      baseDir: dir,
      ...fileSettingsTarget(settingsPath),
      iconsDir: join(dir, "acp-icons"),
    });
    expect(result.updated).toEqual([]);
    expect(result.failed).toEqual([]);
  });

  it("repairs an already-current Factory Droid daemon command", async () => {
    const dir = makeTestDir("poracode-acp-registry-");
    const settingsPath = join(dir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify({
        acpRegistryInstalledAgents: {
          "factory-droid": {
            id: "factory-droid",
            name: "Factory Droid",
            version: "0.170.0",
            installedAt: new Date(0).toISOString(),
            adapterKind: "acp-generic:factory-droid",
            installKind: "generic",
          },
        },
        agentInstances: {
          "factory-droid": {
            id: "factory-droid",
            driver: "acp-generic",
            displayName: "Factory Droid",
            version: "0.170.0",
            enabled: true,
            config: {
              binary: "npx",
              args: ["-y", "droid@0.170.0", "exec", "--output-format", "acp-daemon"],
              authMode: "none",
            },
          },
        },
      }),
      "utf8",
    );
    const registry: AcpRegistryListResult = {
      version: "1.0.0",
      agents: [
        {
          id: "factory-droid",
          name: "Factory Droid",
          version: "0.170.0",
          description: "Factory Droid",
          distribution: {
            npx: {
              package: "droid@0.170.0",
              args: ["exec", "--output-format", "acp-daemon"],
            },
          },
        },
      ],
    };

    const result = await autoUpdateAcpRegistryAgents({
      registry,
      wslDistros: [],
      baseDir: dir,
      ...fileSettingsTarget(settingsPath),
      iconsDir: join(dir, "acp-icons"),
    });

    expect(result.updated).toEqual(["factory-droid"]);
    expect(
      readAcpRegistrySettings(settingsPath).agentInstances["factory-droid"]?.config,
    ).toMatchObject({
      args: ["-y", "droid@0.170.0", "exec", "--output-format", "acp"],
    });
  });
});

describe("ACP registry install layout repair", () => {
  const wslBinary = "/home/tester/.poracode/acp-registry/codex-acp/1.0.0/bin/codex-acp";

  function writeLegacyLayoutSettings(dir: string, layoutVersion?: number): string {
    const settingsPath = join(dir, "settings.json");
    const installation = {
      version: "1.0.0",
      target: "linux-x86_64",
      installedAt: "2026-08-30T16:38:49.661Z",
      ...(layoutVersion !== undefined ? { layoutVersion } : {}),
    };
    writeFileSync(
      settingsPath,
      JSON.stringify({
        agentInstances: {
          "codex-acp": {
            id: "codex-acp",
            driver: "acp-generic",
            displayName: "Codex ACP",
            enabled: true,
            config: {
              binary: wslBinary,
              args: [],
              cwd: "project",
              authMode: "none",
              environmentCommands: {
                native: {
                  binary: "C:\\acp\\codex-acp.exe",
                  args: [],
                  version: "1.0.0",
                },
                wsl: {
                  Ubuntu: { binary: wslBinary, args: [], version: "1.0.0" },
                },
              },
            },
          },
        },
        acpRegistryInstalledAgents: {
          "codex-acp": {
            id: "codex-acp",
            name: "Codex ACP",
            version: "1.0.0",
            installedAt: "2026-08-30T16:38:53.661Z",
            adapterKind: "codex",
            installKind: "first-class",
            installations: {
              native: { ...installation, target: "windows-x86_64" },
              wsl: { Ubuntu: installation },
            },
          },
        },
      }),
    );
    return settingsPath;
  }

  beforeEach(() => {
    batchWslCommandsAsyncMock.mockClear();
  });

  it("preserves a legacy WSL layout until that distro is requested", async () => {
    const dir = makeTestDir("poracode-acp-layout-");
    const settingsPath = writeLegacyLayoutSettings(dir);

    await expect(
      repairAcpRegistryInstallLayouts({
        ...fileSettingsTarget(settingsPath),
        wslDistros: [],
      }),
    ).resolves.toBe(true);
    await expect(
      repairAcpRegistryInstallLayouts({
        ...fileSettingsTarget(settingsPath),
        wslDistros: ["Debian"],
      }),
    ).resolves.toBe(false);
    expect(batchWslCommandsAsyncMock).not.toHaveBeenCalled();
    expect(
      readAcpRegistrySettings(settingsPath).acpRegistryInstalledAgents["codex-acp"]?.installations
        ?.wsl?.Ubuntu?.layoutVersion,
    ).toBeUndefined();

    batchWslCommandsAsyncMock.mockResolvedValueOnce([{ ok: true, stdout: "" }]);
    await expect(
      repairAcpRegistryInstallLayouts({
        ...fileSettingsTarget(settingsPath),
        wslDistros: ["Ubuntu"],
      }),
    ).resolves.toBe(true);
    expect(batchWslCommandsAsyncMock).toHaveBeenCalledExactlyOnceWith("Ubuntu", [
      "chmod -R 755 '/home/tester/.poracode/acp-registry/codex-acp/1.0.0/bin'",
    ]);
    expect(
      readAcpRegistrySettings(settingsPath).acpRegistryInstalledAgents["codex-acp"]?.installations
        ?.wsl?.Ubuntu?.layoutVersion,
    ).toBe(2);
  });

  it("marks a pre-layout WSL install executable once and stamps both environments", async () => {
    const dir = makeTestDir("poracode-acp-layout-");
    const settingsPath = writeLegacyLayoutSettings(dir);
    batchWslCommandsAsyncMock.mockResolvedValueOnce([{ ok: true, stdout: "" }]);

    await expect(
      repairAcpRegistryInstallLayouts({
        ...fileSettingsTarget(settingsPath),
        wslDistros: ["Ubuntu"],
      }),
    ).resolves.toBe(true);

    expect(batchWslCommandsAsyncMock).toHaveBeenCalledExactlyOnceWith("Ubuntu", [
      "chmod -R 755 '/home/tester/.poracode/acp-registry/codex-acp/1.0.0/bin'",
    ]);
    const record = readAcpRegistrySettings(settingsPath).acpRegistryInstalledAgents["codex-acp"];
    expect(record?.installations).toEqual({
      native: {
        version: "1.0.0",
        target: "windows-x86_64",
        installedAt: "2026-08-30T16:38:49.661Z",
        layoutVersion: 2,
      },
      wsl: {
        Ubuntu: {
          version: "1.0.0",
          target: "linux-x86_64",
          installedAt: "2026-08-30T16:38:49.661Z",
          layoutVersion: 2,
        },
      },
    });

    // Stamped records never touch the distro again.
    await expect(
      repairAcpRegistryInstallLayouts({
        ...fileSettingsTarget(settingsPath),
        wslDistros: ["Ubuntu"],
      }),
    ).resolves.toBe(false);
    expect(batchWslCommandsAsyncMock).toHaveBeenCalledTimes(1);
  });

  it("leaves a WSL install unstamped when the repair command fails so the next launch retries", async () => {
    const dir = makeTestDir("poracode-acp-layout-");
    const settingsPath = writeLegacyLayoutSettings(dir);
    batchWslCommandsAsyncMock.mockResolvedValueOnce([{ ok: false, stdout: "" }]);

    await expect(
      repairAcpRegistryInstallLayouts({
        ...fileSettingsTarget(settingsPath),
        wslDistros: ["Ubuntu"],
      }),
    ).resolves.toBe(true);

    const record = readAcpRegistrySettings(settingsPath).acpRegistryInstalledAgents["codex-acp"];
    expect(record?.installations?.native?.layoutVersion).toBe(2);
    expect(record?.installations?.wsl?.Ubuntu?.layoutVersion).toBeUndefined();

    batchWslCommandsAsyncMock.mockResolvedValueOnce([{ ok: true, stdout: "" }]);
    await expect(
      repairAcpRegistryInstallLayouts({
        ...fileSettingsTarget(settingsPath),
        wslDistros: ["Ubuntu"],
      }),
    ).resolves.toBe(true);
    expect(
      readAcpRegistrySettings(settingsPath).acpRegistryInstalledAgents["codex-acp"]?.installations
        ?.wsl?.Ubuntu?.layoutVersion,
    ).toBe(2);
  });

  it("is a no-op for installs already on the current layout", async () => {
    const dir = makeTestDir("poracode-acp-layout-");
    const settingsPath = writeLegacyLayoutSettings(dir, 2);
    const before = readFileSync(settingsPath, "utf8");

    await expect(
      repairAcpRegistryInstallLayouts({
        ...fileSettingsTarget(settingsPath),
        wslDistros: ["Ubuntu"],
      }),
    ).resolves.toBe(false);

    expect(batchWslCommandsAsyncMock).not.toHaveBeenCalled();
    expect(readFileSync(settingsPath, "utf8")).toBe(before);
  });
});
