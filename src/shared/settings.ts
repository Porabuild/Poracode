import { z } from "zod";
import { helperBackendSchema } from "./experimentalRuntime";
import { DEFAULT_TELEMETRY_CONSENT } from "./telemetryConsent";
import { defaultMemorySettings, memorySettingsSchema } from "./memory";
import { settingsUnknownRecordSchema } from "./settingsNormalizationSchemas";
import { allUsageProviderDescriptors } from "@poracode/agents-usage/providers";
import { customThemesSchema } from "./customThemes";
import {
  agentInstanceConfigMapSchema,
  installedAcpRegistryAgentSchema,
  builtInMcpDisabledToolsSchema,
  builtInMcpServerDisabledSchema,
  gitReviewModeSchema,
  prCreateModeSchema,
  commitDefaultActionSchema,
  newThreadModeSchema,
  notificationFilterSchema,
  prAutomationModeSchema,
  prMergeMethodSchema,
  providerDraftConfigSchema,
  stripUnrecognizedThreadConfigMode,
  terminalPositionSchema,
  themeModeSchema,
  threadPresentationModeSchema,
  threadRemoveActionSchema,
  worktreeStorageModeSchema,
  mcpServerListSchema,
  installedPluginsSchema,
  workspaceListSchema,
} from "./contracts";
import {
  defaultMachineScopeModes,
  machineScopeModesSchema,
  machineSettingsEntrySchema,
} from "./machineSettings";
import {
  DEFAULT_HOST_RESOURCE_ADMISSION_SETTINGS,
  hostResourceAdmissionSettingsSchema,
} from "./hostResourceAdmission";
import { parseMachineKey } from "./machines";
import { DEFAULT_SEARCH_EXCLUDE } from "./searchExclude";
import { modelSelectionSchema } from "./selectionBinding.schemas.ts";
import { AI_LANGUAGE_VALUES, LOCALE_SETTING_VALUES } from "./locale";
import {
  MAX_SAVED_CREWS,
  normalizeCrewRoles,
  normalizeCrewSelection as normalizeCrewRuntimeSelection,
  savedCrewSchema,
  type SavedCrew,
} from "./crew";
import { migrateSharedSettingsValues } from "./settingsMigrations";

/**
 * First-class agent kind the legacy Antigravity ACP alias
 * (`LEGACY_ANTIGRAVITY_ACP_KIND`) is rewritten onto during settings load.
 * Exported for `settingsMigrations`, which owns that alias rewrite.
 */
export const ANTIGRAVITY_AGENT_KIND = "antigravity";

export const WINDOWS_SHELL_AUTO = "auto";
export const WINDOWS_SHELL_ARGUMENTS_MAX = 8_192;
export const windowsShellKindSchema = z.enum(["pwsh", "powershell", "cmd"]);
export type WindowsShellKind = z.infer<typeof windowsShellKindSchema>;

export const availableWindowsShellSchema = z.object({
  path: z.string().min(1),
  kind: windowsShellKindSchema,
  /** Product/folder version when known, e.g. "7.2" or "7.6.1". */
  version: z.string().optional(),
});
export type AvailableWindowsShell = z.infer<typeof availableWindowsShellSchema>;
export const availableWindowsShellListSchema = z.array(availableWindowsShellSchema);

const modelPickerEntrySchema = z.object({
  agentKind: z.string().min(1),
  modelId: z.string().min(1),
  presentationMode: threadPresentationModeSchema.default("terminal"),
  runtimeVariant: z.string().min(1).optional(),
  // Optional history metadata: legacy entries retain their existing list order.
  lastUsedAt: z.number().int().nonnegative().optional(),
});

export function modelPickerEntryIdentity(
  entry: Pick<
    z.infer<typeof modelPickerEntrySchema>,
    "agentKind" | "modelId" | "presentationMode" | "runtimeVariant"
  >,
): string {
  return JSON.stringify([
    entry.agentKind,
    entry.modelId,
    entry.presentationMode,
    entry.runtimeVariant ?? "",
  ]);
}

export const agentSelectionUsageEntrySchema = z.object({
  agentKind: z.string().min(1),
  modelId: z.string().min(1),
  effort: z.string().optional(),
  fast: z.boolean().default(false),
  count: z.number().int().positive(),
  lastUsedAt: z.number().int().nonnegative(),
});
export type AgentSelectionUsageEntry = z.infer<typeof agentSelectionUsageEntrySchema>;

export const providerModelPreferenceSchema = z.object({
  effort: z.string().optional(),
  fast: z.boolean().optional(),
});
export type ProviderModelPreference = z.infer<typeof providerModelPreferenceSchema>;

export const MAX_CROSSAGENT_ROUTING_OVERRIDES = 100;
export const MAX_CROSSAGENT_SELECTION_VALUE_LENGTH = 256;

export const crossagentSelectionUsageEntrySchema = agentSelectionUsageEntrySchema.extend({
  /** Normalized task classifications supplied by the calling agent. */
  tags: z.array(z.string().min(1).max(32)).max(5).optional(),
  /**
   * Fields the caller actually supplied. Missing on legacy entries, which are
   * treated as fully explicit to preserve their existing ranking behavior.
   */
  explicitFields: z
    .object({
      provider: z.boolean(),
      model: z.boolean(),
      effort: z.boolean(),
      fast: z.boolean(),
    })
    .optional(),
});
export type CrossagentSelectionUsageEntry = z.infer<typeof crossagentSelectionUsageEntrySchema>;

export const crossagentSelectionUsageEntryKeySchema = crossagentSelectionUsageEntrySchema
  .pick({
    agentKind: true,
    modelId: true,
    effort: true,
    fast: true,
    tags: true,
    explicitFields: true,
  })
  .extend({
    agentKind: z.string().min(1).max(MAX_CROSSAGENT_SELECTION_VALUE_LENGTH),
    modelId: z.string().min(1).max(MAX_CROSSAGENT_SELECTION_VALUE_LENGTH),
    fast: z.boolean(),
  });
export type CrossagentSelectionUsageEntryKey = z.infer<
  typeof crossagentSelectionUsageEntryKeySchema
>;

export const crossagentRoutingSelectionSchema = z.object({
  runtimeVariant: z.string().min(1).max(64).optional(),
  agentKind: z.string().min(1).max(MAX_CROSSAGENT_SELECTION_VALUE_LENGTH),
  modelId: z.string().min(1).max(MAX_CROSSAGENT_SELECTION_VALUE_LENGTH).optional(),
  effort: z.string().min(1).max(MAX_CROSSAGENT_SELECTION_VALUE_LENGTH).optional(),
  fast: z.boolean().optional(),
});
export type CrossagentRoutingSelection = z.infer<typeof crossagentRoutingSelectionSchema>;

export const crossagentRoutingOverrideSchema = z.object({
  tags: z.array(z.string().min(1).max(32)).min(1).max(5),
  ...crossagentRoutingSelectionSchema.shape,
  fallbacks: z.array(crossagentRoutingSelectionSchema).max(3).optional(),
  retryMode: z.enum(["startup", "any-failure"]).optional(),
  updatedAt: z.number().int().nonnegative(),
});
export type CrossagentRoutingOverride = z.infer<typeof crossagentRoutingOverrideSchema>;

/**
 * Cache entry recording whether a given agent supports the **CLI hook plugin**
 * path for status detection on this machine. Keyed by `AgentKind` (and for
 * WSL, by distro) in `agentHookSupport`. The cache is invalidated when ANY of
 * `agentBinaryVersion` / `pluginVersion` / `protocolVersion` change, or when
 * `process.platform` differs from the last recorded value (avoids carrying a
 * stale `supportsL1=true` verdict to a machine where the plugin isn't
 * installed). The JSON field name `supportsL1` is historical.
 */
export const agentHookSupportEntrySchema = z.object({
  agentBinaryVersion: z.string(),
  pluginVersion: z.string(),
  protocolVersion: z.number().int().min(1),
  platform: z.string(),
  verifiedAt: z.string(),
  supportsL1: z.boolean(),
});
export type AgentHookSupportEntry = z.infer<typeof agentHookSupportEntrySchema>;

export const browserLinkOpenTargetSchema = z.enum(["internal", "system"]);
export type BrowserLinkOpenTarget = z.infer<typeof browserLinkOpenTargetSchema>;

