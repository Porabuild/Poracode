import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildAgentRegistry, createAgentRegistry } from "./registry";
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
  "cursor",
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
    cursor: "never",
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
  codex: "on-request",
  gemini: "never",
  qwen: "auto",
  qoder: "bypassPermissions",
  grok: "bypassPermissions",
  kimi: "auto",
  muse: "yolo",
  antigravity: "yolo",
  commandcode: "yolo",
  cursor: "never",
  opencode: "yolo",
  pi: "never",
  factory: "auto-high",
  devin: "smart",
  deepseek: "auto-review",
  fx: "auto",
};

function detectionProviderKinds(): string[] {
  return readdirSync(import.meta.dirname, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && existsSync(join(import.meta.dirname, entry.name, "detection.ts")),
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

  it("covers every provider directory with a detection spec", () => {
    expect([...kinds].sort()).toEqual(detectionProviderKinds());
  });

  it("registers every kind exactly once", () => {
    expect(new Set(kinds).size).toBe(kinds.length);
  });

  it.each(adapters.map((adapter) => [adapter.kind, adapter] as const))(
    "uses an automatic or bypass permission default for %s",
    (kind, adapter) => {
      expect(adapter.capabilities.defaultApprovalPolicy).toBe(
        EXPECTED_DEFAULT_APPROVAL_POLICY[kind as keyof typeof EXPECTED_DEFAULT_APPROVAL_POLICY],
      );
    },
  );

  it("defaults Codex to the Auto-review UI preset", () => {
    const codex = adapters.find((adapter) => adapter.kind === "codex");
    expect(codex?.capabilities.defaultApprovalsReviewer).toBe("auto_review");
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
      expect(buildUnrestrictedChildConfig({ model: "test" }, adapter.capabilities)).toMatchObject({
        model: "test",
        approvalPolicy,
        ...(kind === "codex" ? { sandboxMode: "danger-full-access" } : {}),
      });
    },
  );
});

describe("profile agent registry", () => {
  it("registers Cursor profiles with their own adapter kinds", () => {
    const adapters = buildAgentRegistry([
      {
        id: "work",
        driver: "cursor",
        displayName: "Work",
        environment: { CURSOR_API_KEY: { value: "profile-key", sensitive: true } },
      },
    ]);

    expect(adapters.find((adapter) => adapter.kind === "cursor:work")).toMatchObject({
      label: "Cursor Work",
    });
    expect(
      adapters.find((adapter) => adapter.kind === "cursor:work")?.baseSpawnEnv,
    ).toBeUndefined();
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
