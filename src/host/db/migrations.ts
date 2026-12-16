import { createThreadWorkspaceGrantsSchema } from "./threadWorkspaceGrantsSchema55";
import {
  assertThreadWorkspaceGrantsPreflight,
  createThreadWorkspaceGrantsSchema56,
} from "./threadWorkspaceGrantsSchema56";
import { migrateScheduleAutomation } from "./scheduleAutomationMigration";
import { createConversationSearchSchema } from "./conversationSearchSchema";
import { randomUUID } from "node:crypto";
import type Database from "@/shared/sqliteCompat";
import {
  isAntigravityAgentKind,
  normalizePersistedAntigravityModelSelection,
  sanitizePersistedAntigravityContextUsage,
} from "@/shared/agents/antigravity";
import { LEGACY_OPENCODE2_KIND, OPENCODE_PROVIDER_KIND } from "@/shared/agents/opencode";
import { repairDuplicateProjects } from "./projectDeduplication";
import { HEAD_CHARS } from "./runtimeStreamCap";
import { createRuntimeStreamHeadSchema } from "./runtimeStreamHeadSchema";
import { createRuntimePayloadOriginSchema } from "./runtimePayloadOriginsSchema";
import { backfillRuntimeInlineImages } from "./runtimeInlineImages";
import { createRuntimeInlineImageSchema } from "./runtimeInlineImagesSchema";
import { writeLegacyMigrationItemStreams } from "./runtimeStreamLegacyMigration";
import { migrateTerminalScrollbackChunks } from "./terminalScrollbackSchema";
import { migrateGrokSdkRuntimeSelections } from "./grokRuntimeSelectionMigration";
import { createHistoryCacheRevisionSchema } from "./historyCacheRevision";

type SqliteDatabase = InstanceType<typeof Database>;

export * from "./databaseRegistry";
export { assertRequiredDatabaseSchema } from "./databaseSchemaValidation";
import { columnNames } from "./databaseSchemaValidation";
import {
  DATABASE_REGISTRY,
  assertSupportedDatabaseSchemaVersion,
  validateMigrationRegistry,
  type DatabaseMigrationMetadata,
} from "./databaseRegistry";

export interface DatabaseMigration extends DatabaseMigrationMetadata {
  readonly migrate: (sqlite: SqliteDatabase) => void;
}

type Entry = (typeof DATABASE_REGISTRY)[number];
function metadata<Version extends Entry["version"]>(version: Version) {
  const entry = DATABASE_REGISTRY.find(
    (row): row is Extract<Entry, { version: Version }> => row.version === version,
  );
  if (!entry) throw new Error("Missing migration metadata for version " + version);
  return entry;
}

function addColumnIfMissing(
  sqlite: SqliteDatabase,
  table: string,
  column: string,
  definition: string,
): void {
  if (!columnNames(sqlite, table).has(column)) {
    sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function createRuntimeItemParentIndex(sqlite: SqliteDatabase): void {
  addColumnIfMissing(sqlite, "thread_runtime_items", "parent_item_id", "TEXT");
  sqlite.exec(
    "CREATE INDEX IF NOT EXISTS idx_runtime_items_thread_parent " +
      "ON thread_runtime_items (thread_id, parent_item_id)",
  );
}

function createRuntimeGoalIndex(sqlite: SqliteDatabase): void {
  sqlite.exec(
    "CREATE INDEX IF NOT EXISTS idx_runtime_items_thread_goal " +
      "ON thread_runtime_items (thread_id, position) WHERE type = 'goal'",
  );
}

function foldContextSuffix(sqlite: SqliteDatabase, table: string, column: string): void {
  const rows = sqlite
    .prepare(`SELECT rowid AS rowid, ${column} AS json FROM ${table} WHERE ${column} IS NOT NULL`)
    .all() as { rowid: number; json: string }[];
  const update = sqlite.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
  const suffix = /\[([0-9]+[mk])\]$/i;
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.json);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const config = parsed as { model?: unknown; contextSize?: unknown };
    if (typeof config.model !== "string") continue;
    const match = config.model.match(suffix);
    if (!match) continue;
    config.model = config.model.slice(0, -match[0].length);
    if (typeof config.contextSize !== "string") {
      config.contextSize = match[1]!.toLowerCase();
    }
    update.run(JSON.stringify(config), row.rowid);
  }
}

function clearAntigravityPromptConsumptionContextUsage(sqlite: SqliteDatabase): void {
  const rows = sqlite
    .prepare(
      `SELECT u.thread_id, u.usage, t.agent_kind
       FROM thread_context_usage AS u
       JOIN threads AS t ON t.id = u.thread_id`,
    )
    .all() as { thread_id: string; usage: string; agent_kind: string }[];
  const update = sqlite.prepare("UPDATE thread_context_usage SET usage = ? WHERE thread_id = ?");
  const remove = sqlite.prepare("DELETE FROM thread_context_usage WHERE thread_id = ?");
  for (const row of rows) {
    if (!isAntigravityAgentKind(row.agent_kind)) continue;
    const sanitized = sanitizePersistedAntigravityContextUsage(row.usage);
    if (sanitized.action === "update") {
      update.run(sanitized.usage, row.thread_id);
    } else if (sanitized.action === "delete") {
      remove.run(row.thread_id);
    }
  }
}

function normalizeRuntimeStreams(sqlite: SqliteDatabase): void {
  const nextRow = sqlite.prepare(
    `SELECT rowid, thread_id, item_id, streams FROM thread_runtime_items
     WHERE rowid > ? AND streams IS NOT NULL AND LENGTH(CAST(streams AS BLOB)) > ?
     ORDER BY rowid ASC LIMIT 1`,
  );
  let rowid = 0;
  for (;;) {
    const row = nextRow.get(rowid, HEAD_CHARS) as
      | { rowid: number; thread_id: string; item_id: string; streams: string }
      | undefined;
    if (!row) return;
    rowid = row.rowid;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.streams);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const streams = parsed as Record<string, string>;
    if (
      !Object.values(streams).some((text) => typeof text === "string" && text.length > HEAD_CHARS)
    ) {
      continue;
    }
    writeLegacyMigrationItemStreams(sqlite, row.thread_id, row.item_id, streams);
  }
}

function repairEmptyThreadModels(sqlite: SqliteDatabase): void {
  const rows = sqlite.prepare("SELECT rowid, config FROM threads").all() as {
    rowid: number;
    config: string;
  }[];
  const update = sqlite.prepare("UPDATE threads SET config = ? WHERE rowid = ?");
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.config);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const config = parsed as { model?: unknown };
    if (typeof config.model !== "string" || config.model.trim().length > 0) continue;
    config.model = "auto";
    update.run(JSON.stringify(config), row.rowid);
  }
}

