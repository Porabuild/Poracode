import { createCodexProfileContext, type CodexAdapterOptions } from "./profileContext";
import {
  clampCodexLocalCapabilities,
  codexLocalProfileArgs,
  codexManagedLocalProfileHome,
} from "@/shared/agents/codex/localProfile";
import { poracodeManagedProfileNamespace } from "@/shared/poracodePaths";
import type { AgentCapability, AgentInstanceConfig, ProjectLocation } from "@/shared/contracts";
import { codexProfileKind, parseCodexProfileInstanceConfig } from "@/shared/contracts";
import type { OscNotification } from "@/shared/osc";
import {
  assertOneShotControlsMapped,
  resolveCheckedOneShotBuilderSelection,
  batchWslCommandsAsync,
  brailleSpinnerOscTitleHint,
  buildAgentCommand,
  createKnownSessionRef,
  detectAgentInstall,
  detectProbeLocation,
  getOscNotificationText,
  prepareAgentLocationEnvironment,
  watchSessionPaths,
  type AgentAdapter,
  type CreateStructuredSessionInput,
  type TerminalStatusHint,
} from "../base";
import { resolveNativeTildePath } from "../base/sessionFs";
import { resolveAgentBinaryPath } from "../binaryResolver";
import { CodexStructuredSession } from "./acp";
import { primeCodexAgentsConfigSupport } from "./agentsConfigSupport";
import { readCodexConfigDefaults } from "./configDefaults";
import { PERSISTED_RUNTIME_PAYLOAD_FORMAT_OWNER_KEY } from "./persistedRuntimePayload";
import { buildCodexArgvFor, codexExtraArgsPosition, primeCodexGoalsSupport } from "./argv";
import { codexDefaultCapabilities, codexDetectionSpec } from "./detection";
import { detectRateLimitPrompt } from "./rateLimitPrompt";
import { shutdownSpawnedCodexAppServers } from "./serverPool";
import { resolveInstallNodePath, warnIfPluginManifestMissing } from "../plugin/installerBase";
import {
  codexHooksFeatureFlagForSemver,
  getCodexPluginPaths,
  installCodexPlugin,
  isCodexPluginInstalled,
  seedNativeCodexHome,
  isCodexSemverSupportedForHooks,
  isCodexVersionSupportedForHooks,
  parseCodexVersionLine,
  probeCodexCliSemver,
  readBundledCodexPluginVersion,
  uninstallCodexPlugin,
} from "./plugin/install";
import { listNativeCodexPlugins } from "./nativePlugins";
import {
  describeCodexLocation,
  isInteractiveCodexRollout,
  readCodexRolloutMetaForLocationAsync,
  readCodexRolloutsForLocation,
  readCodexRolloutsForLocationAsync,
  readCodexSessionIndexForLocation,
  readCodexSessionIndexForLocationAsync,
  resolveCodexSessionWatchPaths,
} from "./session";
import type { CodexRolloutMeta } from "./sessionFiles";
import { createCodexSessionImport } from "./sessionImport";
import { detectCodexReadyForInitialPrompt } from "./terminal";

export { buildCodexAppServerCommand } from "./argv";
export { deriveCodexStructuredState, parseCodexSocketMessage } from "./acp";
export { detectCodexReadyForInitialPrompt, detectCodexUpdatePrompt } from "./terminal";

const CODEX_PLUGIN_VERSION = readBundledCodexPluginVersion();
const CODEX_MIN_HOOKS_VERSION_LABEL = "0.122.0";

warnIfPluginManifestMissing(
  "codex",
  CODEX_PLUGIN_VERSION,
  "Expected at src/supervisor/agents/codex/plugin/ (dev) or " +
    "resources/agent-plugins/codex/ (packaged, staged by scripts/prepare-agent-plugins.mjs).",
);

