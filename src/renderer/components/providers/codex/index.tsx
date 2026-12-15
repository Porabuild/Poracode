export * from "./CodexStatusIcon";

import { msg } from "@lingui/core/macro";
import type { ComposerControl } from "@/renderer/components/thread/ThreadComposer";
import { i18n } from "@/renderer/i18n/i18n";
import { CodexStatusIcon } from "./CodexStatusIcon";
import providerManifest from "./manifest";
import { planWorkToggle } from "../composerControlBuilders";
import {
  permissionModeLabel,
  AUTO_PERMISSION_TOGGLE_OFF,
  permissionToggle,
  TRUSTED_PERMISSION_CONTROL_LABEL,
  TRUSTED_PERMISSION_LABEL,
} from "../permissionModeControls";
import { classifyPermissionConfig, isPermissionModeVisible } from "@/shared/agents/permissionModes";
import type { AgentCapability, ThreadConfig } from "@/shared/contracts";
import { registerProviderIcon } from "../ProviderIcon";
import { registerComposerControls, registerConfigNormalizer } from "../providerComposer";
import { registerGuiSlashCommands } from "../providerSlashCommands";
import {
  buildStandardGuiSlashCommands,
  guiSlashCommand,
  resolveStandardLocalSlashAction,
} from "../standardGuiSlashCommands";
import { registerCommitGenDefaults } from "../commitGen";
import { registerConflictResolverDefaults } from "../conflictResolver";
import { registerTitleGenDefaults } from "../titleGen";

const PROVIDER_KIND = providerManifest.kind;

registerProviderIcon(PROVIDER_KIND, CodexStatusIcon);
// Codex 5.6 utility defaults: Luna for cheap title gen, Terra for commit
// messages, Sol for interactive conflict resolution.
registerCommitGenDefaults(PROVIDER_KIND, {
  label: "Codex",
  hint: "GPT-5.6 Terra low",
  model: "gpt-5.6-terra",
  effort: "low",
});
registerTitleGenDefaults(PROVIDER_KIND, {
  label: "Codex",
  hint: "GPT-5.6 Luna low",
  model: "gpt-5.6-luna",
  effort: "low",
});
registerConflictResolverDefaults(PROVIDER_KIND, {
  label: "Codex",
  hint: "GPT-5.6 Sol medium",
  model: "gpt-5.6-sol",
  effort: "medium",
});

registerConfigNormalizer(PROVIDER_KIND, ({ config, presentationMode }) => {
  // Plan mode is wired only through ACP; the terminal CLI ignores it.
  if (presentationMode === "terminal" && config.mode === "plan") {
    return { mode: "agent" };
  }
  return {};
});

registerGuiSlashCommands(PROVIDER_KIND, {
  buildCommands: (ctx) =>
    buildStandardGuiSlashCommands(ctx, [
      // `/goal` has no local action: it submits to the provider.
      guiSlashCommand("goal", i18n._(msg`Set or view an experimental goal`)),
    ]),
  resolveLocalAction: resolveStandardLocalSlashAction,
});

/**
 * Permission presets combine Codex's independent sandbox and approval layers.
 * `on-request` prompts only for actions that need to leave the sandbox (or
 * that the provider otherwise flags); `workspace-write` already permits
 * project-root edits, so "Ask for approval" does not gate an ordinary
 * workspace write. The separate read-only preset is the strict write gate:
 * writes have to leave the sandbox and therefore request approval.
 */
