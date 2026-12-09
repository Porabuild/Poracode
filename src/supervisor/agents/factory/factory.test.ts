import type { AuthMethod } from "@agentclientprotocol/sdk/unstable";
import { describe, expect, it, vi } from "vitest";
import type { ProjectLocation } from "@/shared/contracts";
import {
  createAcpStructuredSession,
  createSharedAcpStructuredSession,
  shutdownSharedAcpProcesses,
  type AcpProbeResult,
} from "../acp";
import { AcpStructuredSession, type AcpExternalSessionUpdateSource } from "../acp/session";
import { primeWslLaunchEnvironment } from "../base";
import { buildAgentRegistry } from "../registry";
import {
  buildFactoryCommand,
  buildFactoryProbeCapabilities,
  extractFactoryModelThoughtLevels,
  FACTORY_ACP_ARGS,
  FACTORY_DISABLE_AUTO_UPDATE_ENV,
  factoryDetectionSpec,
  normalizeFactoryModels,
} from "./detection";
import {
  mapFactoryElicitationResponse,
  projectFactoryElicitationPresentation,
} from "./elicitation";
import { createFactoryAcpRegistryAdapter, createFactoryAdapter } from "./index";
import { FACTORY_ACP_PROMPT_STEERING } from "./promptSteering";

const probeAcpCapabilitiesMock = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<AcpProbeResult | undefined>>(),
);

const acpSessionMocks = vi.hoisted(() => {
  const dedicated = vi.fn<(...args: unknown[]) => unknown>(() => undefined);
  // The shared factory's fourth argument is the adapter overrides; delegate
  // to the dedicated mock so existing call-shape assertions keep working
  // while the shared mock records scope/prepare/unaddressedRequests itself.
  const shared = vi.fn<(...args: unknown[]) => Promise<unknown>>(
    async (command: unknown, input: unknown, _shared: unknown, overrides: unknown) =>
      dedicated(command, input, overrides),
  );
  const shutdown = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {});
  return {
    createAcpStructuredSession: dedicated,
    createSharedAcpStructuredSession: shared,
    shutdownSharedAcpProcesses: shutdown,
  };
});

vi.mock("../acp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp")>()),
  createAcpStructuredSession: acpSessionMocks.createAcpStructuredSession,
  createSharedAcpStructuredSession: acpSessionMocks.createSharedAcpStructuredSession,
  shutdownSharedAcpProcesses: acpSessionMocks.shutdownSharedAcpProcesses,
  probeAcpCapabilities: probeAcpCapabilitiesMock,
}));

