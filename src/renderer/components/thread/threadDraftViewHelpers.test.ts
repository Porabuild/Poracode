// @vitest-environment node

import { describe, expect, it } from "vitest";
import preferenceFixtures from "../../../../protocol/remote/v3/fixtures/client-composer-preferences.json";
import { projectDraftConfigSchema, providerDraftConfigSchema } from "@/shared/contracts/config";
import type { AgentCapability, AgentStatus } from "@/shared/contracts";
import {
  launchSelectionFields,
  resolveApprovalPolicyValue,
  resolveFastValue,
  resolveProviderDraftConfig,
  resolveSandboxModeValue,
  resolveSavedProviderDraftConfig,
  resolveThinkingValue,
} from "./threadDraftViewHelpers";

const capabilities = {
  models: [
    { id: "fast-capable", label: "Fast Capable" },
    { id: "plain", label: "Plain" },
  ],
  efforts: ["low", "high"],
  modelEfforts: { "fast-capable": ["low", "high"], plain: ["high"] },
  fastModels: ["fast-capable"],
  thinkingModels: [],
  modes: ["agent"],
  approvalPolicies: [],
  sandboxModes: [],
  supportsResume: true,
  supportsDirectInput: true,
  liveInputMode: "direct",
  presentationMode: "gui",
  settingDefs: [],
} as unknown as AgentCapability;

const familyCaps = {
  ...capabilities,
  models: [
    ...capabilities.models,
    { id: "fusion-a-b", label: "Fusion A B" },
    { id: "fusion-a-b-fast", label: "Fusion A B Fast" },
  ],
  modelFamilies: [
    {
      model: "fusion-a-b",
      label: "Fusion",
      selectors: [
        {
          id: "lead",
          labelKey: "modelSelection.lead",
          options: [{ id: "a", label: "A" }],
        },
        {
          id: "sidekick",
          labelKey: "modelSelection.sidekick",
          options: [{ id: "b", label: "B" }],
        },
      ],
      bindings: { effort: "model", fast: "model" },
      members: [
        {
          model: "fusion-a-b",
          selections: { lead: "a", sidekick: "b" },
          effort: "low",
          fast: false,
        },
        {
          model: "fusion-a-b-fast",
          selections: { lead: "a", sidekick: "b" },
          effort: "low",
          fast: true,
        },
      ],
    },
  ],
} as unknown as AgentCapability;

function agentWith(overrides?: Partial<AgentCapability>): AgentStatus {
  return {
    kind: "test",
    label: "Test",
    installed: true,
    authState: "authenticated",
    capabilities: { ...capabilities, ...overrides },
  } as unknown as AgentStatus;
}

const binding = {
  version: 1 as const,
  kind: "family-member" as const,
  owner: { agentKind: "codex", presentationMode: "terminal" as const },
  model: "fusion-a-b",
  inertValues: { effort: "", fast: false },
};

const fastCapableDraft = {
  model: "fast-capable",
  effort: "low",
  fast: true,
  mode: "agent",
  approvalPolicy: "",
  sandboxMode: "",
};

const permissionTupleDraft = {
  model: "plain",
  effort: "high",
  mode: "agent",
  approvalPolicy: "never",
  approvalsReviewer: "auto_review",
  sandboxMode: "danger-full-access",
};

describe("shared native/client preference restoration fixtures", () => {
  it.each(preferenceFixtures.cases)("$id", (entry) => {
    const project = "project" in entry ? projectDraftConfigSchema.parse(entry.project) : undefined;
    const provider =
      "provider" in entry ? providerDraftConfigSchema.parse(entry.provider) : undefined;
    const result = resolveSavedProviderDraftConfig(
      "fixture",
      project,
      provider ? { fixture: provider } : {},
      { fixture: entry.preferences },
      { ...capabilities, ...preferenceFixtures.capabilities } as unknown as AgentCapability,
    );
    expect(result).toStrictEqual(entry.expected);
  });
});

