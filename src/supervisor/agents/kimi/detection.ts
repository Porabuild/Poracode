import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import type { AgentCapability, AgentTerminalAuthMethod, ProjectLocation } from "@/shared/contracts";
import { probeAcpCapabilities, type AcpProbeResult } from "../acp";
import {
  batchWslCommandsAsync,
  buildAgentCommand,
  type CapabilitiesProbeResult,
  type DetectionSpec,
  quotePosixShellArg,
  quotePowerShellLiteral,
} from "../base";
import { buildContextSizeCapabilities } from "../contextWindowLabel";
import { getAgentProbeCwd, resolveProbeSpawnCwd } from "../probeCwd";
import { kimiThoughtLevelChoices, preferredKimiThoughtTier } from "./thoughtLevels";
import { ensureKimiWorkspaceTrust } from "./kimiTrust";
import { nativeKimiHomePath, nativeKimiOAuthCredentialPath } from "./paths";

// Kimi's yolo mode asks when needed; auto is its most permissive mode. ACP
// probes historically mapped yolo to "never", while the terminal uses "yolo".
// Keep both persisted IDs on their original surfaces.
const KIMI_TERMINAL_APPROVAL_POLICIES = [
  { id: "default", label: "Default" },
  { id: "yolo", label: "Ask When Needed" },
  { id: "auto", label: "Trusted" },
] as const;
const KIMI_GUI_APPROVAL_POLICIES = [
  { id: "default", label: "Default" },
  { id: "never", label: "Ask When Needed" },
  { id: "auto", label: "Trusted" },
] as const;
// The installers and the latest-version probe below read this one channel.
const KIMI_DOWNLOAD_BASE = "https://code.kimi.com/kimi-code";

// Models fill in from the ACP capabilities probe (k3 / kimi-for-coding /
// kimi-for-coding-highspeed). Efforts are probed too; Kimi has no
// `--reasoning-effort` flag, so effort switching only rides the ACP protocol.
export const kimiDefaultCapabilities: AgentCapability = {
  models: [],
  efforts: [],
  modelEfforts: {},
  modes: ["agent", "plan"],
  approvalPolicies: [...KIMI_TERMINAL_APPROVAL_POLICIES],
  sandboxModes: [],
  supportsResume: true,
  supportsOneShot: true,
  utilityRank: 45,
  supportsDirectInput: true,
  liveInputMode: "terminal",
  presentationMode: "terminal",
  presentationModes: ["terminal", "gui"],
  defaultApprovalPolicy: "auto",
  bypassPermissions: { approvalPolicy: "auto", preferDeclaredApprovalPolicy: true },
  // Ask When Needed is Kimi's Auto posture; its id differs per surface.
  autoApproval: { approvalPolicy: "yolo" },
  settingDefs: [],
  presentationCapabilities: {
    gui: {
      models: [],
      efforts: [],
      modelEfforts: {},
      approvalPolicies: [...KIMI_GUI_APPROVAL_POLICIES],
      defaultApprovalPolicy: "auto",
      autoApproval: { approvalPolicy: "never" },
      presentationMode: "gui",
    },
  },
};

export function buildKimiCommand(location: ProjectLocation, args: string[], wslExecPath?: string) {
  return buildAgentCommand(location, "kimi", args, wslExecPath);
}

// 0.33.0's agent-core-v2 ACP server no longer drives the OAuth device flow
// from `authenticate` — it only re-validates auth state. Sign-in happens in a
// terminal instead, through `kimiDetectionSpec.loginCommand`. Advertise a
// static terminal method (the Qwen pattern) so the Login button survives even
// when the ACP probe itself fails. The method carries no `args`: the renderer
// runs `status.loginCommand` and reads only `env` off the method, so anything
// else here would be inert.
export const kimiTerminalAuthMethod: AgentTerminalAuthMethod = {
  id: "kimi-terminal-login",
  name: "Login",
  type: "terminal",
};

