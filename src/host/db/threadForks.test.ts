import { bindCheckpointStore } from "./nativeCheckpointStore";
import { dbAppendThreadCompletedTurn } from "@/host/db/runtimeMutations.testFixtures";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeAsyncDatabaseWrites, startManagedDatabase } from "./asyncWrites";
import { resolveHostDbWriterBinary } from "./rustWriter";
import { closeDatabase, getSqlite, initDatabase } from "./connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "./migratedDatabase.testFixtures";
import { dbGetThread } from "./projectsThreads.testFixtures";
import { dbDeleteThread, dbUpsertThread } from "./threadWrites.testFixtures";
import { dbUpsertProject } from "./projectWrites.testFixtures";
import { dbGetThreadRuntimeItems, dbReplaceThreadRuntimeSnapshot } from "./runtimeItems";
import { dbGetThreadCompletedTurns } from "./runtimeReferenceReads.testFixtures";
import { nativeBindingEnv, sqliteAvailable, testThread } from "./runtimeItems.testFixtures";
import {
  acknowledgeThreadForkInitialInstructions,
  dbForkThread,
  readThreadLaunch,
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
import { useNativeManagedHostFixture } from "@/host/managedHost.testFixtures";

const managedAttachmentFixture = vi.hoisted(() => ({ root: "", attachmentsDir: "" }));

vi.mock("@/host/managedHost", async () => {
  const fixture = await import("@/host/managedHost.testFixtures");
  return {
    bindManagedHost:
      (_requestedRoot: string) =>
      async <T>(op: string, params: Record<string, unknown>): Promise<T> => {
        const { root, attachmentsDir } = managedAttachmentFixture;
        if (!root || !attachmentsDir) throw new Error("Native attachment fixture is not ready.");
        const requestedAttachments = params.attachmentsDir;
        const result = await fixture.executeNativeManagedHostTestOperation<T>(root, op, {
          ...params,
          ...(typeof requestedAttachments === "string" ? { attachmentsDir } : {}),
        });
        if (
          typeof requestedAttachments === "string" &&
          result &&
          typeof result === "object" &&
          "path" in result &&
          typeof result.path === "string" &&
          result.path.startsWith(attachmentsDir)
        ) {
          return {
            ...result,
            path: join(requestedAttachments, relative(attachmentsDir, result.path)),
          } as T;
        }
        return result;
      },
  };
});

describe.skipIf(!sqliteAvailable)("independent thread forks", () => {
  const nativeAttachments = useNativeManagedHostFixture();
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

  async function openWriter() {
    const path = join(dir, "state.sqlite");
    await startManagedDatabase(path, resolveHostDbWriterBinary(), ["--serve", "--database", path]);
  }
  let template: ClosedDatabaseTemplate;
  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });
  beforeEach(async () => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    dir = mkdtempSync(join(tmpdir(), "poracode-thread-forks-"));
    const fixture = nativeAttachments();
    managedAttachmentFixture.root = fixture.root;
    managedAttachmentFixture.attachmentsDir = fixture.paths.attachmentsDir;
    symlinkSync(fixture.paths.attachmentsDir, join(dir, "attachments"), "dir");
    initDatabase(template.copyInto(dir));
    await openWriter();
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

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeAsyncDatabaseWrites();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  it("never records fork delivery through the local handle when the owner is gone", async () => {
    await dbForkThread(command);
    await closeAsyncDatabaseWrites();
    await expect(acknowledgeThreadForkInitialInstructions("fork")).rejects.toThrow(
      "managed native writer",
    );
    await expect(readThreadLaunch("fork")).rejects.toThrow("Native host unavailable");
    await openWriter();
    expect((await readThreadLaunch("fork")).instructions).toContain("First answer");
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
    expect((await readThreadLaunch("fork")).instructions).toContain("First answer");
    expect((await readThreadLaunch("fork")).instructions).not.toContain("Later answer");
  });

  it("does not inherit a source thread's foreign read grants", async () => {
    const ref = encodePortableCrossHostThreadReference({
      sourceHostId: "mac",
      sourceThreadId: "source",
      grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
    });
    await dbGrantCrossHostThreadReads("thread-1", [ref], "u1", "grant-1");
    await dbActivateCrossHostThreadReads("thread-1", "grant-1");
    await dbForkThread(command);
    expect(await dbHasCrossHostThreadReadGrant("thread-1", ref)).toBe(true);
    expect(await dbHasCrossHostThreadReadGrant("fork", ref)).toBe(false);
  });

  it("keeps history and first-turn context after deleting the source and restarting", async () => {
    await dbForkThread(command);
    dbDeleteThread("thread-1");
    await closeAsyncDatabaseWrites();
    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));
    await openWriter();
    expect(dbGetThread("fork")?.forkedFrom?.title).toBe("Runtime persistence");
    expect(await dbGetThreadRuntimeItems("fork")).toHaveLength(2);
    expect((await readThreadLaunch("fork")).instructions).toContain("First answer");
    const fork = dbGetThread("fork")!;
    dbUpsertThread(
      {
        ...fork,
        sessionRef: { providerSessionId: "load-only-open", discoveredAt: fork.createdAt },
      },
      0,
    );
    expect((await readThreadLaunch("fork")).instructions).toContain("First answer");
    dbAppendThreadCompletedTurn("fork", {
      startedAt: "2026-10-20T11:00:00Z",
      endedAt: "2026-10-20T11:00:10Z",
      anchorItemId: "new-answer",
    });
    expect((await readThreadLaunch("fork")).instructions).toContain("First answer");
    const receipt = acknowledgeThreadForkInitialInstructions("fork");
    const launching = readThreadLaunch("fork");
    expect(acknowledgeThreadForkInitialInstructions("fork")).toBe(receipt);
    expect((await launching).instructions).toBeUndefined();
    await receipt;
    await closeAsyncDatabaseWrites();
    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));
    await openWriter();
    expect((await readThreadLaunch("fork")).instructions).toBeUndefined();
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
      const actualPath = await saveUploadedAttachmentFile(nativeAttachments().paths, {
        threadId: "thread-1",
        fileName: "design.txt",
        data: Buffer.from("three blue squares"),
      });
      const path = join(
        resolvePoracodePaths(dir).attachmentsDir,
        relative(nativeAttachments().paths.attachmentsDir, actualPath),
      );
      expect(realpathSync(path)).toBe(actualPath);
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
      expect((await readThreadLaunch("fork")).instructions).toContain(JSON.stringify(copiedPath));
      expect((await bindCheckpointStore().context("fork", "a1")).inherited).toBe(true);
      expect((await bindCheckpointStore().context("fork", "new-message")).inherited).toBe(false);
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

  it("migrates a previous-version database without changing its conversations", async () => {
    const sqlite = getSqlite();
    sqlite.exec("DROP TABLE thread_fork_contexts; ALTER TABLE threads DROP COLUMN forked_from");
    expect(() => assertRequiredDatabaseSchema(sqlite)).toThrow("schema");
    sqlite.prepare("UPDATE app_state SET value = '63' WHERE key = 'schema_version'").run();
    const source = dbGetThread("thread-1");
    await closeAsyncDatabaseWrites();
    closeDatabase();
    initDatabase(join(dir, "state.sqlite"));
    await openWriter();
    expect(dbGetThread("thread-1")).toEqual(source);
    expect(
      getSqlite()
        .prepare("SELECT name FROM sqlite_master WHERE name = 'thread_fork_contexts'")
        .get(),
    ).toBeDefined();
  });
});
