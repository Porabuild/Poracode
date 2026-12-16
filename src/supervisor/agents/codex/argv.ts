import { dirname as posixDirname } from "node:path/posix";
import type {
  ProjectLocation,
  ResolvedMcpServer,
  SessionRef,
  ThreadConfig,
} from "@/shared/contracts";
import {
  buildAgentCommand,
  DEFAULT_WSL_EXEC_PATH,
  getWslCommand,
  type AgentArgvSpec,
  type AgentLaunchOptions,
  type CommandSpec,
} from "../base";
import {
  isCodexSemverSupportedForGoals,
  parseCodexVersionLine,
  probeCodexCliSemver,
} from "./plugin/install";
import { resolveCodexWindowsLaunchBinary } from "./windowsExecutable";
import { codexAgentSettingOverrideArgs } from "@/shared/agents/codexAgentSettings";
import { codexContextWindowOverrides } from "@/shared/agents/codexContextWindows";
import {
  codexLocalProfileArgs,
  type CodexLocalProfileRoute,
} from "@/shared/agents/codex/localProfile";
import { buildCodexMcp } from "./mcpConfig";
import { readCodexNativeMcpNames } from "./nativeMcp";
import { isCodexAgentsConfigSupported } from "./agentsConfigSupport";
import { buildCodexMcpSkillConflictArgs } from "./mcpSkillConflicts";
import {
  buildCodexBundledSidecarCliArgs,
  detectConfiguredCodexBundledSidecars,
} from "./bundledSidecars";

const CODEX_GOALS_FEATURE_FLAG = "goals";
const codexGoalsSupportCache = new Map<string, boolean>();

interface BuildCodexArgsOptions {
  config: ThreadConfig;
  prompt: string;
  enableGoals: boolean;
  supportsAgentsConfig: boolean;
  launchOptions?: AgentLaunchOptions;
  mcpArgs?: string[];
  bundledSidecarArgs?: string[];
  local?: CodexLocalProfileRoute;
}

function buildCodexArgs(opts: BuildCodexArgsOptions): string[] {
  const {
    config,
    prompt,
    enableGoals,
    supportsAgentsConfig,
    launchOptions,
    mcpArgs,
    bundledSidecarArgs,
    local,
  } = opts;
  const args: string[] = [];

  if (enableGoals) {
    args.push("--enable", CODEX_GOALS_FEATURE_FLAG);
  }

  // OSC 9 TUI notifications — L2 status when hooks are unavailable (always-on).
  // `tui.notifications = true` enables all notification event types; array = allowlist only.
  args.push(
    "-c",
    "tui.notifications=true",
    "-c",
    'tui.notification_method="osc9"',
    "-c",
    "suppress_unstable_features_warning=true",
  );

  if (local) args.push(...codexLocalProfileArgs(local));

  args.push(...(mcpArgs ?? []));
  args.push(...codexAgentSettingOverrideArgs(launchOptions?.agentSettings, supportsAgentsConfig));

  if (!launchOptions?.suppressResumeConfigOverrides) {
    if (local) {
      // A local profile has exactly one model; cloud aliases and effort/fast
      // carriers from an existing thread never reach its endpoint.
      args.push("-m", local.model);
    } else {
      if (config.model) {
        args.push("-m", config.model);
      }
      if (config.effort) {
        args.push("-c", `model_reasoning_effort="${config.effort}"`);
      }
      if (config.fast) {
        // Codex's `service_tier="fast"` selects the priority lane on supported models.
        args.push("-c", 'service_tier="fast"');
      }
      const contextWindow = codexContextWindowOverrides(config.contextSize);
      args.push(
        "-c",
        `model_context_window=${contextWindow.model_context_window}`,
        "-c",
        `model_auto_compact_token_limit=${contextWindow.model_auto_compact_token_limit}`,
      );
    }
    if (config.approvalPolicy) {
      args.push("-a", config.approvalPolicy);
    }
    const approvalsReviewer = config.approvalPolicy === "never" ? "user" : config.approvalsReviewer;
    if (approvalsReviewer) {
      args.push("-c", `approvals_reviewer="${approvalsReviewer}"`);
    }
    if (config.sandboxMode) {
      args.push("-s", config.sandboxMode);
    }
    args.push(...(bundledSidecarArgs ?? []));
  }

  if (prompt.trim().length > 0) {
    args.push(prompt);
  }
  return args;
}