const CODEX_PERMISSION_PRESETS = [
  {
    id: "default-permissions",
    label: msg`Default permissions`,
    hint: msg`Use config`,
    approvalPolicies: [],
    approvalsReviewer: "",
    sandboxModes: [],
  },
  {
    id: "review-on-request",
    label: msg`Ask for approval`,
    hint: msg`Prompts`,
    approvalPolicies: ["on-request"],
    approvalsReviewer: "user",
    sandboxModes: ["workspace-write"],
  },
  {
    id: "read-only",
    label: msg`Read-only`,
    hint: msg`Prompts`,
    approvalPolicies: ["on-request"],
    approvalsReviewer: "user",
    sandboxModes: ["read-only"],
  },
  {
    id: "auto-review",
    label: msg`Auto-review`,
    hint: msg`Review on request`,
    approvalPolicies: ["on-request"],
    approvalsReviewer: "auto_review",
    sandboxModes: ["workspace-write"],
  },
  {
    id: "full-access",
    label: msg`Trusted`,
    hint: msg`No prompts`,
    approvalPolicies: ["never"],
    approvalsReviewer: "",
    sandboxModes: ["danger-full-access"],
  },
] as const;

type CodexPermissionPreset = (typeof CODEX_PERMISSION_PRESETS)[number];
type ResolvedCodexPermissionPreset = Omit<CodexPermissionPreset, "approvalsReviewer"> & {
  approvalPolicy: string;
  approvalsReviewer: string;
  sandboxMode: string;
};

function resolveCodexPermissionPreset(
  preset: CodexPermissionPreset,
  approvalIds: Set<string>,
  sandboxIds: Set<string>,
): { approvalPolicy: string; approvalsReviewer: string; sandboxMode: string } | undefined {
  if (preset.approvalPolicies.length === 0 && preset.sandboxModes.length === 0) {
    return { approvalPolicy: "", approvalsReviewer: preset.approvalsReviewer, sandboxMode: "" };
  }

  const approvalPolicy = preset.approvalPolicies.find((id) => approvalIds.has(id));
  const sandboxMode = preset.sandboxModes.find((id) => sandboxIds.has(id));
  return approvalPolicy && sandboxMode
    ? { approvalPolicy, approvalsReviewer: preset.approvalsReviewer, sandboxMode }
    : undefined;
}

function isCodexPermissionPresetSelected(
  preset: ResolvedCodexPermissionPreset,
  config: {
    approvalPolicy?: string | undefined;
    approvalsReviewer?: string | undefined;
    sandboxMode?: string | undefined;
  },
): boolean {
  if (!preset.approvalPolicy && !preset.sandboxMode) {
    return !config.approvalPolicy && !config.approvalsReviewer && !config.sandboxMode;
  }
  const effectiveReviewer = config.approvalsReviewer || "user";
  const reviewerMatches =
    !preset.approvalsReviewer || preset.approvalsReviewer === effectiveReviewer;
  return (
    preset.approvalPolicy === config.approvalPolicy &&
    reviewerMatches &&
    preset.sandboxMode === config.sandboxMode
  );
}

