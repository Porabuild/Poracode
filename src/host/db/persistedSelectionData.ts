import { savedProviderRuntimeRefusal } from "@/shared/providerRuntimeSelection";
import type Database from "@/shared/sqliteCompat";
import type { SessionRef } from "@/shared/contracts/common";
import type { ProjectDraftConfig, ThreadConfig } from "@/shared/contracts/config";
import { msg } from "@/shared/messages";
import {
  hasUnsupportedSelectionBinding,
  projectPersistedSelectionBinding,
} from "@/shared/persistedSelectionBinding";

type SqliteDatabase = InstanceType<typeof Database>;

/**
 * Historical rows keep their pre-binding read semantics: stored configs are
 * returned losslessly (including empty/model-less legacy values and opaque
 * properties) and are never revalidated as a fresh launch payload. The only
 * read-side change is the strict binding projection, which hides unsupported
 * selection metadata without touching stored bytes. Fresh requests and the
 * authoritative writers below keep their own strict guards.
 */
function readPersistedSelectionConfig(json: string): unknown {
  return projectPersistedSelectionBinding(JSON.parse(json));
}

export function readPersistedThreadConfig(json: string): ThreadConfig {
  return readPersistedSelectionConfig(json) as ThreadConfig;
}

export function readPersistedProjectDraftConfig(json: string): ProjectDraftConfig {
  return readPersistedSelectionConfig(json) as ProjectDraftConfig;
}

/** A typed incoming replacement cannot introduce unsupported metadata either. */
export function assertSelectionDataReplaceable(value: unknown): void {
  if (hasUnsupportedSelectionBinding(value))
    throw new Error(msg("modelSelection.unsupportedStoredData"));
}

export function assertSelectionJsonReplaceable(json: string | null | undefined): void {
  if (json != null) assertSelectionDataReplaceable(JSON.parse(json));
}

interface StoredThreadSelection {
  config: string;
  agent_kind: string;
  agent_instance_id: string | null;
  session_ref: string | null;
  presentation_mode: string;
  can_resume_with_config: number;
}

/** Call inside the actual writer's transaction, never against a client projection. */
export function assertStoredThreadSelectionReplaceable(
  sqlite: SqliteDatabase,
  id: string,
): StoredThreadSelection | undefined {
  const row = sqlite
    .prepare(
      `SELECT config, agent_kind, agent_instance_id, session_ref, presentation_mode,
        can_resume_with_config FROM threads WHERE id = ?`,
    )
    .get(id) as StoredThreadSelection | undefined;
  if (!row) return undefined;
  assertSelectionJsonReplaceable(row.config);
  return row;
}

/** A stale thread projection may update metadata but cannot remove a saved history pin. */
export function blockedStoredThreadRuntime(
  stored: StoredThreadSelection | undefined,
): StoredThreadSelection | undefined {
  return stored &&
    savedProviderRuntimeRefusal({
      agentKind: stored.agent_kind,
      config: JSON.parse(stored.config) as ThreadConfig,
      ...(stored.session_ref ? { sessionRef: JSON.parse(stored.session_ref) as SessionRef } : {}),
    })
    ? stored
    : undefined;
}

export function assertStoredProjectDraftReplaceable(sqlite: SqliteDatabase, id: string): void {
  const row = sqlite.prepare("SELECT last_draft_config FROM projects WHERE id = ?").get(id) as
    | { last_draft_config: string | null }
    | undefined;
  assertSelectionJsonReplaceable(row?.last_draft_config);
}

/** Both source and canonical rows participate in a merge, including borrowed drafts. */
export function assertProjectMergeSelectionsReplaceable(
  sqlite: SqliteDatabase,
  duplicateIds: ReadonlyMap<string, string>,
): void {
  for (const id of new Set([...duplicateIds.keys(), ...duplicateIds.values()]))
    assertStoredProjectDraftReplaceable(sqlite, id);
}
