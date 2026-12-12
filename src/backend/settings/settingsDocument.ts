import {
  defaultSharedSettings,
  migrateSharedSettingsValues,
  sanitizeLegacyMcpServerUrls,
  sharedSettingsSchema,
  stripSplitAgentThreadDocks,
  threadDocksOrderRequiresV5,
  type SharedSettings,
} from "@/shared/settings";
import { savedCrewsExceedLegacyLimits } from "@/shared/crew";
import { SETTINGS_LIST_FIELDS } from "@/shared/settingsTransactions";
import { parseMachineKey } from "@/shared/machines";
import { isRecord, settingsListEntryId } from "./settingsSubjects";
import {
  projectSettingsSelectionData,
  retainUnsupportedSettingsSelections,
} from "./settingsSelectionData";

/**
 * V3 admits settings:<section> sidebar IDs; older readers reject those arrays.
 * V1/V2 documents retain their shortcut order/visibility and all other values.
 * Missing-file recovery reuses the live owner's raw document; its shape and
 * older documents remain valid, so write admission needs no format bump.
 * The Grok Build profile migration changes only an open driver value and
 * marks its existing credential sensitive. V3 accepts either spelling and
 * retains the same profile ID and sealed value. Runtime choices use the
 * optional variant field and legacy SDK preference keys normalize to Grok.
 * V4 marks documents whose saved crews exceed the pre-v16 limits (24 crews per
 * list, 6 roles, parallel 4). Older readers reject those crews, so the authority
 * writes V4 only then and V3 otherwise, which keeps downgrade working for every
 * other document.
 * V5 marks documents whose `threadDocksOrder` places `crossagents` or
 * `workflows` outside their default slots right after `agents`. Older readers
 * reject those enum values as corrupt, so the authority stamps V5 only then and
 * otherwise omits those two IDs when serializing `threadDocksOrder` to disk
 * (re-inserted losslessly on read by `normalizeThreadDocksOrder`), keeping
 * V3/V4 downgrades working for every other document.
 */
export const SETTINGS_DOCUMENT_VERSION = 5 as const;
/** The version written when saved crews exceed pre-v16 limits but `threadDocksOrder` stays downgrade-safe. */
export const SETTINGS_DOCUMENT_CREWS_VERSION = 4 as const;
/** The version every document that fits the pre-v16 crew limits and default-adjacent agent dock order is stamped with. */
export const SETTINGS_DOCUMENT_BASE_VERSION = 3 as const;
export const SETTINGS_DOCUMENT_VERSION_KEY = "$poracodeSettingsVersion";

export class SettingsDocumentError extends Error {
  constructor(
    readonly kind: "corrupt" | "unsupported",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SettingsDocumentError";
  }
}

/** The lowest document version whose readers accept this document's saved state. */
export function settingsDocumentVersionFor(
  settings: SharedSettings,
):
  | typeof SETTINGS_DOCUMENT_BASE_VERSION
  | typeof SETTINGS_DOCUMENT_CREWS_VERSION
  | typeof SETTINGS_DOCUMENT_VERSION {
  if (threadDocksOrderRequiresV5(settings.threadDocksOrder)) {
    return SETTINGS_DOCUMENT_VERSION;
  }
  const exceeds = [settings.crews, ...Object.values(settings.wslCrews)].some(
    savedCrewsExceedLegacyLimits,
  );
  return exceeds ? SETTINGS_DOCUMENT_CREWS_VERSION : SETTINGS_DOCUMENT_BASE_VERSION;
}

/**
 * Serializes a settings document for disk, stripping split agent dock IDs
 * (`crossagents`, `workflows`) whenever they sit in their default slots after
 * `agents` so V3/V4 builds can read and rewrite the file without rejecting it.
 */
export function rawSettingsDocumentForDisk(document: SettingsDocument): Record<string, unknown> {
  const version = settingsDocumentVersionFor(document.settings);
  const raw: Record<string, unknown> = {
    ...document.raw,
    [SETTINGS_DOCUMENT_VERSION_KEY]: version,
  };
  if (version < SETTINGS_DOCUMENT_VERSION) {
    raw.threadDocksOrder = stripSplitAgentThreadDocks(document.settings.threadDocksOrder);
  }
  return raw;
}

export interface SettingsDocument {
  raw: Record<string, unknown>;
  settings: SharedSettings;
}

/**
 * Delta-map fields hold user-chosen keys, not structural shape: a stored record
 * round-trips exactly as written and the field default applies only when the
 * whole field is absent. Key-filling their defaults here would corrupt
 * whole-field replacements on the settings CAS (a written `{pattern: true}`
 * must read back as itself, not as the default map plus the write). Structural
 * object fields (browser, audio, usage) keep key-level fill in
 * `fillMissing` so newly added sub-keys default in old documents.
 */
const SETTINGS_DELTA_MAP_FIELDS: readonly (keyof SharedSettings)[] = ["searchExclude"];

/** Defaults fill absence only. An invalid existing value must not be silently repaired by a write. */
function fillMissing(value: unknown, defaults: unknown): unknown {
  if (value === undefined) return structuredClone(defaults);
  if (!isRecord(value) || !isRecord(defaults)) return value;
  const result = { ...value };
  for (const [key, fallback] of Object.entries(defaults))
    result[key] = fillMissing(result[key], fallback);
  return result;
}

