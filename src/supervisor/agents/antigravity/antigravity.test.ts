import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentStatus, McpServer, ProjectLocation, ThreadConfig } from "@/shared/contracts";
import { EXTRACTION_PROMPT } from "@/supervisor/contextExtractor";
import { createAntigravityAdapter, shouldUseAntigravityPrintPty } from ".";
import { resolveSubagentExecution } from "@/supervisor/crossagentMcp/types";
import { detectAgentInstall, readAgentCommandOutput, type AgentAdapter } from "../base";
import * as antigravityAcp from "./acp";
import { buildAntigravityArgs } from "./argv";
import { antigravityDetectionSpec, defaultAntigravityCapabilities } from "./detection";
import {
  ANTIGRAVITY_KNOWN_MODEL_VARIANTS,
  buildAntigravityAcpModelCapabilities,
  buildAntigravityModelCapabilities,
  detectAntigravityLaunchDialect,
  parseAntigravityEffortsHelp,
  parseAntigravityModelVariantsOutput,
  parseAntigravityModelsOutput,
  probeAntigravityRuntime,
  resolveAntigravityOrchestratorPlanner,
} from "./models";
import { detectAntigravityInvalidSessionRef } from "./session";
import {
  ANTIGRAVITY_TERMINAL_STATUS_RULES,
  detectAntigravityStatusLineState,
  detectAntigravityTerminalStatus,
  syncAntigravityConfigFromTerminalState,
} from "./terminal";

// `detectAgentInstall` probes the real filesystem/spawn environment; the
// subagent-lane test drives it directly to simulate installed/missing CLIs.
vi.mock("../base", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../base")>()),
  detectAgentInstall: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  readAgentCommandOutput: vi.fn<typeof readAgentCommandOutput>(),
}));

function runtimeProbeStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    kind: "antigravity",
    label: "Antigravity",
    installed: true,
    authState: "authenticated",
    acpSessionEstablished: true,
    capabilities: {
      ...defaultAntigravityCapabilities,
      models: [{ id: "gemini-4-argon", label: "Gemini 4 Argon" }],
      modelEfforts: { "gemini-4-argon": ["low", "high"] },
      modelDefaultEfforts: { "gemini-4-argon": "high" },
      presentationMode: "gui",
      presentationModes: ["gui"],
    },
    ...overrides,
  } as AgentStatus;
}

function fakeChatRuntime(
  status: AgentStatus,
  createSession = vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>(
    async () => undefined,
  ),
) {
  return {
    detectInstall: vi.fn<NonNullable<AgentAdapter["detectInstall"]>>(async () => status),
    createStructuredSession: createSession,
    buildAcpAuthCommand: vi.fn<NonNullable<AgentAdapter["buildAcpAuthCommand"]>>(
      async () => undefined,
    ),
    capabilities: status.capabilities,
  } as unknown as AgentAdapter;
}

// Chat has exactly one runtime — the built-in `agy acp` server — so the
// factory produces the same runtime no matter which environment detects it.
function mockRuntimeFactory(cliRuntime: AgentAdapter) {
  return vi.spyOn(antigravityAcp, "createAntigravityAcpRuntime").mockReturnValue(cliRuntime);
}

function mockCliVersion(version: string) {
  vi.mocked(detectAgentInstall).mockResolvedValue({
    kind: "antigravity",
    label: "Antigravity",
    installed: true,
    version,
    authState: "authenticated",
    executablePath: "/bin/agy",
    capabilities: defaultAntigravityCapabilities,
  });
}

describe("Antigravity Chat session delegation", () => {
  it("passes gui sessions to the built-in runtime unchanged", async () => {
    // `agy acp` owns native model/effort config options, so the adapter must
    // not resurrect the legacy registry-only AGY_ACP_DEFAULT_MODEL env
    // workaround — the input reaches the runtime exactly as composed, whether
    // the session is fresh or a resume.
    const createSession = vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>(
      async () => undefined,
    );
    const cliRuntime = fakeChatRuntime(runtimeProbeStatus(), createSession);
    const factory = mockRuntimeFactory(cliRuntime);
    try {
      const adapter = createAntigravityAdapter();
      for (const input of [
        {
          threadId: "initial-model",
          projectLocation: { kind: "posix", path: "/fixture/repo" } as const,
          presentationMode: "gui" as const,
          config: { model: "gemini-4-argon", effort: "low" },
          baseSpawnEnv: { KEEP_ENV: "preserved" },
        },
        {
          threadId: "resume-model",
          projectLocation: { kind: "posix", path: "/fixture/repo" } as const,
          presentationMode: "gui" as const,
          config: { model: "gemini-4-argon", effort: "high" },
          baseSpawnEnv: { KEEP_ENV: "preserved" },
          sessionRef: { providerSessionId: "existing", discoveredAt: "2026-10-18" },
        },
      ]) {
        await adapter.createStructuredSession?.(input);
        expect(createSession).toHaveBeenCalledExactlyOnceWith(input);
        expect(input.baseSpawnEnv).toEqual({ KEEP_ENV: "preserved" });
        createSession.mockClear();
      }
    } finally {
      factory.mockRestore();
    }
  });

  it("returns undefined for terminal presentation without delegating", async () => {
    const createSession = vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>(
      async () => undefined,
    );
    const cliRuntime = fakeChatRuntime(runtimeProbeStatus(), createSession);
    const factory = mockRuntimeFactory(cliRuntime);
    try {
      const adapter = createAntigravityAdapter();
      const result = await adapter.createStructuredSession?.({
        threadId: "terminal-session",
        projectLocation: { kind: "posix", path: "/fixture/repo" },
        presentationMode: "terminal",
        config: { model: "gemini-4-argon" },
      });
      expect(result).toBeUndefined();
      expect(createSession).not.toHaveBeenCalled();
    } finally {
      factory.mockRestore();
    }
  });
});

