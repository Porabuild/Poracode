import { createDevinAdapter } from "./devin";
import { createDevinProfileAdapter } from "./devin/profiles";
/**
 * Provider manifest (supervisor).
 * To add a built-in provider: import its factory, add to the array.
 * To remove: delete its import + array entry, then delete its folder.
 *
 * `registry.test.ts` discovers adjacent detection specs and fails if this list
 * omits one. Renderer metadata and native install wiring remain separate; see
 * .agents/docs/agent-adapters.md → "Adding a New Provider — Full Checklist".
 *
 * For runtime-extensible ACP-speaking agents, pass `userInstances` to
 * `buildAgentRegistry` — each `acp-generic` instance becomes a discrete
 * adapter via `createAcpGenericAdapter`.
 */
import type { AgentInstanceConfig, StartThreadPayload } from "@/shared/contracts";
import { normalizeAgentProfileInstance } from "@/shared/contracts/agentProfiles";
import {
  assertProviderRuntimeSelection,
  normalizeProviderRuntimeSelection,
} from "@/shared/providerRuntimeSelection";
import { isRetiredAcpRegistryAgent } from "./acpRegistryRetired";
import { createAcpGenericAdapter } from "./acp-generic";
import { createAntigravityAdapter } from "./antigravity";
import type { AgentAdapter } from "./base";
import { createClaudeAdapter, createClaudeProfileAdapter } from "./claude";
import { createCommandCodeAdapter } from "./commandcode";
import { createCopilotAdapter } from "./copilot";
import { createCodexAdapter, createCodexProfileAdapter } from "./codex";
import { createDeepSeekAdapter } from "./deepseek";
import { createFactoryAdapter, createFactoryAcpRegistryAdapter } from "./factory";
import { createFxAdapter } from "./fx";
import { createGeminiAdapter, createGeminiProfileAdapter } from "./gemini";
import { createGrokAdapter, createGrokProfileAdapter } from "./grok";
import { createKimiAdapter } from "./kimi";
import { createMuseAdapter } from "./muse";
import { createOpenCodeAdapter, createOpenCodeProfileAdapter } from "./opencode";
import { createPiAdapter } from "./pi";
import { createQoderAdapter } from "./qoder";
import { createQwenAdapter } from "./qwen";

export function createAgentRegistry(): AgentAdapter[] {
  return buildAgentRegistry([]);
}

/** Legacy start compatibility is independent of the public adapter registry. */
export function normalizeAgentRuntimeStart<T extends StartThreadPayload>(input: T): T {
  const selection = normalizeProviderRuntimeSelection(input);
  assertProviderRuntimeSelection(selection);
  return selection;
}

/**
 * Build the supervisor's agent registry from built-in adapters plus any
 * user-registered `acp-generic` instances. Threads referencing a registered
 * instance's id resolve to its adapter via `kind === "acp-generic:<id>"`.
 */
export function buildAgentRegistry(userInstances: AgentInstanceConfig[]): AgentAdapter[] {
  return buildAgentRegistryEntries(userInstances).map((entry) => entry.adapter);
}

/**
 * One registry adapter plus the persisted config that produced it. `inputKey`
 * is a stable serialization of that config (empty for built-ins that take no
 * instance), so a caller holding a live adapter map can keep the existing
 * instance — and the install/auth state its `detectInstall` already learned —
 * whenever the key is unchanged, instead of replacing it with a fresh adapter
 * that has not probed anything yet.
 */
export interface AgentRegistryEntry {
  adapter: AgentAdapter;
  inputKey: string;
}

/** Cross-profile dependencies resolved by a provider's factory. Reads participate
 * in adapter identity, so editing or disabling an account owner invalidates its
 * dependents while unrelated profiles retain their detected runtime state. */
export interface AgentProfileFactoryContext {
  resolveInstance: (instanceId: string) => AgentInstanceConfig | undefined;
}

function instanceInputKey(instance: AgentInstanceConfig | undefined): string {
  return instance ? JSON.stringify(instance) : "";
}

