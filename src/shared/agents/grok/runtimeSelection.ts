import { msg } from "../../messages";
import type {
  ProviderRuntimeSelection,
  ProviderRuntimeSelectionPolicy,
} from "../../providerRuntimeSelection";

export const GROK_AGENT_KIND = "grok";
export const LEGACY_GROK_SDK_AGENT_KIND = "cursor";
export const GROK_SDK_RUNTIME_VARIANT = "sdk";
export const GROK_SDK_SESSION_PREFIX = "sdk:";
const RETIRED_RUNTIME_VARIANT = "retired";
const UNRESUMABLE_HISTORY_VARIANT = "history-without-session";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Map the old provider identity while keeping the profile suffix verbatim. */
export function legacyGrokSdkTarget(kind: string): string | undefined {
  if (kind === LEGACY_GROK_SDK_AGENT_KIND || kind.startsWith(`${LEGACY_GROK_SDK_AGENT_KIND}:`)) {
    return `${GROK_AGENT_KIND}${kind.slice(LEGACY_GROK_SDK_AGENT_KIND.length)}`;
  }
  return undefined;
}

/** Mark old selections explicitly so an unsupported resume cannot fall through to ACP. */
export function migrateLegacyGrokSdkSelection<
  T extends {
    agentKind: string;
    config: object;
    sessionRef?: { providerSessionId?: string | undefined } | undefined;
  },
>(selection: T, hasSavedHistory = false): T {
  const agentKind = legacyGrokSdkTarget(selection.agentKind);
  if (!agentKind) return selection;
  const runtimeVariant = selection.sessionRef
    ? selection.sessionRef.providerSessionId?.startsWith(GROK_SDK_SESSION_PREFIX)
      ? GROK_SDK_RUNTIME_VARIANT
      : RETIRED_RUNTIME_VARIANT
    : hasSavedHistory
      ? UNRESUMABLE_HISTORY_VARIANT
      : GROK_SDK_RUNTIME_VARIANT;
  const config = { ...selection.config, runtimeVariant } as Record<string, unknown>;
  const binding = config.selectionBinding;
  if (
    isRecord(binding) &&
    binding.version === 1 &&
    isRecord(binding.owner) &&
    binding.owner.agentKind === selection.agentKind
  ) {
    config.selectionBinding = { ...binding, owner: { ...binding.owner, agentKind } };
  }
  return {
    ...selection,
    agentKind,
    config,
  } as T;
}

function isGrokRuntimeKind(kind: string): boolean {
  return kind === GROK_AGENT_KIND || kind.startsWith(`${GROK_AGENT_KIND}:`);
}

export function isGrokSdkSelection(
  input: Pick<ProviderRuntimeSelection, "agentKind" | "config">,
): boolean {
  return (
    isGrokRuntimeKind(input.agentKind) && input.config.runtimeVariant === GROK_SDK_RUNTIME_VARIANT
  );
}

function grokSavedRuntimeRefusal(input: ProviderRuntimeSelection): string | undefined {
  if (!isGrokRuntimeKind(input.agentKind)) return undefined;
  if (input.config.runtimeVariant === UNRESUMABLE_HISTORY_VARIANT)
    return "This Cursor thread has saved history without a session reference. Start a new Grok Build thread.";
  if (input.config.runtimeVariant === RETIRED_RUNTIME_VARIANT)
    return "This session belongs to the retired Cursor CLI or ACP runtime and cannot be resumed.";
  return undefined;
}

function grokRuntimeLaunchRefusal(input: ProviderRuntimeSelection): string | undefined {
  if (!isGrokRuntimeKind(input.agentKind)) return undefined;
  const variant = input.config.runtimeVariant;
  const savedRefusal = grokSavedRuntimeRefusal(input);
  if (savedRefusal) return savedRefusal;
  if (variant !== undefined && !["cli", "acp", GROK_SDK_RUNTIME_VARIANT].includes(variant))
    return msg("grok.runtimeUnavailable");
  if (variant === GROK_SDK_RUNTIME_VARIANT && input.presentationMode === "terminal")
    return msg("cursor.terminalUnavailable");
  return undefined;
}

function normalizeGrokRuntimeSelection<T extends ProviderRuntimeSelection>(input: T): T {
  const selection = migrateLegacyGrokSdkSelection(input);
  if (!isGrokRuntimeKind(selection.agentKind)) return selection;
  const selectedVariant = selection.config.runtimeVariant;
  if (grokSavedRuntimeRefusal(selection)) return selection;
  const ref = selection.sessionRef?.providerSessionId;
  const runtimeVariant = ref
    ? ref.startsWith(GROK_SDK_SESSION_PREFIX)
      ? GROK_SDK_RUNTIME_VARIANT
      : selection.presentationMode === "terminal"
        ? "cli"
        : "acp"
    : selectedVariant;
  const presentationMode =
    selection.presentationMode ??
    (runtimeVariant === GROK_SDK_RUNTIME_VARIANT || runtimeVariant === "acp" ? "gui" : undefined);
  if (runtimeVariant === selectedVariant && presentationMode === selection.presentationMode)
    return selection;
  return {
    ...selection,
    config: { ...selection.config, ...(runtimeVariant ? { runtimeVariant } : {}) },
    ...(presentationMode ? { presentationMode } : {}),
  };
}

export const grokRuntimeSelectionPolicy: ProviderRuntimeSelectionPolicy = {
  normalize: normalizeGrokRuntimeSelection,
  pinsSavedSession: (kind) => isGrokRuntimeKind(kind) || legacyGrokSdkTarget(kind) !== undefined,
  refusal: grokRuntimeLaunchRefusal,
  savedRefusal: grokSavedRuntimeRefusal,
};
