import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { capabilitiesForPresentation } from "@/shared/agentSelection";
import {
  classifyPermissionConfig,
  resolveDefaultPermissionConfig,
} from "@/shared/agents/permissionModes";
import {
  buildAgentRegistry,
  buildAgentRegistryEntries,
  createAgentRegistry,
  normalizeAgentRuntimeStart,
} from "./registry";
import { probeResultToCapabilityPartial } from "./codex/detection";
import { buildUnrestrictedChildConfig } from "@/supervisor/crossagentMcp/types";

const EXPECTED_BUILT_IN_ORDER = [
  "claude",
  "copilot",
  "codex",
  "gemini",
  "qwen",
  "qoder",
  "grok",
  "kimi",
  "muse",
  "antigravity",
  "commandcode",
  "opencode",
  "pi",
  "factory",
  "devin",
  "deepseek",
  "fx",
] as const;

const EXPECTED_SUBAGENT_APPROVAL_POLICY: Record<(typeof EXPECTED_BUILT_IN_ORDER)[number], string> =
  {
    claude: "bypassPermissions",
    copilot: "never",
    codex: "never",
    gemini: "never",
    qwen: "never",
    qoder: "bypassPermissions",
    grok: "bypassPermissions",
    kimi: "auto",
    muse: "yolo",
    antigravity: "yolo",
    commandcode: "yolo",
    opencode: "yolo",
    pi: "never",
    factory: "auto-high",
    devin: "bypass",
    deepseek: "bypassPermissions",
    fx: "bypassPermissions",
  };

const EXPECTED_DEFAULT_APPROVAL_POLICY: Record<(typeof EXPECTED_BUILT_IN_ORDER)[number], string> = {
  claude: "auto",
  copilot: "never",
  codex: "never",
  gemini: "never",
  qwen: "never",
  qoder: "bypassPermissions",
  grok: "bypassPermissions",
  kimi: "auto",
  muse: "yolo",
  antigravity: "yolo",
  commandcode: "yolo",
  opencode: "yolo",
  pi: "never",
  factory: "auto-high",
  devin: "bypass",
  deepseek: "bypassPermissions",
  fx: "bypassPermissions",
};

function detectionProviderKinds(): string[] {
  return readdirSync(import.meta.dirname, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        entry.name !== "cursor" &&
        ["detection.ts", "sdkDetection.ts"].some((file) =>
          existsSync(join(import.meta.dirname, entry.name, file)),
        ),
    )
    .map((entry) => entry.name)
    .sort();
}

describe("built-in agent registry", () => {
  const adapters = createAgentRegistry();
  const kinds = adapters.map((adapter) => adapter.kind);

  it("preserves the intentional provider order", () => {
    expect(kinds).toEqual(EXPECTED_BUILT_IN_ORDER);
  });

  it("covers every provider directory with CLI or SDK detection", () => {
    expect([...kinds].sort()).toEqual(detectionProviderKinds());
  });

  it("registers every kind exactly once", () => {
    expect(new Set(kinds).size).toBe(kinds.length);
  });

  it.each(adapters.map((adapter) => [adapter.kind, adapter] as const))(
    "uses the expected default permission posture across all surfaces for %s",
    (kind, adapter) => {
      expect(adapter.capabilities.defaultApprovalPolicy).toBe(
        EXPECTED_DEFAULT_APPROVAL_POLICY[kind as keyof typeof EXPECTED_DEFAULT_APPROVAL_POLICY],
      );
      const expectedPosture = kind === "claude" ? "auto" : "trusted";
      const surfaces = adapter.capabilities.presentationModes ?? [
        adapter.capabilities.presentationMode,
      ];
      for (const surface of surfaces) {
        const caps = capabilitiesForPresentation(adapter.capabilities, surface);
        if (caps.approvalPolicies.length === 0) continue;
        expect(
          classifyPermissionConfig(caps, resolveDefaultPermissionConfig(caps)),
          `${kind} on ${surface} should classify as ${expectedPosture}`,
        ).toBe(expectedPosture);
      }
    },
  );

  it("defaults Codex to Trusted and falls back to Auto under enterprise sandbox restrictions", () => {
    const codex = adapters.find((adapter) => adapter.kind === "codex");
    expect(codex?.capabilities.defaultApprovalPolicy).toBe("never");
    expect(codex?.capabilities.defaultSandboxMode).toBe("danger-full-access");
    expect(codex?.capabilities.defaultApprovalsReviewer).toBeUndefined();

    expect(
      probeResultToCapabilityPartial({
        approvalPolicies: [
          { id: "on-request", label: "On Request" },
          { id: "never", label: "Trusted" },
        ],
        sandboxModes: [
          { id: "read-only", label: "Read-only" },
          { id: "workspace-write", label: "Workspace" },
        ],
      }),
    ).toMatchObject({
      defaultApprovalPolicy: "on-request",
      defaultApprovalsReviewer: "auto_review",
      defaultSandboxMode: "workspace-write",
    });
  });

  it.each(adapters.map((adapter) => [adapter.kind, adapter] as const))(
    "exposes nonempty identity metadata for %s",
    (_kind, adapter) => {
      expect(adapter.label.trim().length).toBeGreaterThan(0);
      expect(adapter.binary?.trim().length).toBeGreaterThan(0);
    },
  );

  it.each(adapters.map((adapter) => [adapter.kind, adapter] as const))(
    "declares an unrestricted subagent posture for %s",
    (kind, adapter) => {
      const approvalPolicy =
        EXPECTED_SUBAGENT_APPROVAL_POLICY[kind as keyof typeof EXPECTED_SUBAGENT_APPROVAL_POLICY];
      expect(approvalPolicy).toBeDefined();
      const childConfig = buildUnrestrictedChildConfig({ model: "test" }, adapter.capabilities);
      expect(childConfig).toEqual({
        model: "test",
        approvalPolicy,
        ...(kind === "codex" ? { sandboxMode: "danger-full-access" } : {}),
      });
    },
  );
});

