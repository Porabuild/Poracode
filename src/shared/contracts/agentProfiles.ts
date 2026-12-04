import { z } from "zod";
import {
  devinProfileDependencies,
  devinProfileAcceptsDependents,
} from "../agents/devin/profileDependencies";
import {
  parseClaudeProfileInstanceConfig,
  parseCodexProfileInstanceConfig,
  agentInstanceEnvVarSchema,
  agentInstanceIdSchema,
  baseAgentKind,
  type AgentDriverKind,
  type AgentInstanceConfig,
  type AgentInstanceEnvVar,
} from "./agentInstance";
import { validateDevinProfileConfig } from "../agents/devin/profileConfig";
import { geminiProfileDriver } from "../agents/gemini/profileConfig";
import { grokProfileDriver } from "../agents/grok/profile";
import { opencodeProfileDriver } from "../agents/opencode/profileConfig";

/**
 * Multi-profile providers.
 *
 * A "profile" is a second (third, …) account or configuration of a provider
 * that already exists as a built-in agent. Each profile is an
 * `AgentInstanceConfig` whose `driver` names its provider, and it surfaces as
 * the instance-scoped agent kind `<driver>:<instanceId>` (`claude:work`).
 *
 * This module is the ONE place shared code learns which providers support
 * profiles. Everything downstream — the encrypting settings writer, the
 * supervisor registry, the settings sidebar, the profile list UI — reads this
 * registry instead of testing for a specific provider, so adding profiles to a
 * new provider means adding one entry here plus that provider's own adapter and
 * settings descriptor. No shared file needs a new branch.
 *
 * `acp-generic` instances also use the `<driver>:<id>` kind shape but are NOT
 * profiles: they are standalone registry agents with no built-in base provider,
 * and the supervisor owns their settings. They are deliberately absent here.
 */
export interface AgentProfileDriver {
  /** Canonical `AgentInstanceConfig.driver` value and primary agent-kind prefix. */
  driver: string;
  /** Former saved driver names that remain valid runtime kind prefixes. */
  legacyDrivers?: readonly string[];
  /**
   * Env var holding the profile credential for providers that authenticate
   * with a single secret. Providers whose profiles carry free-form
   * environments (Claude) omit it.
   */
  credentialEnvVar?: string;
  /** Accepted credential aliases collapsed to the canonical spelling on read and write. */
  credentialEnvVarAliases?: readonly string[];
  /** Structured runtime variants whose model visibility is saved per profile and surface. */
  modelVisibilityRuntimeVariants?: readonly string[];
  /** Validate an explicitly authored config before a new profile is saved. */
  validateConfig?(config: unknown): void;
  /** Provider-declared direct dependencies; shared code never parses their config. */
  dependencies?(instance: AgentInstanceConfig): readonly string[];
  acceptsDependents?(instance: AgentInstanceConfig): boolean;
}

export const AGENT_PROFILE_DRIVERS: readonly AgentProfileDriver[] = [
  { driver: "claude", validateConfig: parseClaudeProfileInstanceConfig },
  { driver: "codex", validateConfig: parseCodexProfileInstanceConfig },
  opencodeProfileDriver,
  grokProfileDriver,
  geminiProfileDriver,
  {
    driver: "devin",
    validateConfig: validateDevinProfileConfig,
    dependencies: devinProfileDependencies,
    acceptsDependents: devinProfileAcceptsDependents,
  },
];

const BY_DRIVER = new Map(
  AGENT_PROFILE_DRIVERS.flatMap((entry) =>
    [entry.driver, ...(entry.legacyDrivers ?? [])].map((driver) => [driver, entry] as const),
  ),
);

export function agentProfileDriver(driver: string): AgentProfileDriver | undefined {
  return BY_DRIVER.get(driver);
}

/** True for providers whose instances are profiles of a built-in agent. */
export function isAgentProfileDriver(driver: string): boolean {
  return BY_DRIVER.has(driver);
}

export function isAgentProfileCredential(driver: string, name: string): boolean {
  return agentProfileCredentialName(driver, name) !== undefined;
}

export function agentProfileCredentialName(driver: string, name: string): string | undefined {
  const profile = agentProfileDriver(driver);
  return profile?.credentialEnvVar === name || profile?.credentialEnvVarAliases?.includes(name)
    ? profile?.credentialEnvVar
    : undefined;
}

