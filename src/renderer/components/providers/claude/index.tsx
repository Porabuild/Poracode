export * from "./ClaudeIcon";

import { ClaudeIcon } from "./ClaudeIcon";
import providerManifest from "./manifest";
import { approvalPolicyDropdown, planWorkToggle } from "../composerControlBuilders";
import { registerProviderIcon } from "../ProviderIcon";
import { registerComposerControls, registerConfigNormalizer } from "../providerComposer";
import { registerCommitGenDefaults } from "../commitGen";
import { registerConflictResolverDefaults } from "../conflictResolver";
import { registerTitleGenDefaults } from "../titleGen";
import { isClaudeAutoCapable } from "@/shared/agents/claudeModels";

const PROVIDER_KIND = providerManifest.kind;

registerProviderIcon(PROVIDER_KIND, ClaudeIcon);
// Benchmark-driven (blind quality judging over real diffs): Sonnet at MEDIUM
// effort is the sweet spot. At low/high effort Sonnet sometimes mislabels the
// commit type (e.g. a fix scored as "test") and emits markdown fences; medium
// fixed both and scored highest among Sonnet tiers, while high added latency for
// no gain. Opus stays reserved for the conflict resolver below.
registerCommitGenDefaults(PROVIDER_KIND, {
  label: "Claude",
  hint: "Sonnet medium",
  model: "sonnet",
  effort: "medium",
});
// Haiku exposes no effort tiers (the value below is a no-op the resolver drops);
// it is already the fastest Claude model, ideal for trivial title generation.
registerTitleGenDefaults(PROVIDER_KIND, {
  label: "Claude",
  hint: "Haiku",
  model: "haiku",
  effort: "low",
});
registerConflictResolverDefaults(PROVIDER_KIND, {
  label: "Claude",
  hint: "Opus 4.8 high",
  model: "claude-opus-4-8",
  effort: "high",
});

registerConfigNormalizer(PROVIDER_KIND, ({ config }) =>
  !isClaudeAutoCapable(config.model) && (!config.approvalPolicy || config.approvalPolicy === "auto")
    ? { approvalPolicy: "bypassPermissions" }
    : {},
);

registerComposerControls(PROVIDER_KIND, ({ capabilities, config, isDisabled, onConfigChange }) => {
  const isPlanMode = (config.mode ?? "agent") !== "agent";

  const modelSupportsAuto = isClaudeAutoCapable(config.model);
  const filteredPolicies = modelSupportsAuto
    ? capabilities.approvalPolicies
    : capabilities.approvalPolicies.filter((p) => p.id !== "auto");

  const currentPolicy =
    config.approvalPolicy ??
    capabilities.defaultApprovalPolicy ??
    capabilities.bypassPermissions?.approvalPolicy ??
    capabilities.approvalPolicies[0]?.id ??
    "default";
  // If the current policy is not available for this model, fall back to
  // bypassPermissions since auto mode was the reason it was filtered.
  const effectivePolicy = filteredPolicies.some((p) => p.id === currentPolicy)
    ? currentPolicy
    : "bypassPermissions";

  return [
    ...(capabilities.modes.length === 2
      ? [
          planWorkToggle({
            isPlanMode,
            isDisabled,
            onChange: (isSelected) => onConfigChange({ mode: isSelected ? "plan" : "agent" }),
          }),
        ]
      : []),
    ...(filteredPolicies.length > 0
      ? [
          approvalPolicyDropdown({
            policies: filteredPolicies,
            currentPolicy: effectivePolicy,
            isDisabled,
            onChange: (value) => onConfigChange({ approvalPolicy: value }),
          }),
        ]
      : []),
  ];
});
