import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { ProjectLocation, SessionRef, ThreadConfig } from "@/shared/contracts";

vi.mock("./codex/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./codex/session")>();
  return {
    ...actual,
    readCodexSessionIndexForLocation: () => [],
    readCodexRolloutsForLocation: () => [],
    readCodexRolloutMetaForLocation: () => undefined,
  };
});

vi.mock("./codex/plugin/install", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./codex/plugin/install")>();
  return {
    ...actual,
    isCodexSemverSupportedForGoals: () => true,
    probeCodexCliSemver: () => [999, 0, 0] as [number, number, number],
  };
});

// These are argv-shaping fixtures with synthetic Windows/WSL locations, not
// live Codex installations. Native config discovery has separate coverage.
vi.mock("./codex/nativeMcp", () => ({ readCodexNativeMcpNames: async () => [] }));

// Skip slow PATH / WSL probes. These tests only exercise argv-shaping logic;
// resolving the binary against the host or distro PATH is irrelevant and
// flakes under parallel load when many suites spawn wsl.exe at once.
vi.mock("./binaryResolver", async (importActual) => {
  const actual = await importActual<typeof import("./binaryResolver")>();
  return {
    ...actual,
    resolveAgentBinaryPath: (location: { kind: string }, binary: string) =>
      location.kind === "posix"
        ? actual.resolveAgentBinaryPath(location as never, binary)
        : undefined,
  };
});

vi.mock("./base/processRuntime", async (importActual) => {
  const actual = await importActual<typeof import("./base/processRuntime")>();
  const shellBinaries = new Set(["pwsh.exe", "pwsh", "powershell.exe", "powershell"]);
  return {
    ...actual,
    // Keep shell detection real, but skip PATH resolution for agent CLIs so
    // Windows tests assert argv shaping (`codex`, `copilot`) instead of fnm
    // node.exe / .cmd shim expansion on the host machine.
    resolveExecutablePath: (binary: string) =>
      shellBinaries.has(binary) ? actual.resolveExecutablePath(binary) : undefined,
  };
});

import {
  buildWindowsCommand,
  getWslCommand,
  primeWslLaunchEnvironment,
  resolveLaunchSpec,
  type AgentAdapter,
  type AgentLaunchOptions,
  type CommandSpec,
} from "./base";
import { createClaudeAdapter } from "./claude";
import { createCopilotAdapter } from "./copilot";
import { buildCodexAppServerCommand, createCodexAdapter } from "./codex";
import { primeCodexAgentsConfigSupport } from "./codex/agentsConfigSupport";
import { buildCodexArgvFor, primeCodexGoalsSupport } from "./codex/argv";
import { createCursorAdapter } from "./cursor";
import { createGrokAdapter } from "./grok";

/**
 * These suites pin provider argv shaping through the same async launch
 * planning the supervisor uses. A WSL location needs its launch environment
 * prepared first — `beforeEach` seeds it so the suites never spawn a probe.
 */
async function launch(
  adapter: AgentAdapter,
  location: ProjectLocation,
  config: ThreadConfig,
  prompt: string,
  sessionRef?: SessionRef,
  launchOptions?: AgentLaunchOptions,
): Promise<CommandSpec> {
  return resolveLaunchSpec(
    location,
    await adapter.buildLaunchArgv(location, config, prompt, sessionRef, launchOptions),
  );
}

async function resume(
  adapter: AgentAdapter,
  location: ProjectLocation,
  config: ThreadConfig,
  prompt: string,
  sessionRef: SessionRef,
  launchOptions?: AgentLaunchOptions,
): Promise<CommandSpec> {
  return resolveLaunchSpec(
    location,
    await adapter.buildResumeArgv(location, config, prompt, sessionRef, launchOptions),
  );
}

function decodePowerShellEncodedCommand(encoded: string): string {
  return Buffer.from(encoded, "base64").toString("utf16le");
}

