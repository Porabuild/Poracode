import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentInstanceConfig } from "@/shared/contracts";
import {
  authenticateAcpAgent,
  createAcpStructuredSession,
  logoutAcpAgent,
  probeAcpCapabilities,
} from "../acp";
import {
  authenticateAcpGenericInstance,
  createAcpGenericAdapter,
  logoutAcpGenericInstance,
  verifyAcpGenericAuthentication,
} from ".";
import { primeWslLaunchEnvironment } from "../base";

vi.mock("../acp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../acp")>();
  return {
    ...actual,
    authenticateAcpAgent: vi.fn<() => Promise<void>>(),
    createAcpStructuredSession: vi.fn<() => undefined>(),
    logoutAcpAgent: vi.fn<() => Promise<void>>(),
    probeAcpCapabilities:
      vi.fn<
        (
          ...args: Parameters<typeof probeAcpCapabilities>
        ) => ReturnType<typeof probeAcpCapabilities>
      >(),
  };
});

/**
 * The acp-generic adapter is the proof-point that any ACP-speaking binary
 * plugs into chat mode without provider-specific code. These tests verify
 * that an `AgentInstanceConfig` produces a well-formed `AgentAdapter` whose
 * kind, label, and capability declarations route correctly through the
 * registry — without spawning the real binary.
 */

const baseInstance: AgentInstanceConfig = {
  id: "my-acp",
  driver: "acp-generic",
  displayName: "My Custom ACP",
  config: {
    binary: "my-acp",
    args: ["--stdio"],
    cwd: "project",
    authMode: "none",
  },
};

