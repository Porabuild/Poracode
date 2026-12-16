// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { AgentCapability, AgentStatus } from "@/shared/contracts";
import { getComposerControls, getConfigNormalizer } from "../providerComposer";

const claudeCapabilities: AgentCapability = {
  models: [
    { id: "claude-fable-5-1", label: "Fable 5.1" },
    { id: "claude-fable-5", label: "Fable 5" },
    { id: "claude-opus-5", label: "Opus 5" },
    { id: "claude-opus-4-8", label: "Opus 4.8" },
    { id: "claude-opus-4-7", label: "Opus 4.7" },
    { id: "claude-opus-4-6", label: "Opus 4.6" },
    { id: "claude-sonnet-5", label: "Sonnet 5" },
    { id: "haiku", label: "Haiku" },
  ],
  efforts: ["low", "medium", "high", "xHigh", "max"],
  defaultEffort: "medium",
  modelEfforts: {
    "claude-fable-5-1": ["low", "medium", "high", "xHigh", "max"],
    "claude-fable-5": ["low", "medium", "high", "xHigh", "max"],
    "claude-opus-5": ["low", "medium", "high", "xHigh", "max"],
    "claude-opus-4-8": ["low", "medium", "high", "xHigh", "max"],
    "claude-opus-4-7": ["low", "medium", "high", "xHigh", "max"],
    "claude-opus-4-6": ["low", "medium", "high", "max"],
    "claude-sonnet-5": ["low", "medium", "high", "xHigh", "max"],
    haiku: [],
  },
  contextSizes: [
    { id: "1m", label: "1M" },
    { id: "400k", label: "400k" },
    { id: "200k", label: "200k" },
  ],
  contextSizeChangeReloadsSession: true,
  defaultContextSize: "200k",
  fastModels: ["claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6"],
  workflowModels: [
    "claude-fable-5-1",
    "claude-fable-5",
    "claude-opus-5",
    "claude-opus-4-8",
    "claude-opus-4-7",
    "claude-sonnet-5",
  ],
  workflowLabel: "Ultracode",
  modes: ["agent", "plan"],
  approvalPolicies: [
    { id: "default", label: "Default" },
    { id: "auto", label: "Auto mode" },
    { id: "acceptEdits", label: "Accept Edits" },
    { id: "dontAsk", label: "Don't Ask" },
    { id: "bypassPermissions", label: "Trusted" },
  ],
  sandboxModes: [],
  supportsResume: true,
  supportsOneShot: true,
  utilityRank: 20,
  supportsReadOnlyOneShotWorkspace: true,
  supportsTextOnlyOneShot: true,
  supportsDirectInput: true,
  readsPdfAttachmentsFromHost: true,
  liveInputMode: "terminal",
  presentationMode: "terminal",
  presentationModes: ["terminal", "gui"],
  defaultApprovalPolicy: "auto",
  bypassPermissions: { approvalPolicy: "bypassPermissions" },
  autoApproval: { approvalPolicy: "auto" },
  mcpScope: { terminal: "launch", gui: "always" },
  settingDefs: [],
};
import {
  patchConfigForModelChange,
  patchConfigForPickedModel,
} from "@/renderer/components/thread/buildModelPickerControls";
import { buildNonFamilyModelPickPatch } from "@/renderer/components/thread/parts/threadDraftHelpers";
import { resolveProviderDraftConfig } from "@/renderer/components/thread/threadDraftViewHelpers";
import type { ComposerControl } from "@/renderer/components/thread/ThreadComposer";
import "./index";

const capabilities = {
  models: [
    { id: "claude-fable-5-1", label: "Fable 5.1" },
    { id: "claude-opus-5", label: "Opus 5" },
    { id: "claude-fable-5", label: "Fable 5" },
    { id: "haiku", label: "Haiku" },
  ],
  efforts: ["low", "medium", "high", "xHigh", "max"],
  defaultEffort: "medium",
  modelEfforts: {
    "claude-fable-5-1": ["low", "medium", "high", "xHigh", "max"],
    "claude-opus-5": ["low", "medium", "high", "xHigh", "max"],
    "claude-fable-5": ["low", "medium", "high", "xHigh", "max"],
    haiku: [],
  },
  workflowModels: ["claude-fable-5-1", "claude-opus-5", "claude-fable-5"],
  workflowLabel: "Ultracode",
  modes: ["agent", "plan"],
  approvalPolicies: [
    { id: "default", label: "Default" },
    { id: "auto", label: "Auto mode" },
    { id: "bypassPermissions", label: "Trusted" },
  ],
  bypassPermissions: { approvalPolicy: "bypassPermissions" },
  autoApproval: { approvalPolicy: "auto" },
  sandboxModes: [],
  supportsResume: true,
  supportsDirectInput: true,
  liveInputMode: "terminal",
  presentationMode: "terminal",
  settingDefs: [],
} as AgentCapability;