describe("profile agent registry", () => {
  it("registers one Grok provider and one adapter for each enabled canonical or legacy profile", () => {
    const work = { id: "work", driver: "cursor", displayName: "Work" };
    const other = { id: "other", driver: "grok", displayName: "Other" };
    const withKey = { ...work, environment: { CURSOR_API_KEY: { value: "work-key" } } };
    const registry = (instances: Parameters<typeof buildAgentRegistryEntries>[0]) =>
      new Map(buildAgentRegistryEntries(instances).map((entry) => [entry.adapter.kind, entry]));
    const selectedKinds = (entries: ReturnType<typeof registry>) =>
      [...entries.keys()].filter((kind) => /^(?:grok|cursor)(?::|$)/u.test(kind)).sort();
    const both = registry([withKey, other]);
    expect(selectedKinds(both)).toEqual(["grok", "grok:other", "grok:work"]);
    expect(both.get("grok:work")?.adapter.baseSpawnEnv?.CURSOR_API_KEY).toBeUndefined();
    const renamed = registry([{ ...withKey, displayName: "Renamed" }, other]);
    expect(renamed.get("grok:work")?.inputKey).not.toBe(both.get("grok:work")?.inputKey);
    expect(renamed.get("grok:work")?.adapter.label).toContain("Renamed");
    expect(renamed.get("grok:other")?.inputKey).toBe(both.get("grok:other")?.inputKey);
    expect(selectedKinds(registry([work, other]))).toEqual(["grok", "grok:other", "grok:work"]);
    expect(selectedKinds(registry([{ ...work, enabled: false }, other]))).toEqual([
      "grok",
      "grok:other",
    ]);
  });

  it("routes an explicit old SDK start and refuses retired session references", () => {
    const previous = {
      threadId: "old-thread",
      agentKind: "cursor:work",
      projectLocation: { kind: "posix" as const, path: "/fixture" },
      config: { model: "shared-model" },
      prompt: "",
      initialSize: { cols: 80, rows: 24 },
    };
    const sdkRef = { providerSessionId: "sdk:old-id", discoveredAt: "2026-07-27T00:00:00Z" };
    expect(normalizeAgentRuntimeStart({ ...previous, sessionRef: sdkRef })).toMatchObject({
      agentKind: "grok:work",
      config: { model: "shared-model", runtimeVariant: "sdk" },
      presentationMode: "gui",
      sessionRef: sdkRef,
    });
    expect(() =>
      normalizeAgentRuntimeStart({
        ...previous,
        sessionRef: { ...sdkRef, providerSessionId: "retired-id" },
      }),
    ).toThrow("retired Cursor CLI or ACP");
    const genuineRef = { ...sdkRef, providerSessionId: "11111111-2222-4333-8444-555555555555" };
    expect(
      normalizeAgentRuntimeStart({
        ...previous,
        agentKind: "grok:work",
        config: { ...previous.config, runtimeVariant: "sdk" },
        sessionRef: genuineRef,
      }),
    ).toMatchObject({
      agentKind: "grok:work",
      config: { runtimeVariant: "acp" },
      presentationMode: "gui",
      sessionRef: genuineRef,
    });
    expect(() => normalizeAgentRuntimeStart({ ...previous, presentationMode: "terminal" })).toThrow(
      "only supports Chat",
    );
  });

  it("registers Codex profiles with their own adapter kinds", () => {
    const adapters = buildAgentRegistry([
      {
        id: "work",
        driver: "codex",
        displayName: "Work",
        config: { homeDir: "~/.codex-work" },
      },
    ]);

    expect(adapters.find((adapter) => adapter.kind === "codex:work")).toMatchObject({
      label: "Codex Work",
      binary: "codex",
    });
    // The base Codex adapter stays registered alongside the profile.
    expect(adapters.find((adapter) => adapter.kind === "codex")).toBeDefined();
  });

  it("skips a Codex profile whose config is invalid instead of failing the registry", () => {
    const adapters = buildAgentRegistry([
      { id: "broken", driver: "codex", displayName: "Broken", config: {} },
    ]);
    expect(adapters.find((adapter) => adapter.kind === "codex:broken")).toBeUndefined();
    expect(adapters.find((adapter) => adapter.kind === "codex")).toBeDefined();
  });

  it("registers Gemini profiles with their own adapter kinds and skips malformed configs", () => {
    const adapters = buildAgentRegistry([
      {
        id: "work",
        driver: "gemini",
        displayName: "Work",
        config: { homeDir: "~/.poracode/gemini-profiles/work" },
      },
      { id: "broken", driver: "gemini", displayName: "Broken", config: {} },
    ]);

    expect(adapters.find((adapter) => adapter.kind === "gemini:work")).toMatchObject({
      label: "Gemini Work",
      binary: "gemini",
    });
    expect(adapters.find((adapter) => adapter.kind === "gemini:broken")).toBeUndefined();
    expect(adapters.find((adapter) => adapter.kind === "gemini")).toBeDefined();
  });
});

