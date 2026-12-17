import { existsSync, readFileSync, statSync } from "node:fs";
import { writeFileAtomic } from "@/shared/atomicFile";
import { assertAgentProfileDependencies } from "@/shared/agentProfileDependencies";
import type {
  AgentInstanceConfig,
  AgentInstanceEnvVar,
  CreateProfilePayload,
  SetProfileEnvironmentPayload,
} from "@/shared/contracts";
import {
  agentProfileDriver,
  isAgentProfileCredential,
  isAgentProfileDriver,
  normalizeAgentProfileEnvironment,
} from "@/shared/contracts";
import { isSensitiveAgentSetting, sensitiveAgentSettingKeys } from "@/shared/agentSecrets";
import { encryptSecret } from "@/shared/secretStorage";
import { isRedactedSecret } from "@/shared/secretFormat";
import {
  defaultSharedSettings,
  normalizeSharedSettings,
  type SharedSettings,
  type SharedSettingsInput,
} from "@/shared/settings";

function serializeSharedSettings(settings: SharedSettings): string {
  return `${JSON.stringify(settings, null, 2)}\n`;
}

function readNormalizedSharedSettingsFile(settingsPath: string): SharedSettings {
  return normalizeSharedSettings(JSON.parse(readFileSync(settingsPath, "utf8")));
}

/** Projection reader for hot event paths. File metadata is checked each time
 * because supervisor writers can replace settings outside this process.
 * Failed reads are never cached; returned snapshots never share mutable state.
 */
export function createSharedSettingsFileReader(settingsPath: string): () => SharedSettings {
  let cached: { fingerprint: string; settings: SharedSettings } | undefined;
  const fingerprint = (): string => {
    const info = statSync(settingsPath, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  };
  return () => {
    try {
      const before = fingerprint();
      if (cached?.fingerprint === before) return structuredClone(cached.settings);
      const settings = readNormalizedSharedSettingsFile(settingsPath);
      cached = fingerprint() === before ? { fingerprint: before, settings } : undefined;
      return structuredClone(settings);
    } catch {
      cached = undefined;
      return structuredClone(readSharedSettingsFile(settingsPath));
    }
  };
}

export function readSharedSettingsFile(settingsPath: string): SharedSettings {
  if (!existsSync(settingsPath)) {
    return { ...defaultSharedSettings };
  }

  try {
    return readNormalizedSharedSettingsFile(settingsPath);
  } catch (error) {
    console.warn("[settings] failed to read shared settings, using defaults:", error);
    return { ...defaultSharedSettings };
  }
}

export function writeSharedSettingsFile(settingsPath: string, settings: SharedSettings): void {
  const existingInstances = existsSync(settingsPath)
    ? readNormalizedSharedSettingsFile(settingsPath).agentInstances
    : defaultSharedSettings.agentInstances;
  assertAgentProfileDependencies(existingInstances, settings.agentInstances);
  writeFileAtomic(settingsPath, serializeSharedSettings(settings), { encoding: "utf8" });
}

/** Merges a partial update into the settings on disk and returns the result.
 * Used by write paths that don't hold the full settings object (the remote
 * settings API); `undefined` patch values are ignored rather than written. */
export function patchSharedSettingsFile(
  settingsPath: string,
  patch: { [K in keyof SharedSettings]?: SharedSettings[K] | undefined },
): SharedSettings {
  const onDisk = readSharedSettingsFile(settingsPath);
  const incoming = { ...onDisk };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) (incoming as Record<string, unknown>)[key] = value;
  }
  const next = mergeManagedSharedSettings(onDisk, normalizeSharedSettings(incoming));
  writeSharedSettingsFile(settingsPath, next);
  return next;
}

function mergeAgentSettingSecrets(
  onDisk: SharedSettings["agentSettings"] = {},
  incoming: SharedSettings["agentSettings"] = {},
): SharedSettings["agentSettings"] {
  const agentSettings = { ...incoming };
  for (const agentKind of new Set([...Object.keys(onDisk), ...Object.keys(incoming)])) {
    const sensitiveKeys = sensitiveAgentSettingKeys(agentKind);
    if (sensitiveKeys.length === 0) continue;
    const values = { ...incoming[agentKind] };
    for (const key of sensitiveKeys) {
      const stored = onDisk[agentKind]?.[key];
      if (stored === undefined) delete values[key];
      else values[key] = stored;
    }
    if (Object.hasOwn(incoming, agentKind) || Object.keys(values).length > 0) {
      agentSettings[agentKind] = values;
    }
  }
  return agentSettings;
}

