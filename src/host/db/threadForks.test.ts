import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDatabase, getSqlite, initDatabase } from "./connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "./migratedDatabase.testFixtures";
import { dbDeleteThread, dbGetThread, dbUpsertProject, dbUpsertThread } from "./projectsThreads";
import {
  dbAppendThreadCompletedTurn,
  dbGetThreadCompletedTurns,
  dbGetThreadRuntimeItems,
  dbReplaceThreadRuntimeSnapshot,
} from "./runtimeItems";
import { nativeBindingEnv, sqliteAvailable, testThread } from "./runtimeItems.testFixtures";
import {
  acknowledgeThreadForkInitialInstructions,
  dbForkThread,
  isInheritedThreadForkItem,
  readThreadForkInitialInstructions,
} from "./threadForks";
import { resolvePoracodePaths } from "@/shared/poracodePaths";
import * as attachmentStorage from "@/host/attachments/attachmentStorage";
import * as persistence from "./runtimePersistenceRuntime";
import { saveUploadedAttachmentFile } from "@/host/attachments/attachmentStorage";
import { encodePortableCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import { assertRequiredDatabaseSchema } from "./migrations";
import {
  dbActivateCrossHostThreadReads,
  dbGrantCrossHostThreadReads,
  dbHasCrossHostThreadReadGrant,
} from "./crossHostThreadGrants";

describe.skipIf(!sqliteAvailable)("independent thread forks", () => {
  let dir: string;
  const turns = ["a1", "a2"].map((anchorItemId, index) => ({
    anchorItemId,
    startedAt: `2026-10-20T10:0${index}:00Z`,
    endedAt: `2026-10-20T10:0${index}:10Z`,
  }));
  const command = {
    kind: "fork" as const,
    sourceThreadId: "thread-1",
    threadId: "fork",
    throughItemId: "a1",
    title: "Try another approach",
  };

  let template: ClosedDatabaseTemplate;
  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });
  beforeEach(async () => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    dir = mkdtempSync(join(tmpdir(), "poracode-thread-forks-"));
    initDatabase(template.copyInto(dir));
    dbUpsertProject(
      {
        id: "project-1",
        name: "Project",
        location: { kind: "windows", path: dir },
        createdAt: "2026-10-20T10:00:00Z",
      },
      0,
    );
    dbUpsertThread(
      {
        ...testThread(),
        status: "idle",
        attention: "none",
        done: true,
        starred: true,
        sessionRef: {
          providerSessionId: "original-provider-session",
          discoveredAt: "2026-10-20T10:00:00Z",
        },
        worktreePath: dir,
        worktreeBranch: "source-branch",
      },
      0,
    );
    await dbReplaceThreadRuntimeSnapshot(
      "thread-1",
      [
        {
          id: "u1",
          type: "user_message",
          state: "completed",
          payload: { content: [{ kind: "text", text: "Compare designs" }] },
          streams: {},
        },
        {
          id: "a1",
          type: "assistant_message",
          state: "completed",
          streams: { assistant_text: "First answer" },
        },
        { id: "u2", type: "user_message", state: "completed", streams: {} },
        {
          id: "a2",
          type: "assistant_message",
          state: "completed",
          streams: { assistant_text: "Later answer" },
        },
      ],
      turns,
      null,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  it("copies the inclusive boundary atomically and preserves the source session", async () => {
    const source = dbGetThread("thread-1");
    const committed = vi.fn<() => void>();
    const fork = await dbForkThread(command, committed);
    expect(committed).toHaveBeenCalledOnce();
    expect(fork).toMatchObject({
      status: "inactive",
      attention: "none",
      canResumeWithConfig: true,
      done: false,
      starred: false,
      worktreePath: dir,
      worktreeBranch: "source-branch",
      forkedFrom: { version: 1, threadId: "thread-1", throughItemId: "a1", inheritedTurnCount: 1 },
    });
    expect(fork.sessionRef).toBeUndefined();
    expect(dbGetThread("thread-1")).toEqual(source);
    expect((await dbGetThreadRuntimeItems("fork")).map((item) => item.id)).toEqual(["u1", "a1"]);
    expect(dbGetThreadCompletedTurns("fork")).toEqual([turns[0]]);
    expect(readThreadForkInitialInstructions("fork")).toContain("First answer");
    expect(readThreadForkInitialInstructions("fork")).not.toContain("Later answer");
  });

  it("does not inherit a source thread's foreign read grants", async () => {
    const ref = encodePortableCrossHostThreadReference({
      sourceHostId: "mac",
      sourceThreadId: "source",
      grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
    });
    dbGrantCrossHostThreadReads("thread-1", [ref], "u1", "grant-1");
    dbActivateCrossHostThreadReads("thread-1", "grant-1");
    await dbForkThread(command);
    expect(dbHasCrossHostThreadReadGrant("thread-1", ref)).toBe(true);
    expect(dbHasCrossHostThreadReadGrant("fork", ref)).toBe(false);
  });

  it("keeps history and first-turn context after deleting the source and restarting", async () => {
    await dbForkThread(command);
    dbDeleteThread("thread-1");
    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));
    expect(dbGetThread("fork")?.forkedFrom?.title).toBe("Runtime persistence");
    expect(await dbGetThreadRuntimeItems("fork")).toHaveLength(2);
    expect(readThreadForkInitialInstructions("fork")).toContain("First answer");
    const fork = dbGetThread("fork")!;
    dbUpsertThread(
      {
        ...fork,
        sessionRef: { providerSessionId: "load-only-open", discoveredAt: fork.createdAt },
      },
      0,
    );
    expect(readThreadForkInitialInstructions("fork")).toContain("First answer");
    dbAppendThreadCompletedTurn("fork", {
      startedAt: "2026-10-20T11:00:00Z",
      endedAt: "2026-10-20T11:00:10Z",
      anchorItemId: "new-answer",
    });
    expect(readThreadForkInitialInstructions("fork")).toContain("First answer");
    acknowledgeThreadForkInitialInstructions("fork");
    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));
    expect(readThreadForkInitialInstructions("fork")).toBeUndefined();
  });

  it("refuses active sources and invalid boundaries without creating a row", async () => {
    dbUpsertThread({ ...dbGetThread("thread-1")!, status: "working" }, 0);
    await expect(dbForkThread(command)).rejects.toThrow("finish before forking");
    expect(dbGetThread("fork")).toBeNull();
    dbUpsertThread({ ...dbGetThread("thread-1")!, status: "idle" }, 0);
    await expect(dbForkThread({ ...command, throughItemId: "u2" })).rejects.toThrow(
      "completed turn",
    );
    expect(dbGetThread("fork")).toBeNull();
  });

  it("rolls back the row and snapshot together when persistence fails", async () => {
    getSqlite().exec(`CREATE TRIGGER refuse_fork_context BEFORE INSERT ON thread_fork_contexts
      BEGIN SELECT RAISE(ABORT, 'forced fork context failure'); END`);
    const committed = vi.fn<() => void>();
    await expect(dbForkThread(command, committed)).rejects.toThrow("forced fork context failure");
    expect(dbGetThread("fork")).toBeNull();
    expect(committed).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "owns inherited uploads and refuses revoked source fences=%s before commit",
    async (revoke) => {
      const path = await saveUploadedAttachmentFile(resolvePoracodePaths(dir), {
        threadId: "thread-1",
        fileName: "design.txt",
        data: Buffer.from("three blue squares"),
      });
      await dbReplaceThreadRuntimeSnapshot(
        "thread-1",
        [
          {
            id: "u1",
            type: "user_message",
            state: "completed",
            streams: {},
            payload: { content: [{ kind: "file", path, source: "attachment" }] },
          },
          {
            id: "a1",
            type: "assistant_message",
            state: "completed",
            streams: { assistant_text: "Read design" },
          },
        ],
        [turns[0]!],
        null,
      );
      if (revoke) {
        let token: ReturnType<typeof persistence.beginRuntimeFence> | undefined;
        const begin = persistence.beginRuntimeFence;
        vi.spyOn(persistence, "beginRuntimeFence").mockImplementation((id) => {
          token = begin(id);
          return token;
        });
        const save = attachmentStorage.saveUploadedAttachmentFile;
        vi.spyOn(attachmentStorage, "saveUploadedAttachmentFile").mockImplementation(
          async (...args) => {
            const copied = await save(...args);
            persistence.releaseRuntimeFence(token!);
            return copied;
          },
        );
      }
      const outcome = await dbForkThread(command).then(
        () => "committed",
        (error: unknown) => (error instanceof Error ? error.message : "invalid refusal"),
      );
      expect(outcome).toBe(
        revoke
          ? "Runtime fence read was attempted before its prefix committed or after release."
          : "committed",
      );
      expect(dbGetThread("fork")?.id ?? null).toBe(revoke ? null : "fork");
      if (revoke) return;
      const items = await dbGetThreadRuntimeItems("fork");
      const copiedPath = (items[0]!.payload as { content: { path: string }[] }).content[0]!.path;
      expect(copiedPath).not.toBe(path);
      dbDeleteThread("thread-1");
      rmSync(path);
      expect(existsSync(copiedPath)).toBe(true);
      expect(readFileSync(copiedPath, "utf8")).toBe("three blue squares");
      expect(readThreadForkInitialInstructions("fork")).toContain(JSON.stringify(copiedPath));
      expect(isInheritedThreadForkItem("fork", "a1")).toBe(true);
      expect(isInheritedThreadForkItem("fork", "new-message")).toBe(false);
    },
  );

  it("inherits post-anchor descendants without loading unrelated later turns", async () => {
    await dbReplaceThreadRuntimeSnapshot(
      "thread-1",
      [
        {
          id: "u1",
          type: "user_message",
          state: "completed",
          payload: { content: [{ kind: "text", text: "Turn 1" }] },
          streams: {},
        },
        {
          id: "sub1",
          type: "tool_call",
          state: "completed",
          payload: { name: "Task", status: "success" },
          streams: {},
        },
        {
          id: "a1",
          type: "assistant_message",
          state: "completed",
          streams: { assistant_text: "First answer" },
        },
        {
          id: "u2",
          type: "user_message",
          state: "completed",
          payload: { content: [{ kind: "text", text: "Turn 2" }] },
          streams: {},
        },
        {
          id: "sub1-child",
          type: "assistant_message",
          state: "completed",
          parentItemId: "sub1",
          streams: { assistant_text: "Late child under prefix subagent" },
        },
        {
          id: "sub1-grandchild",
          type: "tool_call",
          state: "completed",
          parentItemId: "sub1-child",
          payload: { name: "Read", status: "success" },
          streams: {},
        },
        {
          id: "u2-child",
          type: "tool_call",
          state: "completed",
          parentItemId: "u2",
          payload: { name: "Read", status: "success" },
          streams: {},
        },
        {
          id: "a2",
          type: "assistant_message",
          state: "completed",
          streams: { assistant_text: "Second answer" },
        },
      ],
      turns,
      null,
    );
    await dbForkThread(command);
    expect((await dbGetThreadRuntimeItems("fork")).map((item) => item.id)).toEqual([
      "u1",
      "sub1",
      "a1",
      "sub1-child",
      "sub1-grandchild",
    ]);
  });

  it("migrates a previous-version database without changing its conversations", () => {
    const sqlite = getSqlite();
    sqlite.exec("DROP TABLE thread_fork_contexts; ALTER TABLE threads DROP COLUMN forked_from");
    expect(() => assertRequiredDatabaseSchema(sqlite)).toThrow("schema");
    sqlite.prepare("UPDATE app_state SET value = '63' WHERE key = 'schema_version'").run();
    const source = dbGetThread("thread-1");
    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));
    expect(dbGetThread("thread-1")).toEqual(source);
    expect(
      getSqlite()
        .prepare("SELECT name FROM sqlite_master WHERE name = 'thread_fork_contexts'")
        .get(),
    ).toBeDefined();
  });
});
