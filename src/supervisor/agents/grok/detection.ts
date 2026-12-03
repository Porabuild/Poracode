import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripAnsi } from "@/shared/ansi";
import {
  compactAgentProviderMetadata,
  type AgentCapability,
  type AgentProviderMetadata,
  type ProjectLocation,
} from "@/shared/contracts";
import { parseGrokAuth } from "../../runtime/grokCredentials";
import { readWslTextFile } from "../plugin/installerBase";
import { dedupeAcpAuthMethods, probeAcpCapabilities } from "../acp";
import {
  batchWslCommandsAsync,
  buildAgentCommand,
  envVarAuthProbe,
  type DetectProbeCtx,
  readAgentCommandOutput,
  type CapabilitiesProbeResult,
  type DetectionSpec,
} from "../base";
import { buildContextSizeCapabilities } from "../contextWindowLabel";
import { getAgentProbeCwd, resolveProbeSpawnCwd } from "../probeCwd";
import { foldGrokFastModels } from "./fastMode";
import { grokCliEnv, grokProfileArgs } from "./profile";
import { grokUpdateInfo, isUnifiedGrokVersion } from "./update";

const GROK_BUILD_LABEL = "Grok Build";

// Approval policies surfaced to Poracode. Grok only honors `--always-approve`
// (bypass) at launch — `--permission-mode <MODE>` is silently ignored by both
// the TUI and `grok agent stdio` (re-verified live on 0.2.118; see argv.ts).
// We therefore expose a single Default ↔ Bypass Approvals toggle in the
// composer.
const GROK_APPROVAL_POLICIES = [
  { id: "default", label: "Default" },
  { id: "bypassPermissions", label: "Bypass Approvals" },
] as const;

// Plan mode is intentionally omitted from the composer surface: it cannot be
// force-activated at launch on either Grok surface — `--permission-mode plan`
// is silently ignored (verified live on 0.2.118). Plan mode is entered in the
// TUI via Shift+Tab or by the model calling `enter_plan_mode`, so a Plan/Work
// toggle would falsely imply we drive it.
//
// Effort IS surfaced since grok 0.2.x: `--reasoning-effort` is honored at
// launch and the ACP handshake advertises per-model tiers in the models'
// `_meta.reasoningEfforts` — the capabilities probe fills `efforts` /
// `modelEfforts` / `defaultEffort` from it (see mapGrokEffortCapabilities).
const grokBaseCapabilities: AgentCapability = {
  models: [],
  efforts: [],
  modelEfforts: {},
  modes: ["agent"],
  approvalPolicies: [...GROK_APPROVAL_POLICIES],
  sandboxModes: [],
  supportsResume: true,
  supportsOneShot: true,
  utilityRank: 40,
  supportsDirectInput: true,
  liveInputMode: "terminal",
  presentationMode: "terminal",
  presentationModes: ["terminal", "gui"],
  defaultApprovalPolicy: "bypassPermissions",
  bypassPermissions: { approvalPolicy: "bypassPermissions" },
  settingDefs: [],
};

function grokPresentationCatalog(
  capabilities: AgentCapability,
): NonNullable<AgentCapability["presentationCapabilities"]> {
  const {
    models,
    efforts,
    modelEfforts,
    defaultEffort,
    modelDefaultEfforts,
    contextSizes,
    modelContextSizes,
    fastModels,
    thinkingModels,
  } = capabilities;
  const catalog = {
    models,
    efforts,
    modelEfforts,
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    ...(modelDefaultEfforts ? { modelDefaultEfforts } : {}),
    ...(contextSizes ? { contextSizes } : {}),
    ...(modelContextSizes ? { modelContextSizes } : {}),
    ...(fastModels ? { fastModels } : {}),
    ...(thinkingModels ? { thinkingModels } : {}),
  };
  return {
    terminal: { ...catalog, runtimeLabel: "CLI" },
    gui: { ...catalog, runtimeLabel: "ACP" },
  };
}

export const grokDefaultCapabilities: AgentCapability = {
  ...grokBaseCapabilities,
  presentationCapabilities: grokPresentationCatalog(grokBaseCapabilities),
};

export function buildGrokCommand(
  location: ProjectLocation,
  args: string[],
  wslExecPath?: string,
  env?: Record<string, string>,
) {
  return env
    ? buildAgentCommand(location, "grok", args, wslExecPath, env)
    : buildAgentCommand(location, "grok", args, wslExecPath);
}

