import { z } from "zod";
import { resolveComposerMcpScope, type AgentCapability } from "./contracts/agent";
import { normalizeProviderRuntimeSelection } from "./providerRuntimeSelection";
import type { ThreadPresentationMode } from "./contracts/common";

// V2 pins runtime variants. V3 carries a crew above the V2 size limits
// (`CREW_BINDING_V2_MAX_*`). V1 and V2 bindings remain readable; an older reader
// keeps a binding newer than it understands verbatim and inert. A binding always
// carries the lowest version its readers need (see `pinCrewRuntimeVersion`).
export const CREW_BINDING_VERSION = 3;
export const CREW_BINDING_RUNTIME_VERSION = 2;
export const LEGACY_CREW_BINDING_VERSION = 1;
// The limits that version-1 and version-2 readers enforce. A binding beyond them
// is written as version 3 so those readers keep it inert instead of rejecting it.
export const CREW_BINDING_V2_MAX_ROLES = 6;
export const CREW_BINDING_V2_MAX_PARALLEL = 4;
// The pre-protocol-16 saved-crew list limit. Older settings readers reject a longer list.
export const LEGACY_MAX_SAVED_CREWS = 24;
export const MAX_CREW_ROLES = 64;
export const MAX_CREW_ROLE_PARALLEL = 64;
export const MAX_CREW_ROLE_FALLBACKS = 3;
export const MAX_SAVED_CREWS = 500;
export const CREW_NAME_MAX_LENGTH = 40;
export const CREW_ROLE_LABEL_MAX_LENGTH = 24;
export const CREW_ROLE_BRIEF_MAX_LENGTH = 160;
export const CREW_POLICIES = ["crew-only", "crew-first"] as const;

export const crewPolicySchema = z.enum(CREW_POLICIES);

const crewMemberSelectionShape = {
  agentKind: z.string().min(1).max(128),
  model: z.string().min(1).max(256),
  runtimeVariant: z.string().min(1).max(64).optional(),
  effort: z.string().min(1).max(64).optional(),
  fast: z.boolean().optional(),
  contextSize: z.string().min(1).max(64).optional(),
};

export const crewMemberSelectionSchema = z.object(crewMemberSelectionShape).strict();
export const crewRoleIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);

const crewRoleShape = {
  id: crewRoleIdSchema,
  label: z.string().min(1).max(CREW_ROLE_LABEL_MAX_LENGTH),
  brief: z.string().max(CREW_ROLE_BRIEF_MAX_LENGTH).optional(),
  noEdits: z.literal(true).optional(),
  selection: crewMemberSelectionSchema,
  fallbacks: z.array(crewMemberSelectionSchema).max(MAX_CREW_ROLE_FALLBACKS).optional(),
  parallel: z.number().int().min(1).max(MAX_CREW_ROLE_PARALLEL).optional(),
};

export const crewRoleSchema = z.object(crewRoleShape).strict();

export const threadCrewBindingSchema = z
  .object({
    version: z.literal([
      LEGACY_CREW_BINDING_VERSION,
      CREW_BINDING_RUNTIME_VERSION,
      CREW_BINDING_VERSION,
    ]),
    crewId: z.string().min(1).max(64).optional(),
    name: z.string().min(1).max(CREW_NAME_MAX_LENGTH).optional(),
    policy: crewPolicySchema,
    roles: z.array(crewRoleSchema).min(1).max(MAX_CREW_ROLES),
  })
  .strict();

export const unsupportedThreadCrewBindingSchema = z.looseObject({
  version: z
    .number()
    .int()
    .min(CREW_BINDING_VERSION + 1),
});

export const threadConfigCrewSchema = z
  .union([threadCrewBindingSchema, unsupportedThreadCrewBindingSchema])
  .nullable();

export const savedCrewRoleSchema = z.object(crewRoleShape);
// Unversioned settings keep old rosters valid: picker metadata is optional and
// older readers can ignore it. It never enters the versioned runtime binding.
export const savedCrewSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(CREW_NAME_MAX_LENGTH),
  lead: z.object(crewMemberSelectionShape),
  roles: z.array(savedCrewRoleSchema).min(1).max(MAX_CREW_ROLES),
  policy: crewPolicySchema,
  updatedAt: z.number().int().nonnegative().optional(),
  favorite: z.boolean().optional(),
  lastUsedAt: z.number().int().nonnegative().optional(),
});