/**
 * Turn Kimi's `thought_level` selector into real effort tiers.
 *
 * Each model keeps the levels it actually offers (see thoughtLevels.ts for the
 * probed payloads): the `low`/`high`/`max` ladder for K3, `off` / `on` for an
 * external model with optional thinking, and the lone untiered `on` for K2.7
 * and the other legacy managed aliases. A one-option list draws no picker,
 * while still giving the thread a level to send.
 *
 * Kimi reports `currentValue: "on"` even for the tiered K3 models, so defaults
 * resolve through {@link preferredKimiThoughtTier} (`high`) rather than adopting
 * a level the model does not offer.
 */
export function normalizeKimiProbeEfforts(probe: AcpProbeResult | undefined): {
  efforts?: string[];
  defaultEffort?: string;
  modelEfforts?: Record<string, string[]>;
  modelDefaultEfforts?: Record<string, string>;
  thinkingModels?: string[];
} {
  const efforts = kimiThoughtLevelChoices(probe?.efforts ?? []);
  const defaultEffort = preferredKimiThoughtTier(efforts, probe?.defaultEffort);
  const modelEfforts: Record<string, string[]> = {};
  for (const [modelId, levels] of Object.entries(probe?.modelEfforts ?? {})) {
    // Record every probed model, including the untiered ones: consumers resolve
    // `modelEfforts[model] ?? efforts`, so omitting a model makes it inherit the
    // global list — and that list holds only the levels of whichever model the
    // probe started on, which is whatever the Kimi CLI last persisted.
    modelEfforts[modelId] = kimiThoughtLevelChoices(levels, modelId);
  }
  // Kimi's probed default (`on`) names no tier for the tiered models, so resolve
  // every model's default against the levels that model actually offers.
  const modelDefaultEfforts: Record<string, string> = {};
  const probedModelIds = new Set([
    ...Object.keys(modelEfforts),
    ...Object.keys(probe?.modelDefaultEfforts ?? {}),
  ]);
  for (const modelId of probedModelIds) {
    const levels = modelEfforts[modelId] ?? efforts;
    const level = preferredKimiThoughtTier(levels, probe?.modelDefaultEfforts?.[modelId]);
    if (level) modelDefaultEfforts[modelId] = level;
  }
  return {
    ...(efforts.length > 0 ? { efforts, ...(defaultEffort ? { defaultEffort } : {}) } : {}),
    ...(Object.keys(modelEfforts).length > 0 ? { modelEfforts } : {}),
    ...(Object.keys(modelDefaultEfforts).length > 0 ? { modelDefaultEfforts } : {}),
    ...(probe?.thinkingModels ? { thinkingModels: probe.thinkingModels } : {}),
  };
}

export function buildKimiProbeCapabilities(
  probe: AcpProbeResult | undefined,
  credentialState: {
    hasAnyCredential: boolean;
    hasManagedOAuthCredential: boolean;
  },
): CapabilitiesProbeResult {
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

  const modelCapabilities = {
    // 0.33.0 carries no model list on `initialize`; models arrive on
    // `session/new` configOptions, which the shared probe already maps.
    ...(probe?.models?.length ? { models: probe.models } : {}),
    ...normalizeKimiProbeEfforts(probe),
    ...contextCaps,
  };
  return {
    ...modelCapabilities,
    ...(probe?.modes?.length ? { modes: probe.modes } : {}),
    ...(probe?.slashCommands?.length ? { slashCommands: probe.slashCommands } : {}),
    presentationCapabilities: {
      gui: {
        models: [],
        efforts: [],
        modelEfforts: {},
        ...modelCapabilities,
        approvalPolicies: [...KIMI_GUI_APPROVAL_POLICIES],
        defaultApprovalPolicy: "auto",
        autoApproval: { approvalPolicy: "never" },
        presentationMode: "gui",
      },
    },
    authMethods: [kimiTerminalAuthMethod],
    // Prefer the ACP-native auth signal (session/new succeeded → authenticated,
    // `auth_required` → missing); fall back to the credential files when the
    // probe couldn't decide.
    authState: probe?.authState ?? (credentialState.hasAnyCredential ? "authenticated" : "missing"),
    // v2 advertises `agentCapabilities.auth.logout` (the ACP logout RPC); the
    // legacy engine has no RPC but its managed OAuth token file can be
    // removed directly — the adapter's logout command handles both.
    ...(probe?.authLogoutSupported || credentialState.hasManagedOAuthCredential
      ? { authLogoutSupported: true }
      : {}),
    preferTerminalLogin: true,
  };
}

