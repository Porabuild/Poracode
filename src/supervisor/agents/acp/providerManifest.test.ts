import { describe, expect, it } from "vitest";
import type { AgentInstanceConfig } from "@/shared/contracts";
import { createAcpGenericAdapter } from "../acp-generic";
import { DEEPSEEK_ACP_ARGS } from "../deepseek/argv";
import { FACTORY_ACP_ARGS } from "../factory/detection";
import { FACTORY_ACP_PROMPT_STEERING } from "../factory/promptSteering";
import { FX_ACP_PROMPT_STEERING } from "../fx/acp";
import { createAgentRegistry } from "../registry";
import {
  CLASS1_ACP_PROVIDER_MANIFESTS,
  acpProviderManifestSchema,
  acpProviderManifestsSchema,
  exportAcpProviderManifestsJson,
} from "./providerManifest";

const CLASS1_BUILT_IN_IDS = [
  "qwen",
  "qoder",
  "factory",
  "fx",
  "copilot",
  "deepseek",
  "commandcode",
  "gemini",
  "kimi",
] as const;

const ALL_CLASS1_IDS = [...CLASS1_BUILT_IN_IDS, "acp-generic"];
const MANIFEST_KEYS = [
  "id",
  "displayName",
  "binary",
  "acpArgs",
  "supportsMcp",
  "supportsSteering",
  "supportsSessionResume",
  "hookSupported",
];

const manifestsById = new Map(
  CLASS1_ACP_PROVIDER_MANIFESTS.map((manifest) => [manifest.id, manifest]),
);

const registry = createAgentRegistry();
const adaptersByKind = new Map(registry.map((adapter) => [adapter.kind, adapter]));