describe("buildAntigravityArgs", () => {
  const config: ThreadConfig = { model: "Gemini 3.5 Flash" };

  it("omits --model when no model or probed default is selected", () => {
    expect(buildAntigravityArgs({ model: "" }, "hello")).toEqual(["--prompt-interactive", "hello"]);
    expect(buildAntigravityArgs({ model: "auto" }, "hello")).toEqual([
      "--prompt-interactive",
      "hello",
    ]);
    expect(
      buildAntigravityArgs({ model: "auto" }, "hello", undefined, true, "gemini-4-neon"),
    ).toEqual(["--model", "gemini-4-neon", "--prompt-interactive", "hello"]);
  });

  it("passes stable model slugs and efforts as separate agy 1.1.5 flags", () => {
    expect(buildAntigravityArgs({ model: "Gemini 3.5 Flash", effort: "High" }, "hello")).toEqual([
      "--model",
      "gemini-3.5-flash",
      "--effort",
      "high",
      "--prompt-interactive",
      "hello",
    ]);

    expect(buildAntigravityArgs({ model: "Gemini 3.6 Flash", effort: "High" }, "hello")).toEqual([
      "--model",
      "gemini-3.6-flash",
      "--effort",
      "high",
      "--prompt-interactive",
      "hello",
    ]);
    expect(buildAntigravityArgs({ model: "Gemini 3.6 Flash" }, "hello")).toEqual([
      "--model",
      "gemini-3.6-flash",
      "--effort",
      "medium",
      "--prompt-interactive",
      "hello",
    ]);
    expect(buildAntigravityArgs({ model: "nova-code", effort: "Extra High" }, "hello")).toEqual([
      "--model",
      "nova-code",
      "--effort",
      "extra-high",
      "--prompt-interactive",
      "hello",
    ]);
    expect(buildAntigravityArgs({ model: "Gemini 3.6 Flash", effort: "Ultra" }, "hello")).toEqual([
      "--model",
      "gemini-3.6-flash",
      "--effort",
      "ultra",
      "--prompt-interactive",
      "hello",
    ]);
    expect(buildAntigravityArgs({ model: "Claude Opus 4.6", effort: "Thinking" }, "hello")).toEqual(
      ["--model", "claude-opus-4-6-thinking", "--prompt-interactive", "hello"],
    );
    expect(buildAntigravityArgs({ model: "future-reasoner", effort: "Thinking" }, "hello")).toEqual(
      ["--model", "future-reasoner", "--effort", "thinking", "--prompt-interactive", "hello"],
    );
  });

  it("passes --mode auto for the auto approval policy unless plan mode is active", () => {
    expect(
      buildAntigravityArgs(
        { model: "gemini-4-neon", effort: "XHigh", approvalPolicy: "auto" },
        "hi",
      ),
    ).toEqual([
      "--model",
      "gemini-4-neon",
      "--effort",
      "xhigh",
      "--mode",
      "auto",
      "--prompt-interactive",
      "hi",
    ]);
    expect(
      buildAntigravityArgs({ model: "gemini-4-neon", mode: "plan", approvalPolicy: "auto" }, "hi"),
    ).toEqual(["--model", "gemini-4-neon", "--mode", "plan", "--prompt-interactive", "hi"]);
  });

  it("resolves auto configs to the dynamically probed default model when available", () => {
    expect(
      buildAntigravityArgs(
        { model: "auto", effort: "High" },
        "hello",
        undefined,
        true,
        "gemini-4-neon",
      ),
    ).toEqual(["--model", "gemini-4-neon", "--effort", "high", "--prompt-interactive", "hello"]);
  });

  it("normalizes legacy display-string configs to the new flags", () => {
    expect(buildAntigravityArgs({ model: "Gemini 3.5 Flash (Low)" }, "hello")).toEqual([
      "--model",
      "gemini-3.5-flash",
      "--effort",
      "low",
      "--prompt-interactive",
      "hello",
    ]);
  });

  it("uses --conversation when resuming a known conversation", () => {
    expect(buildAntigravityArgs(config, "", "conversation-id")).toEqual([
      "--conversation",
      "conversation-id",
      "--model",
      "gemini-3.5-flash",
      "--effort",
      "medium",
    ]);
  });

  it("maps Poracode bypass and sandbox config to agy flags", () => {
    expect(
      buildAntigravityArgs({ ...config, approvalPolicy: "yolo", sandboxMode: "sandbox" }, ""),
    ).toEqual([
      "--model",
      "gemini-3.5-flash",
      "--effort",
      "medium",
      "--dangerously-skip-permissions",
      "--sandbox",
    ]);
  });

  it("maps the latest agy execution modes", () => {
    expect(buildAntigravityArgs({ ...config, mode: "plan" }, "")).toEqual([
      "--model",
      "gemini-3.5-flash",
      "--effort",
      "medium",
      "--mode",
      "plan",
    ]);
    expect(buildAntigravityArgs({ ...config, approvalPolicy: "accept-edits" }, "")).toEqual([
      "--model",
      "gemini-3.5-flash",
      "--effort",
      "medium",
      "--mode",
      "accept-edits",
    ]);
  });
});

describe("Antigravity Orchestrator effort", () => {
  const raw = [
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
    "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
    "gemini-4-carbon-low\tGemini 4 Carbon (Low)",
    "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
    "gemini-pro-orchestrator\tOrchestrator (Carbon)",
    "gemini-pro-orchestrator-argon\tOrchestrator (Argon)",
  ].join("\n");
  const capabilities = buildAntigravityModelCapabilities(parseAntigravityModelVariantsOutput(raw));
  const resolvePlanner = (modelId: string) =>
    resolveAntigravityOrchestratorPlanner(capabilities, modelId);

  it("offers each Orchestrator row its planner family's efforts", () => {
    expect(capabilities.modelEfforts).toMatchObject({
      "gemini-pro-orchestrator-neon": ["Low", "Medium", "High", "XHigh"],
      "gemini-pro-orchestrator": ["Low", "Medium"],
      // No `Gemini 4 Argon` in the catalog, so no planner effort to set.
      "gemini-pro-orchestrator-argon": [],
    });
    expect(resolvePlanner("gemini-4-neon")).toBeUndefined();
  });

  it("sets Orchestrator effort through the session-only planner setting", () => {
    expect(
      buildAntigravityArgs(
        { model: "gemini-pro-orchestrator-neon", effort: "medium" },
        "",
        undefined,
        true,
        undefined,
        resolvePlanner,
      ),
    ).toEqual([
      "--model",
      "gemini-pro-orchestrator-neon",
      "--settings",
      JSON.stringify({ orchestrator: { planner: "Gemini 4 Neon (Medium)" } }),
    ]);
  });

  it("drops an effort the Orchestrator planner does not offer instead of passing --effort", () => {
    expect(
      buildAntigravityArgs(
        { model: "gemini-pro-orchestrator", effort: "XHigh" },
        "",
        undefined,
        true,
        undefined,
        resolvePlanner,
      ),
    ).toEqual(["--model", "gemini-pro-orchestrator"]);
  });

  it("keeps --effort for ordinary models", () => {
    expect(
      buildAntigravityArgs(
        { model: "gemini-4-neon", effort: "Low" },
        "",
        undefined,
        true,
        undefined,
        resolvePlanner,
      ),
    ).toEqual(["--model", "gemini-4-neon", "--effort", "low"]);
  });
});