function fillFieldDefault(field: keyof SharedSettings, value: unknown): unknown {
  const defaults = defaultSharedSettings[field];
  if ((SETTINGS_DELTA_MAP_FIELDS as readonly string[]).includes(field))
    return value === undefined ? structuredClone(defaults) : value;
  return fillMissing(value, defaults);
}

export function decodeSettingsDocument(raw: unknown): SettingsDocument {
  if (!isRecord(raw))
    throw new SettingsDocumentError("corrupt", "Shared settings must be a JSON object.");
  const version = raw[SETTINGS_DOCUMENT_VERSION_KEY];
  if (
    Object.hasOwn(raw, SETTINGS_DOCUMENT_VERSION_KEY) &&
    version !== 1 &&
    version !== 2 &&
    version !== SETTINGS_DOCUMENT_BASE_VERSION &&
    version !== SETTINGS_DOCUMENT_CREWS_VERSION &&
    version !== SETTINGS_DOCUMENT_VERSION
  ) {
    throw new SettingsDocumentError(
      "unsupported",
      "Shared settings use an unsupported document version.",
    );
  }
  // This named legacy migration precedes the tightened URL schema. All other invalid values fail.
  const original = sanitizeLegacyMcpServerUrls(raw) as Record<string, unknown>;
  const source = projectSettingsSelectionData(original);
  const known: Record<string, unknown> = {};
  for (const [field, schema] of Object.entries(sharedSettingsSchema.shape)) {
    const result = schema.safeParse(fillFieldDefault(field as keyof SharedSettings, source[field]));
    if (!result.success)
      throw new SettingsDocumentError(
        "corrupt",
        `Shared settings contain an invalid ${field} value.`,
        { cause: result.error },
      );
    // Defaultless optional fields (the canonical AI-utility selections) have
    // no default to fill, so an absent stored field parses to `undefined`.
    // Zod keeps an own `undefined` property through parse, which would poison
    // every key-iterating consumer of `document.settings` (canonical diffing,
    // structuredClone round-trips). Absence stays absent: every field with a
    // default parses to a defined value, so this skip is a no-op for them.
    if (result.data !== undefined) known[field] = result.data;
  }
  for (const key of Object.keys(known.machineSettings as SharedSettings["machineSettings"]))
    if (!parseMachineKey(key))
      throw new SettingsDocumentError("corrupt", "Shared settings contain an invalid machine key.");
  const validated = known as SharedSettings;
  const withUnknown = preserveUnknownSettingsValues(source, validated, validated) as SharedSettings;
  const migrated = retainUnsupportedSettingsSelections(
    original,
    migrateSharedSettingsValues(withUnknown, source).settings as unknown as Record<string, unknown>,
  );
  const settings = sharedSettingsSchema.parse(projectSettingsSelectionData(migrated));
  for (const field of SETTINGS_LIST_FIELDS) {
    const ids = settings[field].map((entry) => settingsListEntryId(field, entry));
    if (new Set(ids).size !== ids.length)
      throw new SettingsDocumentError(
        "corrupt",
        `Shared settings contain duplicate ${field} identities.`,
      );
  }
  return { raw: migrated, settings };
}

export function parseSettingsDocument(contents: string): SettingsDocument {
  let raw: unknown;
  try {
    raw = JSON.parse(contents);
  } catch (error) {
    throw new SettingsDocumentError("corrupt", "Shared settings contain malformed JSON.", {
      cause: error,
    });
  }
  return decodeSettingsDocument(raw);
}

/** Reject additions outside the known value schema; provider-owned opaque config remains opaque. */
export function assertKnownSettingsValue(provided: unknown, parsed: unknown): void {
  if (provided !== undefined && parsed === undefined)
    throw new Error("Unknown settings value field.");
  if (Array.isArray(provided) && Array.isArray(parsed)) {
    if (provided.length !== parsed.length) throw new Error("Invalid settings list value.");
    provided.forEach((value, index) => assertKnownSettingsValue(value, parsed[index]));
  } else if (isRecord(provided) && isRecord(parsed)) {
    for (const [key, value] of Object.entries(provided)) {
      if (!Object.hasOwn(parsed, key)) throw new Error(`Unknown settings value field: ${key}`);
      assertKnownSettingsValue(value, parsed[key]);
    }
  }
}

/** Keep future fields already on disk without admitting new unknown fields from a client. */
export function preserveUnknownSettingsValues(
  raw: unknown,
  before: unknown,
  after: unknown,
  listField?: (typeof SETTINGS_LIST_FIELDS)[number],
): unknown {
  if (isRecord(raw) && isRecord(before) && isRecord(after)) {
    const next = { ...after };
    for (const [key, value] of Object.entries(raw)) {
      if (!Object.hasOwn(before, key))
        Object.defineProperty(next, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      else if (Object.hasOwn(after, key))
        next[key] = preserveUnknownSettingsValues(value, before[key], after[key]);
    }
    return next;
  }
  if (Array.isArray(raw) && Array.isArray(before) && Array.isArray(after)) {
    const identity = (value: unknown): string | undefined =>
      listField
        ? settingsListEntryId(listField, value)
        : isRecord(value) && typeof value.id === "string"
          ? value.id
          : undefined;
    return after.map((value, index) => {
      const id = identity(value);
      const oldIndex =
        id === undefined ? index : before.findIndex((entry) => identity(entry) === id);
      return oldIndex < 0
        ? value
        : preserveUnknownSettingsValues(raw[oldIndex], before[oldIndex], value);
    });
  }
  return after;
}