export const browserLinkPresentationModeSchema = z.enum(["panel", "overlay"]);
export type BrowserLinkPresentationMode = z.infer<typeof browserLinkPresentationModeSchema>;

export const followUpBehaviorSchema = z.enum(["steer", "queue"]);
export type FollowUpBehavior = z.infer<typeof followUpBehaviorSchema>;

export const chatWidthSchema = z.enum(["standard", "wide", "full"]);
export type ChatWidth = z.infer<typeof chatWidthSchema>;

export const uiDensitySchema = z.enum(["compact", "comfortable", "spacious"]);
export type UiDensity = z.infer<typeof uiDensitySchema>;

export const fontFamilySettingSchema = z
  .string()
  .max(256)
  // eslint-disable-next-line no-control-regex -- persisted family names must exclude Unicode control characters (C0, DEL, C1)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]*$/)
  .default("");

const browserSettingsSchema = z.object({
  /**
   * Gate for the MCP `eval` tool. When false (default) the tool
   * returns a "disabled" error to the agent. Off-by-default because eval
   * gives the agent arbitrary script execution in the embedded page.
   */
  allowEval: z.boolean().default(false),
  /**
   * Gate for the MCP `cookies` / `storage` tools. When
   * false (default) those tools refuse to operate. Off-by-default because
   * cookies can include session tokens; storage can include auth state.
   */
  allowDataAccess: z.boolean().default(false),
  /** Where target=_blank / popup links from the embedded browser are opened. */
  linkOpenTarget: browserLinkOpenTargetSchema.default("internal"),
  /** Where to reveal the embedded browser when opening links internally. */
  linkPresentationMode: browserLinkPresentationModeSchema.default("panel"),
});

export const audioTranscriptionModelSchema = z.preprocess(
  (value) =>
    value === "small" || value === "moonshine-tiny" || value === "moonshine-base" ? "tiny" : value,
  z.enum(["tiny", "base"]),
);
export type AudioTranscriptionModel = z.infer<typeof audioTranscriptionModelSchema>;

export const audioTranscriptionBackendSchema = z.enum(["transformers", "hex"]);
export type AudioTranscriptionBackend = z.infer<typeof audioTranscriptionBackendSchema>;

const audioSettingsSchema = z.object({
  /** Show the composer microphone button. */
  showVoiceInputButton: z.boolean().default(true),
  /** Empty string means the OS/browser default microphone. */
  microphoneDeviceId: z.string().default(""),
  /** Speech-to-text language code, for example "en", "es", or "fr". */
  transcriptionLanguage: z.string().default("en"),
  /** Model used for local composer dictation. */
  transcriptionModel: audioTranscriptionModelSchema.default("tiny"),
  /** Native Hex or the built-in Transformers.js voice backend. */
  transcriptionBackend: audioTranscriptionBackendSchema.default("transformers"),
  /** Native Hex model selected for voice input. */
  hexModel: z.string().min(1).default("parakeet_v3"),
  /** Prefer WebGPU acceleration for local speech-to-text when available. */
  useWebGpu: z.boolean().default(true),
});

export const usageDisplayModeSchema = z.enum(["used", "remaining"]);
export type UsageDisplayMode = z.infer<typeof usageDisplayModeSchema>;

const usageSettingsSchema = z.object({
  /** Auto-refresh provider usage on a background timer. */
  autoRefresh: z.boolean().default(true),
  /**
   * Default minutes between auto-refreshes, used for any provider without its
   * own `providerRefreshIntervals` override. Floored at 2 to respect provider
   * 429 limits.
   */
  refreshIntervalMinutes: z.number().int().min(2).max(120).default(5),
  /**
   * Per-provider auto-refresh cadence override (minutes), keyed by provider id.
   * A provider absent from this map uses the global `refreshIntervalMinutes`.
   * Values are floored at 2 (provider 429 limits) and capped at 120; the UI
   * removes a provider's entry to fall back to the default rather than storing 0.
   */
  providerRefreshIntervals: z.record(z.string(), z.number().int().min(2).max(120)).default({}),
  /**
   * Show estimated $ cost (reconstructed from local logs at public API rates).
   * Opt-in — it is meaningless for subscription/OAuth users.
   */
  showEstimatedCost: z.boolean().default(false),
  /** Show the per-provider usage circles in the sidebar (master toggle). */
  showInSidebar: z.boolean().default(true),
  /**
   * Provider ids whose sidebar circle the user hid individually. The provider is
   * still tracked and still shown in the usage panel — only its sidebar ring is
   * omitted. Gated under the `showInSidebar` master toggle.
   */
  sidebarHiddenProviders: z.array(z.string()).default([]),
  /** Provider ids the user turned OFF for usage tracking. Fresh installs start with Claude/Codex on. */
  disabledProviders: z.array(z.string()).default([]),
  /**
   * User-defined display order for providers in the usage panel. Providers not
   * in this list fall back to the built-in default order at the tail.
   */
  providerOrder: z.array(z.string()).default([]),
  /** Provider ids the user collapsed to a compact row in the usage panel. */
  collapsedProviders: z.array(z.string()).default([]),
  /**
   * For providers whose circle can show one of several ring groups (e.g.
   * Antigravity's Gemini vs Claude+GPT quota groups), the group key the user
   * picked, keyed by provider id. Absent = the provider's default (first) group.
   * Right-clicking the sidebar circle swaps this.
   */
  selectedRingGroups: z.record(z.string(), z.string()).default({}),
});
export type UsageSettings = z.infer<typeof usageSettingsSchema>;

const privacySettingsSchema = z.object({
  /**
   * Allowlisted product analytics events (docs/TELEMETRY.md). Opt-in: the
   * default keeps every install that never answered the first-run choice
   * silent, including settings files written before this field existed.
   */
  productAnalytics: z.boolean().default(false),
  /** Scrubbed crash diagnostics. Opt-in, independent of product analytics. */
  crashReports: z.boolean().default(false),
  /**
   * Native crash memory dumps (minidumps). A separate opt-in that requires
   * `crashReports`; files written before this field existed normalize to off,
   * so an old crash-report opt-in never grants raw memory consent.
   */
  nativeCrashDumps: z.boolean().default(false),
  /** The first-run telemetry choice was shown and answered (either way). */
  consentDecided: z.boolean().default(false),
});
export type PrivacySettings = z.infer<typeof privacySettingsSchema>;

export const DEFAULT_USAGE_ENABLED_PROVIDER_IDS = ["claude", "codex"] as const;
const DEFAULT_USAGE_ENABLED_PROVIDER_ID_SET = new Set<string>(DEFAULT_USAGE_ENABLED_PROVIDER_IDS);
export const DEFAULT_USAGE_DISABLED_PROVIDER_IDS = allUsageProviderDescriptors()
  .map((provider) => provider.id)
  .filter((id) => !DEFAULT_USAGE_ENABLED_PROVIDER_ID_SET.has(id));

export const SIDEBAR_SHORTCUT_IDS = ["pullRequests", "githubActions", "schedules"] as const;
const sidebarShortcutIdSchema = z.union([
  z.enum(SIDEBAR_SHORTCUT_IDS),
  z.templateLiteral(["settings:", z.string().min(1)]),
]);
export type SidebarShortcutId = z.infer<typeof sidebarShortcutIdSchema>;

/**
 * Every dock kind in default order: live work, then its result (changes and
 * where they live), then the one-line status rows, then the lists that grow
 * with the thread. Growing lists stay last so they never push the rest away.
 * Keep `crossagents`/`workflows` right after `agents` and `changes` right
 * before `info`; any other default stamps a newer settings document version
 * that older apps refuse to read.
 */
export const THREAD_DOCK_KINDS = [
  "vision",
  "goal",
  "plan",
  "agents",
  "crossagents",
  "workflows",
  "backgroundTasks",
  "changes",
  "info",
  "context",
  "usage",
  "images",
  "files",
  "artifacts",
] as const;
export type ThreadDockKind = (typeof THREAD_DOCK_KINDS)[number];
export const SPLIT_AGENT_THREAD_DOCK_KINDS = ["crossagents", "workflows"] as const;
const SPLIT_AGENT_THREAD_DOCK_KIND_SET: ReadonlySet<ThreadDockKind> = new Set(
  SPLIT_AGENT_THREAD_DOCK_KINDS,
);