function normalizeAntigravityAcpConfigs(sqlite: SqliteDatabase): void {
  for (const table of ["threads", "scheduled_tasks", "pr_watches"]) {
    const columns = columnNames(sqlite, table);
    if (!columns.has("agent_kind") || !columns.has("config")) continue;
    const rows = sqlite
      .prepare(
        `SELECT rowid, config, ${columns.has("presentation_mode") ? "presentation_mode" : "NULL"} AS presentation_mode ` +
          `FROM ${table} WHERE agent_kind = 'antigravity'`,
      )
      .all() as { rowid: number; config: string | null; presentation_mode: string | null }[];
    const update = sqlite.prepare(`UPDATE ${table} SET config = ? WHERE rowid = ?`);
    for (const row of rows) {
      if (!row.config) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.config);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      const config = parsed as { model?: unknown; effort?: unknown };
      if (typeof config.model !== "string") continue;
      const normalized = normalizePersistedAntigravityModelSelection(
        config.model,
        typeof config.effort === "string" ? config.effort : undefined,
        table !== "threads" || row.presentation_mode === "gui",
      );
      if (normalized.model === config.model) continue;
      config.model = normalized.model;
      if (normalized.effort) config.effort = normalized.effort;
      update.run(JSON.stringify(config), row.rowid);
    }
  }

  if (!columnNames(sqlite, "projects").has("last_draft_config")) return;
  const drafts = sqlite
    .prepare("SELECT id, last_draft_config FROM projects WHERE last_draft_config IS NOT NULL")
    .all() as { id: string; last_draft_config: string }[];
  const updateDraft = sqlite.prepare("UPDATE projects SET last_draft_config = ? WHERE id = ?");
  for (const row of drafts) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.last_draft_config);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const config = parsed as {
      agentKind?: unknown;
      model?: unknown;
      effort?: unknown;
      presentationMode?: unknown;
    };
    if (config.agentKind !== "antigravity" || typeof config.model !== "string") continue;
    const normalized = normalizePersistedAntigravityModelSelection(
      config.model,
      typeof config.effort === "string" ? config.effort : undefined,
      config.presentationMode === "gui",
    );
    if (normalized.model === config.model) continue;
    config.model = normalized.model;
    if (normalized.effort) config.effort = normalized.effort;
    updateDraft.run(JSON.stringify(config), row.id);
  }
}

