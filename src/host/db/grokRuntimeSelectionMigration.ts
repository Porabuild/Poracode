import type Database from "@/shared/sqliteCompat";
import {
  LEGACY_GROK_SDK_AGENT_KIND,
  legacyGrokSdkTarget,
  migrateLegacyGrokSdkSelection,
} from "@/shared/agents/grok/runtimeSelection";

type SqliteDatabase = InstanceType<typeof Database>;

function readConfig(raw: string | null): Record<string, unknown> | undefined {
  if (raw === null) return undefined;
  try {
    const config: unknown = JSON.parse(raw);
    if (config && typeof config === "object" && !Array.isArray(config))
      return config as Record<string, unknown>;
  } catch {
    // Keep an unreadable historical configuration byte-for-byte.
  }
  return undefined;
}

export function migrateGrokSdkRuntimeSelections(sqlite: SqliteDatabase): void {
  // A launch may have durable output or turn timestamps before the provider
  // returns a resumable ID. Treat those rows as history, even after a restart
  // reset their live status to inactive.
  const threadHasHistory = `(
    active_turn_started_at IS NOT NULL OR last_turn_started_at IS NOT NULL
    OR last_turn_ended_at IS NOT NULL OR interrupted_turn IS NOT NULL
    OR NULLIF(terminal_prompt, '') IS NOT NULL
    OR EXISTS (SELECT 1 FROM thread_runtime_items WHERE thread_id = threads.id)
    OR EXISTS (SELECT 1 FROM thread_completed_turns WHERE thread_id = threads.id)
    OR EXISTS (SELECT 1 FROM thread_terminal_scrollback WHERE thread_id = threads.id AND output_length > 0)
  )`;
  for (const [table, keys] of [
    ["threads", "id"],
    ["scheduled_tasks", "id"],
    ["pr_watches", "project_id, pr_number"],
  ] as const) {
    const rows = sqlite
      .prepare(
        `SELECT ${keys}, agent_kind, config, ${table === "threads" ? "session_ref" : "NULL AS session_ref"},
          ${table === "threads" ? threadHasHistory : "0"} AS has_saved_history FROM ${table}
       WHERE agent_kind = ? OR agent_kind GLOB ?`,
      )
      .all(LEGACY_GROK_SDK_AGENT_KIND, `${LEGACY_GROK_SDK_AGENT_KIND}:*`) as Array<{
      id?: string;
      project_id?: string;
      pr_number?: number;
      agent_kind: string;
      config: string | null;
      session_ref: string | null;
      has_saved_history: 0 | 1;
    }>;
    const write = sqlite.prepare(
      `UPDATE ${table} SET agent_kind = ?, config = ? WHERE ${table === "pr_watches" ? "project_id = ? AND pr_number = ?" : "id = ?"}`,
    );
    for (const row of rows) {
      const config = readConfig(row.config);
      if (!config) continue;
      const session = readConfig(row.session_ref);
      const migrated = migrateLegacyGrokSdkSelection(
        {
          agentKind: row.agent_kind,
          config,
          ...(row.session_ref === null
            ? {}
            : {
                sessionRef: {
                  providerSessionId:
                    typeof session?.providerSessionId === "string"
                      ? session.providerSessionId
                      : undefined,
                },
              }),
        },
        row.has_saved_history === 1,
      );
      write.run(
        migrated.agentKind,
        JSON.stringify(migrated.config),
        ...(row.id === undefined ? [row.project_id, row.pr_number] : [row.id]),
      );
    }
  }

  const projectRows = sqlite
    .prepare(
      "SELECT id, last_draft_config FROM projects WHERE last_draft_config LIKE '%' || ? || '%'",
    )
    .all(LEGACY_GROK_SDK_AGENT_KIND) as Array<{ id: string; last_draft_config: string }>;
  const writeDraft = sqlite.prepare("UPDATE projects SET last_draft_config = ? WHERE id = ?");
  for (const row of projectRows) {
    const config = readConfig(row.last_draft_config);
    if (typeof config?.agentKind !== "string" || !legacyGrokSdkTarget(config.agentKind)) continue;
    const migrated = migrateLegacyGrokSdkSelection({ agentKind: config.agentKind, config });
    writeDraft.run(JSON.stringify({ ...migrated.config, agentKind: migrated.agentKind }), row.id);
  }
}