/**
 * Conditions under which the desktop host keeps the system or screen awake.
 * Shared by `preventSleepWhen` and `preventScreenLockWhen`; an empty list means
 * never. "working" covers any working thread (Computer Use threads included),
 * "computer-use" an enabled or active Computer Use session on this host,
 * "remote-access" enabled remote access, and "always" any time Poracode runs.
 */
export const KEEP_AWAKE_CONDITIONS = [
  "working",
  "computer-use",
  "remote-access",
  "always",
] as const;
export type KeepAwakeCondition = (typeof KEEP_AWAKE_CONDITIONS)[number];

/** Removes duplicates and orders conditions canonically; "always" subsumes the rest. */
export function normalizeKeepAwakeConditions(
  conditions: readonly KeepAwakeCondition[],
): KeepAwakeCondition[] {
  if (conditions.includes("always")) return ["always"];
  return KEEP_AWAKE_CONDITIONS.filter((condition) => conditions.includes(condition));
}

export function normalizeSidebarShortcutOrder(
  order: readonly SidebarShortcutId[],
): SidebarShortcutId[] {
  const normalized = [...new Set(order)];
  for (const id of SIDEBAR_SHORTCUT_IDS) {
    if (!normalized.includes(id)) normalized.push(id);
  }
  return normalized;
}

/**
 * Whether `order` places the split agent docks (`crossagents`, `workflows`)
 * outside their default slots right after `agents`. Orders where they sit
 * contiguously after `agents` are losslessly representable in legacy V3/V4
 * settings files by omitting those two IDs on disk.
 */
export function threadDocksOrderRequiresV5(order: readonly ThreadDockKind[]): boolean {
  const normalized = normalizeThreadDocksOrder(order);
  const agentsIndex = normalized.indexOf("agents");
  return !(
    agentsIndex !== -1 &&
    normalized[agentsIndex + 1] === "crossagents" &&
    normalized[agentsIndex + 2] === "workflows"
  );
}

/**
 * Whether `order` places the `changes` dock outside its default slot right
 * before `info`. Orders where `changes` sits immediately before `info` are
 * losslessly representable in legacy V3/V4/V5 settings files by omitting it
 * on disk.
 */
export function threadDocksOrderRequiresV6(order: readonly ThreadDockKind[]): boolean {
  const normalized = normalizeThreadDocksOrder(order);
  const infoIndex = normalized.indexOf("info");
  return !(infoIndex > 0 && normalized[infoIndex - 1] === "changes");
}

/** Drops `changes` from a normalized order for V5 disk serialization. */
export function stripChangesThreadDock(order: readonly ThreadDockKind[]): ThreadDockKind[] {
  return normalizeThreadDocksOrder(order).filter((kind) => kind !== "changes");
}

/** Drops `crossagents`, `workflows`, and `changes` from a normalized order for V3/V4 disk serialization. */
export function stripSplitAgentThreadDocks(order: readonly ThreadDockKind[]): ThreadDockKind[] {
  return normalizeThreadDocksOrder(order).filter(
    (kind) => !SPLIT_AGENT_THREAD_DOCK_KIND_SET.has(kind) && kind !== "changes",
  );
}

export function normalizeThreadDocksOrder(order: readonly ThreadDockKind[]): ThreadDockKind[] {
  const normalized = [...new Set(order)];
  // Compatibility: orders saved before "crossagents" and "workflows" split
  // out of "agents" stay valid; insert them right after "agents" in default
  // order instead of appending them at the end.
  const agentsIndex = normalized.indexOf("agents");
  if (!normalized.includes("crossagents") && agentsIndex !== -1) {
    normalized.splice(agentsIndex + 1, 0, "crossagents");
  }
  if (!normalized.includes("workflows")) {
    if (agentsIndex !== -1) {
      const offset = normalized[agentsIndex + 1] === "crossagents" ? 2 : 1;
      normalized.splice(agentsIndex + offset, 0, "workflows");
    } else {
      const crossagentsIndex = normalized.indexOf("crossagents");
      if (crossagentsIndex !== -1) {
        normalized.splice(crossagentsIndex + 1, 0, "workflows");
      }
    }
  }
  // Compatibility: orders saved before the unversioned "artifacts" dock existed
  // stay valid; insert it beside the old combined "images" section instead
  // of appending it at the end. No settings version bump needed.
  if (!normalized.includes("artifacts") && normalized.includes("images")) {
    normalized.splice(normalized.indexOf("images") + 1, 0, "artifacts");
  }
  // Compatibility: orders saved before the unversioned "files" dock split out
  // of "artifacts" stay valid; insert it beside "artifacts" instead of
  // appending it at the end. No settings version bump needed.
  if (!normalized.includes("files") && normalized.includes("artifacts")) {
    normalized.splice(normalized.indexOf("artifacts"), 0, "files");
  }
  // Compatibility: orders saved before the unversioned "info" dock existed
  // stay valid; insert it beside the old combined "context" section instead
  // of appending it at the end. No settings version bump needed.
  if (!normalized.includes("info") && normalized.includes("context")) {
    normalized.splice(normalized.indexOf("context"), 0, "info");
  }
  // Compatibility: orders saved before the "changes" dock split out of "info"
  // stay valid; insert it immediately before "info". Moving it elsewhere
  // stamps V6 in settings_authority.
  if (!normalized.includes("changes") && normalized.includes("info")) {
    normalized.splice(normalized.indexOf("info"), 0, "changes");
  }
  for (const kind of THREAD_DOCK_KINDS) {
    if (!normalized.includes(kind)) normalized.push(kind);
  }
  return normalized;
}

const RETIRED_DEFAULT_ACTIVITY_DOCKS = [
  "goal",
  "plan",
  "agents",
  "crossagents",
  "workflows",
  "backgroundTasks",
] as const satisfies readonly ThreadDockKind[];
const RETIRED_DEFAULT_COLLECTION_DOCKS = [
  "images",
  "files",
  "artifacts",
] as const satisfies readonly ThreadDockKind[];
const RETIRED_DEFAULT_DETAIL_DOCKS = [
  "changes",
  "info",
  "context",
  "usage",
] as const satisfies readonly ThreadDockKind[];

/**
 * Normalized forms of the defaults shipped before collections moved last. Every
 * whole-document save stored the default explicitly, and normalization placed
 * the later `vision` dock differently depending on which default was on disk.
 */
const RETIRED_DEFAULT_THREAD_DOCK_ORDERS: readonly (readonly ThreadDockKind[])[] = [
  [
    "vision",
    ...RETIRED_DEFAULT_ACTIVITY_DOCKS,
    ...RETIRED_DEFAULT_COLLECTION_DOCKS,
    ...RETIRED_DEFAULT_DETAIL_DOCKS,
  ],
  [
    ...RETIRED_DEFAULT_ACTIVITY_DOCKS,
    "vision",
    ...RETIRED_DEFAULT_COLLECTION_DOCKS,
    ...RETIRED_DEFAULT_DETAIL_DOCKS,
  ],
  [
    ...RETIRED_DEFAULT_ACTIVITY_DOCKS,
    ...RETIRED_DEFAULT_COLLECTION_DOCKS,
    "vision",
    ...RETIRED_DEFAULT_DETAIL_DOCKS,
  ],
  [
    ...RETIRED_DEFAULT_ACTIVITY_DOCKS,
    ...RETIRED_DEFAULT_COLLECTION_DOCKS,
    ...RETIRED_DEFAULT_DETAIL_DOCKS,
    "vision",
  ],
  // The first default had none of the later docks, so they arrive in current order.
  [
    ...RETIRED_DEFAULT_ACTIVITY_DOCKS,
    "vision",
    ...RETIRED_DEFAULT_DETAIL_DOCKS,
    ...RETIRED_DEFAULT_COLLECTION_DOCKS,
  ],
];

/**
 * Normalizes a loaded order and moves an untouched retired default to the
 * current one. An order the user arranged is kept, even if it matches a retired
 * default.
 */
export function migrateThreadDocksOrder(
  order: readonly ThreadDockKind[],
  customized: boolean,
): ThreadDockKind[] {
  const normalized = normalizeThreadDocksOrder(order);
  if (customized) return normalized;
  const untouched = RETIRED_DEFAULT_THREAD_DOCK_ORDERS.some((retired) =>
    retired.every((kind, index) => kind === normalized[index]),
  );
  return untouched ? [...THREAD_DOCK_KINDS] : normalized;
}

