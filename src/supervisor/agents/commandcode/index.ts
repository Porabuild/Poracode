import { isAbsolute } from "node:path";
import type { AgentCapability, PromptSegment } from "@/shared/contracts";
import { inlinePromptSegmentText } from "@/shared/promptContent";
import { createAcpStructuredSession } from "../acp";
import {
  assertOneShotControlsMapped,
  resolveCheckedOneShotBuilderSelection,
  detectAgentInstall,
  type AgentAdapter,
  type TerminalStatusHint,
  inheritBaseSpawnEnv,
  prepareAgentLocationEnvironment,
} from "../base";
import { resolveAgentBinaryPath } from "../binaryResolver";
import { resolveInstallNodePath, warnIfPluginManifestMissing } from "../plugin/installerBase";
import { buildCommandCodeArgs } from "./argv";
import {
  buildCommandCodeAcpCommand,
  resolveCommandCodeAcpMode,
  resolveCommandCodePromptErrorReason,
} from "./acp";
import { normalizeCommandCodePermissionRequest } from "./acpRequests";
import { attachCommandCodeSubagentSteps, normalizeCommandCodeSessionUpdate } from "./acpUpdates";
import { commandCodeMcpLaunch } from "./mcp";
import { commandCodeDetectionSpec, defaultCommandCodeCapabilities } from "./detection";
import {
  installCommandCodePlugin,
  isCommandCodePluginInstalled,
  readBundledCommandCodePluginVersion,
  uninstallCommandCodePlugin,
} from "./plugin/install";
import { detectCommandCodeInvalidSessionRef } from "./session";
import {
  isUuid,
  makeCommandCodeDiscoverSessionRef,
  makeCommandCodeWatchSessionRef,
  snapshotCommandCodePreSpawnSessions,
} from "./sessionFiles";
import { COMMANDCODE_TERMINAL_STATUS_RULES, detectCommandCodeTerminalStatus } from "./terminal";

export { detectCommandCodeInvalidSessionRef } from "./session";

const COMMANDCODE_PLUGIN_VERSION = readBundledCommandCodePluginVersion();

warnIfPluginManifestMissing("commandcode", COMMANDCODE_PLUGIN_VERSION);

/**
 * Command Code's L1 `Stop` hook owns the authoritative working→idle edge, so
 * while a hook is active we only let the L2 terminal-text fallback surface
 * `working` (for follow-up text turns, which have no turn-start hook) and the
 * interactive `needs_approval` / `needs_reply` states (no hook event exists for
 * those). `idle` is suppressed here so a stale spinner frame can never beat the
 * `Stop` hook to the idle transition.
 */
function commandCodeHookActiveTerminalFallback(hint: TerminalStatusHint): boolean {
  return hint.status !== "idle";
}