describe("createAntigravityAdapter", () => {
  const project: ProjectLocation = {
    kind: "windows",
    path: "C:\\demo",
  };

  it("declares the real agy binary and permission override capability", () => {
    const adapter = createAntigravityAdapter();

    expect(adapter.kind).toBe("antigravity");
    expect(adapter.binary).toBe("agy");
    expect(adapter.baseSpawnEnv).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
    expect(antigravityDetectionSpec.baseSpawnEnv).toEqual(adapter.baseSpawnEnv);
    expect(adapter.update).toEqual({
      builtIn: { binary: "agy", args: ["update"] },
      latestVersionUrls: [
        "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json",
      ],
    });
    // Models and efforts are discovered dynamically from `agy models` / `agy acp`;
    // default capabilities must never seed hardcoded models.
    expect(adapter.capabilities.models).toEqual([]);
    expect(adapter.capabilities.efforts).toEqual([]);
    expect(adapter.capabilities.defaultEffort).toBeUndefined();
    expect(adapter.capabilities.modelEfforts).toEqual({});
    expect(adapter.capabilities.approvalPolicies.map((policy) => policy.id)).toEqual([
      "default",
      "accept-edits",
      "auto",
      "yolo",
    ]);
    expect(adapter.skillSupport?.roots).toEqual([
      {
        id: "antigravity",
        label: "Antigravity",
        globalPath: ".gemini/config/skills",
        projectPath: ".agent/skills",
      },
      {
        id: "agents",
        label: "Shared agent skills",
        globalPath: ".agents/skills",
        projectPath: ".agents/skills",
      },
    ]);
    expect(adapter.skillSupport?.precedence?.global).toEqual(["antigravity", "agents"]);
    expect(adapter.capabilities.modes).toEqual(["agent", "plan"]);
    expect(adapter.capabilities.defaultApprovalPolicy).toBe("yolo");
    expect(adapter.defaultOneShotModel).toBe("");
    expect(adapter.allowsImplicitOneShotModel).toBe(true);
  });

  it("advertises a terminal login method and bare-agy login command", async () => {
    // `agy` has no `agy login` subcommand — the bare binary is the login path.
    expect(antigravityDetectionSpec.loginCommand).toBe("agy");

    // executablePath undefined → probeAntigravityModels short-circuits without
    // spawning, but the login method must still be advertised so the Settings
    // UI renders the Login/Re-login button.
    const result = await antigravityDetectionSpec.capabilitiesProbe?.({
      location: project,
      executablePath: undefined,
    });
    expect(result?.authMethods).toEqual([
      { type: "terminal", id: "antigravity-login", name: "Antigravity login", args: [] },
    ]);
    // No non-interactive `agy logout` exists, so the spec must NOT advertise
    // logout — that would render a Logout button the UI cannot fulfill (the UI
    // then correctly shows "Re-login" when authenticated instead).
    expect(result?.authLogoutSupported).toBeUndefined();
  });

  it("wires Chat auth dispatch while keeping logout unsupported", () => {
    const adapter = createAntigravityAdapter();

    expect(adapter.buildAcpAuthCommand).toBeTypeOf("function");
    expect(adapter.buildAcpLogoutCommand).toBeUndefined();
  });

  it("uses the built-in agy acp runtime on CLI 1.5.4+", async () => {
    const createSession = vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>(
      async () => undefined,
    );
    const cliRuntime = fakeChatRuntime(runtimeProbeStatus(), createSession);
    const factory = mockRuntimeFactory(cliRuntime);
    mockCliVersion("1.5.4");
    try {
      const adapter = createAntigravityAdapter();
      // The only runtime ever constructed is the synthetic built-in instance:
      // `agy acp` with Chat conversations in the antigravity-acp data root.
      expect(factory).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          id: "antigravity-cli-acp",
          config: expect.objectContaining({
            binary: "agy",
            args: ["acp", "--app-data-dir", "antigravity-acp"],
          }),
        }),
      );
      const status = await adapter.detectInstall({ envKind: "windows" });
      expect(cliRuntime.detectInstall).toHaveBeenCalledOnce();
      expect(status.runtimeVariants?.acp?.installed).toBe(true);
      expect(status.capabilities.presentationModes).toEqual(["terminal", "gui"]);

      const input = {
        threadId: "builtin-runtime",
        projectLocation: project,
        presentationMode: "gui" as const,
        config: { model: "gemini-4-argon", effort: "low" },
        baseSpawnEnv: { KEEP_ENV: "preserved" },
      };
      await adapter.createStructuredSession?.(input);
      // Built-in agy acp owns native model/effort config options; the legacy
      // registry-only AGY_ACP_DEFAULT_MODEL harness workaround must not leak in.
      expect(createSession).toHaveBeenCalledExactlyOnceWith(input);
    } finally {
      factory.mockRestore();
    }
  });

  it("serves every environment from the single built-in runtime", async () => {
    const createSession = vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>(
      async () => undefined,
    );
    const cliRuntime = fakeChatRuntime(runtimeProbeStatus(), createSession);
    const factory = mockRuntimeFactory(cliRuntime);
    mockCliVersion("1.5.18");
    try {
      const adapter = createAntigravityAdapter();
      await adapter.detectInstall({ envKind: "windows" });
      await adapter.detectInstall({ envKind: "wsl", wslDistro: "Ubuntu" });

      await adapter.createStructuredSession?.({
        threadId: "native-runtime",
        projectLocation: project,
        presentationMode: "gui",
        config: { model: "gemini-4-argon" },
      });
      await adapter.createStructuredSession?.({
        threadId: "wsl-runtime",
        projectLocation: {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/home/me/project",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\me\\project",
        },
        presentationMode: "gui",
        config: { model: "gemini-4-argon" },
      });

      // One runtime instance is constructed at adapter creation; both
      // environments probe and delegate through it — there is no per-environment
      // runtime selection anymore, only per-environment capability snapshots.
      expect(factory).toHaveBeenCalledOnce();
      expect(cliRuntime.detectInstall).toHaveBeenCalledTimes(2);
      expect(createSession).toHaveBeenCalledTimes(2);
      expect(createSession.mock.calls[0]?.[0]?.threadId).toBe("native-runtime");
      expect(createSession.mock.calls[1]?.[0]?.threadId).toBe("wsl-runtime");
    } finally {
      factory.mockRestore();
    }
  });

  it.each(["1.4.9", "1.5.3"])("offers no Chat runtime on pre-1.5.4 agy %s", async (version) => {
    const cliRuntime = fakeChatRuntime(runtimeProbeStatus());
    const factory = mockRuntimeFactory(cliRuntime);
    mockCliVersion(version);
    try {
      const adapter = createAntigravityAdapter();
      const status = await adapter.detectInstall();
      // The built-in server only exists on agy 1.5.4+, and there is no
      // registry fallback lane — the probe is never attempted and Chat is
      // simply unavailable until the user upgrades.
      expect(cliRuntime.detectInstall).not.toHaveBeenCalled();
      expect(status.runtimeVariants?.acp?.installed).toBe(false);
      expect(status.capabilities.presentationModes).toEqual(["terminal"]);
    } finally {
      factory.mockRestore();
    }
  });

  it("keeps a signed-out built-in runtime so the user can sign in through Chat", async () => {
    const createSession = vi.fn<NonNullable<AgentAdapter["createStructuredSession"]>>(
      async () => undefined,
    );
    const cliRuntime = fakeChatRuntime(
      runtimeProbeStatus({ acpSessionEstablished: false, authState: "missing" }),
      createSession,
    );
    const factory = mockRuntimeFactory(cliRuntime);
    mockCliVersion("1.5.18");
    try {
      const adapter = createAntigravityAdapter();
      const status = await adapter.detectInstall({ envKind: "windows" });
      expect(status.runtimeVariants?.acp?.installed).toBe(true);
      expect(status.runtimeVariants?.acp?.authState).toBe("missing");

      await adapter.createStructuredSession?.({
        threadId: "builtin-signed-out",
        projectLocation: project,
        presentationMode: "gui",
        config: { model: "gemini-4-argon" },
      });
      expect(createSession).toHaveBeenCalledOnce();
    } finally {
      factory.mockRestore();
    }
  });

  it("offers no Chat runtime when the built-in server probe is not viable", async () => {
    const cliRuntime = fakeChatRuntime(
      runtimeProbeStatus({ acpSessionEstablished: false, authState: "unknown" }),
    );
    const factory = mockRuntimeFactory(cliRuntime);
    mockCliVersion("1.5.18");
    try {
      const adapter = createAntigravityAdapter();
      const status = await adapter.detectInstall();
      // The probe ran (agy is new enough) but the server could not establish a
      // session for a non-auth reason — with no fallback lane, Chat stays
      // unavailable even though the runtime binary exists.
      expect(cliRuntime.detectInstall).toHaveBeenCalledOnce();
      expect(status.runtimeVariants?.acp?.installed).toBe(false);
      expect(status.capabilities.presentationModes).toEqual(["terminal"]);
    } finally {
      factory.mockRestore();
    }
  });

  it("builds project-bound agy launch, resume, and one-shot commands", () => {
    const adapter = createAntigravityAdapter();
    const config: ThreadConfig = { model: "Gemini 3.5 Flash" };

    expect(adapter.buildLaunchArgv(project, config, "hi")).toMatchObject({
      binary: "agy",
      args: ["--new-project", "--model", "Gemini 3.5 Flash (Medium)", "--prompt-interactive", "hi"],
    });
    expect(
      adapter.buildResumeArgv(project, config, "next", {
        providerSessionId: "conversation-id",
        discoveredAt: "2026-05-20T00:00:00.000Z",
      }),
    ).toMatchObject({
      binary: "agy",
      args: [
        "--conversation",
        "conversation-id",
        "--model",
        "Gemini 3.5 Flash (Medium)",
        "--prompt-interactive",
        "next",
      ],
    });
    expect(adapter.buildOneShotCommand?.("Gemini 3.5 Flash", undefined, "summarize")).toEqual({
      command: "agy",
      args: ["--model", "Gemini 3.5 Flash (Medium)", "-p", "summarize"],
      stdin: "",
      // Isolate the cwd so the one-shot's last_conversations.json[cwd] write
      // can't be mistaken for the real interactive session (see index.ts).
      isolateCwd: true,
      // Retain PTY compatibility with older installed agy versions.
      pty: true,
    });
    expect(adapter.buildOneShotCommand?.("Gemini 3.5 Flash", "Low", "summarize")).toEqual({
      command: "agy",
      args: ["--model", "Gemini 3.5 Flash (Low)", "-p", "summarize"],
      stdin: "",
      isolateCwd: true,
      pty: true,
    });
  });

  it("builds direct context extraction for a resumed conversation", () => {
    const adapter = createAntigravityAdapter();

    expect(
      adapter.buildContextExtractionCommand?.(
        {
          providerSessionId: "conversation-id",
          discoveredAt: "2026-05-20T00:00:00.000Z",
        },
        project,
        "Gemini 3.1 Pro (High)",
      ),
    ).toEqual({
      command: "agy",
      args: [
        "--conversation",
        "conversation-id",
        "--model",
        "Gemini 3.1 Pro (High)",
        "-p",
        EXTRACTION_PROMPT,
      ],
      stdin: "",
    });
  });

  it("does not project custom MCP servers into workspace config", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "antigravity-mcp-"));
    try {
      const location = { kind: "windows", path: projectDir } as ProjectLocation;
      const config: ThreadConfig = { model: "Gemini 3.5 Flash" };
      const server = {
        id: "vercel",
        name: "Vercel",
        description: "",
        enabled: true,
        timeoutMs: 30_000,
        transport: { type: "http", url: "https://mcp.vercel.com", headers: {} },
      } satisfies McpServer;
      const adapter = createAntigravityAdapter();

      await adapter.buildLaunchArgv(location, config, "", undefined, { mcpServers: [server] });
      await adapter.buildResumeArgv(
        location,
        config,
        "",
        {
          providerSessionId: "conversation-id",
          discoveredAt: "2026-05-20T00:00:00.000Z",
        },
        { mcpServers: [server] },
      );

      expect(existsSync(join(projectDir, ".agents", "mcp_config.json"))).toBe(false);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("builds a subagent one-shot command with the headless permission bypass", () => {
    const adapter = createAntigravityAdapter();
    const cmd = adapter.buildSubagentOneShotCommand?.({
      model: "Gemini 3.5 Flash",
      effort: "High",
      prompt: "implement it",
      location: project,
    });
    expect(cmd).toEqual({
      command: "agy",
      args: [
        "--new-project",
        "--model",
        "Gemini 3.5 Flash (High)",
        "--dangerously-skip-permissions",
        "-p",
        "implement it",
      ],
      stdin: "",
      pty: true,
    });
    // A subagent child must NOT isolate the cwd — it works in the real repo.
    expect(cmd).not.toHaveProperty("isolateCwd");
  });

  it("keeps the one-shot subagent lane only while the CLI runtime is detected", async () => {
    // The lane runs `agy`; when detection says the CLI is absent the adapter
    // must fall back to the structured lane instead of registering a child
    // that fails at spawn. Neither detection path below reaches agy 1.5.4, so
    // the real built-in server probe never runs and no `agy` binary is needed.
    vi.mocked(detectAgentInstall).mockResolvedValue({
      kind: "antigravity",
      label: "Antigravity",
      installed: false,
      authState: "missing",
      capabilities: defaultAntigravityCapabilities,
    });
    const adapter = createAntigravityAdapter();
    await adapter.detectInstall();
    expect(resolveSubagentExecution(adapter)).toBe("structured");

    vi.mocked(detectAgentInstall).mockResolvedValue({
      kind: "antigravity",
      label: "Antigravity",
      installed: true,
      version: "1.2.0",
      authState: "authenticated",
      executablePath: "/bin/agy",
      capabilities: defaultAntigravityCapabilities,
    });
    await adapter.detectInstall();
    expect(resolveSubagentExecution(adapter)).toBe("one-shot");
  });

  it("prefers the structured Chat lane once the ACP runtime is detected", async () => {
    // `agy -p` cannot forward permissions or take steering mid-run, so a
    // machine whose built-in Chat runtime probes viable must hand subagents
    // to Chat rather than the CLI one-shot.
    const cliRuntime = fakeChatRuntime(runtimeProbeStatus());
    const factory = mockRuntimeFactory(cliRuntime);
    mockCliVersion("1.5.18");
    try {
      const adapter = createAntigravityAdapter();

      const status = await adapter.detectInstall();
      expect(status.runtimeVariants?.acp?.installed).toBe(true);
      expect(resolveSubagentExecution(adapter)).toBe("structured");
    } finally {
      factory.mockRestore();
    }
  });

  it("leaves Home launches on agy's projectless default", async () => {
    const home: ProjectLocation = { kind: "windows", path: "C:\\Users\\demo" };
    const adapter = createAntigravityAdapter();
    const config: ThreadConfig = { model: "Gemini 3.5 Flash" };

    expect((await adapter.buildLaunchArgv(home, config, "hi")).args).not.toContain("--new-project");
    expect(
      adapter.buildSubagentOneShotCommand?.({
        model: "Gemini 3.5 Flash",
        prompt: "inspect the machine",
        location: home,
      })?.args,
    ).not.toContain("--new-project");
  });

  it("binds linked-worktree launches and subagents to a dedicated agy project", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "poracode-antigravity-worktree-"));
    writeFileSync(join(projectDir, ".git"), "gitdir: /repo/.git/worktrees/feature\n");
    const location: ProjectLocation = { kind: "posix", path: projectDir };
    const adapter = createAntigravityAdapter();
    const config: ThreadConfig = { model: "Gemini 3.5 Flash" };

    try {
      expect((await adapter.buildLaunchArgv(location, config, "hi")).args[0]).toBe("--new-project");
      expect(
        (
          await adapter.buildResumeArgv(location, config, "continue", {
            providerSessionId: "conversation-id",
            discoveredAt: "2026-08-12T00:00:00.000Z",
          })
        ).args,
      ).not.toContain("--new-project");
      expect(
        adapter.buildSubagentOneShotCommand?.({
          model: "Gemini 3.5 Flash",
          prompt: "implement it",
          location,
        })?.args[0],
      ).toBe("--new-project");
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});