/** Read the logical argv from the shell wrapper emitted by the launch builder. */
function parseWindowsSpec(spec: CommandSpec): { cmd: string; cmdArgs: string[] } {
  const [first, second, third, payload, ...tail] = spec.args;
  if (first === "/d" && second === "/s" && third === "/c" && payload && tail.length) {
    return { cmd: payload, cmdArgs: tail };
  }
  if (first !== "-NoLogo" || second !== "-NoProfile" || third !== "-EncodedCommand" || !payload) {
    throw new Error("Expected a Windows launch wrapper with arguments");
  }

  const script = decodePowerShellEncodedCommand(payload);
  const cmd = script.match(/; \$cmd = '((?:[^']|'')*)'; /)?.[1]?.replaceAll("''", "'");
  if (!cmd) throw new Error("Expected the PowerShell launch command");

  const legacyArgs = script.match(/; \$psi\.Arguments = '((?:[^']|'')*)'; /)?.[1];
  if (legacyArgs !== undefined) {
    const commandLine = legacyArgs.replaceAll("''", "'");
    // The builder emits whole quoted tokens or bare tokens, separated by a single space.
    const tokens = commandLine.match(/"(?:\\[\s\S]|[^"\\])*"|[^ \t\r\n"]+/g) ?? [];
    if (!tokens.length || tokens.join(" ") !== commandLine) {
      throw new Error("Expected native arguments in the Windows PowerShell launch command");
    }
    const cmdArgs = tokens.map((token) =>
      token.startsWith('"')
        ? token
            .slice(1, -1)
            .replace(/(\\+)(?="|$)/g, (slashes) => "\\".repeat(Math.floor(slashes.length / 2)))
        : token,
    );
    return { cmd, cmdArgs };
  }

  const array = script.match(/; \$args = @\(([\s\S]*)\); & \$cmd @args$/)?.[1];
  const tokens = array?.match(/'(?:[^']|'')*'/g) ?? [];
  if (!tokens.length || tokens.join(", ") !== array) {
    throw new Error("Expected splatted arguments in the PowerShell launch command");
  }
  return { cmd, cmdArgs: tokens.map((token) => token.slice(1, -1).replaceAll("''", "'")) };
}

function expectOption(args: string[], flag: string, value: string): void {
  const index = args.indexOf(flag);
  expect(index).toBeGreaterThanOrEqual(0);
  expect(args[index + 1]).toBe(value);
}

const windowsProject: ProjectLocation = {
  kind: "windows",
  path: "C:\\Users\\demo\\project",
};

const wslProject: ProjectLocation = {
  kind: "wsl",
  distro: "Ubuntu",
  linuxPath: "/home/demo/project",
  uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\demo\\project",
};

const config: ThreadConfig = {
  model: "gpt-5.4",
  effort: "high",
  mode: "agent",
  approvalPolicy: "on-request",
  sandboxMode: "workspace-write",
};

function clearBrowserMcpEnv(): void {
  delete process.env.PORACODE_BROWSER_MCP_URL;
  delete process.env.PORACODE_BROWSER_MCP_TOKEN;
}