/** Offline reference implementations. Managed profiles migrate in Rust. */
export const DATABASE_MIGRATIONS = [
  {
    ...metadata(2),
    migrate: (sqlite) =>
      addColumnIfMissing(sqlite, "threads", "done", "INTEGER NOT NULL DEFAULT 0"),
  },
  {
    ...metadata(3),
    migrate: (sqlite) => addColumnIfMissing(sqlite, "threads", "group_id", "TEXT"),
  },
  {
    ...metadata(4),
    migrate: (sqlite) => addColumnIfMissing(sqlite, "threads", "group_name", "TEXT"),
  },
  {
    ...metadata(5),
    migrate: (sqlite) => addColumnIfMissing(sqlite, "projects", "search_settings", "TEXT"),
  },
  {
    ...metadata(6),
    migrate: (sqlite) =>
      addColumnIfMissing(sqlite, "threads", "starred", "INTEGER NOT NULL DEFAULT 0"),
  },
  {
    ...metadata(7),
    migrate: (sqlite) => {
      foldContextSuffix(sqlite, "threads", "config");
      foldContextSuffix(sqlite, "projects", "last_draft_config");
    },
  },
  {
    ...metadata(8),
    migrate: (sqlite) => {
      addColumnIfMissing(
        sqlite,
        "threads",
        "presentation_mode",
        "TEXT NOT NULL DEFAULT 'terminal'",
      );
      addColumnIfMissing(sqlite, "threads", "agent_instance_id", "TEXT");
    },
  },
  {
    ...metadata(9),
    migrate: (sqlite) =>
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS thread_runtime_items (
          thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          item_id TEXT NOT NULL,
          position INTEGER NOT NULL,
          type TEXT NOT NULL,
          state TEXT NOT NULL,
          payload TEXT,
          streams TEXT,
          PRIMARY KEY (thread_id, item_id)
        );
        CREATE INDEX IF NOT EXISTS idx_runtime_items_thread_pos
          ON thread_runtime_items (thread_id, position);
      `),
  },
  {
    ...metadata(10),
    migrate: (sqlite) =>
      addColumnIfMissing(sqlite, "thread_runtime_items", "parent_item_id", "TEXT"),
  },
  {
    ...metadata(11),
    migrate: (sqlite) => {
      addColumnIfMissing(sqlite, "threads", "active_turn_started_at", "TEXT");
      addColumnIfMissing(sqlite, "threads", "last_turn_started_at", "TEXT");
      addColumnIfMissing(sqlite, "threads", "last_turn_ended_at", "TEXT");
    },
  },
  {
    ...metadata(12),
    migrate: (sqlite) =>
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS thread_completed_turns (
          thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          idx INTEGER NOT NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT NOT NULL,
          anchor_item_id TEXT,
          PRIMARY KEY (thread_id, idx)
        );
      `),
  },
  {
    ...metadata(13),
    migrate: (sqlite) =>
      addColumnIfMissing(sqlite, "projects", "disabled", "INTEGER NOT NULL DEFAULT 0"),
  },
  {
    ...metadata(14),
    migrate: (sqlite) => addColumnIfMissing(sqlite, "threads", "done_at", "TEXT"),
  },
  {
    ...metadata(15),
    migrate: (sqlite) =>
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS thread_context_usage (
          thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
          usage TEXT NOT NULL
        );
      `),
  },
  {
    ...metadata(16),
    migrate: (sqlite) =>
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS project_notes (
          project_id TEXT PRIMARY KEY,
          doc TEXT,
          todos TEXT NOT NULL DEFAULT '[]',
          updated_at TEXT NOT NULL
        );
      `),
  },
  {
    ...metadata(19),
    migrate: (sqlite) =>
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS usage_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          kind TEXT NOT NULL,
          provider TEXT,
          model TEXT,
          mode TEXT,
          fast INTEGER NOT NULL DEFAULT 0,
          effort TEXT,
          name TEXT,
          value INTEGER NOT NULL DEFAULT 1
        );
        CREATE INDEX IF NOT EXISTS idx_usage_events_kind ON usage_events (kind);
      `),
  },
  {
    ...metadata(20),
    migrate: (sqlite) => addColumnIfMissing(sqlite, "threads", "thread_status_source", "TEXT"),
  },
  {
    ...metadata(21),
    migrate: (sqlite) =>
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS scheduled_tasks (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          prompt TEXT NOT NULL,
          agent_kind TEXT NOT NULL,
          config TEXT NOT NULL,
          recurrence TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          next_run_at TEXT,
          last_run_at TEXT,
          last_completed_at TEXT,
          last_status TEXT NOT NULL DEFAULT 'never',
          last_result TEXT,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_next_run
          ON scheduled_tasks (enabled, next_run_at);
      `),
  },
  {
    ...metadata(22),
    migrate: (sqlite) =>
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS scheduled_task_runs (
          id TEXT PRIMARY KEY,
          schedule_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
          thread_id TEXT NOT NULL,
          started_at TEXT NOT NULL,
          completed_at TEXT,
          status TEXT NOT NULL,
          summary TEXT,
          error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_schedule
          ON scheduled_task_runs (schedule_id, started_at DESC);
      `),
  },
  {
    ...metadata(23),
    migrate: (sqlite) => addColumnIfMissing(sqlite, "scheduled_tasks", "project_id", "TEXT"),
  },
  {
    ...metadata(24),
    migrate: (sqlite) => addColumnIfMissing(sqlite, "projects", "mcp_servers", "TEXT"),
  },
  {
    ...metadata(25),
    migrate: (sqlite) =>
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS remote_command_receipts (
          command_id TEXT PRIMARY KEY,
          route TEXT NOT NULL,
          state TEXT NOT NULL,
          response TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_remote_command_receipts_updated
          ON remote_command_receipts (updated_at);
      `),
  },
  {
    ...metadata(26),
    migrate: (sqlite) => addColumnIfMissing(sqlite, "threads", "parent_thread_id", "TEXT"),
  },
  {
    ...metadata(27),
    migrate: (sqlite) =>
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS usage_token_ledger (
          provider TEXT NOT NULL,
          scope_id TEXT NOT NULL,
          epoch INTEGER NOT NULL,
          last_counter INTEGER NOT NULL,
          PRIMARY KEY (provider, scope_id, epoch)
        );
        CREATE TABLE IF NOT EXISTS usage_token_samples (
          sample_id TEXT PRIMARY KEY,
          ts INTEGER NOT NULL
        );
      `),
  },
  {
    ...metadata(28),
    migrate: (sqlite) =>
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS pr_watches (
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          pr_number INTEGER NOT NULL,
          head_branch TEXT NOT NULL,
          worktree_path TEXT,
          watch_enabled INTEGER NOT NULL DEFAULT 1,
          auto_merge INTEGER NOT NULL DEFAULT 0,
          agent_kind TEXT,
          config TEXT,
          last_comment_cursor TEXT,
          last_review_comment_cursor TEXT,
          last_review_cursor TEXT,
          last_check_key TEXT,
          active_thread_id TEXT,
          last_error TEXT,
          PRIMARY KEY (project_id, pr_number)
        );
      `),
  },
  {
    ...metadata(29),
    migrate: (sqlite) => addColumnIfMissing(sqlite, "projects", "workspace_id", "TEXT"),
  },
  {
    ...metadata(30),
    migrate: repairEmptyThreadModels,
  },
  {
    ...metadata(31),
    migrate: (sqlite) => addColumnIfMissing(sqlite, "projects", "worktree_location", "TEXT"),
  },
  {
    ...metadata(32),
    migrate: (sqlite) => addColumnIfMissing(sqlite, "pr_watches", "blocked_reason", "TEXT"),
  },
  {
    ...metadata(33),
    migrate: (sqlite) => addColumnIfMissing(sqlite, "projects", "gh_account", "TEXT"),
  },
  {
    ...metadata(34),
    migrate: (sqlite) => addColumnIfMissing(sqlite, "projects", "icon", "TEXT"),
  },
  {
    ...metadata(35),
    migrate: (sqlite) => {
      addColumnIfMissing(sqlite, "threads", "archived_at", "TEXT");
      sqlite.exec(
        "UPDATE threads SET archived_at = updated_at WHERE archived = 1 AND archived_at IS NULL",
      );
    },
  },
  {
    ...metadata(36),
    migrate: (sqlite) => {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS thread_runtime_item_stream_chunks (
          thread_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          stream TEXT NOT NULL,
          seq INTEGER NOT NULL,
          chars INTEGER NOT NULL,
          text TEXT NOT NULL,
          PRIMARY KEY (thread_id, item_id, stream, seq),
          FOREIGN KEY (thread_id, item_id)
            REFERENCES thread_runtime_items (thread_id, item_id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS thread_runtime_item_stream_state (
          thread_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          stream TEXT NOT NULL,
          next_seq INTEGER NOT NULL,
          tail_chars INTEGER NOT NULL,
          elided_chars INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (thread_id, item_id, stream),
          FOREIGN KEY (thread_id, item_id)
            REFERENCES thread_runtime_items (thread_id, item_id) ON DELETE CASCADE
        );
      `);
      normalizeRuntimeStreams(sqlite);
    },
  },
  {
    ...metadata(37),
    // Workspace a Home thread was created in. Existing rows deliberately stay
    // NULL: an untagged Home thread remains visible in every workspace (the
    // same unfiled rule projects use), so pre-upgrade threads keep today's
    // behavior instead of vanishing from sidebars.
    migrate: (sqlite) => addColumnIfMissing(sqlite, "threads", "workspace_id", "TEXT"),
  },
  {
    ...metadata(38),
    migrate: createRuntimeItemParentIndex,
  },
  {
    ...metadata(39),
    migrate: (sqlite) => {
      const legacyKind = "acp-generic:antigravity-acp";
      const threadColumns = columnNames(sqlite, "threads");
      if (threadColumns.has("agent_kind")) {
        sqlite
          .prepare(
            threadColumns.has("agent_instance_id")
              ? "UPDATE threads SET agent_kind = 'antigravity', agent_instance_id = NULL WHERE agent_kind = ?"
              : "UPDATE threads SET agent_kind = 'antigravity' WHERE agent_kind = ?",
          )
          .run(legacyKind);
      }
      for (const table of ["scheduled_tasks", "pr_watches"]) {
        if (columnNames(sqlite, table).has("agent_kind")) {
          sqlite
            .prepare(`UPDATE ${table} SET agent_kind = 'antigravity' WHERE agent_kind = ?`)
            .run(legacyKind);
        }
      }
      // Project drafts remember the last-composed provider/model — the last
      // persisted copy of the dead kind. Rewriting it keeps every upgraded
      // project's remembered draft selection instead of silently falling back
      // to the first installed agent on the next new thread.
      if (columnNames(sqlite, "projects").has("last_draft_config")) {
        const selectDrafts = sqlite
          .prepare("SELECT id, last_draft_config FROM projects WHERE last_draft_config IS NOT NULL")
          .all() as { id: string; last_draft_config: string }[];
        const updateDraft = sqlite.prepare(
          "UPDATE projects SET last_draft_config = ? WHERE id = ?",
        );
        for (const row of selectDrafts) {
          try {
            const config = JSON.parse(row.last_draft_config) as {
              agentKind?: unknown;
            };
            if (config?.agentKind !== legacyKind) continue;
            config.agentKind = "antigravity";
            (config as { presentationMode?: string }).presentationMode = "gui";
            updateDraft.run(JSON.stringify(config), row.id);
          } catch {
            // Unparseable draft config — leave it; readers fall back safely.
          }
        }
      }
    },
  },
  {
    ...metadata(40),
    migrate: normalizeAntigravityAcpConfigs,
  },
  {
    ...metadata(41),
    // v39 originally omitted project drafts and could reinterpret the one
    // ACP/CLI-overlapping 3.5 slug. Re-run the now context-aware repair for
    // profiles that already recorded schema 39 in a dev or nightly build.
    migrate: normalizeAntigravityAcpConfigs,
  },
  {
    ...metadata(42),
    migrate: (sqlite) =>
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS main_created_threads (
          thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE
        );
      `),
  },
  {
    ...metadata(43),
    migrate: (sqlite) =>
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS thread_terminal_scrollback (
          thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
          transcript TEXT NOT NULL,
          output_length INTEGER NOT NULL
        );
      `),
  },
  {
    ...metadata(44),
    // Early native-remote builds used versions 32/33 for the two tables above
    // while master used those numbers for columns. Reassert both master-side
    // columns so databases created by either lineage converge safely.
    migrate: (sqlite) => {
      addColumnIfMissing(sqlite, "pr_watches", "blocked_reason", "TEXT");
      addColumnIfMissing(sqlite, "projects", "gh_account", "TEXT");
    },
  },
  {
    ...metadata(45),
    // Durable journal for the backend-owned compound checkpoint revert. Each
    // row freezes the server-derived plan (turn count, project location,
    // provider config) before any external side effect and records every
    // phase, so a crash or retry can resume without re-executing the
    // destructive relative provider rollback. Settled rows age out through
    // the startup retention purge; `running` rows stay resumable.
    migrate: (sqlite) => {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS checkpoint_revert_operations (
          operation_key TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          checkpoint_item_id TEXT NOT NULL,
          num_turns INTEGER NOT NULL,
          project_location_json TEXT,
          config_json TEXT,
          provider_phase TEXT NOT NULL,
          files_phase TEXT NOT NULL,
          truncate_phase TEXT NOT NULL,
          removed_anchors_json TEXT,
          outcome TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_checkpoint_revert_ops_thread
          ON checkpoint_revert_operations (thread_id, updated_at);
      `);
    },
  },
  {
    ...metadata(46),
    // WS2 stage 3: the absolute provider revert target, journalled BEFORE the
    // restore side effect. A resumed operation restores from this stored
    // anchor instead of re-creating it (re-creating would re-plan against a
    // possibly-mutated conversation) and never re-runs the relative rollback.
    migrate: (sqlite) => {
      addColumnIfMissing(sqlite, "checkpoint_revert_operations", "provider_anchor_json", "TEXT");
    },
  },
  {
    ...metadata(47),
    // D4 classification: forward-only. Rows preserved as `uncertain` are a
    // state the pre-47 receipt reader does not know; a code symlink swap alone
    // cannot undo this migration, so the upgrade path captures a consistent
    // backup before the candidate runs it.
    // B2: bind each idempotency key to the stable remote session principal and
    // the canonical validated request digest, and stop deleting interrupted
    // receipts at startup. Pre-binding `in_progress` rows cannot be attributed
    // to a principal or a validated body, so they are preserved as `uncertain`
    // — a deterministic retry must return a typed ambiguous outcome (or be
    // reconciled through a route journal) instead of blindly re-executing an
    // external effect.
    migrate: (sqlite) => {
      addColumnIfMissing(sqlite, "remote_command_receipts", "principal_id", "TEXT");
      addColumnIfMissing(sqlite, "remote_command_receipts", "request_digest", "TEXT");
      sqlite.exec(`
        CREATE INDEX IF NOT EXISTS idx_remote_command_receipts_principal
          ON remote_command_receipts (principal_id, updated_at);
        UPDATE remote_command_receipts SET state = 'uncertain' WHERE state = 'in_progress';
      `);
    },
  },
  {
    ...metadata(48),
    // B1 classification: forward-only. The evidence tables describe a boot
    // generation and surviving-touch protocol the pre-48 runtime does not
    // know; a code symlink swap alone cannot undo the forward migration, so
    // the upgrade path captures a consistent backup before the candidate runs
    // it. `assertRequiredDatabaseSchema` refuses a pre-48 database opened in
    // validate mode until a runtime owner migrates it once.
    // Durable canonical-gap evidence (B1). `runtime_persistence_epoch` is the
    // singleton boot generation: `armed = 1` means the boot that owns `epoch`
    // has not cleanly closed. A canonical event may be admitted only after
    // that boot armed and `thread_runtime_epoch_touches` recorded the thread,
    // so a crash or refused gap write always leaves durable evidence. Exact
    // gap evidence in `thread_runtime_gaps` wins over touches in any epoch and
    // is cleared only by an authoritative rebase (replace/reset/delete).
    migrate: (sqlite) => {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS runtime_persistence_epoch (
          id        INTEGER PRIMARY KEY CHECK (id = 1),
          epoch     INTEGER NOT NULL DEFAULT 0,
          armed     INTEGER NOT NULL DEFAULT 0,
          armed_at  INTEGER
        );
        INSERT OR IGNORE INTO runtime_persistence_epoch (id, epoch, armed) VALUES (1, 0, 0);
        CREATE TABLE IF NOT EXISTS thread_runtime_gaps (
          thread_id       TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
          reason          TEXT NOT NULL,
          refused_events  INTEGER NOT NULL DEFAULT 0,
          refused_bytes   INTEGER NOT NULL DEFAULT 0,
          epoch           INTEGER NOT NULL,
          created_at      INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS thread_runtime_epoch_touches (
          thread_id   TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          epoch       INTEGER NOT NULL,
          touched_at  INTEGER NOT NULL,
          PRIMARY KEY (thread_id, epoch)
        );
      `);
    },
  },
  {
    ...metadata(49),
    // B1 classification: forward-only. The acknowledgement semantics are
    // invisible to pre-49 code (which would ignore the notice and treat an
    // acknowledged thread's committed prefix as complete), and episode
    // identities minted here cannot be reconstructed by an older writer, so a
    // code symlink swap is not a data rollback. `assertRequiredDatabaseSchema`
    // refuses a pre-49 database opened in validate mode until a runtime owner
    // migrates it once.
    // GUI durable-gap recovery (B1). `thread_runtime_gaps.episode_id` is the
    // persisted opaque episode identity: a random UUID allocated on the first
    // insert of a gap row and preserved on accumulation, backfilled here for
    // rows that predate this migration. `thread_runtime_gap_notices` is the
    // one-row-per-thread durable history-incomplete notice: it survives normal
    // turns, rebase, and truncation, and cascades with the thread. No episode
    // ledger is added: the gap row's own UUID is the identity, and a new
    // episode after acknowledgment/reset/delete mints a fresh UUID even under
    // a frozen/backward clock.
    migrate: (sqlite) => {
      addColumnIfMissing(sqlite, "thread_runtime_gaps", "episode_id", "TEXT");
      const rows = sqlite
        .prepare("SELECT thread_id FROM thread_runtime_gaps WHERE episode_id IS NULL")
        .all() as Array<{ thread_id: string }>;
      const bind = sqlite.prepare(
        "UPDATE thread_runtime_gaps SET episode_id = ? WHERE thread_id = ? AND episode_id IS NULL",
      );
      for (const row of rows) bind.run(randomUUID(), row.thread_id);
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS thread_runtime_gap_notices (
          thread_id              TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
          acknowledged_token     TEXT NOT NULL,
          source                 TEXT NOT NULL,
          reason                 TEXT NOT NULL,
          refused_events         INTEGER NOT NULL DEFAULT 0,
          refused_bytes          INTEGER NOT NULL DEFAULT 0,
          acknowledged_count     INTEGER NOT NULL DEFAULT 1,
          first_acknowledged_at  INTEGER NOT NULL,
          last_acknowledged_at   INTEGER NOT NULL
        );
      `);
    },
  },
  {
    ...metadata(50),
    // Master used schema 42 for project deduplication while v2 used it for
    // main-created thread ownership. Reassert that table for profiles upgraded
    // from either lineage, then apply the project repair on both paths.
    // Removing duplicate identities and remapping their references is not a
    // code-only rollback: preserve a pre-upgrade backup.
    migrate: (sqlite) => {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS main_created_threads (
          thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE
        );
      `);
      repairDuplicateProjects(sqlite);
    },
  },
  {
    ...metadata(51),
    migrate: (sqlite) => {
      sqlite.exec(`
        UPDATE checkpoint_revert_operations
        SET provider_phase = 'ambiguous'
        WHERE outcome IN ('running', 'failed')
          AND provider_phase = 'pending'
          AND provider_anchor_json IS NULL
          AND num_turns > 0;
      `);
    },
  },
  {
    ...metadata(52),
    // Old transcripts remain readable, but post-upgrade chunk writes cannot be
    // served by the old whole-transcript reader. Code-only rollback is unsafe.
    migrate: migrateTerminalScrollbackChunks,
  },
  {
    ...metadata(53),
    // Post-upgrade append blocks extend an immutable seed. Older whole-head
    // readers omit those blocks, so code-only rollback cannot serve new writes.
    migrate: createRuntimeStreamHeadSchema,
  },
  {
    ...metadata(54),
    // Older artifacts cannot enforce current-payload custody. Downgrading and
    // accepting writes could leave false proof for a later upgraded reader.
    migrate: createRuntimePayloadOriginSchema,
  },
  {
    ...metadata(55),
    // Older code cannot honor committed authorization or pending replacement custody.
    migrate: createThreadWorkspaceGrantsSchema,
  },
  {
    ...metadata(56),
    // Old readers cannot distinguish owner-only revisions from explicitly committed scope.
    migrate: (sqlite) => {
      // Divergent legacy schemas may still lack safe owner columns. Repair them
      // before the backfill UPDATE evaluates the frozen schema55 custody guards.
      // Repair preflights custody DDL and the persistent trigger inventory first;
      // its own backfill must not execute a conflicting authority-table trigger.
      repairSafeSchemaDrift(sqlite);
      createThreadWorkspaceGrantsSchema56(sqlite);
    },
  },
  {
    ...metadata(57),
    // Writer semantics changed; historical selections must never be stamped
    // or rewritten by this forward-only, deliberately data-no-op boundary.
    migrate: () => {},
  },
  {
    ...metadata(58),
    // Index-only: canonical rows and all older reader/writer semantics remain valid.
    migrate: createRuntimeGoalIndex,
  },
  {
    ...metadata(59),
    // New recurrence/status meanings cannot be served by older schedule readers.
    migrate: migrateScheduleAutomation,
  },
  {
    ...metadata(60),
    // Only restart suspicion is removed; committed history and recorded losses stay valid.
    migrate: (sqlite) => {
      sqlite.exec(`DELETE FROM thread_runtime_gap_notices
        WHERE source = 'suspect' AND reason = 'unclean-epoch'
          AND refused_events = 0 AND refused_bytes = 0`);
    },
  },
  {
    ...metadata(61),
    // Repair legacy lifecycle state without changing the row format or text;
    // older readers accept completed thoughts, so rollback remains compatible.
    migrate: (sqlite) => {
      sqlite.exec(`UPDATE thread_runtime_items AS thought
        SET state = 'completed'
        FROM (
          SELECT turn.thread_id, MAX(anchor.position) AS position
          FROM thread_completed_turns AS turn
          JOIN thread_runtime_items AS anchor
            ON anchor.thread_id = turn.thread_id AND anchor.item_id = turn.anchor_item_id
          GROUP BY turn.thread_id
        ) AS settled
        WHERE thought.type = 'reasoning' AND thought.state != 'completed'
          AND thought.parent_item_id IS NULL
          AND thought.thread_id = settled.thread_id
          AND thought.position <= settled.position`);
    },
  },
  {
    ...metadata(62),
    // Old token rows and cumulative baselines remain valid but unpriced. No history is inferred.
    migrate: (sqlite) => {
      sqlite.exec("ALTER TABLE usage_events ADD COLUMN cost_details TEXT");
      sqlite.exec("ALTER TABLE usage_token_ledger ADD COLUMN cost_details TEXT");
      sqlite.exec(
        "CREATE INDEX idx_usage_token_ledger_scope ON usage_token_ledger (scope_id, epoch)",
      );
    },
  },
  {
    ...metadata(63),
    // Rebuildable FTS projection; old canonical history stays byte-for-byte valid.
    migrate: createConversationSearchSchema,
  },
  {
    ...metadata(64),
    // Additive: previous rows have no fork provenance and remain valid.
    migrate: (sqlite) => {
      addColumnIfMissing(sqlite, "threads", "forked_from", "TEXT");
      sqlite.exec(`CREATE TABLE IF NOT EXISTS thread_fork_contexts (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
        version INTEGER NOT NULL CHECK(version = 1),
        content TEXT NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0, 1))
      )`);
    },
  },
  {
    ...metadata(65),
    // Legacy NULL requires explicit re-arming; never infer the active account.
    // Versioned public scope is execution authority, separate from status patches.
    migrate: (sqlite) => addColumnIfMissing(sqlite, "pr_watches", "review_scope", "TEXT"),
  },
  {
    ...metadata(66),
    // Index-only: existing rows and all cursor formats remain valid. Avoid
    // updated_at indexes, which amplify writes on frequent metadata updates.
    migrate: (sqlite) => {
      sqlite.exec(`
        CREATE INDEX IF NOT EXISTS idx_threads_catalog_manual ON threads(sort_order, id);
        CREATE INDEX IF NOT EXISTS idx_projects_catalog_manual ON projects(sort_order, id);
      `);
    },
  },
  {
    ...metadata(67),
    // Additive: a new aggregate the usage ledger fills going forward. Existing
    // threads stay valid with no per-thread history (no backfill: usage_events
    // carries no thread id), and older app versions ignore the table.
    migrate: (sqlite) => {
      sqlite.exec(`CREATE TABLE IF NOT EXISTS thread_token_usage (
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        member TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        input INTEGER NOT NULL DEFAULT 0,
        output INTEGER NOT NULL DEFAULT 0,
        cache_read INTEGER NOT NULL DEFAULT 0,
        cache_write INTEGER NOT NULL DEFAULT 0,
        total INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        priced_total INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (thread_id, member, provider, model)
      )`);
    },
  },
  {
    ...metadata(68),
    // Additive: NULL marks a sample counted before its basis was recorded; the
    // ledger keeps those exact-once as before and counts growth only for rows
    // that record what was counted. Older app versions ignore the columns.
    migrate: (sqlite) => {
      addColumnIfMissing(sqlite, "usage_token_samples", "counted", "INTEGER");
      addColumnIfMissing(sqlite, "usage_token_samples", "counted_tokens", "TEXT");
    },
  },
  {
    ...metadata(69),
    // Additive nullable columns; older app versions ignore them.
    migrate: (sqlite) => {
      addColumnIfMissing(sqlite, "projects", "worktree_base_branch", "TEXT");
      addColumnIfMissing(sqlite, "projects", "pinned_branches", "TEXT");
    },
  },
  {
    ...metadata(70),
    // Additive to released schema 69. Unreleased PR builds used 66 and 69;
    // preserve their markers and install the branch pins skipped by PR schema69.
    // Private "stopped" markers remember accepted Stop until boot; old readers
    // ignore unknown marker values, and clients still see only error/restart.
    migrate: (sqlite) => {
      addColumnIfMissing(sqlite, "threads", "interrupted_turn", "TEXT");
      addColumnIfMissing(sqlite, "projects", "worktree_base_branch", "TEXT");
      addColumnIfMissing(sqlite, "projects", "pinned_branches", "TEXT");
      // PR-only schema66 profiles predate master's index migration with the
      // same number. Ensure both intentions survive that upgrade too.
      sqlite.exec(`
        CREATE INDEX IF NOT EXISTS idx_threads_catalog_manual ON threads(sort_order, id);
        CREATE INDEX IF NOT EXISTS idx_projects_catalog_manual ON projects(sort_order, id);
      `);
    },
  },
  {
    ...metadata(71),
    // Additive nullable column; older app versions ignore it, so a project's
    // plugin overrides are simply inert on a downgraded build.
    migrate: (sqlite) => addColumnIfMissing(sqlite, "projects", "plugin_overrides", "TEXT"),
  },
  {
    ...metadata(72),
    // Rewrites canonical >= 8 KiB inline image strings in thread_runtime_items.payload
    // into compact content-addressed stubs backed by runtime_inline_image_blobs and
    // thread_runtime_item_image_refs; older builds would treat those stubs as plain
    // JSON objects instead of inline images.
    migrate: (sqlite) => {
      createRuntimeInlineImageSchema(sqlite);
      backfillRuntimeInlineImages(sqlite);
    },
  },
  {
    ...metadata(73),
    // Additive transactional invalidation; old history is retained and receives
    // a fresh incarnation. Pre-revision client caches cannot prove freshness.
    migrate: createHistoryCacheRevisionSchema,
  },
  {
    ...metadata(74),
    // Additive to schema73: old rows keep an unknown explanation (NULL).
    // The existing optional errorMessage wire field needs no protocol/cache
    // bump; catalog and history reads project the newly durable value.
    migrate: (sqlite) => addColumnIfMissing(sqlite, "threads", "error_message", "TEXT"),
  },
  {
    ...metadata(75),
    // Drops per-turn PromptResponse consumption that previously overwrote
    // Antigravity thread_context_usage while retaining any valid window limit;
    // remaining rows keep threadContextUsageSchema and bump history revisions.
    migrate: clearAntigravityPromptConsumptionContextUsage,
  },
  {
    ...metadata(76),
    // Additive tables. Older builds refuse this schema version, so they never
    // read the tables. Dropping them on a code rollback loses only memory rows,
    // which that older build did not own.
    migrate: (sqlite) => {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS memory_entries (
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          project_id TEXT,
          category TEXT NOT NULL,
          summary TEXT NOT NULL,
          body TEXT NOT NULL,
          confidence REAL NOT NULL,
          polarity TEXT NOT NULL,
          quote TEXT,
          locked_by_user INTEGER NOT NULL DEFAULT 0,
          pinned INTEGER NOT NULL DEFAULT 0,
          archived INTEGER NOT NULL DEFAULT 0,
          usage_count INTEGER NOT NULL DEFAULT 0,
          last_used_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          source TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_memory_entries_scope
          ON memory_entries (scope, project_id, archived);
        CREATE TABLE IF NOT EXISTS memory_candidates (
          id TEXT PRIMARY KEY,
          thread_id TEXT,
          project_id TEXT,
          scope TEXT NOT NULL,
          category TEXT NOT NULL,
          statement TEXT NOT NULL,
          quote TEXT,
          polarity TEXT NOT NULL,
          confidence REAL NOT NULL,
          explicit INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS memory_capture_spool (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          project_id TEXT,
          text TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS memory_thread_state (
          thread_id TEXT PRIMARY KEY,
          mode TEXT NOT NULL DEFAULT 'learn',
          last_item_position INTEGER NOT NULL DEFAULT -1,
          next_attempt_at TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS memory_dream_runs (
          id TEXT PRIMARY KEY,
          scope_key TEXT NOT NULL,
          started_at TEXT NOT NULL,
          finished_at TEXT,
          report_json TEXT NOT NULL,
          undo_json TEXT,
          undone INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS memory_skill_suggestions (
          id TEXT PRIMARY KEY,
          project_id TEXT,
          name TEXT NOT NULL,
          description TEXT NOT NULL,
          body TEXT NOT NULL,
          scope TEXT NOT NULL,
          availability TEXT NOT NULL,
          why TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS memory_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
    },
  },
  {
    ...metadata(77),
    // Additive column and tombstone table for cross-environment memory sync.
    migrate: (sqlite) => {
      addColumnIfMissing(sqlite, "memory_entries", "repo_key", "TEXT");
      sqlite.exec(`
        CREATE INDEX IF NOT EXISTS idx_memory_entries_repo
          ON memory_entries (scope, repo_key, archived);
        CREATE TABLE IF NOT EXISTS memory_tombstones (
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          project_id TEXT,
          repo_key TEXT,
          deleted_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    ...metadata(78),
    // A rollback to an unguarded writer could overwrite newer notes.
    migrate: (sqlite) => addColumnIfMissing(sqlite, "project_notes", "revision", "TEXT"),
  },
  {
    ...metadata(79),
    // Rewrites legacy opencode2 rows onto the unified OpenCode provider ID;
    // older binaries still map that ID to OpenCode 1, so rollback is unsafe.
    migrate: (sqlite) => {
      const migrateConfigRecord = (value: unknown): boolean => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return false;
        const record = value as Record<string, unknown>;
        let changed = false;
        if (record.agentKind === LEGACY_OPENCODE2_KIND) {
          record.agentKind = OPENCODE_PROVIDER_KIND;
          changed = true;
        }
        const binding = record.selectionBinding;
        if (binding && typeof binding === "object" && !Array.isArray(binding)) {
          const owner = (binding as Record<string, unknown>).owner;
          if (
            owner &&
            typeof owner === "object" &&
            !Array.isArray(owner) &&
            (owner as Record<string, unknown>).agentKind === LEGACY_OPENCODE2_KIND
          ) {
            (owner as Record<string, unknown>).agentKind = OPENCODE_PROVIDER_KIND;
            changed = true;
          }
        }
        const crew = record.crew;
        if (crew && typeof crew === "object" && !Array.isArray(crew)) {
          const crewObj = crew as Record<string, unknown>;
          if (migrateConfigRecord(crewObj.lead)) changed = true;
          if (Array.isArray(crewObj.roles)) {
            for (const role of crewObj.roles) {
              if (!role || typeof role !== "object" || Array.isArray(role)) continue;
              const roleObj = role as Record<string, unknown>;
              if (migrateConfigRecord(roleObj.selection)) changed = true;
              if (Array.isArray(roleObj.fallbacks)) {
                for (const fallback of roleObj.fallbacks) {
                  if (migrateConfigRecord(fallback)) changed = true;
                }
              }
            }
          }
        }
        return changed;
      };
      const migrateJsonColumn = (table: string, idColumn: string, jsonColumn: string) => {
        if (!columnNames(sqlite, table).has(jsonColumn)) return;
        const rows = sqlite
          .prepare(
            `SELECT ${idColumn} AS id, ${jsonColumn} AS raw FROM ${table} WHERE ${jsonColumn} IS NOT NULL AND ${jsonColumn} LIKE '%' || ? || '%'`,
          )
          .all(LEGACY_OPENCODE2_KIND) as { id: string | number; raw: string }[];
        const update = sqlite.prepare(
          `UPDATE ${table} SET ${jsonColumn} = ? WHERE ${idColumn} = ?`,
        );
        for (const row of rows) {
          try {
            const parsed = JSON.parse(row.raw) as unknown;
            if (!migrateConfigRecord(parsed)) continue;
            update.run(JSON.stringify(parsed), row.id);
          } catch {
            // Unparseable JSON stays untouched; readers fall back safely.
          }
        }
      };

      for (const table of ["threads", "scheduled_tasks", "pr_watches"] as const) {
        if (columnNames(sqlite, table).has("agent_kind")) {
          sqlite
            .prepare(`UPDATE ${table} SET agent_kind = ? WHERE agent_kind = ?`)
            .run(OPENCODE_PROVIDER_KIND, LEGACY_OPENCODE2_KIND);
        }
      }

      migrateJsonColumn("projects", "id", "last_draft_config");
      migrateJsonColumn("threads", "id", "config");
      migrateJsonColumn("scheduled_tasks", "id", "config");
      if (columnNames(sqlite, "pr_watches").has("config")) {
        const rows = sqlite
          .prepare(
            `SELECT project_id, pr_number, config AS raw FROM pr_watches WHERE config IS NOT NULL AND config LIKE '%' || ? || '%'`,
          )
          .all(LEGACY_OPENCODE2_KIND) as { project_id: string; pr_number: number; raw: string }[];
        const updateWatch = sqlite.prepare(
          "UPDATE pr_watches SET config = ? WHERE project_id = ? AND pr_number = ?",
        );
        for (const row of rows) {
          try {
            const parsed = JSON.parse(row.raw) as unknown;
            if (!migrateConfigRecord(parsed)) continue;
            updateWatch.run(JSON.stringify(parsed), row.project_id, row.pr_number);
          } catch {
            // Unparseable watch config stays untouched.
          }
        }
      }

      if (columnNames(sqlite, "usage_events").has("provider")) {
        sqlite
          .prepare("UPDATE usage_events SET provider = ? WHERE provider = ?")
          .run(OPENCODE_PROVIDER_KIND, LEGACY_OPENCODE2_KIND);
      }

      const ledgerCols = columnNames(sqlite, "usage_token_ledger");
      if (ledgerCols.has("provider")) {
        if (ledgerCols.has("cost_details")) {
          sqlite
            .prepare(
              `INSERT INTO usage_token_ledger (provider, scope_id, epoch, last_counter, cost_details)
               SELECT ?, scope_id, epoch, last_counter, cost_details
               FROM usage_token_ledger
               WHERE provider = ?
               ON CONFLICT(provider, scope_id, epoch) DO UPDATE SET
                 cost_details = CASE
                   WHEN excluded.last_counter > usage_token_ledger.last_counter
                     THEN excluded.cost_details
                   ELSE usage_token_ledger.cost_details
                 END,
                 last_counter = MAX(usage_token_ledger.last_counter, excluded.last_counter)`,
            )
            .run(OPENCODE_PROVIDER_KIND, LEGACY_OPENCODE2_KIND);
        } else {
          sqlite
            .prepare(
              `INSERT INTO usage_token_ledger (provider, scope_id, epoch, last_counter)
               SELECT ?, scope_id, epoch, last_counter
               FROM usage_token_ledger
               WHERE provider = ?
               ON CONFLICT(provider, scope_id, epoch) DO UPDATE SET
                 last_counter = MAX(usage_token_ledger.last_counter, excluded.last_counter)`,
            )
            .run(OPENCODE_PROVIDER_KIND, LEGACY_OPENCODE2_KIND);
        }
        sqlite
          .prepare("DELETE FROM usage_token_ledger WHERE provider = ?")
          .run(LEGACY_OPENCODE2_KIND);
      }

      if (columnNames(sqlite, "thread_token_usage").has("provider")) {
        sqlite
          .prepare(
            `INSERT INTO thread_token_usage
               (thread_id, member, provider, model, input, output, cache_read, cache_write, total,
                cost_usd, priced_total, updated_at)
             SELECT thread_id, member, ?, model, input, output, cache_read, cache_write, total,
                    cost_usd, priced_total, updated_at
             FROM thread_token_usage
             WHERE provider = ?
             ON CONFLICT(thread_id, member, provider, model) DO UPDATE SET
               input = thread_token_usage.input + excluded.input,
               output = thread_token_usage.output + excluded.output,
               cache_read = thread_token_usage.cache_read + excluded.cache_read,
               cache_write = thread_token_usage.cache_write + excluded.cache_write,
               total = thread_token_usage.total + excluded.total,
               cost_usd = thread_token_usage.cost_usd + excluded.cost_usd,
               priced_total = thread_token_usage.priced_total + excluded.priced_total,
               updated_at = MAX(thread_token_usage.updated_at, excluded.updated_at)`,
          )
          .run(OPENCODE_PROVIDER_KIND, LEGACY_OPENCODE2_KIND);
        sqlite
          .prepare("DELETE FROM thread_token_usage WHERE provider = ?")
          .run(LEGACY_OPENCODE2_KIND);
      }
    },
  },
  {
    ...metadata(80),
    // Additive nullable width markers beside the raw scrollback bytes:
    // existing rows keep NULL (unknown widths), and every raw read stays
    // byte-identical whether or not geometry was ever recorded.
    migrate: (sqlite) =>
      addColumnIfMissing(sqlite, "thread_terminal_scrollback", "column_changes", "TEXT"),
  },
  {
    ...metadata(81),
    migrate: migrateGrokSdkRuntimeSelections,
  },
  {
    // Older databases have no grants; upgrading leaves them denied until a
    // trusted prompt is delivered. The additive table permits rollback.
    ...metadata(82),
    migrate: (sqlite) => {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS thread_cross_host_read_grants (
          receiving_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          foreign_thread_ref TEXT NOT NULL,
          source_host_id TEXT NOT NULL,
          source_thread_id TEXT NOT NULL,
          source_item_id TEXT NOT NULL,
          grant_id TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending', 'active')),
          created_at TEXT NOT NULL,
          PRIMARY KEY (receiving_thread_id, foreign_thread_ref, grant_id)
        )
      `);
    },
  },
  {
    ...metadata(83),
    // Older rows have no known re-adoption boundaries; raw history is unchanged.
    migrate: (sqlite) =>
      addColumnIfMissing(sqlite, "thread_terminal_scrollback", "generation_boundaries", "TEXT"),
  },
  {
    ...metadata(84),
    // Additive ledger table only: pre-upgrade rows simply have no ledger
    // entries, which the continuity decision matrix already treats as a
    // generation replacement (never fabricated continuity).
    migrate: (sqlite) =>
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS thread_terminal_stream_ledger (
          execution_generation_id TEXT NOT NULL,
          stream_generation_id TEXT NOT NULL,
          scope_key TEXT NOT NULL,
          root_id TEXT NOT NULL,
          committed_high_water_byte INTEGER NOT NULL CHECK(committed_high_water_byte >= 0),
          commit_seq INTEGER NOT NULL CHECK(commit_seq > 0),
          committed_at TEXT NOT NULL,
          PRIMARY KEY (execution_generation_id, stream_generation_id)
        );
        CREATE INDEX IF NOT EXISTS idx_stream_ledger_scope
          ON thread_terminal_stream_ledger (scope_key);
      `),
  },
] as const satisfies readonly DatabaseMigration[];