export function buildAgentRegistryEntries(
  userInstances: AgentInstanceConfig[],
): AgentRegistryEntry[] {
  const builtIn = (adapter: AgentAdapter): AgentRegistryEntry => ({ adapter, inputKey: "" });
  const builtIns: AgentRegistryEntry[] = [
    builtIn(createClaudeAdapter()),
    builtIn(createCopilotAdapter()),
    builtIn(createCodexAdapter()),
    builtIn(createGeminiAdapter()),
    builtIn(createQwenAdapter()),
    builtIn(createQoderAdapter()),
    builtIn(createGrokAdapter()),
    builtIn(createKimiAdapter()),
    builtIn(createMuseAdapter()),
    builtIn(createAntigravityAdapter()),
    builtIn(createCommandCodeAdapter()),
    builtIn(createOpenCodeAdapter()),
    builtIn(createPiAdapter()),
    builtIn(createFactoryAdapter()),
    builtIn(createDevinAdapter()),
    builtIn(createDeepSeekAdapter()),
    builtIn(createFxAdapter()),
  ];
  const firstClassRegistryIds = new Set(
    builtIns.flatMap(({ adapter }) =>
      adapter.firstClassAcpRegistryId ? [adapter.firstClassAcpRegistryId] : [],
    ),
  );
  const acpRegistryAdapterFactories = new Map<
    string,
    (instance: AgentInstanceConfig) => AgentAdapter
  >([["factory-droid", createFactoryAcpRegistryAdapter]]);
  const userAdapters = userInstances
    .filter(
      (inst) =>
        inst.enabled !== false &&
        inst.driver === "acp-generic" &&
        // Retired registry artifacts never come back as generic providers even
        // if a stale instance survives migration or arrives through sync.
        !isRetiredAcpRegistryAgent(inst.id) &&
        !firstClassRegistryIds.has(inst.id),
    )
    .map((inst): AgentRegistryEntry => ({
      adapter: (acpRegistryAdapterFactories.get(inst.id) ?? createAcpGenericAdapter)(inst),
      inputKey: instanceInputKey(inst),
    }));
  // One entry per multi-profile provider. Everything else here is generic, so
  // giving a new provider profiles means adding its factory below (and its
  // `driver` to `AGENT_PROFILE_DRIVERS`) — not another filter/flatMap block.
  const profileAdapterFactories: Record<
    string,
    (instance: AgentInstanceConfig, context: AgentProfileFactoryContext) => AgentAdapter
  > = {
    claude: createClaudeProfileAdapter,
    codex: createCodexProfileAdapter,
    opencode: createOpenCodeProfileAdapter,
    grok: createGrokProfileAdapter,
    devin: createDevinProfileAdapter,
    gemini: createGeminiProfileAdapter,
  };
  const profileAdapters = userInstances
    .map(normalizeAgentProfileInstance)
    .filter((inst) => inst.enabled !== false && profileAdapterFactories[inst.driver] !== undefined)
    .flatMap((inst): AgentRegistryEntry[] => {
      try {
        const dependencies = new Map<string, AgentInstanceConfig | undefined>();
        const adapter = profileAdapterFactories[inst.driver]!(inst, {
          resolveInstance: (id) => {
            const dependency = userInstances.find((candidate) => candidate.id === id);
            dependencies.set(id, dependency);
            return dependency;
          },
        });
        const inputKey = JSON.stringify([inst, [...dependencies]]);
        return [{ adapter, inputKey }];
      } catch (error) {
        // A profile missing its credential or config is skipped, not fatal:
        // one broken profile must not take the whole registry down.
        console.warn(
          `[agents] skipping ${inst.driver} profile ${inst.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return [];
      }
    });
  const entries = [...builtIns, ...profileAdapters, ...userAdapters];
  const kinds = new Set(entries.map((entry) => entry.adapter.kind));
  if (kinds.size !== entries.length) {
    throw new Error("Duplicate agent kind in registry");
  }
  return entries;
}