async function probeCapabilities(ctx: DetectProbeCtx): Promise<CapabilitiesProbeResult> {
  const { location, executablePath, signal, probeEnv } = ctx;
  const args = grokProfileArgs(probeEnv?.["GROK_HOME"], location, [
    "--no-auto-update",
    "agent",
    "stdio",
  ]);
  const spec = buildGrokCommand(location, args, executablePath, probeEnv);
  const sessionCwd = getAgentProbeCwd(location);
  const processCwd = resolveProbeSpawnCwd(location, spec.cwd);
  const probe = await probeAcpCapabilities(spec.command, spec.args, sessionCwd, {
    ...(processCwd ? { processCwd } : {}),
    // macOS apps launched from Finder/Dock inherit a system-only PATH. The
    // resolved Grok executable is a `#!/usr/bin/env node` script, so preserve
    // the login-shell environment captured by buildGrokCommand or the script
    // exits before ACP initialize with `env: node: No such file or directory`.
    ...(spec.env ? { env: spec.env } : {}),
    timeoutMs: 20_000, // grok may take a moment on first init
    ...(signal ? { signal } : {}),
    label: location.kind === "wsl" ? `grok:wsl:${location.distro}` : `grok:${location.kind}`,
    // Grok returns identity (email, auth_mode, subscription_tier) in the
    // `authenticate` response's `_meta`. `cached_token` is the non-interactive
    // method written by `grok login` to `~/.grok/auth.json`, so it's safe to
    // call during detection without triggering a browser flow.
    authenticateMethodIds: ["cached_token"],
  });

  // Extract context windows from model _meta (grok reports totalContextTokens
  // per model, e.g. 500k for grok-4.5).
  let contextCaps: Pick<AgentCapability, "contextSizes" | "modelContextSizes"> = {};
  if (probe?.modelMetadata) {
    const sizes = new Map<string, number>();
    for (const [modelId, meta] of Object.entries(probe.modelMetadata)) {
      const tokens = (meta as { totalContextTokens?: unknown }).totalContextTokens;
      if (typeof tokens === "number" && tokens > 0) sizes.set(modelId, tokens);
    }
    if (sizes.size > 0) {
      contextCaps = buildContextSizeCapabilities(sizes);
    }
  }

  const effortCaps = mapGrokEffortCapabilities(probe?.modelMetadata);

  const dedupedAuth = probe?.authMethods?.length
    ? dedupeAcpAuthMethods(probe.authMethods).map((method) =>
        method.id === "grok.com"
          ? {
              ...method,
              name: GROK_BUILD_LABEL,
              description: `Sign in to ${GROK_BUILD_LABEL}`,
            }
          : method,
      )
    : undefined;

  const providerMetadata = buildGrokProviderMetadata(probe?.acpMeta);

  // Grok lists Fast as its own model (`grok-4.7-build-fast`). The picker
  // shows one model plus the shared Fast toggle.
  const capabilities = foldGrokFastModels({
    ...grokBaseCapabilities,
    ...(probe?.models?.length ? { models: probe.models } : {}),
    // Grok advertises effort tiers in model `_meta`, not standard ACP
    // configOptions — derive them ourselves, but let the generic probe win
    // if Grok ever adds a `thought_level` config option.
    ...(effortCaps.efforts.length
      ? { efforts: effortCaps.efforts, modelEfforts: effortCaps.modelEfforts }
      : {}),
    ...(effortCaps.defaultEffort ? { defaultEffort: effortCaps.defaultEffort } : {}),
    ...(probe?.efforts?.length ? { efforts: probe.efforts } : {}),
    ...(probe?.defaultEffort ? { defaultEffort: probe.defaultEffort } : {}),
    ...(probe?.modelEfforts ? { modelEfforts: probe.modelEfforts } : {}),
    ...(probe?.modelDefaultEfforts ? { modelDefaultEfforts: probe.modelDefaultEfforts } : {}),
    ...(probe?.thinkingModels ? { thinkingModels: probe.thinkingModels } : {}),
    ...(probe?.modes?.length ? { modes: probe.modes } : {}),
    ...(probe?.approvalPolicies?.length ? { approvalPolicies: probe.approvalPolicies } : {}),
    ...(probe?.slashCommands?.length ? { slashCommands: probe.slashCommands } : {}),
    ...contextCaps,
  });
  return {
    ...capabilities,
    presentationCapabilities: grokPresentationCatalog(capabilities),
    ...(dedupedAuth?.length ? { authMethods: dedupedAuth } : {}),
    // Grok always supports `grok logout` when the binary is present (CLI + ACP path).
    authLogoutSupported: true,
    // Grok's supported sign-in path is its CLI login flow; ACP auth methods
    // exist but the terminal command is what login UIs should lead with.
    preferTerminalLogin: true,
    ...(probe?.authState && !isUnifiedGrokVersion(ctx.version)
      ? { authState: probe.authState }
      : {}),
    ...(providerMetadata ? { providerMetadata } : {}),
  };
}