function writeSchemaVersion(sqlite: SqliteDatabase, version: number): void {
  sqlite
    .prepare(
      "INSERT INTO app_state (key, value) VALUES ('schema_version', ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(String(version));
}

/** Validation-only opens need the same newer-artifact refusal as migrations. */
export function runDatabaseMigrations(sqlite: SqliteDatabase, storedVersion: number): void {
  validateMigrationRegistry(DATABASE_MIGRATIONS);
  assertSupportedDatabaseSchemaVersion(storedVersion);

  for (const migration of DATABASE_MIGRATIONS) {
    if (migration.version <= storedVersion) continue;
    sqlite.transaction(() => {
      migration.migrate(sqlite);
      writeSchemaVersion(sqlite, migration.version);
    })();
  }
}

const SAFE_COLUMN_REPAIRS = [
  ["projects", "search_settings", "TEXT"],
  ["projects", "icon", "TEXT"],
  ["projects", "worktree_location", "TEXT"],
  ["projects", "mcp_servers", "TEXT"],
  ["projects", "gh_account", "TEXT"],
  ["projects", "worktree_base_branch", "TEXT"],
  ["projects", "pinned_branches", "TEXT"],
  ["projects", "plugin_overrides", "TEXT"],
  ["projects", "workspace_id", "TEXT"],
  ["projects", "disabled", "INTEGER NOT NULL DEFAULT 0"],
  ["threads", "done", "INTEGER NOT NULL DEFAULT 0"],
  ["threads", "done_at", "TEXT"],
  ["threads", "group_id", "TEXT"],
  ["threads", "group_name", "TEXT"],
  ["threads", "starred", "INTEGER NOT NULL DEFAULT 0"],
  ["threads", "presentation_mode", "TEXT NOT NULL DEFAULT 'terminal'"],
  ["threads", "agent_instance_id", "TEXT"],
  ["threads", "thread_status_source", "TEXT"],
  ["threads", "parent_thread_id", "TEXT"],
  ["threads", "archived_at", "TEXT"],
  ["threads", "active_turn_started_at", "TEXT"],
  ["threads", "last_turn_started_at", "TEXT"],
  ["threads", "last_turn_ended_at", "TEXT"],
  ["thread_runtime_items", "parent_item_id", "TEXT"],
  ["scheduled_tasks", "project_id", "TEXT"],
  ["pr_watches", "blocked_reason", "TEXT"],
] as const;

/**
 * Repair additive schema drift even when app_state incorrectly says the latest
 * migration ran. These definitions are deliberately limited to columns SQLite
 * can add without transforming or discarding existing user data.
 */
export function repairSafeSchemaDrift(sqlite: SqliteDatabase): void {
  sqlite.transaction(() => {
    assertThreadWorkspaceGrantsPreflight(sqlite);
    for (const [table, column, definition] of SAFE_COLUMN_REPAIRS) {
      addColumnIfMissing(sqlite, table, column, definition);
    }
    createRuntimeItemParentIndex(sqlite);
    const schema = sqlite
      .prepare("SELECT value FROM app_state WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;
    if (Number(schema?.value) >= 58) createRuntimeGoalIndex(sqlite);
    // Migration56 calls this helper too. Do not inject a future column into
    // historical schemas before its own ordered migration has run.
    if (Number(schema?.value) >= 70) {
      addColumnIfMissing(sqlite, "threads", "interrupted_turn", "TEXT");
    }
    if (Number(schema?.value) >= 74) {
      addColumnIfMissing(sqlite, "threads", "error_message", "TEXT");
    }
    if (Number(schema?.value) >= 80) {
      addColumnIfMissing(sqlite, "thread_terminal_scrollback", "column_changes", "TEXT");
    }
    if (Number(schema?.value) >= 82) {
      addColumnIfMissing(sqlite, "thread_terminal_scrollback", "generation_boundaries", "TEXT");
    }
    sqlite.exec(
      "UPDATE threads SET archived_at = updated_at WHERE archived = 1 AND archived_at IS NULL",
    );
  })();
}
