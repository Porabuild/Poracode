import { museNativeMcpConfig } from "./nativeMcp";
import { buildMuseTerminalMcpForLocation } from "./mcpSupport";
import type { AgentCapability } from "@/shared/contracts";
import {
  assertOneShotControlsMapped,
  resolveCheckedOneShotBuilderSelection,
  buildAgentLogoutCommand,
  detectAgentInstall,
  type CreateStructuredSessionInput,
  type AgentAdapter,
  inheritBaseSpawnEnv,
} from "../base";
import { buildMuseArgs, buildMuseResumeArgs } from "./argv";
import { MODEL_TRAINING_AGENT_SETTING_KEY } from "@/shared/agents/modelTrainingSetting";
import {
  museContributorAttemptCandidate,
  museContributorModeEnv,
  museEffectiveModelId,
  museStandardBaseModelId,
  museStandardModeEnv,
} from "./contributorMode";
import { MuseContributorFallbackHandle } from "./contributorSession";
import { MUSE_DEFAULT_MODEL_ID, museDefaultCapabilities, museDetectionSpec } from "./detection";
import { MuseMspStructuredSession } from "./msp/session";
import { formatMusePromptSegments } from "./prompt";
import {
  makeMuseDiscoverSessionRef,
  makeMuseWatchSessionRef,
  snapshotMusePreSpawnSessions,
} from "./sessionFiles";
import {
  MUSE_TERMINAL_STATUS_RULES,
  detectMuseTerminalStatus,
  isMuseReadyForInitialPrompt,
} from "./terminal";

// Muse Code provider — Meta's terminal coding agent CLI.
// Docs: https://dev.meta.ai/docs/muse-code
// Install: curl -fsSL https://dev.meta.ai/install.sh | bash
// Windows: irm https://dev.meta.ai/install.ps1 | iex
//
// Terminal uses the interactive TUI via PTY; GUI uses Muse Session Protocol
// (`muse serve` over stdio) through the provider-local structured session.

