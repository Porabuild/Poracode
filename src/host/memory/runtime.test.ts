import { startNativeTestWriter } from "@/host/db/nativeWriter.testFixtures";
import { closeAsyncDatabaseWrites, getAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDatabase, getSqlite, initDatabase } from "@/host/db/connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "@/host/db/migratedDatabase.testFixtures";
import { dbUpsertThread } from "@/host/db/threadWrites.testFixtures";
import { dbUpsertProject } from "@/host/db/projectWrites.testFixtures";
import { nativeBindingEnv } from "@/host/db/runtimeItems.testFixtures";
import { setMemoryRepoKeyReader } from "./repoKeyReader";
import { setMemorySettingsReader } from "./settingsReader";
import {
  handleMemoryCommand,
  prepareLaunchMemory,
  recordMemoryUsage,
  runMemoryCapturePass,
} from "./runtime";
import { defaultMemorySettings, memoryEntrySchema } from "@/shared/memory";
import type { Thread } from "@/shared/contracts";

const launchMemoryInstructions = async (
  threadId: string | undefined,
  projectId: string | undefined,
) => (await prepareLaunchMemory(threadId, projectId))?.instructions;

const thread = (id: string, patch: Partial<Thread> = {}): Thread =>
  ({
    id,
    projectId: "project-1",
    title: "Memory",
    agentKind: "claude",
    config: { model: "haiku" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: true,
    starred: false,
    presentationMode: "gui",
    createdAt: "2026-11-16T00:00:00.000Z",
    updatedAt: "2026-11-16T00:00:00.000Z",
    lastTurnEndedAt: "2026-11-16T00:00:00.000Z",
    ...patch,
  }) as Thread;

describe("memory store", () => {
  let dir: string;
  let template: ClosedDatabaseTemplate;

  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });

  beforeEach(async () => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    dir = mkdtempSync(join(tmpdir(), "poracode-memory-"));
    const path = template.copyInto(dir);
    initDatabase(path);
    await startNativeTestWriter(path);
    setMemorySettingsReader(() => ({
      ...defaultMemorySettings,
      enabled: true,
    }));
    setMemoryRepoKeyReader(undefined);
    dbUpsertProject(
      {
        id: "project-1",
        name: "Test",
        location: { kind: "posix", path: "/tmp/project" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      0,
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeAsyncDatabaseWrites();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  it("keeps suppressed streams out of both learning and the deletion spool", async () => {
    const { setMemoryModelCaller } = await import("./runtime");
    const prompts: string[] = [];
    const threadId = "thread-display";
    dbUpsertThread(thread(threadId), 0);
    const insert = getSqlite().prepare(
      "INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams) VALUES(?,?,?,?,'completed',?,?)",
    );
    insert.run(
      threadId,
      "u",
      0,
      "user_message",
      JSON.stringify({ text: "Can we try reviewing the changes together later?" }),
      "{}",
    );
    for (const [i, text] of ["", "  ", "Approved response"].entries()) {
      insert.run(
        threadId,
        "a" + i,
        i + 1,
        "assistant_message",
        JSON.stringify({ displayAuthoritative: true, content: [{ kind: "text", text }] }),
        JSON.stringify({ assistant_text: "suppressed private content" }),
      );
    }
    setMemoryModelCaller({
      complete: async ({ prompt }) => {
        prompts.push(prompt);
        return JSON.stringify({ observations: [] });
      },
    });
    try {
      expect((await runMemoryCapturePass()).captured).toBe(1);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("Approved response");
      expect(prompts[0]).not.toContain("suppressed private content");
      getSqlite().prepare("DELETE FROM memory_thread_state WHERE thread_id=?").run(threadId);
      const { dbDeleteThread } = await import("@/host/db/threadWrites");
      await dbDeleteThread(threadId);
      const spool = getSqlite().prepare("SELECT text FROM memory_capture_spool").get() as {
        text: string;
      };
      expect(spool.text).toContain("Approved response");
      expect(spool.text).not.toContain("suppressed private content");
    } finally {
      setMemoryModelCaller(undefined);
    }
  });

  it("waits for an idle turn to settle before capturing", async () => {
    dbUpsertThread(thread("thread-settle", { done: false, status: "idle" }), 0);
    getSqlite()
      .prepare(
        `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
         VALUES ('thread-settle', 'item-1', 0, 'user_message', 'completed', ?)`,
      )
      .run(JSON.stringify({ text: "Always use bun" }));
    const tooSoon = await runMemoryCapturePass(Date.parse("2026-11-16T00:01:00.000Z"));
    expect(tooSoon.captured).toBe(0);
    const settled = await runMemoryCapturePass(Date.parse("2026-11-16T00:03:00.000Z"));
    expect(settled.captured).toBe(1);
  });

  it("caps one capture pass at a bounded transcript slice", async () => {
    dbUpsertThread(thread("thread-cap"), 0);
    const { dbGetMemoryThreadState } = await import("@/host/db/memoryReference.testFixtures");
    const insert = getSqlite().prepare(
      `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
       VALUES ('thread-cap', ?, ?, 'user_message', 'completed', ?)`,
    );
    getSqlite().transaction(() => {
      for (let index = 0; index < 600; index += 1) {
        insert.run(`item-${index}`, index, JSON.stringify({ text: `Memory row ${index}` }));
      }
    })();
    const report = await runMemoryCapturePass(Date.parse("2026-11-16T00:05:00.000Z"));
    expect(report.captured).toBe(1);
    // 500-row pass budget, not the whole 600-row backlog.
    expect(dbGetMemoryThreadState("thread-cap").cursor).toBe(499);
    await runMemoryCapturePass(Date.parse("2026-11-16T00:05:30.000Z"));
    expect(dbGetMemoryThreadState("thread-cap").cursor).toBe(599);
  });

  it("fast-tracks an explicit preference and injects it", async () => {
    dbUpsertThread(thread("thread-1"), 0);
    getSqlite()
      .prepare(
        `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
         VALUES ('thread-1', 'item-1', 0, 'user_message', 'completed', ?)`,
      )
      .run(JSON.stringify({ text: "Always use bun" }));

    const report = await runMemoryCapturePass(Date.parse("2026-11-16T00:05:00.000Z"));
    expect(report.captured).toBe(1);
    const listed = await handleMemoryCommand({ action: "list" });
    expect(listed).toEqual([
      expect.objectContaining({
        summary: "Always use bun",
        lockedByUser: false,
      }),
    ]);
    expect(await launchMemoryInstructions("thread-1", "project-1")).toContain("Always use bun");
  });

  it("renders launch instructions natively using the current prompt settings", async () => {
    setMemorySettingsReader(() => ({
      ...defaultMemorySettings,
      enabled: true,
      sessionTokenBudget: 200,
      suppressNative: true,
    }));
    await handleMemoryCommand({
      action: "save",
      entry: {
        scope: "global",
        category: "user",
        summary: "Always use the shared memory",
        body: "Always use the shared memory",
        polarity: "positive",
        pinned: true,
      },
    });

    const prepared = await prepareLaunchMemory(undefined, "project-1");
    expect(prepared?.instructions).toContain("Use this shared memory.");
    expect(prepared?.instructions).toContain("Always use the shared memory");
    expect(prepared?.entryIds).toHaveLength(1);
  });

  it("drops a native launch result if memory is disabled while it is being read", async () => {
    await handleMemoryCommand({
      action: "save",
      entry: {
        scope: "global",
        category: "user",
        summary: "Always use the shared memory",
        body: "Always use the shared memory",
        polarity: "positive",
        pinned: true,
      },
    });
    let settingsReads = 0;
    setMemorySettingsReader(() =>
      ++settingsReads === 1
        ? { ...defaultMemorySettings, enabled: true }
        : defaultMemorySettings,
    );

    await expect(prepareLaunchMemory(undefined, "project-1")).resolves.toBeUndefined();
    expect(settingsReads).toBe(2);
  });

  it("rolls back pre-delete capture when thread deletion fails and queues it once on retry", async () => {
    const db = getSqlite();
    const threadId = "thread-delete-rollback";
    dbUpsertThread(thread(threadId), 0);
    db.prepare(
      "INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload) VALUES (?, 'i',0,'user_message','completed',?)",
    ).run(threadId, JSON.stringify({ text: "Always review migrations" }));
    const { callDatabaseRpc } = await import("@/host/db/databaseRpc");
    const remove = () => callDatabaseRpc({ name: "dbDeleteThread", payload: { threadId } });
    db.exec(
      "CREATE TRIGGER refuse_delete BEFORE DELETE ON threads BEGIN SELECT RAISE(ABORT,'delete refused'); END;",
    );
    await expect(remove()).rejects.toThrow("delete refused");
    expect(db.prepare("SELECT id FROM memory_capture_spool").all()).toEqual([]);
    expect(db.prepare("SELECT id FROM threads WHERE id=?").get(threadId)).toEqual({ id: threadId });
    db.exec("DROP TRIGGER refuse_delete");
    db.pragma("query_only=ON");
    try {
      await remove();
      expect(db.prepare("SELECT thread_id FROM memory_capture_spool").all()).toEqual([
        { thread_id: threadId },
      ]);
      expect(db.prepare("SELECT id FROM threads WHERE id=?").get(threadId)).toBeUndefined();
      await expect(runMemoryCapturePass()).resolves.toMatchObject({ spooled: 1 });
    } finally {
      db.pragma("query_only=OFF");
    }
  });

  it("returns the committed version of each concurrent edit and keeps usage metadata", async () => {
    const save = async (summary: string) =>
      memoryEntrySchema.parse(
        await handleMemoryCommand({
          action: "save",
          entry: {
            id: "edited",
            category: "feedback",
            scope: "global",
            summary,
            body: summary,
            polarity: "positive",
            pinned: false,
          },
        }),
      );
    const first = await save("before");
    await recordMemoryUsage([first.id]);
    const pair = await Promise.all([save("one"), save("two")]);
    expect(pair.map((row) => row.summary)).toEqual(["one", "two"]);
    for (const row of pair)
      expect(row).toMatchObject({ usageCount: 1, createdAt: first.createdAt, lockedByUser: true });
    await expect(handleMemoryCommand({ action: "list" })).resolves.toEqual([pair[1]]);
  });

  it("never spools pre-opt-in, incognito, or recall-only messages on deletion", async () => {
    const { dbDeleteThread } = await import("@/host/db/threadWrites");
    const db = getSqlite();
    for (const mode of ["incognito", "recall", "learn"] as const) {
      dbUpsertThread(thread(mode), 0);
      if (mode === "learn")
        db.prepare(
          "INSERT OR REPLACE INTO memory_meta(key,value) VALUES ('captureCutoffAt','2026-12-01T00:00:00Z')",
        ).run();
      else await handleMemoryCommand({ action: "thread-mode", threadId: mode, mode });
      db.prepare(
        "INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload) VALUES (?,'u',0,'user_message','completed','private message')",
      ).run(mode);
      await dbDeleteThread(mode);
    }
    expect(db.prepare("SELECT * FROM memory_capture_spool").all()).toEqual([]);
  });

  it("spools a transcript before the thread row disappears", async () => {
    dbUpsertThread(thread("thread-2"), 0);
    getSqlite()
      .prepare(
        `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
         VALUES ('thread-2', 'item-1', 0, 'user_message', 'completed', ?)`,
      )
      .run(JSON.stringify({ text: "Never mock sqlite" }));
    const { callDatabaseRpc } = await import("@/host/db/databaseRpc");
    await callDatabaseRpc({ name: "dbDeleteThread", payload: { threadId: "thread-2" } });
    expect(getSqlite().prepare("SELECT text FROM memory_capture_spool").all()).toEqual([
      expect.objectContaining({
        text: expect.stringContaining("Never mock sqlite"),
      }),
    ]);
    await runMemoryCapturePass();
    const listed = (await handleMemoryCommand({ action: "list" })) as Array<{
      summary: string;
    }>;
    expect(listed.some((entry) => entry.summary.includes("Never mock sqlite"))).toBe(true);
  });

  it("keeps a user edit locked and suggests a repeated skill", async () => {
    await handleMemoryCommand({
      action: "save",
      entry: {
        scope: "global",
        category: "user",
        summary: "Always use bun",
        body: "Always use bun",
        polarity: "positive",
        pinned: true,
      },
    });
    const { dreamMemories } = await import("./sync");
    const { dbInsertMemoryCandidate } = await import("@/host/db/memoryStore.testFixtures");
    for (let index = 0; index < 3; index += 1) {
      dbInsertMemoryCandidate({
        id: `c-${index}`,
        threadId: null,
        projectId: null,
        scope: "global",
        category: "feedback",
        statement: "Run the migration check before committing",
        quote: null,
        polarity: "positive",
        confidence: 0.5,
        explicit: false,
        status: "pending",
        createdAt: "2026-11-16T00:00:00.000Z",
      });
    }
    const outcome = await dreamMemories(defaultMemorySettings, "2026-11-16T01:00:00.000Z");
    expect(outcome.suggested).toBe(1);
    expect(getSqlite().prepare("SELECT name FROM memory_skill_suggestions").get()).toEqual({
      name: "run-the-migration-check-before-committing",
    });
    const suggestions = await handleMemoryCommand({ action: "suggestions" });
    expect(suggestions).toEqual([expect.objectContaining({ status: "suggested" })]);
    const saved = (await handleMemoryCommand({ action: "list" })) as Array<{
      summary: string;
      lockedByUser: boolean;
    }>;
    expect(saved.find((item) => item.summary === "Always use bun")?.lockedByUser).toBe(true);
  });

  it("runs the dream model when available and cleanly undoes promotions and suggestions", async () => {
    const { setMemoryModelCaller } = await import("./runtime");
    const { dbInsertMemoryCandidate } = await import("@/host/db/memoryStore.testFixtures");
    const calls: string[] = [];
    setMemoryModelCaller({
      complete: async (input) => {
        calls.push(input.purpose);
        return JSON.stringify({
          observations: [
            {
              scope: "global",
              category: "feedback",
              statement: "Keep PR summaries concise",
              quote: null,
              polarity: "positive",
              explicit: true,
            },
          ],
        });
      },
    });
    try {
      for (let index = 0; index < 3; index += 1) {
        dbInsertMemoryCandidate({
          id: `dream-c-${index}`,
          threadId: null,
          projectId: null,
          scope: "global",
          category: "feedback",
          statement: "Keep PR summaries concise",
          quote: null,
          polarity: "positive",
          confidence: 0.5,
          explicit: false,
          status: "pending",
          createdAt: "2026-11-16T00:00:00.000Z",
        });
      }
      const first = handleMemoryCommand({ action: "dream" });
      const repeated = handleMemoryCommand({ action: "dream" });
      await expect(handleMemoryCommand({ action: "undo", runId: "earlier-run" })).rejects.toThrow(
        "current Dream run",
      );
      const [result, repeatedResult] = (await Promise.all([first, repeated])) as [
        { report: string; runId: string },
        unknown,
      ];
      expect(repeatedResult).toEqual(result);
      expect(calls).toEqual(["dream"]);
      expect(
        (
          (await handleMemoryCommand({ action: "list" })) as Array<{
            summary: string;
          }>
        ).some((item) => item.summary === "Keep PR summaries concise"),
      ).toBe(true);
      expect(await handleMemoryCommand({ action: "suggestions" })).toHaveLength(1);
      await handleMemoryCommand({ action: "undo", runId: result.runId });
      expect(await handleMemoryCommand({ action: "list" })).toEqual([]);
      expect(await handleMemoryCommand({ action: "suggestions" })).toEqual([]);
    } finally {
      setMemoryModelCaller(undefined);
    }
  });

  it("shares one in-flight undo per dream run", async () => {
    const { dbInsertMemoryDreamRun, dbUpsertMemoryEntry } =
      await import("@/host/db/memoryStore.testFixtures");
    dbUpsertMemoryEntry({
      id: "created-race",
      scope: "global",
      projectId: null,
      category: "feedback",
      summary: "Race-safe undo",
      body: "Race-safe undo",
      confidence: 0.75,
      polarity: "positive",
      quote: null,
      lockedByUser: false,
      pinned: false,
      archived: false,
      usageCount: 0,
      lastUsedAt: null,
      createdAt: "2026-11-16T00:00:00.000Z",
      updatedAt: "2026-11-16T00:00:00.000Z",
      source: "learned",
    });
    dbInsertMemoryDreamRun({
      id: "run-race",
      startedAt: "2026-11-16T00:00:00.000Z",
      finishedAt: "2026-11-16T01:00:00.000Z",
      report: "Promoted 1",
      undo: JSON.stringify({
        createdIds: ["created-race"],
        restore: [],
        suggestionIds: [],
        candidateIds: [],
      }),
      undone: false,
    });
    const execute = vi.spyOn(getAsyncDatabaseWrites()!, "executeOp");

    const [first, second] = await Promise.all([
      handleMemoryCommand({ action: "undo", runId: "run-race" }),
      handleMemoryCommand({ action: "undo", runId: "run-race" }),
    ]);

    expect(first).toEqual({ ok: true });
    expect(second).toEqual({ ok: true });
    expect(execute).toHaveBeenCalledExactlyOnceWith("undo_memory_dream", {
      id: "run-race",
      now: expect.any(String),
    });
  });

  it("propagates a refused native memory usage receipt", async () => {
    const execute = vi.spyOn(getAsyncDatabaseWrites()!, "executeOp");
    execute.mockRejectedValueOnce(new Error("native usage refused"));
    await expect(recordMemoryUsage(["entry-1"])).rejects.toThrow("native usage refused");
    expect(execute).toHaveBeenCalledWith("touch_memory_entries", {
      ids: ["entry-1"],
      at: expect.any(String),
    });
  });

  it("isolates project memories from other projects and home threads", async () => {
    const { memorySearch } = await import("./runtime");
    const { memoryTools } = await import("@/host/app-controls/mcp/tools/memory");
    await handleMemoryCommand({
      action: "save",
      entry: {
        scope: "global",
        category: "user",
        summary: "Always use concise commit messages",
        body: "Always use concise commit messages",
        polarity: "positive",
        pinned: false,
      },
    });
    await handleMemoryCommand({
      action: "save",
      entry: {
        scope: "project",
        projectId: "project-1",
        category: "project",
        summary: "Project 1 uses an event-sourced ledger",
        body: "Project 1 uses an event-sourced ledger",
        polarity: "fact",
        pinned: false,
      },
    });

    const p1Launch = await launchMemoryInstructions(undefined, "project-1");
    const p2Launch = await launchMemoryInstructions(undefined, "project-2");
    const homeLaunch = await launchMemoryInstructions(undefined, undefined);

    expect(p1Launch).toContain("Always use concise commit messages");
    expect(p1Launch).toContain("Project 1 uses an event-sourced ledger");
    expect(p2Launch).toContain("Always use concise commit messages");
    expect(p2Launch).not.toContain("Project 1 uses an event-sourced ledger");
    expect(homeLaunch).toContain("Always use concise commit messages");
    expect(homeLaunch).not.toContain("Project 1 uses an event-sourced ledger");

    expect(await memorySearch("ledger", "project-1")).toHaveLength(1);
    expect(await memorySearch("ledger", "project-2")).toHaveLength(0);
    expect(await memorySearch("ledger", undefined)).toHaveLength(0);

    const caller = thread("search-caller", { projectId: "project-2" });
    const context = {
      identity: { threadId: caller.id },
      getThread: () => caller,
      deviceWorkspace: { authorizeAgent: () => {} },
    } as unknown as Parameters<(typeof memoryTools.handlers)[string]>[1];
    const search = memoryTools.handlers.search_memory!;
    await expect(search({ query: "ledger", projectId: "project-1" }, context)).rejects.toThrow(
      "calling thread's project",
    );
    await expect(search({ query: "concise" }, context)).resolves.toEqual({
      entries: [expect.objectContaining({ scope: "global" })],
    });
    await expect(search({ query: "ledger" }, context)).resolves.toEqual({
      entries: [],
    });
  });

  it("rejects a Dream observation that pairs a project with another project's repository", async () => {
    const { dreamMemories } = await import("./sync");
    const repoKey = "github.com/acme/project-1";
    setMemoryRepoKeyReader((id) => `github.com/acme/${id}`);
    for (const projectId of ["project-1", "project-2"]) {
      await handleMemoryCommand({
        action: "save",
        entry: {
          scope: "project",
          projectId,
          category: "project",
          summary: `Architecture of ${projectId}`,
          body: `Architecture of ${projectId}`,
          polarity: "fact",
          pinned: false,
        },
      });
    }
    const latest = await dreamMemories(defaultMemorySettings, "2026-11-17T01:00:00.000Z", [
      {
        scope: "project",
        projectId: "project-2",
        repoKey,
        category: "project",
        statement: "Wrong project architecture",
        polarity: "fact",
        quote: null,
        explicit: true,
      },
    ]);
    expect(latest.promoted).toBe(0);
    for (const projectId of ["project-1", "project-2"]) {
      expect(await launchMemoryInstructions(undefined, projectId)).not.toContain(
        "Wrong project architecture",
      );
    }
  });

  it("stays opt-in by default (no capture, spool, or injection when disabled)", async () => {
    setMemorySettingsReader(() => defaultMemorySettings);
    expect(defaultMemorySettings.enabled).toBe(false);
    dbUpsertThread(thread("thread-off"), 0);
    getSqlite()
      .prepare(
        `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
         VALUES ('thread-off', 'item-1', 0, 'user_message', 'completed', ?)`,
      )
      .run(JSON.stringify({ text: "Always use bun" }));

    expect(await runMemoryCapturePass()).toEqual({ captured: 0, spooled: 0 });
    const { dbDeleteThread } = await import("@/host/db/threadWrites");
    await dbDeleteThread("thread-off");
    expect(getSqlite().prepare("SELECT text FROM memory_capture_spool").all()).toEqual([]);
    expect(await launchMemoryInstructions("thread-off", "project-1")).toBeUndefined();
  });

  it("shares project memories across environments with the same repoKey while syncing tombstones", async () => {
    dbUpsertProject(
      {
        id: "project-wsl",
        name: "Test WSL",
        location: {
          kind: "wsl",
          distro: "Ubuntu",
          linuxPath: "/home/me/test",
          uncPath: "\\\\wsl.localhost\\Ubuntu\\home\\me\\test",
        },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      1,
    );
    dbUpsertProject(
      {
        id: "project-unrelated",
        name: "Other",
        location: { kind: "posix", path: "/tmp/other" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      2,
    );
    setMemoryRepoKeyReader((projectId) =>
      projectId === "project-1" || projectId === "project-wsl" ? "github.com/acme/repo" : null,
    );

    const saved = (await handleMemoryCommand({
      action: "save",
      entry: {
        scope: "project",
        projectId: "project-1",
        category: "project",
        summary: "Uses bun test runner",
        body: "Uses bun test runner",
        polarity: "fact",
        pinned: false,
      },
    })) as { id: string; repoKey?: string | null };
    expect(saved.repoKey).toBe("github.com/acme/repo");

    // Local Windows + WSL environments sharing the same verified repoKey share project memories.
    expect(await launchMemoryInstructions(undefined, "project-wsl")).toContain(
      "Uses bun test runner",
    );
    expect(await launchMemoryInstructions(undefined, "project-unrelated")).toBeUndefined();

    // Unlinked local project memories never leave this host during sync-export.
    await handleMemoryCommand({
      action: "save",
      entry: {
        scope: "project",
        projectId: "project-unrelated",
        category: "project",
        summary: "Unlinked local secret convention",
        body: "Unlinked local secret convention",
        polarity: "fact",
        pinned: false,
      },
    });
    const exported = (await handleMemoryCommand({ action: "sync-export" })) as {
      entries: Array<{ summary: string; id: string }>;
      tombstones: unknown[];
    };
    expect(exported.entries.map((entry) => entry.summary)).toEqual(["Uses bun test runner"]);

    // Incoming global + peer project entries merge, and tombstones delete stale entries.
    const merged = (await handleMemoryCommand({
      action: "sync-merge",
      state: {
        entries: [
          {
            id: "peer-global-1",
            scope: "global",
            projectId: null,
            repoKey: null,
            category: "user",
            summary: "Prefer short answers",
            body: "Prefer short answers",
            confidence: 0.9,
            polarity: "positive",
            quote: null,
            lockedByUser: false,
            pinned: false,
            archived: false,
            usageCount: 0,
            lastUsedAt: null,
            createdAt: "2026-11-17T00:00:00.000Z",
            updatedAt: "2026-11-17T00:00:00.000Z",
            source: "user",
          },
          {
            id: "peer-proj-1",
            scope: "project",
            projectId: "remote-id-123",
            repoKey: "github.com/acme/repo",
            category: "project",
            summary: "Linux CI uses Ubuntu 24",
            body: "Linux CI uses Ubuntu 24",
            confidence: 0.9,
            polarity: "fact",
            quote: null,
            lockedByUser: false,
            pinned: false,
            archived: false,
            usageCount: 0,
            lastUsedAt: null,
            createdAt: "2026-11-17T00:00:00.000Z",
            updatedAt: "2026-11-17T00:00:00.000Z",
            source: "learned",
          },
        ],
        tombstones: [
          {
            id: saved.id,
            scope: "project",
            projectId: null,
            repoKey: "github.com/acme/repo",
            deletedAt: "2099-01-01T00:00:00.000Z",
          },
        ],
      },
    })) as { synced: boolean; changed: boolean };

    expect(merged.synced).toBe(true);
    expect(merged.changed).toBe(true);
    const wslPrompt = await launchMemoryInstructions(undefined, "project-wsl");
    expect(wslPrompt).toContain("Prefer short answers");
    expect(wslPrompt).toContain("Linux CI uses Ubuntu 24");
    expect(wslPrompt).not.toContain("Uses bun test runner");
  });

  it("skips pre-opt-in historical turns behind captureCutoffAt while capturing newer ones", async () => {
    const { dbSetMemoryMeta } = await import("@/host/db/memoryStore.testFixtures");
    dbSetMemoryMeta("captureCutoffAt", "2026-11-17T00:00:00.000Z");
    dbUpsertThread(
      thread("thread-old", {
        done: true,
        lastTurnEndedAt: "2026-11-16T23:59:00.000Z",
        updatedAt: "2026-11-16T23:59:00.000Z",
      }),
      0,
    );
    dbUpsertThread(
      thread("thread-new", {
        done: true,
        lastTurnEndedAt: "2026-11-17T00:01:00.000Z",
        updatedAt: "2026-11-17T00:01:00.000Z",
      }),
      1,
    );
    getSqlite()
      .prepare(
        `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
         VALUES ('thread-old', 'item-old', 0, 'user_message', 'completed', ?),
                ('thread-new', 'item-new', 0, 'user_message', 'completed', ?)`,
      )
      .run(
        JSON.stringify({ text: "Always ignore legacy" }),
        JSON.stringify({ text: "Always use fresh rules" }),
      );

    const report = await runMemoryCapturePass(Date.parse("2026-11-17T00:05:00.000Z"));
    expect(report.captured).toBe(1);
    const listed = (await handleMemoryCommand({ action: "list" })) as Array<{
      summary: string;
    }>;
    expect(listed.map((entry) => entry.summary)).toEqual(["Always use fresh rules"]);
  });

  it("retains the opt-in boundary on restart when an old thread gets another turn", async () => {
    const threadId = "thread-resumed";
    dbUpsertThread(thread(threadId), 0);
    const insertMessage = (position: number, text: string) =>
      getSqlite()
        .prepare(
          `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
           VALUES (?, ?, ?, 'user_message', 'completed', ?)`,
        )
        .run(threadId, `u${position}`, position, JSON.stringify({ text }));
    insertMessage(0, "Always ignore legacy rules");
    await getAsyncDatabaseWrites()!.executeOp("start_memory_capture", {
      now: "2026-11-17T00:00:00.000Z",
    });
    await closeAsyncDatabaseWrites();
    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));
    await startNativeTestWriter(join(dir, "state.sqlite"));
    dbUpsertThread(thread(threadId, { lastTurnEndedAt: "2026-11-17T00:01:00.000Z" }), 0);
    insertMessage(1, "Always use fresh rules");
    await getAsyncDatabaseWrites()!.executeOp("start_memory_capture", {
      now: "2026-11-17T00:04:00.000Z",
      onlyIfMissing: true,
    });
    await runMemoryCapturePass(Date.parse("2026-11-17T00:05:00.000Z"));
    expect(await handleMemoryCommand({ action: "list" })).toEqual([
      expect.objectContaining({ summary: "Always use fresh rules" }),
    ]);
  });

  it("hydrates streamed assistant replies and uses the capture model on subtle/multi-rule turns", async () => {
    const { setMemoryModelCaller } = await import("./runtime");
    const prompts: string[] = [];
    setMemoryModelCaller({
      complete: async (input) => {
        prompts.push(input.prompt);
        return JSON.stringify({
          observations: [
            {
              scope: "project",
              category: "project",
              statement: "Staging server listens on port 4180",
              quote: "staging server listens on port 4180",
              polarity: "fact",
              explicit: true,
            },
            {
              scope: "global",
              category: "feedback",
              statement: "Start PR feedback with the root cause",
              quote: "start with the root cause",
              polarity: "positive",
              explicit: true,
            },
          ],
        });
      },
    });
    try {
      const { writeItemStreams } = await import("@/host/db/runtimeStreamStore");
      dbUpsertThread(thread("thread-stream"), 0);
      getSqlite()
        .prepare(
          `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
           VALUES ('thread-stream', 'u1', 0, 'user_message', 'completed', ?),
                  ('thread-stream', 'a1', 1, 'assistant_message', 'completed', NULL)`,
        )
        .run(
          JSON.stringify({
            text: "For context, our staging server listens on port 4180. Also always start PR feedback with the root cause. Do not run tools.",
          }),
        );
      getSqlite().transaction(() => {
        writeItemStreams(getSqlite(), "thread-stream", "a1", {
          assistant_text: "OK_CLEAN",
        });
      })();

      await runMemoryCapturePass(Date.parse("2026-11-16T00:05:00.000Z"));
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("Assistant: OK_CLEAN");

      const prepared = await prepareLaunchMemory(undefined, "project-1");
      const p1 = prepared?.instructions;
      const p2 = await launchMemoryInstructions(undefined, "project-2");
      expect(p1).toContain("Staging server listens on port 4180");
      expect(p1).toContain("Start PR feedback with the root cause");
      expect(p2).toContain("Start PR feedback with the root cause");
      expect(p2).not.toContain("Staging server listens on port 4180");

      await recordMemoryUsage(prepared?.entryIds ?? []);
      const entries = (await handleMemoryCommand({ action: "list" })) as Array<{
        usageCount: number;
      }>;
      expect(entries.some((entry) => entry.usageCount > 0)).toBe(true);
    } finally {
      setMemoryModelCaller(undefined);
    }
  });

  it("lets manual dream consolidate existing entries, retire bloated ones, and undo cleanly", async () => {
    const { setMemoryModelCaller } = await import("./runtime");
    const { dbUpsertMemoryEntry } = await import("@/host/db/memoryStore.testFixtures");
    dbUpsertMemoryEntry({
      id: "bloated-1",
      scope: "project",
      projectId: "project-1",
      category: "project",
      summary: "Long bloated prompt with test and port info",
      body: "Long bloated prompt with test and port info",
      confidence: 0.75,
      polarity: "fact",
      quote: null,
      lockedByUser: false,
      pinned: false,
      archived: false,
      usageCount: 0,
      lastUsedAt: null,
      createdAt: "2026-11-16T00:00:00.000Z",
      updatedAt: "2026-11-16T00:00:00.000Z",
      source: "learned",
    });
    dbUpsertMemoryEntry({
      id: "dup-2",
      scope: "project",
      projectId: "project-1",
      category: "project",
      summary: "Staging port is 4180",
      body: "Staging port is 4180",
      confidence: 0.75,
      polarity: "fact",
      quote: null,
      lockedByUser: false,
      pinned: false,
      archived: false,
      usageCount: 0,
      lastUsedAt: null,
      createdAt: "2026-11-16T00:00:00.000Z",
      updatedAt: "2026-11-16T00:00:00.000Z",
      source: "learned",
    });
    setMemoryModelCaller({
      complete: async () =>
        JSON.stringify({
          observations: [
            {
              scope: "project",
              projectId: "project-1",
              category: "project",
              statement: "Staging runs on port 4180",
              quote: null,
              polarity: "fact",
              explicit: true,
            },
          ],
          retireIds: ["bloated-1", "dup-2"],
        }),
    });
    try {
      const result = (await handleMemoryCommand({ action: "dream" })) as {
        runId: string;
        report: string;
      };
      expect(result.report).toContain("Retired 2");
      const status = (await handleMemoryCommand({ action: "status" })) as {
        lastDreamRunId?: string | null;
      };
      expect(status.lastDreamRunId).toBe(result.runId);
      const afterDream = (await handleMemoryCommand({
        action: "list",
      })) as Array<{
        summary: string;
      }>;
      expect(afterDream.map((entry) => entry.summary)).toEqual(["Staging runs on port 4180"]);

      await handleMemoryCommand({ action: "undo", runId: result.runId });
      const afterUndo = (await handleMemoryCommand({
        action: "list",
      })) as Array<{ id: string }>;
      expect(afterUndo.map((entry) => entry.id).sort()).toEqual(["bloated-1", "dup-2"]);
    } finally {
      setMemoryModelCaller(undefined);
    }
  });

  it("clears rewritten and dropped pending candidates after Dream and restores them on undo", async () => {
    const { setMemoryModelCaller } = await import("./runtime");
    const { dbInsertMemoryCandidate } = await import("@/host/db/memoryStore.testFixtures");
    for (let i = 0; i < 4; i += 1) {
      dbInsertMemoryCandidate({
        id: `implicit-${i}`,
        threadId: null,
        projectId: null,
        scope: "global",
        category: "feedback",
        statement: `Implicit note variant ${i}`,
        quote: null,
        polarity: "positive",
        confidence: 0.45,
        explicit: false,
        status: "pending",
        createdAt: "2026-11-16T00:00:00.000Z",
      });
    }
    setMemoryModelCaller({
      complete: async () =>
        JSON.stringify({
          observations: [
            {
              scope: "global",
              category: "feedback",
              statement: "Consolidated preference across variants",
              quote: null,
              polarity: "positive",
              explicit: true,
            },
          ],
          retireIds: [],
        }),
    });
    try {
      const result = (await handleMemoryCommand({ action: "dream" })) as {
        runId: string;
        report: string;
      };
      const statusAfter = (await handleMemoryCommand({ action: "status" })) as {
        pendingCandidates: number;
      };
      expect(statusAfter.pendingCandidates).toBe(0);
      const entries = (await handleMemoryCommand({ action: "list" })) as Array<{
        summary: string;
      }>;
      expect(entries.map((entry) => entry.summary)).toEqual([
        "Consolidated preference across variants",
      ]);

      await handleMemoryCommand({ action: "undo", runId: result.runId });
      const statusUndone = (await handleMemoryCommand({
        action: "status",
      })) as {
        pendingCandidates: number;
      };
      expect(statusUndone.pendingCandidates).toBe(4);
    } finally {
      setMemoryModelCaller(undefined);
    }
  });

  it("surfaces Dream model failures and invalid JSON without recording a fake dream run", async () => {
    const { setMemoryModelCaller } = await import("./runtime");
    const { dbMemoryMeta } = await import("@/host/db/memoryStore.testFixtures");
    const { dbInsertMemoryCandidate } = await import("@/host/db/memoryStore.testFixtures");
    dbInsertMemoryCandidate({
      id: "pending-fail-1",
      threadId: null,
      projectId: null,
      scope: "global",
      category: "feedback",
      statement: "Prefer crisp diffs",
      quote: null,
      polarity: "positive",
      confidence: 0.45,
      explicit: false,
      status: "pending",
      createdAt: "2026-11-16T00:00:00.000Z",
    });
    setMemoryModelCaller({
      complete: async () => {
        throw new Error("provider timed out");
      },
    });
    try {
      await expect(handleMemoryCommand({ action: "dream" })).rejects.toThrow("provider timed out");
      expect(dbMemoryMeta("lastDreamAt")).toBeNull();
      expect(
        (
          (await handleMemoryCommand({ action: "status" })) as {
            pendingCandidates: number;
          }
        ).pendingCandidates,
      ).toBe(1);

      setMemoryModelCaller({
        complete: async () => "sorry, I cannot output JSON right now",
      });
      await expect(handleMemoryCommand({ action: "dream" })).rejects.toThrow("invalid response");
      expect(dbMemoryMeta("lastDreamAt")).toBeNull();
    } finally {
      setMemoryModelCaller(undefined);
    }
  });

  it("includes more than 30 existing memories in Dream consolidation within budget", async () => {
    const { setMemoryModelCaller } = await import("./runtime");
    const { dbUpsertMemoryEntry } = await import("@/host/db/memoryStore.testFixtures");
    for (let i = 0; i < 36; i += 1) {
      dbUpsertMemoryEntry({
        id: `entry-${i}`,
        scope: "global",
        projectId: null,
        category: "feedback",
        summary: `Rule number ${i} for coding style`,
        body: `Rule number ${i} for coding style`,
        confidence: 0.8,
        polarity: "positive",
        quote: null,
        lockedByUser: false,
        pinned: false,
        archived: false,
        usageCount: 0,
        lastUsedAt: null,
        createdAt: "2026-11-16T00:00:00.000Z",
        updatedAt: "2026-11-16T00:00:00.000Z",
        source: "learned",
      });
    }
    let capturedPrompt = "";
    setMemoryModelCaller({
      complete: async (input) => {
        capturedPrompt = input.prompt;
        return JSON.stringify({ observations: [], retireIds: ["entry-35"] });
      },
    });
    try {
      const result = (await handleMemoryCommand({ action: "dream" })) as {
        report: string;
      };
      expect(capturedPrompt).toContain("entry-35");
      expect(result.report).toContain("Retired 1");
    } finally {
      setMemoryModelCaller(undefined);
    }
  });

  it("backs off without advancing cursor when capture model fails, and falls back to rules on bad JSON", async () => {
    const { setMemoryModelCaller } = await import("./runtime");
    const { dbGetMemoryThreadState } = await import("@/host/db/memoryReference.testFixtures");
    dbUpsertThread(thread("thread-retry"), 0);
    getSqlite()
      .prepare(
        `INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
         VALUES ('thread-retry', 'u1', 0, 'user_message', 'completed', ?)`,
      )
      .run(
        JSON.stringify({
          text: "Always use strict mode in TypeScript. Also prefer small focused modules.",
        }),
      );

    setMemoryModelCaller({
      complete: async () => {
        throw new Error("temporary 429");
      },
    });
    try {
      const failed = await runMemoryCapturePass(Date.parse("2026-11-16T00:05:00.000Z"));
      expect(failed.captured).toBe(0);
      const stateAfterFail = dbGetMemoryThreadState("thread-retry");
      expect(stateAfterFail.cursor).toBe(-1);
      expect(stateAfterFail.nextAttemptAt).toBe("2026-11-16T00:15:00.000Z");

      setMemoryModelCaller({
        complete: async () => "not valid json",
      });
      const retried = await runMemoryCapturePass(Date.parse("2026-11-16T00:16:00.000Z"));
      expect(retried.captured).toBe(1);
      expect(dbGetMemoryThreadState("thread-retry").cursor).toBe(0);
      expect(
        (
          (await handleMemoryCommand({ action: "list" })) as Array<{
            summary: string;
          }>
        ).some((entry) => entry.summary.includes("Always use strict mode")),
      ).toBe(true);
    } finally {
      setMemoryModelCaller(undefined);
    }
  });

  it("records a contradictory capture as a conflict without changing a strong note", async () => {
    await handleMemoryCommand({
      action: "save",
      entry: {
        scope: "global",
        category: "feedback",
        summary: "Always use bun",
        body: "Always use bun",
        polarity: "positive",
        pinned: false,
      },
    });
    const id = "contradiction";
    dbUpsertThread(thread(id), 0);
    getSqlite()
      .prepare(
        "INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload) VALUES (?, 'i',0,'user_message','completed',?)",
      )
      .run(id, JSON.stringify({ text: "Never use bun" }));
    await runMemoryCapturePass();
    expect(getSqlite().prepare("SELECT status FROM memory_candidates").all()).toEqual([
      { status: "conflict" },
    ]);
    await expect(handleMemoryCommand({ action: "list" })).resolves.toMatchObject([
      { summary: "Always use bun" },
    ]);
  });

  it("rejects stale Dream output after a reviewed note is removed", async () => {
    const { setMemoryModelCaller } = await import("./runtime");
    const saved = [];
    for (const text of ["Always use bun", "Never mock databases"]) {
      saved.push(
        memoryEntrySchema.parse(
          await handleMemoryCommand({
            action: "save",
            entry: {
              scope: "global",
              category: "feedback",
              summary: text,
              body: text,
              polarity: "positive",
              pinned: false,
            },
          }),
        ),
      );
    }
    const id = saved[0]!.id;
    setMemoryModelCaller({
      complete: async () => {
        await handleMemoryCommand({ action: "delete", id });
        return JSON.stringify({
          observations: [
            {
              scope: "global",
              category: "user",
              statement: "Always use bun",
              polarity: "positive",
              explicit: true,
            },
          ],
          retireIds: [],
        });
      },
    });
    try {
      await expect(handleMemoryCommand({ action: "dream" })).rejects.toThrow(
        "changed during consolidation",
      );
      await expect(handleMemoryCommand({ action: "list" })).resolves.toMatchObject([
        { id: saved[1]!.id },
      ]);
      expect(getSqlite().prepare("SELECT id FROM memory_dream_runs").all()).toEqual([]);
    } finally {
      setMemoryModelCaller(undefined);
    }
  });

  it("drops late model output after a thread becomes incognito", async () => {
    const { setMemoryModelCaller } = await import("./runtime");
    const id = "thread-private";
    dbUpsertThread(thread(id), 0);
    getSqlite()
      .prepare(
        "INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload) VALUES (?, 'i',0,'user_message','completed',?)",
      )
      .run(
        id,
        JSON.stringify({ text: "We could think more carefully about our testing workflow." }),
      );
    const entered = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<string>();
    setMemoryModelCaller({
      complete: () => {
        entered.resolve();
        return reply.promise;
      },
    });
    try {
      const pass = runMemoryCapturePass();
      await entered.promise;
      await handleMemoryCommand({ action: "thread-mode", threadId: id, mode: "incognito" });
      reply.resolve(
        JSON.stringify({
          observations: [
            {
              scope: "global",
              category: "user",
              statement: "Always use bun",
              polarity: "positive",
              explicit: true,
            },
          ],
        }),
      );
      await expect(pass).resolves.toMatchObject({ captured: 0 });
      await expect(handleMemoryCommand({ action: "list" })).resolves.toEqual([]);
      expect(
        getSqlite()
          .prepare("SELECT mode,last_item_position FROM memory_thread_state WHERE thread_id=?")
          .get(id),
      ).toEqual({ mode: "incognito", last_item_position: -1 });
    } finally {
      setMemoryModelCaller(undefined);
    }
  });

  it("commits user mutations and Dream with Node writes disabled", async () => {
    const execute = vi.spyOn(getAsyncDatabaseWrites()!, "executeOp");
    getSqlite().pragma("query_only=ON");
    try {
      const saved = await handleMemoryCommand({
        action: "save",
        entry: {
          scope: "global",
          category: "feedback",
          summary: "Route through writer",
          body: "Route through writer",
          polarity: "positive",
          pinned: false,
        },
      });
      expect(execute).toHaveBeenCalledWith(
        "save_user_memory",
        expect.objectContaining({ summary: "Route through writer" }),
      );
      expect(saved).toMatchObject({
        lockedByUser: true,
        source: "user",
        archived: false,
        usageCount: 0,
        createdAt: expect.any(String),
      });
      const savedId = memoryEntrySchema.parse(saved).id;
      await handleMemoryCommand({ action: "delete", id: savedId });
      expect(execute).toHaveBeenCalledWith("delete_memory_entry", {
        id: savedId,
        deletedAt: expect.any(String),
        recordTombstone: true,
      });

      await handleMemoryCommand({
        action: "thread-mode",
        threadId: "thread-writer",
        mode: "incognito",
      });
      expect(execute).toHaveBeenCalledWith("set_memory_thread_state", {
        threadId: "thread-writer",
        mode: "incognito",
        updatedAt: expect.any(String),
      });

      await handleMemoryCommand({ action: "dream" });
      expect(execute).toHaveBeenCalledWith(
        "consolidate_memory",
        expect.objectContaining({ runId: expect.any(String) }),
      );
      expect(getSqlite().prepare("SELECT count(*) AS n FROM memory_dream_runs").get()).toEqual({
        n: 1,
      });
    } finally {
      getSqlite().pragma("query_only=OFF");
    }
  });
  it("rolls back observations when a native spool cannot be consumed", async () => {
    const db = getSqlite();
    db.exec(
      "INSERT INTO memory_capture_spool (id, thread_id,project_id,text,created_at) VALUES ('q','t',NULL,'user: Always use bun','now');CREATE TRIGGER reject BEFORE DELETE ON memory_capture_spool BEGIN SELECT RAISE(ABORT,'refused');END;",
    );
    await expect(runMemoryCapturePass()).rejects.toThrow("refused");
    await expect(handleMemoryCommand({ action: "list" })).resolves.toEqual([]);
    db.exec("DROP TRIGGER reject");
    await expect(runMemoryCapturePass()).resolves.toMatchObject({ spooled: 1 });
    await expect(handleMemoryCommand({ action: "list" })).resolves.toHaveLength(1);
    await expect(runMemoryCapturePass()).resolves.toMatchObject({ spooled: 0 });
  });
  it("does not replay through SQLite after the native writer closes", async () => {
    await closeAsyncDatabaseWrites();
    await expect(
      handleMemoryCommand({ action: "thread-mode", threadId: "offline", mode: "recall" }),
    ).rejects.toThrow("Native host unavailable");
    const { dbGetMemoryThreadState } = await import("@/host/db/memoryReference.testFixtures");
    expect(dbGetMemoryThreadState("offline").mode).toBe("learn");
  });
});