export function reorderVisibleThreadDocks(
  order: readonly ThreadDockKind[],
  visibleOrder: readonly ThreadDockKind[],
  fromIndex: number,
  toIndex: number,
): ThreadDockKind[] {
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return [...order];
  const reorderedVisible = [...visibleOrder];
  const [moved] = reorderedVisible.splice(fromIndex, 1);
  if (!moved) return [...order];
  reorderedVisible.splice(toIndex, 0, moved);

  const visibleKinds = new Set(visibleOrder);
  let visibleIndex = 0;
  return order.map((kind) =>
    visibleKinds.has(kind) ? (reorderedVisible[visibleIndex++] ?? kind) : kind,
  );
}

export const sharedSettingsSchema = z.object({
  themeMode: themeModeSchema,
  /**
   * Selected app theme preset id (see `renderer/theme/themePresets`). The
   * matching light/dark variant is chosen by `themeMode`. Free-form string so
   * the catalog can grow without a schema bump; unknown ids fall back to the
   * base "default" theme at apply time.
   */
  themePreset: z.string(),
  customThemes: customThemesSchema,
  /**
   * UI language. `"system"` follows the OS/browser preferred language at
   * runtime (resolved by `resolveLocale`), mirroring `themeMode: "system"`.
   */
  locale: z.enum(LOCALE_SETTING_VALUES).default("system"),
  /**
   * Language for AI-generated git text (commit messages, PR title/description).
   * `"match-app"` follows the resolved UI `locale`; any other value pins a
   * specific language. Defaults to `"en"` so shared/team-facing artifacts stay
   * English regardless of the interface language. Thread titles and other
   * "conversation" text instead always follow the app language and are not
   * governed by this setting.
   */
  gitTextLanguage: z.enum(AI_LANGUAGE_VALUES).default("en"),
  terminalPosition: terminalPositionSchema,
  /** Absolute detected executable path, or "auto" for preferred-shell detection. */
  windowsShellPath: z.string(),
  /** PowerShell host used for internal commands and agent launch wrappers. */
  windowsInternalShellPath: z.string(),
  /** Additional argv passed directly to each interactive Windows shell. */
  windowsShellArguments: z.string().max(WINDOWS_SHELL_ARGUMENTS_MAX),
  commitGenProvider: z.string(),
  commitGenModel: z.string(),
  commitGenEffort: z.string(),
  /** Run commit-message generation in fast mode (Opus-only; ignored otherwise). */
  commitGenFast: z.boolean(),
  titleGenProvider: z.string(),
  titleGenModel: z.string(),
  titleGenEffort: z.string(),
  /** Run title generation in fast mode (Opus-only; ignored otherwise). */
  titleGenFast: z.boolean(),
  conflictResolverProvider: z.string(),
  conflictResolverModel: z.string(),
  conflictResolverEffort: z.string(),
  /** Launch the conflict-resolver session in fast mode (Opus-only; ignored otherwise). */
  conflictResolverFast: z.boolean(),
  /** Last model configuration used to judge an experiment. */
  experimentJudgeProvider: z.string(),
  experimentJudgeModel: z.string(),
  experimentJudgeEffort: z.string(),
  experimentJudgeFast: z.boolean(),
  /**
   * Where "Fix in Agent" opens the conflict-resolver thread: structured chat
   * (`gui`) or terminal-native (`terminal`). Defaults to `gui`. If the resolved
   * provider doesn't support the chosen mode, the consumer falls back to the
   * provider's default presentation mode.
   */
  conflictResolverPresentationMode: threadPresentationModeSchema,
  wslCommitGenProvider: z.string(),
  wslCommitGenModel: z.string(),
  wslCommitGenEffort: z.string(),
  wslCommitGenFast: z.boolean(),
  wslTitleGenProvider: z.string(),
  wslTitleGenModel: z.string(),
  wslTitleGenEffort: z.string(),
  wslTitleGenFast: z.boolean(),
  wslConflictResolverProvider: z.string(),
  wslConflictResolverModel: z.string(),
  wslConflictResolverEffort: z.string(),
  wslConflictResolverFast: z.boolean(),
  wslConflictResolverPresentationMode: threadPresentationModeSchema,
  /**
   * Canonical complete AI-utility selections, one per utility domain
   * (non-WSL and WSL commit/title/conflict-resolver plus the experiment
   * judge). Optional and defaultless on purpose: a present object is the sole
   * modern tuple (carrying `thinking`/`contextSize` and a recognized selection
   * binding that the legacy scalar triple could never hold); an absent field
   * keeps the legacy scalar siblings above as the conservative compatibility
   * read. There is no backfill — normalization and defaults never mint a
   * canonical object from scalar values, and a legacy scalar setter path owns
   * updating or revoking the matching object (later renderer lanes). These are
   * part of the settings containing-document guard: raw unsupported metadata
   * must be preserved, not silently rewritten (selectionBinding contract §5).
   */
  commitGenSelection: modelSelectionSchema.optional(),
  titleGenSelection: modelSelectionSchema.optional(),
  conflictResolverSelection: modelSelectionSchema.optional(),
  experimentJudgeSelection: modelSelectionSchema.optional(),
  wslCommitGenSelection: modelSelectionSchema.optional(),
  wslTitleGenSelection: modelSelectionSchema.optional(),
  wslConflictResolverSelection: modelSelectionSchema.optional(),
  /** Per-agent settings keyed by agent kind, then setting key. */
  agentSettings: z.record(z.string(), z.record(z.string(), z.union([z.boolean(), z.string()]))),
  /**
   * Lock state per machine-scopable settings domain. "synced" (the default)
   * keeps one global value for every machine; "per-machine" activates the
   * `machineSettings` overrides for that domain.
   */
  machineScopeModes: machineScopeModesSchema,
  /**
   * Sparse per-machine overrides keyed by `machineKey` ("local",
   * "local/wsl:<distro>", "remote:<desktopId>", …). Resolved against the
   * global values by the `effective*` helpers in `machineSettings.ts`.
   * Entries with unparseable machine keys are dropped on normalize.
   */
  machineSettings: z.record(z.string(), machineSettingsEntrySchema),
  /** Per-agent hidden model IDs keyed by agent kind. */
  hiddenModels: z.record(z.string(), z.array(z.string())),
  /** Agent kinds that the user has disabled (hidden from the agent picker). */
  disabledAgents: z.array(z.string()),
  /**
   * User-defined display order for providers in the model picker. Provider kinds not in this
   * list fall back to the built-in default order at the tail.
   */
  providerOrder: z.array(z.string()),
  /** User-installed registry agents keyed by ACP registry id. */
  acpRegistryInstalledAgents: z.record(z.string(), installedAcpRegistryAgentSchema),
  /**
   * ACP registry ids the user explicitly removed. A provider whose registry
   * artifact is auto-installed alongside its detected CLI must not resurrect it
   * on the next detection pass, so removal records an opt-out here and a later
   * explicit install clears it.
   */
  acpRegistryAutoInstallOptOuts: z.array(z.string()),
  /** User-registered agent instances, currently used by generic ACP registry installs. */
  agentInstances: agentInstanceConfigMapSchema,
  /** When true, the composer in terminal-native threads starts collapsed. */
  collapseTerminalComposer: z.boolean(),
  /** Default action for GUI messages sent while an agent is working. */
  followUpBehavior: followUpBehaviorSchema,
  /**
   * Show every provider permission mode in composer pickers. Off limits the
   * pickers to Auto and Trusted (plus a thread's current mode) and moves a
   * hidden provider default to Auto or Trusted for new composers; see
   * `src/shared/agents/permissionModes.ts`. Host-owned so paired clients follow it.
   */
  showAllPermissionModes: z.boolean(),
  /**
   * Where a thread's informational docks (goal, plan, agents, background
   * tasks) live: stacked above the composer, or in the right panel's Docks tab
   * with compact bubbles over the composer standing in for them. Images always
   * remain in the right panel.
   */
  threadDocksPlacement: z.enum(["composer", "right"]),
  /** User-defined order for right-panel docks and their composer bubbles. */
  threadDocksOrder: z.array(z.enum(THREAD_DOCK_KINDS)),
  /**
   * Whether the user arranged `threadDocksOrder`. Unset in files written before
   * this field existed; those keep any order that is not a retired default.
   */
  threadDocksOrderCustomized: z.boolean(),
  /**
   * Where a browser element-picker selection is delivered for a terminal-native
   * (CLI) thread. "ask" shows a chooser on pick (but a collapsed composer always
   * routes straight to the terminal); "terminal" always types it into the PTY
   * input line; "composer" always stages it in the composer attachment bar.
   */
  cliPickerTarget: z.enum(["ask", "terminal", "composer"]),
  /** Idle minutes before a hidden resumable thread is unloaded. 0 disables auto-unload. */
  staleThreadUnloadMinutes: z.number().int().min(0),
  /** Days a thread can stay marked done before it is auto-archived. 0 disables auto-archive. */
  autoArchiveDoneAfterDays: z.number().int().min(0),
  /** Terminal scrollback scroll speed multiplier. */
  scrollSpeed: z.number().int().min(1).max(10),
  /** Device-local installed family for every xterm surface. Empty uses the bundled fallback stack. */
  terminalFontFamily: fontFamilySettingSchema,
  /** Base font size for agent terminals. Auto-shrinks in narrow/short panes. */
  agentTerminalFontSize: z.number().int().min(8).max(20),
  /** Base font size for agent thread chat (GUI / ACP markdown surface), in px. */
  guiChatFontSize: z.number().int().min(8).max(20),
  /** Base font size for the dev terminal panel. Auto-shrinks in narrow/short panes. */
  terminalPanelFontSize: z.number().int().min(8).max(20),
  /**
   * Maximum width of the chat transcript and composer column. Device-local;
   * additive with no SETTINGS_DOCUMENT_VERSION bump.
   */
  chatWidth: chatWidthSchema,
  /**
   * Spacing density for the desktop interface (sidebar, settings, chat).
   * Device-local; additive with no SETTINGS_DOCUMENT_VERSION bump.
   */
  uiDensity: uiDensitySchema,
  /**
   * Percentage multiplier for hairline border contrast (80–140, 100 = theme default).
   * Device-local; additive with no SETTINGS_DOCUMENT_VERSION bump.
   */
  interfaceContrast: z.number().int().min(80).max(140),
  /**
   * Custom UI font family (`""` = bundled Geist, `"system"` = native system UI font,
   * or an installed family name). Device-local; additive with no version bump.
   */
  uiFontFamily: fontFamilySettingSchema,
  /**
   * Custom monospace font family for code blocks, inline code, and diffs (`""` = Geist Mono).
   * Device-local; additive with no version bump.
   */
  codeFontFamily: fontFamilySettingSchema,
  /**
   * Wrap long lines in chat code blocks and file diffs by default.
   * Device-local; additive with no version bump.
   */
  codeWordWrap: z.boolean(),
  /**
   * Conditions under which the desktop host prevents system sleep (the display
   * may still turn off). Any matching condition applies; empty means never.
   * Replaces the legacy `preventSleep` enum, which older releases still read.
   */
  preventSleepWhen: z.array(z.enum(KEEP_AWAKE_CONDITIONS)),
  /**
   * Conditions under which the desktop host keeps the display awake, which
   * also stops idle display sleep from triggering the OS idle screen lock.
   * Manual lock, lid close, and enforced lock policies still apply.
   */
  preventScreenLockWhen: z.array(z.enum(KEEP_AWAKE_CONDITIONS)),
  /** Register Poracode to launch automatically when the user signs in to Windows. */
  launchAtStartup: z.boolean(),
  /** Keep the main window hidden when Poracode is launched automatically at sign-in. */
  startMinimized: z.boolean(),
  /**
   * When true, closing the main window hides Poracode to the system tray
   * instead of quitting. The tray icon's Quit action (or Quit from the app
   * menu) still exits the process.
   */
  closeToTray: z.boolean(),
  /** Enable the desktop's remote access server for paired mobile/browser clients. */
  remoteAccessEnabled: z.boolean(),
  /**
   * Retired: Node ignored this flag. Keep older settings valid without
   * treating a stale value as an explicit choice for remoteAccessLanAllowed.
   */
  remoteAccessLanEnabled: z.boolean(),
  /** Allow local network connections when Remote Access is enabled. */
  remoteAccessLanAllowed: z.boolean(),
  /**
   * Advertise a Tailscale MagicDNS HTTPS URL for remote access. When enabled and
   * the local Tailscale daemon is healthy, the app runs `tailscale serve` to
   * reverse-proxy `https://<machine>.<tailnet>.ts.net` to the local remote-access
   * port and advertises that secure URL in pairing info. Desktop/server-lifecycle
   * only — deliberately excluded from the remote-editable settings subset.
   */
  remoteAccessTailscaleHttps: z.boolean(),
  /**
   * Custom advertised base URL (origin only, http/https) for remote access, e.g.
   * a Cloudflare named tunnel or reverse proxy. Empty means automatic. Desktop/
   * server-lifecycle only — never remotely writable.
   */
  remoteAccessAdvertisedUrl: z.string(),
  /** Default action for the thread remove button: archive or delete permanently. */
  threadRemoveAction: threadRemoveActionSchema,
  /**
   * Mark a worktree thread done as soon as its pull request is observed turning
   * merged. Only live transitions count — a PR already merged when the app
   * starts leaves the thread alone (the sidebar row offers a Done button).
   */
  autoMarkDoneOnPrMerge: z.boolean(),
  /** Default new-thread behaviour: full page or side-by-side panel. */
  newThreadMode: newThreadModeSchema,
  /** Show the projectless Home scope for OS-level agent sessions. */
  homeScopeEnabled: z.boolean(),
  /** Footer shortcuts hidden from both the expanded and collapsed sidebar. */
  sidebarHiddenShortcuts: z.array(sidebarShortcutIdSchema),
  /** Display order for shortcuts in the expanded and collapsed sidebar footer. */
  sidebarShortcutOrder: z.array(sidebarShortcutIdSchema),
  /**
   * Translucent ("liquid glass") sidebar. When on, the window uses a
   * native blur material where supported (macOS vibrancy, Windows 11 acrylic)
   * and an in-app translucent fallback elsewhere. Default on.
   */
  sidebarTranslucency: z.boolean(),
  /**
   * Use deterministic tinted colors for default project monogram badges (`false`
   * = neutral theme-matched tiles). Excluded from remote-v3 sync (device-local);
   * additive with no SETTINGS_DOCUMENT_VERSION bump.
   */
  colorfulProjectBadges: z.boolean(),
  /** Show the rotating news line below the full-page new-thread composer. */
  newsLineEnabled: z.boolean(),
  /** Include personal activity highlights (streaks, prompts, usage limits) in the news line. */
  newsLineActivity: z.boolean(),
  /**
   * Community promotions the user opened or closed. Each id hides that
   * promotion on every surface. Kept as plain strings so ids written by a
   * newer app survive normalization instead of resetting the whole list.
   */
  dismissedPromotions: z.array(z.string().min(1).max(64)).max(32),
  /**
   * Per-appearance override for the translucent sidebar's frosting: the alpha
   * (0–100) of the `--sidebar-glass-tint` content-background mix. Higher is more
   * frosted (holds the theme color); lower shows more of the blurred backdrop.
   * `null` keeps the built-in per-platform default (see styles.css). Applied
   * Windows-only — macOS vibrancy keeps its own tint.
   */
  sidebarGlassTint: z.object({
    light: z.number().int().min(0).max(100).nullable().default(null),
    dark: z.number().int().min(0).max(100).nullable().default(null),
  }),
  /** Automatically show the terminal panel when running commands or creating worktrees. */
  autoShowTerminalPanel: z.boolean(),
  /**
   * Locked Computer Use (macOS): the user's intent to let an active Computer
   * Use turn unlock this Mac behind an opaque guard. Installation status is
   * derived from the system, never stored here, and turning this on does not
   * install anything by itself: the desktop's local install call does. Not in
   * the remote-editable subset, and agents cannot write it through
   * app-controls.
   */
  computerUseLockedUse: z.boolean(),
  // Additive opt-in: older settings files normalize to false.
  computerUseLockedUseDimDisplay: z.boolean(),
  /**
   * Where git worktrees are created: under a global root (`global`) or nested in
   * each project at `<project>/.poracode/worktrees` (`project-relative`).
   */
  worktreeStorageMode: worktreeStorageModeSchema,
  /**
   * Custom global worktree root for native projects. Empty string = built-in
   * default (`~/.poracode/worktrees`). Only used when `worktreeStorageMode` is
   * `global`.
   */
  worktreeBasePath: z.string(),
  /**
   * Custom global worktree root for WSL projects (a Linux path). Empty string =
   * WSL default (`~/.poracode/worktrees` in the distro home). Only used when
   * `worktreeStorageMode` is `global`.
   */
  wslWorktreeBasePath: z.string(),
  /** Open git review as a right-side panel or a full page overlay. */
  gitReviewMode: gitReviewModeSchema,
  /**
   * Default "Create PR" action: open the dialog to edit details, or
   * auto-generate the summary and create the PR immediately. Doubles as the
   * sticky last-used choice for the Create PR split-button.
   */
  prCreateMode: prCreateModeSchema,
  /** Default automation applied to pull requests created from Poracode. */
  prAutomationDefault: prAutomationModeSchema,
  /**
   * Sticky last-used merge method. The PR split-button and automatic PR
   * merging share this setting so automation matches the user's choice.
   */
  prMergeMethod: prMergeMethodSchema,
  /**
   * Sticky last-used primary commit action for the commit split-button,
   * remembered across sessions so it defaults to whatever the user picked last.
   */
  commitDefaultAction: commitDefaultActionSchema,
  /** Per-provider last-used draft config (model, effort, mode, etc.). App-wide. */
  providerConfigs: z.record(z.string(), providerDraftConfigSchema),
  /** Per-provider and model effort/Fast choices. App-wide. */
  providerModelPreferences: z.record(
    z.string(),
    z.record(z.string(), providerModelPreferenceSchema),
  ),
  /**
   * Per-provider last-picked thread presentation mode (terminal vs gui chat).
   * Read by ThreadDraftView so a provider that supports both modes remembers
   * the user's previous choice.
   */
  lastPresentationModeByAgent: z.record(z.string(), threadPresentationModeSchema),
  /**
   * Last-used parent directory for the create-project folder picker, keyed by
   * runtime (`"native"` or a WSL distro name). Preselected when browsing for a
   * new project; falls back to the runtime's home directory when absent.
   */
  lastUsedProjectDirs: z.record(z.string(), z.string()),
  /** Enable LSP language servers for the file editor (type checking, completions, etc.). */
  editorLspEnabled: z.boolean(),
  /** When true (VS Code default), the @file mention search honors `.gitignore`. */
  searchUseIgnoreFiles: z.boolean(),
  /**
   * Glob exclusions applied to the @file mention search. Keys are minimatch
   * globs. `true` keeps the pattern excluded; `false` is reserved for
   * per-project overrides that re-enable an inherited default.
   */
  searchExclude: z.record(z.string(), z.boolean()),
  notificationsEnabled: z.boolean(),
  notificationSound: z.boolean(),
  notificationFilter: notificationFilterSchema,
  notificationStatuses: z.object({
    done: z.boolean(),
    needsAttention: z.boolean(),
    error: z.boolean(),
  }),
  /**
   * When false, suppress notifications for terminal-presentation threads whose
   * status is derived from the OSC/heuristic fallback (L2) rather than the CLI
   * hook plugin (L1). L2 status is less precise, so users can opt out of its
   * noisier transitions.
   */
  notifyL2Cli: z.boolean(),
  /**
   * Send push notifications and iOS Live Activity updates to paired mobile
   * devices (via the hosted push gateway) on thread-state transitions. Distinct
   * from desktop OS notifications (`notificationsEnabled`).
   */
  remotePushEnabled: z.boolean(),
  /**
   * Redact thread titles and project names in remote push payloads (they
   * traverse the gateway and APNs), replacing them with generic text. The
   * WebSocket-connected foreground app still shows full detail.
   */
  remotePushRedactContent: z.boolean(),
  /**
   * User-defined project groupings ("Work", "Side Hustle", …), newest last.
   * Which one is *active* is not stored here but per-window (see the renderer's
   * `workspaceStore`), so switching in one window leaves the others alone.
   *
   * Not part of `remoteSettingsSchema`: browser clients keep their own list.
   * Shell snapshots carry each workspace's id and name instead, so a browser
   * client can place a host project in its same-named workspace.
   */
  workspaces: workspaceListSchema,
  /** Additive field: older settings files omit it and normalize to an empty list. */
  crews: z.array(savedCrewSchema).max(MAX_SAVED_CREWS).default([]),
  wslCrews: z.record(z.string().min(1), z.array(savedCrewSchema).max(MAX_SAVED_CREWS)).default({}),
  /** User-starred (provider, presentation, model) entries surfaced at the top of the model picker. */
  favoriteModels: z.array(modelPickerEntrySchema),
  /**
   * Most-recent (provider, presentation, model) launches for the model picker. Newest first; the menu
   * caps to 5 entries that aren't already in `favoriteModels`.
   */
  recentModels: z.array(modelPickerEntrySchema),
  /** Popularity of user-launched provider/model configurations used as a Crossagents fallback. */
  agentSelectionUsage: z.array(agentSelectionUsageEntrySchema).default([]),
  /**
   * Popularity of explicit Crossagents selections. Supervisor-managed so an
   * automatic choice can never reinforce itself and renderer writes cannot
   * overwrite a selection recorded by the MCP ingress.
   */
  crossagentSelectionUsage: z.array(crossagentSelectionUsageEntrySchema).default([]),
  /**
   * User-pinned task-tag routes managed by the Crossagents MCP. The most
   * specific matching tag set wins before learned affinity.
   */
  crossagentRoutingOverrides: z
    .array(crossagentRoutingOverrideSchema)
    .max(MAX_CROSSAGENT_ROUTING_OVERRIDES)
    .default([]),
  /**
   * Agent kinds temporarily excluded from the Crossagents routing rotation.
   * Unlike `disabledAgents` (which hides a provider everywhere), pausing only
   * affects Crossagents delegation — e.g. park a provider until its quota
   * resets while keeping it in the normal composer picker.
   */
  crossagentPausedProviders: z.array(z.string()).default([]),
  /**
   * Extra hidden model ids keyed by agent kind, applied on top of the global
   * `hiddenModels` visibility filter but only for Crossagents routing. The
   * Crossagents settings model dropdown lists already-globally-visible models
   * and lets the user narrow them further here.
   */
  crossagentHiddenModels: z.record(z.string(), z.array(z.string())).default({}),
  /**
   * Dev-only: force agents off the CLI hook plugin path (L1) so they fall back
   * to L2 terminal parsing. The UI toggle is only visible in the dev build;
   * the field is always present so the supervisor can read it unconditionally.
   */
  disableCliHookPlugin: z.boolean(),
  /** Draft composer hook-install proposals dismissed by provider/env key. */
  dismissedHookInstallProposals: z.record(z.string(), z.boolean()),
  /** Per-agent CLI hook plugin support cache. Keyed by AgentKind (and WSL distro when applicable). */
  agentHookSupport: z.record(z.string(), agentHookSupportEntrySchema),
  /**
   * Composer MCP servers the user has turned on persistently, keyed by composer
   * MCP id (`"browser"`, `"crossagents"`, `"chrome"`, `"computer-use"`). `true` means the
   * server is on for every *new* thread whose provider/presentation supports it
   * (baked into `thread.config` at launch) and shows no composer chip — it is a
   * standing default rather than a per-thread opt-in. Absent/`false` leaves the
   * server off unless the draft explicitly `@`-mentions it, which stages a
   * removable chip for that one thread. Toggled by the composer "+" menu.
   */
  enabledMcpServers: z.record(z.string(), z.boolean()).default({ crossagents: true }),
  /** Custom MCP servers applied to every new thread unless overridden by its project. */
  mcpServers: mcpServerListSchema,
  /** Built-in MCP servers hard-disabled for all new launches. */
  disabledBuiltInMcpServers: builtInMcpServerDisabledSchema,
  /** Disabled tools for Poracode-owned built-in MCP servers. */
  disabledBuiltInMcpTools: builtInMcpDisabledToolsSchema,
  /** First-party Poracode plugins installed from the built-in marketplace. */
  installedPlugins: installedPluginsSchema,
  /**
   * In-app browser panel + agent MCP bridge settings. Whether the Browser MCP
   * attaches to a thread is decided per thread: a persistent default in
   * `enabledMcpServers.browser` or a one-off `@browser` mention, resolved to
   * `thread.config.browserMcp` at launch. These are the bridge/panel knobs.
   */
  browser: browserSettingsSchema,
  /** Local audio capture and speech-to-text settings. */
  audio: audioSettingsSchema,
  /** Provider usage tracking (auto-refresh cadence, per-provider opt-out, cost). */
  usage: usageSettingsSchema,
  /**
   * Device-local preference for how quota usage meters read ("used" = 0%→100%
   * increasing, "remaining" = 100%→0% decreasing). Excluded from remote-v3 sync;
   * additive with no SETTINGS_DOCUMENT_VERSION bump.
   */
  usageDisplayMode: usageDisplayModeSchema,
  // Additive fields: pre-switcher documents never grant an opt-in.
  bloodHelpersBackend: helperBackendSchema.default("rust"),
  bloodFrontend: z.boolean().default(false),
  /** Telemetry consent (product analytics + crash reports). Opt-in; see docs/TELEMETRY.md. */
  privacy: privacySettingsSchema.default(DEFAULT_TELEMETRY_CONSENT),
  /**
   * Supervisor execution-slot bounds. Each value is a nonnegative finite safe
   * integer with no arbitrary ceiling; `0` is explicitly unlimited and is the
   * pre-measurement transitional default, not a validated protective number.
   * The count bounds supervisor execution slots (agent sessions, user terminal
   * shells, short-lived generation helpers), never provider descendants, OS
   * processes or RSS. The supervisor reads the raw document through its own
   * settings cache; a present invalid value never becomes unlimited.
   */
  hostResourceAdmission: hostResourceAdmissionSettingsSchema,
  /**
   * Free-text routing instructions appended to the Crossagents MCP server
   * `instructions`, guiding how an agent picks which connected agent/model to
   * delegate to when spawning subagents (e.g. "Codex GPT-5.5 fast for quick
   * lookups, Claude Opus for anything subtle"). Empty string = no guidance.
   * Whether a thread gets the Crossagents MCP lives on `thread.config.crossagentMcp`
   * (persistent default in `enabledMcpServers.crossagents` or a `@crossagents`
   * mention); this is the global guidance text shared across every such thread.
   */
  crossagentRoutingGuide: z.string(),
  /**
   * Shared memory controls. Opt-in (`enabled: false` by default) and
   * per-field normalized so future enum additions never discard the object.
   */
  memory: memorySettingsSchema.default(defaultMemorySettings),
});
export type SharedSettings = z.infer<typeof sharedSettingsSchema>;