/**
 * Poracode-canonical effort ordering (ascending). Grok advertises its tiers
 * descending (high → low); the pickers across providers list ascending.
 * Unknown tier ids sort after the known ones, keeping their original order.
 */
const GROK_EFFORT_RANK: Record<string, number> = {
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
};

type GrokReasoningEffortMeta = { id?: unknown; default?: unknown };

/**
 * Derive effort capabilities from the per-model `_meta.reasoningEfforts` the
 * grok ACP handshake advertises (verified live on 1.0.5: grok-4.6 exposes
 * xhigh/high/medium/low, grok-4.5 high/medium/low, both defaulting to high).
 * Models without tiers get an explicit empty list so the shared model picker
 * hides the effort dropdown.
 */
export function mapGrokEffortCapabilities(
  modelMetadata: Record<string, Record<string, unknown>> | undefined,
): { efforts: string[]; modelEfforts: Record<string, string[]>; defaultEffort?: string } {
  const modelEfforts: Record<string, string[]> = {};
  let efforts: string[] = [];
  let defaultEffort: string | undefined;

  for (const [modelId, meta] of Object.entries(modelMetadata ?? {})) {
    const raw = (meta as { reasoningEfforts?: unknown }).reasoningEfforts;
    const entries = Array.isArray(raw) ? (raw as GrokReasoningEffortMeta[]) : [];
    const ids = entries.flatMap((entry) => (typeof entry?.id === "string" ? [entry.id] : []));
    const sorted = ids
      .map((id, index) => ({ id, index }))
      .sort(
        (a, b) =>
          (GROK_EFFORT_RANK[a.id] ?? 99 + a.index) - (GROK_EFFORT_RANK[b.id] ?? 99 + b.index),
      ) // unknown ids sort after known tiers, keeping their original order
      .map((entry) => entry.id);
    modelEfforts[modelId] = sorted;
    if (sorted.length > efforts.length) efforts = sorted;
    defaultEffort ??= readGrokModelDefaultEffort(meta, entries, sorted);
  }

  return { efforts, modelEfforts, ...(defaultEffort ? { defaultEffort } : {}) };
}

/**
 * Pick the tier a session actually starts on. Grok flags more than one tier
 * `default: true` since 1.0.5 (grok-4.6 marks both xhigh and high), so the
 * flag alone cannot identify the real default. The model's
 * `_meta.reasoningEffort` names it unambiguously — "high" for grok-4.6,
 * matching the session's `model_changed` update and the `x.ai/sessionConfig`
 * selection — so prefer it and fall back to the first flagged tier for models
 * that omit it.
 */
function readGrokModelDefaultEffort(
  meta: Record<string, unknown>,
  entries: GrokReasoningEffortMeta[],
  tierIds: string[],
): string | undefined {
  const advertised = meta["reasoningEffort"];
  if (typeof advertised === "string" && tierIds.includes(advertised)) return advertised;
  const flagged = entries.find((entry) => entry?.default === true);
  return flagged && typeof flagged.id === "string" ? flagged.id : undefined;
}

/**
 * Grok's ACP `authenticate` response (with the `cached_token` method) returns
 * identity fields in `_meta` — `email`, `auth_mode`, `subscription_tier`, and
 * since 0.2.x also team fields (`team_name`). See
 * https://docs.x.ai/build/cli/headless-scripting#acp. Translate them into the
 * shared `AgentProviderMetadata` shape so the settings UI shows the signed-in
 * email / plan instead of a generic "Signed in" line.
 */