async function probeCapabilities(
  location: ProjectLocation,
  executablePath?: string,
  signal?: AbortSignal,
): Promise<CapabilitiesProbeResult> {
  const spec = buildKimiCommand(location, ["acp"], executablePath);
  const sessionCwd = getAgentProbeCwd(location);
  const processCwd = resolveProbeSpawnCwd(location, spec.cwd);
  // `session/new` is what decides `authState`, models and modes, so the probe
  // must not be the one call that trips over 0.33's workspace-trust gate.
  // Trust the probe's own cwd (a scratch dir on posix hosts, the project
  // elsewhere) rather than the project path a launch would use.
  // Only the ACP probe depends on the trust marker, so read the credential
  // files (another WSL round trip) alongside the marker write instead of after.
  const credentialStatePromise = readKimiCredentialState(location);
  await ensureKimiWorkspaceTrust(location, sessionCwd);
  // No `authenticateMethodIds`: on the legacy engine `authenticate` triggers
  // the interactive OAuth device flow, and on 0.33.0's v2 server it only
  // re-validates — probing must never invoke either.
  const probe = await probeAcpCapabilities(spec.command, spec.args, sessionCwd, {
    ...(processCwd ? { processCwd } : {}),
    timeoutMs: 20_000,
    ...(signal ? { signal } : {}),
    label: location.kind === "wsl" ? `kimi:wsl:${location.distro}` : `kimi:${location.kind}`,
  });
  return buildKimiProbeCapabilities(probe, await credentialStatePromise);
}

/**
 * True when a Kimi `config.toml` holds a real inline credential. Managed Kimi
 * OAuth providers keep an `api_key` placeholder plus a storage reference in
 * TOML even after logout; their live token is checked separately below.
 */
export function hasKimiCredential(content: string): boolean {
  let parsed: unknown;
  try {
    parsed = parseToml(content);
  } catch {
    return false;
  }
  if (!isRecord(parsed) || !isRecord(parsed.providers)) return false;
  for (const provider of Object.values(parsed.providers)) {
    if (!isRecord(provider)) continue;
    const oauth = isRecord(provider.oauth) ? provider.oauth : undefined;
    if (
      oauth &&
      [oauth.access_token, oauth.refresh_token, oauth.id_token].some(
        (value) => typeof value === "string" && value.length > 0,
      )
    ) {
      return true;
    }
    const usesExternalOAuthStorage =
      oauth && typeof oauth.storage === "string" && typeof oauth.key === "string";
    if (
      !usesExternalOAuthStorage &&
      typeof provider.api_key === "string" &&
      provider.api_key.length > 0
    ) {
      return true;
    }
  }
  return false;
}