/** Browser element-picker delivery target for terminal-native (CLI) threads. */
export type CliPickerTarget = SharedSettings["cliPickerTarget"];

/** Where a thread's informational docks render: above the composer or in the right panel. */
export type ThreadDocksPlacement = SharedSettings["threadDocksPlacement"];

/**
 * Settings as written by the renderer / IPC consumer. Excludes
 * supervisor-only fields (`agentHookSupport`) that the renderer never
 * manages and that the main process re-merges from disk on write.
 */
export type SharedSettingsInput = Omit<
  SharedSettings,
  "agentHookSupport" | "crossagentSelectionUsage" | "crossagentRoutingOverrides"
>;

export const defaultSharedSettings: SharedSettings = {
  themeMode: "dark",
  themePreset: "default",
  customThemes: [],
  locale: "system",
  gitTextLanguage: "en",
  terminalPosition: "bottom",
  windowsShellPath: WINDOWS_SHELL_AUTO,
  windowsInternalShellPath: WINDOWS_SHELL_AUTO,
  windowsShellArguments: "",
  commitGenProvider: "auto",
  commitGenModel: "",
  commitGenEffort: "",
  commitGenFast: false,
  titleGenProvider: "auto",
  titleGenModel: "",
  titleGenEffort: "",
  titleGenFast: false,
  conflictResolverProvider: "auto",
  conflictResolverModel: "",
  conflictResolverEffort: "",
  conflictResolverFast: false,
  experimentJudgeProvider: "",
  experimentJudgeModel: "",
  experimentJudgeEffort: "",
  experimentJudgeFast: false,
  conflictResolverPresentationMode: "gui",
  wslCommitGenProvider: "auto",
  wslCommitGenModel: "",
  wslCommitGenEffort: "",
  wslCommitGenFast: false,
  wslTitleGenProvider: "auto",
  wslTitleGenModel: "",
  wslTitleGenEffort: "",
  wslTitleGenFast: false,
  wslConflictResolverProvider: "auto",
  wslConflictResolverModel: "",
  wslConflictResolverEffort: "",
  wslConflictResolverFast: false,
  wslConflictResolverPresentationMode: "gui",
  agentSettings: {},
  machineScopeModes: defaultMachineScopeModes,
  machineSettings: {},
  hiddenModels: {},
  disabledAgents: [],
  providerOrder: [],
  acpRegistryInstalledAgents: {},
  acpRegistryAutoInstallOptOuts: [],
  agentInstances: {},
  collapseTerminalComposer: true,
  followUpBehavior: "steer",
  threadDocksPlacement: "right",
  threadDocksOrder: [...THREAD_DOCK_KINDS],
  threadDocksOrderCustomized: false,
  cliPickerTarget: "ask",
  staleThreadUnloadMinutes: 60,
  autoArchiveDoneAfterDays: 3,
  scrollSpeed: 2,
  terminalFontFamily: "",
  agentTerminalFontSize: 12,
  guiChatFontSize: 13,
  terminalPanelFontSize: 12,
  chatWidth: "standard",
  uiDensity: "comfortable",
  interfaceContrast: 100,
  uiFontFamily: "",
  codeFontFamily: "",
  codeWordWrap: false,
  // Matches the legacy "while-remote-access" default.
  preventSleepWhen: ["working", "remote-access"],
  // Never by default so the display can still turn off (see #922).
  preventScreenLockWhen: [],
  launchAtStartup: true,
  startMinimized: true,
  closeToTray: true,
  remoteAccessEnabled: false,
  remoteAccessLanEnabled: false,
  remoteAccessLanAllowed: true,
  remoteAccessTailscaleHttps: false,
  remoteAccessAdvertisedUrl: "",
  threadRemoveAction: "archive",
  autoMarkDoneOnPrMerge: true,
  showAllPermissionModes: false,
  newThreadMode: "page",
  homeScopeEnabled: true,
  sidebarHiddenShortcuts: ["githubActions"],
  sidebarShortcutOrder: [...SIDEBAR_SHORTCUT_IDS],
  sidebarTranslucency: true,
  colorfulProjectBadges: false,
  newsLineEnabled: true,
  newsLineActivity: true,
  dismissedPromotions: [],
  sidebarGlassTint: { light: null, dark: null },
  autoShowTerminalPanel: true,
  computerUseLockedUse: false,
  computerUseLockedUseDimDisplay: false,
  worktreeStorageMode: "global",
  worktreeBasePath: "",
  wslWorktreeBasePath: "",
  gitReviewMode: "panel",
  prCreateMode: "auto",
  prAutomationDefault: "off",
  prMergeMethod: "squash",
  commitDefaultAction: "commit-push",
  providerConfigs: {},
  providerModelPreferences: {},
  lastPresentationModeByAgent: {},
  lastUsedProjectDirs: {},
  editorLspEnabled: false,
  searchUseIgnoreFiles: true,
  searchExclude: { ...DEFAULT_SEARCH_EXCLUDE },
  notificationsEnabled: true,
  notificationSound: true,
  notificationFilter: "all",
  notificationStatuses: { done: true, needsAttention: true, error: true },
  notifyL2Cli: true,
  remotePushEnabled: true,
  remotePushRedactContent: false,
  workspaces: [],
  crews: [],
  wslCrews: {},
  favoriteModels: [],
  recentModels: [],
  agentSelectionUsage: [],
  crossagentSelectionUsage: [],
  crossagentRoutingOverrides: [],
  crossagentPausedProviders: [],
  crossagentHiddenModels: {},
  disableCliHookPlugin: false,
  dismissedHookInstallProposals: {},
  agentHookSupport: {},
  enabledMcpServers: { crossagents: true },
  mcpServers: [],
  disabledBuiltInMcpServers: {},
  disabledBuiltInMcpTools: {},
  installedPlugins: {},
  browser: {
    allowEval: false,
    allowDataAccess: false,
    linkOpenTarget: "internal",
    linkPresentationMode: "panel",
  },
  audio: {
    showVoiceInputButton: true,
    microphoneDeviceId: "",
    transcriptionLanguage: "en",
    transcriptionModel: "tiny",
    transcriptionBackend: "transformers",
    hexModel: "parakeet_v3",
    useWebGpu: true,
  },
  usage: {
    autoRefresh: true,
    refreshIntervalMinutes: 5,
    providerRefreshIntervals: {},
    showEstimatedCost: false,
    showInSidebar: true,
    sidebarHiddenProviders: [],
    disabledProviders: [...DEFAULT_USAGE_DISABLED_PROVIDER_IDS],
    providerOrder: [],
    collapsedProviders: [],
    selectedRingGroups: {},
  },
  usageDisplayMode: "used",
  bloodHelpersBackend: "rust",
  bloodFrontend: false,
  privacy: { ...DEFAULT_TELEMETRY_CONSENT },
  hostResourceAdmission: { ...DEFAULT_HOST_RESOURCE_ADMISSION_SETTINGS },
  crossagentRoutingGuide: "",
  memory: defaultMemorySettings,
};

