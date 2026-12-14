export * from "./KimiIcon";

import { KimiIcon } from "./KimiIcon";
import { msg } from "@lingui/core/macro";
import { i18n } from "@/renderer/i18n/i18n";
import providerManifest from "./manifest";
import { standardPlanApprovalControls } from "../composerControlBuilders";
import { registerProviderIcon } from "../ProviderIcon";
import { registerComposerControls } from "../providerComposer";
import { registerCommitGenDefaults } from "../commitGen";
import { registerConflictResolverDefaults } from "../conflictResolver";
import { registerTitleGenDefaults } from "../titleGen";

const PROVIDER_KIND = providerManifest.kind;

registerProviderIcon(PROVIDER_KIND, KimiIcon);

// Use Kimi's standard managed coding model for utility one-shots and conflict
// resolution. Unlike HighSpeed, it is available to every Kimi Code member.
const KIMI_UTILITY_DEFAULTS = {
  label: "Kimi Code",
  hint: "K2.7 Coding",
  model: "kimi-code/kimi-for-coding",
  effort: "",
};

registerCommitGenDefaults(PROVIDER_KIND, KIMI_UTILITY_DEFAULTS);
registerTitleGenDefaults(PROVIDER_KIND, KIMI_UTILITY_DEFAULTS);
registerConflictResolverDefaults(PROVIDER_KIND, KIMI_UTILITY_DEFAULTS);

// Kimi exposes Default, Ask When Needed, and Never Ask as distinct ACP
// permission modes, so keep the approval menu alongside the capability-driven
// Plan/Work toggle. Ask When Needed and Never Ask are Kimi's declared Auto and
// Trusted postures and take the shared labels; only Default is localized here.
registerComposerControls(PROVIDER_KIND, (input) =>
  standardPlanApprovalControls({
    ...input,
    capabilities: {
      ...input.capabilities,
      approvalPolicies: input.capabilities.approvalPolicies.map((policy) =>
        policy.id === "default" ? { ...policy, label: i18n._(msg`Default`) } : policy,
      ),
    },
  }),
);
