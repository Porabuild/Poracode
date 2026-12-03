import type { HostPort } from "@poracode/agents-usage";
import { createDevinUsageProfileSource } from "../agents/devin/usageProfiles";
import type { SharedSettings } from "@/shared/settings";
import { createClaudeUsageProfileSource } from "../agents/claude/claudeUsageProfiles";
import { createCodexUsageProfileSource } from "../agents/codex/codexUsageProfiles";
import { createCursorUsageProfileSource } from "../agents/cursor/cursorUsageProfiles";
import { createGeminiUsageProfileSource } from "../agents/gemini/geminiUsageProfiles";
import { createGrokUsageProfileSource } from "../agents/grok/usageProfiles";
import { createMuseUsageProfileSource } from "../agents/muse/usageProfiles";
import type { UsageProfileSource } from "./usageProfileTypes";

/** Host facts a provider-owned source may need; supplied by the supervisor lifetime. */
export interface UsageProfileHostFacts {
  /** Live WSL distros from the shared composition; empty when none are active. */
  activeWslDistros(): readonly string[];
}

/** Declarative provider registrations; the usage service never parses profile config. */
const profileSources: readonly ((
  settings: SharedSettings,
  host: HostPort,
  activeWslDistros: () => readonly string[],
) => UsageProfileSource)[] = [
  createClaudeUsageProfileSource,
  createCodexUsageProfileSource,
  createCursorUsageProfileSource,
  (settings) => createDevinUsageProfileSource(settings),
  createGeminiUsageProfileSource,
  (settings, host, activeWslDistros) =>
    createGrokUsageProfileSource(settings, host, { activeWslDistros }),
];

/**
 * One reader per UsageService/SupervisorRuntime lifetime: provider-owned sources
 * may hold in-memory state (e.g. a billed-spend cooldown scoped to one linked
 * cookie/team) that must survive re-reading settings.
 */
export function createUsageProfileSourceReader(
  hostFacts?: UsageProfileHostFacts,
): (settings: SharedSettings, host: HostPort) => readonly UsageProfileSource[] {
  const activeWslDistros = hostFacts?.activeWslDistros ?? (() => []);
  const muse = createMuseUsageProfileSource({ activeWslDistros });
  return (settings, host) => [
    ...profileSources.map((read) => read(settings, host, activeWslDistros)),
    muse,
  ];
}