describe("Agy launch feature detection", () => {
  it("probes live models and stderr --help dynamically via readAgentCommandOutput", async () => {
    const location: ProjectLocation = { kind: "posix", path: "/fixture/repo" };
    vi.mocked(readAgentCommandOutput).mockImplementation(async (_loc, _exe, args) => {
      if (args[0] === "models") {
        return {
          ok: true,
          stdout: [
            "gemini-4-neon-high\tGemini 4 Neon (High)",
            "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
            "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
            "gemini-4-neon-low\tGemini 4 Neon (Low)",
            "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
            "future-model-max\tFuture Model (Max)",
          ].join("\n"),
          stderr: "⠋ Fetching available models...\r",
        };
      }
      if (args[0] === "--help") {
        return {
          ok: true,
          stdout: "",
          stderr: [
            "Usage of agy:",
            "  --model string",
            "        Model to use",
            "  --effort string",
            "        Reasoning effort (low|medium|high|xhigh|max)",
          ].join("\n"),
        };
      }
      return { ok: false, stdout: "", stderr: "" };
    });

    const probe = await probeAntigravityRuntime({
      location,
      executablePath: "/usr/local/bin/agy",
      probeEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    });

    expect(probe.dialect).toEqual({ separateModelEffort: true });
    expect(probe.capabilities?.models).toEqual([
      { id: "gemini-4-neon", label: "Gemini 4 Neon", description: "Google DeepMind" },
      {
        id: "gemini-pro-orchestrator-neon",
        label: "Orchestrator (Neon)",
        description: "Google DeepMind",
      },
      { id: "future-model", label: "Future Model" },
    ]);
    expect(probe.capabilities?.modelEfforts).toEqual({
      "gemini-4-neon": ["Low", "Medium", "High", "XHigh"],
      // Orchestrator effort is its planner's: Gemini 4 Neon.
      "gemini-pro-orchestrator-neon": ["Low", "Medium", "High", "XHigh"],
      "future-model": ["Max"],
    });
    expect(probe.capabilities?.defaultEffort).toBe("Medium");
    expect(vi.mocked(readAgentCommandOutput)).toHaveBeenCalledWith(
      location,
      "/usr/local/bin/agy",
      ["models"],
      expect.objectContaining({
        env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
        posixCwd: expect.any(String),
      }),
    );
    expect(vi.mocked(readAgentCommandOutput)).toHaveBeenCalledWith(
      location,
      "/usr/local/bin/agy",
      ["--help"],
      expect.objectContaining({
        env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
        posixCwd: expect.any(String),
      }),
    );
  });

  it("sets defaultOneShotModel dynamically from the first detected CLI model", async () => {
    vi.mocked(detectAgentInstall).mockResolvedValue({
      kind: "antigravity",
      label: "Antigravity",
      installed: true,
      version: "1.5.18",
      authState: "authenticated",
      executablePath: "/bin/agy",
      capabilities: {
        ...defaultAntigravityCapabilities,
        models: [
          { id: "gemini-4-neon", label: "Gemini 4 Neon" },
          { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
        ],
        modelEfforts: {
          "gemini-4-neon": ["Low", "Medium", "High", "XHigh"],
          "claude-opus-5-5": ["Low", "Medium", "High"],
        },
        defaultEffort: "Medium",
      },
    });
    const cliRuntime = fakeChatRuntime(runtimeProbeStatus());
    const factory = mockRuntimeFactory(cliRuntime);
    try {
      const adapter = createAntigravityAdapter();
      expect(adapter.defaultOneShotModel).toBe("");
      await adapter.detectInstall({ envKind: "posix" });
      expect(adapter.defaultOneShotModel).toBe("gemini-4-neon");
    } finally {
      factory.mockRestore();
    }
  });

  it("discovers the 1.3.6 catalog and launches its models with separate effort flags", () => {
    const raw = [
      "gemini-4-argon-medium\tGemini 4 Argon (Medium)",
      "gemini-4-argon-high\tGemini 4 Argon (High)",
      "gemini-4-argon-low\tGemini 4 Argon (Low)",
      "gemini-3.8-flash-high\tGemini 3.8 Flash (High)",
      "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
      "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
      "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
    ].join("\n");
    const help = "--model Model\n--effort Reasoning effort (low|medium|high|xhigh|max)";
    const capabilities = buildAntigravityModelCapabilities(
      parseAntigravityModelVariantsOutput(raw, parseAntigravityEffortsHelp(help)),
    );

    expect(detectAntigravityLaunchDialect(help, raw).separateModelEffort).toBe(true);
    expect(capabilities.models.map((model) => model.id)).toEqual([
      "gemini-4-argon",
      "gemini-3.8-flash",
      "claude-opus-5-5",
    ]);
    expect(capabilities.modelEfforts).toEqual({
      "gemini-4-argon": ["Low", "Medium", "High"],
      "gemini-3.8-flash": ["High"],
      "claude-opus-5-5": ["Low", "Medium", "High"],
    });
    expect(buildAntigravityArgs({ model: capabilities.models[0]!.id, effort: "High" }, "")).toEqual(
      ["--model", "gemini-4-argon", "--effort", "high"],
    );
  });

  it("parses the 1.5.21 catalog including XHigh effort and Orchestrator display labels", () => {
    const raw = [
      "\r⠋ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)",
      "gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)",
      "gemini-4-neon-medium           Gemini 4 Neon (Medium)",
      "gemini-4-neon-low              Gemini 4 Neon (Low)",
      "gemini-4-carbon-medium         Gemini 4 Carbon (Medium)",
      "gemini-4-carbon-high           Gemini 4 Carbon (High)",
      "gemini-4-carbon-low            Gemini 4 Carbon (Low)",
      "gemini-4-hydrogen-high         Gemini 4 Hydrogen (High)",
      "gemini-4-hydrogen-xhigh        Gemini 4 Hydrogen (XHigh)",
      "gemini-4-hydrogen-medium       Gemini 4 Hydrogen (Medium)",
      "gemini-4-hydrogen-low          Gemini 4 Hydrogen (Low)",
      "gemini-pro-orchestrator-neon   Orchestrator (Neon)",
      "gemini-pro-orchestrator        Orchestrator (Carbon)",
      "gemini-pro-orchestrator-argon  Orchestrator (Argon)",
      "claude-opus-5-5-low            Claude Opus 5.5 (Low)",
      "claude-opus-5-5-medium         Claude Opus 5.5 (Medium)",
      "claude-opus-5-5-high           Claude Opus 5.5 (High)",
      "claude-sonnet-5-5-low          Claude Sonnet 5.5 (Low)",
      "claude-sonnet-5-5-medium       Claude Sonnet 5.5 (Medium)",
      "claude-sonnet-5-5-high         Claude Sonnet 5.5 (High)",
    ].join("\n");
    const help = "--model Model\n--effort Reasoning effort (low|medium|high|xhigh|max)";
    const capabilities = buildAntigravityModelCapabilities(
      parseAntigravityModelVariantsOutput(raw, parseAntigravityEffortsHelp(help)),
    );

    expect(capabilities.models).toEqual([
      { id: "gemini-4-neon", label: "Gemini 4 Neon", description: "Google DeepMind" },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon", description: "Google DeepMind" },
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", description: "Google DeepMind" },
      {
        id: "gemini-pro-orchestrator-neon",
        label: "Orchestrator (Neon)",
        description: "Google DeepMind",
      },
      {
        id: "gemini-pro-orchestrator",
        label: "Orchestrator (Carbon)",
        description: "Google DeepMind",
      },
      {
        id: "gemini-pro-orchestrator-argon",
        label: "Orchestrator (Argon)",
        description: "Google DeepMind",
      },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", description: "Anthropic" },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", description: "Anthropic" },
    ]);
    expect(capabilities.modelEfforts).toEqual({
      "gemini-4-neon": ["Low", "Medium", "High", "XHigh"],
      "gemini-4-carbon": ["Low", "Medium", "High"],
      "gemini-4-hydrogen": ["Low", "Medium", "High", "XHigh"],
      "gemini-pro-orchestrator-neon": ["Low", "Medium", "High", "XHigh"],
      "gemini-pro-orchestrator": ["Low", "Medium", "High"],
      "gemini-pro-orchestrator-argon": [],
      "claude-opus-5-5": ["Low", "Medium", "High"],
      "claude-sonnet-5-5": ["Low", "Medium", "High"],
    });
    expect(buildAntigravityArgs({ model: "gemini-4-neon", effort: "XHigh" }, "")).toEqual([
      "--model",
      "gemini-4-neon",
      "--effort",
      "xhigh",
    ]);
  });

  it("uses the probed 1.1.5 flag dialect instead of relying only on semver", () => {
    expect(
      detectAntigravityLaunchDialect(
        [
          "  --effort  Reasoning effort (low|medium|high)",
          "  --model   Model for the current CLI session",
          "  --print-timeout  Timeout for print mode wait",
        ].join("\n"),
        "gemini-3.6-flash-high\ngemini-3.6-flash-medium",
      ),
    ).toEqual({ separateModelEffort: true });

    expect(
      detectAntigravityLaunchDialect(
        "  --model  Model for the current CLI session",
        "Gemini 3.5 Flash (Medium)",
      ),
    ).toEqual({ separateModelEffort: false });
  });

  it("keeps PTY compatibility only for pre-1.1.1 or unknown versions", () => {
    expect(shouldUseAntigravityPrintPty(undefined)).toBe(true);
    expect(shouldUseAntigravityPrintPty("1.1.0")).toBe(true);
    expect(shouldUseAntigravityPrintPty("1.1.1")).toBe(false);
    expect(shouldUseAntigravityPrintPty("1.1.5")).toBe(false);
  });
});

