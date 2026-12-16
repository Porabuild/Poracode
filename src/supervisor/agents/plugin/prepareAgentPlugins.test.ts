import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  discoverAgentPluginSources,
  stageAgentPlugins,
} from "../../../../scripts/prepare-agent-plugins.mjs";

const EXPECTED_PLUGIN_KINDS = [
  "claude",
  "codex",
  "commandcode",
  "copilot",
  "gemini",
  "grok",
  "qoder",
] as const;

const repoRoot = resolve(import.meta.dirname, "../../../..");
const agentsDir = join(repoRoot, "src", "supervisor", "agents");
const tempDirs: string[] = [];

function sourcePluginKinds(): string[] {
  return readdirSync(agentsDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && existsSync(join(agentsDir, entry.name, "plugin", "plugin.json")),
    )
    .map((entry) => entry.name)
    .sort();
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("agent plugin asset discovery", () => {
  it("discovers every provider plugin source exactly once", () => {
    const sources = discoverAgentPluginSources(agentsDir);
    const kinds = sources.map((source) => source.kind);

    expect(sourcePluginKinds()).toEqual(EXPECTED_PLUGIN_KINDS);
    expect(kinds).toEqual(EXPECTED_PLUGIN_KINDS);
    expect(new Set(kinds).size).toBe(kinds.length);
  });

  it("selects the declarative spec for every forwarder plugin", () => {
    const sources = discoverAgentPluginSources(agentsDir);

    for (const source of sources) {
      expect(source.assets).toEqual(["plugin.json", "hook-spec.json"]);
    }
  });

  it("keeps each hook-spec plugin version in sync with plugin.json", () => {
    for (const kind of EXPECTED_PLUGIN_KINDS) {
      const pluginDir = join(agentsDir, kind, "plugin");
      const manifest = JSON.parse(readFileSync(join(pluginDir, "plugin.json"), "utf8")) as {
        version: string;
      };
      const spec = JSON.parse(readFileSync(join(pluginDir, "hook-spec.json"), "utf8")) as {
        agentKind: string;
        pluginVersion: string;
      };
      expect(spec.agentKind).toBe(kind);
      expect(spec.pluginVersion).toBe(manifest.version);
    }
  });

  it("rejects provider plugins without a supported runtime asset", () => {
    const sourceAgentsDir = mkdtempSync(join(tmpdir(), "poracode-agent-sources-"));
    tempDirs.push(sourceAgentsDir);
    const pluginDir = join(sourceAgentsDir, "example", "plugin");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, "plugin.json"), "{}\n");

    expect(() => discoverAgentPluginSources(sourceAgentsDir)).toThrow(
      "example must provide hook-spec.json",
    );

    writeFileSync(join(pluginDir, "poracode-status.mjs"), "export {};\n");
    expect(() => discoverAgentPluginSources(sourceAgentsDir)).toThrow(
      "example must provide hook-spec.json",
    );
  });

  it("stages byte-identical provider assets without a script runtime", () => {
    const destinationBase = mkdtempSync(join(tmpdir(), "poracode-agent-plugins-"));
    tempDirs.push(destinationBase);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      stageAgentPlugins({ sourceAgentsDir: agentsDir, destinationBase });
    } finally {
      logSpy.mockRestore();
    }

    for (const source of discoverAgentPluginSources(agentsDir)) {
      for (const asset of source.assets) {
        expect(readFileSync(join(destinationBase, source.kind, asset))).toEqual(
          readFileSync(join(source.srcDir, asset)),
        );
      }
    }

    expect(existsSync(join(destinationBase, "_runtime"))).toBe(false);
    expect(existsSync(join(destinationBase, "codex", "forward.mjs"))).toBe(false);
  });
});
