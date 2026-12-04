import { LEGACY_GROK_SDK_AGENT_KIND } from "@/shared/agents/grok/runtimeSelection";
import { createModelVariant } from "@/shared/modelVariant";
import { msg } from "@lingui/core/macro";
import { resolveGrokSessionDir, resolveManagedGrokSessionHome } from "@/shared/grokSessionMedia";
import type { RendererProviderManifest } from "../providerManifest";

const grokFastVariant = createModelVariant("-build-fast");

export default {
  kind: "grok",
  defaultFastEnabled: false,
  normalizeModelConfig: grokFastVariant.normalizeConfig,
  // Grok advertises Fast as `*-build-fast`. Detection folds it into the Fast
  // toggle; the live session catalog lists the sibling again.
  projectComposerCapabilities: (capabilities) => grokFastVariant.foldCapabilities(capabilities),
  label: msg`Grok Build`,
  profileLabelUsesProviderName: true,
  offerAllPresentationModesInPicker: true,
  groupPickerRuntimes: true,
  retiredPickerKinds: [LEGACY_GROK_SDK_AGENT_KIND],
  legacyGuiRuntimeVariant: "acp",
  order: 40,
  resolveMarkdownImageRoots: ({
    agentKind,
    sessionId,
    projectLocation,
    homeDir,
    managedProfileNamespace,
  }) => {
    if (!sessionId || !homeDir || sessionId.startsWith("sdk:")) return undefined;
    const profileId = agentKind?.startsWith("grok:") ? agentKind.slice("grok:".length) : undefined;
    const grokHome =
      profileId && projectLocation.kind !== "wsl"
        ? resolveManagedGrokSessionHome(homeDir, managedProfileNamespace, profileId)
        : undefined;
    if (profileId !== undefined && !grokHome) return undefined;
    const sessionDir = resolveGrokSessionDir({
      projectLocation,
      sessionId,
      homeDir,
      ...(grokHome ? { grokHome } : {}),
    });
    return sessionDir ? [sessionDir] : undefined;
  },
} satisfies RendererProviderManifest;