export function buildGrokProviderMetadata(
  meta: Record<string, unknown> | undefined,
): AgentProviderMetadata | undefined {
  if (!meta) return undefined;
  const pick = (key: string): string | undefined => {
    const value = meta[key];
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
  };
  const authMode = pick("auth_mode");
  return compactAgentProviderMetadata({
    ...(pick("email") ? { authenticatedAs: pick("email") } : {}),
    ...(pick("team_name") ? { organization: pick("team_name") } : {}),
    ...(pick("subscription_tier") ? { plan: pick("subscription_tier") } : {}),
    ...(authMode ? { authMethod: formatGrokAuthMode(authMode) } : {}),
  });
}

function formatGrokAuthMode(mode: string): string {
  if (mode.toLowerCase() === "oidc") return "OIDC";
  return mode;
}

/**
 * The unified CLI creates auth.json even when no account is signed in.
 * Use whoami on that CLI, where a signed-out result can also exit zero.
 */
export async function probeGrokAuth(
  ctx: Parameters<NonNullable<DetectionSpec["statusProbe"]>>[0],
): Promise<"authenticated" | "missing" | "unknown"> {
  const profileHome = ctx.probeEnv?.["GROK_HOME"];
  if (ctx.executablePath && isUnifiedGrokVersion(ctx.version)) {
    const args = grokProfileArgs(profileHome, ctx.location, ["whoami"]);
    const result = await readAgentCommandOutput(ctx.location, ctx.executablePath, args, {
      posixCwd: getAgentProbeCwd(ctx.location),
      wslLinuxCwd: "/tmp",
      timeoutMs: 5_000,
      ...(ctx.probeEnv ? { env: ctx.probeEnv } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    const output = stripAnsi(`${result.stdout}\n${result.stderr}`);
    if (
      /^(?:error:\s*)?(?:you are\s+)?not (?:logged in|signed in|authenticated)\b/im.test(output)
    ) {
      return "missing";
    }
    return result.ok && /\b(?:logged|signed) in as[^\S\r\n]+\S/i.test(output)
      ? "authenticated"
      : "unknown";
  }
  if (profileHome) {
    // Older builds lack whoami. Only the ACP probe can validate a cached
    // account. A file can prove sign-out, but cannot prove a token still works.
    const { location, signal } = ctx;
    try {
      const content =
        location.kind === "wsl"
          ? await readWslTextFile(
              location.distro,
              `${profileHome}/auth.json`,
              signal ? { signal } : undefined,
            )
          : await readFile(join(profileHome, "auth.json"), { encoding: "utf8", signal });
      if (!content) return "missing";
      const token = parseGrokAuth(content);
      if (!token || (token.expiresAt !== undefined && token.expiresAt <= Date.now()))
        return "missing";
      return "unknown";
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unknown";
    }
  }
  const check = (home: string) => {
    if (existsSync(join(home, ".grok", "auth.json"))) return "authenticated";
    // `grok logout` removes this file, so absence is a definitive signed-out
    // state. Reporting unknown hides the terminal login action when the
    // unauthenticated ACP handshake cannot advertise methods or models.
    return "missing";
  };
  if (ctx.location.kind !== "wsl") {
    return check(homedir());
  }
  const [r] = await batchWslCommandsAsync(
    ctx.location.distro,
    ["test -f ~/.grok/auth.json && echo yes || echo no"],
    ctx.signal,
  );
  if (!r?.ok) return "unknown";
  return r.stdout.trim() === "yes" ? "authenticated" : "missing";
}

export const grokDetectionSpec: DetectionSpec = {
  kind: "grok",
  label: GROK_BUILD_LABEL,
  binary: "grok",
  baseSpawnEnv: grokCliEnv,
  loginCommand: ({ location }) =>
    location.kind === "wsl" ? "grok login --device-auth" : "grok login",
  capabilities: grokDefaultCapabilities,
  update: grokUpdateInfo,
  // Auth detection prefers XAI_API_KEY / GROK_API_KEY (for "xai.api_key" ACP method)
  // then falls back to ~/.grok/auth.json (populated by `grok login` → "cached_token").
  // See https://docs.x.ai/build/enterprise#authentication
  authProbes: [envVarAuthProbe(["GROK_API_KEY", "XAI_API_KEY"]), probeGrokAuth],
  async capabilitiesProbe(ctx) {
    if (!ctx.executablePath) return undefined;
    return probeCapabilities(ctx);
  },
};