function parseSettingOrDefault<T>(schema: z.ZodType<T>, value: unknown, fallback: T): T {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : fallback;
}

function normalizeObjectFromSchema<
  TShape extends z.ZodRawShape,
  TOutput extends z.infer<z.ZodObject<TShape>>,
>(shape: TShape, defaults: TOutput, value: unknown): TOutput {
  const parsed = settingsUnknownRecordSchema.safeParse(value);
  const data = parsed.success ? parsed.data : {};
  const normalized = {} as TOutput;

  for (const key of Object.keys(defaults) as (keyof TOutput)[]) {
    const schema = shape[key as string] as z.ZodType<TOutput[typeof key]>;
    normalized[key] = parseSettingOrDefault(schema, data[key as string], defaults[key]);
  }

  // Defaultless optional keys (the canonical AI-utility selections) are not
  // covered by the defaults-driven loop: a present value is preserved exactly
  // when it parses; an absent value stays absent (no backfill from the legacy
  // scalar siblings, no minted default); a present value that fails its schema
  // is dropped from the projection, never replaced.
  for (const key of Object.keys(shape)) {
    if (Object.hasOwn(defaults, key)) continue;
    const schema = shape[key] as z.ZodType;
    const optional = schema.safeParse(data[key]);
    if (optional.success && optional.data !== undefined) {
      normalized[key as keyof TOutput] = optional.data as TOutput[keyof TOutput];
    }
  }

  return normalized;
}

