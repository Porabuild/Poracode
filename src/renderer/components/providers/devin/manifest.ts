import { msg } from "@lingui/core/macro";
import type { AgentCapability } from "@/shared/contracts";
import { projectModelFamilies } from "@/shared/modelFamilySelection";
import type { RendererProviderManifest } from "../providerManifest";

function isDevinSweModel(id: string, label: string): boolean {
  const idLower = id.toLowerCase();
  const labelLower = label.toLowerCase();
  if (label.includes(" + ") || labelLower.trimStart().startsWith("fusion")) {
    return false;
  }
  return (
    idLower === "swe" ||
    idLower.startsWith("swe-") ||
    labelLower.startsWith("swe-") ||
    labelLower.startsWith("swe ")
  );
}

function sameRecord(
  a: Readonly<Record<string, string>> | undefined,
  b: Readonly<Record<string, string>>,
): boolean {
  if (!a) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of bKeys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function projectDevinComposerCapabilities(capabilities: AgentCapability): AgentCapability {
  const excludedIds = new Set<string>(["adaptive"]);
  const families = projectModelFamilies(capabilities);
  for (const family of families) {
    if (family.label === "Fusion" || family.selectors.length === 2) {
      excludedIds.add(family.model);
      for (const member of family.members) excludedIds.add(member.model);
    }
  }

  const modelSubProvider: Record<string, string> = {};
  for (const family of families) {
    if (family.selectors.length !== 0) continue;
    if (excludedIds.has(family.model) || !isDevinSweModel(family.model, family.label)) continue;
    modelSubProvider[family.model] = "swe";
    for (const member of family.members) {
      if (!excludedIds.has(member.model)) modelSubProvider[member.model] = "swe";
    }
  }
  for (const model of capabilities.models) {
    if (excludedIds.has(model.id) || model.id in modelSubProvider) continue;
    if (isDevinSweModel(model.id, model.label)) modelSubProvider[model.id] = "swe";
  }

  if (Object.keys(modelSubProvider).length === 0) {
    if (capabilities.subProviders === undefined && capabilities.modelSubProvider === undefined) {
      return capabilities;
    }
    const {
      subProviders: _subProviders,
      modelSubProvider: _modelSubProvider,
      ...rest
    } = capabilities;
    return rest;
  }
  if (
    capabilities.subProviders?.length === 1 &&
    capabilities.subProviders[0]?.id === "swe" &&
    capabilities.subProviders[0]?.label === "SWE" &&
    sameRecord(capabilities.modelSubProvider, modelSubProvider)
  ) {
    return capabilities;
  }
  return {
    ...capabilities,
    subProviders: [{ id: "swe", label: "SWE" }],
    modelSubProvider,
  };
}

export default {
  kind: "devin",
  label: msg`Devin`,
  order: 48,
  showSubProvidersBeforeUngrouped: true,
  projectComposerCapabilities: projectDevinComposerCapabilities,
  // Fast doubles Devin's cost, so it stays opt-in on fresh picks.
  defaultFastEnabled: false,
} satisfies RendererProviderManifest;
