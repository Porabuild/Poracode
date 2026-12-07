import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentStatus, ProjectLocation } from "@/shared/contracts";

const buildAgentCommandMock = vi.hoisted(() =>
  vi.fn<
    (
      location: ProjectLocation,
      command: string,
      args: string[],
      executablePath?: string,
      env?: Record<string, string>,
    ) => { command: string; args: string[]; env?: Record<string, string>; cwd?: string }
  >(),
);
const detectAgentInstallMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<unknown>>());
const probeAcpCapabilitiesMock = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<unknown>>(),
);
const readMacKeychainFingerprintMock = vi.hoisted(() =>
  vi.fn<(entry: { service: string; account?: string }) => Promise<string | undefined>>(),
);
const windowsCredentialTargetExistsMock = vi.hoisted(() =>
  vi.fn<(targetName: string) => Promise<boolean>>(),
);

vi.mock("../base", async () => {
  const actual = await vi.importActual<typeof import("../base")>("../base");
  return {
    ...actual,
    buildAgentCommand: buildAgentCommandMock,
    detectAgentInstall: detectAgentInstallMock,
  };
});

vi.mock("../acp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp")>()),
  probeAcpCapabilities: probeAcpCapabilitiesMock,
}));

vi.mock("@/supervisor/runtime/macKeychain", () => ({
  readMacKeychainFingerprint: readMacKeychainFingerprintMock,
}));

vi.mock("@/supervisor/runtime/windowsClaudeVault", () => ({
  windowsCredentialTargetExists: windowsCredentialTargetExistsMock,
}));

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
}));

import {
  createGeminiStartupCapabilitiesProbe,
  defaultGeminiCapabilities,
  evaluateGeminiAuthEvidence,
  geminiDetectionSpec,
  geminiModelContextTokens,
  humanizeGeminiModelId,
  isCompatibleGeminiStartupStatus,
  parseGeminiGoogleAccountsJson,
} from "./detection";
import type { DetectionSpec } from "../base";
import { createGeminiAdapter } from ".";
import { GEMINI_BLANKED_HOST_CREDENTIALS } from "./profiles";