/**
 * Hook-launch flags must stay in the option section of the argv. Appending
 * them after positional session ids / prompts makes Codex treat
 * `--enable <hooks-feature>` as trailing user input instead of a real flag.
 */
export function codexExtraArgsPosition(
  args: string[],
  prompt: string,
  sessionRef?: SessionRef,
): number {
  let trailingPositionals = 0;
  if (args[0] === "resume" || sessionRef) {
    trailingPositionals += 1;
  }
  if (prompt.trim().length > 0) {
    trailingPositionals += 1;
  }
  return Math.max(args.length - trailingPositionals, args[0] === "resume" ? 1 : 0);
}

export async function buildCodexArgvFor(
  location: ProjectLocation,
  config: ThreadConfig,
  prompt: string,
  sessionRef?: SessionRef,
  launchOptions?: AgentLaunchOptions,
  env?: Record<string, string>,
  local?: CodexLocalProfileRoute,
): Promise<AgentArgvSpec> {
  const binary = resolveCodexWindowsLaunchBinary(location) ?? "codex";
  const mcpServers = launchOptions?.mcpServers ?? [];
  const [nativeNames, skillConflictArgs, detectedSidecars] = await Promise.all([
    readCodexNativeMcpNames(location, mcpServers, env),
    buildCodexMcpSkillConflictArgs(location, mcpServers),
    detectConfiguredCodexBundledSidecars(location, env),
  ]);
  const mcp = buildCodexMcp(mcpServers, nativeNames);
  const bundledSidecarArgs = buildCodexBundledSidecarCliArgs({
    detected: detectedSidecars,
    mcpServers,
  });
  const mcpArgs = [...skillConflictArgs, ...mcp.args];
  const mcpEnv = { ...mcp.env, ...env };
  const hasMcpEnv = Object.keys(mcpEnv).length > 0;
  const enableGoals = await isCodexGoalsSupported(location);
  const baseArgsOptions: BuildCodexArgsOptions = {
    config,
    prompt: "",
    enableGoals,
    supportsAgentsConfig: await isCodexAgentsConfigSupported(location),
    ...(launchOptions ? { launchOptions } : {}),
    mcpArgs,
    bundledSidecarArgs,
    ...(local ? { local } : {}),
  };
  // When the structured session owns thread lifecycle, the TUI resumes the
  // server-created thread. Config is controlled by the server, not the CLI.
  if (launchOptions?.suppressResumeConfigOverrides) {
    const baseArgs = buildCodexArgs(baseArgsOptions);
    const args = launchOptions.resumeThreadId
      ? [
          "resume",
          ...baseArgs,
          launchOptions.resumeThreadId,
          ...(prompt.trim().length > 0 ? [prompt] : []),
        ]
      : baseArgs;
    return {
      binary,
      args,
      ...(hasMcpEnv ? { env: mcpEnv } : {}),
    };
  }

  const codexArgs = buildCodexArgs({ ...baseArgsOptions, prompt });
  const args = sessionRef
    ? [
        "resume",
        ...buildCodexArgs(baseArgsOptions),
        sessionRef.providerSessionId,
        ...(prompt.trim().length > 0 ? [prompt] : []),
      ]
    : codexArgs;

  return {
    binary,
    args,
    ...(hasMcpEnv ? { env: mcpEnv } : {}),
  };
}

