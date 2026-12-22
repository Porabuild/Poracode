import type { MessageDescriptor } from "@lingui/core";
import type { UsageSnapshot } from "@poracode/agents-usage/types";
import { i18n } from "@/renderer/i18n/i18n";
import type { SplitHtmlVisualFileReferences } from "../thread/ChatPane/parts/items/htmlVisualFileReference";
import {
  baseAgentKind,
  stripAgentProfileBasePrefix,
  type AgentCapability,
  type AgentInstanceConfig,
  type ProjectLocation,
} from "@/shared/contracts";

export interface ProviderMarkdownImageRootsInput {
  agentKind?: string;
  managedProfileNamespace?: string;
  sessionId?: string;
  projectLocation: ProjectLocation;
  /**
   * Home directory of the machine the thread's host runs on. Absent when the
   * host does not expose one (a host on another machine), in which case roots
   * under the home directory cannot be resolved.
   */
  homeDir?: string;
}

export interface RendererProviderManifest {
  /** Preserve surface labels and persisted visibility keys from before named runtimes. */
  legacyTerminalRuntimeLabel?: string;
  /** Show all supported presentations together in the new-thread model picker. */
  offerAllPresentationModesInPicker?: boolean;
  /** Group named runtime choices beneath a single provider heading in model pickers. */
  groupPickerRuntimes?: boolean;
  /** Place declared sub-provider sections before ungrouped models, separated by a Models heading. */
  showSubProvidersBeforeUngrouped?: boolean;
  /** Retired adapter kinds hidden from new picks and redirected in Settings. */
  retiredPickerKinds?: readonly string[];
  /** Default GUI runtime variant for statuses without an explicit variant. */
  legacyGuiRuntimeVariant?: string;
  /** Default Fast preference when the user has not saved one. */
  defaultFastEnabled?: boolean;
  /** Interpret a saved provider model selection using the current catalog. */
  normalizeModelConfig?: <T extends { model?: string | undefined; fast?: boolean | undefined }>(
    config: T,
    models: readonly { id: string }[],
  ) => T & { fast?: boolean | undefined };
  /**
   * Project a live session catalog onto the composer. The session inventory
   * replaces the detection model list; a provider that represents one
   * advertised model with another composer control folds that model back out
   * here so an active thread keeps the same controls as a new thread.
   */
  projectComposerCapabilities?: (capabilities: AgentCapability) => AgentCapability;
  kind: string;
  label: MessageDescriptor;
  /** Shared discovery/model-picker order. */
  order: number;
  /** Optional override for automatic utility tasks; otherwise `order` applies. */
  utilityOrder?: number;
  /** Profile status labels begin with the full provider label before the account name. */
  profileLabelUsesProviderName?: boolean;
  /** Validate and label an instance whose usage can be collected independently. */
  profileUsageLabel?: (instance: AgentInstanceConfig) => string | undefined;
  /** Billing collector shared by this provider's default account; otherwise its own kind. */
  usageProviderId?: string;
  /** Optional account-specific heading for usage supplied by another service. */
  usageLabel?: (snapshot: UsageSnapshot) => string | undefined;
  /** Provider-owned roots for relative image paths emitted in transcript markdown. */
  resolveMarkdownImageRoots?: (
    input: ProviderMarkdownImageRootsInput,
  ) => readonly string[] | undefined;
  /**
   * Rewrite provider-native blocks a transcript can still carry (vendor task
   * reports, system-message envelopes) into plain markdown before chat renders
   * it. Shared chat code applies this blindly; the provider owns the format.
   */
  formatTranscriptMarkdown?: (text: string) => string;
  /** Decode provider-authored references to workspace HTML previews in assistant text. */
  splitHtmlVisualFileReferences?: SplitHtmlVisualFileReferences;
}

const manifestModules = import.meta.glob<RendererProviderManifest>("./*/manifest.ts", {
  eager: true,
  import: "default",
});