export type CrewPolicy = z.infer<typeof crewPolicySchema>;
export type CrewMemberSelection = z.infer<typeof crewMemberSelectionSchema>;
export type CrewRole = z.infer<typeof crewRoleSchema>;
export type ThreadCrewBinding = z.infer<typeof threadCrewBindingSchema>;
export type SavedCrew = z.infer<typeof savedCrewSchema>;
export type ThreadConfigCrew = z.infer<typeof threadConfigCrewSchema>;

export function normalizeCrewSelection(selection: CrewMemberSelection): CrewMemberSelection {
  const resolved = normalizeProviderRuntimeSelection({
    agentKind: selection.agentKind,
    config: selection,
  });
  return { ...resolved.config, agentKind: resolved.agentKind };
}

export function normalizeCrewRoles(roles: readonly CrewRole[]): CrewRole[] {
  const ids = new Set<string>();
  const labels = new Set<string>();
  const normalized: CrewRole[] = [];
  for (const role of roles) {
    const label = collapseWhitespace(role.label);
    const normalizedLabel = label.toLowerCase();
    if (ids.has(role.id) || labels.has(normalizedLabel)) continue;
    ids.add(role.id);
    labels.add(normalizedLabel);
    const brief = role.brief === undefined ? undefined : collapseWhitespace(role.brief);
    const next = {
      id: role.id,
      label,
      ...(brief ? { brief } : {}),
      ...(role.noEdits ? { noEdits: role.noEdits } : {}),
      selection: normalizeCrewSelection(role.selection),
      ...(role.fallbacks !== undefined
        ? { fallbacks: role.fallbacks.map(normalizeCrewSelection) }
        : {}),
      ...(role.parallel !== undefined ? { parallel: role.parallel } : {}),
    };
    const parsed = crewRoleSchema.safeParse(next);
    if (parsed.success) normalized.push(parsed.data);
  }
  return normalized;
}

export function threadCrewBinding(
  config: { crew?: ThreadConfigCrew | undefined } | undefined,
): ThreadCrewBinding | undefined {
  const parsed = threadCrewBindingSchema.safeParse(config?.crew);
  if (!parsed.success) return undefined;
  const roles = normalizeCrewRoles(parsed.data.roles);
  return roles.length > 0 ? pinCrewRuntimeVersion({ ...parsed.data, roles }) : undefined;
}

/** Whether a role list is larger than the V1 and V2 readers' role-count or parallel limits. */
export function crewRolesExceedV2Limits(
  roles: readonly { parallel?: number | undefined }[],
): boolean {
  return (
    roles.length > CREW_BINDING_V2_MAX_ROLES ||
    roles.some((role) => (role.parallel ?? 1) > CREW_BINDING_V2_MAX_PARALLEL)
  );
}

/**
 * Whether a saved-crew list is larger than the pre-protocol-16 settings readers
 * accept: too many crews, or a crew beyond the V2 role limits.
 */
export function savedCrewsExceedLegacyLimits(crews: readonly SavedCrew[]): boolean {
  return (
    crews.length > LEGACY_MAX_SAVED_CREWS ||
    crews.some((crew) => crewRolesExceedV2Limits(crew.roles))
  );
}

/**
 * Stamps the lowest binding version its readers need: 3 above the V2 size limits,
 * 2 when a role or fallback pins a runtime variant, otherwise 1. Older readers keep
 * a V3 binding verbatim and inert, so a crew that fits V1/V2 never becomes V3 and a
 * binding trimmed back under the limits drops back to V2 or V1.
 */
export function pinCrewRuntimeVersion(binding: ThreadCrewBinding): ThreadCrewBinding {
  const pinsRuntime = binding.roles.some((role) =>
    [role.selection, ...(role.fallbacks ?? [])].some(
      (selection) => selection.runtimeVariant !== undefined,
    ),
  );
  let version = binding.version;
  if (crewRolesExceedV2Limits(binding.roles)) version = CREW_BINDING_VERSION;
  else if (binding.version === CREW_BINDING_VERSION)
    version = pinsRuntime ? CREW_BINDING_RUNTIME_VERSION : LEGACY_CREW_BINDING_VERSION;
  else if (pinsRuntime && binding.version !== CREW_BINDING_RUNTIME_VERSION)
    version = CREW_BINDING_RUNTIME_VERSION;
  return version === binding.version ? binding : { ...binding, version };
}