describe("resolveProviderDraftConfig", () => {
  describe("fast mode", () => {
    it("turns Fast on for a supported model when nothing was saved", () => {
      expect(resolveProviderDraftConfig(agentWith(), { model: "fast-capable" })).toStrictEqual(
        fastCapableDraft,
      );
    });

    it("keeps Fast off when the saved draft explicitly disabled it", () => {
      expect(
        resolveProviderDraftConfig(agentWith(), { model: "fast-capable", fast: false }),
      ).toStrictEqual({
        model: "fast-capable",
        effort: "low",
        fast: false,
        mode: "agent",
        approvalPolicy: "",
        sandboxMode: "",
      });
    });

    it("leaves Fast off for a model that does not support it", () => {
      expect(resolveProviderDraftConfig(agentWith(), { model: "plain" })).toStrictEqual({
        model: "plain",
        effort: "high",
        mode: "agent",
        approvalPolicy: "",
        sandboxMode: "",
      });
    });

    it("leaves Fast off when the account cannot use it", () => {
      const gated = agentWith({
        fastDisabledReason: "Fast requests are disabled for this account.",
      });
      expect(resolveProviderDraftConfig(gated, { model: "fast-capable" })).toStrictEqual({
        model: "fast-capable",
        effort: "low",
        mode: "agent",
        approvalPolicy: "",
        sandboxMode: "",
      });
    });

    it("clears a saved Fast=true when the selected family member cannot carry it", () => {
      // A config-bound family: Fast is an independent carrier, so a member the
      // declared fastModels list does not name (for example a Fable 5.1 pair
      // with no Fast sibling) must never keep a stale true.
      const configBound = {
        ...capabilities,
        models: [...capabilities.models, { id: "fusion-a-b", label: "Fusion A B" }],
        fastModels: [] as string[],
        modelFamilies: [
          {
            model: "fusion-a-b",
            label: "Fusion",
            selectors: [
              { id: "lead", labelKey: "modelSelection.lead", options: [{ id: "a", label: "A" }] },
              {
                id: "sidekick",
                labelKey: "modelSelection.sidekick",
                options: [{ id: "b", label: "B" }],
              },
            ],
            bindings: { effort: "config", fast: "config" },
            members: [{ model: "fusion-a-b", selections: { lead: "a", sidekick: "b" } }],
          },
        ],
      } as unknown as AgentCapability;
      expect(
        resolveProviderDraftConfig(agentWith({ ...configBound }), {
          model: "fusion-a-b",
          fast: true,
        }),
      ).toStrictEqual({
        model: "fusion-a-b",
        effort: "low",
        fast: false,
        mode: "agent",
        approvalPolicy: "",
        sandboxMode: "",
      });
    });

    it("normalizes Cursor profile bracket models before resolving draft controls", () => {
      expect(
        resolveProviderDraftConfig(
          {
            ...agentWith(),
            kind: "cursor:work",
            label: "Cursor Work",
            capabilities: {
              ...capabilities,
              models: [{ id: "gpt-5.1-codex-max", label: "Codex 5.1 Max" }],
              modelEfforts: { "gpt-5.1-codex-max": ["high"] },
              fastModels: ["gpt-5.1-codex-max"],
              thinkingModels: ["gpt-5.1-codex-max"],
            },
          },
          { model: "gpt-5.1-codex-high-thinking-fast" },
        ),
      ).toStrictEqual({
        model: "gpt-5.1-codex-max",
        effort: "high",
        fast: true,
        thinking: true,
        mode: "agent",
        approvalPolicy: "",
        sandboxMode: "",
      });
    });

    it("lifts context size from a Cursor ACP bracket model id", () => {
      expect(
        resolveProviderDraftConfig(
          {
            ...agentWith(),
            kind: "cursor",
            label: "Cursor",
            capabilities: {
              ...capabilities,
              models: [{ id: "gpt-5.5", label: "GPT-5.5" }],
              modelEfforts: { "gpt-5.5": ["medium", "high"] },
              contextSizes: [
                { id: "272k", label: "272K" },
                { id: "1m", label: "1M" },
              ],
              modelContextSizes: { "gpt-5.5": ["272k", "1m"] },
            },
          },
          { model: "gpt-5.5[context=1m,reasoning=medium]" },
        ),
      ).toStrictEqual({
        model: "gpt-5.5",
        effort: "medium",
        contextSize: "1m",
        mode: "agent",
        approvalPolicy: "",
        sandboxMode: "",
      });
    });
  });

  describe("thinking mode", () => {
    const thinkingAgent = () => agentWith({ thinkingModels: ["plain"] });

    it("turns Thinking on for a supported model when nothing was saved", () => {
      expect(resolveProviderDraftConfig(thinkingAgent(), { model: "plain" })).toStrictEqual({
        model: "plain",
        effort: "high",
        thinking: true,
        mode: "agent",
        approvalPolicy: "",
        sandboxMode: "",
      });
    });

    it("keeps Thinking off when the saved draft explicitly disabled it", () => {
      expect(
        resolveProviderDraftConfig(thinkingAgent(), { model: "plain", thinking: false }),
      ).toStrictEqual({
        model: "plain",
        effort: "high",
        thinking: false,
        mode: "agent",
        approvalPolicy: "",
        sandboxMode: "",
      });
    });

    it("leaves Thinking absent for a model that does not support it", () => {
      expect(resolveProviderDraftConfig(thinkingAgent(), { model: "fast-capable" })).toStrictEqual(
        fastCapableDraft,
      );
    });
  });

  it("keeps a saved permission tuple while capability lists are pending", () => {
    const pending = agentWith({
      defaultApprovalPolicy: "on-request",
      defaultApprovalsReviewer: "auto_review",
      defaultSandboxMode: "workspace-write",
      bypassPermissions: { approvalPolicy: "never", sandboxMode: "danger-full-access" },
    });
    const saved = {
      model: "plain",
      approvalPolicy: "never",
      approvalsReviewer: "auto_review",
      sandboxMode: "danger-full-access",
    };

    expect(resolveProviderDraftConfig(pending, saved)).toStrictEqual(permissionTupleDraft);
  });

  it("keeps a saved permission tuple when capability lists arrive", () => {
    const ready = agentWith({
      defaultApprovalPolicy: "on-request",
      defaultApprovalsReviewer: "auto_review",
      defaultSandboxMode: "workspace-write",
      bypassPermissions: { approvalPolicy: "never", sandboxMode: "danger-full-access" },
      approvalPolicies: [
        { id: "on-request", label: "On Request" },
        { id: "never", label: "Full Access" },
      ],
      sandboxModes: [
        { id: "workspace-write", label: "Workspace Write" },
        { id: "danger-full-access", label: "Full Access" },
      ],
    });

    expect(
      resolveProviderDraftConfig(ready, {
        model: "plain",
        effort: "high",
        mode: "agent",
        approvalPolicy: "never",
        approvalsReviewer: "auto_review",
        sandboxMode: "danger-full-access",
      }),
    ).toStrictEqual(permissionTupleDraft);
  });

  it("restores a family member's empty context and recorded binding verbatim", () => {
    expect(
      resolveProviderDraftConfig(agentWith(familyCaps), {
        model: "fusion-a-b",
        effort: "",
        fast: false,
        contextSize: "",
        selectionBinding: binding,
      }),
    ).toStrictEqual({
      model: "fusion-a-b",
      effort: "",
      contextSize: "",
      fast: false,
      mode: "agent",
      approvalPolicy: "",
      sandboxMode: "",
      selectionBinding: binding,
    });
  });
});