export async function buildCodexAppServerCommand(
  location: ProjectLocation,
  options?: {
    wslExecPath?: string;
    wslNodePath?: string;
    mcpServers?: readonly ResolvedMcpServer[];
    includeMcpConfig?: boolean;
    nativeMcpNames?: readonly string[];
    /** Stored Codex agent settings; sub-agent defaults apply to the whole shared app-server. */
    agentSettings?: Record<string, boolean | string>;
    /**
     * Extra spawn env for the app-server (a profile's `CODEX_HOME`). Applied
     * after the MCP env so a profile's identity always wins.
     */
    env?: Record<string, string>;
    /** Local provider route; scoped `-c` args, never a config-file write. */
    local?: CodexLocalProfileRoute;
  },
): Promise<CommandSpec> {
  const wslExecPath = options?.wslExecPath;
  const wslNodePath = options?.wslNodePath;
  const mcpServers = options?.mcpServers ?? [];
  const nativeNames =
    options?.nativeMcpNames ??
    (await readCodexNativeMcpNames(location, mcpServers, options?.env, wslExecPath));
  const mcp = buildCodexMcp(mcpServers, nativeNames);
  const includeMcpConfig = options?.includeMcpConfig ?? true;
  const mcpSkillConflictArgs = await buildCodexMcpSkillConflictArgs(location, mcpServers);
  const mcpEnv = { ...mcp.env, ...(options?.env ?? {}) };
  const hasMcpEnv = Object.keys(mcpEnv).length > 0;
  const args = [
    ...((await isCodexGoalsSupported(location, wslExecPath))
      ? ["--enable", CODEX_GOALS_FEATURE_FLAG]
      : []),
    ...mcpSkillConflictArgs,
    ...(includeMcpConfig ? mcp.args : []),
    ...codexAgentSettingOverrideArgs(
      options?.agentSettings,
      await isCodexAgentsConfigSupported(location),
    ),
    ...(options?.local ? codexLocalProfileArgs(options.local) : []),
    // Older CLIs tolerate config overrides; no global config mutation.
    "-c",
    "features.realtime_conversation=true",
    "app-server",
  ];
  if (location.kind === "wsl") {
    const pathSegments = [
      wslNodePath ? posixDirname(wslNodePath) : undefined,
      wslExecPath?.startsWith("/") ? posixDirname(wslExecPath) : undefined,
      DEFAULT_WSL_EXEC_PATH,
    ].filter((segment): segment is string => Boolean(segment));
    return {
      command: getWslCommand(),
      args: [
        "-d",
        location.distro,
        "--cd",
        location.linuxPath,
        "--",
        "/usr/bin/env",
        `PATH=${pathSegments.join(":")}`,
        ...(hasMcpEnv ? Object.entries(mcpEnv).map(([name, value]) => `${name}=${value}`) : []),
        wslExecPath ?? "codex",
        ...args,
      ],
    };
  }
  return buildAgentCommand(
    location,
    "codex",
    args,
    resolveCodexWindowsLaunchBinary(location) ?? wslExecPath,
    hasMcpEnv ? mcpEnv : undefined,
  );
}

async function isCodexGoalsSupported(
  location: ProjectLocation,
  executablePath?: string,
): Promise<boolean> {
  if (location.kind === "wsl") {
    return codexGoalsSupportCache.get(codexGoalsSupportKey(location, executablePath)) ?? false;
  }

  const key = codexGoalsSupportKey(location, executablePath);
  const cached = codexGoalsSupportCache.get(key);
  if (cached !== undefined) return cached;

  const supported = isCodexSemverKnownSupportedForGoals(await probeCodexCliSemver());
  codexGoalsSupportCache.set(key, supported);
  return supported;
}

export function primeCodexGoalsSupport(
  location: ProjectLocation,
  version: string | undefined,
  executablePath?: string,
): void {
  if (location.kind !== "wsl") return;
  const supported = version
    ? isCodexSemverSupportedForGoals(parseCodexVersionLine(version))
    : false;
  codexGoalsSupportCache.set(codexGoalsSupportKey(location, executablePath), supported);
}

function codexGoalsSupportKey(location: ProjectLocation, executablePath?: string): string {
  return location.kind === "wsl" ? `wsl:${location.distro}` : `native:${executablePath ?? ""}`;
}

function isCodexSemverKnownSupportedForGoals(v: [number, number, number] | null): boolean {
  return v === null ? true : isCodexSemverSupportedForGoals(v);
}