/** Preserve saved secret bytes and prefer the canonical entry when both names exist. */
export function normalizeAgentProfileEnvironment(
  driver: string,
  environment: Record<string, AgentInstanceEnvVar>,
): Record<string, AgentInstanceEnvVar> {
  const profile = agentProfileDriver(driver);
  const name = profile?.credentialEnvVar;
  if (!name) return environment;
  const aliases = (profile.credentialEnvVarAliases ?? []).filter((alias) =>
    Object.hasOwn(environment, alias),
  );
  const credential = environment[name] ?? (aliases[0] ? environment[aliases[0]] : undefined);
  if (!credential || (aliases.length === 0 && credential.sensitive === true)) return environment;
  const canonical = { ...environment, [name]: { ...credential, sensitive: true } };
  for (const alias of aliases) delete canonical[alias];
  return canonical;
}

/** Normalize the saved owner without changing either runtime's persisted kind. */
export function normalizeAgentProfileInstance(instance: AgentInstanceConfig): AgentInstanceConfig {
  const profile = agentProfileDriver(instance.driver);
  if (!profile) return instance;
  const environment = instance.environment
    ? normalizeAgentProfileEnvironment(profile.driver, instance.environment)
    : undefined;
  if (instance.driver === profile.driver && environment === instance.environment) return instance;
  return {
    ...instance,
    driver: profile.driver,
    ...(environment === undefined ? {} : { environment }),
  };
}

/** Primary and retained runtime kinds owned by this settings row. Availability
 * is established separately by the supervisor registry. */
export function agentProfileOwnedKinds(instance: AgentInstanceConfig): readonly AgentDriverKind[] {
  const profile = agentProfileDriver(instance.driver);
  return [profile?.driver ?? instance.driver, ...(profile?.legacyDrivers ?? [])].map((driver) =>
    agentProfileKind(driver, instance.id),
  );
}

/** `("claude", "work")` → `"claude:work"`. */
export function agentProfileKind(driver: string, instanceId: string): AgentDriverKind {
  return `${driver}:${instanceId}` as AgentDriverKind;
}

/** True only for instance-scoped kinds of a registered profile driver. */
export function isAgentProfileKind(kind: string): boolean {
  const driver = baseAgentKind(kind);
  return driver !== kind && BY_DRIVER.has(driver);
}

/**
 * Splits an instance-scoped kind into its driver and instance id, or returns
 * `undefined` for base kinds and for instance kinds of non-profile drivers
 * (`acp-generic:foo`).
 */
export function parseAgentProfileKind(
  kind: string,
): { driver: string; instanceId: string } | undefined {
  const driver = baseAgentKind(kind);
  if (driver === kind || !BY_DRIVER.has(driver)) return undefined;
  const instanceId = kind.slice(driver.length + 1);
  return instanceId ? { driver, instanceId } : undefined;
}

/** Instance id of a profile kind, for any registered profile driver. */
export function extractAgentProfileInstanceId(kind: string): string | undefined {
  return parseAgentProfileKind(kind)?.instanceId;
}

/**
 * Drops the leading driver word supervisor profile labels are built with
 * (`Claude ${displayName}`) so nested UI shows the profile's own name under
 * its base agent ("Claude Qwen" → "Qwen"). Labels without that prefix — and
 * labels that are only the prefix — are returned trimmed but whole.
 */
export function stripAgentProfileBasePrefix(label: string, kind: string): string {
  const trimmed = label.trim();
  const driver = baseAgentKind(kind);
  if (!trimmed.toLowerCase().startsWith(`${driver.toLowerCase()} `)) return trimmed;
  const rest = trimmed.slice(driver.length).trim();
  return rest || trimmed;
}

/**
 * Payload for the `setProfileEnvironment` main-local IPC. The renderer sends
 * the full desired environment (plaintext for freshly-entered values, already
 * sealed `lc-safe:` blobs round-tripped for unchanged secrets); the main
 * process seals any `sensitive` plaintext before writing settings.json.
 */
export const setProfileEnvironmentPayloadSchema = z.object({
  instanceId: agentInstanceIdSchema,
  environment: z.record(z.string().min(1).max(200), agentInstanceEnvVarSchema),
});
export type SetProfileEnvironmentPayload = z.infer<typeof setProfileEnvironmentPayloadSchema>;

/**
 * Payload for the `createProfile` main-local IPC. `environment` goes through
 * the same sealing path as `setProfileEnvironment`, so a provider whose profile
 * is created with a credential never routes that secret through the renderer's
 * plaintext settings flush.
 */
export const createProfilePayloadSchema = z.object({
  driver: z.string().min(1).max(64),
  id: agentInstanceIdSchema,
  displayName: z.string().min(1).max(120),
  environment: z.record(z.string().min(1).max(200), agentInstanceEnvVarSchema).optional(),
  /** Opaque per-driver config (e.g. a Claude profile's `configDir`). */
  config: z.unknown().optional(),
});
export type CreateProfilePayload = z.infer<typeof createProfilePayloadSchema>;
