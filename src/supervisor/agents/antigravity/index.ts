import { antigravityNativeMcpConfig } from "./nativeMcp";
import type { AgentCapability, PromptSegment, ProjectLocation } from "@/shared/contracts";
import { ANTIGRAVITY_BUILTIN_ACP_MIN_VERSION } from "@/shared/agents/antigravity";
import { compareVersions } from "@/shared/changelog";
import { isHomeScopeLocation } from "@/shared/homeScope";
import { inlinePromptSegmentText } from "@/shared/promptContent";
import { EXTRACTION_PROMPT } from "@/supervisor/contextExtractor";
import {
  assertOneShotControlsMapped,
  resolveCheckedOneShotBuilderSelection,
  resolveCheckedOneShotResumeSelection,
  createKnownSessionRef,
  detectAgentInstall,
  watchSessionPaths,
  type AgentAdapter,
  inheritBaseSpawnEnv,
} from "../base";
import { verifyAcpGenericAuthentication } from "../acp-generic";
import {
  buildAntigravityArgs,
  buildAntigravityModelArgs,
  type AntigravityOrchestratorPlannerResolver,
} from "./argv";
import { createAntigravityDetectionSpec, defaultAntigravityCapabilities } from "./detection";
import { resolveAntigravityOrchestratorPlanner } from "./models";
import {
  describeAntigravityLocation,
  detectAntigravityInvalidSessionRef,
  locationCwd,
  readAntigravityConversationIds,
  readAntigravityLastConversationForCwd,
  readAntigravityLastConversationForCwdAsync,
  readNewestAntigravityConversationForCwd,
  readNewestAntigravityConversationIdAsync,
  resolveAntigravityWatchPaths,
} from "./session";
import {
  ANTIGRAVITY_TERMINAL_STATUS_RULES,
  detectAntigravityTerminalStatus,
  syncAntigravityConfigFromTerminalState,
} from "./terminal";
import {
  applyAntigravityAcpStatus,
  createAntigravityAcpRuntime,
  createAntigravityCliAcpInstance,
} from "./acp";

export { detectAntigravityInvalidSessionRef } from "./session";

export function shouldUseAntigravityPrintPty(version: string | undefined): boolean {
  return !version || compareVersions(version, "1.1.1") < 0;
}

interface AntigravityEnvState {
  terminalCapabilities: AgentCapability;
  capabilities: AgentCapability;
  supportsSeparateModelEffort: boolean;
  usePtyForPrint: boolean;
  cliRuntimeInstalled: boolean;
  acpRuntimeInstalled: boolean;
  defaultModel: string | undefined;
}

function createInitialEnvState(): AntigravityEnvState {
  return {
    terminalCapabilities: defaultAntigravityCapabilities,
    capabilities: defaultAntigravityCapabilities,
    supportsSeparateModelEffort: false,
    usePtyForPrint: true,
    // `true` until the first probe keeps the CLI lane before status refresh lands.
    cliRuntimeInstalled: true,
    // Starts `false` so a read before the first probe cannot claim Chat is installed.
    acpRuntimeInstalled: false,
    defaultModel: undefined,
  };
}

/** Orchestrator planners come from the `agy models` catalog the CLI lane launches. */
function orchestratorPlannerResolver(
  state: AntigravityEnvState,
): AntigravityOrchestratorPlannerResolver {
  return (modelId) => resolveAntigravityOrchestratorPlanner(state.terminalCapabilities, modelId);
}

function envKeyForLocation(location: ProjectLocation): string {
  return location.kind === "wsl" ? `wsl:${location.distro}` : "native";
}

function envKeyForContext(ctx: { envKind?: string; wslDistro?: string } | undefined): string {
  return ctx?.envKind === "wsl" && ctx.wslDistro ? `wsl:${ctx.wslDistro}` : "native";
}

