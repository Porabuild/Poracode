import { msg } from "@lingui/core/macro";
import type { AgentStatus } from "@/shared/contracts";
import { LEGACY_GROK_SDK_AGENT_KIND } from "@/shared/agents/grok/runtimeSelection";
import {
  registerSdkRenderer,
  sdkComposerControls,
  sdkPackageUpdateFor,
} from "../cursor/sdkRenderer";
export * from "./GrokIcon";

import { GrokIcon } from "./GrokIcon";
import providerManifest from "./manifest";
import { fullAccessToggle } from "../composerControlBuilders";
import { registerProviderIcon } from "../ProviderIcon";
import {
  registerCombinedRuntimeUpdates,
  registerComposerControls,
  type CombinedRuntimeUpdate,
} from "../providerComposer";
import { registerCommitGenDefaults } from "../commitGen";
import { registerConflictResolverDefaults } from "../conflictResolver";
import { registerTitleGenDefaults } from "../titleGen";

const PROVIDER_KIND = providerManifest.kind;

registerProviderIcon(PROVIDER_KIND, GrokIcon);
registerProviderIcon(LEGACY_GROK_SDK_AGENT_KIND, GrokIcon); // Saved SDK session icon.
registerSdkRenderer(PROVIDER_KIND);

function binaryUpdates(agentStatus: AgentStatus): CombinedRuntimeUpdate[] {
  const cli = agentStatus.runtimeVariants?.acp;
  if (!cli?.installed || !agentStatus.update) return [];
  return [
    {
      id: "acp",
      label: msg`CLI / ACP`,
      installed: true,
      ...(cli.version ? { installedVersion: cli.version } : {}),
      channel: { kind: "agent-binary" },
    },
  ];
}

registerCombinedRuntimeUpdates(
  PROVIDER_KIND,
  ({ agentStatus }) => [...binaryUpdates(agentStatus), sdkPackageUpdateFor(agentStatus)],
  "provider-list",
);

// Grok 0.2.118 advertises grok-4.5 as its supported model. Keep utility
// defaults aligned with the live catalog so background generations do not
// fail with an unknown model id.
registerCommitGenDefaults(PROVIDER_KIND, {
  label: "Grok Build",
  hint: "Grok 4.5",
  model: "grok-4.5",
  effort: "",
});

registerTitleGenDefaults(PROVIDER_KIND, {
  label: "Grok Build",
  hint: "Grok 4.5",
  model: "grok-4.5",
  effort: "",
});

registerConflictResolverDefaults(PROVIDER_KIND, {
  label: "Grok Build",
  hint: "Grok 4.5",
  model: "grok-4.5",
  effort: "",
});

// Composer surface for Grok: a single Default ↔ Bypass Approvals toggle.
// Plan mode is intentionally absent — it is not driveable from launch flags
// (re-verified on grok 0.2.118). Effort needs no control here: the shared
// model picker reads `capabilities.modelEfforts` filled by the ACP probe.
// See `supervisor/agents/grok/detection.ts` and `supervisor/agents/grok/argv.ts`.
registerComposerControls(PROVIDER_KIND, (input) => {
  const { capabilities, config, isDisabled, onConfigChange } = input;
  if (capabilities.runtimeLabel === "SDK") return sdkComposerControls(input);
  if (!capabilities.approvalPolicies?.length) return [];
  const bypassPolicy = capabilities.bypassPermissions?.approvalPolicy ?? "bypassPermissions";
  const isBypass = (config.approvalPolicy ?? capabilities.defaultApprovalPolicy) === bypassPolicy;
  return [
    fullAccessToggle({
      isFullAccess: isBypass,
      isDisabled,
      onChange: (isSelected) =>
        onConfigChange({ approvalPolicy: isSelected ? bypassPolicy : "default" }),
    }),
  ];
});
