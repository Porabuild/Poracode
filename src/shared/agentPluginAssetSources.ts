import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

export interface AgentPluginSource {
  kind: string;
  assets: readonly string[];
  srcDir: string;
}

/** Shared by staging and build/runtime resource qualification; providers opt in
 * beside their implementation through a plugin manifest, without a vendor list. */
export function discoverAgentPluginSources(sourceAgentsDir: string): AgentPluginSource[] {
  return readdirSync(sourceAgentsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ kind: entry.name, srcDir: join(sourceAgentsDir, entry.name, "plugin") }))
    .filter(({ srcDir }) => existsSync(join(srcDir, "plugin.json")))
    .map(({ kind, srcDir }) => {
      if (!existsSync(join(srcDir, "hook-spec.json")))
        throw new Error(
          "[prepare-agent-plugins] " + kind + " must provide hook-spec.json in " + srcDir,
        );
      return { kind, assets: ["plugin.json", "hook-spec.json"], srcDir };
    })
    .sort((a, b) => a.kind.localeCompare(b.kind));
}