export function createMuseAdapter(): AgentAdapter {
  let capabilities: AgentCapability = museDefaultCapabilities;

  return {
    // POSIX-only until the Windows spike confirms the settings.json location
    // (MUSE_WINDOWS_NATIVE_PLAN Phase 0 item 3): enabling Windows here would
    // write native MCP config to an unconfirmed path.
    nativeMcpConfig: (ctx) => (ctx.envKind === "posix" ? museNativeMcpConfig() : undefined),
    kind: museDetectionSpec.kind,
    label: museDetectionSpec.label,
    binary: museDetectionSpec.binary,
    skillSupport: {
      roots: [
        {
          id: "muse",
          label: "Muse Code",
          globalPath: ".config/muse/skills",
          globalOverride: { env: "XDG_CONFIG_HOME", path: "muse/skills" },
        },
        {
          id: "agents",
          label: "Shared agent skills",
          globalPath: ".agents/skills",
          projectPath: ".agents/skills",
        },
        {
          id: "codex",
          label: "Codex-compatible skills",
          globalPath: ".codex/skills",
          globalOverride: { env: "CODEX_HOME", path: "skills" },
        },
      ],
      invocation: "prompt",
      precedence: { global: ["muse", "agents", "codex"], project: ["agents"] },
    },
    // Surface the update spec on the adapter so the shared updater and the
    // Settings registry card can read `adapter.update` (not just status).
    ...(museDetectionSpec.update ? { update: museDetectionSpec.update } : {}),
    get capabilities() {
      return capabilities;
    },
    // `muse login` opens a browser for Meta OAuth; BROWSER=/bin/true keeps the
    // WSL flow from trying to `xdg-open` inside the distro and hanging the PTY.
    spawnEnv: { wsl: { BROWSER: "/bin/true" } },
    // Neither MSP nor terminal MCP config can apply a stdio server cwd.
    mcpRequiresStdioCwdProxy: true,
    // Native children eagerly expose MCP schemas. A malformed email pattern in
    // one connected tool rejects every child model request with HTTP 400.
    mcpRequiresPortableSchemaPatterns: true,
    // Meta's ten-level schema budget includes the primitive/unconstrained leaf.
    // The shared limiter counts containers, then leaves a placeholder below
    // them, so ten containers still produce eleven levels and reject children.
    mcpMaxSchemaDepth: 9,
    // The only provider setting a Crew child must read live: contributor mode
    // is the user's host opt-in, never a launch snapshot.
    subagentAgentSettingKeys: [MODEL_TRAINING_AGENT_SETTING_KEY],
    ...inheritBaseSpawnEnv(museDetectionSpec),

    async detectInstall(ctx) {
      const status = await detectAgentInstall(ctx, museDetectionSpec);
      capabilities = status.capabilities;
      return status;
    },

    async buildLaunchArgv(location, config, prompt, _sessionRef, launchOptions) {
      // Muse mints its own session UUID; snapshot existing sessions so
      // discoverSessionRef can identify the new one. Returning no sessionRef
      // enables that discovery path.
      await snapshotMusePreSpawnSessions(location);
      const mcp = await buildMuseTerminalMcpForLocation(location, launchOptions?.mcpServers ?? []);
      // The TUI cannot retry a rejected turn, so an unverified model stays
      // Standard here: only the verified list contributes. The model id and
      // the explicit env value are still resolved so an inherited
      // `MUSE_CONTRIBUTOR_MODE=1` can never opt this run in.
      const model = museEffectiveModelId(config.model, launchOptions?.agentSettings);
      const args = buildMuseArgs({ ...config, model }, prompt, mcp.args);
      const env = museContributorModeEnv(model, launchOptions?.agentSettings, mcp.env);
      return {
        binary: mcp.binary,
        args,
        env,
      };
    },

    async buildResumeArgv(location, config, _prompt, sessionRef, launchOptions) {
      const id = sessionRef.providerSessionId;
      const mcp = await buildMuseTerminalMcpForLocation(location, launchOptions?.mcpServers ?? []);
      const model = museEffectiveModelId(config.model, launchOptions?.agentSettings);
      const resumeConfig = { ...config, model };
      // Degenerate/legacy ref: resume the most recent session in this workspace.
      // Verified benign on real 1.0.2 with an empty store: `resume --last`
      // exits 0 with `no retained sessions found for this workspace`.
      const args = id
        ? buildMuseResumeArgs(id, resumeConfig, mcp.args)
        : ["resume", "--last", ...buildMuseArgs(resumeConfig, undefined, mcp.args)];
      const env = museContributorModeEnv(model, launchOptions?.agentSettings, mcp.env);
      return {
        binary: mcp.binary,
        args,
        env,
      };
    },

    createInitialSessionRef() {
      // CLI mints its own id in interactive mode — no pre-assign flag.
      return undefined;
    },

    async createStructuredSession(input: CreateStructuredSessionInput) {
      if (input.presentationMode !== "gui") return undefined;
      const session = await MuseMspStructuredSession.create(input);
      // Only an opted-in unknown official id can be rejected for contributor
      // mode and retried safely, so only that combination gets the wrapper.
      return museContributorAttemptCandidate(input.config.model, input.agentSettings)
        ? MuseContributorFallbackHandle.wrap(session, input)
        : session;
    },

    // Muse writes the date-sharded session dir shortly after launch; poll a
    // beat afterward and rely on watchSessionRef to catch creation.
    initialSessionRefDiscoveryDelayMs: 1000,
    discoverSessionRef: makeMuseDiscoverSessionRef(),
    watchSessionRef: makeMuseWatchSessionRef(),

    buildDirectInput(prompt, _segments, _config, projectLocation) {
      // The TUI treats bulk writes as paste, so an embedded `\r` becomes a
      // literal newline. Pause briefly between text and Enter (kimi-style).
      return [prompt, "@wait:200", projectLocation?.kind === "windows" ? "\r" : "\x1b[13;1u"];
    },

    // `muse resume <uuid>` accepts no positional prompt. Always hand the first
    // message to the ready TUI so fresh launches and resumed sessions follow
    // one lossless path.
    shouldDeferPromptToTerminal() {
      return true;
    },

    isReadyForInitialPrompt: isMuseReadyForInitialPrompt,

    formatPromptSegments: formatMusePromptSegments,

    detectTerminalStatus: detectMuseTerminalStatus,
    terminalStatusRules: MUSE_TERMINAL_STATUS_RULES,

    // `muse logout` removes the saved Meta credential (API key or login);
    // the shared registry logout action drives this on explicit user action.
    buildAcpLogoutCommand: buildAgentLogoutCommand("muse", ["logout"]),

    // `muse exec` requires the prompt as an argv argument (stdin and
    // /dev/stdin prompt files are unsupported), which matches the shared
    // one-shot fallback path used by other terminal CLIs.
    defaultOneShotModel: MUSE_DEFAULT_MODEL_ID,
    buildOneShotCommand(model, effort, prompt, _location, fast, oneShotOptions) {
      const selection = resolveCheckedOneShotBuilderSelection(
        { model, effort, fast },
        oneShotOptions,
      );
      // Reasoning effort maps natively (`--reasoning-effort`); the muse CLI has
      // no Fast lane, so false Fast is the declared-inactive legacy carrier and
      // meaningful Fast refuses instead of being silently dropped.
      assertOneShotControlsMapped(selection, { effort: true, fast: { inactive: [false] } });
      if (!prompt) return undefined;
      // Automated utility runs are never contributor work: send the Standard
      // base id and an explicit Standard mode even if the caller asked for an
      // alias or the environment inherits one.
      const standardModel = museStandardBaseModelId(model || MUSE_DEFAULT_MODEL_ID);
      return {
        command: "muse",
        args: [
          "exec",
          "--no-session-log",
          "--trust-workspace",
          "--disable-write",
          "--disable-shell",
          "--user-input-auto-resolve",
          "--model",
          standardModel,
          ...(effort ? ["--reasoning-effort", effort] : []),
          prompt,
        ],
        stdin: "",
        env: museStandardModeEnv(),
      };
    },
  };
}