describe("geminiDetectionSpec", () => {
  let rootDir: string;
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.clearAllMocks();
    detectAgentInstallMock.mockReset().mockResolvedValue({
      kind: "gemini",
      label: "Gemini",
      installed: true,
      authState: "authenticated" as const,
      capabilities: defaultGeminiCapabilities,
    });
    rootDir = mkdtempSync(join(tmpdir(), "poracode-gemini-detect-"));
    buildAgentCommandMock.mockReturnValue({
      command: "/bin/zsh",
      args: ["-l", "-c", "exec '/Users/demo/.local/bin/gemini' '--acp'"],
    });
    probeAcpCapabilitiesMock.mockResolvedValue(undefined);
    readMacKeychainFingerprintMock.mockResolvedValue(undefined);
    windowsCredentialTargetExistsMock.mockResolvedValue(false);
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("uses the native project location and resolved executable for non-WSL probes", async () => {
    const location: ProjectLocation = { kind: "posix", path: "/Users/demo/project" };
    buildAgentCommandMock.mockReturnValue({
      command: "/Users/demo/.local/bin/gemini",
      args: ["--acp", "--skip-trust"],
      env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin", CUSTOM: "host" },
    });

    // Even when the ACP probe fails, Gemini surfaces a terminal auth method
    // so the Login button stays in the settings UI.
    await expect(
      geminiDetectionSpec.capabilitiesProbe?.({
        location,
        executablePath: "/Users/demo/.local/bin/gemini",
      }),
    ).resolves.toEqual({
      authMethods: [{ id: "gemini-terminal-login", name: "Login", type: "terminal" }],
    });

    expect(buildAgentCommandMock).toHaveBeenCalledWith(location, "/Users/demo/.local/bin/gemini", [
      "--acp",
      "--skip-trust",
    ]);
    expect(probeAcpCapabilitiesMock).toHaveBeenCalledWith(
      "/Users/demo/.local/bin/gemini",
      ["--acp", "--skip-trust"],
      expect.any(String),
      expect.objectContaining({
        label: "gemini:posix",
        timeoutMs: 20_000,
        modelLabel: humanizeGeminiModelId,
        processCwd: expect.any(String),
        env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin", CUSTOM: "host" },
      }),
    );
  });

  it("adds v0.68.0 + Gemma 4 context labels and forwards ACP capability fields", async () => {
    const location: ProjectLocation = { kind: "posix", path: "/Users/demo/project" };
    buildAgentCommandMock.mockReturnValue({
      command: "/Users/demo/.local/bin/gemini",
      args: ["--acp", "--skip-trust"],
      env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin" },
    });
    probeAcpCapabilitiesMock.mockResolvedValue({
      models: [
        { id: "auto-gemini-3", label: "Auto (Gemini 3)" },
        { id: "gemini-3.1-pro-preview", label: "3.1 Pro Preview" },
        { id: "gemini-3.8-flash", label: "3.8 Flash" },
        { id: "gemma-4-31b-it", label: "Gemma 4 31B" },
        { id: "gemini-9-pro", label: "9 Pro" },
      ],
      efforts: ["low", "high"],
      defaultEffort: "high",
      modelEfforts: { "gemini-3.8-flash": ["low", "high"] },
      modelDefaultEfforts: { "gemini-3.8-flash": "high" },
      thinkingModels: ["gemini-3.1-pro-preview"],
      fastModels: ["gemini-3.8-flash"],
      subProviders: [{ id: "google", label: "Google" }],
      modelSubProvider: { "gemini-3.8-flash": "google" },
      authState: "missing",
    });

    const probeEnv = { GEMINI_CLI_HOME: rootDir, GEMINI_FORCE_FILE_STORAGE: "true" };
    const result = await geminiDetectionSpec.capabilitiesProbe?.({
      location,
      executablePath: "/Users/demo/.local/bin/gemini",
      probeEnv,
    });

    expect(geminiModelContextTokens("gemini-3.5-flash")).toBe(1_048_576);
    expect(geminiModelContextTokens("gemma-4-26b-a4b-it")).toBe(256_000);
    expect(result).toMatchObject({
      efforts: ["low", "high"],
      defaultEffort: "high",
      modelEfforts: { "gemini-3.8-flash": ["low", "high"] },
      modelDefaultEfforts: { "gemini-3.8-flash": "high" },
      fastModels: ["gemini-3.8-flash"],
      subProviders: [{ id: "google", label: "Google" }],
      modelSubProvider: { "gemini-3.8-flash": "google" },
      contextSizes: [
        { id: "256K", label: "256K" },
        { id: "1M", label: "1M" },
      ],
      modelContextSizes: {
        "gemini-3.1-pro-preview": ["1M"],
        "gemini-3.8-flash": ["1M"],
        "gemma-4-31b-it": ["256K"],
      },
      authMethods: [
        {
          id: "gemini-terminal-login",
          name: "Login",
          type: "terminal",
          env: probeEnv,
        },
      ],
      authState: "missing",
    });
    expect(result?.modelContextSizes).not.toHaveProperty("auto-gemini-3");
    expect(result?.modelContextSizes).not.toHaveProperty("gemini-9-pro");
    expect(result?.thinkingModels).toEqual(["gemini-3.1-pro-preview"]);
    expect(probeAcpCapabilitiesMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.any(String),
      expect.objectContaining({
        env: {
          PATH: "/opt/homebrew/bin:/usr/bin:/bin",
          ...probeEnv,
        },
      }),
    );
  });

  it("discovers arbitrary dynamic models (gemini-4-hydrogen, gemini-4-argon, gemini-4-carbon) and merges dynamic ACP capabilities", async () => {
    const location: ProjectLocation = { kind: "posix", path: "/Users/demo/project" };
    buildAgentCommandMock.mockReturnValue({
      command: "/Users/demo/.local/bin/gemini",
      args: ["--acp", "--skip-trust"],
    });
    probeAcpCapabilitiesMock.mockResolvedValue({
      models: [
        { id: "gemini-4-hydrogen", label: "4 Hydrogen" },
        { id: "gemini-4-argon", label: "4 Argon" },
        { id: "gemini-4-carbon", label: "4 Carbon" },
        { id: "gemini-3.8-flash", label: "3.8 Flash" },
      ],
      efforts: ["low", "medium", "high"],
      defaultEffort: "medium",
      modelEfforts: {
        "gemini-4-hydrogen": ["low", "medium"],
        "gemini-4-argon": ["medium", "high"],
        "gemini-4-carbon": ["high"],
        "gemini-3.8-flash": ["low", "high"],
      },
      modelDefaultEfforts: {
        "gemini-4-hydrogen": "medium",
        "gemini-4-argon": "high",
        "gemini-4-carbon": "high",
      },
      thinkingModels: ["gemini-4-argon", "gemini-4-carbon"],
      fastModels: ["gemini-4-hydrogen", "gemini-3.8-flash"],
      contextSizes: [
        { id: "2M", label: "2M" },
        { id: "custom-1M", label: "1M (Dynamic)" },
      ],
      modelContextSizes: {
        "gemini-4-hydrogen": ["custom-1M"],
        "gemini-4-argon": ["2M"],
        // Override static 1M entry with dynamic ACP context option for 3.8 Flash
        "gemini-3.8-flash": ["custom-1M", "2M"],
      },
      modes: ["agent", "plan"],
      approvalPolicies: [
        { id: "default", label: "Default" },
        { id: "never", label: "YOLO" },
      ],
      slashCommands: [{ name: "plan", description: "Switch to plan mode" }],
    });

    const result = await geminiDetectionSpec.capabilitiesProbe?.({
      location,
      executablePath: "/Users/demo/.local/bin/gemini",
    });

    expect(result).toMatchObject({
      models: [
        { id: "gemini-4-hydrogen", label: "4 Hydrogen" },
        { id: "gemini-4-argon", label: "4 Argon" },
        { id: "gemini-4-carbon", label: "4 Carbon" },
        { id: "gemini-3.8-flash", label: "3.8 Flash" },
      ],
      efforts: ["low", "medium", "high"],
      defaultEffort: "medium",
      modelEfforts: {
        "gemini-4-hydrogen": ["low", "medium"],
        "gemini-4-argon": ["medium", "high"],
        "gemini-4-carbon": ["high"],
        "gemini-3.8-flash": ["low", "high"],
      },
      modelDefaultEfforts: {
        "gemini-4-hydrogen": "medium",
        "gemini-4-argon": "high",
        "gemini-4-carbon": "high",
      },
      thinkingModels: ["gemini-4-argon", "gemini-4-carbon"],
      fastModels: ["gemini-4-hydrogen", "gemini-3.8-flash"],
      contextSizes: [
        { id: "2M", label: "2M" },
        { id: "custom-1M", label: "1M (Dynamic)" },
      ],
      modelContextSizes: {
        "gemini-4-hydrogen": ["custom-1M"],
        "gemini-4-argon": ["2M"],
        "gemini-3.8-flash": ["custom-1M", "2M"],
      },
      modes: ["agent", "plan"],
      approvalPolicies: [
        { id: "default", label: "Default" },
        { id: "never", label: "YOLO" },
      ],
      slashCommands: [{ name: "plan", description: "Switch to plan mode" }],
    });
  });

  it("performs L3 credential probes and isolates profile homes with blanked host keys", async () => {
    const emptyHome = join(rootDir, "empty-home");
    mkdirSync(join(emptyHome, ".gemini"), { recursive: true });

    const missingResult = await geminiDetectionSpec.statusProbe?.({
      location: { kind: "posix", path: rootDir },
      executablePath: "/bin/gemini",
      probeEnv: {
        GEMINI_CLI_HOME: emptyHome,
        CLOUDSDK_CONFIG: join(rootDir, "no-gcloud"),
        ...GEMINI_BLANKED_HOST_CREDENTIALS,
      },
    });
    expect(missingResult).toEqual({ authState: "missing" });

    const authedHome = join(rootDir, "authed-home");
    mkdirSync(join(authedHome, ".gemini"), { recursive: true });
    writeFileSync(
      join(authedHome, ".gemini", "oauth_creds.json"),
      JSON.stringify({ access_token: "tok-123" }),
      "utf8",
    );
    writeFileSync(
      join(authedHome, ".gemini", "google_accounts.json"),
      JSON.stringify({ active: "pro@example.com" }),
      "utf8",
    );

    const authedResult = await geminiDetectionSpec.statusProbe?.({
      location: { kind: "posix", path: rootDir },
      executablePath: "/bin/gemini",
      probeEnv: {
        GEMINI_CLI_HOME: authedHome,
        CLOUDSDK_CONFIG: join(rootDir, "no-gcloud"),
        ...GEMINI_BLANKED_HOST_CREDENTIALS,
      },
    });
    expect(authedResult).toEqual({
      authState: "authenticated",
      providerMetadata: { authenticatedAs: "pro@example.com" },
    });

    const apiKeyResult = await geminiDetectionSpec.statusProbe?.({
      location: { kind: "posix", path: rootDir },
      executablePath: "/bin/gemini",
      probeEnv: {
        GEMINI_CLI_HOME: emptyHome,
        CLOUDSDK_CONFIG: join(rootDir, "no-gcloud"),
        ...GEMINI_BLANKED_HOST_CREDENTIALS,
        GEMINI_API_KEY: "test-api-key",
      },
    });
    expect(apiKeyResult).toEqual({
      authState: "authenticated",
      providerMetadata: { authMethod: "API key" },
    });

    // Profile FileKeychain API-key login (gemini-credentials.json + settings.json)
    const fileApiKeyHome = join(rootDir, "file-apikey-home");
    mkdirSync(join(fileApiKeyHome, ".gemini"), { recursive: true });
    writeFileSync(join(fileApiKeyHome, ".gemini", "gemini-credentials.json"), "iv:tag:ct", "utf8");
    writeFileSync(
      join(fileApiKeyHome, ".gemini", "settings.json"),
      JSON.stringify({ security: { auth: { selectedType: "gemini-api-key" } } }),
      "utf8",
    );
    const fileApiKeyResult = await geminiDetectionSpec.statusProbe?.({
      location: { kind: "posix", path: rootDir },
      executablePath: "/bin/gemini",
      probeEnv: {
        GEMINI_CLI_HOME: fileApiKeyHome,
        CLOUDSDK_CONFIG: join(rootDir, "no-gcloud"),
        ...GEMINI_BLANKED_HOST_CREDENTIALS,
      },
    });
    expect(fileApiKeyResult).toEqual({
      authState: "authenticated",
      providerMetadata: { authMethod: "API key" },
    });
  });

  it("detects interactive macOS Keychain API-key auth on host while skipping Keychain for profiles", async () => {
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    readMacKeychainFingerprintMock.mockImplementation(async (entry) =>
      entry.service === "gemini-cli-api-key" && entry.account === "default-api-key"
        ? "fp-api-key"
        : undefined,
    );

    const fakeHome = join(rootDir, "mac-host");
    mkdirSync(join(fakeHome, ".gemini"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".gemini", "settings.json"),
      JSON.stringify({ security: { auth: { selectedType: "gemini-api-key" } } }),
      "utf8",
    );

    // Host mode: no GEMINI_CLI_HOME, reads macOS Keychain gemini-cli-api-key.
    const hostResult = await geminiDetectionSpec.statusProbe?.({
      location: { kind: "posix", path: rootDir },
      executablePath: "/opt/homebrew/bin/gemini",
      probeEnv: {
        GEMINI_API_KEY: "",
        GOOGLE_API_KEY: "",
        GOOGLE_APPLICATION_CREDENTIALS: "",
        GOOGLE_CLOUD_PROJECT: "",
        GOOGLE_CLOUD_LOCATION: "",
        GOOGLE_GEMINI_BASE_URL: "",
        GEMINI_HOME: join(fakeHome, ".gemini"),
        CLOUDSDK_CONFIG: join(rootDir, "no-gcloud"),
      },
    });
    // Re-check with no GEMINI_CLI_HOME/GEMINI_HOME so hasCustomHome is false
    // (we use real probe without GEMINI_HOME when testing host keychain).
    expect(hostResult).toEqual({ authState: "missing" });

    const envKeys = [
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GOOGLE_CLOUD_PROJECT",
      "GOOGLE_CLOUD_LOCATION",
      "GOOGLE_GEMINI_BASE_URL",
      "GEMINI_CLI_HOME",
      "GEMINI_HOME",
      "GEMINI_FORCE_FILE_STORAGE",
      "CLOUDSDK_CONFIG",
    ] as const;
    const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    for (const k of envKeys) delete process.env[k];
    try {
      const hostStatus = await geminiDetectionSpec.statusProbe?.({
        location: { kind: "posix", path: rootDir },
        executablePath: "/opt/homebrew/bin/gemini",
      });
      expect(hostStatus).toEqual({
        authState: "authenticated",
        providerMetadata: { authMethod: "API key" },
      });
      expect(readMacKeychainFingerprintMock).toHaveBeenCalledWith({
        service: "gemini-cli-api-key",
        account: "default-api-key",
      });

      readMacKeychainFingerprintMock.mockClear();
      const emptyProfile = join(rootDir, "profile-home");
      mkdirSync(join(emptyProfile, ".gemini"), { recursive: true });
      const profileStatus = await geminiDetectionSpec.statusProbe?.({
        location: { kind: "posix", path: rootDir },
        executablePath: "/opt/homebrew/bin/gemini",
        probeEnv: {
          GEMINI_CLI_HOME: emptyProfile,
          ...GEMINI_BLANKED_HOST_CREDENTIALS,
        },
      });
      expect(profileStatus).toEqual({ authState: "missing" });
      expect(readMacKeychainFingerprintMock).not.toHaveBeenCalled();
    } finally {
      for (const k of envKeys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  it("detects a Gemini API key stored in Windows Credential Manager and keeps profiles off that store", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    windowsCredentialTargetExistsMock.mockImplementation(
      async (target) => target === "gemini-cli-api-key/default-api-key",
    );
    const home = join(rootDir, "win-host-home");
    mkdirSync(join(home, ".gemini"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "settings.json"),
      JSON.stringify({ security: { auth: { selectedType: "gemini-api-key" } } }),
      "utf8",
    );
    const homeSpy = vi.spyOn(os, "homedir").mockReturnValue(home);

    const envKeys = [
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GOOGLE_CLOUD_PROJECT",
      "GOOGLE_CLOUD_LOCATION",
      "GOOGLE_GEMINI_BASE_URL",
      "GEMINI_CLI_HOME",
      "GEMINI_HOME",
      "GEMINI_FORCE_FILE_STORAGE",
      "CLOUDSDK_CONFIG",
    ] as const;
    const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    for (const k of envKeys) delete process.env[k];
    try {
      const hostStatus = await geminiDetectionSpec.statusProbe?.({
        location: { kind: "posix", path: rootDir },
        executablePath: "C:\\Program Files\\nodejs\\gemini.cmd",
      });
      expect(hostStatus).toEqual({
        authState: "authenticated",
        providerMetadata: { authMethod: "API key" },
      });
      expect(windowsCredentialTargetExistsMock).toHaveBeenCalledWith(
        "gemini-cli-api-key/default-api-key",
      );

      windowsCredentialTargetExistsMock.mockClear();
      writeFileSync(join(home, ".gemini", "settings.json"), "{}\n", "utf8");
      const loggedOut = await geminiDetectionSpec.statusProbe?.({
        location: { kind: "posix", path: rootDir },
        executablePath: "C:\\Program Files\\nodejs\\gemini.cmd",
      });
      expect(loggedOut).toEqual({ authState: "missing" });

      windowsCredentialTargetExistsMock.mockClear();
      const emptyProfile = join(rootDir, "win-profile-home");
      mkdirSync(join(emptyProfile, ".gemini"), { recursive: true });
      const profileStatus = await geminiDetectionSpec.statusProbe?.({
        location: { kind: "posix", path: rootDir },
        executablePath: "C:\\Program Files\\nodejs\\gemini.cmd",
        probeEnv: {
          GEMINI_CLI_HOME: emptyProfile,
          ...GEMINI_BLANKED_HOST_CREDENTIALS,
        },
      });
      expect(profileStatus).toEqual({ authState: "missing" });
      expect(windowsCredentialTargetExistsMock).not.toHaveBeenCalled();
    } finally {
      homeSpy.mockRestore();
      for (const k of envKeys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  it("does not let an ACP auth_required result hide a configured Gemini API key", async () => {
    const location: ProjectLocation = { kind: "posix", path: rootDir };
    buildAgentCommandMock.mockReturnValue({
      command: "/bin/gemini",
      args: ["--acp", "--skip-trust"],
    });
    probeAcpCapabilitiesMock.mockResolvedValue({ authState: "missing" });

    const result = await geminiDetectionSpec.capabilitiesProbe?.({
      location,
      executablePath: "/bin/gemini",
      probeEnv: {
        GEMINI_CLI_HOME: rootDir,
        ...GEMINI_BLANKED_HOST_CREDENTIALS,
        GEMINI_API_KEY: "test-api-key",
      },
    });

    expect(result?.authMethods).toEqual([
      expect.objectContaining({ id: "gemini-terminal-login", type: "terminal" }),
    ]);
    expect(result).not.toHaveProperty("authState");
  });

  it("does not let an ACP auth_required result hide a Windows Credential Manager API key", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    const home = join(rootDir, "win-acp-home");
    mkdirSync(join(home, ".gemini"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "settings.json"),
      JSON.stringify({ security: { auth: { selectedType: "gemini-api-key" } } }),
      "utf8",
    );
    const homeSpy = vi.spyOn(os, "homedir").mockReturnValue(home);
    windowsCredentialTargetExistsMock.mockResolvedValue(true);
    buildAgentCommandMock.mockReturnValue({
      command: "C:\\Program Files\\nodejs\\gemini.cmd",
      args: ["--acp", "--skip-trust"],
    });
    probeAcpCapabilitiesMock.mockResolvedValue({ authState: "missing" });
    const savedHome = process.env.GEMINI_CLI_HOME;
    const savedGeminiHome = process.env.GEMINI_HOME;
    const savedKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_CLI_HOME;
    delete process.env.GEMINI_HOME;
    delete process.env.GEMINI_API_KEY;
    try {
      const result = await geminiDetectionSpec.capabilitiesProbe?.({
        location: { kind: "posix", path: rootDir },
        executablePath: "C:\\Program Files\\nodejs\\gemini.cmd",
      });
      expect(result).not.toHaveProperty("authState");
      expect(windowsCredentialTargetExistsMock).toHaveBeenCalledWith(
        "gemini-cli-api-key/default-api-key",
      );
    } finally {
      homeSpy.mockRestore();
      if (savedHome === undefined) delete process.env.GEMINI_CLI_HOME;
      else process.env.GEMINI_CLI_HOME = savedHome;
      if (savedGeminiHome === undefined) delete process.env.GEMINI_HOME;
      else process.env.GEMINI_HOME = savedGeminiHome;
      if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = savedKey;
    }
  });

  describe("automatic startup discovery", () => {
    const previousStatus: AgentStatus = {
      kind: "gemini",
      label: "Gemini",
      installed: true,
      version: "0.70.0",
      authState: "authenticated",
      capabilities: {
        ...defaultGeminiCapabilities,
        models: [{ id: "gemini-3.8-flash", label: "3.8 Flash" }],
      },
    };

    function detectedSpec(): DetectionSpec {
      const detected = detectAgentInstallMock.mock.calls.at(-1)?.[1];
      if (!detected) throw new Error("expected detectAgentInstall to receive a spec");
      return detected as DetectionSpec;
    }

    it("reuses same-version capabilities without spawning ACP and keeps terminal login", async () => {
      const adapter = createGeminiAdapter();
      await adapter.detectInstall({
        envKind: "posix",
        startupDiscovery: { previousStatus },
      });

      const spec = detectedSpec();
      expect(spec.binary).toBe("gemini");
      expect(spec.statusProbe).toBe(geminiDetectionSpec.statusProbe);
      expect(spec.authProbes).toBe(geminiDetectionSpec.authProbes);
      expect(spec.capabilitiesProbe).not.toBe(geminiDetectionSpec.capabilitiesProbe);

      const result = await spec.capabilitiesProbe?.({
        location: { kind: "posix", path: rootDir },
        executablePath: "/Users/demo/.local/bin/gemini",
        version: "0.70.0",
      });

      expect(result).toMatchObject({
        models: [{ id: "gemini-3.8-flash", label: "3.8 Flash" }],
        authMethods: [{ id: "gemini-terminal-login", name: "Login", type: "terminal" }],
      });
      expect(probeAcpCapabilitiesMock).not.toHaveBeenCalled();
      expect(buildAgentCommandMock).not.toHaveBeenCalled();
    });

    it("uses the static fallback on a cold startup", async () => {
      const result = await createGeminiStartupCapabilitiesProbe(undefined)({
        location: { kind: "posix", path: rootDir },
        executablePath: "/Users/demo/.local/bin/gemini",
        version: "0.70.0",
      });

      expect(result?.models).toBeUndefined();
      expect(result?.authMethods).toEqual([
        { id: "gemini-terminal-login", name: "Login", type: "terminal" },
      ]);
      expect(probeAcpCapabilitiesMock).not.toHaveBeenCalled();
    });

    it.each<[string, AgentStatus]>([
      ["a different CLI version", { ...previousStatus, version: "0.69.0" }],
      ["an unavailable previous install", { ...previousStatus, installed: false }],
      ["no previous version", { ...previousStatus, version: undefined }],
    ])("rejects cached models from %s", async (_label, stale) => {
      const result = await createGeminiStartupCapabilitiesProbe(stale)({
        location: { kind: "posix", path: rootDir },
        executablePath: "/Users/demo/.local/bin/gemini",
        version: "0.70.0",
      });

      expect(result?.models).toBeUndefined();
      expect(result?.authMethods).toEqual([
        { id: "gemini-terminal-login", name: "Login", type: "terminal" },
      ]);
      expect(probeAcpCapabilitiesMock).not.toHaveBeenCalled();
    });

    it("projects only dynamic cached fields and keeps current static defaults", async () => {
      const legacy: AgentStatus = {
        ...previousStatus,
        executablePath: "/Users/demo/.local/bin/gemini",
        authLogoutSupported: true,
        capabilities: {
          ...previousStatus.capabilities,
          supportsResume: false,
          supportsOneShot: false,
          presentationMode: "gui",
        },
      };

      const result = await createGeminiStartupCapabilitiesProbe(legacy)({
        location: { kind: "posix", path: rootDir },
        executablePath: "/Users/demo/.local/bin/gemini",
        version: "0.70.0",
      });

      expect(result).toMatchObject({
        models: [{ id: "gemini-3.8-flash", label: "3.8 Flash" }],
        authLogoutSupported: true,
        authMethods: [{ id: "gemini-terminal-login", name: "Login", type: "terminal" }],
      });
      expect(result).not.toHaveProperty("supportsResume");
      expect(result).not.toHaveProperty("supportsOneShot");
      expect(result).not.toHaveProperty("presentationMode");
    });

    it("reuses the last-known version and inventory when the version probe fails transiently", async () => {
      const previous: AgentStatus = {
        ...previousStatus,
        executablePath: "/Users/demo/.local/bin/gemini",
      };
      const probe = await createGeminiStartupCapabilitiesProbe(previous)({
        location: { kind: "posix", path: rootDir },
        executablePath: "/Users/demo/.local/bin/gemini",
        version: undefined,
      });
      expect(probe?.models).toEqual([{ id: "gemini-3.8-flash", label: "3.8 Flash" }]);
      expect(probeAcpCapabilitiesMock).not.toHaveBeenCalled();

      detectAgentInstallMock.mockResolvedValue({
        kind: "gemini",
        label: "Gemini",
        installed: true,
        executablePath: "/Users/demo/.local/bin/gemini",
        authState: "authenticated",
        capabilities: defaultGeminiCapabilities,
      });
      const status = await createGeminiAdapter().detectInstall({
        envKind: "posix",
        startupDiscovery: { previousStatus: previous },
      });
      expect(status.version).toBe("0.70.0");

      expect(
        isCompatibleGeminiStartupStatus(previous, {
          executablePath: "/Users/demo/.local/bin/other-gemini",
          version: undefined,
        }),
      ).toBe(false);
      expect(
        isCompatibleGeminiStartupStatus(
          { ...previousStatus, executablePath: undefined },
          { executablePath: "/Users/demo/.local/bin/gemini", version: undefined },
        ),
      ).toBe(false);

      const legacyProbe = await createGeminiStartupCapabilitiesProbe({
        ...previousStatus,
        executablePath: undefined,
      })({
        location: { kind: "posix", path: rootDir },
        executablePath: "/Users/demo/.local/bin/gemini",
        version: undefined,
      });
      expect(legacyProbe?.models).toBeUndefined();
    });

    it("marks OAuth-like evidence uncertain while the cached verdict was missing or unknown", async () => {
      const previous: AgentStatus = {
        ...previousStatus,
        executablePath: "/Users/demo/.local/bin/gemini",
        authState: "missing",
        providerMetadata: { authenticatedAs: "stale@example.com" },
      };
      const oauthStatus = {
        kind: "gemini",
        label: "Gemini",
        installed: true,
        executablePath: "/Users/demo/.local/bin/gemini",
        version: "0.70.0",
        authState: "authenticated" as const,
        providerMetadata: { authenticatedAs: "stale@example.com" },
        capabilities: defaultGeminiCapabilities,
      };
      detectAgentInstallMock.mockResolvedValue(oauthStatus);
      const adapter = createGeminiAdapter();

      const uncertain = await adapter.detectInstall({
        envKind: "posix",
        startupDiscovery: { previousStatus: previous },
      });
      expect(uncertain.authState).toBe("unknown");

      const repeated = await adapter.detectInstall({
        envKind: "posix",
        startupDiscovery: { previousStatus: uncertain },
      });
      expect(repeated.authState).toBe("unknown");

      const noCachedMetadata = await adapter.detectInstall({
        envKind: "posix",
        startupDiscovery: {
          previousStatus: { ...previous, providerMetadata: undefined },
        },
      });
      expect(noCachedMetadata.authState).toBe("unknown");

      detectAgentInstallMock.mockResolvedValue({
        ...oauthStatus,
        providerMetadata: { authenticatedAs: "new@example.com" },
      });
      const differentAccount = await adapter.detectInstall({
        envKind: "posix",
        startupDiscovery: { previousStatus: previous },
      });
      expect(differentAccount.authState).toBe("authenticated");

      detectAgentInstallMock.mockResolvedValue({
        ...oauthStatus,
        providerMetadata: { authMethod: "API key" },
      });
      const apiKey = await adapter.detectInstall({
        envKind: "posix",
        startupDiscovery: { previousStatus: previous },
      });
      expect(apiKey.authState).toBe("authenticated");

      detectAgentInstallMock.mockResolvedValue(oauthStatus);
      const explicit = await adapter.detectInstall({ envKind: "posix" });
      expect(explicit.authState).toBe("authenticated");
    });

    it("allows authentication after a known version change", async () => {
      const previous: AgentStatus = {
        ...previousStatus,
        executablePath: "/Users/demo/.local/bin/gemini",
        authState: "missing",
        providerMetadata: { authenticatedAs: "stale@example.com" },
      };
      detectAgentInstallMock.mockResolvedValue({
        kind: "gemini",
        label: "Gemini",
        installed: true,
        executablePath: "/Users/demo/.local/bin/gemini",
        version: "0.71.0",
        authState: "authenticated",
        providerMetadata: { authenticatedAs: "stale@example.com" },
        capabilities: defaultGeminiCapabilities,
      });

      const status = await createGeminiAdapter().detectInstall({
        envKind: "posix",
        startupDiscovery: { previousStatus: previous },
      });
      expect(status.authState).toBe("authenticated");
    });

    it("does not apply startup uncertainty to a cached row with no observed version", async () => {
      const previous: AgentStatus = {
        ...previousStatus,
        executablePath: "/Users/demo/.local/bin/gemini",
        version: undefined,
        authState: "missing",
        providerMetadata: { authenticatedAs: "stale@example.com" },
      };
      detectAgentInstallMock.mockResolvedValue({
        kind: "gemini",
        label: "Gemini",
        installed: true,
        executablePath: "/Users/demo/.local/bin/gemini",
        version: "0.70.0",
        authState: "authenticated",
        providerMetadata: { authenticatedAs: "stale@example.com" },
        capabilities: defaultGeminiCapabilities,
      });

      const status = await createGeminiAdapter().detectInstall({
        envKind: "posix",
        startupDiscovery: { previousStatus: previous },
      });
      expect(status.authState).toBe("authenticated");
    });

    it("keeps the ordinary ACP probe when no startup hint is supplied", async () => {
      const adapter = createGeminiAdapter();
      await adapter.detectInstall({ envKind: "posix" });

      const spec = detectedSpec();
      expect(spec.capabilitiesProbe).toBe(geminiDetectionSpec.capabilitiesProbe);

      const result = await spec.capabilitiesProbe?.({
        location: { kind: "posix", path: rootDir },
        executablePath: "/Users/demo/.local/bin/gemini",
        version: "0.70.0",
      });
      expect(probeAcpCapabilitiesMock).toHaveBeenCalledOnce();
      expect(result?.authMethods).toEqual([
        { id: "gemini-terminal-login", name: "Login", type: "terminal" },
      ]);
    });

    it("ignores the hint for file-storage-isolated profiles and WSL detection", async () => {
      const profile = createGeminiAdapter({
        kind: "gemini:team",
        label: "Gemini Team",
        profileId: "team",
        homeDir: join(rootDir, "team"),
      });
      await profile.detectInstall({ envKind: "posix", startupDiscovery: { previousStatus } });

      expect(detectedSpec().capabilitiesProbe).toBe(geminiDetectionSpec.capabilitiesProbe);
      expect(detectedSpec().probeEnv).toMatchObject({
        GEMINI_CLI_HOME: join(rootDir, "team"),
        GEMINI_FORCE_FILE_STORAGE: "true",
      });

      detectAgentInstallMock.mockClear();
      const adapter = createGeminiAdapter();
      await adapter.detectInstall({
        envKind: "wsl",
        wslDistro: "Ubuntu",
        startupDiscovery: { previousStatus },
      });
      expect(detectedSpec().capabilitiesProbe).toBe(geminiDetectionSpec.capabilitiesProbe);
      expect(detectedSpec().probeEnv).toBeUndefined();
    });
  });
});

describe("evaluateGeminiAuthEvidence", () => {
  it("classifies service accounts, Vertex ADC, FileKeychain, macOS Keychain API keys, custom base URL, and missing state", () => {
    expect(
      evaluateGeminiAuthEvidence({
        apiKeySet: false,
        serviceAccountPresent: true,
        vertexProjectSet: false,
        adcPresent: false,
        baseUrlSet: false,
        oauthCredsPresent: false,
        fileKeychainPresent: false,
        macKeychainPresent: false,
      }),
    ).toEqual({ authState: "authenticated", authMethod: "Service account" });

    expect(
      evaluateGeminiAuthEvidence({
        apiKeySet: false,
        serviceAccountPresent: false,
        vertexProjectSet: false,
        adcPresent: true,
        selectedAuthType: "vertex-ai",
        baseUrlSet: false,
        oauthCredsPresent: false,
        fileKeychainPresent: false,
        macKeychainPresent: false,
      }),
    ).toEqual({ authState: "authenticated", authMethod: "Vertex AI" });

    expect(
      evaluateGeminiAuthEvidence({
        apiKeySet: false,
        serviceAccountPresent: false,
        vertexProjectSet: false,
        adcPresent: false,
        baseUrlSet: false,
        oauthCredsPresent: false,
        fileKeychainPresent: true,
        macKeychainPresent: false,
      }),
    ).toEqual({ authState: "authenticated", authMethod: "Google account" });

    expect(
      evaluateGeminiAuthEvidence({
        apiKeySet: false,
        serviceAccountPresent: false,
        vertexProjectSet: false,
        adcPresent: false,
        selectedAuthType: "gemini-api-key",
        baseUrlSet: false,
        oauthCredsPresent: false,
        fileKeychainPresent: false,
        macKeychainPresent: false,
        macKeychainApiKeyPresent: true,
      }),
    ).toEqual({ authState: "authenticated", authMethod: "API key" });

    expect(
      evaluateGeminiAuthEvidence({
        apiKeySet: false,
        serviceAccountPresent: false,
        vertexProjectSet: false,
        adcPresent: false,
        selectedAuthType: "gemini-api-key",
        baseUrlSet: false,
        oauthCredsPresent: false,
        fileKeychainPresent: true,
        macKeychainPresent: false,
      }),
    ).toEqual({ authState: "authenticated", authMethod: "API key" });

    expect(
      evaluateGeminiAuthEvidence({
        apiKeySet: false,
        serviceAccountPresent: false,
        vertexProjectSet: false,
        adcPresent: false,
        selectedAuthType: "gemini-api-key",
        baseUrlSet: false,
        oauthCredsPresent: false,
        fileKeychainPresent: false,
        macKeychainPresent: false,
        windowsKeychainApiKeyPresent: true,
      }),
    ).toEqual({ authState: "authenticated", authMethod: "API key" });

    expect(
      evaluateGeminiAuthEvidence({
        apiKeySet: false,
        serviceAccountPresent: false,
        vertexProjectSet: false,
        adcPresent: false,
        baseUrlSet: false,
        oauthCredsPresent: false,
        fileKeychainPresent: false,
        macKeychainPresent: false,
        windowsKeychainApiKeyPresent: true,
      }),
    ).toEqual({ authState: "missing" });

    // Settings selection alone without backing credentials must not report authenticated.
    expect(
      evaluateGeminiAuthEvidence({
        apiKeySet: false,
        serviceAccountPresent: false,
        vertexProjectSet: false,
        adcPresent: false,
        selectedAuthType: "gemini-api-key",
        baseUrlSet: false,
        oauthCredsPresent: false,
        fileKeychainPresent: false,
        macKeychainPresent: false,
      }),
    ).toEqual({ authState: "missing" });

    expect(
      evaluateGeminiAuthEvidence({
        apiKeySet: false,
        serviceAccountPresent: false,
        vertexProjectSet: false,
        adcPresent: false,
        baseUrlSet: true,
        oauthCredsPresent: false,
        fileKeychainPresent: false,
        macKeychainPresent: false,
      }),
    ).toEqual({ authState: "unknown" });
  });
});

describe("parseGeminiGoogleAccountsJson", () => {
  it("returns the active account email", () => {
    expect(
      parseGeminiGoogleAccountsJson(
        JSON.stringify({ active: "user@gmail.com", old: ["other@gmail.com"] }),
      ),
    ).toBe("user@gmail.com");
  });

  it("returns undefined when no active account is set", () => {
    expect(parseGeminiGoogleAccountsJson(JSON.stringify({ old: [] }))).toBeUndefined();
    expect(parseGeminiGoogleAccountsJson(JSON.stringify({ active: "" }))).toBeUndefined();
  });

  it("returns undefined for malformed JSON", () => {
    expect(parseGeminiGoogleAccountsJson("not json")).toBeUndefined();
  });
});

describe("humanizeGeminiModelId", () => {
  it('humanizeGeminiModelId maps "gemini-2.5-pro"', () => {
    expect(humanizeGeminiModelId("gemini-2.5-pro")).toBe("2.5 Pro");
  });

  it('humanizeGeminiModelId maps "gemini-2.5-flash-lite"', () => {
    expect(humanizeGeminiModelId("gemini-2.5-flash-lite")).toBe("2.5 Flash Lite");
  });

  it('humanizeGeminiModelId maps "auto-gemini-3"', () => {
    expect(humanizeGeminiModelId("auto-gemini-3")).toBe("Auto Gemini 3");
  });

  it('humanizeGeminiModelId maps "gemini-4-hydrogen"', () => {
    expect(humanizeGeminiModelId("gemini-4-hydrogen")).toBe("4 Hydrogen");
  });

  it('humanizeGeminiModelId maps "gemini-4-argon"', () => {
    expect(humanizeGeminiModelId("gemini-4-argon")).toBe("4 Argon");
  });

  it('humanizeGeminiModelId maps "gemini-4-carbon"', () => {
    expect(humanizeGeminiModelId("gemini-4-carbon")).toBe("4 Carbon");
  });

  it('humanizeGeminiModelId maps "gemini-3.8-flash"', () => {
    expect(humanizeGeminiModelId("gemini-3.8-flash")).toBe("3.8 Flash");
  });
});
