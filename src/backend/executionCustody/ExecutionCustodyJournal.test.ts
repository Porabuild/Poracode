import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveBetterSqliteNativeBindingOptions } from "@/host/db/nativeBinding";
import { nativeBindingEnv } from "@/host/db/runtimeItems.testFixtures";
import {
  controlledLaunchDigest,
  ExecutionCustodyJournal,
  retirementOperationId,
} from "./ExecutionCustodyJournal";

const ownerGeneration = "1f4b588e-0000-4000-8000-000000000001";
const writerGeneration = "1f4b588e-0000-4000-8000-000000000002";
const launchId = "1f4b588e-0000-4000-8000-000000000003";
const otherId = "1f4b588e-0000-4000-8000-000000000004";
const launch = {
  threadId: "thread-a",
  command: "do-not-store-command",
  args: ["arg"],
  cwd: "private-dir",
  env: { TOKEN: "do-not-store-secret" },
  cols: 80,
  rows: 24,
};

describe("execution custody journal", () => {
  let dir: string;
  let path: string;
  let journals: ExecutionCustodyJournal[];

  beforeEach(() => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    mkdirSync(resolve("tmp"), { recursive: true });
    dir = mkdtempSync(resolve("tmp/execution-custody-"));
    path = join(dir, "execution-custody.sqlite");
    journals = [];
  });

  afterEach(() => {
    for (const journal of journals) journal.close();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  function open(
    extra: Partial<Parameters<typeof ExecutionCustodyJournal.open>[0]> = {},
  ): ExecutionCustodyJournal {
    const journal = ExecutionCustodyJournal.open({
      path,
      ownerGeneration,
      writerGeneration,
      ...extra,
    });
    journals.push(journal);
    return journal;
  }

  function sqlite(): Database.Database {
    return new Database(path, resolveBetterSqliteNativeBindingOptions());
  }

  it("initializes the previous empty v0 shape, enforces durability, and advances an append-only epoch", () => {
    new Database(path, resolveBetterSqliteNativeBindingOptions()).close();
    const first = open();
    const db = (first as unknown as { db: Database.Database }).db;
    expect(db.pragma("user_version", { simple: true })).toBe(1);
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(db.pragma("synchronous", { simple: true })).toBe(2);
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
    expect(first.authority.rootEpoch).toBe(1);
    expect(() => db.prepare("DELETE FROM execution_epochs").run()).toThrow(/append-only/u);
    expect(() => db.prepare("UPDATE execution_epochs SET root_epoch = 2").run()).toThrow(
      /append-only/u,
    );
    const second = open();
    expect(second.authority).toMatchObject({
      rootId: first.authority.rootId,
      rootEpoch: 2,
      ownerGeneration,
      writerGeneration,
    });
    expect(second.authority.authorityInstanceId).not.toBe(first.authority.authorityInstanceId);
    expect(() => first.getScopeClaim("thread-a")).toThrow(/superseded/u);
    expect(db.prepare("SELECT root_epoch FROM execution_epochs ORDER BY root_epoch").all()).toEqual(
      [{ root_epoch: 1 }, { root_epoch: 2 }],
    );
    first.close();
    first.close();
    expect(() => first.getScopeClaim("thread-a")).toThrow(/closed/u);
  });

  it("rolls back a failed takeover and preserves an epoch committed before an open error", () => {
    const first = open();
    const rootId = first.authority.rootId;
    first.close();
    expect(() =>
      open({
        fault: (point) => {
          if (point === "before-takeover-commit") throw new Error("fault");
        },
      }),
    ).toThrow("fault");
    const next = open();
    expect(next.authority).toMatchObject({ rootId, rootEpoch: 2 });
    next.close();
    expect(() =>
      open({
        fault: (point) => {
          if (point === "after-takeover-commit") throw new Error("fault");
        },
      }),
    ).toThrow("fault");
    expect(open().authority).toMatchObject({ rootId, rootEpoch: 4 });
  });

  it("atomically rejects old prepared launches and frees their scopes on takeover", () => {
    const first = open();
    const entry = first.prepareControlledLaunch({ operationId: launchId, launch });
    first.close();
    expect(() =>
      open({
        fault: (point) => {
          if (point === "before-takeover-commit") throw new Error("takeover fault");
        },
      }),
    ).toThrow("takeover fault");
    const inspection = sqlite();
    expect(
      inspection
        .prepare("SELECT state FROM execution_operations WHERE operation_id = ?")
        .pluck()
        .get(launchId),
    ).toBe("prepared");
    inspection.close();
    const next = open();
    expect(next.getOperation(launchId)?.state).toBe("rejected");
    expect(next.getClaim(entry.claim.executionGenerationId)?.state).toBe("retired");
    expect(next.getScopeClaim(launch.threadId)).toBeUndefined();
    expect(next.prepareControlledLaunch({ operationId: otherId, launch }).canDispatch).toBe(true);
    expect(next.prepareControlledLaunch({ operationId: launchId, launch }).canDispatch).toBe(false);
  });

  it("keeps running and observed-exit scopes blocked after owner loss and takeover", () => {
    const journal = open();
    journal.prepareControlledLaunch({ operationId: launchId, launch });
    journal.markLaunchDispatching(launchId);
    journal.completeLaunch(launchId);
    journal.observeScopeExit(launch.threadId);
    journal.markOwnerLost(launchId);
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("reconciling");
    journal.close();
    const next = open();
    expect(next.getScopeClaim(launch.threadId)?.state).toBe("reconciling");
    expect(() => next.prepareControlledLaunch({ operationId: otherId, launch })).toThrow(
      /claimed/u,
    );
  });

  it.each([false, true])(
    "reconciles an unowned running or exited claim on takeover (exit=%s)",
    (exited) => {
      const journal = open();
      journal.prepareControlledLaunch({ operationId: launchId, launch });
      journal.markLaunchDispatching(launchId);
      journal.completeLaunch(launchId);
      if (exited) journal.observeScopeExit(launch.threadId);
      journal.close();
      const next = open();
      expect(next.getScopeClaim(launch.threadId)?.state).toBe("reconciling");
      expect(() => next.prepareControlledLaunch({ operationId: otherId, launch })).toThrow(
        /claimed/u,
      );
    },
  );

  it("refuses future, unknown unversioned, damaged and invalid schemas without takeover", () => {
    const future = sqlite();
    future.exec("CREATE TABLE retained (value TEXT); INSERT INTO retained VALUES ('keep')");
    future.pragma("user_version = 2");
    future.close();
    const bytes = readFileSync(path);
    expect(() => open()).toThrow(/Unsupported.*version/u);
    expect(readFileSync(path)).toEqual(bytes);
    const legacy = sqlite();
    legacy.pragma("user_version = 0");
    legacy.close();
    expect(() => open()).toThrow(/unversioned/u);
    rmSync(path);
    writeFileSync(path, "not a sqlite database");
    expect(() => open()).toThrow(/not a database/iu);
    rmSync(path);
    const journal = open();
    journal.close();
    const damaged = sqlite();
    damaged.exec("DROP INDEX execution_claims_live_scope");
    damaged.close();
    expect(() => open()).toThrow(/Invalid execution custody schema/u);
  });

  it("rejects orphaned and inconsistent persisted records", () => {
    const journal = open();
    const entry = journal.prepareControlledLaunch({ operationId: launchId, launch });
    journal.close();
    const db = sqlite();
    db.pragma("foreign_keys = OFF");
    db.prepare("UPDATE execution_operations SET scope_key = 'wrong' WHERE operation_id = ?").run(
      launchId,
    );
    db.close();
    expect(() => open()).toThrow(/Inconsistent/u);
    const fix = sqlite();
    fix.pragma("foreign_keys = OFF");
    fix
      .prepare(
        "UPDATE execution_operations SET scope_key = ?, execution_generation_id = ? WHERE operation_id = ?",
      )
      .run(launch.threadId, otherId, launchId);
    fix.close();
    expect(() => open()).toThrow(/foreign key/u);
    expect(entry.claim.executionGenerationId).not.toBe(otherId);
  });

  it("hashes canonical JSON including secrets without storing payload bytes", () => {
    const reordered = {
      rows: 24,
      cols: 80,
      env: { TOKEN: "do-not-store-secret" },
      cwd: "private-dir",
      args: ["arg"],
      command: "do-not-store-command",
      threadId: "thread-a",
    };
    expect(controlledLaunchDigest(launch)).toBe(controlledLaunchDigest(reordered));
    expect(controlledLaunchDigest(launch)).not.toBe(
      controlledLaunchDigest({ ...launch, env: { TOKEN: "different" } }),
    );
    expect(controlledLaunchDigest(JSON.parse('{"__proto__":{"a":1}}') as object)).not.toBe(
      controlledLaunchDigest({}),
    );
    expect(controlledLaunchDigest({ a: [undefined] })).toBe(controlledLaunchDigest({ a: [null] }));
    expect(() => controlledLaunchDigest({ bad: Infinity })).toThrow(/JSON/u);
    const journal = open();
    const entry = journal.prepareControlledLaunch({ operationId: launchId, launch });
    expect(entry.claim.launchDigest).toMatch(/^[a-f0-9]{64}$/u);
    journal.close();
    const bytes = readFileSync(path).toString("latin1");
    expect(bytes).not.toContain("do-not-store-secret");
    expect(bytes).not.toContain("do-not-store-command");
    expect(bytes).not.toContain("private-dir");
  });

  it("enforces operation identity, exclusive scope and the launch/retirement proof transitions", () => {
    const journal = open();
    const prepared = journal.prepareControlledLaunch({ operationId: launchId, launch });
    expect(prepared).toMatchObject({
      operation: { state: "prepared", kind: "launch" },
      claim: { state: "prepared", desiredState: "run" },
      canDispatch: true,
    });
    expect(journal.prepareControlledLaunch({ operationId: launchId, launch })).toEqual(prepared);
    expect(() =>
      journal.prepareControlledLaunch({
        operationId: launchId,
        launch: { ...launch, cwd: "different" },
      }),
    ).toThrow(/conflict/u);
    expect(() =>
      journal.prepareControlledLaunch({
        operationId: launchId,
        launch: { ...launch, threadId: "other" },
      }),
    ).toThrow(/conflict/u);
    expect(() => journal.prepareControlledLaunch({ operationId: otherId, launch })).toThrow(
      /already claimed/u,
    );
    expect(() => journal.completeLaunch(launchId)).toThrow(/cannot be completed/u);
    expect(journal.markLaunchDispatching(launchId)).toMatchObject({
      operation: { state: "dispatching" },
      claim: { state: "dispatching" },
      canDispatch: false,
    });
    expect(() => journal.markLaunchDispatching(launchId)).toThrow(/again/u);
    expect(() => journal.rejectLaunchBeforeEffect(launchId)).toThrow(/effect/u);
    expect(journal.acknowledgeLaunch(launchId).operation.state).toBe("acknowledged");
    expect(journal.completeLaunch(launchId).claim.state).toBe("running");
    expect(journal.completeLaunch(launchId).claim.state).toBe("running");
    expect(journal.observeScopeExit(launch.threadId)?.state).toBe("exit_observed");
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("exit_observed");
    const retire = journal.prepareRetirement(launchId);
    expect(retire).toMatchObject({
      operation: { operationId: retirementOperationId(launchId), state: "prepared" },
      claim: { state: "retiring", desiredState: "retire" },
      canDispatch: true,
    });
    expect(journal.prepareRetirement(launchId)).toEqual(retire);
    expect(() =>
      journal.completeRetirement(launchId, {
        executorConfirmed: true,
        kernelEmpty: true,
        resourcesJoined: true,
        launchEffectsFenced: false,
      } as unknown as Parameters<typeof journal.completeRetirement>[1]),
    ).toThrow(/proof/u);
    expect(journal.markRetirementDispatching(launchId).operation.state).toBe("dispatching");
    expect(() => journal.markRetirementDispatching(launchId)).toThrow(/again/u);
    expect(journal.acknowledgeRetirement(launchId).operation.state).toBe("acknowledged");
    const proof = {
      executorConfirmed: true,
      kernelEmpty: true,
      resourcesJoined: true,
      launchEffectsFenced: true,
    } as const;
    expect(journal.completeRetirement(launchId, proof)).toMatchObject({
      operation: { state: "completed" },
      claim: { state: "retired" },
    });
    expect(journal.completeRetirement(launchId, proof).operation.state).toBe("completed");
    expect(journal.getScopeClaim(launch.threadId)).toBeUndefined();
    expect(journal.prepareControlledLaunch({ operationId: otherId, launch }).canDispatch).toBe(
      true,
    );
  });

  it("keeps ambiguous dispatches blocked and permits only proof-backed retirement", () => {
    const journal = open();
    journal.prepareControlledLaunch({ operationId: launchId, launch });
    journal.markLaunchDispatching(launchId);
    expect(journal.markLaunchAmbiguous(launchId)).toMatchObject({
      operation: { state: "ambiguous" },
      claim: { state: "reconciling" },
      canDispatch: false,
    });
    expect(journal.markLaunchAmbiguous(launchId).operation.state).toBe("ambiguous");
    expect(journal.prepareControlledLaunch({ operationId: launchId, launch }).canDispatch).toBe(
      false,
    );
    expect(() => journal.prepareControlledLaunch({ operationId: otherId, launch })).toThrow(
      /claimed/u,
    );
    journal.prepareRetirement(launchId);
    journal.markRetirementDispatching(launchId);
    expect(journal.markRetirementAmbiguous(launchId)).toMatchObject({
      operation: { state: "ambiguous" },
      claim: { state: "reconciling", desiredState: "retire" },
    });
    expect(journal.prepareRetirement(launchId).canDispatch).toBe(false);
    expect(
      journal.completeRetirement(launchId, {
        executorConfirmed: true,
        kernelEmpty: true,
        resourcesJoined: true,
        launchEffectsFenced: true,
      }).claim.state,
    ).toBe("retired");
  });

  it("keeps dispatch retryable only when its transaction did not commit", () => {
    let fault = "before-launch-dispatch-commit";
    const journal = open({
      fault: (point) => {
        if (point === fault) throw new Error("fault");
      },
    });
    journal.prepareControlledLaunch({ operationId: launchId, launch });
    expect(() => journal.markLaunchDispatching(launchId)).toThrow("fault");
    expect(journal.prepareControlledLaunch({ operationId: launchId, launch }).canDispatch).toBe(
      true,
    );
    fault = "after-launch-dispatch-commit";
    expect(() => journal.markLaunchDispatching(launchId)).toThrow("fault");
    expect(journal.prepareControlledLaunch({ operationId: launchId, launch })).toMatchObject({
      operation: { state: "dispatching" },
      canDispatch: false,
    });
    expect(() => journal.markLaunchDispatching(launchId)).toThrow(/again/u);
    fault = "";
    journal.completeLaunch(launchId);
    journal.prepareRetirement(launchId);
    fault = "before-retire-dispatch-commit";
    expect(() => journal.markRetirementDispatching(launchId)).toThrow("fault");
    expect(journal.prepareRetirement(launchId).canDispatch).toBe(true);
    fault = "after-retire-dispatch-commit";
    expect(() => journal.markRetirementDispatching(launchId)).toThrow("fault");
    expect(journal.prepareRetirement(launchId)).toMatchObject({
      operation: { state: "dispatching" },
      canDispatch: false,
    });
  });

  it("rechecks custody immediately before committing a claim", () => {
    let active = true;
    const journal = open({
      assertActive: () => {
        if (!active) throw new Error("lost custody");
      },
      fault: (point) => {
        if (point === "before-claim-commit") active = false;
      },
    });
    expect(() => journal.prepareControlledLaunch({ operationId: launchId, launch })).toThrow(
      "lost custody",
    );
    active = true;
    expect(journal.getScopeClaim(launch.threadId)).toBeUndefined();
    expect(journal.getOperation(launchId)).toBeUndefined();
  });

  it("rejects only a never-dispatched launch and rolls back an interrupted claim", () => {
    let active = true;
    const journal = open({
      assertActive: () => {
        if (!active) throw new Error("lost custody");
      },
      fault: (point) => {
        if (point === "before-claim-commit" && !active) throw new Error("fault");
      },
    });
    const claim = journal.prepareControlledLaunch({ operationId: launchId, launch });
    expect(journal.rejectLaunchBeforeEffect(launchId)).toMatchObject({
      operation: { state: "rejected" },
      claim: { state: "retired" },
    });
    expect(journal.rejectLaunchBeforeEffect(launchId).operation.state).toBe("rejected");
    expect(journal.getClaim(claim.claim.executionGenerationId)?.state).toBe("retired");
    active = false;
    expect(() => journal.prepareControlledLaunch({ operationId: otherId, launch })).toThrow(
      "lost custody",
    );
    active = true;
    expect(journal.getOperation(otherId)).toBeUndefined();
    journal.close();
    const failing = open({
      fault: (point) => {
        if (point === "before-claim-commit") throw new Error("claim fault");
      },
    });
    expect(() => failing.prepareControlledLaunch({ operationId: otherId, launch })).toThrow(
      "claim fault",
    );
    expect(failing.getOperation(otherId)).toBeUndefined();
    expect(failing.getScopeClaim(launch.threadId)).toBeUndefined();
  });
});
