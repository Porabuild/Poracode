import { z } from "zod";
import { isAgentStatusCacheEntryCompatible } from "./agentStatusCacheRegistry";
import {
  agentCapabilitySchema,
  agentProviderMetadataSchema,
  agentSettingDefSchema,
  agentStatusSchema,
  type AgentStatus,
  type AgentStatusesResponse,
} from "./contracts/agent";

// The supervisor, passive owner inventory, and renderer migration share this
// codec. v67-v91 have compatible shapes; provider-owned policies invalidate only
// changed derivations. Older/future generations still refuse in full. v71 adds
// the optional workflow-mode capability fields; only Claude rows are re-probed.
// v72 refreshes Pi models from the user's scoped settings.
// v73 discards Pi scope patterns previously published as literal model IDs.
// v74 refreshes Devin effort ownership so effort-less models don't inherit a global ladder.
// v75 refreshes Devin's GUI Fusion relation from the catalog, so pairs the
// agent adds after detection (for example a SWE-2 Flash sidekick) join the
// family instead of staying raw-only.
// v76 refreshes Command Code reasoning options missing from partial catalog probes.
// v77 refreshes Codex's retired and newly supported terminal slash commands.
// v78 re-probes Kimi capabilities so external models recover their optional
// off/on thinking control instead of the legacy managed on-only workaround.
// v79 refreshes Kimi's permission labels, defaults, and bypass selection.
// v80 re-probes Devin accounts after correcting Windows Known Folder isolation.
// v81 re-probes Gemini after preserving probe env/cwd, macOS Keychain API-key detection, and profile file storage isolation.
// v82 refreshes Codex model labels after normalizing spaced GPT display names.
// v83 re-probes Claude so a profile's `[1m]` picker model gains a selectable
// working window instead of the cached 200k default.
// v84 re-probes Cursor so cached sub-provider grouping filed under the old
// third-party denylist (DeepSeek under Cursor Models) is rebuilt from the
// Cursor-family allowlist.
// v85 re-probes Antigravity after the built-in `agy acp` runtime replaced the
// registry-only Chat derivation and account metadata source.
// v86 re-probes Antigravity after removing the registry artifact lane and
// hardcoded default CLI models, fixing non-PTY `agy models` / `--help`
// dynamic discovery (auto mode, XHigh/Max efforts, display labels), and
// preserving empty effort lists on effort-less ACP models.
// v87 re-probes Antigravity so built-in `agy acp` adds synthetic `never`
// ("Bypass Permissions") approval policy, defaultApprovalPolicy, and
// bypassPermissions when the server advertises only supervised/auto modes.
// Provider-only changes advance the producer and provider policy together;
// incompatible shared changes also advance the minimum compatible generation.
// v88 refreshes provider and profile labels after the Grok Build rename.
// v89 adds the optional `autoApproval` capability and the unified "Trusted"
// bypass labels. Providers that declare an Auto posture re-probe through their
// policies: a cached row without it would hide Auto and move an Auto default
// to Trusted while pickers show only Auto/Trusted. Other providers keep their
// rows; clients relabel the bypass option by classification, not cached text.
// v90 re-probes Antigravity, whose Chat runtime row dropped the Auto posture,
// and Qoder, which now declares the `auto` mode its newer CLIs advertise.
// v91 moves provider default permission postures to Trusted and drops eager
// auto-reviewer defaults where full bypass is the default. Affected providers
// re-probe through their policies; unaffected providers retain their cached rows.
// v92 restores full native Rust provider capability/model probing and formatting,
// invalidating incomplete v91 stub caches across all providers.
// v93 completes parity for agentInstances, remaining providers (pi/qwen/qoder/
// copilot/fx), and WSL spec metadata without placeholder model leaks.
// v94 re-probes providers with revised model, effort or permission metadata.
// v95 refreshes login commands and versions parsed with trailing punctuation.
// v96 restores Devin Fusion/SWE collapsed modelFamilies descriptors and SWE sub-provider grouping.
// v97 refreshes native launches, Qwen Preview models and Grok SDK runtime detection.
// v98 re-probes Claude so it offers the read-only one-shot workspace again, which
// review guide writers need.
// v99 re-probes Antigravity for its runtime versions and a slow sign-in check.
// v100 re-probes Antigravity dynamically via `agy models` and `agy acp` so new
// models and per-model thinking levels are discovered without code changes.
export const STATUS_CACHE_VERSION = 100;
const MINIMUM_COMPATIBLE_STATUS_CACHE_VERSION = 67;

