import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { msg } from "@/shared/messages";
import { grokProfileDriver } from "@/shared/agents/grok/profile";
import {
  normalizeAgentProfileInstance,
  type AgentInstanceConfig,
  type AgentStatus,
  type ProjectLocation,
  type PromptSegment,
  type SessionRef,
  type ThreadConfig,
} from "@/shared/contracts";
import { toWslUncPath } from "@/shared/wsl";
import { poracodeManagedProfileStem } from "@/shared/poracodePaths";
import { capabilitiesForPresentation } from "@/shared/agentSelection";
import { isEncryptedSecret, isRedactedSecret } from "@/shared/secretFormat";
import { inlinePromptSegmentText } from "@/shared/promptContent";
import {
  createAcpStructuredSession,
  createSharedAcpStructuredSession,
  shutdownSharedAcpProcesses,
} from "../acp";
import {
  assertOneShotControlsMapped,
  resolveCheckedOneShotBuilderSelection,
  brailleSpinnerOscTitleHint,
  createKnownSessionRef,
  detectAgentInstall,
  detectProbeLocation,
  iterm2ProgressOscHint,
  prepareAgentLocationEnvironment,
  quotePosixShellArg,
  quotePowerShellLiteral,
  type AgentAdapter,
  type AgentEnvContext,
  type CreateStructuredSessionInput,
} from "../base";
import { resolveAgentBinaryPath } from "../binaryResolver";
import { createGrokSdkSession, shouldUseGrokSdkSession } from "../cursor";
import { cursorSdkGuiCapabilities } from "../cursor/sdkModels";
import type { GrokSdkCredentials } from "../cursor/sdkCredentials";
import { applyGrokSdkProbe, probeGrokSdkRuntime } from "../cursor/sdkDetection";
import { resolveInstallNodePath, warnIfPluginManifestMissing } from "../plugin/installerBase";
import { buildGrokAcpArgs, buildGrokArgs } from "./argv";
import { resolveGrokAcpModel, resolveGrokCliModel, withGrokCliModel } from "./fastMode";
import { isGrokBuildFastModelId } from "./modelId";
import { grokNativeMcpConfig } from "./nativeMcp";
import { createGrokAcpSessionUpdateTransform } from "./acpTransform";
import {
  buildGrokCommand,
  grokDefaultCapabilities,
  grokDetectionSpec,
  probeGrokAuth,
} from "./detection";
import {
  installGrokPlugin,
  isGrokPluginInstalled,
  readBundledGrokPluginVersion,
  uninstallGrokPlugin,
} from "./plugin/install";
import {
  makeGrokDiscoverSessionRef,
  makeGrokWatchSessionRef,
  resolveGrokSessionArg,
  snapshotGrokPreSpawnSessions,
} from "./sessionFiles";

import { grokUpdater } from "./update";
import {
  cachedGrokProfileHome,
  grokCliEnv,
  grokProfileArgs,
  grokProfileEnv,
  grokProfileHomePath,
  prepareGrokProfileHome,
} from "./profile";

const GROK_PLUGIN_VERSION = readBundledGrokPluginVersion();

warnIfPluginManifestMissing("grok", GROK_PLUGIN_VERSION);

// Grok Build provider implementation.
// Docs: https://docs.x.ai/build/overview
// ACP:  https://docs.x.ai/build/cli/headless-scripting#acp
// Modes/permissions: https://docs.x.ai/build/modes-and-commands
// Enterprise auth:   https://docs.x.ai/build/enterprise

const GROK_COST_USD_TICKS_PER_DOLLAR = 10_000_000_000;

/** Parse xAI/Grok ACP `costUsdTicks` (1e-10 USD units) into standard USD cost. */
export function readGrokPromptUsageCost(
  usage: Record<string, unknown>,
): { amount: number; currency: string } | undefined {
  const ticks = usage.costUsdTicks ?? usage.cost_usd_ticks;
  if (typeof ticks === "number" && Number.isFinite(ticks) && ticks >= 0) {
    return { amount: ticks / GROK_COST_USD_TICKS_PER_DOLLAR, currency: "USD" };
  }
  return undefined;
}