function assertRank(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${name} provider rank: ${String(value)}`);
  }
}

function loadProviderManifests(): RendererProviderManifest[] {
  const manifests = Object.entries(manifestModules).map(([path, manifest]) => {
    const directory = /^\.\/([^/]+)\/manifest\.ts$/u.exec(path)?.[1];
    if (!directory || directory !== manifest.kind) {
      throw new Error(
        `Provider manifest kind ${manifest.kind} does not match its directory ${directory ?? path}`,
      );
    }
    assertRank("default", manifest.order);
    if (manifest.utilityOrder !== undefined) assertRank("utility", manifest.utilityOrder);
    return Object.freeze({ ...manifest });
  });

  const kinds = new Set<string>();
  const defaultRanks = new Set<number>();
  const utilityRanks = new Set<number>();
  for (const manifest of manifests) {
    if (kinds.has(manifest.kind)) throw new Error(`Duplicate provider kind: ${manifest.kind}`);
    if (defaultRanks.has(manifest.order)) {
      throw new Error(`Duplicate provider default rank: ${manifest.order}`);
    }
    const utilityRank = manifest.utilityOrder ?? manifest.order;
    if (utilityRanks.has(utilityRank)) {
      throw new Error(`Duplicate provider utility rank: ${utilityRank}`);
    }
    kinds.add(manifest.kind);
    defaultRanks.add(manifest.order);
    utilityRanks.add(utilityRank);
  }
  return manifests;
}

const manifests = loadProviderManifests();
const manifestByKind = new Map(manifests.map((manifest) => [manifest.kind, manifest]));
const UNKNOWN_PROVIDER_RANK = Number.MAX_SAFE_INTEGER;

const canonicalKindByRetiredKind = new Map(
  manifests.flatMap(({ kind, retiredPickerKinds }) =>
    (retiredPickerKinds ?? []).map((retired) => [retired, kind] as const),
  ),
);

export function isRetiredPickerKind(kind: string): boolean {
  return canonicalKindByRetiredKind.has(baseAgentKind(kind));
}

/** Resolve retired Settings links while preserving their profile suffix. */
export function canonicalSettingsAgentKind(kind: string): string {
  const base = baseAgentKind(kind);
  const canonical = canonicalKindByRetiredKind.get(base);
  return canonical ? `${canonical}${kind.slice(base.length)}` : kind;
}

export function getProviderManifest(kind: string): RendererProviderManifest | undefined {
  return manifestByKind.get(baseAgentKind(kind));
}

/** Display the account name under its provider, including profiles of a renamed provider. */
export function providerProfileDisplayName(label: string, kind: string): string {
  const trimmed = label.trim();
  const manifest =
    getProviderManifest(kind) ?? getProviderManifest(canonicalSettingsAgentKind(kind));
  const providerName = manifest ? i18n._(manifest.label) : undefined;
  const hasProviderPrefix = providerName
    ? trimmed.toLowerCase().startsWith(`${providerName.toLowerCase()} `)
    : false;
  const byProvider =
    hasProviderPrefix && providerName ? trimmed.slice(providerName.length + 1).trim() : undefined;
  if (manifest?.profileLabelUsesProviderName && byProvider) return byProvider;
  const byDriver = stripAgentProfileBasePrefix(trimmed, kind);
  return byDriver !== trimmed ? byDriver : byProvider || trimmed;
}

export function getProviderManifests(): RendererProviderManifest[] {
  return manifests.toSorted((left, right) => left.order - right.order);
}

export function getProviderModelPickerRank(kind: string): number {
  return getProviderManifest(kind)?.order ?? UNKNOWN_PROVIDER_RANK;
}

export function getProviderUtilityRank(kind: string): number {
  const manifest = getProviderManifest(kind);
  return manifest ? (manifest.utilityOrder ?? manifest.order) : UNKNOWN_PROVIDER_RANK;
}