function codexOscHint(notification: OscNotification): TerminalStatusHint | null {
  const t = getOscNotificationText(notification);
  if (
    t.includes("approval") ||
    t.includes("permission-requested") ||
    t.includes("permission_requested") ||
    t.includes("needs_approval") ||
    // Plan-mode prompt: Codex pauses after presenting a plan until the user
    // approves / edits / rejects. Emits OSC 9 with body "Plan mode prompt: …".
    t.includes("plan mode prompt")
  ) {
    return { status: "needs_approval", attention: "needs_approval", corroborated: true };
  }
  // Codex 0.122+ uses notify (OSC 9 / 777 / 99) per Growl/notify semantics:
  // the terminal emits a notification whenever a turn ends (and then includes
  // the assistant's response text as the body). So any OSC notification that
  // doesn't match an approval / prompt keyword corresponds to "turn complete"
  // → idle.
  //
  // We still keep the explicit keyword match above so an approval-style notify
  // wins, even if it happens to also carry response text.
  if (t.length > 0) {
    return { status: "idle", attention: "none", corroborated: true };
  }
  return null;
}

async function resolveCodexHooksFeatureFlag(ctx: {
  envKind: "windows" | "wsl" | "posix";
  wslDistro?: string;
}): Promise<string> {
  if (ctx.envKind === "wsl" && ctx.wslDistro) {
    const [verOut] = await batchWslCommandsAsync(ctx.wslDistro, ["codex --version"]);
    const versionLine =
      verOut?.stdout
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? "";
    return codexHooksFeatureFlagForSemver(parseCodexVersionLine(versionLine));
  }
  return codexHooksFeatureFlagForSemver(probeCodexCliSemver());
}

/**
 * A profile is a second Codex account: its own `CODEX_HOME` (auth, config,
 * sessions), its own hook overlay, and its own pooled app-server. Everything
 * else — argv shape, plugin assets, status mapping — is the base adapter.
 */
export function createCodexProfileAdapter(instance: AgentInstanceConfig): AgentAdapter {
  const cfg = parseCodexProfileInstanceConfig(instance.config);
  const profileLabel = instance.displayName ?? instance.id;
  return createCodexAdapter({
    kind: codexProfileKind(instance.id),
    label: `Codex ${profileLabel}`,
    profileId: instance.id,
    homeDir: cfg.local
      ? codexManagedLocalProfileHome(instance.id, poracodeManagedProfileNamespace())
      : cfg.homeDir,
    ...(cfg.local ? { local: cfg.local } : {}),
  });
}

