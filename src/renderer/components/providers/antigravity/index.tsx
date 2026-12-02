export * from "./AntigravityIcon";

import { msg } from "@lingui/core/macro";
import { AntigravityIcon } from "./AntigravityIcon";
import providerManifest from "./manifest";
import { ANTIGRAVITY_BUILTIN_ACP_MIN_VERSION } from "@/shared/agents/antigravity";
import { compareVersions } from "@/shared/changelog";
import { standardPlanApprovalControls } from "../composerControlBuilders";
import { registerProviderIcon } from "../ProviderIcon";
import {
  registerCombinedRuntimeUpdates,
  registerComposerControls,
  registerConfigNormalizer,
} from "../providerComposer";
import { registerCommitGenDefaults } from "../commitGen";
import { registerConflictResolverDefaults } from "../conflictResolver";
import { registerTitleGenDefaults } from "../titleGen";
import { registerComposerRuntimeRequirement } from "../composerRuntimeRequirement";

const PROVIDER_KIND = providerManifest.kind;

registerProviderIcon(PROVIDER_KIND, AntigravityIcon);
// Chat is the built-in `agy acp` server, so a CLI older than the minimum needs
// an `agy update` to unlock GUI chats. Surface an inline Update action wherever
// a GUI surface is picked.
registerComposerRuntimeRequirement(PROVIDER_KIND, (status, presentation) => {
  if (presentation !== "gui") return undefined;
  if (status.runtimeVariants?.acp?.installed === true) return undefined;
  const cli = status.runtimeVariants?.cli;
  if (cli?.installed !== true || !cli.version) return undefined;
  if (compareVersions(cli.version, ANTIGRAVITY_BUILTIN_ACP_MIN_VERSION) >= 0) return undefined;
  const minVersion = ANTIGRAVITY_BUILTIN_ACP_MIN_VERSION;
  return {
    title: msg`Update required`,
    description: msg`Update Antigravity to ${minVersion} or newer to use GUI chats.`,
    updateAgentBinary: {
      label: msg`Update`,
      pendingLabel: msg`Updating`,
      minVersion,
    },
  };
});
registerCombinedRuntimeUpdates(PROVIDER_KIND, ({ agentStatus }) => {
  const cli = agentStatus.runtimeVariants?.cli;
  return [
    {
      id: "cli",
      label: msg`Antigravity`,
      installed: cli?.installed === true,
      ...(cli?.version ? { installedVersion: cli.version } : {}),
      channel: { kind: "agent-binary" },
    },
  ];
});

// Antigravity discovers its live model catalog dynamically from `agy models`
// and `agy acp`, so utility tasks pick from the detected catalog rather than
// pinning hardcoded model names.
const ANTIGRAVITY_UTILITY_DEFAULTS = {
  label: "Antigravity",
  model: "",
  effort: "",
};
registerTitleGenDefaults(PROVIDER_KIND, ANTIGRAVITY_UTILITY_DEFAULTS);
registerCommitGenDefaults(PROVIDER_KIND, ANTIGRAVITY_UTILITY_DEFAULTS);
registerConflictResolverDefaults(PROVIDER_KIND, ANTIGRAVITY_UTILITY_DEFAULTS);

registerComposerControls(PROVIDER_KIND, (input) => standardPlanApprovalControls(input));
registerConfigNormalizer(PROVIDER_KIND, ({ capabilities, config }) => {
  const policyIds = capabilities.approvalPolicies.map((policy) => policy.id);
  if (policyIds.length === 0) return {};
  const equivalentPolicy =
    config.approvalPolicy === "yolo" && policyIds.includes("never")
      ? "never"
      : config.approvalPolicy === "never" && policyIds.includes("yolo")
        ? "yolo"
        : config.approvalPolicy;
  const approvalPolicy =
    equivalentPolicy && policyIds.includes(equivalentPolicy)
      ? equivalentPolicy
      : capabilities.defaultApprovalPolicy && policyIds.includes(capabilities.defaultApprovalPolicy)
        ? capabilities.defaultApprovalPolicy
        : policyIds[0]!;
  return approvalPolicy === config.approvalPolicy ? {} : { approvalPolicy };
});