/**
 * Per-entry tolerant parse of `machineSettings`: entries with unparseable
 * machine keys or malformed values are dropped individually instead of
 * resetting the whole map (which the per-field schema fallback would do).
 */
function normalizeMachineSettings(value: unknown): SharedSettings["machineSettings"] {
  const parsed = settingsUnknownRecordSchema.safeParse(value);
  if (!parsed.success) return {};
  const result: SharedSettings["machineSettings"] = {};
  for (const [key, entry] of Object.entries(parsed.data)) {
    if (parseMachineKey(key) === undefined) continue;
    const parsedEntry = machineSettingsEntrySchema.safeParse(entry);
    if (parsedEntry.success) result[key] = parsedEntry.data;
  }
  return result;
}

function normalizeSavedCrews(value: unknown): SavedCrew[] {
  if (!Array.isArray(value)) return [];
  const crews: SavedCrew[] = [];
  const ids = new Set<string>();
  for (const entry of value) {
    const parsed = savedCrewSchema.safeParse(entry);
    if (!parsed.success || ids.has(parsed.data.id)) continue;
    const roles = normalizeCrewRoles(parsed.data.roles);
    if (roles.length === 0) continue;
    ids.add(parsed.data.id);
    crews.push({ ...parsed.data, lead: normalizeCrewRuntimeSelection(parsed.data.lead), roles });
    if (crews.length === MAX_SAVED_CREWS) break;
  }
  return crews;
}

