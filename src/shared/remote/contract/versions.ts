import { PORACODE_REMOTE_PROTOCOL_VERSION } from "../protocol";

/**
 * Binding-format version for the generated remote-v3 IR / JSON Schema bundle.
 * Independent of {@link PORACODE_REMOTE_PROTOCOL_VERSION}: bump this when the
 * generated artifact layout or binding semantics change, even if the wire
 * protocol stays at v3.
 *
 * v2: query-parameter codecs, per-object unknown-field policy, semantic
 * validator IDs, generator version, and a separate manifest hash. Protocol
 * remains v3 / manifest `formatVersion` 1.
 */
export const REMOTE_BINDING_FORMAT_VERSION = 2 as const;

/**
 * Implementation version of the TypeScript/native generator boundary.
 * Independent of the binding-format version: bump when generated behavior
 * changes even if the published IR shape stays.
 *
 * v3 makes native root codecs enforce the complete generated schema and all
 * portable semantic validators during decode and encode.  The binding IR
 * shape is unchanged, but consumers compiled from v2 output must regenerate.
 *
 * v4 corrects native JSON Schema minLength/maxLength (including string union
 * probes) to count Unicode code points. Terminal cursor/range accounting remains
 * UTF-16. The IR layout and public protocol are unchanged; v3 bindings must regenerate.
 */
// v5 adds portable cron, time-zone, automation and run-state validation.
// v7 adds portable source-host, review-edit and persisted watch-scope validation.
// v6 escapes Swift string-enum identifiers without changing member names or wire values.
// Regenerate v5 bindings; the wire protocol and binding format remain unchanged.
// Content-defined native shard names affect build layout only; generated behavior
// and old native readers remain valid, so the generator version stays at 7.
// v8 publishes which HTTP procedure reads native clients may replay after a dropped response.
// v9 preserves terminal generation boundaries in native cursor snapshots.
export const REMOTE_GENERATOR_VERSION = 9 as const;

export const REMOTE_CONTRACT_NAME = "poracode.remote" as const;

export const REMOTE_PROTOCOL_VERSION = PORACODE_REMOTE_PROTOCOL_VERSION;

export const REMOTE_JSON_SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema";
