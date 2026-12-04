import { z } from "zod";
import { isSensitiveAgentSetting, sensitiveAgentSettingKeys } from "@/shared/agentSecrets";
import { MODEL_TRAINING_AGENT_SETTING_KEY } from "@/shared/agents/modelTrainingSetting";
import {
  normalizeSharedSettings,
  sharedSettingsSchema,
  type SharedSettings,
} from "@/shared/settings";
import { REDACTED_VALUE, redactMcpServer, restoreRedactedTransport } from "@/host/mcpSettings";
import type { ToolDomain } from "./types";

export { REDACTED_VALUE, redactMcpServer, restoreRedactedTransport };

/**
 * Settings keys that carry (or gate) secrets and must never be written through
 * this agent-facing tool. `agentInstances` holds Claude-profile environments
 * with sealed API keys/tokens; profile secrets are edited only via the
 * dedicated encrypting path. `mcpServers` transport values carry secrets and a
 * deep-merged array write would clobber other servers' real (unredacted)
 * values — it is edited only through add/update/remove_mcp_server.
 * `computerUseLockedUse` lets a Computer Use turn unlock the Mac, so an agent
 * must never grant it to itself; only the user turns it on in Settings. The
 * `privacy` key holds telemetry consent, which an agent must never grant or
 * revoke on the user's behalf. The remaining keys are supervisor-managed.
 */
const PROTECTED_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "agentInstances",
  "computerUseLockedUse",
  "computerUseLockedUseDimDisplay",
  "acpRegistryInstalledAgents",
  "acpRegistryAutoInstallOptOuts",
  "agentHookSupport",
  "crossagentSelectionUsage",
  "crossagentRoutingOverrides",
  "mcpServers",
  "installedPlugins",
  "disabledBuiltInMcpServers",
  "disabledBuiltInMcpTools",
  "privacy",
]);

const settingsFieldSchema = sharedSettingsSchema.keyof();
const getArgsSchema = z.object({ section: z.string().min(1).optional() });
const updateArgsSchema = z.object({
  patch: z.record(z.string(), z.unknown()),
});

export const settingsTools: ToolDomain = {
  specs: [
    {
      name: "get_settings",
      description:
        "Read the app's shared settings (whole object, or a single top-level section). Secret-bearing values are redacted: agent profile environment variables return only their name and sensitive flag, and MCP server transport headers/env return their key names with values masked — never the values themselves.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: { section: { type: "string" } },
      },
    },
    {
      name: "update_settings",
      description:
        "Deep-merge a partial patch into the app's shared settings. Changes apply app-wide. Secret-bearing and supervisor-managed fields are protected. Use the dedicated MCP server and plugin tools to manage those integrations.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["patch"],
        properties: { patch: { type: "object" } },
      },
    },
  ],
  handlers: {
    get_settings: (args, ctx) => {
      const { section } = getArgsSchema.parse(args);
      const redacted = redactSharedSettings(ctx.settings.read());
      if (section === undefined) return { settings: redacted };
      if (!Object.prototype.hasOwnProperty.call(redacted, section)) {
        throw new Error(
          `Unknown settings section: ${section}. Valid sections: ${Object.keys(redacted)
            .sort()
            .join(", ")}.`,
        );
      }
      return { section, value: (redacted as Record<string, unknown>)[section] };
    },
    update_settings: async (args, ctx) => {
      const { patch } = updateArgsSchema.parse(args);
      const rejected = Object.keys(patch).filter((key) => PROTECTED_SETTINGS_KEYS.has(key));
      const rejectedAgentSecrets = [
        ...findPatchedAgentSecrets(patch.agentSettings),
        ...(isPlainObject(patch.machineSettings)
          ? Object.entries(patch.machineSettings).flatMap(([machine, value]) =>
              isPlainObject(value)
                ? findPatchedAgentSecrets(value.agentSettings).map(
                    (key) => `machineSettings.${machine}.agentSettings.${key}`,
                  )
                : [],
            )
          : []),
      ];
      // Model-training consent is a user opt-in, not an agent decision. The
      // nested `agentSettings` shape is a record, so no top-level key exists
      // for the protected-key check; the transaction below compares effective
      // values for the global map and every machine map.
      if (rejected.length > 0) {
        const hint = [
          rejected.includes("mcpServers")
            ? " Manage MCP servers with add_mcp_server, update_mcp_server, and remove_mcp_server."
            : "",
          rejected.includes("installedPlugins")
            ? " Manage plugins with configure_plugin and the catalog tools."
            : "",
        ].join("");
        throw new Error(
          `These settings are managed elsewhere and cannot be changed with this tool: ${rejected.join(
            ", ",
          )}.${hint}`,
        );
      }
      if (rejectedAgentSecrets.length > 0) {
        throw new Error(
          `These sensitive agent settings are managed elsewhere and cannot be changed with this tool: ${rejectedAgentSecrets.join(
            ", ",
          )}.`,
        );
      }
      const fields = Object.keys(patch).map((key) => settingsFieldSchema.parse(key));
      if (fields.length === 0) return { updated: true, appliedKeys: [] };
      const result = await ctx.settings.editPreferences((current) => {
        const candidate = normalizeSharedSettings(
          deepMerge(current as Record<string, unknown>, patch),
        );
        // Model-training consent is a user decision. Compare the effective
        // opt-in values rather than just direct keys: removing a containing
        // record (machineSettings.local.agentSettings = null) also flips the
        // effective value and would otherwise slip past a key-presence check.
        const changedOptIns = changedModelTrainingOptIns(
          current as Record<string, unknown>,
          candidate as unknown as Record<string, unknown>,
        );
        if (changedOptIns.length > 0) {
          throw new Error(
            `These user consent settings can only be changed by the user in Settings: ${changedOptIns.join(
              ", ",
            )}.`,
          );
        }
        return candidate;
      });
      if (result.status !== "committed")
        throw new Error(
          `Settings were not saved (${result.status}). Check get_settings before retrying.`,
        );
      return { updated: true, appliedKeys: fields.sort() };
    },
  },
};