describe("Agy terminal config synchronization", () => {
  const capabilities = {
    models: [
      { id: "gemini-3.6-flash", label: "Gemini 3.6 Flash" },
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
    ],
    modelEfforts: {
      "gemini-3.6-flash": ["Low", "Medium", "High"],
      "claude-sonnet-4-6": [],
    },
  };

  it("parses the built-in model, effort, and mode status segments", () => {
    expect(
      detectAntigravityStatusLineState("\t plan · Gemini 3.6 Flash · medium\r", capabilities),
    ).toEqual({ model: "gemini-3.6-flash", effort: "Medium", mode: "plan" });
    expect(
      detectAntigravityStatusLineState(" accept-edits · Gemini 3.6 Flash · low\r", capabilities),
    ).toEqual({ model: "gemini-3.6-flash", effort: "Low", mode: "accept-edits" });
    expect(
      detectAntigravityStatusLineState(" auto · Gemini 3.6 Flash · medium\r", capabilities),
    ).toEqual({ model: "gemini-3.6-flash", effort: "Medium", mode: "auto" });
    expect(detectAntigravityStatusLineState(" Gemini 3.6 Flash · high\r", capabilities)).toEqual({
      model: "gemini-3.6-flash",
      effort: "High",
      mode: "default",
    });
    expect(
      detectAntigravityTerminalStatus("◇ Ready\n auto · Gemini 3.6 Flash · medium", capabilities),
    ).toMatchObject({
      status: "idle",
      model: "gemini-3.6-flash",
      effort: "Medium",
      planMode: false,
      approvalPolicy: "auto",
    });
  });

  it("does not infer a mode from an ambiguous customized status line", () => {
    expect(
      detectAntigravityStatusLineState("main · Gemini 3.6 Flash · high", capabilities),
    ).toEqual({ model: "gemini-3.6-flash", effort: "High" });
  });

  it("adds config fields to corroborated terminal hints", () => {
    expect(
      detectAntigravityTerminalStatus("◇ Ready\n plan · Gemini 3.6 Flash · medium", capabilities),
    ).toMatchObject({
      status: "idle",
      model: "gemini-3.6-flash",
      effort: "Medium",
      planMode: true,
      approvalPolicy: "default",
    });
  });

  it("updates model, effort, and execution mode without acting on absent mode data", () => {
    expect(
      syncAntigravityConfigFromTerminalState(
        {
          config: {
            model: "gemini-3.6-flash",
            effort: "High",
            mode: "plan",
            approvalPolicy: "default",
          },
          previousStatus: "idle",
          previousAttention: "none",
          hint: {
            status: "idle",
            attention: "none",
            model: "gemini-3.6-flash",
            effort: "Low",
            planMode: false,
            approvalPolicy: "accept-edits",
          },
        },
        capabilities,
      ),
    ).toEqual({
      model: "gemini-3.6-flash",
      effort: "Low",
      mode: undefined,
      approvalPolicy: "accept-edits",
    });

    expect(
      syncAntigravityConfigFromTerminalState(
        {
          config: { model: "gemini-3.6-flash", effort: "High", mode: "plan" },
          previousStatus: "idle",
          previousAttention: "none",
          hint: { status: "idle", attention: "none", effort: "Medium" },
        },
        capabilities,
      ),
    ).toEqual({ model: "gemini-3.6-flash", effort: "Medium", mode: "plan" });
  });

  it("clears an incompatible effort when switching to a model without efforts", () => {
    expect(
      syncAntigravityConfigFromTerminalState(
        {
          config: { model: "gemini-3.6-flash", effort: "High" },
          previousStatus: "idle",
          previousAttention: "none",
          hint: {
            status: "idle",
            attention: "none",
            model: "claude-sonnet-4-6",
          },
        },
        capabilities,
      ),
    ).toEqual({ model: "claude-sonnet-4-6", effort: undefined });
  });
});