export interface AgentStatusCacheSnapshot {
  state: "available" | "missing" | "invalid" | "incompatible" | "unavailable";
  version: number | null;
  statuses: AgentStatusesResponse & { fromCache: boolean };
}

function migrateSettingDef(definition: Record<string, unknown>): Record<string, unknown> {
  if (definition.type === "toggle" || definition.type === "select") return definition;
  if (typeof definition.default === "boolean") {
    const env =
      typeof definition.envVar === "string"
        ? { [definition.envVar]: "1" }
        : typeof definition.env === "object" && definition.env !== null
          ? definition.env
          : {};
    return { ...definition, type: "toggle", env };
  }
  return definition;
}

export const cachedAgentStatusSchema = agentStatusSchema.extend({
  capabilities: agentCapabilitySchema.extend({
    settingDefs: z.array(agentSettingDefSchema).catch([]),
  }),
});

function parseCachedStatuses(entries: unknown[] | undefined): AgentStatus[] {
  const results: AgentStatus[] = [];
  for (const entry of entries ?? []) {
    if (entry != null && typeof entry === "object") {
      const capabilities = (entry as Record<string, unknown>).capabilities;
      if (capabilities != null && typeof capabilities === "object") {
        const capRecord = capabilities as Record<string, unknown>;
        if (Array.isArray(capRecord.settingDefs))
          capRecord.settingDefs = capRecord.settingDefs.map((definition: unknown) =>
            definition != null && typeof definition === "object"
              ? migrateSettingDef(definition as Record<string, unknown>)
              : definition,
          );
      }
      const record = entry as Record<string, unknown>;
      if ("providerMetadata" in record) {
        const metadata = agentProviderMetadataSchema.safeParse(record.providerMetadata);
        if (metadata.success) record.providerMetadata = metadata.data;
        else delete record.providerMetadata;
      }
    }
    const parsed = cachedAgentStatusSchema.safeParse(entry);
    if (parsed.success) results.push(parsed.data);
  }
  return results;
}

/** Decode saved observations only; callers own file access and any discovery. */
export function decodeAgentStatusCache(cache: unknown): AgentStatusCacheSnapshot {
  const version = z.object({ version: z.number().int().positive() }).safeParse(cache);
  const empty = { windows: [], wsl: [], fromCache: false };
  if (!version.success) return { state: "invalid", version: null, statuses: empty };
  const sourceVersion = version.data.version;
  if (
    sourceVersion < MINIMUM_COMPATIBLE_STATUS_CACHE_VERSION ||
    sourceVersion > STATUS_CACHE_VERSION
  )
    return { state: "incompatible", version: version.data.version, statuses: empty };
  const parsed = z
    .object({
      windows: z.array(z.unknown()).optional(),
      wsl: z.array(z.unknown()).optional(),
    })
    .safeParse(cache);
  if (!parsed.success) return { state: "invalid", version: sourceVersion, statuses: empty };
  const windows = parseCachedStatuses(parsed.data.windows).filter(
    (status) => status.envKind !== "wsl",
  );
  const wsl = parseCachedStatuses(parsed.data.wsl)
    .filter((status) => status.envKind === undefined || status.envKind === "wsl")
    .map((status) =>
      status.envKind === undefined ? { ...status, envKind: "wsl" as const } : status,
    );
  const compatible = (status: AgentStatus) =>
    isAgentStatusCacheEntryCompatible(status.kind, sourceVersion);
  const acceptedWindows = windows.filter(compatible);
  const acceptedWsl = wsl.filter(compatible);
  return {
    state: "available",
    version: sourceVersion,
    statuses: {
      windows: acceptedWindows,
      wsl: acceptedWsl,
      // Retained rows are usable, but a partial inventory cannot complete
      // startup or authorize persisting a scoped subset as a complete sweep.
      fromCache: acceptedWindows.length === windows.length && acceptedWsl.length === wsl.length,
    },
  };
}
