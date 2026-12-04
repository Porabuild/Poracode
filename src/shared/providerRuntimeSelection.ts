import { grokRuntimeSelectionPolicy } from "./agents/grok/runtimeSelection";
import type { SessionRef, ThreadPresentationMode } from "./contracts/common";

export interface ProviderRuntimeSelection {
  agentKind: string;
  config: { runtimeVariant?: string | undefined };
  sessionRef?: SessionRef | undefined;
  presentationMode?: ThreadPresentationMode | undefined;
}

export interface ProviderRuntimeSelectionPolicy {
  normalize<T extends ProviderRuntimeSelection>(input: T): T;
  pinsSavedSession(kind: string): boolean;
  refusal(input: ProviderRuntimeSelection): string | undefined;
  savedRefusal?(input: ProviderRuntimeSelection): string | undefined;
}

// Explicit registration. Provider modules own legacy names, reference formats,
// runtime IDs, and presentation defaults.
const policies: readonly ProviderRuntimeSelectionPolicy[] = [grokRuntimeSelectionPolicy];

export function normalizeProviderRuntimeSelection<T extends ProviderRuntimeSelection>(input: T): T {
  return policies.reduce((selection, policy) => policy.normalize(selection), input);
}

export function pinnedProviderRuntimeSelection<T extends ProviderRuntimeSelection>(
  input: T | undefined,
): (T & { sessionRef: SessionRef }) | undefined {
  if (!input?.sessionRef || !policies.some((policy) => policy.pinsSavedSession(input.agentKind)))
    return undefined;
  return normalizeProviderRuntimeSelection({ ...input, sessionRef: input.sessionRef });
}

export function resolveProviderRuntimeStart<T extends ProviderRuntimeSelection>(
  draft: T,
  saved?: ProviderRuntimeSelection,
  allowProviderSwitch = false,
): { selection: T; refusal: string | undefined; ownerChanged: boolean } {
  const requested = normalizeProviderRuntimeSelection(draft);
  const freshProviderSwitch =
    allowProviderSwitch &&
    requested.sessionRef === undefined &&
    saved !== undefined &&
    normalizeProviderRuntimeSelection(saved).agentKind !== requested.agentKind;
  const savedRefusal =
    saved && !freshProviderSwitch ? savedProviderRuntimeRefusal(saved) : undefined;
  if (savedRefusal) return { selection: requested, refusal: savedRefusal, ownerChanged: false };
  const pinned = allowProviderSwitch ? undefined : pinnedProviderRuntimeSelection(saved);
  if (pinned && pinned.agentKind !== requested.agentKind) {
    return {
      selection: requested,
      refusal: "The saved session must resume on its original provider.",
      ownerChanged: true,
    };
  }
  const savedVariant =
    !allowProviderSwitch && saved?.agentKind === requested.agentKind
      ? saved.config.runtimeVariant
      : undefined;
  const selection = pinned
    ? normalizeProviderRuntimeSelection({
        ...requested,
        config: {
          ...requested.config,
          ...(pinned.config.runtimeVariant ? { runtimeVariant: pinned.config.runtimeVariant } : {}),
        },
        sessionRef: pinned.sessionRef,
        ...(pinned.presentationMode ? { presentationMode: pinned.presentationMode } : {}),
      })
    : savedVariant !== undefined && requested.config.runtimeVariant === undefined
      ? normalizeProviderRuntimeSelection({
          ...requested,
          config: { ...requested.config, runtimeVariant: savedVariant },
        })
      : requested;
  return { selection, refusal: providerRuntimeSelectionRefusal(selection), ownerChanged: false };
}

export function savedProviderRuntimeRefusal(input: ProviderRuntimeSelection): string | undefined {
  const selection = normalizeProviderRuntimeSelection(input);
  for (const policy of policies) {
    const refusal = policy.savedRefusal?.(selection);
    if (refusal) return refusal;
  }
  return undefined;
}

export function providerRuntimeSelectionRefusal(
  input: ProviderRuntimeSelection,
): string | undefined {
  for (const policy of policies) {
    const refusal = policy.refusal(input);
    if (refusal) return refusal;
  }
  return undefined;
}

export function assertProviderRuntimeSelection(input: ProviderRuntimeSelection): void {
  const refusal = providerRuntimeSelectionRefusal(input);
  if (refusal) throw new Error(refusal);
}