export function createCodexAdapter(options: CodexAdapterOptions = {}): AgentAdapter {
  let capabilities: AgentCapability = options.local
    ? clampCodexLocalCapabilities(codexDefaultCapabilities, options.local.model)
    : codexDefaultCapabilities;
  let preSpawnRolloutIds = new Set<string>();
  let preSpawnStartedAt = 0;
  const kind = options.kind ?? codexDetectionSpec.kind;
  const nativeHomeDir =
    options.homeDir !== undefined ? resolveNativeTildePath(options.homeDir) : undefined;
  const label = options.label ?? codexDetectionSpec.label;

  const {
    isProfile,
    profileEnv,
    withProfileEnv,
    overlayFor,
    sessionHomes,
    pluginDiscoveryHome,
    detectionSpec,
  } = createCodexProfileContext(options);

  return {
    kind,
    runtimePayloadFormatOwnerKey: PERSISTED_RUNTIME_PAYLOAD_FORMAT_OWNER_KEY,
    label,
    binary: codexDetectionSpec.binary,
    supportsDeferredMcpAuthorization: true,
    sessionImport: createCodexSessionImport(nativeHomeDir),
    skillSupport: {
      roots: [
        {
          id: "codex",
          label,
          globalPath: ".codex/skills",
          builtInPath: ".system",
          // A profile lists and installs skills in its own CODEX_HOME.
          ...(options.homeDir ? { globalBasePath: options.homeDir } : {}),
          globalOverride: { env: "CODEX_HOME", path: "skills" },
        },
        {
          // Codex natively scans `.agents/skills` from the working directory
          // through the repository root, plus the user's home directory.
          id: "agents",
          label: "Shared agent skills",
          globalPath: ".agents/skills",
          projectPath: ".agents/skills",
        },
      ],
      invocation: "dollar",
      precedence: {
        global: ["agents", "codex", "codex-built-in"],
        project: ["agents"],
      },
    },
    listNativePlugins: async (ctx) => listNativeCodexPlugins(ctx, await pluginDiscoveryHome(ctx)),
    readConfigDefaults: () => readCodexConfigDefaults(nativeHomeDir),
    ...(codexDetectionSpec.update ? { update: codexDetectionSpec.update } : {}),
    // The npm launcher resolves its native binary from an optional platform
    // package; an update that drops it leaves a shim that cannot start Codex.
    postUpdateHealthArgs: ["--version"],
    get capabilities() {
      return capabilities;
    },
    spawnEnv: { wsl: { BROWSER: "/bin/true" } },
    pluginId: "poracode-status@codex",
    pluginVersion: CODEX_PLUGIN_VERSION,
    minProtocolVersion: 1,
    async isPluginSupported(ctx) {
      // Profiles stage their hook overlay natively only: the WSL overlay is
      // seeded from the distro's `~/.codex` and cannot follow a profile home.
      if (isProfile && ctx.envKind === "wsl") return false;
      // Node availability is now handled by the runtime resolver during
      // installPlugin (probe-first with auto-install fallback). We only
      // gate hook support on the codex CLI version itself.
      if (ctx.envKind === "wsl" && ctx.wslDistro) {
        const [verOut] = await batchWslCommandsAsync(ctx.wslDistro, ["codex --version"]);
        const versionLine =
          verOut?.stdout
            .split("\n")
            .map((line) => line.trim())
            .find((line) => line.length > 0) ?? "";
        const v = parseCodexVersionLine(versionLine);
        if (!isCodexSemverSupportedForHooks(v)) {
          console.warn(
            `[codex] WSL hook plugin unsupported in distro ${ctx.wslDistro}: ` +
              `need codex-cli >= ${CODEX_MIN_HOOKS_VERSION_LABEL}, got ${
                versionLine || "(unparseable `codex --version` output)"
              }`,
          );
          return false;
        }
        return true;
      }
      return isCodexVersionSupportedForHooks();
    },
    async isPluginInstalled(ctx) {
      return isCodexPluginInstalled(ctx, await overlayFor(ctx));
    },
    async installPlugin(ctx) {
      const node = await resolveInstallNodePath(ctx);
      if (!node.ok) return node;
      const result = await installCodexPlugin(ctx, {
        resolvedNodePath: node.nodePath,
        overlay: await overlayFor(ctx),
      });
      if (!result.ok) return result;
      return { ok: true, version: result.version };
    },
    async uninstallPlugin(ctx) {
      await uninstallCodexPlugin(ctx, await overlayFor(ctx));
    },
    async pluginLaunchExtras(ctx) {
      const overlay = await overlayFor(ctx);
      const paths = await getCodexPluginPaths(ctx, overlay);
      // The install step links state files once; a profile that signs in
      // afterwards needs its new auth.json linked before this launch.
      if (overlay)
        seedNativeCodexHome(paths.codexHomeDir, overlay.sourceHomeDir, { profileOverlay: true });
      const hooksFeatureFlag = await resolveCodexHooksFeatureFlag(ctx);
      return {
        args: ["--enable", hooksFeatureFlag],
        // An unresolved WSL home must leave CODEX_HOME unset rather than pin
        // it to "" (which Codex would resolve relative to its cwd).
        ...(paths.codexHomeDir ? { env: { CODEX_HOME: paths.codexHomeDir } } : {}),
      };
    },
    handleOscNotification: codexOscHint,
    handleOscTitle: brailleSpinnerOscTitleHint,
    oscHintsDeferToHookPlugin: true,
    async detectInstall(ctx) {
      const location = detectProbeLocation(ctx);
      const env = await profileEnv(location);
      const status = await detectAgentInstall(
        ctx,
        env ? { ...detectionSpec, probeEnv: env } : detectionSpec,
      );
      primeCodexGoalsSupport(location, status.version, status.executablePath);
      // A failed or missing version read must not overwrite a known-good answer.
      if (status.installed && status.version) {
        primeCodexAgentsConfigSupport(location, status.version);
      }
      const local = options.local;
      if (!local) {
        capabilities = status.capabilities;
        return { ...status, kind, label };
      }
      capabilities = clampCodexLocalCapabilities(status.capabilities, local.model);
      const identity = { ...status };
      delete identity.providerMetadata;
      delete identity.loginCommand;
      delete identity.loginCommandDisplay;
      delete identity.authMethods;
      delete identity.authLogoutSupported;
      return {
        ...identity,
        kind,
        label,
        authState: "authenticated",
        capabilities,
      };
    },
    async buildLaunchArgv(location: ProjectLocation, config, prompt, sessionRef, launchOptions) {
      preSpawnStartedAt = Date.now();
      if (location.kind === "wsl") {
        preSpawnRolloutIds = new Set();
      } else {
        const homes = await sessionHomes(location);
        const sessions = readCodexSessionIndexForLocation(location, homes);
        const rollouts = readCodexRolloutsForLocation(location, homes);
        preSpawnRolloutIds = new Set(rollouts.map((rollout) => rollout.id));
        console.log(
          [
            `[codex] pre-spawn session snapshot (${describeCodexLocation(location)})`,
            `  sessionIndex: ${sessions.length}`,
            `  latestIndex: ${sessions.at(-1)?.id ?? "(none)"}`,
            `  interactiveRollouts: ${rollouts.length}`,
          ].join("\n"),
        );
      }
      return buildCodexArgvFor(
        location,
        config,
        prompt,
        sessionRef,
        launchOptions,
        await profileEnv(location),
        options.local,
      );
    },
    async buildResumeArgv(location, config, prompt, sessionRef, launchOptions) {
      return buildCodexArgvFor(
        location,
        config,
        prompt,
        sessionRef,
        launchOptions,
        await profileEnv(location),
        options.local,
      );
    },
    extraArgsPosition: codexExtraArgsPosition,
    createInitialSessionRef() {
      return undefined;
    },
    /**
     * Codex app-server backs `presentationMode === "gui"` chat.
     * Terminal threads skip the spawn — the PTY-driven CLI is the only
     * surface and the app server would just waste a process.
     */
    async createStructuredSession(input: CreateStructuredSessionInput) {
      if (input.presentationMode !== "gui") {
        return undefined;
      }
      const wslExecPath = resolveAgentBinaryPath(input.projectLocation, "codex");
      return CodexStructuredSession.create(
        await withProfileEnv(input, input.projectLocation),
        wslExecPath,
        options.local,
      );
    },
    shutdown: shutdownSpawnedCodexAppServers,
    async buildAcpLogoutCommand(ctx) {
      const location = detectProbeLocation(ctx);
      await prepareAgentLocationEnvironment(location, { signal: ctx?.signal });
      return buildAgentCommand(
        location,
        "codex",
        ["logout"],
        resolveAgentBinaryPath(location, "codex"),
        await profileEnv(location),
      );
    },
    buildDirectInput(prompt) {
      return [prompt, "@wait:160", "\r"];
    },
    isReadyForInitialPrompt(text) {
      return detectCodexReadyForInitialPrompt(text);
    },
    detectAutoResponse(text) {
      if (detectRateLimitPrompt(text)) return "2";
      return null;
    },
    // Declarative mirror of `detectAutoResponse` for executor-backed terminals:
    // the rate-limit menu's selected option names the switch target on one
    // line, so the per-line rule matches the same prompt Node detection sees.
    terminalAutoResponseRules: [
      {
        id: "codex-rate-limit-switch",
        response: "2",
        priority: 0,
        condition: "always",
        kind: "regex",
        pattern: "(?i)^\\W*1\\.\\s+Switch\\s+to\\s+\\S+",
      },
    ],
    initialSessionRefDiscoveryDelayMs: 1000,
    watchSessionRef(location, onChanged) {
      let stopped = false;
      let stop: (() => void) | undefined;
      void (async () => {
        const homes = await sessionHomes(location);
        if (stopped) return;
        const paths = resolveCodexSessionWatchPaths(location, homes);
        if (paths.length === 0) return;
        stop = watchSessionPaths(
          location,
          paths,
          onChanged,
          `codex:${describeCodexLocation(location)}`,
        );
      })().catch((error) => {
        console.warn("[codex] session watch setup failed:", error);
      });
      return () => {
        stopped = true;
        stop?.();
      };
    },
    async discoverSessionRef(location) {
      try {
        const homes = await sessionHomes(location);
        const [sessions, rollouts] = await Promise.all([
          readCodexSessionIndexForLocationAsync(location, homes),
          readCodexRolloutsForLocationAsync(location, homes),
        ]);
        const newRollouts = rollouts
          .filter((rollout) => !preSpawnRolloutIds.has(rollout.id))
          .filter(
            (rollout) =>
              preSpawnStartedAt === 0 ||
              rollout.updatedAt === undefined ||
              rollout.updatedAt >= preSpawnStartedAt - 1000,
          )
          .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
        let next: CodexRolloutMeta | undefined;
        for (const candidate of newRollouts) {
          const meta = await readCodexRolloutMetaForLocationAsync(location, candidate);
          if (meta && isInteractiveCodexRollout(meta, location)) {
            next = meta;
            break;
          }
        }
        console.log(
          [
            `[codex] discoverSessionRef (${describeCodexLocation(location)})`,
            `  sessionIndex: ${sessions.length}`,
            `  interactiveRollouts: ${rollouts.length}`,
            `  preSpawnRollouts: ${preSpawnRolloutIds.size}`,
            `  newRollouts: ${newRollouts.length}`,
            `  latestIndex: ${sessions.at(-1)?.id ?? "(none)"}`,
            `  candidate: ${next?.id ?? "(none)"}`,
            `  originator: ${next?.originator ?? "(none)"}`,
            `  source: ${next?.source ?? "(none)"}`,
          ].join("\n"),
        );
        if (!next) {
          return undefined;
        }
        console.log("[codex] discovered interactive session id from rollout file: %s", next.id);
        return createKnownSessionRef(next.id);
      } catch (error) {
        console.log(
          "[codex] discoverSessionRef failed (%s): %s",
          describeCodexLocation(location),
          error instanceof Error ? error.message : String(error),
        );
        return undefined;
      }
    },
    defaultOneShotModel: options.local?.model ?? "gpt-5.5",
    async buildOneShotCommand(model, effort, _prompt, location, fast, oneShotOptions) {
      const selection = resolveCheckedOneShotBuilderSelection(
        { model, effort, fast },
        oneShotOptions,
      );
      if (options.local) {
        if (selection.model !== options.local.model) {
          throw new Error(
            `This local profile serves only "${options.local.model}", not "${selection.model}".`,
          );
        }
        assertOneShotControlsMapped(selection, {
          effort: { inactive: [""] },
          fast: { inactive: [false] },
        });
        const args = [
          "exec",
          "--skip-git-repo-check",
          ...codexLocalProfileArgs(options.local),
          "-m",
          options.local.model,
          "-",
        ];
        const env = location ? await profileEnv(location) : undefined;
        return { command: "codex", args, ...(env ? { env } : {}) };
      }
      // Both carriers map natively: reasoning effort and — exactly like the
      // interactive launch lane — Codex's `service_tier="fast"` priority lane.
      assertOneShotControlsMapped(selection, { effort: true, fast: true });
      // `--skip-git-repo-check` lets `codex exec` run from worktrees or other
      // directories not on codex's trust list. Title generation only reads
      // the user's prompt from stdin and emits a short string — it never
      // touches the repo, so the trust gate is just noise here.
      const args = ["exec", "--skip-git-repo-check", "-m", model];
      if (effort) {
        args.push("-c", `model_reasoning_effort="${effort}"`);
      }
      if (fast) {
        // Same native mapping the interactive argv lane uses for config.fast.
        args.push("-c", 'service_tier="fast"');
      }
      args.push("-");
      const env = location ? await profileEnv(location) : undefined;
      return { command: "codex", args, ...(env ? { env } : {}) };
    },
    buildContextExtractionCommand(_sessionRef, _location, _model) {
      return undefined;
    },
  };
}