export function createCommandCodeAdapter(): AgentAdapter {
  let capabilities: AgentCapability = defaultCommandCodeCapabilities;

  return {
    kind: commandCodeDetectionSpec.kind,
    label: commandCodeDetectionSpec.label,
    binary: commandCodeDetectionSpec.binary,
    skillSupport: {
      roots: [
        {
          id: "commandcode",
          label: commandCodeDetectionSpec.label,
          globalPath: ".commandcode/skills",
          projectPath: ".commandcode/skills",
        },
        {
          // Command Code scans `.agents/skills` alongside its own folder
          // (verified against the shipped binary's scan literals).
          id: "agents",
          label: "Shared agent skills",
          globalPath: ".agents/skills",
          projectPath: ".agents/skills",
        },
      ],
      invocation: "slash",
      precedence: {
        global: ["commandcode", "agents"],
        project: ["commandcode", "agents"],
      },
    },
    // Surface the update spec on the adapter (not just on the detection status)
    // so the shared updater and the npm "latest version" probe behind the
    // Settings registry card can read `adapter.update`. Mirrors every other
    // native adapter; without it the not-installed card shows no version.
    ...(commandCodeDetectionSpec.update ? { update: commandCodeDetectionSpec.update } : {}),
    buildUpdateCommand(ctx, _status, installPath) {
      if (ctx.envKind !== "posix" || !installPath || !isAbsolute(installPath)) return undefined;
      // The self-updater uses `npm prefix -g`, which can point at a different
      // Node installation when the detected launcher links into an older prefix.
      const packageDir = installPath.lastIndexOf("/lib/node_modules/command-code/");
      if (packageDir < 0) return undefined;
      return {
        binary: "npm",
        args: [
          "install",
          "-g",
          "command-code@latest",
          "--prefix",
          installPath.slice(0, packageDir) || "/",
        ],
        strategy: "npm-global",
      };
    },
    postUpdateHealthArgs: ["--version"],
    get capabilities() {
      return capabilities;
    },
    // `command-code login` opens a browser for OAuth; BROWSER=/bin/true keeps
    // the WSL flow from trying to `xdg-open` inside the distro and hanging the
    // PTY (the user completes auth via the printed URL instead).
    spawnEnv: {
      wsl: { BROWSER: "/bin/true" },
    },
    // Disables the CLI's background self-updater so no lane can spawn a
    // detached `npm i` terminal window.
    ...inheritBaseSpawnEnv(commandCodeDetectionSpec),
    // Native ACP omits stdio cwd; the shared launcher preserves it for both surfaces.
    mcpRequiresStdioCwdProxy: true,

    // ── CLI hook plugin support ──────────────────────────────────────────
    // Command Code emits no OSC; its Claude-compatible hook system is the only
    // stable working/idle signal. `Stop` → idle is authoritative (full L1, not
    // partialL1). Install is manual-only (the launch path never installs a
    // missing plugin) and the hooks live in the user's `~/.commandcode/
    // settings.json`, which the CLI auto-trusts.
    pluginId: "poracode-status@commandcode",
    pluginVersion: COMMANDCODE_PLUGIN_VERSION,
    minProtocolVersion: 1,
    async isPluginSupported() {
      // Native: forward.mjs runs under Electron-as-Node via a generated
      // wrapper. WSL: install resolves a distro node. Always supported.
      return true;
    },
    async isPluginInstalled(ctx) {
      return isCommandCodePluginInstalled(ctx);
    },
    async installPlugin(ctx) {
      const node = await resolveInstallNodePath(ctx);
      if (!node.ok) return node;
      const result = await installCommandCodePlugin(ctx, { resolvedNodePath: node.nodePath });
      if (!result.ok) return result;
      return { ok: true, version: result.version };
    },
    async uninstallPlugin(ctx) {
      await uninstallCommandCodePlugin(ctx);
    },

    async detectInstall(ctx) {
      const status = await detectAgentInstall(ctx, commandCodeDetectionSpec);
      capabilities = status.capabilities;
      return status;
    },

    async buildLaunchArgv(location, config, prompt, _sessionRef, options) {
      // `command-code` has no flag to pre-assign or report a session id, so we
      // snapshot the existing transcripts here and let the runtime discover the
      // real id afterward (discoverSessionRef below). Returning no sessionRef
      // is what enables that discovery path; resume then targets the exact id.
      const cwd = location.kind === "wsl" ? location.linuxPath : location.path;
      await snapshotCommandCodePreSpawnSessions(location, cwd);
      const mcp = await commandCodeMcpLaunch(location, options?.mcpServers);
      return {
        ...mcp,
        binary: "command-code",
        args: [...mcp.args, ...buildCommandCodeArgs(config, prompt)],
      };
    },

    async buildResumeArgv(location, config, prompt, sessionRef, options) {
      // Resume the exact discovered session id (`--resume <id>`). A dead/stale
      // id surfaces command-code's "found to resume" error, which the runtime
      // recovers by relaunching fresh (see detectCommandCodeInvalidSessionRef)
      // — same contract as grok/codex. A non-UUID ref (legacy/degenerate) falls
      // back to `--continue`.
      const id = sessionRef?.providerSessionId;
      const args = buildCommandCodeArgs(config, prompt, id && isUuid(id) ? id : "");
      const mcp = await commandCodeMcpLaunch(location, options?.mcpServers);
      return { ...mcp, binary: "command-code", args: [...mcp.args, ...args] };
    },

    async createStructuredSession(input) {
      // ACP allocates the ID before the transcript exists. Terminal launches
      // must create their own session rather than resume that unwritten ID.
      if (input.presentationMode !== "gui") return undefined;
      await prepareAgentLocationEnvironment(input.projectLocation);
      const session = createAcpStructuredSession(
        buildCommandCodeAcpCommand(
          input.projectLocation,
          resolveAgentBinaryPath(input.projectLocation, "command-code"),
        ),
        {
          ...input,
          // The harness owns filesystem and terminal permissions itself.
          acpFsTextCapability: false,
          acpTerminalCapability: false,
          acpSessionUpdateTransform: normalizeCommandCodeSessionUpdate,
        },
        {
          resolveMode: resolveCommandCodeAcpMode,
          permissionRequestTransform: normalizeCommandCodePermissionRequest,
          promptErrorReason: resolveCommandCodePromptErrorReason,
          // promptResult usage is cumulative consumption; native usage_update
          // carries authoritative context occupancy (including compaction).
          behavior: { promptUsageReportsContext: false, strictConfigSelection: true },
        },
      );
      if (session) attachCommandCodeSubagentSteps(session);
      return session;
    },

    createInitialSessionRef() {
      return undefined;
    },

    // `command-code` writes the transcript only on the first message, so poll a
    // beat after launch and rely on watchSessionRef to catch the file's
    // creation. Mirrors codex's discovery cadence.
    initialSessionRefDiscoveryDelayMs: 1000,
    discoverSessionRef: makeCommandCodeDiscoverSessionRef(),
    watchSessionRef: makeCommandCodeWatchSessionRef(),

    buildDirectInput(prompt) {
      // The TUI treats bulk writes as a paste, so an embedded `\r` becomes a
      // literal newline instead of submitting. Pause ~40ms between the text and
      // the Enter key so they arrive as separate events.
      return [prompt, "@wait:40", "\r"];
    },

    formatPromptSegments(segments: PromptSegment[]) {
      const attachments = segments.filter((s) => s.kind === "attachment");
      const rest = segments.filter((s) => s.kind !== "attachment");
      const attachmentLines = attachments.map((s) => `@${s.path}`).join(" ");
      const restStr = rest.map(inlinePromptSegmentText).join("");
      return attachmentLines ? `${restStr}\n\n${attachmentLines} ` : restStr;
    },

    detectTerminalStatus: detectCommandCodeTerminalStatus,
    terminalStatusRules: COMMANDCODE_TERMINAL_STATUS_RULES,
    shouldApplyTerminalStatusWhileHookActive: commandCodeHookActiveTerminalFallback,
    // Command Code emits no turn-START hook (only PreToolUse/PostToolUse/Stop),
    // so a pure-text turn would otherwise show no `working`. Flip to working on
    // submit; the `Stop` hook returns it to idle.
    optimisticWorkingOnSubmit: true,
    detectInvalidSessionRef: detectCommandCodeInvalidSessionRef,

    allowsImplicitOneShotModel: true,

    buildOneShotCommand(model, effort, prompt, _location, fast, oneShotOptions) {
      const selection = resolveCheckedOneShotBuilderSelection(
        { model, effort, fast },
        oneShotOptions,
      );
      // Reasoning effort maps natively (`--effort`); the command-code CLI has
      // no Fast lane, so false Fast is the declared-inactive legacy carrier and
      // meaningful Fast refuses instead of being silently dropped.
      assertOneShotControlsMapped(selection, { effort: true, fast: { inactive: [false] } });
      if (!prompt) return undefined;
      return {
        command: "command-code",
        args: [
          "--trust",
          "--skip-onboarding",
          "--no-session",
          ...(model ? ["--model", model] : []),
          ...(effort ? ["--effort", effort] : []),
          "-p",
          prompt,
        ],
        stdin: "",
      };
    },

    // The headless child lane remains available. `--trust` skips folder trust; `--yolo`
    // is the actual tool-permission bypass required because a one-shot child has
    // no interactive approval channel and must never block on input.
    buildSubagentOneShotCommand({ model, effort, prompt }) {
      return {
        command: "command-code",
        args: [
          "--trust",
          "--skip-onboarding",
          "--no-session",
          "--yolo",
          ...(model ? ["--model", model] : []),
          ...(effort ? ["--effort", effort] : []),
          "-p",
          prompt,
        ],
        stdin: "",
      };
    },
  };
}