describe("resolveFastValue", () => {
  // AI helpers resolve `fast` through this helper, so its default stays opt-in
  // and background work never spends fast requests on its own.
  it("stays off without an explicit preference", () => {
    expect(resolveFastValue(agentWith(), "fast-capable")).toBe(false);
  });

  it("honours an explicit preference for a supported model", () => {
    expect(resolveFastValue(agentWith(), "fast-capable", true)).toBe(true);
  });

  it("refuses an explicit preference for an unsupported model", () => {
    expect(resolveFastValue(agentWith(), "plain", true)).toBe(false);
  });
});

describe("resolveThinkingValue", () => {
  it("stays off without an explicit preference outside composer default resolution", () => {
    expect(resolveThinkingValue(agentWith({ thinkingModels: ["plain"] }), "plain")).toBe(false);
  });
});

describe("resolveSavedProviderDraftConfig", () => {
  it("fills an omitted context window and model controls from app-wide preferences", () => {
    expect(
      resolveSavedProviderDraftConfig(
        "codex",
        { agentKind: "codex", model: "gpt-5.6-sol", effort: "high" },
        {
          codex: {
            model: "gpt-5.6-sol",
            contextSize: "400k",
            effort: "medium",
            fast: false,
          },
        },
      ),
    ).toStrictEqual({
      agentKind: "codex",
      model: "gpt-5.6-sol",
      contextSize: "400k",
      effort: "medium",
      fast: false,
    });
  });

  it("uses global model preferences instead of a different project's effort and Fast", () => {
    expect(
      resolveSavedProviderDraftConfig(
        "codex",
        {
          agentKind: "codex",
          model: "gpt-5.6-luna",
          effort: "low",
          fast: false,
        },
        { codex: { model: "gpt-5.6-sol", effort: "high", fast: false } },
        {
          codex: {
            "gpt-5.6-luna": { effort: "max", fast: true },
            "gpt-5.6-sol": { effort: "high", fast: false },
          },
        },
      ),
    ).toStrictEqual({
      agentKind: "codex",
      model: "gpt-5.6-luna",
      effort: "max",
      fast: true,
    });
  });

  it("keeps an explicit last-draft context size over the provider preset", () => {
    expect(
      resolveSavedProviderDraftConfig(
        "codex",
        { agentKind: "codex", model: "gpt-5.6-sol", contextSize: "1m" },
        { codex: { model: "gpt-5.6-sol", contextSize: "400k" } },
      ),
    ).toStrictEqual({
      agentKind: "codex",
      model: "gpt-5.6-sol",
      contextSize: "1m",
    });
  });

  it("keeps a saved family member's own carriers instead of the preference overlay", () => {
    // A Terminal-side draft saved a family member with inert seeds. The same
    // UID carries an app-wide GUI preference (high + Fast) — replaying it onto
    // the encoded axes would turn the valid draft into a rejected state.
    // The provider preset still fills a missing context window.
    expect(
      resolveSavedProviderDraftConfig(
        "codex",
        { agentKind: "codex", model: "fusion-a-b", effort: "", fast: false },
        { codex: { model: "fusion-a-b", contextSize: "400k" } },
        { codex: { "fusion-a-b": { effort: "high", fast: true } } },
        familyCaps,
      ),
    ).toStrictEqual({
      agentKind: "codex",
      model: "fusion-a-b",
      contextSize: "400k",
      effort: "",
      fast: false,
    });
  });

  it("keeps a saved family member's own carriers on the provider-config branch", () => {
    // Same rule for the provider-config branch: the saved pair plus its
    // independent carriers stays exactly as saved.
    expect(
      resolveSavedProviderDraftConfig(
        "codex",
        undefined,
        { codex: { model: "fusion-a-b", effort: "", fast: false } },
        { codex: { "fusion-a-b": { effort: "high", fast: true } } },
        familyCaps,
      ),
    ).toStrictEqual({
      model: "fusion-a-b",
      effort: "",
      fast: false,
    });
  });

  it("keeps the app-wide preference overlay when surface capabilities are absent", () => {
    // Without the surface capabilities the historical preference overlay is
    // unchanged.
    expect(
      resolveSavedProviderDraftConfig(
        "codex",
        { agentKind: "codex", model: "fusion-a-b", effort: "", fast: false },
        {},
        { codex: { "fusion-a-b": { effort: "high", fast: true } } },
      ),
    ).toStrictEqual({
      agentKind: "codex",
      model: "fusion-a-b",
      effort: "high",
      fast: true,
    });
  });

  it("keeps a saved family member's own empty context instead of the provider preset", () => {
    expect(
      resolveSavedProviderDraftConfig(
        "codex",
        {
          agentKind: "codex",
          model: "fusion-a-b",
          effort: "",
          fast: false,
          contextSize: "",
        },
        { codex: { model: "fusion-a-b", contextSize: "400k" } },
        {},
        familyCaps,
      ),
    ).toStrictEqual({
      agentKind: "codex",
      model: "fusion-a-b",
      contextSize: "",
      effort: "",
      fast: false,
    });
  });

  it("normalizes Plan mode in a plain project draft", () => {
    const draft = {
      agentKind: "test",
      model: "plain",
      mode: "plan" as const,
      contextSize: "1m",
      approvalPolicy: "never",
    };
    expect(resolveSavedProviderDraftConfig("test", draft, {}, {}, capabilities)).toStrictEqual({
      agentKind: "test",
      model: "plain",
      mode: "agent",
      contextSize: "1m",
      approvalPolicy: "never",
    });
    expect(draft.mode).toBe("plan");
  });

  it("normalizes Plan mode in a family member's project draft", () => {
    const draft = {
      agentKind: "test",
      model: "fusion-a-b",
      mode: "plan" as const,
      contextSize: "1m",
      approvalPolicy: "never",
    };
    expect(resolveSavedProviderDraftConfig("test", draft, {}, {}, familyCaps)).toStrictEqual({
      agentKind: "test",
      model: "fusion-a-b",
      mode: "agent",
      contextSize: "1m",
      approvalPolicy: "never",
    });
    expect(draft.mode).toBe("plan");
  });

  it("normalizes Plan mode in a plain provider config", () => {
    const saved = {
      model: "plain",
      mode: "plan" as const,
      contextSize: "1m",
      approvalPolicy: "never",
    };
    expect(
      resolveSavedProviderDraftConfig("test", undefined, { test: saved }, {}, capabilities),
    ).toStrictEqual({
      model: "plain",
      mode: "agent",
      contextSize: "1m",
      approvalPolicy: "never",
    });
    expect(saved.mode).toBe("plan");
  });

  it("normalizes Plan mode in a family member's provider config", () => {
    const saved = {
      model: "fusion-a-b",
      mode: "plan" as const,
      contextSize: "1m",
      approvalPolicy: "never",
    };
    expect(
      resolveSavedProviderDraftConfig("test", undefined, { test: saved }, {}, familyCaps),
    ).toStrictEqual({
      model: "fusion-a-b",
      mode: "agent",
      contextSize: "1m",
      approvalPolicy: "never",
    });
    expect(saved.mode).toBe("plan");
  });
});

