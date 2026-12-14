import { it, expect } from "vitest";
import { openNativeTestDatabase } from "./nativeWriter.testFixtures";
import { sqliteAvailable } from "./runtimeItems.testFixtures";
import { getSqlite } from "./connection";
import { closeAsyncDatabaseWrites } from "./asyncWrites";
import {
  dbClearThreadRuntimeItems,
  dbReplaceThreadRuntimeItems,
  dbReplaceThreadRuntimeSnapshot,
} from "./runtimeItems";
import { bindNativeRuntimeWriter, standaloneRuntimeFixture } from "./runtimeWriteBinding";
import { attachRuntimeFixture } from "./runtimeMutations.testFixtures";

it.skipIf(!sqliteAvailable)("keeps a managed handle native-only after owner loss", async () => {
  const cleanup = await openNativeTestDatabase();
  try {
    const db = getSqlite();
    attachRuntimeFixture(db);
    bindNativeRuntimeWriter(db);
    await closeAsyncDatabaseWrites();
    attachRuntimeFixture(db);
    expect(() => standaloneRuntimeFixture()).toThrow("require the native host");
    await expect(dbClearThreadRuntimeItems("missing")).rejects.toThrow("require the native host");
    await expect(dbReplaceThreadRuntimeItems("missing", [])).rejects.toThrow(
      "require the native host",
    );
    await expect(dbReplaceThreadRuntimeSnapshot("missing", [], [], null)).rejects.toThrow(
      "require the native host",
    );
  } finally {
    await cleanup();
  }
});