/**
 * Re-merge supervisor-managed fields and encrypted provider-profile environments
 * from the on-disk settings into an `incoming` (renderer- or tool-originated)
 * settings object, so a plaintext-capable write can never clobber a secret or a
 * field the supervisor owns. Preserves:
 *   - `acpRegistryInstalledAgents`, `acpRegistryAutoInstallOptOuts` and
 *     `agentHookSupport` (supervisor-managed),
 *   - `acp-generic` agent instances (supervisor-managed),
 *   - sensitive agent settings in their original global or machine scope, and
 *   - each registered profile's `environment` (owned by the host that seals it).
 * IPC `setSharedSettings` and the app-controls `update_settings` tool share this guard.
 * `incoming` is assumed already normalized.
 */
export function mergeManagedSharedSettings(
  onDisk: SharedSettings,
  incoming: SharedSettingsInput,
): SharedSettings {
  const machineSettings = { ...incoming.machineSettings };
  for (const machine of new Set([
    ...Object.keys(onDisk.machineSettings),
    ...Object.keys(machineSettings),
  ])) {
    const entry = machineSettings[machine];
    const agentSettings = mergeAgentSettingSecrets(
      onDisk.machineSettings[machine]?.agentSettings,
      entry?.agentSettings,
    );
    if (entry?.agentSettings || Object.keys(agentSettings).length > 0) {
      machineSettings[machine] = { ...entry, agentSettings };
    }
  }

  const rendererManagedInstances = Object.fromEntries(
    Object.entries(incoming.agentInstances)
      .filter(([, instance]) => instance.driver !== "acp-generic")
      .map(([id, instance]): [string, AgentInstanceConfig] => {
        // Profile environments are owned by the encrypting main-local write
        // path; pin them to disk so a plaintext-capable renderer write can
        // never leak or clear a saved secret. Driven by the profile-driver
        // registry, so a new multi-profile provider is covered on registration.
        if (!isAgentProfileDriver(instance.driver)) return [id, instance];
        const onDiskEnv = onDisk.agentInstances[id]?.environment;
        const next: AgentInstanceConfig = { ...instance };
        if (onDiskEnv) next.environment = onDiskEnv;
        else delete next.environment;
        return [id, next];
      }),
  );
  const supervisorManagedInstances = Object.fromEntries(
    Object.entries(onDisk.agentInstances).filter(
      ([, instance]) => instance.driver === "acp-generic",
    ),
  );
  return {
    ...incoming,
    agentSettings: mergeAgentSettingSecrets(onDisk.agentSettings, incoming.agentSettings),
    machineSettings,
    acpRegistryInstalledAgents: onDisk.acpRegistryInstalledAgents,
    acpRegistryAutoInstallOptOuts: onDisk.acpRegistryAutoInstallOptOuts,
    agentInstances: {
      ...rendererManagedInstances,
      ...supervisorManagedInstances,
    },
    agentHookSupport: onDisk.agentHookSupport,
    crossagentSelectionUsage: onDisk.crossagentSelectionUsage,
    crossagentRoutingOverrides: onDisk.crossagentRoutingOverrides,
  };
}

export function applyAgentSecretSetting(
  settings: SharedSettings,
  payload: { agentKind: string; key: string; value: string },
  baseDir: string,
): { settings: SharedSettings; storedValue: string | null } {
  if (!isSensitiveAgentSetting(payload.agentKind, payload.key)) {
    throw new Error(`Unsupported sensitive agent setting: ${payload.agentKind}.${payload.key}`);
  }

  const current = settings.agentSettings[payload.agentKind] ?? {};
  const nextValues = { ...current };
  const value = payload.value.trim();
  let storedValue: string | null = null;
  if (value) {
    storedValue = encryptSecret(baseDir, value);
    nextValues[payload.key] = storedValue;
  } else {
    delete nextValues[payload.key];
  }

  return {
    settings: {
      ...settings,
      agentSettings: {
        ...settings.agentSettings,
        [payload.agentKind]: nextValues,
      },
    },
    storedValue,
  };
}