export function createAntigravityAdapter(): AgentAdapter {
  const cliAcpInstance = createAntigravityCliAcpInstance();
  const cliAcpRuntime = createAntigravityAcpRuntime(cliAcpInstance);
  const envStates = new Map<string, AntigravityEnvState>([["native", createInitialEnvState()]]);
  const probeDialectByEnv = new Map<
    string,
    { separateModelEffort: boolean; defaultModel?: string }
  >();
  let preSpawnConversationIds = new Set<string>();
  let preSpawnLastConversationForCwd: string | undefined;
  let preSpawnStartedAt = 0;

  const getOrCreateEnvState = (key: string): AntigravityEnvState => {
    let state = envStates.get(key);
    if (!state) {
      state = createInitialEnvState();
      envStates.set(key, state);
    }
    return state;
  };
  const stateForLocation = (location?: ProjectLocation): AntigravityEnvState => {
    if (location) {
      const exact = envStates.get(envKeyForLocation(location));
      if (exact) return exact;
    }
    const native = envStates.get("native")!;
    if (native.cliRuntimeInstalled || native.acpRuntimeInstalled) return native;
    for (const candidate of envStates.values()) {
      if (candidate.cliRuntimeInstalled || candidate.acpRuntimeInstalled) return candidate;
    }
    return native;
  };

  const detectionSpec = createAntigravityDetectionSpec((probe, ctx) => {
    const key = envKeyForLocation(ctx.location);
    probeDialectByEnv.set(key, {
      separateModelEffort: probe.dialect.separateModelEffort,
      ...(probe.capabilities?.models[0]?.id
        ? { defaultModel: probe.capabilities.models[0].id }
        : {}),
    });
  });

  return {
    nativeMcpConfig: (ctx) => (ctx.envKind === "wsl" ? undefined : antigravityNativeMcpConfig()),
    kind: detectionSpec.kind,
    label: detectionSpec.label,
    binary: detectionSpec.binary,
    mcpRequiresConnectionFailureIsolation: true,
    skillSupport: {
      roots: [
        {
          id: "antigravity",
          label: detectionSpec.label,
          globalPath: ".gemini/config/skills",
          projectPath: ".agent/skills",
        },
        {
          // Antigravity scans both `~/.agents/skills` (since 1.5.16, lower
          // precedence than `~/.gemini`) and `{workspace}/.agents/skills`.
          id: "agents",
          label: "Shared agent skills",
          globalPath: ".agents/skills",
          projectPath: ".agents/skills",
        },
      ],
      projectionRoots: [
        {
          id: "antigravity",
          label: detectionSpec.label,
          globalPath: ".gemini/config/skills",
        },
      ],
      invocation: "prompt",
      precedence: {
        global: ["antigravity", "agents"],
        project: ["agents", "antigravity"],
      },
    },
    ...(detectionSpec.update ? { update: detectionSpec.update } : {}),
    get capabilities() {
      return stateForLocation().capabilities;
    },
    // BROWSER=/bin/true keeps the WSL OAuth flow from trying to `xdg-open`
    // a browser inside the distro and hanging the PTY.
    spawnEnv: {
      wsl: { BROWSER: "/bin/true" },
    },
    // Stops `agy`'s background self-updater from detaching out of the thread's
    // pseudoconsole and popping a stray terminal window.
    ...inheritBaseSpawnEnv(detectionSpec),

    async detectInstall(ctx) {
      const envKey = envKeyForContext(ctx);
      probeDialectByEnv.delete(envKey);
      const status = await detectAgentInstall(ctx, detectionSpec);
      const supportsBuiltinAcp = Boolean(
        status.installed &&
        status.version &&
        compareVersions(status.version, ANTIGRAVITY_BUILTIN_ACP_MIN_VERSION) >= 0,
      );
      let acpStatus;
      if (supportsBuiltinAcp) {
        const builtinStatus = await cliAcpRuntime.detectInstall(ctx);
        // An explicitly signed-out server stays selected so the user can sign
        // in through Chat; an unknown probe means the server could not create
        // a session for a non-auth reason and Chat is simply unavailable.
        if (
          builtinStatus.installed === true &&
          (builtinStatus.acpSessionEstablished === true ||
            builtinStatus.authState === "authenticated" ||
            builtinStatus.authState === "missing")
        ) {
          acpStatus = builtinStatus;
        }
      }
      const probe = probeDialectByEnv.get(envKey);
      const state = getOrCreateEnvState(envKey);
      state.terminalCapabilities = status.capabilities;
      state.defaultModel = status.installed
        ? (status.capabilities.models[0]?.id ?? probe?.defaultModel)
        : undefined;
      state.cliRuntimeInstalled = status.installed;
      const merged = applyAntigravityAcpStatus(status, acpStatus);
      state.acpRuntimeInstalled = merged.runtimeVariants?.acp?.installed === true;
      state.capabilities = merged.capabilities;
      state.supportsSeparateModelEffort =
        Boolean(probe?.separateModelEffort) ||
        Boolean(status.version && compareVersions(status.version, "1.1.5") >= 0);
      state.usePtyForPrint = shouldUseAntigravityPrintPty(status.version);
      return merged;
    },

    resolveAccount({ status }) {
      return Promise.resolve(status?.providerMetadata);
    },

    buildLaunchArgv(location, config, prompt) {
      // `agy` has no flag to pre-assign a conversation id; the conversation db
      // only appears once the session starts. Snapshot the existing ids + the
      // workspace's cached "last" id so `discoverSessionRef` can pick out the
      // brand-new conversation created for this launch.
      const state = stateForLocation(location);
      const buildSpec = () => {
        const args = buildAntigravityArgs(
          config,
          prompt,
          undefined,
          state.supportsSeparateModelEffort,
          state.defaultModel,
          orchestratorPlannerResolver(state),
        );
        // Keep file tools in the selected project. Home remains projectless so it
        // can continue to serve as an OS-level session spanning user folders.
        if (!isHomeScopeLocation(location)) args.unshift("--new-project");
        return { binary: "agy", args };
      };
      if (location.kind === "wsl") {
        return readAntigravityLastConversationForCwdAsync(location, locationCwd(location))
          .catch(() => undefined)
          .then((lastConversation) => {
            preSpawnStartedAt = Date.now();
            preSpawnConversationIds = new Set(lastConversation ? [lastConversation] : []);
            preSpawnLastConversationForCwd = lastConversation;
            return buildSpec();
          });
      }
      preSpawnStartedAt = Date.now();
      preSpawnConversationIds = readAntigravityConversationIds(location);
      preSpawnLastConversationForCwd = readAntigravityLastConversationForCwd(
        location,
        locationCwd(location),
      );
      return buildSpec();
    },

    buildResumeArgv(location, config, prompt, sessionRef) {
      const state = stateForLocation(location);
      const args = buildAntigravityArgs(
        config,
        prompt,
        sessionRef.providerSessionId,
        state.supportsSeparateModelEffort,
        state.defaultModel,
        orchestratorPlannerResolver(state),
      );
      return { binary: "agy", args };
    },

    createInitialSessionRef() {
      return undefined;
    },
    initialSessionRefDiscoveryDelayMs: 1000,

    async discoverSessionRef(location: ProjectLocation) {
      const cwd = locationCwd(location);
      // WSL can't synchronously read the conversation db's workspace URI over
      // the bridge, so fall back to the cached "last" id plus a time-windowed
      // newest-by-mtime scan (anchored to the launch time) for the live case.
      if (location.kind === "wsl") {
        // Primary: newly created conversation file on disk since launch.
        const newest = await readNewestAntigravityConversationIdAsync(
          location,
          preSpawnConversationIds,
          preSpawnStartedAt - 1000,
        );
        if (newest) return createKnownSessionRef(newest);
        // Fallback: workspace cache written on exit, excluding the pre-spawn id.
        const latest = await readAntigravityLastConversationForCwdAsync(location, cwd);
        if (
          latest &&
          latest !== preSpawnLastConversationForCwd &&
          !preSpawnConversationIds.has(latest)
        ) {
          return createKnownSessionRef(latest);
        }
        return undefined;
      }
      // Primary: the conversation db created for THIS workspace. It exists as
      // soon as the interactive session starts, and the workspace match rules
      // out concurrent one-shot calls (title/commit/PR), which run in an
      // isolated cwd. Required to be correct on the first hit — the runtime
      // locks the first discovered ref and stops watching.
      const matched = readNewestAntigravityConversationForCwd(
        location,
        preSpawnConversationIds,
        cwd,
      );
      if (matched) return createKnownSessionRef(matched);
      // Fallback: the workspace → last-conversation cache. `agy` only writes
      // this on exit, so it covers re-discovery of an already-closed session
      // (e.g. after an app restart) rather than the live case above.
      const latest = readAntigravityLastConversationForCwd(location, cwd);
      if (
        latest &&
        latest !== preSpawnLastConversationForCwd &&
        !preSpawnConversationIds.has(latest)
      ) {
        return createKnownSessionRef(latest);
      }
      return undefined;
    },

    watchSessionRef(location, onChanged) {
      const paths = resolveAntigravityWatchPaths(location);
      if (paths.length === 0) return undefined;
      return watchSessionPaths(
        location,
        paths,
        onChanged,
        `antigravity:${describeAntigravityLocation(location)}`,
      );
    },

    buildDirectInput(prompt) {
      // The TUI treats bulk writes as paste, so an embedded `\r` becomes a
      // literal newline in the input field instead of submitting. Pause ~40ms
      // between the text and the Enter key so they arrive as separate events.
      return [prompt, "@wait:40", "\r"];
    },

    formatPromptSegments(segments: PromptSegment[]) {
      const attachments = segments.filter((s) => s.kind === "attachment");
      const rest = segments.filter((s) => s.kind !== "attachment");
      const attachmentLines = attachments.map((s) => `@${s.path}`).join(" ");
      const restStr = rest.map(inlinePromptSegmentText).join("");
      return attachmentLines ? `${restStr}\n\n${attachmentLines} ` : restStr;
    },
    detectTerminalStatus(text) {
      return detectAntigravityTerminalStatus(text, stateForLocation().terminalCapabilities);
    },
    terminalStatusRules: ANTIGRAVITY_TERMINAL_STATUS_RULES,
    syncConfigFromTerminalState(input) {
      return syncAntigravityConfigFromTerminalState(input, stateForLocation().terminalCapabilities);
    },
    detectInvalidSessionRef: detectAntigravityInvalidSessionRef,
    // Chat gives a subagent child what `agy -p` cannot: incremental tool
    // calls, permission forwarding and live steering. So the structured lane
    // wins wherever the ACP runtime is detected, and the CLI one-shot is the
    // fallback for a machine that only has `agy`. Both missing still resolves
    // to whichever lane the adapter can actually build (see
    // `resolveSubagentExecution`).
    get subagentExecutionPreference() {
      const state = stateForLocation();
      if (state.acpRuntimeInstalled) return "structured" as const;
      return state.cliRuntimeInstalled ? ("one-shot" as const) : ("structured" as const);
    },

    allowsImplicitOneShotModel: true,

    get defaultOneShotModel() {
      return stateForLocation().defaultModel ?? "";
    },

    buildOneShotCommand(model, effort, prompt, location, fast, oneShotOptions) {
      const selection = resolveCheckedOneShotBuilderSelection(
        { model, effort, fast },
        oneShotOptions,
      );
      // Effort maps natively through buildAntigravityModelArgs (separate flag
      // or folded into the model id); the agy CLI has no Fast lane, so false
      // Fast is the declared-inactive legacy carrier and meaningful Fast
      // refuses instead of being silently dropped.
      assertOneShotControlsMapped(selection, { effort: true, fast: { inactive: [false] } });
      if (!prompt) return undefined;
      const state = stateForLocation(location);
      // `agy -p` persists a throwaway conversation AND rewrites
      // last_conversations.json[cwd] with its id. Running it in the project cwd
      // would race the real `--prompt-interactive` session for that cache key
      // and make `discoverSessionRef` latch onto the one-shot conversation
      // (title gen, commit-msg, PR summary). `agy` has no flag to pre-assign a
      // conversation id, so isolate the cwd instead — the prompt is fully
      // self-contained, so the working directory is irrelevant to the output.
      return {
        command: "agy",
        args: [
          ...buildAntigravityModelArgs(
            model,
            effort,
            state.supportsSeparateModelEffort,
            state.defaultModel,
            orchestratorPlannerResolver(state),
          ),
          "-p",
          prompt,
        ],
        stdin: "",
        isolateCwd: true,
        ...(state.usePtyForPrint ? { pty: true } : {}),
      };
    },

    buildContextExtractionCommand(sessionRef, location, model, options) {
      const selection = resolveCheckedOneShotResumeSelection(model, options);
      // The resume lane reuses the same native model/effort args as the
      // one-shot lane; agy has no Fast lane, so false Fast is the
      // declared-inactive legacy carrier and meaningful Fast (and any
      // thinking/context carrier) refuses before the command is built.
      assertOneShotControlsMapped(selection, { effort: true, fast: { inactive: [false] } });
      const state = stateForLocation(location);
      return {
        command: "agy",
        args: [
          "--conversation",
          sessionRef.providerSessionId,
          ...buildAntigravityModelArgs(
            model,
            selection.effort,
            state.supportsSeparateModelEffort,
            state.defaultModel,
            orchestratorPlannerResolver(state),
          ),
          "-p",
          EXTRACTION_PROMPT,
        ],
        stdin: "",
      };
    },

    // Subagents stay on the agy one-shot lane so the terminal CLI remains the
    // execution source for child work. Unlike title/commit generation this does
    // NOT isolate the cwd — a child runs in the parent's project directory.
    buildSubagentOneShotCommand({ model, effort, prompt, location }) {
      const state = stateForLocation(location);
      return {
        command: "agy",
        args: [
          ...(!isHomeScopeLocation(location) ? ["--new-project"] : []),
          ...buildAntigravityModelArgs(
            model,
            effort,
            state.supportsSeparateModelEffort,
            state.defaultModel,
            orchestratorPlannerResolver(state),
          ),
          "--dangerously-skip-permissions",
          "-p",
          prompt,
        ],
        stdin: "",
        ...(state.usePtyForPrint ? { pty: true } : {}),
      };
    },

    createStructuredSession: async (input) => {
      if (input.presentationMode !== "gui") return undefined;
      return cliAcpRuntime.createStructuredSession?.(input);
    },
    buildAcpAuthCommand: async (ctx) => cliAcpRuntime.buildAcpAuthCommand?.(ctx),
    verifyAcpAuthentication: async (ctx) => {
      return verifyAcpGenericAuthentication(cliAcpInstance, ctx);
    },
  };
}
