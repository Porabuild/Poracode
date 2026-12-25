// @vitest-environment node
import type { AgentCapability, ThreadConfig } from "@/shared/contracts";
import { describe, expect, it, vi } from "vitest";
import { primaryModelChoices } from "../modelPickerLayout";
import { getComposerControls, getConfigNormalizer } from "../providerComposer";
import { getTitleGenDefaults } from "../titleGen";
import "./index";

const devinDefaultCapabilities: AgentCapability = {
  models: [],
  efforts: [],
  modelEfforts: {},
  modes: ["agent", "plan"],
  approvalPolicies: [
    { id: "normal", label: "Normal" },
    { id: "accept-edits", label: "Accept Edits" },
    { id: "smart", label: "Smart" },
    { id: "bypass", label: "Trusted" },
  ],
  sandboxModes: [],
  supportsResume: true,
  supportsOneShot: true,
  utilityRank: 48,
  supportsDirectInput: true,
  liveInputMode: "terminal",
  presentationMode: "terminal",
  presentationModes: ["terminal", "gui"],
  mcpScope: { terminal: "none", gui: "launch" },
  defaultApprovalPolicy: "bypass",
  presentationCapabilities: { gui: { defaultApprovalPolicy: "bypass" } },
  bypassPermissions: { approvalPolicy: "bypass" },
  autoApproval: { approvalPolicy: "smart" },
  settingDefs: [],
};