describe("first-class ACP registry aliases", () => {
  it("ignores a stale antigravity-acp instance instead of reviving the retired artifact", () => {
    // The drop migration deletes persisted registrations, but a stale instance
    // can still arrive through settings sync or a hand-edited file. It must
    // never instantiate a generic provider: Chat is the built-in agy acp lane.
    const adapters = buildAgentRegistry([
      {
        id: "antigravity-acp",
        driver: "acp-generic",
        displayName: "Google Antigravity",
        version: "1.0.0",
        config: { binary: "agy_acp_server.par", args: ["--uid="] },
      },
    ]);

    expect(adapters.filter((adapter) => adapter.kind === "antigravity")).toHaveLength(1);
    expect(adapters.some((adapter) => adapter.kind === "acp-generic:antigravity-acp")).toBe(false);
    expect(adapters.find((adapter) => adapter.kind === "antigravity")).not.toMatchObject({
      firstClassAcpRegistryId: "antigravity-acp",
    });
  });

  it.each(["constructor", "toString", "valueOf", "hasOwnProperty"])(
    "keeps generic ACP instance %s on the default factory",
    (id) => {
      const adapters = buildAgentRegistry([
        { id, driver: "acp-generic", config: { binary: "example-agent" } },
      ]);
      expect(adapters.find((adapter) => adapter.kind === `acp-generic:${id}`)).toMatchObject({
        binary: "example-agent",
        capabilities: { presentationModes: ["gui"] },
      });
    },
  );

  it("keeps Chat capability independent of any legacy antigravity-acp instance state", () => {
    // Instance enabled/disabled state drove Chat availability in the adoption
    // architecture. With the artifact retired, detection of the agy CLI alone
    // decides, so even an enabled stale instance changes nothing.
    const adapters = buildAgentRegistry([
      {
        id: "antigravity-acp",
        driver: "acp-generic",
        enabled: false,
        config: { binary: "agy_acp_server.par" },
      },
    ]);

    expect(adapters.some((adapter) => adapter.kind === "acp-generic:antigravity-acp")).toBe(false);
    const baseline = buildAgentRegistry([]);
    expect(adapters.find((adapter) => adapter.kind === "antigravity")?.capabilities).toEqual(
      baseline.find((adapter) => adapter.kind === "antigravity")?.capabilities,
    );
  });
});