/**
 * Seal a profile's environment edit and write it onto its instance.
 *
 * Any `sensitive` value that is not already sealed is encrypted with `baseDir`
 * (the settings directory) as the cipher scope. Empty values are dropped
 * (delete semantics); an empty result removes the `environment` field entirely.
 * Throws when the instance is missing or its driver does not support profiles,
 * so a caller can never seal a secret onto an unrelated instance. Returns the
 * next settings plus the updated instance so the renderer store can adopt the
 * sealed result without re-reading the file.
 *
 * Shared by profiles with a free-form environment or a single credential.
 */
export function applyProfileEnvironment(
  settings: SharedSettings,
  payload: SetProfileEnvironmentPayload,
  baseDir: string,
): { settings: SharedSettings; instance: AgentInstanceConfig } {
  const instance = settings.agentInstances[payload.instanceId];
  const profileDriver = instance ? agentProfileDriver(instance.driver) : undefined;
  if (!instance || !profileDriver) {
    throw new Error(`Agent profile not found: ${payload.instanceId}`);
  }

  if (
    profileDriver.credentialEnvVar &&
    Object.keys(payload.environment).some(
      (name) => !isAgentProfileCredential(instance.driver, name.trim()),
    )
  ) {
    throw new Error(`${instance.driver} profiles only support ${profileDriver.credentialEnvVar}.`);
  }

  const submitted = normalizeAgentProfileEnvironment(
    instance.driver,
    Object.fromEntries(
      Object.entries(payload.environment).map(([name, value]) => [name.trim(), value]),
    ),
  );
  const storedEnvironment = normalizeAgentProfileEnvironment(
    instance.driver,
    instance.environment ?? {},
  );
  const nextEnv: Record<string, AgentInstanceEnvVar> = {};
  for (const [key, input] of Object.entries(submitted)) {
    if (key.length === 0 || input.value.length === 0) continue;
    let variable = input;
    if (isRedactedSecret(input.value)) {
      const stored = storedEnvironment[key];
      if (!stored?.value) {
        throw new Error(`Cannot preserve secret "${key}" because no saved value exists.`);
      }
      variable = { value: stored.value, sensitive: true };
    }
    nextEnv[key] =
      variable.sensitive || key === profileDriver.credentialEnvVar
        ? {
            value: isRedactedSecret(variable.value)
              ? variable.value
              : encryptSecret(baseDir, variable.value),
            sensitive: true,
          }
        : { value: variable.value };
  }

  const nextInstance: AgentInstanceConfig = { ...instance };
  if (Object.keys(nextEnv).length > 0) {
    nextInstance.environment = nextEnv;
  } else {
    delete nextInstance.environment;
  }

  return {
    settings: {
      ...settings,
      agentInstances: { ...settings.agentInstances, [payload.instanceId]: nextInstance },
    },
    instance: nextInstance,
  };
}

/**
 * Create a profile instance and seal its initial environment in one write, so a
 * credential supplied at creation time never travels through the renderer's
 * plaintext settings flush.
 */
export function applyCreateProfile(
  settings: SharedSettings,
  payload: CreateProfilePayload,
  baseDir: string,
): { settings: SharedSettings; instance: AgentInstanceConfig } {
  if (settings.agentInstances[payload.id]) {
    throw new Error(`Agent profile already exists: ${payload.id}`);
  }
  const profileDriver = agentProfileDriver(payload.driver);
  if (!profileDriver) {
    throw new Error(`Driver does not support profiles: ${payload.driver}`);
  }
  const displayName = payload.displayName.trim();
  if (!displayName) {
    throw new Error("Agent profiles require a name.");
  }
  if (payload.config !== undefined) {
    profileDriver.validateConfig?.(payload.config);
  }
  const created: AgentInstanceConfig = {
    id: payload.id,
    driver: profileDriver.driver,
    displayName,
    ...(payload.config === undefined ? {} : { config: payload.config }),
  };
  return applyProfileEnvironment(
    {
      ...settings,
      agentInstances: { ...settings.agentInstances, [payload.id]: created },
    },
    { instanceId: payload.id, environment: payload.environment ?? {} },
    baseDir,
  );
}