/**
 * Stamps the lowest readable version on a thread config's crew binding at an
 * authoritative write boundary, so a remote client cannot persist a 7-role crew
 * as V1 for a reader that would reject it. An absent, null, unsupported (V4+)
 * or invalid crew is left untouched, and the same object is returned when
 * nothing changes.
 */
export function pinThreadConfigCrew<T extends { crew?: ThreadConfigCrew | undefined }>(
  config: T,
): T {
  const parsed = threadCrewBindingSchema.safeParse(config.crew);
  if (!parsed.success) return config;
  const pinned = pinCrewRuntimeVersion(parsed.data);
  return pinned.version === parsed.data.version ? config : { ...config, crew: pinned };
}

export function hasUnsupportedCrewBinding(
  config: { crew?: ThreadConfigCrew | undefined } | undefined,
): boolean {
  const crew = config?.crew;
  return (
    typeof crew === "object" &&
    crew !== null &&
    "version" in crew &&
    typeof crew.version === "number" &&
    Number.isInteger(crew.version) &&
    crew.version > CREW_BINDING_VERSION
  );
}

export function crewBindingFromSavedCrew(crew: SavedCrew): ThreadCrewBinding {
  const roles = crew.roles.map((role) =>
    crewRoleSchema.parse({
      id: role.id,
      label: role.label,
      ...(role.brief !== undefined ? { brief: role.brief } : {}),
      ...(role.noEdits !== undefined ? { noEdits: role.noEdits } : {}),
      selection: normalizeCrewSelection(role.selection),
      ...(role.fallbacks !== undefined
        ? { fallbacks: role.fallbacks.map(normalizeCrewSelection) }
        : {}),
      ...(role.parallel !== undefined ? { parallel: role.parallel } : {}),
    }),
  );
  const normalizedRoles = normalizeCrewRoles(roles);
  if (normalizedRoles.length === 0) throw new Error("Saved crew has no valid roles");
  return pinCrewRuntimeVersion({
    version: LEGACY_CREW_BINDING_VERSION,
    crewId: crew.id,
    name: crew.name,
    policy: crew.policy,
    roles: normalizedRoles,
  });
}

export function crewFingerprint(binding?: ThreadCrewBinding): string {
  if (!binding) return "";
  return canonicalJson({
    ...(binding.name !== undefined ? { name: binding.name } : {}),
    policy: binding.policy,
    roles: binding.roles,
  });
}

/** Null and absence both mean no crew at runtime; retention preserves their wire difference. */
export function isThreadConfigCrewEqual(
  left: ThreadConfigCrew | undefined,
  right: ThreadConfigCrew | undefined,
): boolean {
  const normalizedLeft = left == null ? undefined : left;
  const normalizedRight = right == null ? undefined : right;
  return canonicalJson(normalizedLeft) === canonicalJson(normalizedRight);
}

export function nextCrewRoleId(existingIds: readonly string[], label: string): string {
  const base =
    collapseWhitespace(label)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32)
      .replace(/-+$/g, "") || "role";
  const existing = new Set(existingIds);
  if (!existing.has(base)) return base;
  for (let suffix = 2; ; suffix++) {
    const tail = `-${suffix}`;
    const id = `${base.slice(0, 32 - tail.length).replace(/-+$/g, "")}${tail}`;
    if (!existing.has(id)) return id;
  }
}

export function crewRoleMatches(role: CrewRole, query: string): boolean {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return false;
  return (
    role.id.trim().toLowerCase() === normalizedQuery ||
    role.label.trim().toLowerCase() === normalizedQuery
  );
}

export function canLeadCrew(
  capabilities: Pick<AgentCapability, "mcpConfigSource" | "crossagentMcpRouting" | "mcpScope">,
  presentationMode: ThreadPresentationMode,
): boolean {
  if (capabilities.mcpConfigSource === "agentSettings") {
    return presentationMode === "gui" && capabilities.crossagentMcpRouting === "provider-session";
  }
  return resolveComposerMcpScope(capabilities.mcpScope, presentationMode) !== "none";
}

function collapseWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (!value || typeof value !== "object") return JSON.stringify(value) ?? "null";
  const entries = Object.entries(value).filter(([, member]) => member !== undefined);
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`).join(",")}}`;
}