export function hasKimiOAuthCredential(content: string): boolean {
  try {
    const parsed = JSON.parse(content) as unknown;
    return (
      isRecord(parsed) &&
      [parsed.access_token, parsed.accessToken].some(
        (value) => typeof value === "string" && value.length > 0,
      )
    );
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readKimiCredentialState(location: ProjectLocation): Promise<{
  hasAnyCredential: boolean;
  hasManagedOAuthCredential: boolean;
}> {
  if (location.kind !== "wsl") {
    const [hasConfigCredential, hasManagedOAuthCredential] = await Promise.all([
      readFile(join(nativeKimiHomePath(), "config.toml"), "utf8")
        .then(hasKimiCredential)
        .catch(() => false),
      readFile(nativeKimiOAuthCredentialPath(), "utf8")
        .then(hasKimiOAuthCredential)
        .catch(() => false),
    ]);
    return {
      hasAnyCredential: hasConfigCredential || hasManagedOAuthCredential,
      hasManagedOAuthCredential,
    };
  }
  const [configResult, oauthResult] = await batchWslCommandsAsync(location.distro, [
    'cat "${KIMI_CODE_HOME:-$HOME/.kimi-code}/config.toml" 2>/dev/null || true',
    'cat "${KIMI_CODE_HOME:-$HOME/.kimi-code}/credentials/kimi-code.json" 2>/dev/null || true',
  ]);
  const hasConfigCredential = configResult?.ok ? hasKimiCredential(configResult.stdout) : false;
  const hasManagedOAuthCredential = oauthResult?.ok
    ? hasKimiOAuthCredential(oauthResult.stdout)
    : false;
  return {
    hasAnyCredential: hasConfigCredential || hasManagedOAuthCredential,
    hasManagedOAuthCredential,
  };
}

export const kimiDetectionSpec: DetectionSpec = {
  kind: "kimi",
  label: "Kimi Code",
  binary: "kimi",
  wslBinaryHome: {
    env: "KIMI_CODE_HOME",
    defaultSubpath: ".kimi-code",
  },
  // The v2 terminal-auth entry point: `kimi acp --login` runs the device-code
  // login flow in the terminal and exits. This is the only thing that drives a
  // Kimi sign-in — the renderer's Login button runs exactly this string.
  // Works on the legacy engine too.
  loginCommand: ({ location, executablePath }) => {
    if (!executablePath) return undefined;
    return location.kind === "windows"
      ? `& ${quotePowerShellLiteral(executablePath)} acp --login`
      : `${quotePosixShellArg(executablePath)} acp --login`;
  },
  capabilities: kimiDefaultCapabilities,
  // `kimi upgrade` is an interactive TUI (arrow-key chooser, no headless flag),
  // so it can't run through the supervisor's non-interactive updater — hence no
  // `builtIn`. Re-run the official install script instead: the same
  // non-interactive path the Settings "Install" card uses, for both Unix
  // (`curl … | bash`) and Windows (`irm … | iex`).
  //
  // The latest-version probe reads the `latest` endpoint those installers
  // resolve, never npm. Kimi publishes to npm first and its binary channel
  // follows 11–65 minutes later (2.6.0–2.7.2), so an npm probe advertised a
  // version with no binary yet: the installer reinstalled the binary channel's
  // version and the update dock reported that successful run as a failure.
  // An unreachable channel offers no update instead of falling back to npm.
  // `npm` stays the updater for a package-manager install: npm `latest` leads
  // the binary channel, so that update installs at least the advertised version.
  update: {
    npm: "@moonshot-ai/kimi-code",
    latestVersionUrls: [`${KIMI_DOWNLOAD_BASE}/latest`],
    installer: {
      posix: {
        binary: "sh",
        args: ["-c", `curl -fsSL ${KIMI_DOWNLOAD_BASE}/install.sh | bash`],
      },
      windows: {
        binary: "powershell.exe",
        args: [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          // A Node host started from PowerShell 7 can pass its PSModulePath to
          // Windows PowerShell 5.1, hiding the edition's Get-FileHash function.
          // Prefer this shell's modules and load its checksum helper before
          // running the installer; only this child process's environment changes.
          [
            "$env:PSModulePath = (Join-Path $PSHOME 'Modules') + [IO.Path]::PathSeparator + $env:PSModulePath",
            "Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1') -Force -ErrorAction Stop",
            `irm ${KIMI_DOWNLOAD_BASE}/install.ps1 | iex`,
          ].join("; "),
        ],
      },
    },
  },
  async capabilitiesProbe(ctx) {
    if (!ctx.executablePath) return undefined;
    return probeCapabilities(ctx.location, ctx.executablePath, ctx.signal);
  },
};