describe("CLASS1_ACP_PROVIDER_MANIFESTS schema", () => {
  it("validates every manifest against the manifest schema", () => {
    for (const manifest of CLASS1_ACP_PROVIDER_MANIFESTS) {
      expect(acpProviderManifestSchema.parse(manifest)).toEqual(manifest);
    }
    expect(acpProviderManifestsSchema.parse(CLASS1_ACP_PROVIDER_MANIFESTS)).toHaveLength(10);
  });

  it("covers exactly the 10 class 1 ACP providers with unique ids", () => {
    const ids = CLASS1_ACP_PROVIDER_MANIFESTS.map((manifest) => manifest.id);
    expect(ids).toEqual(ALL_CLASS1_IDS);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("serializes only the Rust AcpProviderManifest fields", () => {
    for (const manifest of CLASS1_ACP_PROVIDER_MANIFESTS) {
      expect(Object.keys(manifest).sort()).toEqual([...MANIFEST_KEYS].sort());
    }
    expect(() =>
      acpProviderManifestSchema.parse({
        ...CLASS1_ACP_PROVIDER_MANIFESTS[0],
        providerSpecificExtra: true,
      }),
    ).toThrow(/Unrecognized key/u);
  });
});

describe("CLASS1_ACP_PROVIDER_MANIFESTS live adapter parity", () => {
  it.each(CLASS1_BUILT_IN_IDS)("matches the registered %s adapter metadata", (id) => {
    const manifest = manifestsById.get(id);
    const adapter = adaptersByKind.get(id);
    expect(manifest).toBeDefined();
    expect(adapter).toBeDefined();
    if (!manifest || !adapter) return;

    expect(manifest.id).toBe(adapter.kind);
    expect(manifest.displayName).toBe(adapter.label);
    expect(manifest.binary).toBe(adapter.binary);
    expect(manifest.supportsSessionResume).toBe(adapter.capabilities.supportsResume);
    expect(manifest.hookSupported).toBe(adapter.pluginId !== undefined);
  });

  it.each(CLASS1_BUILT_IN_IDS)("matches the %s adapter MCP support", (id) => {
    const manifest = manifestsById.get(id);
    const adapter = adaptersByKind.get(id);
    if (!manifest || !adapter) throw new Error(`missing manifest or adapter for ${id}`);

    const scope = adapter.capabilities.mcpScope;
    const advertisesLaunchScope = scope?.gui === "launch" || scope?.terminal === "launch";
    const hasNativeMcpConfig = adapter.nativeMcpConfig !== undefined;
    // Droid answers initialize without mcpCapabilities but session/new accepts
    // HTTP MCP servers (assumedMcpCapabilities in factory/index.ts), so its MCP
    // support lives in the structured launch path, not the capability block.
    const providerQualifiedOverride = id === "factory";

    expect(manifest.supportsMcp).toBe(
      advertisesLaunchScope || hasNativeMcpConfig || providerQualifiedOverride,
    );
  });

  it.each(CLASS1_BUILT_IN_IDS)("matches the %s adapter steering support", (id) => {
    const manifest = manifestsById.get(id);
    if (!manifest) throw new Error(`missing manifest for ${id}`);
    // Only Factory Droid and fx register provider-qualified native steering.
    expect(manifest.supportsSteering).toBe(id === "factory" || id === "fx");
  });

  it("keeps steering manifests aligned with the live steering implementations", () => {
    expect(FACTORY_ACP_PROMPT_STEERING.requestMeta).toEqual({ factory: { delivery: "steer" } });
    expect(FX_ACP_PROMPT_STEERING.requestMeta).toEqual({ fx: { steer: true } });
    expect(manifestsById.get("factory")?.supportsSteering).toBe(true);
    expect(manifestsById.get("fx")?.supportsSteering).toBe(true);
  });

  it("keeps ACP args aligned with exported live command-builder constants", () => {
    expect(manifestsById.get("factory")?.acpArgs).toEqual([...FACTORY_ACP_ARGS]);
    expect(manifestsById.get("deepseek")?.acpArgs).toEqual([...DEEPSEEK_ACP_ARGS]);
  });

  it("locks the remaining provider ACP invocation snapshots", () => {
    expect(
      Object.fromEntries(
        CLASS1_ACP_PROVIDER_MANIFESTS.map((manifest) => [manifest.id, manifest.acpArgs]),
      ),
    ).toEqual({
      qwen: ["--acp"],
      qoder: ["--acp"],
      factory: ["exec", "--output-format", "acp"],
      fx: ["acp"],
      copilot: ["--acp", "--stdio"],
      deepseek: ["acp"],
      commandcode: ["acp"],
      gemini: ["--acp", "--skip-trust"],
      kimi: ["acp"],
      "acp-generic": [],
    });
  });

  it("matches the runtime-extensible generic ACP driver", () => {
    const manifest = manifestsById.get("acp-generic");
    expect(manifest).toBeDefined();
    if (!manifest) return;

    const instance: AgentInstanceConfig = {
      id: "parity-generic",
      driver: "acp-generic",
      displayName: "Parity Generic ACP",
      config: { binary: "parity-acp", args: ["--acp"], cwd: "project", authMode: "none" },
    };
    const adapter = createAcpGenericAdapter(instance);

    expect(adapter.kind).toBe("acp-generic:parity-generic");
    expect(registry.some((candidate) => candidate.kind === "acp-generic")).toBe(false);
    expect(manifest.displayName.length).toBeGreaterThan(0);
    // The generic driver has no fixed executable or subcommand; each instance
    // supplies both, so the manifest carries the empty-string sentinel.
    expect(manifest.binary).toBe("");
    expect(manifest.acpArgs).toEqual([]);
    expect(adapter.binary).toBe("parity-acp");
    expect(manifest.supportsMcp).toBe(true);
    expect(manifest.supportsSteering).toBe(false);
    expect(manifest.supportsSessionResume).toBe(adapter.capabilities.supportsResume);
    expect(manifest.hookSupported).toBe(adapter.pluginId !== undefined);
  });
});

describe("exportAcpProviderManifestsJson", () => {
  it("round-trips the validated manifests for the Rust supervisor", () => {
    const parsed: unknown = JSON.parse(exportAcpProviderManifestsJson());
    const manifests = acpProviderManifestsSchema.parse(parsed);

    expect(manifests).toEqual(CLASS1_ACP_PROVIDER_MANIFESTS);
    expect(manifests.map((manifest) => manifest.id)).toEqual(ALL_CLASS1_IDS);
    for (const manifest of manifests) {
      expect(Object.keys(manifest).sort()).toEqual([...MANIFEST_KEYS].sort());
    }
  });
});