export function createGrokProfileAdapter(instance: AgentInstanceConfig): AgentAdapter {
  const { id, environment } = normalizeAgentProfileInstance(instance);
  const apiKey = environment?.[grokProfileDriver.credentialEnvVar]?.value.trim();
  return createGrokAdapterForProfile({
    id,
    label: `${grokDetectionSpec.label} ${instance.displayName ?? id}`,
    homePath: grokProfileHomePath(id),
    stagingName: poracodeManagedProfileStem("grok-profile", id),
    sdkCredentials: {
      kind: "profile",
      ...(apiKey && !isEncryptedSecret(apiKey) && !isRedactedSecret(apiKey) ? { apiKey } : {}),
    },
  });
}

function createGrokAdapterForProfile(profile?: {
  id: string;
  label: string;
  homePath: string;
  stagingName: string;
  sdkCredentials: GrokSdkCredentials;
}): AgentAdapter {
  const kind = profile ? `grok:${profile.id}` : grokDetectionSpec.kind;
  const label = profile?.label ?? grokDetectionSpec.label;
  const homeFor = profile
    ? (location: ProjectLocation) => prepareGrokProfileHome(profile.homePath, location)
    : undefined;
  const cachedHomeFor = profile
    ? (location: ProjectLocation) => cachedGrokProfileHome(profile.homePath, location)
    : undefined;
  async function pluginTarget(ctx?: AgentEnvContext) {
    if (!profile || !homeFor) return undefined;
    return {
      globalGrokDirOverride: await homeFor(detectProbeLocation(ctx)),
      stagingName: profile.stagingName,
    };
  }
  async function buildRuntimeCommand(location: ProjectLocation, args: string[]) {
    const home = await homeFor?.(location);
    return buildGrokCommand(
      location,
      grokProfileArgs(home, location, args),
      resolveAgentBinaryPath(location, "grok"),
      home ? grokProfileEnv(home, location) : grokCliEnv,
    );
  }
  const detectedByEnv = new Map<
    string,
    { cli: AgentStatus; status: AgentStatus; sdkOnly: boolean }
  >();
  const sdkCredentials = profile?.sdkCredentials ?? { kind: "base" };
  function environment(location: ProjectLocation): string {
    return location.kind === "wsl" ? `wsl:${location.distro}` : location.kind;
  }
  function cliCapabilities(location: ProjectLocation) {
    return detectedByEnv.get(environment(location))?.cli.capabilities ?? grokDefaultCapabilities;
  }
  function routesToSdk(
    location: ProjectLocation,
    config: Pick<ThreadConfig, "runtimeVariant">,
    sessionRef?: SessionRef,
  ): boolean {
    // Older Grok sessions were ACP, regardless of the current draft. The
    // SDK-only default applies exclusively to fresh config without a choice.
    const variant = config.runtimeVariant;
    if (sessionRef || variant !== undefined) {
      return shouldUseGrokSdkSession(
        variant === undefined ? {} : { runtimeVariant: variant },
        sessionRef,
      );
    }
    return detectedByEnv.get(environment(location))?.sdkOnly === true;
  }
  function requireTerminalRuntime(
    location: ProjectLocation,
    config: ThreadConfig,
    sessionRef?: SessionRef,
  ) {
    if (routesToSdk(location, config, sessionRef)) {
      throw new Error(msg("cursor.terminalUnavailable"));
    }
  }

  return {
    nativeMcpConfig: (ctx) => {
      if (!cachedHomeFor) return ctx.envKind === "wsl" ? undefined : grokNativeMcpConfig();
      const location = detectProbeLocation(ctx);
      const home = cachedHomeFor(location);
      if (!home) return undefined;
      return grokNativeMcpConfig(
        location.kind === "wsl"
          ? toWslUncPath(location.distro, `${home}/config.toml`)
          : join(home, "config.toml"),
      );
    },
    kind,
    label,
    binary: grokDetectionSpec.binary,
    supportsDeferredMcpAuthorization: true,
    skillSupport: {
      roots: [
        {
          id: "grok",
          label,
          globalPath: profile ? "skills" : ".grok/skills",
          projectPath: ".grok/skills",
          ...(profile
            ? { globalBasePath: profile.homePath }
            : { globalOverride: { env: "GROK_HOME", path: "skills" } }),
        },
        ...(!profile
          ? [
              {
                id: "claude",
                label: "Claude-compatible skills",
                globalPath: ".claude/skills",
                projectPath: ".claude/skills",
              },
            ]
          : []),
        {
          // Grok "scans `.agents/skills/` at each tier (alongside `.grok/`)"
          // per the shipped binary's own help text.
          id: "agents",
          label: "Shared agent skills",
          globalPath: ".agents/skills",
          projectPath: ".agents/skills",
        },
      ],
      invocation: "slash",
      precedence: {
        global: profile ? ["grok", "agents"] : ["grok", "agents", "claude"],
        project: profile ? ["grok", "agents"] : ["grok", "agents", "claude"],
      },
    },
    ...(!profile && grokDetectionSpec.update
      ? { update: grokDetectionSpec.update, ...grokUpdater }
      : {}),
    capabilities: grokDefaultCapabilities,
    resolveLaunchCapabilities({ location, presentationMode, config, sessionRef }) {
      const detected = detectedByEnv.get(environment(location));
      const sdk = routesToSdk(location, config ?? {}, sessionRef);
      const mode = presentationMode ?? (sdk ? "gui" : "terminal");
      if (mode === "gui" && sdk) {
        return (
          detected?.status.runtimeVariants?.sdk?.capabilities ?? {
            ...grokDefaultCapabilities,
            ...cursorSdkGuiCapabilities([]),
            supportsOneShot: false,
            presentationModes: ["gui"],
          }
        );
      }
      const cli = capabilitiesForPresentation(cliCapabilities(location), mode);
      return mode === "gui"
        ? { ...cli, presentationMode: "gui", liveInputMode: "server", supportsDirectInput: false }
        : cli;
    },
    // WSL OAuth/login flows open a browser; neutralise so PTY does not hang.
    spawnEnv: { wsl: { BROWSER: "/bin/true" } },

    // Grok emits a braille-spinner prefix in OSC 0 titles while a turn is
    // active ("⠴ - Waiting - grok") and clears back to plain "grok" when idle.
    // It also speaks the iTerm2 OSC 9;4 progress sub-protocol (state 0 = idle,
    // 1/3 = working). Kept as a redundant signal alongside the L1 hook plugin
    // — do not set oscHintsDeferToHookPlugin.
    handleOscNotification: iterm2ProgressOscHint,
    handleOscTitle: brailleSpinnerOscTitleHint,

    buildGoalControlPrompt(control) {
      return control.action === "pause" || control.action === "resume" || control.action === "clear"
        ? `/goal ${control.action}`
        : undefined;
    },

    pluginId: "poracode-status@grok",
    pluginVersion: GROK_PLUGIN_VERSION,
    minProtocolVersion: 1,

    async isPluginSupported() {
      return true;
    },
    async isPluginInstalled(ctx) {
      return isGrokPluginInstalled(ctx, await pluginTarget(ctx));
    },
    async installPlugin(ctx) {
      const node = await resolveInstallNodePath(ctx);
      if (!node.ok) return node;
      const result = await installGrokPlugin(ctx, {
        resolvedNodePath: node.nodePath,
        ...(await pluginTarget(ctx)),
      });
      if (!result.ok) return result;
      return { ok: true, version: result.version };
    },
    async uninstallPlugin(ctx) {
      await uninstallGrokPlugin(ctx, await pluginTarget(ctx));
    },
    // No `pluginLaunchExtras` env/args needed — Grok auto-loads
    // `~/.grok/hooks/poracode-status.json` written at install time, and
    // `PORACODE_HOOK_*` env is injected by the coordinator.
    async pluginLaunchExtras() {
      return {};
    },

    async detectInstall(ctx) {
      const location = detectProbeLocation(ctx);
      const detectCli = async () => {
        const home = await homeFor?.(location);
        if (!home) return detectAgentInstall(ctx, grokDetectionSpec);
        const { update: _update, ...spec } = grokDetectionSpec;
        const env = grokProfileEnv(home, location);
        const loginArgs = grokProfileArgs(
          home,
          location,
          location.kind === "wsl" ? ["login", "--device-auth"] : ["login"],
        );
        const quote = location.kind === "windows" ? quotePowerShellLiteral : quotePosixShellArg;
        const status = await detectAgentInstall(ctx, {
          ...spec,
          kind,
          label,
          baseSpawnEnv: env,
          loginCommand: ["grok", ...loginArgs.map(quote)].join(" "),
          authProbes: [probeGrokAuth],
        });
        return {
          ...status,
          preferTerminalLogin: true,
          authLogoutSupported: status.installed,
          authMethods: [
            {
              id: "grok-profile-login",
              type: "terminal" as const,
              name: `Sign in to ${label}`,
              args: loginArgs,
              env,
            },
          ],
        };
      };
      const [cli, sdk] = await Promise.all([detectCli(), probeGrokSdkRuntime(ctx, sdkCredentials)]);
      const status = applyGrokSdkProbe(cli, sdk);
      detectedByEnv.set(environment(location), {
        cli,
        status,
        sdkOnly:
          status.runtimeVariants?.acp?.installed === false &&
          sdk.installed &&
          sdk.authState === "authenticated",
      });
      return status;
    },

    async buildLaunchArgv(location, config, prompt, sessionRef, _launchOptions) {
      requireTerminalRuntime(location, config, sessionRef);
      const cwd = location.kind === "wsl" ? location.linuxPath : location.path;
      // Snapshot existing session dirs so discoverSessionRef can identify the
      // new UUID Grok creates if the pre-assigned `-s` id is ever ignored and
      // the PTY ends up creating its own session.
      const home = await homeFor?.(location);
      await snapshotGrokPreSpawnSessions(location, cwd, home);

      // Resolve the session ID before spawning the PTY: resume a known one
      // with `-r`, otherwise pre-assign a fresh UUID with `-s` (grok 0.2.118,
      // works on native and WSL alike). Grok normally materializes the
      // session dir within ~1s of boot; a known id whose dir never appeared
      // (launch died at startup) is re-assigned via `-s`
      // (see resolveGrokSessionArg).
      const known = sessionRef?.providerSessionId;
      const sessionId = known ?? randomUUID();
      const sessionArg = known
        ? await resolveGrokSessionArg(location, cwd, known, home)
        : ({ kind: "new", sessionId } as const);

      const args = buildGrokArgs(
        withGrokCliModel(config, cliCapabilities(location).fastModels),
        prompt,
        sessionArg,
      );
      // Returning the id as sessionRef lets the runtime skip post-spawn
      // discovery on the happy path (mirrors gemini/cursor).
      // discoverSessionRef stays wired up as the fallback.
      return {
        binary: "grok",
        args: grokProfileArgs(home, location, args),
        env: home ? grokProfileEnv(home, location) : grokCliEnv,
        sessionRef: createKnownSessionRef(sessionId),
      };
    },

    async buildResumeArgv(location, config, prompt, sessionRef) {
      requireTerminalRuntime(location, config, sessionRef);
      const home = await homeFor?.(location);
      const cwd = location.kind === "wsl" ? location.linuxPath : location.path;
      const known = sessionRef?.providerSessionId;
      const args = buildGrokArgs(
        withGrokCliModel(config, cliCapabilities(location).fastModels),
        prompt,
        known ? await resolveGrokSessionArg(location, cwd, known, home) : undefined,
      );
      return {
        binary: "grok",
        args: grokProfileArgs(home, location, args),
        env: home ? grokProfileEnv(home, location) : grokCliEnv,
      };
    },

    async createStructuredSession(input: CreateStructuredSessionInput) {
      if (input.presentationMode === "terminal") return undefined;
      if (routesToSdk(input.projectLocation, input.config, input.sessionRef)) {
        return createGrokSdkSession(input, sdkCredentials);
      }
      await prepareAgentLocationEnvironment(input.projectLocation);
      const acpArgs = buildGrokAcpArgs(
        withGrokCliModel(input.config, cliCapabilities(input.projectLocation).fastModels),
      );
      const command = await buildRuntimeCommand(input.projectLocation, [
        ...acpArgs,
        "agent",
        "stdio",
      ]);
      const sessionInput: CreateStructuredSessionInput = {
        ...input,
        // Grok ACP proxies ReadFile through the client, including SKILL.md
        // loads from ~/.grok/bundled/skills and ~/.grok/skills. Without a
        // home-dir carve-out the shared fs bridge rejects those paths as
        // outside the project and every global/bundled skill fails.
        acpFsAgentHomeDirs: [profile ? profile.homePath.slice(2) : ".grok"],
        acpSessionUpdateTransform: createGrokAcpSessionUpdateTransform(),
      };
      const overrides = {
        resolveModelConfig: resolveGrokAcpModel,
        behavior: { promptUsageCost: readGrokPromptUsageCost },
      };
      return input.projectLocation.kind === "wsl"
        ? createAcpStructuredSession(command, sessionInput, overrides)
        : await createSharedAcpStructuredSession(command, sessionInput, { scope: kind }, overrides);
    },
    shutdown: () => shutdownSharedAcpProcesses(kind),

    async buildAcpAuthCommand(ctx?: AgentEnvContext) {
      const location = detectProbeLocation(ctx);
      await prepareAgentLocationEnvironment(location, { signal: ctx?.signal });
      return buildRuntimeCommand(location, ["--no-auto-update", "agent", "stdio"]);
    },

    async buildAcpLogoutCommand(ctx?: AgentEnvContext) {
      const location = detectProbeLocation(ctx);
      await prepareAgentLocationEnvironment(location, { signal: ctx?.signal });
      return buildRuntimeCommand(location, ["logout"]);
    },

    createInitialSessionRef() {
      return undefined;
    },

    // After a PTY Grok launch we discover the real native session UUID that
    // Grok wrote to ~/.grok/sessions/<cwd>/<uuid>/ (the directory name is the
    // stable ID). Subsequent CLI resumes then use precise `-r <id>` and the
    // Chat (ACP) + Terminal tabs share the exact same Grok session.
    initialSessionRefDiscoveryDelayMs: 1200,
    discoverSessionRef: makeGrokDiscoverSessionRef(homeFor),
    watchSessionRef: makeGrokWatchSessionRef(cachedHomeFor),

    buildDirectInput(prompt) {
      // Grok TUI may batch pasted input (especially on fresh/resumed sessions);
      // space out the submit slightly so the composer treats it as typed text + enter.
      return [prompt, "@wait:120", "\r"];
    },

    isReadyForInitialPrompt(text) {
      const t = text.toLowerCase();
      if (t.includes("grok build")) return true;
      if (/type @|mention files|\/ commands/i.test(text)) return true;
      // 0.2.x composer footer ("Shift+Tab:mode") — present on both the
      // welcome screen and resumed sessions (verified live on 0.2.118).
      if (t.includes("shift+tab")) return true;
      return false;
    },

    formatPromptSegments(segments: PromptSegment[]) {
      // Grok supports @path style file references in prompts (similar to others).
      const attachments = segments.filter((s) => s.kind === "attachment");
      const rest = segments.filter((s) => s.kind !== "attachment");
      const attachmentLines = attachments.map((s) => `@${s.path}`).join(" ");
      const restStr = rest.map(inlinePromptSegmentText).join("");
      return attachmentLines ? `${restStr}\n\n${attachmentLines} ` : restStr;
    },

    // Grok's TUI has no CLI flag for an initial interactive prompt — the only
    // headless prompt path is `grok -p` (non-interactive). Defer the prompt to
    // the PTY: the runtime queues it as `pendingTerminalPrompt` and types it
    // via `buildDirectInput` once `isReadyForInitialPrompt` fires.
    shouldDeferPromptToTerminal() {
      return true;
    },

    // One-shot (title / commit) generation reuses Grok's documented headless
    // path: `grok -p <prompt>`. `--always-approve` keeps the non-interactive run
    // from blocking on a tool-approval prompt it cannot answer (mirrors the
    // launch/ACP bypass in argv.ts). Grok 1.0.5 advertises grok-4.6 as its
    // default model (grok-4.5 remains selectable), so utility runs use the same
    // live catalog default.
    defaultOneShotModel: "grok-4.6",
    buildOneShotCommand(model, effort, prompt, location, fast, oneShotOptions) {
      const selection = resolveCheckedOneShotBuilderSelection(
        { model, effort, fast },
        oneShotOptions,
      );
      const target = location ?? detectProbeLocation(undefined);
      // Fast uses the advertised sibling model, never an invented CLI flag.
      const resolvedModel = resolveGrokCliModel(selection, cliCapabilities(target).fastModels);
      assertOneShotControlsMapped(selection, {
        effort: true,
        fast: resolvedModel && isGrokBuildFastModelId(resolvedModel) ? true : { inactive: [false] },
      });
      if (!prompt || detectedByEnv.get(environment(target))?.cli.installed === false)
        return undefined;
      const args = ["--no-auto-update", "-p", prompt];
      if (resolvedModel) args.push("-m", resolvedModel);
      if (effort) args.push("--reasoning-effort", effort);
      args.push("--always-approve");
      const invocation = { command: "grok", args, stdin: "", env: grokCliEnv };
      if (!homeFor) return invocation;
      return homeFor(target).then((home) => ({
        ...invocation,
        args: grokProfileArgs(home, target, args),
        env: grokProfileEnv(home, target),
      }));
    },
  };
}

export function createGrokAdapter(): AgentAdapter {
  return createGrokAdapterForProfile();
}