/** Whether a value is a plain object (mergeable), as opposed to an array/primitive. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Recursively merge `patch` into a shallow copy of `base`; arrays replace. */
function deepMerge(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (key === "__proto__" || key === "prototype" || key === "constructor") continue;
    const current = result[key];
    result[key] =
      isPlainObject(current) && isPlainObject(value) ? deepMerge(current, value) : value;
  }
  return result;
}

/**
 * Strip secret values from settings before returning them.
 *
 * Two value-bearing credential surfaces exist in {@link SharedSettings}:
 *   - `agentInstances[].environment`: Claude-profile API keys/tokens (sealed or
 *     plaintext), replaced by a name+sensitive-flag summary.
 *   - `mcpServers[].transport`: HTTP/SSE `headers` and stdio `env` frequently
 *     carry bearer tokens / API keys. Their key names are preserved (so an agent
 *     can see what is configured) but every value is masked.
 *
 * An agent can therefore see what is configured without ever reading a secret.
 */
export function redactSharedSettings(settings: SharedSettings): Record<string, unknown> {
  const agentSettings = redactAgentSettings(settings.agentSettings);
  const machineSettings = Object.fromEntries(
    Object.entries(settings.machineSettings).map(([machine, values]) => [
      machine,
      values.agentSettings
        ? { ...values, agentSettings: redactAgentSettings(values.agentSettings) }
        : values,
    ]),
  );
  const agentInstances = Object.fromEntries(
    Object.entries(settings.agentInstances).map(([id, instance]) => {
      if (!instance.environment) return [id, instance];
      const environment = Object.fromEntries(
        Object.entries(instance.environment).map(([name, variable]) => [
          name,
          { sensitive: variable.sensitive === true },
        ]),
      );
      return [id, { ...instance, environment }];
    }),
  );
  const mcpServers = settings.mcpServers.map(redactMcpServer);
  return { ...settings, agentSettings, machineSettings, agentInstances, mcpServers };
}

function redactAgentSettings(settings: SharedSettings["agentSettings"]) {
  return Object.fromEntries(
    Object.entries(settings).map(([agentKind, values]) => {
      const next = { ...values };
      for (const key of sensitiveAgentSettingKeys(agentKind)) {
        if (key in next) next[key] = REDACTED_VALUE;
      }
      return [agentKind, next];
    }),
  );
}

function findPatchedAgentSecrets(value: unknown): string[] {
  if (!isPlainObject(value)) return [];
  return Object.entries(value).flatMap(([agentKind, settings]) => {
    if (!isPlainObject(settings)) return [];
    return Object.keys(settings)
      .filter((key) => isSensitiveAgentSetting(agentKind, key))
      .map((key) => `${agentKind}.${key}`);
  });
}

/**
 * Effective model-training opt-in values (global map plus every machine map)
 * whose value would change between two settings documents. A containing
 * record can be replaced or removed wholesale, so this compares values rather
 * than looking for the key in the patch.
 */
function changedModelTrainingOptIns(
  current: Record<string, unknown>,
  candidate: Record<string, unknown>,
): string[] {
  const changed: string[] = [];
  const compareMap = (label: string, before: unknown, after: unknown) => {
    if (!isPlainObject(before) && !isPlainObject(after)) return;
    for (const agentKind of new Set([
      ...Object.keys(isPlainObject(before) ? before : {}),
      ...Object.keys(isPlainObject(after) ? after : {}),
    ])) {
      const beforeValue = isPlainObject(before) ? before[agentKind] : undefined;
      const afterValue = isPlainObject(after) ? after[agentKind] : undefined;
      const read = (map: unknown): unknown =>
        isPlainObject(map) ? map[MODEL_TRAINING_AGENT_SETTING_KEY] : undefined;
      if (read(beforeValue) !== read(afterValue)) {
        changed.push(`${label}${agentKind}.${MODEL_TRAINING_AGENT_SETTING_KEY}`);
      }
    }
  };
  compareMap("", current["agentSettings"], candidate["agentSettings"]);
  const beforeMachines = isPlainObject(current["machineSettings"])
    ? current["machineSettings"]
    : {};
  const afterMachines = isPlainObject(candidate["machineSettings"])
    ? candidate["machineSettings"]
    : {};
  for (const machine of new Set([...Object.keys(beforeMachines), ...Object.keys(afterMachines)])) {
    const before = isPlainObject(beforeMachines[machine])
      ? (beforeMachines[machine] as Record<string, unknown>)["agentSettings"]
      : undefined;
    const after = isPlainObject(afterMachines[machine])
      ? (afterMachines[machine] as Record<string, unknown>)["agentSettings"]
      : undefined;
    compareMap(`machineSettings.${machine}.agentSettings.`, before, after);
  }
  return changed;
}