describe("resolveApprovalPolicyValue", () => {
  const guiPolicies = [
    { id: "default", label: "Default" },
    { id: "auto_edit", label: "Auto Edit" },
    { id: "never", label: "YOLO" },
  ];

  it("keeps a saved policy the surface still advertises", () => {
    const agent = agentWith({ approvalPolicies: guiPolicies, defaultApprovalPolicy: "never" });
    expect(resolveApprovalPolicyValue(agent, "auto_edit")).toBe("auto_edit");
  });

  it("preserves an explicit read-only selection the populated catalog stops advertising", () => {
    const agent = agentWith({ approvalPolicies: guiPolicies, defaultApprovalPolicy: "never" });
    expect(resolveApprovalPolicyValue(agent, "read-only")).toBe("read-only");
  });

  it("preserves an explicit read-only selection with an empty catalog", () => {
    expect(resolveApprovalPolicyValue(agentWith({ approvalPolicies: [] }), "read-only")).toBe(
      "read-only",
    );
  });

  it("falls back to the declared default for a foreign-runtime policy", () => {
    // Antigravity's `agy` CLI names full bypass `yolo`; its Chat runtime calls
    // the same posture `never`. Carrying `yolo` through left the composer with
    // nothing selected.
    const agent = agentWith({ approvalPolicies: guiPolicies, defaultApprovalPolicy: "never" });
    expect(resolveApprovalPolicyValue(agent, "yolo")).toBe("never");
  });

  it("falls back to the declared default for an empty saved policy", () => {
    const agent = agentWith({ approvalPolicies: guiPolicies, defaultApprovalPolicy: "never" });
    expect(resolveApprovalPolicyValue(agent, "")).toBe("never");
  });

  it("falls back to the declared default when nothing was saved", () => {
    const agent = agentWith({ approvalPolicies: guiPolicies, defaultApprovalPolicy: "never" });
    expect(resolveApprovalPolicyValue(agent, undefined)).toBe("never");
  });

  it("falls back to the first policy when the declared default is not advertised either", () => {
    const agent = agentWith({ approvalPolicies: guiPolicies, defaultApprovalPolicy: "yolo" });
    expect(resolveApprovalPolicyValue(agent, "yolo", true)).toBe("default");
  });

  it("falls back to Trusted when restricted modes are hidden and there is no Auto", () => {
    const agent = agentWith({ approvalPolicies: guiPolicies, defaultApprovalPolicy: "yolo" });
    expect(resolveApprovalPolicyValue(agent, "yolo", false)).toBe("never");
  });

  it("falls back to Trusted (then Auto) when restricted modes are hidden", () => {
    const agent = agentWith({
      approvalPolicies: guiPolicies,
      defaultApprovalPolicy: "default",
      autoApproval: { approvalPolicy: "auto_edit" },
    });
    expect(resolveApprovalPolicyValue(agent, undefined, false)).toBe("never");
    const withoutTrusted = agentWith({
      approvalPolicies: guiPolicies.filter((policy) => policy.id !== "never"),
      defaultApprovalPolicy: "default",
      autoApproval: { approvalPolicy: "auto_edit" },
    });
    expect(resolveApprovalPolicyValue(withoutTrusted, undefined, false)).toBe("auto_edit");
  });

  it("does not preserve an undeclared policy when there is no catalog", () => {
    expect(resolveApprovalPolicyValue(agentWith(), "yolo")).toBe("");
  });

  it("preserves the provider-declared default while the catalog is empty", () => {
    const agent = agentWith({
      defaultApprovalPolicy: "on-request",
      bypassPermissions: { approvalPolicy: "never" },
    });
    expect(resolveApprovalPolicyValue(agent, "on-request")).toBe("on-request");
  });

  it("preserves the provider-declared bypass while the catalog is empty", () => {
    const agent = agentWith({
      defaultApprovalPolicy: "on-request",
      bypassPermissions: { approvalPolicy: "never" },
    });
    expect(resolveApprovalPolicyValue(agent, "never")).toBe("never");
  });

  it("returns empty for an undeclared policy while the catalog is empty", () => {
    const agent = agentWith({
      defaultApprovalPolicy: "on-request",
      bypassPermissions: { approvalPolicy: "never" },
    });
    expect(resolveApprovalPolicyValue(agent, "other")).toBe("");
  });

  it("does not retain a declared bypass excluded by a populated catalog", () => {
    const agent = agentWith({
      defaultApprovalPolicy: "on-request",
      approvalPolicies: [{ id: "on-request", label: "On Request" }],
      sandboxModes: [{ id: "workspace-write", label: "Workspace Write" }],
      bypassPermissions: { approvalPolicy: "never", sandboxMode: "danger-full-access" },
    });
    expect(resolveApprovalPolicyValue(agent, "never")).toBe("on-request");
  });
});

