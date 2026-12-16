import { startNativeTestWriter } from "./nativeWriter.testFixtures";
import { getAsyncDatabaseWrites, closeAsyncDatabaseWrites } from "./asyncWrites";
import { encodePortableCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import { describe, expect, it, afterEach } from "vitest";
import { closeDatabase, getSqlite, initDatabase } from "./connection";
import { dbDeleteThread } from "./threadWrites.testFixtures";
import { sqliteAvailable } from "./runtimeItems.testFixtures";
import { installWorkspaceGrantFixture } from "./threadWorkspaceGrants.testFixtures";
import {
  dbActivateCrossHostThreadReads,
  dbGrantCrossHostThreadReads,
  dbHasCrossHostThreadReadGrant,
  dbCrossHostGrantState,
  dbRevokeCrossHostThreadReads,
} from "./crossHostThreadGrants";

describe.skipIf(!sqliteAvailable)("cross-host thread grants", () => {
  installWorkspaceGrantFixture();
  afterEach(async () => {
    await closeAsyncDatabaseWrites();
  });

  it("persists exact grants across reopen, scopes them to the receiving thread, and cascades deletion", async () => {
    await startNativeTestWriter(getSqlite().name);
    const ref = foreignThreadReference();
    await dbGrantCrossHostThreadReads("thread-1", [ref], "item-1", "grant-1");
    expect(await dbHasCrossHostThreadReadGrant("thread-1", ref)).toBe(false);
    expect(await dbCrossHostGrantState("thread-1", ref)).toBe("pending");
    await dbActivateCrossHostThreadReads("thread-1", "grant-1");
    expect(await dbHasCrossHostThreadReadGrant("thread-1", ref)).toBe(true);
    expect(await dbHasCrossHostThreadReadGrant("thread-2", ref)).toBe(false);
    expect(await dbHasCrossHostThreadReadGrant("thread-1", foreignThreadReference("other"))).toBe(
      false,
    );
    const path = getSqlite().name;
    await closeAsyncDatabaseWrites();
    closeDatabase();
    initDatabase(path);
    await startNativeTestWriter(path);
    expect(await dbHasCrossHostThreadReadGrant("thread-1", ref)).toBe(true);
    dbDeleteThread("thread-1");
    expect(await dbHasCrossHostThreadReadGrant("thread-1", ref)).toBe(false);
  });

  it("rejects malformed references atomically", async () => {
    await startNativeTestWriter(getSqlite().name);
    await expect(
      dbGrantCrossHostThreadReads(
        "thread-1",
        [foreignThreadReference(), "bad"],
        "item-1",
        "grant-1",
      ),
    ).rejects.toThrow("Invalid cross-host thread reference.");
    expect(await dbHasCrossHostThreadReadGrant("thread-1", foreignThreadReference())).toBe(false);
  });

  it("migrates a schema-81 profile without changing its existing thread", async () => {
    await startNativeTestWriter(getSqlite().name);
    const path = getSqlite().name;
    getSqlite().exec(
      "DROP TABLE thread_cross_host_read_grants; UPDATE app_state SET value = '81' WHERE key = 'schema_version'",
    );
    await closeAsyncDatabaseWrites();
    closeDatabase();
    initDatabase(path);
    await startNativeTestWriter(path);
    expect(await dbHasCrossHostThreadReadGrant("thread-1", foreignThreadReference())).toBe(false);
    await dbGrantCrossHostThreadReads(
      "thread-1",
      [foreignThreadReference()],
      "new-item",
      "grant-1",
    );
    await dbActivateCrossHostThreadReads("thread-1", "grant-1");
    expect(await dbHasCrossHostThreadReadGrant("thread-1", foreignThreadReference())).toBe(true);
  });

  it("revokes one undelivered attempt without removing an earlier grant, even for the same item", async () => {
    await startNativeTestWriter(getSqlite().name);
    const ref = foreignThreadReference();
    await dbGrantCrossHostThreadReads("thread-1", [ref], "item-1", "delivered");
    await dbActivateCrossHostThreadReads("thread-1", "delivered");
    await dbGrantCrossHostThreadReads("thread-1", [ref], "item-1", "cancelled");
    await dbRevokeCrossHostThreadReads("thread-1", "cancelled");
    expect(await dbHasCrossHostThreadReadGrant("thread-1", ref)).toBe(true);
    await dbRevokeCrossHostThreadReads("thread-1", "delivered");
    expect(await dbHasCrossHostThreadReadGrant("thread-1", ref)).toBe(true);
  });

  it("keeps lost confirmations pending across reopen and discards them without touching active grants", async () => {
    await startNativeTestWriter(getSqlite().name);
    const active = foreignThreadReference("active");
    const pending = foreignThreadReference("pending");
    await dbGrantCrossHostThreadReads("thread-1", [active], "old", "old-grant");
    await dbActivateCrossHostThreadReads("thread-1", "old-grant");
    await dbGrantCrossHostThreadReads("thread-1", [pending], "new", "lost-confirmation");
    const path = getSqlite().name;
    await closeAsyncDatabaseWrites();
    closeDatabase();
    initDatabase(path);
    await startNativeTestWriter(path);
    expect(await dbHasCrossHostThreadReadGrant("thread-1", pending)).toBe(false);
    const writer = getAsyncDatabaseWrites()!;
    const currentEpoch = await writer.executeOp("prepare_runtime_epoch", {});
    await writer.executeOp("close_runtime_epoch", { currentEpoch, pending: [] });
    await dbActivateCrossHostThreadReads("thread-1", "lost-confirmation");
    expect(await dbHasCrossHostThreadReadGrant("thread-1", pending)).toBe(false);
    expect(await dbCrossHostGrantState("thread-1", pending)).toBe("missing");
    expect(await dbHasCrossHostThreadReadGrant("thread-1", active)).toBe(true);
  });
});

function foreignThreadReference(sourceThreadId = "source", sourceHostId = "mac"): string {
  return encodePortableCrossHostThreadReference({
    sourceHostId,
    sourceThreadId,
    grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
  });
}