describe("Devin presentation defaults", () => {
  const guiInput = (approvalPolicy?: string) => ({
    config: {
      model: "",
      ...(approvalPolicy !== undefined ? { approvalPolicy } : {}),
    } as ThreadConfig,
    capabilities: devinDefaultCapabilities,
  });

  it("keeps explicit approval choices in Chat and defaults only unset ones to Bypass", () => {
    const normalizer = getConfigNormalizer("devin");
    expect(normalizer?.({ ...guiInput("smart"), presentationMode: "gui" })).toEqual({});
    expect(normalizer?.({ ...guiInput("ask"), presentationMode: "gui" })).toEqual({});
    expect(normalizer?.({ ...guiInput("normal"), presentationMode: "gui" })).toEqual({});
    expect(normalizer?.({ ...guiInput("bypass"), presentationMode: "gui" })).toEqual({});
    expect(normalizer?.({ ...guiInput(""), presentationMode: "gui" })).toEqual({
      approvalPolicy: "bypass",
    });
    expect(normalizer?.({ ...guiInput(undefined), presentationMode: "gui" })).toEqual({
      approvalPolicy: "bypass",
    });
    // Terminal threads keep their own policy semantics.
    expect(normalizer?.({ ...guiInput(undefined), presentationMode: "terminal" })).toEqual({});
  });

  it("offers the full declared policy set and mode toggle on both surfaces", () => {
    const baseInput = {
      config: { model: "", approvalPolicy: "" } as ThreadConfig,
      capabilities: devinDefaultCapabilities,
      isDisabled: false,
      onConfigChange: vi.fn<(patch: Partial<ThreadConfig>) => void>(),
    };
    for (const presentationMode of ["gui", "terminal"] as const) {
      const permission = (showAllPermissionModes: boolean) =>
        getComposerControls("devin")?.({
          ...baseInput,
          presentationMode,
          showAllPermissionModes,
        })?.find((control) => "iconKind" in control && control.iconKind === "permission");
      const all = permission(true);
      expect(
        all && "options" in all
          ? all.options.map((option) => (typeof option === "string" ? option : option.id))
          : [],
      ).toEqual(["normal", "accept-edits", "smart", "bypass"]);
      // Smart is Devin's Auto posture and bypass is Trusted: a binary toggle.
      expect(permission(false)).toMatchObject({ kind: "toggle", iconKind: "permission" });
      const controls = getComposerControls("devin")?.({ ...baseInput, presentationMode }) ?? [];
      const mode = controls.find((control) => "iconKind" in control && control.iconKind === "mode");
      expect(mode).toBeDefined();
    }
  });

  it("keeps the utility defaults", () => {
    expect(getTitleGenDefaults("devin")?.model).toBe("swe-1-6-fast");
    expect(getTitleGenDefaults("devin")?.label).toBe("Devin");
  });

  it("adds one pairing control only while a Fusion member is selected", () => {
    const baseCapabilities = {
      ...devinDefaultCapabilities,
      models: [
        { id: "solo", label: "Solo" },
        { id: "pair-alpha-x", label: "Fusion (Alpha + X)" },
      ],
      modelFamilies: [
        {
          model: "pair-alpha-x",
          label: "Fusion",
          selectors: [
            {
              id: "lead",
              labelKey: "modelSelection.lead" as const,
              options: [{ id: "alpha", label: "Alpha" }],
            },
            {
              id: "sidekick",
              labelKey: "modelSelection.sidekick" as const,
              options: [{ id: "x", label: "X" }],
            },
          ],
          bindings: { effort: "config" as const, fast: "config" as const },
          members: [{ model: "pair-alpha-x", selections: { lead: "alpha", sidekick: "x" } }],
        },
      ],
    };
    expect(primaryModelChoices("devin", baseCapabilities)).toEqual(["pair-alpha-x"]);
    expect(
      primaryModelChoices("devin", {
        ...baseCapabilities,
        models: [...baseCapabilities.models, { id: "adaptive", label: "Adaptive" }],
      }),
    ).toEqual(["adaptive", "pair-alpha-x"]);
    const input = (model: string) => ({
      config: { model } as ThreadConfig,
      capabilities: baseCapabilities,
      isDisabled: false,
      onConfigChange: vi.fn<(patch: Partial<ThreadConfig>) => void>(),
    });
    for (const presentationMode of ["gui", "terminal"] as const) {
      const inside = getComposerControls("devin")?.({
        ...input("pair-alpha-x"),
        presentationMode,
      });
      const paired = inside?.filter(
        (control) => control.kind === "effort-context" && control.familySelection,
      );
      expect(paired).toHaveLength(1);
      const control = paired?.[0];
      expect(
        control?.kind === "effort-context" &&
          control.familySelection?.columns.map((column) => column.id),
      ).toEqual(["lead", "sidekick"]);
      const outside = getComposerControls("devin")?.({
        ...input("solo"),
        presentationMode,
      });
      expect(
        outside?.some(
          (candidate) => candidate.kind === "effort-context" && candidate.familySelection,
        ),
      ).toBe(false);
    }
  });

  it("groups SWE models before ungrouped models and preserves that grouping across live ACP updates", async () => {
    const { default: devinManifest } = await import("./manifest");
    const { buildProviderModelItems } =
      await import("@/renderer/components/common/ProviderModelMenu/parts/buildItems");

    expect(devinManifest.showSubProvidersBeforeUngrouped).toBe(true);
    const projected = devinManifest.projectComposerCapabilities({
      ...devinDefaultCapabilities,
      models: [
        { id: "adaptive", label: "Adaptive" },
        { id: "pair-alpha-x", label: "Fusion (Alpha + X)" },
        { id: "swe-2-1-medium", label: "SWE-2.1 Medium" },
        { id: "swe-2-1-priority", label: "SWE-2.1 Priority" },
        { id: "claude-opus-5-6", label: "Claude Opus 5.6" },
      ],
      subProviders: [
        { id: "adaptive", label: "Adaptive" },
        { id: "claude", label: "Claude" },
      ],
      modelSubProvider: {
        adaptive: "adaptive",
        "claude-opus-5-6": "claude",
      },
      modelFamilies: [
        {
          model: "pair-alpha-x",
          label: "Fusion",
          selectors: [
            {
              id: "lead",
              labelKey: "modelSelection.lead" as const,
              options: [{ id: "alpha", label: "Alpha" }],
            },
            {
              id: "sidekick",
              labelKey: "modelSelection.sidekick" as const,
              options: [{ id: "x", label: "X" }],
            },
          ],
          bindings: { effort: "config", fast: "config" },
          members: [{ model: "pair-alpha-x", selections: { lead: "alpha", sidekick: "x" } }],
        },
        {
          model: "swe-2-1-medium",
          label: "SWE-2.1",
          selectors: [],
          bindings: { effort: "config", fast: "model" },
          redundantValues: { fast: [false] },
          members: [
            { model: "swe-2-1-medium", selections: {}, fast: false },
            { model: "swe-2-1-priority", selections: {}, fast: true },
          ],
        },
      ],
    });

    expect(projected.subProviders).toEqual([{ id: "swe", label: "SWE" }]);
    expect(projected.modelSubProvider).toEqual({
      "swe-2-1-medium": "swe",
      "swe-2-1-priority": "swe",
    });

    const items = buildProviderModelItems({
      providers: [
        {
          kind: "devin",
          label: "Devin",
          capabilities: projected,
        },
      ],
      search: "",
    });
    expect(items.map((item) => item.id)).toEqual([
      "model:devin:adaptive",
      "model:devin:pair-alpha-x",
      "sub:devin:swe",
      "model:devin:swe-2-1-medium",
      "models:devin",
      "model:devin:claude-opus-5-6",
    ]);
  });
});
