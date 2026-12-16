import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { closeDatabase, getSqlite, initDatabase } from "./connection";
import { dbGetThread } from "./projectsThreads.testFixtures";
import { dbUpsertThread } from "./threadWrites.testFixtures";
import { dbUpsertProject } from "./projectWrites.testFixtures";
import { dbReplaceThreadRuntimeItems } from "./runtimeItems";
import { nativeBindingEnv, sqliteAvailable, testThread } from "./runtimeItems.testFixtures";
import { beginSessionImport, inspectSessionImport } from "./sessionImportJournal";
import { startNativeTestWriter } from "./nativeWriter.testFixtures";
import { getAsyncDatabaseWrites, closeAsyncDatabaseWrites } from "./asyncWrites";
function markSessionImportPending(id: string, time: string) {
  getSqlite()
    .prepare("INSERT INTO app_state(key,value) VALUES(?,?)")
    .run("host-session-import-pending:v1:" + id, time);
}

it.skipIf(!sqliteAvailable)(
  "recovers only interrupted import rows when the host reopens its database",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "poracode-session-import-journal-"));
    const dbPath = join(dir, "state.sqlite");
    const previous = process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    try {
      initDatabase(dbPath);
      const base = testThread();
      dbUpsertProject(
        {
          id: base.projectId,
          name: "Fixture",
          location: { kind: "posix", path: dir },
          createdAt: base.createdAt,
        },
        0,
      );
      const config = {
        ...base.config,
        importedFrom: { path: "/fixture/session.jsonl", importedAt: base.createdAt },
      };
      // Existing app versions saved this row shape without a pending marker.
      dbUpsertThread({ ...base, id: "legacy", config }, 0);
      markSessionImportPending("interrupted", base.createdAt);
      dbUpsertThread({ ...base, id: "interrupted", config }, 1);
      await dbReplaceThreadRuntimeItems("interrupted", [
        { id: "import-one", type: "assistant_message", state: "completed", streams: {} },
      ]);
      await startNativeTestWriter(dbPath);
      const settle = await beginSessionImport({
        ...base,
        id: "completed",
        config: { ...config, importedFrom: { ...config.importedFrom, path: "completed.jsonl" } },
        sessionRef: { providerSessionId: "completed", discoveredAt: base.createdAt },
      });
      const source = {
        projectId: base.projectId,
        path: "completed.jsonl",
        agentKind: base.agentKind,
        providerSessionId: "completed",
      };
      expect((await inspectSessionImport({ ...source, path: "alias" })).existing).toMatchObject({
        id: "completed",
        pending: true,
      });
      expect((await inspectSessionImport(source, "completed")).threadExists).toBe(true);
      await settle("complete");
      expect(
        (await inspectSessionImport({ ...source, providerSessionId: "another" })).existing,
      ).toMatchObject({ id: "completed", pending: false });
      await closeAsyncDatabaseWrites();
      markSessionImportPending("never-created", base.createdAt);
      markSessionImportPending("other-incarnation", "1999-01-01");
      dbUpsertThread({ ...base, id: "other-incarnation", config }, 3);
      markSessionImportPending("later-conversation", base.createdAt);
      dbUpsertThread({ ...base, id: "later-conversation", config }, 4);
      await dbReplaceThreadRuntimeItems("later-conversation", [
        { id: "later-user-message", type: "user_message", state: "completed", streams: {} },
      ]);
      closeDatabase();

      initDatabase(dbPath, { schemaMode: "validate" });
      expect(dbGetThread("interrupted")).not.toBeNull();
      closeDatabase();

      initDatabase(dbPath);
      expect(dbGetThread("interrupted")).not.toBeNull();
      await startNativeTestWriter(dbPath);
      const writer = getAsyncDatabaseWrites()!;
      const currentEpoch = await writer.executeOp("prepare_runtime_epoch", {});
      await writer.executeOp("close_runtime_epoch", { currentEpoch, pending: [] });
      expect(dbGetThread("interrupted")).toBeNull();
      expect(dbGetThread("legacy")?.config).toEqual(config);
      expect(dbGetThread("completed")?.config).toEqual({
        ...config,
        importedFrom: { ...config.importedFrom, path: "completed.jsonl" },
      });
      expect(dbGetThread("other-incarnation")?.config).toEqual(config);
      expect(dbGetThread("later-conversation")?.config).toEqual(config);
      expect(
        getSqlite()
          .prepare("SELECT item_id FROM thread_runtime_items WHERE thread_id = ?")
          .all("interrupted"),
      ).toEqual([]);
      const pending = getSqlite()
        .prepare("SELECT key FROM app_state WHERE key GLOB ?")
        .all("host-session-import-pending:v*:*");
      expect(pending).toEqual([]);
    } finally {
      await closeAsyncDatabaseWrites();
      closeDatabase();
      if (previous === undefined) delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
      else process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
