import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import {
  createSchema53PayloadOriginDatabase,
  migrateSchema53FixtureThrough,
} from "./runtimePayloadOrigins.testFixtures";
import { LATEST_SCHEMA_VERSION, runDatabaseMigrations } from "./migrations";
import { closeDatabase, getSqlite, initDatabase } from "./connection";
import { dbGetSchedules } from "./schedules.testFixtures";
import { dbUpsertSchedule } from "./schedules.testFixtures";
import { dbGetPrWatches } from "./prWatches.testFixtures";
import { dbUpsertPrWatch } from "./prWatches.testFixtures";
import { dbAdmitScheduleExecution } from "./scheduleExecutionAdmission.testFixtures";

it("migrates a schema-80 SDK profile thread without changing the saved reference", () => {
  const root = mkdtempSync(join(tmpdir(), "grok-db-v80-"));
  const db = createSchema53PayloadOriginDatabase(join(root, "state.sqlite"));
  try {
    migrateSchema53FixtureThrough(db, 80);
    const ref = '{"providerSessionId":"sdk:existing","discoveredAt":"2026-07-27T00:00:00Z"}';
    const retired = '{"providerSessionId":"previous-acp","discoveredAt":"2026-07-27T00:00:00Z"}';
    const update = db.prepare(
      "UPDATE threads SET agent_kind=?, config=?, session_ref=? WHERE id='thread-1'",
    );
    update.run("cursor:work", '{"model":"shared","effort":"high","futureField":42}', ref);
    db.prepare("UPDATE projects SET last_draft_config=?").run(
      '{"agentKind":"cursor","model":"shared"}',
    );
    db.exec(`
      INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
        VALUES ('no-ref-history', 'project-1', 'A saved history', 'cursor:work', '{"model":"fixture"}',
          'inactive', 'none', '2026-01-01', '2026-01-01'),
          ('new-draft', 'project-1', 'A new draft', 'cursor:work', '{"model":"fixture"}',
          'inactive', 'none', '2026-01-01', '2026-01-01'),
          ('terminal-history', 'project-1', 'A saved terminal', 'cursor', '{"model":"fixture"}',
          'inactive', 'none', '2026-01-01', '2026-01-01');
      INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
        VALUES ('no-ref-history', 'first-input', 1, 'user_message', 'completed', '{}');
      INSERT INTO thread_terminal_scrollback (thread_id, transcript, output_length)
        VALUES ('terminal-history', 'old output', 10)
    `);
    runDatabaseMigrations(db, 80);
    const row = db
      .prepare("SELECT agent_kind,config,session_ref FROM threads WHERE id='thread-1'")
      .get() as {
      agent_kind: string;
      config: string;
      session_ref: string;
    };
    expect(row.agent_kind).toBe("grok:work");
    expect(row.session_ref).toBe(ref);
    expect(JSON.parse(row.config)).toEqual({
      model: "shared",
      effort: "high",
      futureField: 42,
      runtimeVariant: "sdk",
    });
    expect(db.prepare("SELECT last_draft_config FROM projects").get()).toEqual({
      last_draft_config: '{"agentKind":"grok","model":"shared","runtimeVariant":"sdk"}',
    });
    expect(
      db
        .prepare(`SELECT id, agent_kind, session_ref,
        json_extract(config, '$.runtimeVariant') AS variant FROM threads
        WHERE id IN ('new-draft', 'no-ref-history', 'terminal-history')
        ORDER BY id`)
        .all(),
    ).toEqual([
      { id: "new-draft", agent_kind: "grok:work", session_ref: null, variant: "sdk" },
      {
        id: "no-ref-history",
        agent_kind: "grok:work",
        session_ref: null,
        variant: "history-without-session",
      },
      {
        id: "terminal-history",
        agent_kind: "grok",
        session_ref: null,
        variant: "history-without-session",
      },
    ]);
    update.run("cursor", '{"model":"old-acp"}', retired);
    db.prepare("UPDATE app_state SET value='80' WHERE key='schema_version'").run();
    runDatabaseMigrations(db, 80);
    expect(
      db.prepare("SELECT agent_kind,config,session_ref FROM threads WHERE id='thread-1'").get(),
    ).toEqual({
      agent_kind: "grok",
      config: '{"model":"old-acp","runtimeVariant":"retired"}',
      session_ref: retired,
    });
    const genuineConfig = '{"model":"original-grok","runtimeVariant":"sdk"}';
    update.run("grok:work", genuineConfig, retired);
    runDatabaseMigrations(db, 80);
    expect(
      db.prepare("SELECT agent_kind,config,session_ref FROM threads WHERE id='thread-1'").get(),
    ).toEqual({
      agent_kind: "grok:work",
      config: genuineConfig,
      session_ref: retired,
    });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("loads mixed automation lists after schema 80 migrates and after a saved edit and restart", () => {
  const root = mkdtempSync(join(tmpdir(), "grok-automation-v80-"));
  const path = join(root, "state.sqlite");
  const legacy = createSchema53PayloadOriginDatabase(path);
  const sdkId = "11111111-1111-4111-8111-111111111111";
  const otherId = "22222222-2222-4222-8222-222222222222";
  const sdkConfig = { model: "shared", effort: "", fast: false, runtimeVariant: "sdk" };
  const unrelated = { agentKind: "codex", config: { model: "other" } };
  try {
    migrateSchema53FixtureThrough(legacy, 80);
    const insertSchedule = legacy.prepare(`INSERT INTO scheduled_tasks
      (id, name, prompt, agent_kind, config, recurrence, created_at, updated_at)
      VALUES (?, 'Brief', 'Check status.', ?, ?, '{"kind":"hourly","minute":0}',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
    const insertWatch = legacy.prepare(`INSERT INTO pr_watches
      (project_id, pr_number, head_branch, agent_kind, config)
      VALUES ('project-1', ?, ?, ?, ?)`);
    const oldSdkConfig = '{"model":"shared","effort":"","fast":false}';
    const otherConfig = JSON.stringify(unrelated.config);
    insertSchedule.run(sdkId, "cursor:work", oldSdkConfig);
    insertSchedule.run(otherId, "codex", otherConfig);
    insertWatch.run(1, "sdk-branch", "cursor:work", oldSdkConfig);
    insertWatch.run(2, "other-branch", "codex", otherConfig);
    legacy.close();

    initDatabase(path);
    expect(
      getSqlite().prepare("SELECT value FROM app_state WHERE key='schema_version'").get(),
    ).toEqual({ value: String(LATEST_SCHEMA_VERSION) });
    const schedules = dbGetSchedules();
    const watches = dbGetPrWatches();
    expect(schedules).toHaveLength(2);
    expect(watches).toHaveLength(2);
    expect(schedules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: sdkId, agentKind: "grok:work", config: sdkConfig }),
        expect.objectContaining({ id: otherId, ...unrelated }),
      ]),
    );
    expect(watches).toEqual([
      expect.objectContaining({ prNumber: 1, agentKind: "grok:work", config: sdkConfig }),
      expect.objectContaining({ prNumber: 2, ...unrelated }),
    ]);

    dbUpsertSchedule({ ...schedules.find((schedule) => schedule.id === sdkId)!, name: "Edited" });
    dbUpsertPrWatch({ ...watches[0]!, autoMerge: true });
    closeDatabase();
    initDatabase(path);
    const restarted = dbGetSchedules().find((schedule) => schedule.id === sdkId)!;
    expect(restarted).toMatchObject({ name: "Edited", config: sdkConfig });
    expect(() => dbAdmitScheduleExecution(restarted)).not.toThrow();
    expect(dbGetPrWatches()[0]).toMatchObject({ autoMerge: true, config: sdkConfig });
  } finally {
    if (legacy.open) legacy.close();
    closeDatabase();
    rmSync(root, { recursive: true, force: true });
  }
});