describe("resolveSandboxModeValue", () => {
  it("preserves the provider-declared default while the catalog is empty", () => {
    const agent = agentWith({
      defaultSandboxMode: "workspace-write",
      bypassPermissions: { sandboxMode: "danger-full-access" },
    });
    expect(resolveSandboxModeValue(agent, "workspace-write")).toBe("workspace-write");
  });

  it("preserves the provider-declared bypass while the catalog is empty", () => {
    const agent = agentWith({
      defaultSandboxMode: "workspace-write",
      bypassPermissions: { sandboxMode: "danger-full-access" },
    });
    expect(resolveSandboxModeValue(agent, "danger-full-access")).toBe("danger-full-access");
  });

  it("returns empty for an undeclared mode while the catalog is empty", () => {
    const agent = agentWith({
      defaultSandboxMode: "workspace-write",
      bypassPermissions: { sandboxMode: "danger-full-access" },
    });
    expect(resolveSandboxModeValue(agent, "other")).toBe("");
  });

  it("does not retain a declared sandbox bypass excluded by a populated catalog", () => {
    const agent = agentWith({
      defaultApprovalPolicy: "on-request",
      approvalPolicies: [{ id: "on-request", label: "On Request" }],
      sandboxModes: [{ id: "workspace-write", label: "Workspace Write" }],
      bypassPermissions: { approvalPolicy: "never", sandboxMode: "danger-full-access" },
    });
    expect(resolveSandboxModeValue(agent, "danger-full-access")).toBe("");
  });
});