function isPermissionControl(
  control: ComposerControl,
): control is ComposerControl & { iconKind: "permission" } {
  return "iconKind" in control && control.iconKind === "permission";
}

describe("Claude composer controls", () => {
  it("allows auto permissions for Opus 5", () => {
    const controls = getComposerControls("claude")?.({
      capabilities,
      config: { model: "claude-opus-5" },
      isDisabled: false,
      onConfigChange: () => undefined,
      showAllPermissionModes: true,
    });

    const permission = controls?.find(isPermissionControl);
    expect(permission && "options" in permission ? permission.options : []).toContainEqual({
      id: "auto",
      label: "Auto",
    });
  });

  it("allows auto permissions for Fable 5.1 and future Fable 5.2", () => {
    for (const model of ["claude-fable-5-1", "claude-fable-5-2", "claude-opus-5-1"]) {
      const controls = getComposerControls("claude")?.({
        capabilities,
        config: { model },
        isDisabled: false,
        onConfigChange: () => undefined,
        showAllPermissionModes: true,
      });

      const permission = controls?.find(isPermissionControl);
      expect(permission && "options" in permission ? permission.options : []).toContainEqual({
        id: "auto",
        label: "Auto",
      });
    }
  });

  it("allows auto permissions for Fable 5", () => {
    const controls = getComposerControls("claude")?.({
      capabilities,
      config: { model: "claude-fable-5" },
      isDisabled: false,
      onConfigChange: () => undefined,
      showAllPermissionModes: true,
    });

    const permission = controls?.find(isPermissionControl);
    expect(permission && "options" in permission ? permission.options : []).toContainEqual({
      id: "auto",
      label: "Auto",
    });
  });

  it("filters auto permissions for Haiku", () => {
    const controls = getComposerControls("claude")?.({
      capabilities,
      config: { model: "haiku", approvalPolicy: "auto" },
      isDisabled: false,
      onConfigChange: () => undefined,
      showAllPermissionModes: true,
    });

    const permission = controls?.find(isPermissionControl);
    expect(permission && "options" in permission ? permission.options : []).not.toContainEqual({
      id: "auto",
      label: "Auto",
    });
    expect(permission && "value" in permission ? permission.value : undefined).toBe(
      "bypassPermissions",
    );
  });

  it("shows a single Trusted toggle for Haiku when restricted modes are hidden", () => {
    const controls = getComposerControls("claude")?.({
      capabilities,
      config: { model: "haiku", approvalPolicy: "bypassPermissions" },
      isDisabled: false,
      onConfigChange: () => undefined,
    });

    expect(controls?.find(isPermissionControl)).toMatchObject({
      kind: "toggle",
      label: "Trusted",
      isSelected: true,
    });
  });

  it("honors defaultApprovalPolicy when config.approvalPolicy is unset", () => {
    const withDefault = { ...capabilities, defaultApprovalPolicy: "default" };
    const hidden = getComposerControls("claude")?.({
      capabilities: withDefault,
      config: { model: "claude-opus-5" },
      isDisabled: false,
      onConfigChange: () => undefined,
    });
    expect(hidden?.find(isPermissionControl)).toMatchObject({
      kind: "toggle",
      label: "Trusted",
      isSelected: true,
    });

    const autoOnly = getComposerControls("claude")?.({
      capabilities: {
        ...withDefault,
        approvalPolicies: withDefault.approvalPolicies.filter(
          (policy) => policy.id !== "bypassPermissions",
        ),
      },
      config: { model: "claude-opus-5" },
      isDisabled: false,
      onConfigChange: () => undefined,
    });
    expect(autoOnly?.find(isPermissionControl)).toMatchObject({ value: "auto" });

    const shown = getComposerControls("claude")?.({
      capabilities: withDefault,
      config: { model: "claude-opus-5" },
      isDisabled: false,
      onConfigChange: () => undefined,
      showAllPermissionModes: true,
    });
    expect(shown?.find(isPermissionControl)).toMatchObject({ value: "default" });
  });

  it("defaults Claude's real capabilities to Auto and falls back to Trusted on Haiku", () => {
    expect(claudeCapabilities.defaultApprovalPolicy).toBe("auto");
    expect(claudeCapabilities.bypassPermissions).toEqual({
      approvalPolicy: "bypassPermissions",
    });

    const defaultModel = claudeCapabilities.models[0]!.id;
    const hidden = getComposerControls("claude")?.({
      capabilities: claudeCapabilities,
      config: { model: defaultModel },
      isDisabled: false,
      onConfigChange: () => undefined,
    });
    expect(hidden?.find(isPermissionControl)).toMatchObject({
      kind: "toggle",
      label: "Auto",
      isSelected: false,
    });

    const shown = getComposerControls("claude")?.({
      capabilities: claudeCapabilities,
      config: { model: defaultModel },
      isDisabled: false,
      onConfigChange: () => undefined,
      showAllPermissionModes: true,
    });
    expect(shown?.find(isPermissionControl)).toMatchObject({ value: "auto" });

    const haiku = getComposerControls("claude")?.({
      capabilities: claudeCapabilities,
      config: { model: "haiku" },
      isDisabled: false,
      onConfigChange: () => undefined,
    });
    expect(haiku?.find(isPermissionControl)).toMatchObject({
      kind: "toggle",
      label: "Trusted",
      isSelected: true,
    });

    const normalizer = getConfigNormalizer("claude");
    expect(
      normalizer?.({
        capabilities: claudeCapabilities,
        config: { model: "haiku", approvalPolicy: "auto" },
        presentationMode: "gui",
      }),
    ).toEqual({ approvalPolicy: "bypassPermissions" });
    expect(
      normalizer?.({
        capabilities: claudeCapabilities,
        config: { model: "haiku", approvalPolicy: "default" },
        presentationMode: "gui",
      }),
    ).toEqual({});

    expect(
      patchConfigForModelChange(claudeCapabilities, "haiku", { approvalPolicy: "auto" }, "claude"),
    ).toMatchObject({ model: "haiku", approvalPolicy: "bypassPermissions" });
    expect(
      patchConfigForModelChange(
        claudeCapabilities,
        "haiku",
        { approvalPolicy: "default" },
        "claude",
      ).approvalPolicy,
    ).toBeUndefined();
    expect(
      patchConfigForPickedModel({
        capabilities: claudeCapabilities,
        agentKind: "claude",
        picked: { model: "haiku" },
        fallback: { approvalPolicy: "auto" },
      }),
    ).toMatchObject({ model: "haiku", approvalPolicy: "bypassPermissions" });
    expect(
      patchConfigForPickedModel({
        capabilities: claudeCapabilities,
        agentKind: "claude",
        picked: { model: "haiku" },
        fallback: { approvalPolicy: "default" },
      }).approvalPolicy,
    ).toBeUndefined();

    const claudeAgent = {
      kind: "claude",
      label: "Claude Code",
      installed: true,
      authState: "authenticated",
      capabilities: claudeCapabilities,
    } as AgentStatus;
    expect(
      buildNonFamilyModelPickPatch({
        agent: claudeAgent,
        picked: { model: "haiku" },
        contextSize: undefined,
        approvalPolicy: "auto",
        providerConfigs: {},
        providerModelPreferences: {},
      }),
    ).toMatchObject({ model: "haiku", approvalPolicy: "bypassPermissions" });
    expect(
      buildNonFamilyModelPickPatch({
        agent: claudeAgent,
        picked: { model: "haiku" },
        contextSize: undefined,
        providerConfigs: {},
        providerModelPreferences: {},
      }),
    ).toMatchObject({ model: "haiku", approvalPolicy: "bypassPermissions" });
    expect(
      buildNonFamilyModelPickPatch({
        agent: claudeAgent,
        picked: { model: "haiku" },
        contextSize: undefined,
        approvalPolicy: "default",
        providerConfigs: {},
        providerModelPreferences: {},
      }).approvalPolicy,
    ).toBeUndefined();
    expect(resolveProviderDraftConfig(claudeAgent, { model: "haiku" }).approvalPolicy).toBe(
      "bypassPermissions",
    );
    expect(resolveProviderDraftConfig(claudeAgent, { model: defaultModel }).approvalPolicy).toBe(
      "auto",
    );
  });

  it("uses the Claude composer controls for profile-backed Claude providers", () => {
    const controls = getComposerControls("claude:work")?.({
      capabilities,
      config: { model: "claude-fable-5-1" },
      isDisabled: false,
      onConfigChange: () => undefined,
    });

    expect(controls?.some(isPermissionControl)).toBe(true);
  });
});