describe("createAcpGenericAdapter", () => {
  beforeEach(() => {
    vi.mocked(authenticateAcpAgent).mockReset().mockResolvedValue(undefined);
    vi.mocked(logoutAcpAgent).mockReset().mockResolvedValue(undefined);
    vi.mocked(probeAcpCapabilities).mockReset().mockResolvedValue(undefined);
    for (const distro of ["Ubuntu", "Debian"]) {
      primeWslLaunchEnvironment(distro, { shellPath: "/bin/bash", home: "/home/demo" });
    }
  });

  it("produces a chat-only adapter with a namespaced kind", () => {
    const adapter = createAcpGenericAdapter(baseInstance);
    expect(adapter.kind).toBe("acp-generic:my-acp");
    expect(adapter.label).toBe("My Custom ACP");
    expect(adapter.capabilities.presentationModes).toEqual(["gui"]);
    expect(adapter.capabilities.liveInputMode).toBe("server");
    // No PTY launch path — generic ACP is structured-only.
    expect(typeof adapter.createStructuredSession).toBe("function");
  });

  it("forwards a first-class provider session behavior profile", async () => {
    const sessionBehavior = {
      suppressOutputAfterInterrupt: true,
      suppressStderrLogging: true,
    } as const;
    const adapter = createAcpGenericAdapter(baseInstance, { sessionBehavior });

    await adapter.createStructuredSession?.({
      threadId: "thread-behavior",
      projectLocation:
        process.platform === "win32"
          ? { kind: "windows", path: process.cwd() }
          : { kind: "posix", path: process.cwd() },
      config: { model: "test" },
      presentationMode: "gui",
    });

    expect(vi.mocked(createAcpStructuredSession).mock.calls.at(-1)?.[2]).toEqual({
      behavior: sessionBehavior,
    });
  });

  it("launches with native full-bypass flags only for a full-bypass thread", async () => {
    const sessionBehavior = { suppressStderrLogging: true } as const;
    const adapter = createAcpGenericAdapter(baseInstance, {
      sessionBehavior,
      nativeFullBypassLaunchArgs: ["--skip-permissions"],
    });
    const projectLocation =
      process.platform === "win32"
        ? ({ kind: "windows", path: process.cwd() } as const)
        : ({ kind: "posix", path: process.cwd() } as const);

    await adapter.createStructuredSession?.({
      threadId: "thread-bypass",
      projectLocation,
      config: { model: "test", approvalPolicy: "never" },
      presentationMode: "gui",
    });
    const [bypassCommand, , bypassOverrides] =
      vi.mocked(createAcpStructuredSession).mock.calls.at(-1) ?? [];
    // The flag follows the instance's own args (the POSIX launch quotes each one).
    expect(bypassCommand?.args.join(" ")).toMatch(/--stdio'? '?--skip-permissions/);
    // The agent answers permissions itself; anything it still asks reaches the user.
    expect(bypassOverrides?.behavior).toEqual({
      ...sessionBehavior,
      disableSyntheticPermissionAutoApproval: true,
    });
    expect(
      bypassOverrides?.requiresRestartForConfig?.({ model: "test", approvalPolicy: "never" }),
    ).toBe(false);
    expect(
      bypassOverrides?.requiresRestartForConfig?.({ model: "test", approvalPolicy: "default" }),
    ).toBe(true);

    await adapter.createStructuredSession?.({
      threadId: "thread-default",
      projectLocation,
      config: { model: "test", approvalPolicy: "default" },
      presentationMode: "gui",
    });
    const [defaultCommand, , defaultOverrides] =
      vi.mocked(createAcpStructuredSession).mock.calls.at(-1) ?? [];
    expect(defaultCommand?.args).not.toContain("--skip-permissions");
    expect(defaultOverrides?.behavior).toEqual(sessionBehavior);
    expect(
      defaultOverrides?.requiresRestartForConfig?.({ model: "test", approvalPolicy: "auto" }),
    ).toBe(false);
    expect(
      defaultOverrides?.requiresRestartForConfig?.({ model: "test", approvalPolicy: "never" }),
    ).toBe(true);
  });

  it("forwards a provider text-stream extension to the shared ACP session", async () => {
    const textStreamExtension = { id: "vendor.taskNotifications" };
    const adapter = createAcpGenericAdapter(baseInstance, { textStreamExtension });

    await adapter.createStructuredSession?.({
      threadId: "thread-extension",
      projectLocation:
        process.platform === "win32"
          ? { kind: "windows", path: process.cwd() }
          : { kind: "posix", path: process.cwd() },
      config: { model: "test" },
      presentationMode: "gui",
    });

    expect(vi.mocked(createAcpStructuredSession).mock.calls.at(-1)?.[2]).toEqual({
      textStreamExtension,
    });
  });

  it("falls back to the binary as a label when displayName is omitted", () => {
    const adapter = createAcpGenericAdapter({ ...baseInstance, displayName: undefined });
    expect(adapter.label).toBe("my-acp");
  });

  it("exposes the instance icon on detected status", async () => {
    const adapter = createAcpGenericAdapter({
      ...baseInstance,
      icon: "https://example.com/icon.svg",
      version: "1.2.3",
    });
    const status = await adapter.detectInstall();
    expect(status.icon).toBe("https://example.com/icon.svg");
    expect(status.version).toBe("1.2.3");
  });

  it("uses environment-specific registry commands and versions", async () => {
    const adapter = createAcpGenericAdapter({
      ...baseInstance,
      version: "2.0.0",
      config: {
        ...(baseInstance.config as Record<string, unknown>),
        binary: process.execPath,
        environmentCommands: {
          native: {
            binary: process.execPath,
            args: ["native.mjs"],
            env: { TARGET_ENV: "native" },
            version: "1.0.0",
          },
          wsl: {
            Ubuntu: {
              binary: "/home/demo/.poracode/acp-registry/demo/server.par",
              args: ["--uid="],
              env: { TARGET_ENV: "wsl" },
              version: "2.0.0",
            },
          },
        },
      },
    });

    expect((await adapter.detectInstall()).version).toBe("1.0.0");
    await adapter.createStructuredSession?.({
      threadId: "thread-native",
      projectLocation:
        process.platform === "win32"
          ? { kind: "windows", path: process.cwd() }
          : { kind: "posix", path: process.cwd() },
      config: { model: "test" },
      presentationMode: "gui",
    });
    expect(vi.mocked(createAcpStructuredSession).mock.calls.at(-1)?.[0].env).toMatchObject({
      TARGET_ENV: "native",
    });
    await adapter.createStructuredSession?.({
      threadId: "thread-1",
      projectLocation: {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/repo",
        uncPath: "\\\\wsl.localhost\\Ubuntu\\repo",
      },
      config: { model: "test" },
      presentationMode: "gui",
    });
    const command = vi.mocked(createAcpStructuredSession).mock.calls.at(-1)?.[0];
    expect(command?.command).toMatch(/wsl\.exe$/iu);
    expect(command?.args).toContain("Ubuntu");
    expect(command?.args.at(-1)).toContain("/home/demo/.poracode/acp-registry/demo/server.par");
    expect(command?.args.at(-1)).toContain("--uid=");
    expect(command?.args.at(-1)).toContain("TARGET_ENV='wsl'");
  });

  it("injects synthetic supervised and auto-approve policies when the probe declares none", async () => {
    // Some agents don't advertise yolo/autopilot. We expose a synthetic
    // "never" policy so users can still pick "Trusted", while "default"
    // keeps the supervised prompting path available.
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      models: [{ id: "model-a", label: "Model A" }],
    });
    const adapter = createAcpGenericAdapter(baseInstance);
    const status = await adapter.detectInstall();
    expect(status.capabilities.approvalPolicies).toEqual([
      { id: "default", label: "Supervised" },
      { id: "never", label: "Trusted" },
    ]);
    expect(status.capabilities.defaultApprovalPolicy).toBe("never");
    expect(status.capabilities.bypassPermissions).toEqual({ approvalPolicy: "never" });
  });

  it("normalizes probe-produced default-only approval policy to supervised and auto-approve", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      approvalPolicies: [{ id: "default", label: "Ask for permission" }],
    });
    const adapter = createAcpGenericAdapter(baseInstance);
    const status = await adapter.detectInstall();
    expect(status.capabilities.approvalPolicies).toEqual([
      { id: "default", label: "Supervised" },
      { id: "never", label: "Trusted" },
    ]);
    expect(status.capabilities.defaultApprovalPolicy).toBe("never");
    expect(status.capabilities.bypassPermissions).toEqual({ approvalPolicy: "never" });
  });

  it("does not override agent-advertised approval policies", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      approvalPolicies: [{ id: "auto_edit", label: "Auto edit" }],
    });
    const adapter = createAcpGenericAdapter(baseInstance);
    const status = await adapter.detectInstall();
    expect(status.capabilities.approvalPolicies).toEqual([{ id: "auto_edit", label: "Auto edit" }]);
  });

  it("merges ACP-probed capabilities into detected status", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      models: [{ id: "model-a", label: "Model A" }],
      modes: ["agent", "plan"],
      approvalPolicies: [{ id: "default", label: "Default" }],
    });
    const adapter = createAcpGenericAdapter(baseInstance);
    const status = await adapter.detectInstall();
    expect(status.capabilities.models).toEqual([{ id: "model-a", label: "Model A" }]);
    expect(status.capabilities.modes).toEqual(["agent", "plan"]);
    expect(status.capabilities.approvalPolicies).toEqual([
      { id: "default", label: "Supervised" },
      { id: "never", label: "Trusted" },
    ]);
  });

  it("applies provider probe normalization with its configured timeout", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      models: [{ id: "wire-model-high", label: "Model (High)" }],
    });
    const adapter = createAcpGenericAdapter(baseInstance, {
      probeTimeoutMs: 30_000,
      normalizeProbeResult: (result) => ({
        ...result,
        models: [{ id: "model", label: "Model" }],
        modelEfforts: { model: ["High"] },
      }),
    });

    const status = await adapter.detectInstall();

    expect(vi.mocked(probeAcpCapabilities).mock.calls[0]?.[3]).toMatchObject({
      timeoutMs: 30_000,
    });
    expect(status.capabilities.models).toEqual([{ id: "model", label: "Model" }]);
    expect(status.capabilities.modelEfforts).toEqual({ model: ["High"] });
  });

  it("repairs an existing Factory Droid daemon command before launch", async () => {
    const adapter = createAcpGenericAdapter({
      ...baseInstance,
      id: "factory-droid",
      config: {
        binary: "npx",
        args: ["-y", "droid@0.170.0", "exec", "--output-format", "acp-daemon"],
      },
    });

    await adapter.detectInstall();

    const launchArgs = vi.mocked(probeAcpCapabilities).mock.calls[0]?.[1] ?? [];
    const launchTokens = launchArgs.flatMap((arg) => arg.replaceAll("'", "").split(/\s+/u));
    expect(launchTokens.slice(-5)).toEqual([
      "-y",
      "droid@0.170.0",
      "exec",
      "--output-format",
      "acp",
    ]);
    expect(launchArgs.join(" ")).not.toContain("acp-daemon");
  });

  it("preserves model descriptions without a normalization hook", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      models: [
        {
          id: "glm-5.1",
          label: "GLM-5.1",
          description: "0.55x provider token rate",
        },
      ],
    });
    const adapter = createAcpGenericAdapter(baseInstance);
    const status = await adapter.detectInstall();
    expect(status.capabilities.models).toEqual([
      { id: "glm-5.1", label: "GLM-5.1", description: "0.55x provider token rate" },
    ]);
  });

  it("defaults advertised ACP approval policies to Trusted when bypass is offered", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      approvalPolicies: [
        { id: "default", label: "Supervised" },
        { id: "never", label: "Trusted" },
      ],
    });
    const adapter = createAcpGenericAdapter(baseInstance);
    const status = await adapter.detectInstall();
    expect(status.capabilities.defaultApprovalPolicy).toBe("never");
    expect(status.capabilities.bypassPermissions).toEqual({ approvalPolicy: "never" });
  });

  it("uses ACP env-var auth methods to report missing auth", async () => {
    const key = "__PORACODE_ACP_GENERIC_AUTH_METHOD_TEST__";
    delete process.env[key];
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      authMethods: [
        {
          type: "env_var",
          id: "example-key",
          name: "Example API key",
          vars: [{ name: key }],
        },
      ],
    });
    const adapter = createAcpGenericAdapter(baseInstance);
    const status = await adapter.detectInstall();
    expect(status.authState).toBe("missing");
    expect(status.authMethods).toEqual([
      {
        type: "env_var",
        id: "example-key",
        name: "Example API key",
        vars: [{ name: key }],
      },
    ]);
    expect(status.providerMetadata?.authMethod).toBe("Example API key");
  });

  it("deduplicates repeated ACP auth method names in provider metadata", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      authMethods: [
        {
          type: "env_var",
          id: "example-native",
          name: "Example API key",
          vars: [{ name: "EXAMPLE_API_KEY" }],
        },
        {
          type: "env_var",
          id: "example-wsl",
          name: "Example API key",
          vars: [{ name: "EXAMPLE_API_KEY" }],
        },
      ],
    });
    const adapter = createAcpGenericAdapter(baseInstance);
    const status = await adapter.detectInstall();
    expect(status.providerMetadata?.authMethod).toBe("Example API key");
  });

  it("drops malformed env-var auth methods without showing them as login methods", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      authMethods: [
        { id: "login", name: "Login" },
        {
          id: "factory-key",
          name: "Factory API Key",
          vars: [{ name: "FACTORY_API_KEY" }],
        } as never,
      ],
    });
    const adapter = createAcpGenericAdapter(baseInstance);
    const status = await adapter.detectInstall();
    expect(status.authMethods).toEqual([{ id: "login", name: "Login" }]);
    expect(status.providerMetadata?.authMethod).toBeUndefined();
  });

  it("reports ACP terminal auth as missing until a session probe succeeds", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      authMethods: [
        {
          type: "terminal",
          id: "cli-login",
          name: "CLI login",
          args: ["login"],
        },
      ],
    });
    const adapter = createAcpGenericAdapter(baseInstance);
    const status = await adapter.detectInstall();
    expect(status.authState).toBe("missing");
    expect(status.loginCommand).toBe("my-acp --stdio login");
  });

  it("treats ACP terminal-auth metadata as terminal auth", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      authMethods: [
        {
          id: "copilot-login",
          name: "Log in with Copilot CLI",
          _meta: {
            "terminal-auth": {
              args: ["login"],
              env: { BROWSER: "/bin/true" },
            },
          },
        },
      ],
    });
    const adapter = createAcpGenericAdapter(baseInstance);
    const status = await adapter.detectInstall();
    expect(status.authState).toBe("missing");
    expect(status.loginCommand).toBe("my-acp --stdio login");
    expect(status.authMethods?.[0]).toMatchObject({
      type: "terminal",
      id: "copilot-login",
      name: "Log in with Copilot CLI",
      args: ["login"],
      env: { BROWSER: "/bin/true" },
    });
  });

  it("drops agent-owned methods that duplicate an env-var method name", async () => {
    // Some agents advertise both an agent-typed stub and the real env_var
    // method under the same display name. The stub's authenticate() just acks,
    // so surfacing it in the UI produces a Login button that does nothing.
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      authMethods: [
        { id: "example-api-key", name: "Example API key" },
        {
          type: "env_var",
          id: "example_api_key",
          name: "Example API key",
          vars: [{ name: "EXAMPLE_API_KEY" }],
        },
      ],
    });
    const adapter = createAcpGenericAdapter(baseInstance);
    const status = await adapter.detectInstall();
    expect(status.authMethods).toEqual([
      {
        type: "env_var",
        id: "example_api_key",
        name: "Example API key",
        vars: [{ name: "EXAMPLE_API_KEY" }],
      },
    ]);
  });

  it("trusts ACP probe authState when newSession returns auth_required", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      authState: "missing",
      authMethods: [{ id: "login", name: "Login" }],
    });
    const adapter = createAcpGenericAdapter(baseInstance);
    const status = await adapter.detectInstall();
    expect(status.authState).toBe("missing");
    expect(status.authMethods).toEqual([{ id: "login", name: "Login" }]);
  });

  it("keeps auth unknown when newSession succeeds and auth methods remain advertised", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      authState: "authenticated",
      sessionEstablished: true,
      authMethods: [{ id: "browser-login", name: "Browser login" }],
    });
    const adapter = createAcpGenericAdapter(baseInstance);
    const status = await adapter.detectInstall();
    expect(status.authState).toBe("unknown");
    expect(status.acpSessionEstablished).toBe(true);
    expect(status.authMethods).toEqual([{ id: "browser-login", name: "Browser login" }]);
  });

  it("reports advertised agent auth as missing when the probe has no explicit auth state", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      sessionEstablished: true,
      authMethods: [{ id: "browser-login", name: "Browser login" }],
      authLogoutSupported: true,
    });
    const adapter = createAcpGenericAdapter(baseInstance);
    const status = await adapter.detectInstall();
    expect(status.authState).toBe("missing");
    expect(status.authLogoutSupported).toBe(true);
  });

  it("treats per-env authAcknowledged native flag as authenticated on native only", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      sessionEstablished: true,
      authMethods: [{ id: "browser-login", name: "Browser login" }],
    });
    const adapter = createAcpGenericAdapter({
      ...baseInstance,
      authAcknowledged: { native: true },
    });
    expect((await adapter.detectInstall()).authState).toBe("authenticated");
    expect((await adapter.detectInstall({ envKind: "wsl", wslDistro: "Ubuntu" })).authState).toBe(
      "missing",
    );
  });

  it("treats per-env authAcknowledged wsl distro flag as authenticated only in that distro", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValue({
      sessionEstablished: true,
      authMethods: [{ id: "browser-login", name: "Browser login" }],
    });
    const adapter = createAcpGenericAdapter({
      ...baseInstance,
      authAcknowledged: { wsl: { Ubuntu: true } },
    });
    expect((await adapter.detectInstall({ envKind: "wsl", wslDistro: "Ubuntu" })).authState).toBe(
      "authenticated",
    );
    expect((await adapter.detectInstall({ envKind: "wsl", wslDistro: "Debian" })).authState).toBe(
      "missing",
    );
    expect((await adapter.detectInstall()).authState).toBe("missing");
  });

  it("merges user-declared capability overrides into the default capability set", () => {
    const adapter = createAcpGenericAdapter({
      ...baseInstance,
      config: {
        ...(baseInstance.config as Record<string, unknown>),
        capabilities: { models: ["x-1", "x-2"], modes: ["agent", "plan"] },
      },
    });
    expect(adapter.capabilities.models).toEqual([
      { id: "x-1", label: "x-1" },
      { id: "x-2", label: "x-2" },
    ]);
    expect(adapter.capabilities.modes).toEqual(["agent", "plan"]);
  });

  it("envVar auth resolves authState from process.env at detection time", async () => {
    const key = "__PORACODE_ACP_GENERIC_TEST__";
    delete process.env[key];
    const adapterMissing = createAcpGenericAdapter({
      ...baseInstance,
      config: {
        ...(baseInstance.config as Record<string, unknown>),
        authMode: "envVar",
        authEnvVar: key,
      },
    });
    const missingStatus = await adapterMissing.detectInstall();
    expect(missingStatus.authState).toBe("missing");

    process.env[key] = "secret";
    try {
      const adapterAuthed = createAcpGenericAdapter({
        ...baseInstance,
        config: {
          ...(baseInstance.config as Record<string, unknown>),
          authMode: "envVar",
          authEnvVar: key,
        },
      });
      const authedStatus = await adapterAuthed.detectInstall();
      expect(authedStatus.authState).toBe("authenticated");
    } finally {
      delete process.env[key];
    }
  });

  it("authenticates in the requested WSL environment", async () => {
    await authenticateAcpGenericInstance(baseInstance, "browser-login", {
      envKind: "wsl",
      wslDistro: "Ubuntu",
    });

    const [command, args] = vi.mocked(authenticateAcpAgent).mock.calls[0]!;
    expect(command).toMatch(/wsl(?:\.exe)?$/u);
    expect(args).toContain("Ubuntu");
    expect(args.at(-1)).toContain("BROWSER=");
    expect(args.at(-1)).toContain("cmd.exe /c start");
  });

  it("verifies authentication with a fresh ACP probe", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValueOnce({ authState: "authenticated" });

    await expect(verifyAcpGenericAuthentication(baseInstance)).resolves.toBe(true);
  });

  it("treats missing auth after browser login as incomplete", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValueOnce({ authState: "missing" });

    await expect(verifyAcpGenericAuthentication(baseInstance)).resolves.toBe(false);
  });

  it("forwards preserveEmptyModelEfforts to probeAcpCapabilities when requested", async () => {
    vi.mocked(probeAcpCapabilities).mockResolvedValueOnce({
      models: [{ id: "plain-model", label: "Plain Model" }],
      efforts: ["low", "high"],
      modelEfforts: { "plain-model": [] },
    });
    const adapter = createAcpGenericAdapter(baseInstance, {
      preserveEmptyModelEfforts: true,
    });
    const status = await adapter.detectInstall();
    expect(vi.mocked(probeAcpCapabilities)).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.any(String),
      expect.objectContaining({ preserveEmptyModelEfforts: true }),
    );
    expect(status.capabilities.modelEfforts).toEqual({ "plain-model": [] });
  });

  it("logs out in the requested WSL environment", async () => {
    await logoutAcpGenericInstance(baseInstance, {
      envKind: "wsl",
      wslDistro: "Ubuntu",
    });

    const [command, args] = vi.mocked(logoutAcpAgent).mock.calls[0]!;
    expect(command).toMatch(/wsl(?:\.exe)?$/u);
    expect(args).toContain("Ubuntu");
  });
});
