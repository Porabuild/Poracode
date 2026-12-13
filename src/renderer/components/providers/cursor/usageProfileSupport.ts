import { GROK_AGENT_KIND, LEGACY_GROK_SDK_AGENT_KIND } from "@/shared/agents/grok/runtimeSelection";
import { agentProfileKind, cursorProfileKind } from "@/shared/contracts";
import type { UsageProfileSupport } from "../usageProfileTypes";

export const cursorUsageProfileSupport: UsageProfileSupport = {
  driver: "cursor",
  labelPrefix: "Grok Build",
  accepts: () => true,
  providerId: (instance) => agentProfileKind(GROK_AGENT_KIND, instance.id),
  resolveThreadAccount: ({ instanceId }) =>
    instanceId ? agentProfileKind(GROK_AGENT_KIND, instanceId) : GROK_AGENT_KIND,
  resolveLegacyThreadAccount: ({ instanceId }) =>
    instanceId ? cursorProfileKind(instanceId) : LEGACY_GROK_SDK_AGENT_KIND,
};