describe("parseAntigravityModelsOutput", () => {
  it("collapses ACP model variants into base models with separate efforts", () => {
    const capabilities = buildAntigravityAcpModelCapabilities([
      { id: "gemini-4-argon-high", label: "Argon 4 (High)" },
      { id: "gemini-4-argon-medium", label: "Argon 4 (Medium)" },
      { id: "gemini-4-argon-low", label: "Argon 4 (Low)" },
      { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)" },
      { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" },
      { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
      { id: "gemini-3.7-flash-high", label: "Gemini 3.7 Flash High" },
      { id: "gemini-3.7-flash-medium", label: "Gemini 3.7 Flash Medium" },
      { id: "gemini-3.7-flash-low", label: "Gemini 3.7 Flash Low" },
      { id: "gemini-3.6-flash-high", label: "Gemini 3.6 Flash High" },
      { id: "gemini-3.6-flash-medium", label: "Gemini 3.6 Flash Medium" },
      { id: "gemini-3.6-flash-low", label: "Gemini 3.6 Flash Low" },
      { id: "gemini-3-flash-agent", label: "Gemini 3.5 Flash High" },
      { id: "gemini-3.5-flash-low", label: "Gemini 3.5 Flash Medium" },
      { id: "gemini-3.5-flash-extra-low", label: "Gemini 3.5 Flash Low" },
      { id: "gemini-pro-agent", label: "Gemini 3.1 Pro High" },
      { id: "gemini-3.1-pro-low", label: "Gemini 3.1 Pro Low" },
    ]);

    expect(capabilities).toEqual({
      models: [
        {
          id: "gemini-4-argon",
          label: "Argon 4",
          description: "Google DeepMind",
        },
        {
          id: "gemini-3.8-flash",
          label: "Gemini 3.8 Flash",
          description: "Google DeepMind",
        },
        {
          id: "gemini-3.7-flash",
          label: "Gemini 3.7 Flash",
          description: "Google DeepMind",
        },
        {
          id: "gemini-3.6-flash",
          label: "Gemini 3.6 Flash",
          description: "Google DeepMind",
        },
        {
          id: "gemini-3.5-flash",
          label: "Gemini 3.5 Flash",
          description: "Google DeepMind",
        },
        {
          id: "gemini-3.1-pro",
          label: "Gemini 3.1 Pro",
          description: "Google DeepMind",
        },
      ],
      efforts: [],
      modelEfforts: {
        "gemini-4-argon": ["Low", "Medium", "High"],
        "gemini-3.8-flash": ["Low", "Medium", "High"],
        "gemini-3.7-flash": ["Low", "Medium", "High"],
        "gemini-3.6-flash": ["Low", "Medium", "High"],
        "gemini-3.5-flash": ["Low", "Medium", "High"],
        "gemini-3.1-pro": ["Low", "High"],
      },
      defaultEffort: "Medium",
    });
  });

  it("parses JSON model objects into variants", () => {
    expect(
      parseAntigravityModelVariantsOutput(
        JSON.stringify({
          models: [
            {
              id: "Gemini 3.5 Flash (Medium)",
              label: "Gemini 3.5 Flash (Medium)",
              provider: "Google",
            },
            { model: "Claude Sonnet 4.6 (Thinking)", displayName: "Claude Sonnet 4.6" },
          ],
        }),
      ),
    ).toEqual([
      {
        model: "Gemini 3.5 Flash",
        effort: "Medium",
        cliModel: "Gemini 3.5 Flash (Medium)",
        provider: "Google",
      },
      { model: "Claude Sonnet 4.6", effort: "Thinking", cliModel: "Claude Sonnet 4.6 (Thinking)" },
    ]);
  });

  it("parses legacy display-name model output into base models", () => {
    const raw = ANTIGRAVITY_KNOWN_MODEL_VARIANTS.map((variant) => variant.cliModel).join("\n");

    expect(parseAntigravityModelsOutput(raw)).toEqual([
      { id: "Gemini 3.6 Flash", label: "Gemini 3.6 Flash" },
      { id: "Gemini 3.5 Flash", label: "Gemini 3.5 Flash" },
      { id: "Gemini 3.1 Pro", label: "Gemini 3.1 Pro" },
      { id: "Claude Sonnet 4.6", label: "Claude Sonnet 4.6" },
      { id: "Claude Opus 4.6", label: "Claude Opus 4.6" },
      { id: "GPT-OSS 120B", label: "GPT-OSS 120B" },
    ]);

    expect(
      buildAntigravityModelCapabilities(parseAntigravityModelVariantsOutput(raw)).modelEfforts,
    ).toEqual({
      "Gemini 3.6 Flash": ["Low", "Medium", "High"],
      "Gemini 3.5 Flash": ["Low", "Medium", "High"],
      "Gemini 3.1 Pro": ["Low", "High"],
      "Claude Sonnet 4.6": ["Thinking"],
      "Claude Opus 4.6": ["Thinking"],
      "GPT-OSS 120B": ["Medium"],
    });
  });

  it("parses agy 1.1.5 slug model output into base models and efforts", () => {
    const raw = [
      "⠋ Fetching available models...\rgemini-3.6-flash-high     Gemini 3.6 Flash (High)",
      "gemini-3.6-flash-medium",
      "gemini-3.6-flash-low",
      "gemini-3.5-flash-medium",
      "gemini-3.5-flash-high",
      "gemini-3.5-flash-low",
      "gemini-3.1-pro-low",
      "gemini-3.1-pro-high",
      "claude-sonnet-4-6",
      "claude-opus-4-6-thinking",
      "gpt-oss-120b-medium",
    ].join("\n");

    const capabilities = buildAntigravityModelCapabilities(
      parseAntigravityModelVariantsOutput(raw),
    );

    expect(capabilities.models).toEqual([
      { id: "gemini-3.6-flash", label: "Gemini 3.6 Flash", description: "Google DeepMind" },
      { id: "gemini-3.5-flash", label: "Gemini 3.5 Flash", description: "Google DeepMind" },
      { id: "gemini-3.1-pro", label: "Gemini 3.1 Pro", description: "Google DeepMind" },
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", description: "Anthropic" },
      {
        id: "claude-opus-4-6-thinking",
        label: "Claude Opus 4.6",
        description: "Anthropic",
      },
      { id: "gpt-oss-120b", label: "GPT-OSS 120B", description: "OpenAI" },
    ]);
    expect(capabilities.modelEfforts).toEqual({
      "gemini-3.6-flash": ["Low", "Medium", "High"],
      "gemini-3.5-flash": ["Low", "Medium", "High"],
      "gemini-3.1-pro": ["Low", "High"],
      "claude-sonnet-4-6": [],
      "claude-opus-4-6-thinking": [],
      "gpt-oss-120b": ["Medium"],
    });
  });

  it("discovers unknown model families and effort names dynamically", () => {
    expect(
      parseAntigravityEffortsHelp(
        "  --effort  Reasoning effort for the current CLI session (balanced|extra-high)",
      ),
    ).toEqual(["balanced", "extra-high"]);

    const capabilities = buildAntigravityModelCapabilities(
      parseAntigravityModelVariantsOutput(
        [
          "nova-code-balanced",
          "nova-code-extra-high",
          "mistral-codestral-25-08",
          "future-model-ultra",
        ].join("\n"),
        ["balanced", "extra-high"],
      ),
    );

    expect(capabilities.models).toEqual([
      { id: "nova-code", label: "Nova Code" },
      { id: "mistral-codestral-25-08", label: "Mistral Codestral 25 08" },
      { id: "future-model-ultra", label: "Future Model Ultra" },
    ]);
    expect(capabilities.modelEfforts).toEqual({
      "nova-code": ["Balanced", "Extra High"],
      "mistral-codestral-25-08": [],
      "future-model-ultra": [],
    });
    expect(capabilities.defaultEffort).toBe("Balanced");
  });

  it("parses table model output", () => {
    expect(
      parseAntigravityModelsOutput(
        [
          "Available models:",
          "| id | label | provider |",
          "| --- | --- | --- |",
          "| Claude Opus 4.6 (Thinking) | Claude Opus 4.6 | Anthropic |",
        ].join("\n"),
      ),
    ).toEqual([{ id: "Claude Opus 4.6", label: "Claude Opus 4.6", description: "Anthropic" }]);
  });
});

describe("detectAntigravityTerminalStatus", () => {
  it("detects the signed-in agy idle prompt seen in the real TUI", () => {
    const text = [
      "      ▄▀▀▄        Antigravity CLI 1.0.0",
      "     ▀▀▀▀▀▀       user@example.com",
      "    ▀▀▀▀▀▀▀▀      Gemini 3.5 Flash (High)",
      "   ▄▀▀    ▀▀▄     ~/work/poracode",
      "",
      "────────────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────────────",
      "? for shortcuts                                          Gemini 3.5 Flash (High)",
    ].join("\n");

    expect(detectAntigravityTerminalStatus(text)).toEqual({
      status: "idle",
      attention: "none",
      corroborated: true,
    });
  });

  it("detects action-required prompts before idle fallbacks", () => {
    const result = detectAntigravityTerminalStatus("✋ Action Required\n>\n? for shortcuts");

    expect(result?.status).toBe("needs_reply");
    expect(result?.attention).toBe("needs_reply");
  });

  it("detects the visible agy braille loader as working", () => {
    expect(detectAntigravityTerminalStatus("⡿ Generating...")).toEqual({
      status: "working",
      attention: "working",
      corroborated: true,
    });
  });

  it("returns null when no Antigravity prompt indicators are present", () => {
    expect(detectAntigravityTerminalStatus("random output")).toBeNull();
  });
});

describe("detectAntigravityInvalidSessionRef", () => {
  it("detects invalid conversation messages", () => {
    expect(detectAntigravityInvalidSessionRef("invalid conversation: missing")).toBe(true);
    expect(detectAntigravityInvalidSessionRef("conversation not found")).toBe(true);
  });

  it("ignores unrelated output", () => {
    expect(detectAntigravityInvalidSessionRef("Antigravity CLI ready")).toBe(false);
  });
});

describe("Antigravity utility control policy", () => {
  it("maps effort and refuses other controls on general and resume lanes", async () => {
    const adapter = createAntigravityAdapter();
    const location = { kind: "posix" as const, path: "/fixture/repo" };
    const session = { providerSessionId: "fixture-session", discoveredAt: "2026-10-09" };
    for (const lane of ["general", "resume"] as const) {
      const selection = { model: "gemini-3.5-flash", effort: "high", fast: false };
      const command = await (lane === "general"
        ? adapter.buildOneShotCommand?.(
            selection.model,
            selection.effort,
            "prompt",
            location,
            selection.fast,
            { selection },
          )
        : adapter.buildContextExtractionCommand?.(session, location, selection.model, {
            selection,
          }));
      expect(command?.args).toContain("gemini-3.5-flash-high");
      for (const control of [{ fast: true }, { thinking: false }, { contextSize: "" }]) {
        const unsupported = { model: selection.model, ...control };
        await expect(
          Promise.resolve().then(() =>
            lane === "general"
              ? adapter.buildOneShotCommand?.(
                  unsupported.model,
                  undefined,
                  "prompt",
                  location,
                  unsupported.fast,
                  { selection: unsupported },
                )
              : adapter.buildContextExtractionCommand?.(session, location, unsupported.model, {
                  selection: unsupported,
                }),
          ),
        ).rejects.toMatchObject({
          name: "UnsupportedOneShotControlError",
          axes: Object.keys(control),
        });
      }
    }
  });
});

describe("ANTIGRAVITY_TERMINAL_STATUS_RULES", () => {
  it("declares unique compilable rules and wires them onto the adapter", () => {
    const rules = ANTIGRAVITY_TERMINAL_STATUS_RULES;
    expect(rules.length).toBeGreaterThan(0);
    const ids = rules.map((rule) => rule.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const rule of rules) {
      expect(rule.id.length).toBeGreaterThan(0);
      expect(rule.pattern.length).toBeGreaterThan(0);
      // execd compiles the pattern as Rust regex. JS cannot parse the `(?i)`
      // inline flag, so drop that supported prefix before checking the body.
      expect(() => new RegExp(rule.pattern.replace(/^\(\?i\)/, ""))).not.toThrow();
    }
    expect(createAntigravityAdapter().terminalStatusRules).toBe(rules);
  });
});