describe("agent command builders", () => {
  beforeEach(() => {
    clearBrowserMcpEnv();
    primeWslLaunchEnvironment("Ubuntu", { shellPath: "/bin/bash", home: "/home/demo" });
  });
  it.skipIf(process.platform !== "win32")("builds a Windows Codex launch command", async () => {
    const spec = await launch(createCodexAdapter(), windowsProject, config, "hello");
    expect(spec.cwd).toBe("C:\\Users\\demo\\project");
    const { cmd, cmdArgs } = parseWindowsSpec(spec);
    expect(cmd).toBe("codex");
    expect(cmdArgs).toContain("hello");
  });

  it.skipIf(process.platform !== "win32")(
    "builds a WSL Codex launch command via login shell",
    async () => {
      const spec = await launch(createCodexAdapter(), wslProject, config, "hello");
      expect(spec.command.toLowerCase()).toBe(getWslCommand().toLowerCase());
      expect(spec.args.slice(0, 5)).toEqual([
        "-d",
        "Ubuntu",
        "--cd",
        "/home/demo/project",
        "--exec",
      ]);
      // After "--exec", the next args are: shellPath, "-l", "-i", "-c", script
      expect(spec.args[6]).toBe("-l");
      expect(spec.args[7]).toBe("-i");
      expect(spec.args[8]).toBe("-c");
      const script = spec.args[9]!;
      expect(script).toContain("-m");
      expect(script).toContain("gpt-5.4");
      expect(script).toContain("-a");
      expect(script).toContain("on-request");
      expect(script).toContain("workspace-write");
      expect(script).toContain("hello");
    },
    20_000,
  );

  it("builds a Codex app-server stdio command", async () => {
    const spec = await buildCodexAppServerCommand(windowsProject);

    const { cmd, cmdArgs } = parseWindowsSpec(spec);
    expect(cmd).toBe("codex");
    expect(cmdArgs).toEqual([
      "--enable",
      "goals",
      "-c",
      "features.realtime_conversation=true",
      "app-server",
    ]);
    expect(cmdArgs).not.toContain("--listen");
    expect(cmdArgs).not.toContain("--remote");
    expect(cmdArgs).not.toContain("--session-source");
  });

  it("passes configured Codex sub-agent defaults to the app-server and terminal sessions", async () => {
    const agentSettings = {
      subagentModel: "gpt-6-luna",
      subagentReasoningEffort: "max",
      maxSubagents: "10",
    };
    const expected = [
      'agents.default_subagent_model="gpt-6-luna"',
      'agents.default_subagent_reasoning_effort="max"',
      "agents.max_concurrent_threads_per_session=10",
    ];

    const appServer = parseWindowsSpec(
      await buildCodexAppServerCommand(windowsProject, { agentSettings }),
    );
    const terminal = await buildCodexArgvFor(windowsProject, config, "hello", undefined, {
      agentSettings,
    });

    for (const override of expected) {
      expect(appServer.cmdArgs).toContain(override);
      expect(terminal.args).toContain(override);
    }
    expect(appServer.cmdArgs.at(-1)).toBe("app-server");
  });

  it("omits the agents.* overrides for a Codex CLI older than 0.145", async () => {
    const agentSettings = {
      subagentModel: "gpt-6-luna",
      maxSubagents: "10",
      planModeReasoningEffort: "high",
    };
    primeCodexAgentsConfigSupport(windowsProject, "codex-cli 0.144.0");
    try {
      const appServer = parseWindowsSpec(
        await buildCodexAppServerCommand(windowsProject, { agentSettings }),
      );
      const terminal = await buildCodexArgvFor(windowsProject, config, "hello", undefined, {
        agentSettings,
      });

      for (const args of [appServer.cmdArgs, terminal.args]) {
        expect(args.join(" ")).not.toContain("agents.");
        expect(args).toContain('plan_mode_reasoning_effort="high"');
      }
    } finally {
      primeCodexAgentsConfigSupport(windowsProject, "codex-cli 999.0.0");
    }
  });

  it("adds no sub-agent overrides when the settings are unset", async () => {
    const spec = await buildCodexArgvFor(windowsProject, config, "hello", undefined, {
      agentSettings: { subagentModel: "" },
    });

    expect(spec.args.join(" ")).not.toContain("agents.");
  });

  it("passes the Codex approvals reviewer override to terminal sessions", async () => {
    const spec = await buildCodexArgvFor(
      windowsProject,
      { ...config, approvalsReviewer: "auto_review" },
      "hello",
    );

    expect(spec.args).toContain("-c");
    expect(spec.args).toContain('approvals_reviewer="auto_review"');
  });

  it.each([undefined, "", "auto_review"])(
    "resets the reviewer for full-access terminal sessions with saved reviewer %j",
    async (approvalsReviewer) => {
      const spec = await buildCodexArgvFor(
        windowsProject,
        {
          ...config,
          approvalPolicy: "never",
          sandboxMode: "danger-full-access",
          ...(approvalsReviewer !== undefined ? { approvalsReviewer } : {}),
        },
        "hello",
      );

      expect(spec.args).toContain('approvals_reviewer="user"');
      expect(spec.args).not.toContain('approvals_reviewer="auto_review"');
    },
  );

  it("passes the Codex context window and compact limit to terminal sessions", async () => {
    const spec = await buildCodexArgvFor(windowsProject, { ...config, contextSize: "1m" }, "hello");

    expect(spec.args).toContain("model_context_window=1000000");
    expect(spec.args).toContain("model_auto_compact_token_limit=950000");
  });

  it("defaults Codex terminal sessions to a 400k context window", async () => {
    const spec = await buildCodexArgvFor(windowsProject, config, "hello");

    expect(spec.args).toContain("model_context_window=400000");
    expect(spec.args).toContain("model_auto_compact_token_limit=380000");
  });

  it("injects Codex browser MCP config when enabled, using a token env var", async () => {
    const spec = await buildCodexAppServerCommand(windowsProject, {
      mcpServers: [
        {
          id: "browser",
          name: "browser",
          timeoutMs: 30_000,
          transport: {
            type: "http",
            url: "http://127.0.0.1:9123/mcp",
            headers: { Authorization: "Bearer secret-token" },
          },
        },
      ],
    });
    const { cmdArgs } = parseWindowsSpec(spec);

    expect(cmdArgs).toContain('mcp_servers.browser.url="http://127.0.0.1:9123/mcp"');
    expect(cmdArgs.some((arg) => arg.startsWith("mcp_servers.browser.bearer_token_env_var="))).toBe(
      true,
    );
    expect(Object.values(spec.env ?? {})).toContain("secret-token");
  });

  it("keeps pooled Codex MCP config out of argv while preserving token env vars", async () => {
    const spec = await buildCodexAppServerCommand(windowsProject, {
      mcpServers: [
        {
          id: "browser",
          name: "browser",
          timeoutMs: 30_000,
          transport: {
            type: "http",
            url: "http://127.0.0.1:9123/mcp?thread=local-thread",
            headers: { Authorization: "Bearer secret-token" },
          },
        },
      ],
      includeMcpConfig: false,
    });
    const { cmdArgs } = parseWindowsSpec(spec);

    expect(cmdArgs.some((arg) => arg.startsWith("mcp_servers.browser"))).toBe(false);
    expect(Object.values(spec.env ?? {})).toContain("secret-token");
  });

  it("injects Codex Crossagents MCP config when enabled, using a distinct token env var", async () => {
    const spec = await buildCodexAppServerCommand(windowsProject, {
      mcpServers: [
        {
          id: "crossagents",
          name: "crossagents",
          timeoutMs: 300_000,
          approvalMode: "approve",
          transport: {
            type: "http",
            url: "http://127.0.0.1:9200/mcp",
            headers: { Authorization: "Bearer crossagent-token" },
          },
        },
      ],
    });
    const { cmdArgs } = parseWindowsSpec(spec);

    expect(cmdArgs).toContain('mcp_servers.crossagents.url="http://127.0.0.1:9200/mcp"');
    expect(
      cmdArgs.some((arg) => arg.startsWith("mcp_servers.crossagents.bearer_token_env_var=")),
    ).toBe(true);
    expect(cmdArgs).toContain('mcp_servers.crossagents.default_tools_approval_mode="approve"');
    expect(cmdArgs).not.toContain('mcp_servers.crossagents.bearer_token="crossagent-token"');

    const disabledSpec = await buildCodexAppServerCommand(windowsProject);
    const { cmdArgs: disabledArgs } = parseWindowsSpec(disabledSpec);
    expect(disabledArgs.some((a) => a.startsWith("mcp_servers.crossagents"))).toBe(false);
  });

  it("resumes the server thread when structured session provides a threadId", async () => {
    const spec = await launch(createCodexAdapter(), windowsProject, config, "", undefined, {
      suppressResumeConfigOverrides: true,
      resumeThreadId: "019d19c4-8050-7270-b8fc-589eee8136c2",
    });

    const { cmdArgs } = parseWindowsSpec(spec);
    expect(cmdArgs[0]).toBe("resume");
    expect(cmdArgs.slice(1, 3)).toEqual(["--enable", "goals"]);
    expect(cmdArgs).not.toContain("--remote");
    expect(cmdArgs).not.toContain("-m");
    expect(cmdArgs[cmdArgs.length - 1]).toBe("019d19c4-8050-7270-b8fc-589eee8136c2");
  });

  it("builds a WSL Codex app-server command without a login shell", async () => {
    // WSL goals support is detected asynchronously and cached during detection
    // (see codex/index.ts), so prime it the way detection would before building
    // the launch command — otherwise it defaults to off and `--enable goals`
    // is omitted.
    primeCodexGoalsSupport(wslProject, "codex-cli 0.130.0", "/home/demo/.local/bin/codex");
    const spec = await buildCodexAppServerCommand(wslProject, {
      wslExecPath: "/home/demo/.local/bin/codex",
      wslNodePath: "/home/demo/.nvm/versions/node/v24.10.0/bin/node",
    });

    expect(spec.command.toLowerCase()).toBe(getWslCommand().toLowerCase());
    expect(spec.args).toEqual([
      "-d",
      "Ubuntu",
      "--cd",
      "/home/demo/project",
      "--",
      "/usr/bin/env",
      "PATH=/home/demo/.nvm/versions/node/v24.10.0/bin:/home/demo/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      "/home/demo/.local/bin/codex",
      "--enable",
      "goals",
      "-c",
      "features.realtime_conversation=true",
      "app-server",
    ]);
  });

  it("omits an empty prompt when reopening Codex", async () => {
    const sessionRef: SessionRef = {
      providerSessionId: "abc-123",
      discoveredAt: new Date().toISOString(),
    };
    const spec = await resume(createCodexAdapter(), windowsProject, config, "", sessionRef);
    const { cmdArgs } = parseWindowsSpec(spec);
    const resumeIndex = cmdArgs.indexOf("resume");

    expect(resumeIndex).toBeGreaterThan(-1);
    expect(cmdArgs[resumeIndex + 1]).toBe("--enable");
    expect(cmdArgs[resumeIndex + 2]).toBe("goals");
    // OSC 9 notifications (always-on) precede model / config flags.
    expect(cmdArgs[resumeIndex + 3]).toBe("-c");
    expect(cmdArgs[resumeIndex + 4]).toBe("tui.notifications=true");
    expect(cmdArgs[resumeIndex + 5]).toBe("-c");
    expect(cmdArgs[resumeIndex + 6]).toBe('tui.notification_method="osc9"');
    expect(cmdArgs[resumeIndex + 7]).toBe("-c");
    expect(cmdArgs[resumeIndex + 8]).toBe("suppress_unstable_features_warning=true");
    expect(cmdArgs[resumeIndex + 9]).toBe("-m");
    expect(cmdArgs).toContain("abc-123");
    expect(cmdArgs).not.toContain("");
  });

  it.skipIf(process.platform !== "win32")(
    "builds a Claude launch command with a pre-assigned session id",
    async () => {
      const claudeConfig: ThreadConfig = {
        model: "sonnet",
        effort: "high",
        mode: "agent",
        approvalPolicy: "default",
      };
      const spec = await launch(createClaudeAdapter(), windowsProject, claudeConfig, "hello");
      const { cmd, cmdArgs } = parseWindowsSpec(spec);

      expect(cmd).toBe("claude");
      const sessionId = spec.sessionRef?.providerSessionId;
      expect(sessionId).toBeTruthy();
      expectOption(cmdArgs, "--session-id", sessionId!);
      expect(cmdArgs).not.toContain("--resume");
      expectOption(cmdArgs, "--model", "sonnet");
      expect(cmdArgs.at(-1)).toBe("hello");
    },
  );

  it.skipIf(process.platform !== "win32")(
    "builds a Claude launch command without a trailing empty prompt",
    async () => {
      const spec = await launch(createClaudeAdapter(), windowsProject, config, "");
      const { cmd, cmdArgs } = parseWindowsSpec(spec);

      expect(cmd).toBe("claude");
      const sessionId = spec.sessionRef?.providerSessionId;
      expect(sessionId).toBeTruthy();
      expectOption(cmdArgs, "--session-id", sessionId!);
      expect(cmdArgs).not.toContain("");
    },
  );

  it.skipIf(process.platform !== "win32")(
    "separates Claude MCP config values from the prompt positional",
    async () => {
      const spec = await launch(createClaudeAdapter(), windowsProject, config, "hello", undefined, {
        mcpServers: [
          {
            id: "vercel",
            name: "Vercel",
            timeoutMs: 30_000,
            transport: { type: "http", url: "https://mcp.vercel.com", headers: {} },
          },
        ],
      });
      const { cmd, cmdArgs } = parseWindowsSpec(spec);

      expect(cmd).toBe("claude");
      expect(cmdArgs.slice(cmdArgs.indexOf("--mcp-config"), -1)).toEqual([
        "--mcp-config",
        expect.any(String),
        "--",
      ]);
      expect(readFileSync(cmdArgs[cmdArgs.indexOf("--mcp-config") + 1]!, "utf8")).toContain(
        '"Vercel"',
      );
      expect(cmdArgs.at(-1)).toBe("hello");
    },
  );

  it.skipIf(process.platform !== "win32")("builds a Claude resume command", async () => {
    const sessionRef: SessionRef = {
      providerSessionId: "abc-123",
      discoveredAt: new Date().toISOString(),
    };
    const spec = await resume(createClaudeAdapter(), windowsProject, config, "next", sessionRef);
    expect(spec.command).toBeTruthy();
    expect(spec.args.length).toBeGreaterThan(0);

    const { cmd, cmdArgs } = parseWindowsSpec(spec);
    expect(cmd).toBe("claude");
    expectOption(cmdArgs, "--resume", "abc-123");
    expect(cmdArgs).not.toContain("--session-id");
    expect(cmdArgs.at(-1)).toBe("next");
  });

  it("passes reasoning effort through one-shot commit generation commands", async () => {
    expect(await createCodexAdapter().buildOneShotCommand?.("gpt-5.4-mini", "low")).toEqual({
      command: "codex",
      args: [
        "exec",
        "--skip-git-repo-check",
        "-m",
        "gpt-5.4-mini",
        "-c",
        'model_reasoning_effort="low"',
        "-",
      ],
    });

    // Fast rides the same native argv mapping the interactive launch lane uses
    // (`service_tier="fast"`), never dropped from the utility selection.
    expect(
      await createCodexAdapter().buildOneShotCommand?.(
        "gpt-5.4-mini",
        "low",
        undefined,
        undefined,
        true,
        {
          selection: { model: "gpt-5.4-mini", effort: "low", fast: true },
        },
      ),
    ).toEqual({
      command: "codex",
      args: [
        "exec",
        "--skip-git-repo-check",
        "-m",
        "gpt-5.4-mini",
        "-c",
        'model_reasoning_effort="low"',
        "-c",
        'service_tier="fast"',
        "-",
      ],
    });
    // false Fast keeps its OFF carrier semantics: no service_tier override.
    expect(
      await createCodexAdapter().buildOneShotCommand?.(
        "gpt-5.4-mini",
        "",
        undefined,
        undefined,
        false,
        {
          selection: { model: "gpt-5.4-mini", effort: "", fast: false },
        },
      ),
    ).toEqual({
      command: "codex",
      args: ["exec", "--skip-git-repo-check", "-m", "gpt-5.4-mini", "-"],
    });

    expect(
      await createClaudeAdapter().buildOneShotCommand?.("haiku", "low", "Summarize this diff"),
    ).toEqual({
      command: "claude",
      args: [
        "-p",
        "Summarize this diff",
        "--model",
        "haiku",
        "--fallback-model",
        "haiku",
        "--no-session-persistence",
        "--effort",
        "low",
      ],
      stdin: "",
    });

    expect(
      await createCopilotAdapter().buildOneShotCommand?.("gpt-5", "low", "Summarize this diff"),
    ).toEqual({
      command: "copilot",
      args: [
        "-p",
        "Summarize this diff",
        "-s",
        "--allow-all-tools",
        "--model",
        "gpt-5",
        "--effort",
        "low",
      ],
      stdin: "",
    });
  });

  it("builds a Grok one-shot command via the headless `grok -p` path", async () => {
    expect(
      await createGrokAdapter().buildOneShotCommand?.("grok-4.5", undefined, "Summarize this diff"),
    ).toEqual({
      command: "grok",
      args: ["--no-auto-update", "-p", "Summarize this diff", "-m", "grok-4.5", "--always-approve"],
      stdin: "",
    });
  });

  it("builds a Claude text-only one-shot with provider extensions disabled", async () => {
    expect(
      await createClaudeAdapter().buildTextOnlyOneShotCommand?.(
        "claude-opus-4-8",
        "high",
        "Judge these diffs",
      ),
    ).toEqual({
      command: "claude",
      args: [
        "-p",
        "Judge these diffs",
        "--model",
        "claude-opus-4-8",
        "--fallback-model",
        "haiku",
        "--no-session-persistence",
        "--safe-mode",
        "--tools",
        "",
        "--mcp-config",
        '{"mcpServers":{}}',
        "--strict-mcp-config",
        "--effort",
        "high",
      ],
      stdin: "",
    });
  });

  it("restricts Claude judge workspaces to read and search tools", async () => {
    expect(
      await createClaudeAdapter().buildOneShotCommand?.(
        "claude-sonnet-5",
        "high",
        "Judge the anonymous patch files",
        undefined,
        undefined,
        { readOnlyWorkspace: true },
      ),
    ).toEqual({
      command: "claude",
      args: [
        "-p",
        "Judge the anonymous patch files",
        "--model",
        "claude-sonnet-5",
        "--fallback-model",
        "haiku",
        "--no-session-persistence",
        "--safe-mode",
        "--restricted",
        "--disable-slash-commands",
        "--tools",
        "Read,Glob,Grep",
        "--permission-mode",
        "plan",
        "--allowedTools",
        "Read,Glob,Grep",
        "--disallowedTools",
        "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch,Task,Skill,mcp__*",
        "--mcp-config",
        '{"mcpServers":{}}',
        "--strict-mcp-config",
        "--effort",
        "high",
      ],
      stdin: "",
    });
  });

  it("forwards effort to Grok one-shots as --reasoning-effort", async () => {
    expect(
      await createGrokAdapter().buildOneShotCommand?.("grok-4.5", "low", "Summarize this diff"),
    ).toEqual({
      command: "grok",
      args: [
        "--no-auto-update",
        "-p",
        "Summarize this diff",
        "-m",
        "grok-4.5",
        "--reasoning-effort",
        "low",
        "--always-approve",
      ],
      stdin: "",
    });
  });

  it("returns undefined for a Grok one-shot when no prompt is supplied", async () => {
    expect(await createGrokAdapter().buildOneShotCommand?.("grok-4.5", undefined, undefined)).toBe(
      undefined,
    );
  });

  it("appends fast-mode settings to the Claude one-shot command when fast is set", async () => {
    expect(
      await createClaudeAdapter().buildOneShotCommand?.(
        "claude-opus-4-8",
        "high",
        "Summarize this diff",
        undefined,
        true,
      ),
    ).toEqual({
      command: "claude",
      args: [
        "-p",
        "Summarize this diff",
        "--model",
        "claude-opus-4-8",
        "--fallback-model",
        "haiku",
        "--no-session-persistence",
        "--effort",
        "high",
        "--settings",
        '{"fastMode":true}',
      ],
      stdin: "",
    });

    // Without the flag the command is unchanged (no stray --settings).
    expect(
      (
        await createClaudeAdapter().buildOneShotCommand?.(
          "claude-opus-4-8",
          "high",
          "Summarize this diff",
        )
      )?.args.includes("--settings"),
    ).toBe(false);
  });

  it.skipIf(process.platform !== "win32")(
    "builds a Copilot launch command with a pre-assigned session id",
    async () => {
      const spec = await launch(
        createCopilotAdapter(),
        windowsProject,
        { model: "gpt-5", effort: "high", approvalPolicy: "never" },
        "hello",
      );
      const { cmd, cmdArgs } = parseWindowsSpec(spec);

      expect(cmd).toBe("copilot");
      const sessionId = spec.sessionRef?.providerSessionId;
      expect(sessionId).toBeTruthy();
      expect(cmdArgs).toContain(`--session-id=${sessionId}`);
      expectOption(cmdArgs, "--model", "gpt-5");
      expectOption(cmdArgs, "--effort", "high");
      expect(cmdArgs).toContain("--yolo");
      expect(cmdArgs).not.toContain("--autopilot");
      expectOption(cmdArgs, "-i", "hello");
    },
  );

  it.skipIf(process.platform !== "win32")(
    "omits --yolo for default approval policy on Copilot",
    async () => {
      const spec = await launch(
        createCopilotAdapter(),
        windowsProject,
        { model: "gpt-5", approvalPolicy: "default" },
        "hello",
      );
      const { cmd, cmdArgs } = parseWindowsSpec(spec);

      expect(cmd).toBe("copilot");
      expectOption(cmdArgs, "--model", "gpt-5");
      expectOption(cmdArgs, "-i", "hello");
      expect(cmdArgs).not.toContain("--yolo");
      expect(cmdArgs).not.toContain("--autopilot");
      expect(cmdArgs).not.toContain("--allow-all");
    },
  );

  it.skipIf(process.platform !== "win32")(
    "keeps Copilot model and effort flags when resuming an ACP-backed session",
    async () => {
      const spec = await launch(
        createCopilotAdapter(),
        windowsProject,
        { model: "gpt-5.4", effort: "high", approvalPolicy: "never" },
        "",
        undefined,
        {
          suppressResumeConfigOverrides: true,
          resumeThreadId: "019d19c4-8050-7270-b8fc-589eee8136c2",
        },
      );
      const { cmd, cmdArgs } = parseWindowsSpec(spec);

      expect(cmd).toBe("copilot");
      expect(cmdArgs).toContain("--session-id=019d19c4-8050-7270-b8fc-589eee8136c2");
      expectOption(cmdArgs, "--model", "gpt-5.4");
      expectOption(cmdArgs, "--effort", "high");
    },
  );

  it.skipIf(process.platform !== "win32")(
    "passes --plan and an unmodified initial prompt when launching in plan mode",
    async () => {
      const spec = await launch(
        createCopilotAdapter(),
        windowsProject,
        { model: "claude-haiku-4.5", effort: "high", mode: "plan", approvalPolicy: "never" },
        "hi",
      );
      const { cmd, cmdArgs } = parseWindowsSpec(spec);

      expect(cmd).toBe("copilot");
      expect(cmdArgs).toContain("--plan");
      expectOption(cmdArgs, "-i", "hi");
      expect(cmdArgs).not.toContain("/plan hi");
    },
  );

  it.skipIf(process.platform !== "win32")(
    "prefers pwsh, then powershell, then cmd on Windows",
    async () => {
      expect(
        buildWindowsCommand("C:\\Users\\demo\\project", "codex", ["hello"], (name) =>
          name === "pwsh.exe" ? "C:\\Program Files\\PowerShell\\7\\pwsh.exe" : undefined,
        ).command,
      ).toBe("C:\\Program Files\\PowerShell\\7\\pwsh.exe");

      expect(
        buildWindowsCommand("C:\\Users\\demo\\project", "codex", ["hello"], (name) =>
          name === "powershell.exe"
            ? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
            : undefined,
        ).command,
      ).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");

      expect(
        buildWindowsCommand("C:\\Users\\demo\\project", "codex", ["hello"], () => undefined)
          .command,
      ).toBe("C:\\Windows\\System32\\cmd.exe");
    },
  );

  it.skipIf(process.platform !== "win32")(
    "uses encoded PowerShell commands for prompts with special characters",
    async () => {
      const spec = buildWindowsCommand(
        "C:\\Users\\demo\\project",
        "codex",
        ["say 'hello' & more"],
        (name) => (name === "pwsh.exe" ? "C:\\Program Files\\PowerShell\\7\\pwsh.exe" : undefined),
      );

      expect(spec.args.slice(0, 3)).toEqual(["-NoLogo", "-NoProfile", "-EncodedCommand"]);
      expect(spec.args[3]).toBeTruthy();
    },
  );

  it.skipIf(process.platform !== "win32")(
    "omits an empty prompt when reopening Claude",
    async () => {
      const sessionRef: SessionRef = {
        providerSessionId: "abc-123",
        discoveredAt: new Date().toISOString(),
      };
      const spec = await resume(createClaudeAdapter(), windowsProject, config, "", sessionRef);
      const { cmd, cmdArgs } = parseWindowsSpec(spec);

      expect(cmd).toBe("claude");
      expectOption(cmdArgs, "--resume", "abc-123");
      expect(cmdArgs).not.toContain("");
    },
  );

  it.skipIf(process.platform !== "win32")("builds a Windows Cursor launch command", async () => {
    const spec = await launch(createCursorAdapter(), windowsProject, { model: "auto" }, "hello");
    expect(spec.cwd).toBe("C:\\Users\\demo\\project");
    const { cmd, cmdArgs } = parseWindowsSpec(spec);
    expect(cmd).toBe("cursor-agent");
    expectOption(cmdArgs, "--model", "auto");
    expect(cmdArgs.at(-1)).toBe("hello");
  });

  it("builds a Cursor resume command with --resume", async () => {
    const sessionRef: SessionRef = {
      providerSessionId: "chat_019d6099-45a3-7962-a595-2d7f59276118",
      discoveredAt: new Date().toISOString(),
    };
    const spec = await resume(
      createCursorAdapter(),
      windowsProject,
      { model: "auto" },
      "",
      sessionRef,
    );
    const { cmdArgs } = parseWindowsSpec(spec);

    expect(cmdArgs).toContain("--resume=chat_019d6099-45a3-7962-a595-2d7f59276118");
    expect(cmdArgs).toContain("auto");
    expect(cmdArgs).not.toContain("");
  });

  it.skipIf(process.platform !== "win32")(
    "builds a Cursor launch command with plan mode",
    async () => {
      const spec = await launch(
        createCursorAdapter(),
        windowsProject,
        { model: "gpt-5.4-medium", mode: "plan" },
        "analyze code",
      );
      const { cmd, cmdArgs } = parseWindowsSpec(spec);
      expect(cmd).toBe("cursor-agent");
      expectOption(cmdArgs, "--model", "gpt-5.4-medium");
      expectOption(cmdArgs, "--mode", "plan");
      expect(cmdArgs.at(-1)).toBe("analyze code");
    },
  );

  it("builds a Cursor launch command with --yolo for bypass approvals", async () => {
    const spec = await launch(
      createCursorAdapter(),
      windowsProject,
      { model: "auto", approvalPolicy: "never" },
      "hello",
    );
    const { cmdArgs } = parseWindowsSpec(spec);
    expect(cmdArgs).toContain("--yolo");
    expect(cmdArgs).not.toContain("--force");
    expect(cmdArgs).toContain("auto");
  });

  it("omits --yolo for default approval policy on Cursor", async () => {
    const spec = await launch(
      createCursorAdapter(),
      windowsProject,
      { model: "auto", approvalPolicy: "default" },
      "hello",
    );
    const { cmdArgs } = parseWindowsSpec(spec);
    expectOption(cmdArgs, "--model", "auto");
    expect(cmdArgs.at(-1)).toBe("hello");
    expect(cmdArgs).not.toContain("--yolo");
  });

  it("uses Cursor print mode with --trust for one-shot commands", async () => {
    const platformArgs = process.platform === "win32" ? ["--disable-auto-update"] : [];
    expect(await createCursorAdapter().buildOneShotCommand?.("auto")).toEqual({
      command: "cursor-agent",
      args: [...platformArgs, "--print", "--force", "--trust", "--output-format", "json"],
    });
    expect(await createCursorAdapter().buildOneShotCommand?.("composer-2.5")).toEqual({
      command: "cursor-agent",
      args: [
        ...platformArgs,
        "--print",
        "--force",
        "--trust",
        "--output-format",
        "json",
        "--model",
        "composer-2.5",
      ],
    });
  });
});