describe("launchSelectionFields", () => {
  it("launches a family member's exact own carriers and binding", () => {
    expect(
      launchSelectionFields(
        {
          model: "fusion-a-b",
          effort: "",
          contextSize: "",
          fast: false,
          thinking: false,
          selectionBinding: binding,
        },
        familyCaps,
      ),
    ).toStrictEqual({
      model: "fusion-a-b",
      effort: "",
      contextSize: "",
      fast: false,
      thinking: false,
      selectionBinding: binding,
    });
  });

  it("keeps carrier absence as absence for a family member", () => {
    // Absence stays absence.
    expect(launchSelectionFields({ model: "fusion-a-b", fast: false }, familyCaps)).toStrictEqual({
      model: "fusion-a-b",
      fast: false,
    });
  });

  it("keeps the ordinary projection for a model outside a family", () => {
    expect(
      launchSelectionFields(
        {
          model: "plain",
          effort: "",
          contextSize: "",
          fast: false,
          thinking: false,
          selectionBinding: binding,
        },
        familyCaps,
      ),
    ).toStrictEqual({ model: "plain" });
  });

  it("keeps the ordinary projection for a supported model's saved carriers", () => {
    expect(
      launchSelectionFields({ model: "fast-capable", effort: "high", fast: false }, familyCaps),
    ).toStrictEqual({ model: "fast-capable", effort: "high", fast: false });
  });
});
