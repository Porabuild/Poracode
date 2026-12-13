import {
  GROK_AGENT_KIND,
  GROK_SDK_RUNTIME_VARIANT,
  GROK_SDK_SESSION_PREFIX,
  LEGACY_GROK_SDK_AGENT_KIND,
  legacyGrokSdkTarget,
} from "@/shared/agents/grok/runtimeSelection";
import { agentProfileKind, cursorProfileKind } from "@/shared/contracts";
import { msg } from "@lingui/core/macro";
import { i18n } from "@/renderer/i18n/i18n";
import type { UsageAccountTarget, UsageProfileSupport } from "../usageProfileTypes";

export const grokUsageProfileSupport: UsageProfileSupport = {
  driver: GROK_AGENT_KIND,
  labelPrefix: "Grok Build",
  supportsBrowserLogin: true,
  accepts: () => true,
  label(instance) {
    const profile = instance.displayName ?? instance.id;
    return i18n._(msg`Grok Build ${profile}`);
  },
  resolveLegacyThreadAccount({ instanceId, runtimeVariant, providerSessionId, environment }) {
    if (
      runtimeVariant === GROK_SDK_RUNTIME_VARIANT ||
      providerSessionId?.startsWith(GROK_SDK_SESSION_PREFIX)
    ) {
      return instanceId ? cursorProfileKind(instanceId) : LEGACY_GROK_SDK_AGENT_KIND;
    }
    return instanceId
      ? grokUsageProviderInEnvironment(agentProfileKind(GROK_AGENT_KIND, instanceId), environment)
      : undefined;
  },
  describeAccount(providerId) {
    const sdkTarget = legacyGrokSdkTarget(providerId);
    if (sdkTarget) {
      const instanceId =
        sdkTarget === GROK_AGENT_KIND ? undefined : sdkTarget.slice(GROK_AGENT_KIND.length + 1);
      const fallback = instanceId ? i18n._(msg`Grok Build ${instanceId}`) : i18n._(msg`Grok Build`);
      return {
        groupId: sdkTarget,
        secondary: true,
        ...(instanceId
          ? {
              profileScope: {
                instanceId,
                scoped: false,
                fallbackLabel: fallback,
              },
            }
          : {}),
        accountLabel: (ownerLabel) => ownerLabel ?? fallback,
      };
    }
    const profile = grokUsageProfileScope(providerId);
    if (!profile && providerId !== GROK_AGENT_KIND) return undefined;
    if (!profile) {
      return {
        groupId: providerId,
        accountLabel: (ownerLabel) => ownerLabel ?? i18n._(msg`Grok Build`),
      };
    }
    const { profileId, scope } = profile;
    const instanceId = profileId.slice(GROK_AGENT_KIND.length + 1);
    const suffix = scope ? ` (${scope})` : "";
    const fallbackLabel = i18n._(msg`Grok Build ${instanceId}`);
    return {
      groupId: profileId,
      profileScope: {
        instanceId,
        scoped: Boolean(scope),
        fallbackLabel,
      },
      accountLabel: (ownerLabel) => (ownerLabel ?? fallbackLabel) + suffix,
      groupLabel: (accountLabel) =>
        suffix && accountLabel.endsWith(suffix)
          ? accountLabel.slice(0, -suffix.length)
          : accountLabel,
    };
  },
};

/** The supervisor publishes Windows and each WSL distro as different usage accounts. */
function grokUsageProviderInEnvironment(
  id: string,
  environment: UsageAccountTarget["environment"],
): string {
  if (environment?.kind === "windows") return `${id}@native`;
  if (environment?.kind === "wsl" && environment.distro) {
    return `${id}@wsl:${encodeURIComponent(environment.distro)}`;
  }
  return id;
}

function grokUsageProfileScope(
  id: string,
): { readonly profileId: string; readonly scope: string } | undefined {
  if (!id.startsWith(`${GROK_AGENT_KIND}:`)) return undefined;
  const separator = id.indexOf("@");
  if (separator < 0) return { profileId: id, scope: "" };
  const suffix = id.slice(separator + 1);
  if (suffix === "native") return { profileId: id.slice(0, separator), scope: "Windows" };
  if (!suffix.startsWith("wsl:")) return undefined;
  try {
    const distro = decodeURIComponent(suffix.slice(4));
    return distro ? { profileId: id.slice(0, separator), scope: `WSL: ${distro}` } : undefined;
  } catch {
    return undefined;
  }
}