describe("Factory Droid detection", () => {
  it("normalizes Factory Droid model rates at the provider boundary", async () => {
    probeAcpCapabilitiesMock.mockResolvedValue({
      models: [
        {
          id: "glm-5.1",
          label: "Droid Core (GLM-5.1)",
          description: "0.55x Factory token rate",
        },
        {
          id: "auto",
          label: "Auto",
          description: "Let Droid choose the best model",
        },
      ],
    });
    const adapter = buildAgentRegistry([
      {
        driver: "acp-generic",
        config: { binary: "droid", args: ["exec", "--output-format", "acp"] },
        id: "factory-droid",
        displayName: "Factory Droid",
      },
    ]).find((candidate) => candidate.kind === "acp-generic:factory-droid")!;
    const status = await adapter.detectInstall();
    expect(status.capabilities.models).toEqual([
      {
        id: "glm-5.1",
        label: "Droid Core (GLM-5.1)",
        description: "0.55x",
        tooltipDescription: "0.55x Factory token rate",
      },
      { id: "auto", label: "Auto", description: "Let Droid choose the best model" },
    ]);
  });

  it("declares the native binary, updater, ACP defaults, and API-key fallback", () => {
    expect(factoryDetectionSpec).toMatchObject({
      kind: "factory",
      label: "Factory Droid",
      binary: "droid",
      update: {
        builtIn: { binary: "droid", args: ["update"] },
        npm: "droid",
      },
      baseSpawnEnv: FACTORY_DISABLE_AUTO_UPDATE_ENV,
    });
    expect(factoryDetectionSpec.capabilities).toMatchObject({
      liveInputMode: "server",
      presentationMode: "gui",
      presentationModes: ["gui"],
      supportsResume: true,
      supportsOneShot: true,
      defaultApprovalPolicy: "auto-high",
      bypassPermissions: { approvalPolicy: "auto-high" },
    });
  });

  it("builds the direct ACP command with automatic updates disabled", () => {
    const location: ProjectLocation = { kind: "windows", path: "C:\\repo" };
    expect(buildFactoryCommand(location, "C:\\bin\\droid.exe")).toMatchObject({
      command: "C:\\bin\\droid.exe",
      args: [...FACTORY_ACP_ARGS],
      cwd: "C:\\repo",
      env: expect.objectContaining(FACTORY_DISABLE_AUTO_UPDATE_ENV),
    });
  });

  it("forwards the shared probe-env merge into the ACP capabilities probe spawn", async () => {
    probeAcpCapabilitiesMock.mockReset();
    probeAcpCapabilitiesMock.mockResolvedValue(undefined);

    const probeEnv = { ...FACTORY_DISABLE_AUTO_UPDATE_ENV, PROBE_ONLY: "1" };
    await factoryDetectionSpec.capabilitiesProbe?.({
      location: { kind: "windows", path: "C:\\repo" },
      executablePath: "C:\\bin\\droid.exe",
      // What detectAgentInstall passes: mergeSpawnEnv(baseSpawnEnv, probeEnv).
      probeEnv,
    });

    // The probe lane honors the single declaration point via ctx.probeEnv
    // instead of hardcoding the constant.
    expect(probeAcpCapabilitiesMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        env: expect.objectContaining(probeEnv),
      }),
    );
  });

  it("extracts Droid per-model reasoning ladders from option metadata", () => {
    expect(
      extractFactoryModelThoughtLevels("claude-fable-5.2", {
        factory: {
          supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
          defaultReasoningEffort: "high",
        },
      }),
    ).toEqual({
      efforts: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "high",
    });
    expect(
      extractFactoryModelThoughtLevels("auto", {
        factory: { supportedReasoningEfforts: ["none"], defaultReasoningEffort: "none" },
      }),
    ).toEqual({ efforts: ["none"], defaultEffort: "none" });
    expect(
      extractFactoryModelThoughtLevels("claude-fable-5.1", {
        factory: {
          supportedReasoningEfforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
          defaultReasoningEffort: "high",
        },
      }),
    ).toEqual({
      efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      defaultEffort: "high",
    });
  });

  it("filters non-string efforts and omits an unusable default", () => {
    expect(
      extractFactoryModelThoughtLevels("model-a", {
        factory: {
          supportedReasoningEfforts: ["low", 42, "", "  ", null, "high"],
          defaultReasoningEffort: 42,
        },
      }),
    ).toEqual({ efforts: ["low", "high"] });
    expect(
      extractFactoryModelThoughtLevels("model-a", {
        factory: { supportedReasoningEfforts: ["low"], defaultReasoningEffort: " " },
      }),
    ).toEqual({ efforts: ["low"] });
  });

  it.each([
    ["absent meta", undefined],
    ["empty meta", {}],
    ["null factory", { factory: null }],
    ["array factory", { factory: ["supportedReasoningEfforts"] }],
    ["primitive factory", { factory: "supportedReasoningEfforts" }],
    ["missing efforts", { factory: { defaultReasoningEffort: "high" } }],
    ["non-array efforts", { factory: { supportedReasoningEfforts: "low" } }],
    ["empty efforts", { factory: { supportedReasoningEfforts: [] } }],
    ["no usable efforts", { factory: { supportedReasoningEfforts: [42, "", null] } }],
  ])("returns undefined for %s", (_label, meta) => {
    expect(extractFactoryModelThoughtLevels("model-a", meta)).toBeUndefined();
  });

  it("wires thought-level extraction into the built-in detection probe", async () => {
    probeAcpCapabilitiesMock.mockReset();
    probeAcpCapabilitiesMock.mockResolvedValue(undefined);
    await factoryDetectionSpec.capabilitiesProbe?.({
      location: { kind: "windows", path: "C:\\repo" },
      executablePath: "C:\\bin\\droid.exe",
      probeEnv: { ...FACTORY_DISABLE_AUTO_UPDATE_ENV },
    });
    expect(probeAcpCapabilitiesMock.mock.calls[0]?.[3]).toMatchObject({
      extractModelThoughtLevels: extractFactoryModelThoughtLevels,
    });
  });

  it("keeps the Factory token rate compact while retaining the full tooltip", () => {
    expect(
      normalizeFactoryModels([
        {
          id: "claude-opus-4-8",
          label: "Opus 4.8",
          description: "0.55x Factory token rate",
        },
        { id: "auto", label: "Auto Model" },
      ]),
    ).toEqual([
      {
        id: "claude-opus-4-8",
        label: "Opus 4.8",
        description: "0.55x",
        tooltipDescription: "0.55x Factory token rate",
      },
      { id: "auto", label: "Auto Model" },
    ]);
  });

  it("maps live ACP models, effort tiers, autonomy modes, and auth", () => {
    const authMethod = {
      id: "device-pairing",
      name: "Sign in with browser",
      type: "agent",
    } as AuthMethod;
    const capabilities = buildFactoryProbeCapabilities({
      models: [{ id: "model-a", label: "Model A", description: "1x Factory token rate" }],
      efforts: ["low", "high"],
      defaultEffort: "high",
      modelEfforts: { "model-a": ["low", "high"] },
      modes: ["agent"],
      approvalPolicies: [
        { id: "normal", label: "Auto (Off)" },
        { id: "auto-high", label: "Auto (High Risk)" },
      ],
      authMethods: [authMethod],
      authState: "authenticated",
    });

    expect(capabilities).toMatchObject({
      models: [
        {
          id: "model-a",
          description: "1x",
          tooltipDescription: "1x Factory token rate",
        },
      ],
      efforts: ["low", "high"],
      defaultEffort: "high",
      modelEfforts: { "model-a": ["low", "high"] },
      approvalPolicies: [
        { id: "normal", label: "Auto (Off)" },
        { id: "auto-high", label: "Auto (High Risk)" },
      ],
      authMethods: [authMethod],
      authState: "authenticated",
    });
  });
});