function buildCodexPermissionControl(
  capabilities: AgentCapability,
  config: ThreadConfig,
  isDisabled: boolean,
  showAllPermissionModes: boolean,
  onConfigChange: (patch: Partial<ThreadConfig>) => void,
): ComposerControl | null {
  const approvalIds = new Set(capabilities.approvalPolicies.map((policy) => policy.id));
  const sandboxIds = new Set(capabilities.sandboxModes.map((mode) => mode.id));
  const permissionPresets: ResolvedCodexPermissionPreset[] = CODEX_PERMISSION_PRESETS.flatMap(
    (preset) => {
      const resolved = resolveCodexPermissionPreset(preset, approvalIds, sandboxIds);
      return resolved ? [{ ...preset, ...resolved }] : [];
    },
  );
  if (permissionPresets.length === 0) return null;
  const current = permissionPresets.find((preset) =>
    isCodexPermissionPresetSelected(preset, config),
  );
  // Presets follow the shared Auto/Trusted rule: the auto-review preset is the
  // declared Auto posture and full access is Trusted; the other presets show
  // only with "Show all permission modes" or while they are the current one.
  const classified = permissionPresets.map((preset) => ({
    preset,
    kind: classifyPermissionConfig(capabilities, preset),
  }));
  const applyPreset = (preset: ResolvedCodexPermissionPreset) =>
    onConfigChange({
      approvalPolicy: preset.approvalPolicy,
      approvalsReviewer: preset.approvalsReviewer,
      sandboxMode: preset.sandboxMode,
    });
  if (!showAllPermissionModes) {
    const trusted = classified.find((entry) => entry.kind === "trusted");
    const hasAuto = classified.some((entry) => entry.kind === "auto");
    if (trusted && !hasAuto && current?.id === trusted.preset.id) {
      const restricted = classified.filter((entry) => entry.kind === "restricted");
      const fallback =
        restricted.find((entry) => entry.preset.id === "default-permissions") ??
        restricted.find((entry) => entry.preset.id === "review-on-request") ??
        restricted[0];
      if (fallback) {
        return {
          kind: "toggle",
          label: TRUSTED_PERMISSION_CONTROL_LABEL,
          displayLabel: TRUSTED_PERMISSION_LABEL,
          iconKind: "permission",
          isSelected: true,
          isCurrentState: true,
          hideLabelOnWrap: true,
          isDisabled,
          onChange: (isSelected: boolean) =>
            applyPreset(isSelected ? trusted.preset : fallback.preset),
        };
      }
    }
  }
  const hasAutoOrTrusted = classified.some((entry) => entry.kind !== "restricted");
  const visiblePresets =
    showAllPermissionModes || !hasAutoOrTrusted
      ? classified
      : classified.filter(({ preset, kind }) =>
          isPermissionModeVisible(kind, preset === current, false),
        );
  // With the setting off, Auto and Trusted alone are a binary choice: switch
  // between them with one click. A current restricted or custom posture keeps
  // the menu.
  const autoPreset = visiblePresets.find((entry) => entry.kind === "auto")?.preset;
  const trustedPreset = visiblePresets.find((entry) => entry.kind === "trusted")?.preset;
  if (
    !showAllPermissionModes &&
    current &&
    autoPreset &&
    trustedPreset &&
    visiblePresets.length === 2
  ) {
    return permissionToggle({
      isTrusted: current.id === trustedPreset.id,
      off: AUTO_PERMISSION_TOGGLE_OFF,
      isDisabled,
      hideLabelOnWrap: true,
      onChange: (isSelected) => applyPreset(isSelected ? trustedPreset : autoPreset),
    });
  }
  return {
    iconKind: "permission",
    options: [
      ...(!current ? [{ id: "custom-permissions", label: i18n._(msg`Custom`) }] : []),
      ...visiblePresets.map(({ preset, kind }) => ({
        id: preset.id,
        label: permissionModeLabel(kind, i18n._(preset.label)),
        hint: i18n._(preset.hint),
      })),
    ],
    hideLabelOnWrap: true,
    value: current?.id ?? "custom-permissions",
    isDisabled,
    onChange: (value: string) => {
      const preset = permissionPresets.find((option) => option.id === value);
      if (!preset) return;
      applyPreset(preset);
    },
  };
}

registerComposerControls(PROVIDER_KIND, {
  // ACP exposes plan mode in addition to the preset selector.
  gui: ({ capabilities, config, isDisabled, showAllPermissionModes, onConfigChange }) => {
    const isPlanMode = (config.mode ?? "agent") !== "agent";
    const controls: ComposerControl[] = [
      planWorkToggle({
        isPlanMode,
        isDisabled,
        onChange: (isSelected) => onConfigChange({ mode: isSelected ? "plan" : "agent" }),
      }),
    ];
    const permission = buildCodexPermissionControl(
      capabilities,
      config,
      isDisabled,
      showAllPermissionModes ?? false,
      onConfigChange,
    );
    if (permission) controls.push(permission);
    return controls;
  },
  // Terminal CLI ignores `mode: "plan"` but uses the same preset selector
  // as GUI for permissions so both surfaces stay in lockstep.
  terminal: ({ capabilities, config, isDisabled, showAllPermissionModes, onConfigChange }) => {
    const permission = buildCodexPermissionControl(
      capabilities,
      config,
      isDisabled,
      showAllPermissionModes ?? false,
      onConfigChange,
    );
    return permission ? [permission] : [];
  },
});
