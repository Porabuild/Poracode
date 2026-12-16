import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, initDatabase } from "./connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "./migratedDatabase.testFixtures";
import {
  dbClaimCheckpointRevertOperation,
  dbGetCheckpointRevertOperation,
  dbUpdateCheckpointRevertPhases,
} from "@/host/db/checkpointRevert.testFixtures";

import { nativeBindingEnv, sqliteAvailable } from "./runtimeItems.testFixtures";

describe.skipIf(!sqliteAvailable)("checkpoint revert phase updates", () => {
  let dir: string;

  let template: ClosedDatabaseTemplate;

  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });

  beforeEach(() => {
    if (nativeBindingEnv) {
      process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    }
    dir = mkdtempSync(join(tmpdir(), "poracode-checkpoint-revert-ops-"));
    initDatabase(template.copyInto(dir));
  });

  afterEach(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  function claimRunning(operationKey: string): void {
    const claim = dbClaimCheckpointRevertOperation({
      operationKey,
      threadId: "thread-1",
      checkpointItemId: "checkpoint",
      projectLocationJson: null,
      configJson: null,
    });
    expect(claim.kind).toBe("claimed");
  }

  it.each(["completed", "ambiguous"] as const)(
    "refuses to overwrite a settled %s row",
    (outcome) => {
      claimRunning(`op-${outcome}`);
      dbUpdateCheckpointRevertPhases(`op-${outcome}`, {
        providerPhase: outcome === "ambiguous" ? "ambiguous" : "completed",
        filesPhase: "completed",
        truncatePhase: "completed",
        outcome,
      });
      expect(dbGetCheckpointRevertOperation(`op-${outcome}`)?.outcome).toBe(outcome);

      expect(() =>
        dbUpdateCheckpointRevertPhases(`op-${outcome}`, {
          outcome: "completed",
          truncatePhase: "noop",
        }),
      ).toThrow(/missing or already settled/u);
      expect(dbGetCheckpointRevertOperation(`op-${outcome}`)?.outcome).toBe(outcome);
    },
  );
});