describe("Factory Droid adapter", () => {
  it.each(["builtin", "registry"])(
    "attaches child transcript support to the %s ACP session",
    async (kind) => {
      const attachExternalSessionUpdateSource =
        vi.fn<(source: AcpExternalSessionUpdateSource) => void>();
      const session = Object.assign(
        Object.create(AcpStructuredSession.prototype) as AcpStructuredSession,
        {
          attachExternalSessionUpdateSource,
        },
      );
      vi.mocked(createAcpStructuredSession).mockReturnValueOnce(session);
      const adapter =
        kind === "builtin"
          ? createFactoryAdapter()
          : createFactoryAcpRegistryAdapter({
              id: "factory-droid",
              driver: "acp-generic",
              config: { binary: "droid", args: ["exec", "--output-format", "acp"] },
            });
      expect(
        await adapter.createStructuredSession?.({
          threadId: "thread-1",
          projectLocation: { kind: "windows", path: "C:\\repo" },
          config: { model: "auto" },
        }),
      ).toBe(session);
      expect(attachExternalSessionUpdateSource).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          onSessionUpdate: expect.any(Function),
          dispose: expect.any(Function),
        }),
      );
      attachExternalSessionUpdateSource.mock.calls[0]![0].dispose();
    },
  );

  it.each(["builtin", "registry"])(
    "wires native steering and elicitation transforms into the %s session",
    async (kind) => {
      const adapter =
        kind === "builtin"
          ? createFactoryAdapter()
          : createFactoryAcpRegistryAdapter({
              id: "factory-droid",
              driver: "acp-generic",
              config: { binary: "droid", args: ["exec", "--output-format", "acp"] },
            });
      await adapter.createStructuredSession?.({
        threadId: "thread-1",
        projectLocation: { kind: "windows", path: "C:\\repo" },
        config: { model: "auto" },
      });
      expect(vi.mocked(createAcpStructuredSession).mock.calls[0]?.[2]).toMatchObject({
        promptSteering: FACTORY_ACP_PROMPT_STEERING,
        projectElicitationPresentation: projectFactoryElicitationPresentation,
        mapElicitationResponse: mapFactoryElicitationResponse,
      });
    },
  );

  it("wires thought-level extraction into the registry adapter probe", async () => {
    probeAcpCapabilitiesMock.mockResolvedValue({ models: [] });
    const adapter = createFactoryAcpRegistryAdapter({
      id: "factory-droid",
      driver: "acp-generic",
      config: { binary: "droid", args: ["exec", "--output-format", "acp"] },
    });
    await adapter.detectInstall();
    expect(probeAcpCapabilitiesMock.mock.calls.at(-1)?.[3]).toMatchObject({
      extractModelThoughtLevels: extractFactoryModelThoughtLevels,
    });
  });

  it("owns Factory skills and projects canonical skills into Droid's native root", () => {
    expect(createFactoryAdapter().skillSupport).toMatchObject({
      roots: [
        { id: "factory", globalPath: ".factory/skills", projectPath: ".factory/skills" },
        { id: "agent", projectPath: ".agent/skills" },
      ],
      projectionRoots: [
        {
          id: "factory",
          globalPath: ".factory/skills",
          projectPath: ".factory/skills",
          linkProjectionFromVersion: "0.56.0",
        },
      ],
      invocation: "slash",
    });
  });

  it("uses Droid's read-only headless path for utility one-shots", () => {
    expect(
      createFactoryAdapter().buildOneShotCommand?.("model-a", "high", "write a title"),
    ).toEqual({
      command: "droid",
      args: ["exec", "--output-format", "text", "--model", "model-a", "--reasoning-effort", "high"],
    });
  });

  it("uses direct ACP for both the launch placeholder and auth handshake", async () => {
    const adapter = createFactoryAdapter();
    expect(
      adapter.buildLaunchArgv({ kind: "windows", path: "C:\\repo" }, { model: "auto" }, ""),
    ).toEqual({
      binary: "droid",
      args: [...FACTORY_ACP_ARGS],
    });
    // The updater opt-out is no longer repeated on the argv: shared runtime
    // applies `baseSpawnEnv` at the ACP session/auth lanes (see
    // baseSpawnEnv.test.ts), so the adapter declares it exactly once.
    expect(adapter.baseSpawnEnv).toEqual(FACTORY_DISABLE_AUTO_UPDATE_ENV);
  });

  it("declares HTTP MCP support Droid never advertises so built-in servers reach it", async () => {
    await createFactoryAdapter().createStructuredSession?.({
      threadId: "thread-1",
      projectLocation: { kind: "windows", path: "C:\\repo" },
      config: { model: "auto" },
    });

    expect(vi.mocked(createAcpStructuredSession).mock.calls[0]?.[2]).toEqual({
      assumedMcpCapabilities: { http: true },
      behavior: { closeOnOrphanTurnInterrupt: true },
      promptSteering: FACTORY_ACP_PROMPT_STEERING,
      projectElicitationPresentation: projectFactoryElicitationPresentation,
      mapElicitationResponse: mapFactoryElicitationResponse,
    });
  });

  it("launches native GUI threads on the shared pooled-process factory", async () => {
    await createFactoryAdapter().createStructuredSession?.({
      threadId: "thread-1",
      projectLocation: { kind: "posix", path: "/project" },
      config: { model: "auto" },
      presentationMode: "gui",
    });

    expect(vi.mocked(createSharedAcpStructuredSession)).toHaveBeenCalledTimes(1);
    const [command, input, shared, overrides] = vi.mocked(createSharedAcpStructuredSession).mock
      .calls[0]!;
    expect(command).toBeDefined();
    expect(input).toMatchObject({ threadId: "thread-1" });
    expect(shared).toMatchObject({ scope: "factory" });
    expect(overrides).toEqual({
      assumedMcpCapabilities: { http: true },
      behavior: { closeOnOrphanTurnInterrupt: true },
      promptSteering: FACTORY_ACP_PROMPT_STEERING,
      projectElicitationPresentation: projectFactoryElicitationPresentation,
      mapElicitationResponse: mapFactoryElicitationResponse,
    });
  });

  it("keeps WSL launches on the dedicated per-thread factory", async () => {
    primeWslLaunchEnvironment("Ubuntu", { shellPath: "/bin/bash", home: "/home/u" });
    await createFactoryAdapter().createStructuredSession?.({
      threadId: "thread-1",
      projectLocation: {
        kind: "wsl",
        distro: "Ubuntu",
        linuxPath: "/home/u/repo",
        uncPath: "\\\\wsl$\\Ubuntu\\home\\u\\repo",
      },
      config: { model: "auto" },
      presentationMode: "gui",
    });

    expect(vi.mocked(createSharedAcpStructuredSession)).not.toHaveBeenCalled();
    expect(vi.mocked(createAcpStructuredSession)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createAcpStructuredSession).mock.calls[0]?.[2]).toEqual({
      assumedMcpCapabilities: { http: true },
      behavior: { closeOnOrphanTurnInterrupt: true },
      promptSteering: FACTORY_ACP_PROMPT_STEERING,
      projectElicitationPresentation: projectFactoryElicitationPresentation,
      mapElicitationResponse: mapFactoryElicitationResponse,
    });
  });

  it("shuts down the shared pool scoped to its own kind", async () => {
    await createFactoryAdapter().shutdown?.();
    expect(vi.mocked(shutdownSharedAcpProcesses)).toHaveBeenCalledExactlyOnceWith("factory");
  });
});
