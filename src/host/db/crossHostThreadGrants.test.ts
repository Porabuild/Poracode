import { encodePortableCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import { describe, expect, it } from "vitest";
import { closeDatabase, getSqlite, initDatabase } from "./connection";
import { dbDeleteThread } from "./projectsThreads";
import { sqliteAvailable } from "./runtimeItems.testFixtures";
import { installWorkspaceGrantFixture } from "./threadWorkspaceGrants.testFixtures";
import {
  dbActivateCrossHostThreadReads,
  dbDiscardPendingCrossHostThreadReads,
  dbGrantCrossHostThreadReads,
  dbHasCrossHostThreadReadGrant,
  dbHasPendingCrossHostThreadReadGrant,
  dbRevokeCrossHostThreadReads,
} from "./crossHostThreadGrants";

describe.skipIf(!sqliteAvailable)("cross-host thread grants", () => {
  installWorkspaceGrantFixture();

  it("persists exact grants across reopen, scopes them to the receiving thread, and cascades deletion", () => {
    const ref = foreignThreadReference();
    dbGrantCrossHostThreadReads("thread-1", [ref], "item-1", "grant-1");
    expect(dbHasCrossHostThreadReadGrant("thread-1", ref)).toBe(false);
    expect(dbHasPendingCrossHostThreadReadGrant("thread-1", ref)).toBe(true);
    dbActivateCrossHostThreadReads("thread-1", "grant-1");
    expect(dbHasCrossHostThreadReadGrant("thread-1", ref)).toBe(true);
    expect(dbHasCrossHostThreadReadGrant("thread-2", ref)).toBe(false);
    expect(dbHasCrossHostThreadReadGrant("thread-1", foreignThreadReference("other"))).toBe(false);
    const path = getSqlite().name;
    closeDatabase();
    initDatabase(path);
    expect(dbHasCrossHostThreadReadGrant("thread-1", ref)).toBe(true);
    dbDeleteThread("thread-1");
    expect(dbHasCrossHostThreadReadGrant("thread-1", ref)).toBe(false);
  });

  it("rejects malformed references atomically", () => {
    expect(() =>
      dbGrantCrossHostThreadReads(
        "thread-1",
        [foreignThreadReference(), "bad"],
        "item-1",
        "grant-1",
      ),
    ).toThrow("Invalid cross-host thread reference.");
    expect(dbHasCrossHostThreadReadGrant("thread-1", foreignThreadReference())).toBe(false);
  });

  it("migrates a schema-81 profile without changing its existing thread", () => {
    const path = getSqlite().name;
    getSqlite().exec(
      "DROP TABLE thread_cross_host_read_grants; UPDATE app_state SET value = '81' WHERE key = 'schema_version'",
    );
    closeDatabase();
    initDatabase(path);
    expect(dbHasCrossHostThreadReadGrant("thread-1", foreignThreadReference())).toBe(false);
    dbGrantCrossHostThreadReads("thread-1", [foreignThreadReference()], "new-item", "grant-1");
    dbActivateCrossHostThreadReads("thread-1", "grant-1");
    expect(dbHasCrossHostThreadReadGrant("thread-1", foreignThreadReference())).toBe(true);
  });

  it("revokes one undelivered attempt without removing an earlier grant, even for the same item", () => {
    const ref = foreignThreadReference();
    dbGrantCrossHostThreadReads("thread-1", [ref], "item-1", "delivered");
    dbActivateCrossHostThreadReads("thread-1", "delivered");
    dbGrantCrossHostThreadReads("thread-1", [ref], "item-1", "cancelled");
    dbRevokeCrossHostThreadReads("thread-1", "cancelled");
    expect(dbHasCrossHostThreadReadGrant("thread-1", ref)).toBe(true);
    dbRevokeCrossHostThreadReads("thread-1", "delivered");
    expect(dbHasCrossHostThreadReadGrant("thread-1", ref)).toBe(true);
  });

  it("keeps lost confirmations pending across reopen and discards them without touching active grants", () => {
    const active = foreignThreadReference("active");
    const pending = foreignThreadReference("pending");
    dbGrantCrossHostThreadReads("thread-1", [active], "old", "old-grant");
    dbActivateCrossHostThreadReads("thread-1", "old-grant");
    dbGrantCrossHostThreadReads("thread-1", [pending], "new", "lost-confirmation");
    const path = getSqlite().name;
    closeDatabase();
    initDatabase(path);
    expect(dbHasCrossHostThreadReadGrant("thread-1", pending)).toBe(false);
    dbDiscardPendingCrossHostThreadReads();
    dbActivateCrossHostThreadReads("thread-1", "lost-confirmation");
    expect(dbHasCrossHostThreadReadGrant("thread-1", pending)).toBe(false);
    expect(dbHasPendingCrossHostThreadReadGrant("thread-1", pending)).toBe(false);
    expect(dbHasCrossHostThreadReadGrant("thread-1", active)).toBe(true);
  });
});

function foreignThreadReference(sourceThreadId = "source", sourceHostId = "mac"): string {
  return encodePortableCrossHostThreadReference({
    sourceHostId,
    sourceThreadId,
    grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
  });
}