/**
 * Per-entry tolerant parse of `providerConfigs`: strip a legacy/unrecognized
 * `mode` value (without touching `approvalPolicy`) and drop only genuinely
 * invalid entries instead of resetting every provider's saved draft config.
 */
function normalizeProviderConfigs(value: unknown): SharedSettings["providerConfigs"] {
  const parsed = settingsUnknownRecordSchema.safeParse(value);
  if (!parsed.success) return {};
  const result: SharedSettings["providerConfigs"] = {};
  for (const [key, entry] of Object.entries(parsed.data)) {
    const parsedEntry = providerDraftConfigSchema.safeParse(
      stripUnrecognizedThreadConfigMode(entry),
    );
    if (parsedEntry.success) result[key] = parsedEntry.data;
  }
  return result;
}

function normalizeSharedSettingsStateImpl(value: unknown): {
  settings: SharedSettings;
  acpAliasMigrated: boolean;
} {
  const migratedValue = sanitizeLegacyMcpServerUrls(value);
  const normalized = normalizeObjectFromSchema(
    sharedSettingsSchema.shape,
    defaultSharedSettings,
    migratedValue,
  );
  const parsed = settingsUnknownRecordSchema.safeParse(migratedValue);
  if (!parsed.success) return { settings: normalized, acpAliasMigrated: false };
  return migrateSharedSettingsValues(
    {
      ...normalized,
      providerConfigs: normalizeProviderConfigs(parsed.data.providerConfigs),
      machineSettings: normalizeMachineSettings(parsed.data.machineSettings),
      crews: normalizeSavedCrews(parsed.data.crews),
      wslCrews: Object.fromEntries(
        Object.entries(normalized.wslCrews).map(([distro, crews]) => [
          distro,
          normalizeSavedCrews(crews),
        ]),
      ),
      memory: normalizeObjectFromSchema(
        memorySettingsSchema.shape,
        defaultMemorySettings,
        parsed.data.memory,
      ),
    },
    parsed.data,
  );
}

/**
 * Older unversioned settings accepted URL userinfo and fragments for HTTP/SSE
 * MCP transports. Strip those credential-bearing components before the
 * stricter schema parses the list so one legacy entry does not reset all MCP
 * servers to the default empty list.
 */
export function sanitizeLegacyMcpServerUrls(value: unknown): unknown {
  const root = settingsUnknownRecordSchema.safeParse(value);
  if (!root.success || !Array.isArray(root.data.mcpServers)) return value;
  return {
    ...(value as Record<string, unknown>),
    mcpServers: root.data.mcpServers.map((entry) => {
      const server = settingsUnknownRecordSchema.safeParse(entry);
      if (!server.success) return entry;
      const transport = settingsUnknownRecordSchema.safeParse(server.data.transport);
      if (
        !transport.success ||
        (transport.data.type !== "http" && transport.data.type !== "sse") ||
        typeof transport.data.url !== "string"
      ) {
        return entry;
      }
      try {
        const url = new URL(transport.data.url);
        url.username = "";
        url.password = "";
        url.hash = "";
        return {
          ...(entry as Record<string, unknown>),
          transport: { ...(server.data.transport as Record<string, unknown>), url: url.toString() },
        };
      } catch {
        return entry;
      }
    }),
  };
}

export function normalizeSharedSettings(value: unknown): SharedSettings {
  return normalizeSharedSettingsState(value).settings;
}

/**
 * `normalizeSharedSettings` plus whether the Antigravity ACP alias migration
 * applied, so the supervisor can decide whether the migrated fields still need
 * to be persisted back to the raw file.
 */
export function normalizeSharedSettingsState(value: unknown): {
  settings: SharedSettings;
  acpAliasMigrated: boolean;
} {
  return normalizeSharedSettingsStateImpl(value);
}

// The migration entry points live in `settingsMigrations.ts`; re-exported so
// every existing import from `shared/settings` keeps working.
export {
  ANTIGRAVITY_ACP_ALIAS_MIGRATED_KEYS,
  migrateSharedSettingsValues,
  pickAntigravityAcpAliasMigratedFields,
} from "./settingsMigrations";
