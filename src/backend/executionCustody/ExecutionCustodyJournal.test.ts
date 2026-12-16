import { getAsyncDatabaseWrites, closeAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { startNativeTestWriter } from "@/host/db/nativeWriter.testFixtures";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "@/shared/sqliteCompat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveBetterSqliteNativeBindingOptions } from "@/host/db/nativeBinding";
import { nativeBindingEnv } from "@/host/db/runtimeItems.testFixtures";
import { finalizeExecutionCustodySnapshot } from "@/backend/ownership/hostImportDatabase";
import {
  controlledLaunchDigest,
  ExecutionCustodyJournal,
  retirementOperationId,
  type ExecutorInventoryEvidence,
} from "./ExecutionCustodyJournal.testFixtures";
import { createSchema as createV1Schema } from "./schema.v1.fixture";

const ownerGeneration = "1f4b588e-0000-4000-8000-000000000001";
const writerGeneration = "1f4b588e-0000-4000-8000-000000000002";
const launchId = "1f4b588e-0000-4000-8000-000000000003";
const otherId = "1f4b588e-0000-4000-8000-000000000004";
const executorId = "1f4b588e-0000-4000-8000-000000000005";
const replacementExecutorId = "1f4b588e-0000-4000-8000-000000000006";
const bootId = "1f4b588e-0000-4000-8000-000000000007";
const legacyRootId = "1f4b588e-0000-4000-8000-000000000008";
const legacyAuthorityId = "1f4b588e-0000-4000-8000-000000000009";
const executorStoreId = "1f4b588e-0000-4000-8000-000000000010";
const retirementProof = {
  executorConfirmed: true,
  kernelEmpty: true,
  resourcesJoined: true,
  launchEffectsFenced: true,
} as const;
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
  let inventoryRootId: string;
  let journals: { close(): void }[];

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
    inventoryRootId = journal.authority.rootId;
    journals.push(journal);
    return journal;
  }

  function jobName(generation: string): string {
    return `Local\\poracode-execd-${inventoryRootId}-${generation}`;
  }

  function sqlite(): Database.Database {
    return new Database(path, resolveBetterSqliteNativeBindingOptions());
  }

  function downgradeToV5(db: Database.Database): void {
    db.exec(`DROP TABLE wsl_recovery_distros;
      ALTER TABLE execution_claims DROP COLUMN wsl_daemon_instance_id;
      ALTER TABLE execution_claims DROP COLUMN wsl_process_start;
      ALTER TABLE execution_claims DROP COLUMN wsl_pid;
      ALTER TABLE execution_claims DROP COLUMN wsl_distro;
      ALTER TABLE execution_claims DROP COLUMN executor_kind;
      PRAGMA user_version = 5`);
  }

  function downgradeToV4(db: Database.Database): void {
    downgradeToV5(db);
    db.exec(`DROP TABLE executor_provisions;
      ALTER TABLE execution_operations DROP COLUMN controller_incarnation;
      ALTER TABLE execution_operations DROP COLUMN lease_id;
      ALTER TABLE executor_instances DROP COLUMN process_creation_time;
      ALTER TABLE executor_instances DROP COLUMN highest_minted_controller_incarnation;
      ALTER TABLE executor_instances DROP COLUMN control_key;
      ALTER TABLE executor_instances DROP COLUMN pipe_endpoint;
      PRAGMA user_version = 4`);
  }

  function downgradeToV3(db: Database.Database): void {
    downgradeToV4(db);
    db.exec("DROP TABLE executor_rejected_constraints; PRAGMA user_version = 3");
  }

  function downgradeToV2(db: Database.Database): void {
    downgradeToV3(db);
    db.exec(
      "DROP TABLE executor_contradiction_scopes; DROP TABLE executor_contradictions; PRAGMA user_version = 2",
    );
  }

  function instance(
    journal: ExecutionCustodyJournal,
    id: string,
    highest: number,
    witness = 0,
  ): void {
    journal.recordExecutorInstance({
      rootId: journal.authority.rootId,
      executorInstanceId: id,
      executorStoreId,
      highestAcceptedEpoch: highest,
      highestAdmittedOperationSeq: witness,
      pid: 1234,
      bootId,
    });
  }

  function dispatchR2(journal: ExecutionCustodyJournal, withIdentity = false) {
    instance(journal, executorId, 0);
    journal.confirmExecutorEpochOpened({ ...journal.authority, executorInstanceId: executorId });
    const entry = journal.prepareControlledLaunch({ operationId: launchId, launch });
    journal.markLaunchDispatching(launchId, executorId);
    if (withIdentity)
      journal.recordExecutionIdentity({
        operationId: launchId,
        executorInstanceId: executorId,
        leaseId: entry.claim.leaseId!,
        pid: 4321,
        creationTicks: "132741234567890123",
        jobName: jobName(launchId),
      });
    return entry;
  }

  function prepareReadoptionFixture(journal: ExecutionCustodyJournal) {
    const controlKey = "a".repeat(64);
    journal.recordExecutorBinding({
      executorInstanceId: executorId,
      pipeEndpoint: `\\\\.\\pipe\\poracode-execd-${journal.authority.rootId}-${executorId}`,
      controlKey,
    });
    const firstIncarnation = journal.mintControllerIncarnation(executorId);
    journal.recordExecutorInstance({
      rootId: journal.authority.rootId,
      executorInstanceId: executorId,
      executorStoreId,
      highestAcceptedEpoch: 0,
      highestAdmittedOperationSeq: 0,
      pid: 1234,
      bootId,
      creationTicks: "132741234567890001",
    });
    journal.confirmExecutorEpochOpened({
      ...journal.authority,
      executorInstanceId: executorId,
      controllerIncarnation: firstIncarnation,
    });
    const launchEntry = journal.prepareControlledLaunch({ operationId: launchId, launch });
    journal.markLaunchDispatching(launchId, executorId);
    journal.recordExecutionIdentity({
      operationId: launchId,
      executorInstanceId: executorId,
      leaseId: launchEntry.claim.leaseId!,
      pid: 4321,
      creationTicks: "132741234567890123",
      jobName: jobName(launchId),
    });
    journal.completeLaunch(launchId);
    journal.markOwnerLost(launchId);
    const controllerIncarnation = journal.mintControllerIncarnation(executorId);
    journal.confirmExecutorEpochOpened({
      ...journal.authority,
      executorInstanceId: executorId,
      controllerIncarnation,
    });
    const input = {
      operationId: otherId,
      executionGenerationId: launchId,
      scopeKey: launch.threadId,
      launchDigest: launchEntry.claim.launchDigest,
      executorInstanceId: executorId,
      executorStoreId,
      leaseId: legacyRootId,
      controllerIncarnation,
      request: { controlKey, cols: 80 },
    };
    const evidence = {
      ...journal.authority,
      executorInstanceId: executorId,
      executorStoreId,
      executionGenerationId: launchId,
      operationSeq: 2,
      leaseId: input.leaseId,
      controllerIncarnation,
      pid: 4321,
      creationTicks: "132741234567890123",
      jobName: jobName(launchId),
      executorConfirmed: true as const,
      wasOrphaned: true as const,
      leaseUnexpiredAtCommit: true as const,
    };
    return { input, evidence, oldLease: launchEntry.claim.leaseId!, controlKey };
  }

  it("migrates a v4 live executor claim transactionally without guessing reconnect credentials", () => {
    const first = open();
    const initial = dispatchR2(first, true);
    first.completeLaunch(launchId);
    const rootId = first.authority.rootId;
    first.close();
    const old = sqlite();
    downgradeToV4(old);
    old.close();
    expect(() =>
      open({
        fault: (point) => {
          if (point === "before-takeover-commit") throw new Error("fault");
        },
      }),
    ).toThrow("fault");
    const unchanged = sqlite();
    expect(unchanged.pragma("user_version", { simple: true })).toBe(4);
    expect(
      unchanged
        .prepare("SELECT state FROM execution_claims WHERE execution_generation_id = ?")
        .pluck()
        .get(launchId),
    ).toBe("running");
    unchanged.close();
    const next = open();
    expect(next.authority.rootId).toBe(rootId);
    expect(next.getClaim(launchId)).toMatchObject({
      state: "reconciling",
      leaseId: initial.claim.leaseId,
      executorInstanceId: executorId,
      pid: 4321,
      creationTicks: "132741234567890123",
    });
    expect(next.getOperation(launchId)).toMatchObject({
      state: "completed",
      operationSeq: 1,
      leaseId: initial.claim.leaseId,
    });
    expect(next.getExecutorBinding(executorId)).toBeUndefined();
    expect(next.isScopeRecoveryBlocked(launch.threadId)).toBe(true);
  });

  it("mints durable incarnations before provisioning and publishes no scope changes", () => {
    let fault = "";
    const first = open({
      fault: (point) => {
        if (point === fault) throw new Error("fault");
      },
    });
    const controlKey = "b".repeat(64);
    const binding = {
      executorInstanceId: executorId,
      pipeEndpoint: `\\\\.\\pipe\\poracode-execd-${first.authority.rootId}-${executorId}`,
      controlKey,
    };
    const scopes: (readonly string[] | null)[] = [];
    first.onCommitted((changed) => scopes.push(changed));
    first.recordExecutorBinding(binding);
    expect(first.getExecutorBinding(executorId)).toMatchObject({
      ...binding,
      pid: null,
      highestMintedControllerIncarnation: 0,
    });
    expect(first.mintControllerIncarnation(executorId)).toBe(1);
    fault = "before-controller-incarnation-commit";
    expect(() => first.mintControllerIncarnation(executorId)).toThrow("fault");
    expect(first.getExecutorBinding(executorId)?.highestMintedControllerIncarnation).toBe(1);
    fault = "after-controller-incarnation-commit";
    expect(() => first.mintControllerIncarnation(executorId)).toThrow("fault");
    expect(first.getExecutorBinding(executorId)?.highestMintedControllerIncarnation).toBe(2);
    expect(scopes).toEqual([[], [], []]);
    first.close();
    const next = open();
    expect(next.mintControllerIncarnation(executorId)).toBe(3);
    next.recordExecutorInstance({
      rootId: next.authority.rootId,
      executorInstanceId: executorId,
      executorStoreId,
      highestAcceptedEpoch: 0,
      highestAdmittedOperationSeq: 0,
      pid: 1234,
      bootId,
      creationTicks: "132741234567890001",
    });
    expect(next.getExecutorBinding(executorId)).toMatchObject({
      ...binding,
      pid: 1234,
      executorStoreId,
      creationTicks: "132741234567890001",
      highestMintedControllerIncarnation: 3,
    });
    expect(next.mintControllerIncarnation(executorId)).toBe(4);
    next.close();
    const reopened = open();
    expect(reopened.mintControllerIncarnation(executorId)).toBe(5);
    reopened.recordExecutorInstance({
      rootId: reopened.authority.rootId,
      executorInstanceId: executorId,
      executorStoreId,
      highestAcceptedEpoch: 0,
      highestAdmittedOperationSeq: 0,
      pid: 1234,
      bootId,
      creationTicks: "132741234567890001",
    });
    expect(reopened.getExecutorBinding(executorId)?.highestMintedControllerIncarnation).toBe(5);
    expect(() =>
      reopened.recordExecutorBinding({ ...binding, controlKey: "c".repeat(64) }),
    ).toThrow(/conflict/u);
    expect(() => reopened.recordExecutorBinding({ ...binding, controlKey: "ABC" })).toThrow(
      /Invalid/u,
    );
    expect(() => reopened.recordExecutorBinding({ ...binding, pipeEndpoint: "wrong" })).toThrow(
      /Invalid/u,
    );
  });

  it("journals re-adoption and rotates the lease only after an exact confirmed outcome", () => {
    const journal = open();
    const { input, evidence, oldLease } = prepareReadoptionFixture(journal);
    expect(() => journal.prepareReAdoption({ ...input, leaseId: oldLease })).toThrow(/fresh/u);
    expect(() => journal.prepareReAdoption({ ...input, scopeKey: "other" })).toThrow(/claim/u);
    expect(() => journal.prepareReAdoption({ ...input, launchDigest: "0".repeat(64) })).toThrow(
      /claim/u,
    );
    expect(() => journal.prepareReAdoption({ ...input, executorStoreId: bootId })).toThrow(
      /claim/u,
    );
    const prepared = journal.prepareReAdoption(input);
    expect(prepared).toMatchObject({
      operation: {
        kind: "re-adopt",
        state: "prepared",
        leaseId: input.leaseId,
        operationSeq: null,
        controllerIncarnation: input.controllerIncarnation,
      },
      claim: { state: "reconciling", leaseId: oldLease },
      canDispatch: true,
    });
    expect(journal.prepareReAdoption(input)).toEqual(prepared);
    expect(() => journal.prepareReAdoption({ ...input, request: { cols: 81 } })).toThrow(
      /identity conflict/u,
    );
    expect(journal.markReAdoptionDispatching(otherId)).toMatchObject({
      operation: { state: "dispatching", operationSeq: 2 },
      claim: { state: "reconciling", leaseId: oldLease },
    });
    expect(() => journal.markReAdoptionDispatching(otherId)).toThrow(/cannot be dispatched/u);
    journal.acknowledgeReAdoption(otherId);
    expect(() => journal.completeReAdoption(otherId, { ...evidence, pid: 9999 })).toThrow(
      /does not match/u,
    );
    expect(() =>
      journal.completeReAdoption(otherId, { ...evidence, leaseUnexpiredAtCommit: false as true }),
    ).toThrow(/does not match/u);
    expect(journal.getClaim(launchId)).toMatchObject({ state: "reconciling", leaseId: oldLease });
    expect(journal.completeReAdoption(otherId, evidence)).toMatchObject({
      operation: { state: "completed" },
      claim: { state: "running", leaseId: input.leaseId },
    });
    expect(journal.isScopeRecoveryBlocked(launch.threadId)).toBe(false);
    expect(journal.getOperation(launchId)?.leaseId).toBe(oldLease);
    journal.close();
    const reopened = open();
    expect(reopened.getClaim(launchId)).toMatchObject({
      state: "reconciling",
      leaseId: input.leaseId,
    });
    expect(reopened.getOperation(otherId)).toMatchObject({
      state: "completed",
      operationSeq: 2,
      leaseId: input.leaseId,
    });
  });

  it("reconciles an orphan and a witnessed lease rotation without promoting its claim", () => {
    const journal = open();
    const { input, oldLease } = prepareReadoptionFixture(journal);
    const orphan = {
      ...retiredItem(oldLease),
      state: "orphaned" as const,
      proof: null,
      remainingLeaseMs: 20_000,
    };
    expect(
      journal.reconcileInventory({
        ...inventory(journal, [orphan]),
        executorInstanceId: executorId,
      }).unresolved,
    ).toEqual([launchId]);
    journal.prepareReAdoption(input);
    journal.markReAdoptionDispatching(otherId);
    journal.close();

    const reopened = open();
    const incarnation = reopened.mintControllerIncarnation(executorId);
    reopened.recordExecutorInstance({
      rootId: reopened.authority.rootId,
      executorInstanceId: executorId,
      executorStoreId,
      highestAcceptedEpoch: 1,
      highestAdmittedOperationSeq: 2,
      pid: 1234,
      bootId,
      creationTicks: "132741234567890001",
    });
    const rotated = { ...orphan, leaseId: input.leaseId, remainingLeaseMs: 15_000 };
    expect(
      reopened.reconcileInventory({
        ...inventory(reopened, [rotated], 1, 2),
        executorInstanceId: executorId,
      }).unresolved,
    ).toEqual([launchId]);
    expect(reopened.getClaim(launchId)).toMatchObject({ state: "reconciling", leaseId: oldLease });
    expect(reopened.getOperation(otherId)?.state).toBe("ambiguous");
    reopened.confirmExecutorEpochOpened({
      ...reopened.authority,
      executorInstanceId: executorId,
      controllerIncarnation: incarnation,
    });
    reopened.resolveAmbiguousReAdoption(otherId, {
      ...reopened.authority,
      executorInstanceId: executorId,
      executorStoreId,
      executionGenerationId: launchId,
      operationSeq: 2,
      leaseId: input.leaseId,
      controllerIncarnation: incarnation,
      pid: 4321,
      creationTicks: "132741234567890123",
      jobName: jobName(launchId),
      rotationApplied: true,
      executorConfirmed: true,
    });
    expect(reopened.getClaim(launchId)).toMatchObject({
      state: "reconciling",
      leaseId: input.leaseId,
    });
    reopened.close();
    expect(open().getClaim(launchId)).toMatchObject({
      state: "reconciling",
      leaseId: input.leaseId,
    });
  });

  it("rejects orphan inventory without process and remaining-lease evidence", () => {
    const journal = open();
    const { oldLease } = prepareReadoptionFixture(journal);
    const orphan = {
      ...retiredItem(oldLease),
      state: "orphaned" as const,
      proof: null,
      remainingLeaseMs: 10_000,
    };
    for (const invalid of [
      { ...orphan, remainingLeaseMs: null },
      { ...orphan, remainingLeaseMs: -1 },
      { ...orphan, pid: null },
      { ...orphan, creationTicks: null },
    ])
      expect(() =>
        journal.reconcileInventory({
          ...inventory(journal, [invalid]),
          executorInstanceId: executorId,
        }),
      ).toThrow(/Invalid executor inventory item/u);
    expect(journal.getClaim(launchId)?.state).toBe("reconciling");
  });

  it("refuses an unjournaled lease even when a re-adoption sequence was dispatched", () => {
    const journal = open();
    const { input, oldLease } = prepareReadoptionFixture(journal);
    journal.prepareReAdoption(input);
    journal.markReAdoptionDispatching(otherId);
    journal.markReAdoptionAmbiguous(otherId);
    const orphan = {
      ...retiredItem(legacyAuthorityId),
      state: "orphaned" as const,
      proof: null,
      remainingLeaseMs: 10_000,
    };
    expect(() =>
      journal.reconcileInventory({
        ...inventory(journal, [orphan], 1, 2),
        executorInstanceId: executorId,
      }),
    ).toThrow(/immutable launch identity/u);
    expect(journal.getClaim(launchId)).toMatchObject({ state: "reconciling", leaseId: oldLease });
    journal.close();
    expect(open().isScopeBlocked(launch.threadId)).toBe(true);
  });

  it("accounts for completed rotations when a replacement executor reports retirement", () => {
    const journal = open();
    const { input, evidence, oldLease } = prepareReadoptionFixture(journal);
    const orphan = {
      ...retiredItem(oldLease),
      state: "orphaned" as const,
      proof: null,
      remainingLeaseMs: 20_000,
    };
    journal.reconcileInventory({
      ...inventory(journal, [orphan]),
      executorInstanceId: executorId,
    });
    journal.prepareReAdoption(input);
    journal.markReAdoptionDispatching(otherId);
    journal.completeReAdoption(otherId, evidence);
    journal.close();

    const reopened = open();
    instance(reopened, replacementExecutorId, 1, 2);
    expect(
      reopened.reconcileInventory(inventory(reopened, [retiredItem(input.leaseId)], 1, 2)).retired,
    ).toEqual([launchId]);
    expect(reopened.getClaim(launchId)?.state).toBe("retired");
  });

  it("reopens a quarantined contradiction containing v3 orphan evidence", () => {
    const journal = open();
    const { oldLease } = prepareReadoptionFixture(journal);
    const contradiction = {
      ...retiredItem(oldLease),
      scopeKey: "another-thread",
      state: "orphaned" as const,
      proof: null,
      remainingLeaseMs: 10_000,
    };
    expect(() =>
      journal.reconcileInventory({
        ...inventory(journal, [contradiction]),
        executorInstanceId: executorId,
      }),
    ).toThrow(/immutable launch identity/u);
    journal.close();
    const reopened = open();
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(true);
    expect(reopened.isScopeBlocked("another-thread")).toBe(true);
  });

  it.each(["prepared", "dispatching", "acknowledged"] as const)(
    "recovers an interrupted %s re-adoption without promoting the claim",
    (state) => {
      const journal = open();
      const { input, oldLease } = prepareReadoptionFixture(journal);
      journal.prepareReAdoption(input);
      if (state !== "prepared") journal.markReAdoptionDispatching(otherId);
      if (state === "acknowledged") journal.acknowledgeReAdoption(otherId);
      journal.close();
      const reopened = open();
      expect(reopened.getClaim(launchId)).toMatchObject({
        state: "reconciling",
        leaseId: oldLease,
      });
      expect(reopened.getOperation(otherId)).toMatchObject({
        state: state === "prepared" ? "rejected" : "ambiguous",
        leaseId: input.leaseId,
        operationSeq: state === "prepared" ? null : 2,
      });
      expect(reopened.prepareRetirement(launchId).claim.state).toBe("retiring");
    },
  );

  it("refuses re-adoption on a minted but unopened controller incarnation", () => {
    const journal = open();
    const { input } = prepareReadoptionFixture(journal);
    const newer = journal.mintControllerIncarnation(executorId);
    expect(() => journal.prepareReAdoption(input)).toThrow(/claim/u);
    journal.prepareReAdoption({ ...input, controllerIncarnation: newer });
    expect(() => journal.markReAdoptionDispatching(otherId)).toThrow(/cannot be dispatched/u);
    journal.confirmExecutorEpochOpened({
      ...journal.authority,
      executorInstanceId: executorId,
      controllerIncarnation: newer,
    });
    expect(journal.markReAdoptionDispatching(otherId).operation.operationSeq).toBe(2);
  });

  it("keeps failures and ambiguous re-adoptions fenced and permits retirement", () => {
    const journal = open();
    const { input, evidence, oldLease } = prepareReadoptionFixture(journal);
    journal.prepareReAdoption(input);
    journal.markReAdoptionDispatching(otherId);
    journal.markReAdoptionAmbiguous(otherId);
    expect(() =>
      journal.prepareReAdoption({ ...input, operationId: bootId, leaseId: legacyAuthorityId }),
    ).toThrow(/reconciliation/u);
    expect(() =>
      journal.failReAdoption(otherId, {
        executorInstanceId: executorId,
        operationSeq: 3,
        leaseId: input.leaseId,
        noEffect: true,
      }),
    ).toThrow(/no-effect/u);
    expect(
      journal.resolveAmbiguousReAdoption(otherId, { ...evidence, rotationApplied: true }),
    ).toMatchObject({
      operation: { state: "completed" },
      claim: { state: "reconciling", leaseId: input.leaseId },
    });
    const retry = { ...input, operationId: bootId, leaseId: legacyAuthorityId };
    journal.prepareReAdoption(retry);
    expect(journal.rejectReAdoptionBeforeEffect(bootId).claim.state).toBe("reconciling");
    expect(() =>
      journal.prepareReAdoption({ ...input, operationId: ownerGeneration, leaseId: oldLease }),
    ).toThrow(/fresh/u);
    const final = { ...input, operationId: writerGeneration, leaseId: replacementExecutorId };
    journal.prepareReAdoption(final);
    journal.markReAdoptionDispatching(writerGeneration);
    expect(journal.prepareRetirement(launchId).claim.state).toBe("retiring");
    expect(journal.getOperation(writerGeneration)?.state).toBe("ambiguous");
    expect(() =>
      journal.completeReAdoption(writerGeneration, {
        ...evidence,
        operationSeq: 3,
        leaseId: final.leaseId,
      }),
    ).toThrow(/does not match/u);
    expect(
      journal.resolveAmbiguousReAdoption(writerGeneration, {
        ...evidence,
        operationSeq: 3,
        leaseId: final.leaseId,
        rotationApplied: true,
      }),
    ).toMatchObject({
      claim: { state: "retiring", desiredState: "retire", leaseId: final.leaseId },
    });
    journal.markRetirementDispatching(launchId);
    expect(
      journal.completeExecutorRetirement(launchId, {
        ...retirementProof,
        executorInstanceId: executorId,
        operationSeq: 1,
        leaseId: final.leaseId,
      }).claim.state,
    ).toBe("retired");
  });

  it("keeps recovery blocked when a completed re-adoption is repeated after owner loss", () => {
    const journal = open();
    const { input, evidence } = prepareReadoptionFixture(journal);
    journal.prepareReAdoption(input);
    journal.markReAdoptionDispatching(otherId);
    journal.completeReAdoption(otherId, evidence);
    journal.markOwnerLost(launchId);
    journal.prepareRetirement(launchId);
    expect(journal.completeReAdoption(otherId, evidence).claim.state).toBe("retiring");
    expect(journal.isScopeRecoveryBlocked(launch.threadId)).toBe(true);
  });

  it("rolls back re-adoption writes on pre-commit faults and preserves committed effects", () => {
    let fault = "";
    const journal = open({
      fault: (point) => {
        if (point === fault) throw new Error("fault");
      },
    });
    const { input, evidence, oldLease } = prepareReadoptionFixture(journal);
    fault = "before-readopt-prepare-commit";
    expect(() => journal.prepareReAdoption(input)).toThrow("fault");
    expect(journal.getOperation(otherId)).toBeUndefined();
    fault = "after-readopt-prepare-commit";
    expect(() => journal.prepareReAdoption(input)).toThrow("fault");
    fault = "before-readopt-dispatch-commit";
    expect(() => journal.markReAdoptionDispatching(otherId)).toThrow("fault");
    expect(journal.getOperation(otherId)).toMatchObject({ state: "prepared", operationSeq: null });
    fault = "after-readopt-dispatch-commit";
    expect(() => journal.markReAdoptionDispatching(otherId)).toThrow("fault");
    expect(journal.getOperation(otherId)).toMatchObject({ state: "dispatching", operationSeq: 2 });
    fault = "before-readopt-complete-commit";
    expect(() => journal.completeReAdoption(otherId, evidence)).toThrow("fault");
    expect(journal.getClaim(launchId)).toMatchObject({ state: "reconciling", leaseId: oldLease });
    fault = "after-readopt-complete-commit";
    expect(() => journal.completeReAdoption(otherId, evidence)).toThrow("fault");
    expect(journal.getClaim(launchId)).toMatchObject({ state: "running", leaseId: input.leaseId });
    expect(journal.isScopeRecoveryBlocked(launch.threadId)).toBe(false);
  });

  it("returns a proven failed dispatch to reconciliation without changing its lease", () => {
    const journal = open();
    const { input, oldLease } = prepareReadoptionFixture(journal);
    journal.prepareReAdoption(input);
    journal.markReAdoptionDispatching(otherId);
    expect(
      journal.failReAdoption(otherId, {
        executorInstanceId: executorId,
        operationSeq: 2,
        leaseId: input.leaseId,
        noEffect: true,
      }),
    ).toMatchObject({
      operation: { state: "failed" },
      claim: { state: "reconciling", leaseId: oldLease },
    });
    expect(
      journal.prepareReAdoption({ ...input, operationId: bootId, leaseId: legacyAuthorityId })
        .canDispatch,
    ).toBe(true);
  });

  it("never copies a control key into outcomes, inventory, audit evidence, or errors", () => {
    const journal = open();
    const { input, controlKey } = prepareReadoptionFixture(journal);
    journal.prepareReAdoption(input);
    expect(JSON.stringify(journal.getOperation(otherId))).not.toContain(controlKey);
    const extra = {
      rootId: journal.authority.rootId,
      executorInstanceId: executorId,
      executorStoreId,
      highestAcceptedEpoch: journal.authority.rootEpoch,
      highestAdmittedOperationSeq: 1,
      pid: 9999,
      bootId,
      creationTicks: "132741234567890001",
      controlKey,
    };
    expect(() => journal.recordExecutorInstance(extra)).toThrow(/identity conflict/u);
    const barrierEvidence = {
      rootId: journal.authority.rootId,
      rootEpoch: journal.authority.rootEpoch,
      authorityInstanceId: journal.authority.authorityInstanceId,
      executorStoreId,
      highestAcceptedEpoch: journal.authority.rootEpoch,
      highestAdmittedOperationSeq: 1,
      privateDetails: `secret:${controlKey}`,
    };
    journal.recordExecutorBarrierIdentityContradiction(executorId, barrierEvidence);
    const badInventory = {
      ...inventory(journal, [{ ...retiredItem(input.leaseId), scopeKey: controlKey }]),
      executorInstanceId: executorId,
    };
    expect(() => journal.reconcileInventory(badInventory)).toThrow(
      /Invalid executor inventory evidence/u,
    );
    const db = sqlite();
    expect(db.prepare("SELECT COUNT(*) AS count FROM executor_contradictions").get()).toEqual({
      count: 2,
    });
    for (const table of [
      "executor_instance_events",
      "executor_inventory",
      "executor_contradictions",
      "execution_operations",
    ]) {
      expect(JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all())).not.toContain(controlKey);
    }
    db.close();
  });

  it("publishes journal mutations after commit and before post-commit faults", () => {
    let injected: string | undefined;
    const journal = open({
      fault: (point) => {
        if (point === injected) throw new Error("fault");
      },
    });
    journal.prepareControlledLaunch({ operationId: launchId, launch });
    journal.markLaunchDispatching(launchId);
    const reader = sqlite();
    try {
      const observed: {
        state: unknown;
        epoch: number;
        storedEpoch: unknown;
        scopes: readonly string[] | null;
      }[] = [];
      const unsubscribe = journal.onCommitted((scopes) => {
        observed.push({
          state: reader
            .prepare("SELECT state FROM execution_claims WHERE execution_generation_id = ?")
            .pluck()
            .get(launchId),
          epoch: journal.authority.rootEpoch,
          storedEpoch: reader.prepare("SELECT root_epoch FROM execution_authority").pluck().get(),
          scopes,
        });
      });
      injected = "before-launch-ambiguous-commit";
      expect(() => journal.markLaunchAmbiguous(launchId)).toThrow("fault");
      expect(observed).toEqual([]);
      expect(journal.getClaim(launchId)?.state).toBe("dispatching");

      injected = "after-launch-ambiguous-commit";
      expect(() => journal.markLaunchAmbiguous(launchId)).toThrow("fault");
      expect(observed).toEqual([
        { state: "reconciling", epoch: 1, storedEpoch: 1, scopes: [launch.threadId] },
      ]);

      injected = "after-epoch-reserve-commit";
      expect(() => journal.reserveEpochAbove(4)).toThrow("fault");
      expect(observed).toEqual([
        { state: "reconciling", epoch: 1, storedEpoch: 1, scopes: [launch.threadId] },
        { state: "reconciling", epoch: 5, storedEpoch: 5, scopes: [] },
      ]);
      unsubscribe();
      injected = undefined;
      journal.prepareRetirement(launchId);
      expect(observed).toHaveLength(2);
    } finally {
      reader.close();
    }
  });

  function inventory(
    journal: ExecutionCustodyJournal,
    items: ExecutorInventoryEvidence["items"] = [],
    highest = 1,
    witness = 1,
  ): ExecutorInventoryEvidence {
    return {
      rootId: journal.authority.rootId,
      rootEpoch: journal.authority.rootEpoch,
      authorityInstanceId: journal.authority.authorityInstanceId,
      executorInstanceId: replacementExecutorId,
      executorStoreId,
      highestAcceptedEpoch: highest,
      highestAdmittedOperationSeq: witness,
      items,
    };
  }

  function retiredItem(leaseId: string): ExecutorInventoryEvidence["items"][number] {
    return {
      executionGenerationId: launchId,
      operationId: launchId,
      operationSeq: 1,
      scopeKey: launch.threadId,
      leaseId,
      state: "retired",
      pid: 4321,
      creationTicks: "132741234567890123",
      jobName: jobName(launchId),
      proof: retirementProof,
    };
  }

  function notAdmittedItem(leaseId: string): ExecutorInventoryEvidence["items"][number] {
    return {
      ...retiredItem(leaseId),
      state: "not-admitted",
      pid: null,
      creationTicks: null,
      proof: null,
    };
  }

  it("resolves an exact inventory refusal durably and keeps it consistent across restart", () => {
    const first = open();
    const entry = dispatchR2(first);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    const row = notAdmittedItem(entry.claim.leaseId!);
    expect(next.reconcileInventory(inventory(next, [row]))).toEqual({
      noEffect: [launchId],
      retired: [],
      unresolved: [],
      unclaimed: [],
    });
    expect(next.getOperation(launchId)?.state).toBe("rejected");
    expect(next.hasExactRetirementEvidence(launchId)).toBe(true);
    expect(next.isScopeBlocked(launch.threadId)).toBe(false);
    next.close();
    const reopened = open();
    instance(reopened, ownerGeneration, 1, 1);
    expect(
      reopened.reconcileInventory({
        ...inventory(reopened, [row]),
        executorInstanceId: ownerGeneration,
      }).noEffect,
    ).toEqual([]);
    expect(reopened.hasExactRetirementEvidence(launchId)).toBe(true);
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(false);
  });

  it("accepts an inventory refusal consistent with a direct durable refusal", () => {
    const first = open();
    const entry = dispatchR2(first);
    first.prepareRetirement(launchId);
    first.markRetirementDispatching(launchId);
    first.recordExecutorNotAdmitted(launchId, {
      executorInstanceId: executorId,
      operationSeq: 1,
      leaseId: entry.claim.leaseId!,
      launchEffectsFenced: true,
    });
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    expect(
      next.reconcileInventory(inventory(next, [notAdmittedItem(entry.claim.leaseId!)])).noEffect,
    ).toEqual([]);
    expect(next.hasExactRetirementEvidence(launchId)).toBe(true);
    expect(next.isScopeBlocked(launch.threadId)).toBe(false);
  });

  it("keeps a supervisor-fenced unsent launch distinct from a durable executor refusal", () => {
    const first = open();
    const entry = dispatchR2(first);
    first.prepareRetirement(launchId);
    first.markRetirementDispatching(launchId);
    const evidence = {
      executorInstanceId: executorId,
      operationSeq: 1,
      leaseId: entry.claim.leaseId!,
      launchEffectsFenced: true,
    } as const;
    first.recordSupervisorNotAttempted(launchId, evidence);
    expect(first.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(0);
    expect(first.getExactExecutorOutcome(launchId)).toBe("not-attempted");
    expect(() => first.recordExecutorNotAdmitted(launchId, evidence)).toThrow(/conflicts/u);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 0);
    expect(next.reconcileInventory(inventory(next, [], 1, 0)).noEffect).toEqual([]);
    expect(next.hasExactRetirementEvidence(launchId)).toBe(true);
    expect(next.isScopeBlocked(launch.threadId)).toBe(false);
    expect(() =>
      next.reconcileInventory(inventory(next, [notAdmittedItem(entry.claim.leaseId!)], 1, 1)),
    ).toThrow(/rejected launch/u);
    expect(next.isScopeBlocked(launch.threadId)).toBe(true);
  });

  it.each(["lease", "live", "missing"])(
    "keeps contradictory %s evidence blocked across restart",
    (variant) => {
      const first = open();
      const entry = dispatchR2(first);
      first.prepareRetirement(launchId);
      first.markRetirementDispatching(launchId);
      first.recordExecutorNotAdmitted(launchId, {
        executorInstanceId: executorId,
        operationSeq: 1,
        leaseId: entry.claim.leaseId!,
        launchEffectsFenced: true,
      });
      first.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 1);
      const row = notAdmittedItem(entry.claim.leaseId!);
      const rows =
        variant === "missing"
          ? []
          : variant === "lease"
            ? [{ ...row, leaseId: otherId }]
            : [
                {
                  ...row,
                  state: "running" as const,
                  pid: 4321,
                  creationTicks: "132741234567890123",
                },
              ];
      expect(() => next.reconcileInventory(inventory(next, rows))).toThrow(
        /rejected launch|inventory.*witness/u,
      );
      expect(next.isScopeBlocked(launch.threadId)).toBe(true);
      expect(next.isScopeBlocked("unrelated")).toBe(false);
      next.close();
      const reopened = open();
      expect(reopened.isScopeBlocked(launch.threadId)).toBe(true);
    },
  );

  it("does not quarantine an unclaimed refusal or attach it to a claim", () => {
    const journal = open();
    instance(journal, replacementExecutorId, 0, 1);
    const row = notAdmittedItem(otherId);
    expect(journal.reconcileInventory(inventory(journal, [row], 0, 1)).unclaimed).toEqual([
      launchId,
    ]);
    expect(journal.isScopeBlocked(launch.threadId)).toBe(false);
    expect(journal.getClaim(launchId)).toBeUndefined();
  });

  it("preserves completed v1 retirement proof without inventing evidence for incomplete retirement", () => {
    const db = sqlite();
    createV1Schema(db);
    db.prepare("INSERT INTO execution_authority VALUES (1, ?, 1, ?, ?, ?, 1, 1)").run(
      legacyRootId,
      legacyAuthorityId,
      ownerGeneration,
      writerGeneration,
    );
    db.prepare("INSERT INTO execution_epochs VALUES (1, ?, ?, ?, ?, 1)").run(
      legacyRootId,
      legacyAuthorityId,
      ownerGeneration,
      writerGeneration,
    );
    for (const [id, scope] of [
      [launchId, launch.threadId],
      [otherId, "unproven"],
    ] as const) {
      db.prepare(`INSERT INTO execution_claims (execution_generation_id, root_id, scope_kind, scope_key,
        launch_digest, launch_schema_version, state, desired_state, created_at, updated_at)
        VALUES (?, ?, 'controlled-windows-terminal', ?, ?, 1, 'retired', 'retire', 1, 1)`).run(
        id,
        legacyRootId,
        scope,
        controlledLaunchDigest(launch),
      );
      db.prepare(`INSERT INTO execution_operations (operation_id, execution_generation_id, scope_kind, scope_key,
        kind, request_digest, state, created_at, updated_at)
        VALUES (?, ?, 'controlled-windows-terminal', ?, 'launch', ?, 'completed', 1, 1)`).run(
        id,
        id,
        scope,
        controlledLaunchDigest(launch),
      );
    }
    db.prepare(`INSERT INTO execution_operations (operation_id, execution_generation_id, scope_kind, scope_key,
      kind, request_digest, state, created_at, updated_at)
      VALUES (?, ?, 'controlled-windows-terminal', ?, 'retire', ?, 'completed', 1, 1)`).run(
      retirementOperationId(launchId),
      launchId,
      launch.threadId,
      "a".repeat(64),
    );
    db.close();
    const journal = open();
    expect(journal.hasExactRetirementEvidence(launchId)).toBe(true);
    expect(journal.isScopeBlocked(launch.threadId)).toBe(false);
    expect(journal.isScopeBlocked("unproven")).toBe(true);
    journal.close();
    const reopened = open();
    expect(reopened.hasExactRetirementEvidence(launchId)).toBe(true);
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(false);
    expect(reopened.isScopeBlocked("unproven")).toBe(true);
    expect(
      reopened.prepareControlledLaunch({ operationId: legacyAuthorityId, launch }).canDispatch,
    ).toBe(true);
  });

  it("keeps rows from rejected snapshots as constraints after restart", () => {
    const first = open();
    const refused = dispatchR2(first);
    first.prepareRetirement(launchId);
    first.markRetirementDispatching(launchId);
    first.recordExecutorNotAdmitted(launchId, {
      executorInstanceId: executorId,
      operationSeq: 1,
      leaseId: refused.claim.leaseId!,
      launchEffectsFenced: true,
    });
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 2);
    const wrong = {
      ...retiredItem(refused.claim.leaseId!),
      state: "running" as const,
      proof: null,
    };
    const orphan = {
      ...retiredItem(bootId),
      operationId: otherId,
      executionGenerationId: otherId,
      operationSeq: 2,
      scopeKey: "orphan-b",
      state: "running" as const,
      proof: null,
      jobName: jobName(otherId),
      pid: 5113,
    };
    expect(() => next.reconcileInventory(inventory(next, [wrong, orphan], 1, 2))).toThrow(
      /rejected launch/u,
    );
    expect(next.isScopeBlocked("orphan-b")).toBe(true);
    next.close();
    // Recreate a v3 journal written before rejected snapshots recorded orphan scopes.
    const old = sqlite();
    downgradeToV3(old);
    old.close();
    const reopened = open();
    expect(reopened.isScopeBlocked("orphan-b")).toBe(true);
    instance(reopened, ownerGeneration, 1, 2);
    const replacement = {
      ...retiredItem(legacyAuthorityId),
      operationId: legacyRootId,
      executionGenerationId: legacyRootId,
      operationSeq: 2,
      scopeKey: "new-c",
      jobName: jobName(legacyRootId),
      pid: 6172,
    };
    expect(() =>
      reopened.reconcileInventory({
        ...inventory(reopened, [notAdmittedItem(refused.claim.leaseId!), replacement], 1, 2),
        executorInstanceId: ownerGeneration,
      }),
    ).toThrow(/previously witnessed/u);
    expect(reopened.isScopeBlocked("orphan-b")).toBe(true);
    reopened.close();
    expect(open().isScopeBlocked("orphan-b")).toBe(true);
  });

  it.each(["current", "v3-present", "v3-missing"] as const)(
    "releases only an exactly retired orphan after a complete inventory (%s)",
    (version) => {
      const first = open();
      const missing = dispatchR2(first);
      first.close();
      const rejected = open();
      instance(rejected, replacementExecutorId, 1, 3);
      const orphan = {
        ...retiredItem(bootId),
        operationId: otherId,
        executionGenerationId: otherId,
        operationSeq: 2,
        scopeKey: "orphan-b",
        jobName: jobName(otherId),
        pid: 5113,
      };
      const other = {
        ...retiredItem(legacyAuthorityId),
        operationId: legacyRootId,
        executionGenerationId: legacyRootId,
        operationSeq: 3,
        scopeKey: "orphan-c",
        jobName: jobName(legacyRootId),
        pid: 5114,
      };
      const live = { ...orphan, state: "running" as const, proof: null };
      const otherLive = { ...other, state: "running" as const, proof: null };
      expect(() =>
        rejected.reconcileInventory(inventory(rejected, [live, otherLive], 1, 3)),
      ).toThrow(/cover its admission witness/u);
      expect(rejected.hasUnresolvedScopeEvidence(launch.threadId)).toBe(true);
      expect(rejected.isScopeBlocked("orphan-b")).toBe(true);
      rejected.close();
      if (version !== "current") {
        const old = sqlite();
        if (version === "v3-present") {
          const row = old.prepare("SELECT id FROM executor_contradictions").get() as { id: number };
          const insert = old.prepare("INSERT INTO executor_contradiction_scopes VALUES (?, ?, ?)");
          insert.run(row.id, orphan.scopeKey, orphan.executionGenerationId);
          insert.run(row.id, other.scopeKey, other.executionGenerationId);
        }
        downgradeToV3(old);
        old.close();
      }
      const next = open();
      expect(next.isScopeBlocked("orphan-b")).toBe(true);
      expect(next.isScopeBlocked("orphan-c")).toBe(true);
      instance(next, ownerGeneration, 1, 3);
      const base = { ...inventory(next, [], 1, 3), executorInstanceId: ownerGeneration };
      const refused = notAdmittedItem(missing.claim.leaseId!);
      next.reconcileInventory({ ...base, items: [refused, { ...orphan, proof: null }, otherLive] });
      expect(next.isScopeBlocked("orphan-b")).toBe(true);
      next.reconcileInventory({ ...base, items: [refused, orphan, otherLive] });
      next.confirmExecutorEpochOpened({ ...next.authority, executorInstanceId: ownerGeneration });
      expect(next.isScopeBlocked("orphan-b")).toBe(false);
      expect(next.isScopeBlocked("orphan-c")).toBe(true);
      expect(next.hasUnresolvedScopeEvidence(launch.threadId)).toBe(true);
      const openedEpoch = next.authority.rootEpoch;
      next.close();
      const reopened = open();
      expect(reopened.isScopeBlocked("orphan-b")).toBe(false);
      expect(reopened.isScopeBlocked("orphan-c")).toBe(true);
      expect(reopened.hasUnresolvedScopeEvidence(launch.threadId)).toBe(true);
      instance(reopened, legacyAuthorityId, openedEpoch, 3);
      reopened.reconcileInventory({
        ...inventory(reopened, [refused, orphan, otherLive], openedEpoch, 3),
        executorInstanceId: legacyAuthorityId,
      });
      reopened.confirmExecutorEpochOpened({
        ...reopened.authority,
        executorInstanceId: legacyAuthorityId,
      });
      expect(reopened.isScopeBlocked("orphan-b")).toBe(false);
      expect(reopened.isScopeBlocked("orphan-c")).toBe(true);
      expect(reopened.hasUnresolvedScopeEvidence(launch.threadId)).toBe(true);
    },
  );

  it.each([
    ["132741234567890123", true],
    [null, true],
    ["132741234567890124", false],
  ] as const)(
    "retains a process-linked claim from rejected inventory (ticks=%s)",
    (ticks, blocked) => {
      const first = open();
      const claim = dispatchR2(first, true);
      first.completeLaunch(launchId);
      first.prepareRetirement(launchId);
      first.markRetirementDispatching(launchId);
      first.completeExecutorRetirement(launchId, {
        ...retirementProof,
        operationSeq: 1,
        leaseId: claim.claim.leaseId!,
        executorInstanceId: executorId,
      });
      first.prepareControlledLaunch({
        operationId: otherId,
        launch: { ...launch, threadId: "missing-a" },
      });
      first.markLaunchDispatching(otherId, executorId);
      first.close();
      const rejected = open();
      instance(rejected, replacementExecutorId, 1, 3);
      const old = retiredItem(claim.claim.leaseId!);
      const orphan = {
        ...old,
        scopeKey: "orphan-b",
        operationId: legacyRootId,
        executionGenerationId: legacyRootId,
        operationSeq: 3,
        leaseId: bootId,
        jobName: jobName(legacyRootId),
        state: "running" as const,
        creationTicks: ticks,
        proof: null,
      };
      expect(() => rejected.reconcileInventory(inventory(rejected, [old, orphan], 1, 3))).toThrow(
        /cover its admission witness/u,
      );
      expect(rejected.hasUnresolvedScopeEvidence(launch.threadId)).toBe(blocked);
      rejected.close();
      const oldV3 = sqlite();
      downgradeToV3(oldV3);
      oldV3.close();
      const reopened = open();
      expect(reopened.isScopeBlocked("orphan-b")).toBe(true);
      expect(reopened.hasUnresolvedScopeEvidence(launch.threadId)).toBe(blocked);
    },
  );

  it("does not use a retirement row from rejected inventory as positive orphan proof", () => {
    const first = open();
    const missing = dispatchR2(first);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 2);
    const orphan = {
      ...retiredItem(bootId),
      operationId: otherId,
      executionGenerationId: otherId,
      operationSeq: 2,
      scopeKey: "orphan-b",
      jobName: jobName(otherId),
    };
    expect(() => next.reconcileInventory(inventory(next, [orphan], 1, 2))).toThrow(
      /cover its admission witness/u,
    );
    expect(next.isScopeBlocked("orphan-b")).toBe(true);
    next.close();
    const reopened = open();
    expect(reopened.isScopeBlocked("orphan-b")).toBe(true);
    instance(reopened, ownerGeneration, 1, 2);
    reopened.reconcileInventory({
      ...inventory(reopened, [notAdmittedItem(missing.claim.leaseId!), orphan], 1, 2),
      executorInstanceId: ownerGeneration,
    });
    expect(reopened.isScopeBlocked("orphan-b")).toBe(false);
    expect(reopened.hasUnresolvedScopeEvidence(launch.threadId)).toBe(true);
  });

  it("routes native WSL recovery and fences only the failed distro", async () => {
    const first = open();
    for (const [id, threadId] of [
      [launchId, "one"],
      [otherId, "two"],
    ] as const) {
      first.prepareControlledLaunch({ operationId: id, launch: { ...launch, threadId } });
      first.markLaunchDispatching(id);
      first.completeLaunch(id);
    }
    first.close();
    await startNativeTestWriter(join(dir, "state.sqlite"));
    try {
      const writer = getAsyncDatabaseWrites();
      if (!writer) throw new Error("Missing writer");
      const journal = await ExecutionCustodyJournal.openManaged(
        { path, ownerGeneration, writerGeneration },
        writer,
      );
      journals.push(journal);
      expect((await journal.wslRecoverySnapshot()).claims).toHaveLength(2);
      await journal.updateWslRecovery({
        action: "classifyWsl",
        executionGenerationId: launchId,
        distro: "Ubuntu",
      });
      await expect(
        journal.updateWslRecovery({
          action: "classifyWsl",
          executionGenerationId: launchId,
          distro: "Debian",
        }),
      ).rejects.toThrow(/contradicts/);
      const changes: string[] = [];
      journal.onCommitted((scopes) => changes.push(...(scopes ?? [])));
      await journal.updateWslRecovery({ action: "fenceWslDistro", distro: "Ubuntu" });
      expect(changes).toEqual(["one"]);
      expect((await journal.readClaim(launchId))?.state).toBe("unresolved");
      expect((await journal.wslRecoverySnapshot()).claims.map((row) => row.scopeKey)).toEqual([
        "two",
      ]);
      await journal.updateWslRecovery({
        action: "classifyWsl",
        executionGenerationId: otherId,
        distro: "Debian",
      });
      await journal.updateWslRecovery({ action: "fenceWslClaim", executionGenerationId: otherId });
      expect((await journal.wslRecoverySnapshot()).claims).toEqual([]);
    } finally {
      await closeAsyncDatabaseWrites();
    }
  });

  it("admits one native launch per scope and rejects replay without consuming a sequence", async () => {
    await startNativeTestWriter(join(dir, "state.sqlite"));
    try {
      const writer = getAsyncDatabaseWrites();
      if (!writer) throw new Error("Missing writer");
      const journal = await ExecutionCustodyJournal.openManaged(
        { path, ownerGeneration, writerGeneration },
        writer,
      );
      journals.push(journal);
      const receipt = await journal.admitControlledLaunch({ operationId: launchId, launch });
      expect(receipt).toMatchObject({
        operationSeq: 1,
        executionGenerationId: launchId,
        scopeKey: launch.threadId,
      });
      expect(await journal.readOperation(launchId)).toMatchObject({
        requestDigest: controlledLaunchDigest(launch),
        state: "dispatching",
      });
      expect(await journal.readClaim(launchId)).toMatchObject({
        leaseId: receipt.leaseId,
        state: "dispatching",
      });
      await expect(
        journal.admitControlledLaunch({ operationId: launchId, launch }),
      ).rejects.toThrow(/dispatched|replay/);
      await expect(journal.admitControlledLaunch({ operationId: otherId, launch })).rejects.toThrow(
        /claimed/,
      );
      expect(await journal.readOperation(otherId)).toBeUndefined();
      const next = await journal.admitControlledLaunch({
        operationId: otherId,
        launch: { ...launch, threadId: "thread-b" },
      });
      expect(next.operationSeq).toBe(2);
      // Closing the final Rust connection can checkpoint and unlink the WAL.
      for (const file of [path, ...(existsSync(path + "-wal") ? [path + "-wal"] : [])]) {
        const bytes = readFileSync(file);
        expect(bytes.includes(launch.command)).toBe(false);
        expect(bytes.includes(launch.env.TOKEN)).toBe(false);
      }
    } finally {
      await closeAsyncDatabaseWrites();
    }
  });

  it("atomically provisions native controllers and rejects a stale epoch", async () => {
    await startNativeTestWriter(join(dir, "state.sqlite"));
    const writer = getAsyncDatabaseWrites();
    if (!writer) throw new Error("Missing writer");
    try {
      const journal = await ExecutionCustodyJournal.openManaged(
        { path, ownerGeneration, writerGeneration },
        writer,
      );
      journals.push(journal);
      const input = {
        executorInstanceId: executorId,
        pipeEndpoint: "/tmp/executor.sock",
        controlKey: "a".repeat(64),
      };
      const authority = journal.authority;
      expect(await journal.provisionExecutor(input)).toBe(1);
      await expect(
        journal.provisionExecutor({ ...input, controlKey: "b".repeat(64) }),
      ).rejects.toThrow(/conflict/i);
      expect(await journal.provisionExecutor(input)).toBe(2);
      const next = await journal.advanceExecutorEpoch(authority.rootEpoch + 4);
      expect(next.rootEpoch).toBe(authority.rootEpoch + 5);
      expect(journal.authority).toEqual(next);
      await expect(
        writer.executeOp("execution_custody_commit", {
          path,
          authority,
          action: "provision",
          ...input,
        }),
      ).rejects.toThrow(/superseded/);
      expect(await journal.provisionExecutor(input)).toBe(3);
    } finally {
      await closeAsyncDatabaseWrites();
    }
  });

  it("rejects an inconsistent launch before native authority takeover", async () => {
    const first = open();
    first.prepareControlledLaunch({ operationId: launchId, launch });
    const { rootEpoch } = first.authority;
    first.close();
    const corrupt = sqlite();
    corrupt
      .prepare("UPDATE execution_operations SET scope_key = ? WHERE operation_id = ?")
      .run("unrelated", launchId);
    corrupt.close();
    await startNativeTestWriter(join(dir, "state.sqlite"));
    try {
      const writer = getAsyncDatabaseWrites();
      if (!writer) throw new Error("Missing writer");
      await expect(
        ExecutionCustodyJournal.openManaged({ path, ownerGeneration, writerGeneration }, writer),
      ).rejects.toThrow(/Inconsistent execution custody records/);
      const unchanged = sqlite();
      try {
        expect(unchanged.prepare("SELECT root_epoch FROM execution_authority").pluck().get()).toBe(
          rootEpoch,
        );
      } finally {
        unchanged.close();
      }
    } finally {
      await closeAsyncDatabaseWrites();
    }
  });

  describe.each(["native", "offline"] as const)("%s v3 custody migration", (implementation) => {
    afterEach(async () => {
      if (implementation === "native") await closeAsyncDatabaseWrites();
    });
    async function takeover() {
      if (implementation === "offline") return open();
      await startNativeTestWriter(join(dir, "state.sqlite"));
      const writer = getAsyncDatabaseWrites();
      if (!writer) throw new Error("Missing writer");
      const journal = await ExecutionCustodyJournal.openManaged(
        { path, ownerGeneration, writerGeneration },
        writer,
      );
      journals.push(journal);
      return journal;
    }

    it("migrates a v3 orphan scope already resolved by a later accepted inventory", async () => {
      const first = open();
      const missing = dispatchR2(first);
      first.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 2);
      const orphan = {
        ...retiredItem(bootId),
        operationId: otherId,
        executionGenerationId: otherId,
        operationSeq: 2,
        scopeKey: "orphan-b",
        jobName: jobName(otherId),
      };
      expect(() =>
        next.reconcileInventory(
          inventory(next, [{ ...orphan, state: "running", proof: null }], 1, 2),
        ),
      ).toThrow(/cover its admission witness/u);
      next.reconcileInventory(
        inventory(next, [notAdmittedItem(missing.claim.leaseId!), orphan], 1, 2),
      );
      next.close();
      const old = sqlite();
      const row = old.prepare("SELECT id FROM executor_contradictions").get() as { id: number };
      old
        .prepare("INSERT INTO executor_contradiction_scopes VALUES (?, ?, ?)")
        .run(row.id, orphan.scopeKey, orphan.executionGenerationId);
      old.exec(
        "UPDATE executor_contradictions SET created_at = (SELECT MAX(created_at) + 1000 FROM executor_inventory)",
      );
      downgradeToV3(old);
      old.close();
      const reopened = await takeover();
      expect(reopened.isScopeBlocked("orphan-b")).toBe(false);
      expect((await reopened.getLaunchEvidence(launchId))?.quarantined).toBe(true);
    });

    it("preserves a v3 witnessed contradiction even if the system clock moved backwards", async () => {
      const journal = open();
      instance(journal, replacementExecutorId, 0, 1);
      const live = {
        ...retiredItem(otherId),
        scopeKey: "orphan-b",
        state: "running" as const,
        proof: null,
      };
      journal.reconcileInventory(inventory(journal, [live], 0, 1));
      expect(() =>
        journal.reconcileInventory(inventory(journal, [{ ...live, pid: 5113 }], 0, 1)),
      ).toThrow(/previously witnessed/u);
      journal.close();
      const old = sqlite();
      old.exec(
        "UPDATE executor_inventory SET created_at = (SELECT MAX(created_at) + 1000 FROM executor_contradictions)",
      );
      downgradeToV3(old);
      old.close();
      const reopened = await takeover();
      expect(reopened.isScopeBlocked("orphan-b")).toBe(true);
      const db = sqlite();
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM executor_contradiction_scopes WHERE scope_key = ?",
          )
          .get("orphan-b"),
      ).toEqual({ count: 1 });
      db.close();
    });

    it("releases a v3 orphan attested in a later epoch despite a different witnessed contradiction", async () => {
      const first = open();
      const claim = dispatchR2(first, true);
      first.completeLaunch(launchId);
      first.close();
      const rejected = open();
      instance(rejected, replacementExecutorId, 1, 1);
      const original = {
        ...retiredItem(claim.claim.leaseId!),
        state: "running" as const,
        proof: null,
      };
      rejected.reconcileInventory(inventory(rejected, [original], 1, 1));
      const orphan = {
        ...retiredItem(bootId),
        operationId: otherId,
        executionGenerationId: otherId,
        operationSeq: 2,
        scopeKey: "orphan-b",
        jobName: jobName(otherId),
        pid: 5113,
      };
      expect(() =>
        rejected.reconcileInventory(
          inventory(rejected, [{ ...orphan, state: "running", proof: null }], 1, 2),
        ),
      ).toThrow(/previously witnessed/u);
      rejected.close();
      const accepted = open();
      instance(accepted, ownerGeneration, 1, 2);
      accepted.reconcileInventory({
        ...inventory(accepted, [original, orphan], 1, 2),
        executorInstanceId: ownerGeneration,
      });
      accepted.close();
      const old = sqlite();
      const row = old.prepare("SELECT id FROM executor_contradictions").get() as { id: number };
      old
        .prepare("INSERT INTO executor_contradiction_scopes VALUES (?, ?, ?)")
        .run(row.id, orphan.scopeKey, orphan.executionGenerationId);
      downgradeToV3(old);
      old.close();
      const reopened = await takeover();
      expect(reopened.isScopeBlocked("orphan-b")).toBe(false);
      expect((await reopened.getLaunchEvidence(launchId))?.quarantined).toBe(true);
    });
  });

  it("releases a known independent execution only after its exact accepted retirement", () => {
    const first = open();
    const missing = dispatchR2(first, true);
    first.completeLaunch(launchId);
    const independent = first.prepareControlledLaunch({
      operationId: otherId,
      launch: { ...launch, threadId: "thread-b" },
    });
    first.markLaunchDispatching(otherId, executorId);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 2);
    const row = {
      ...retiredItem(independent.claim.leaseId!),
      operationId: otherId,
      executionGenerationId: otherId,
      operationSeq: 2,
      scopeKey: "thread-b",
      jobName: jobName(otherId),
      pid: 5113,
    };
    expect(() =>
      next.reconcileInventory(inventory(next, [{ ...row, state: "running", proof: null }], 1, 2)),
    ).toThrow(/cover its admission witness/u);
    expect(next.hasUnresolvedScopeEvidence("thread-b")).toBe(true);
    expect(
      next.reconcileInventory(inventory(next, [retiredItem(missing.claim.leaseId!), row], 1, 2))
        .retired,
    ).toEqual([otherId]);
    expect(next.isScopeBlocked("thread-b")).toBe(false);
    expect(next.hasUnresolvedScopeEvidence(launch.threadId)).toBe(true);
    next.close();
    expect(open().isScopeBlocked("thread-b")).toBe(false);
  });

  it("releases a previously confirmed claim with an unknown job without releasing other scopes", () => {
    const first = open();
    const retired = dispatchR2(first);
    first.prepareRetirement(launchId);
    first.markRetirementDispatching(launchId);
    first.completeExecutorRetirement(launchId, {
      ...retirementProof,
      operationSeq: 1,
      leaseId: retired.claim.leaseId!,
      executorInstanceId: executorId,
    });
    const missing = first.prepareControlledLaunch({
      operationId: otherId,
      launch: { ...launch, threadId: "missing-a" },
    });
    first.markLaunchDispatching(otherId, executorId);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 3);
    const exact = { ...retiredItem(retired.claim.leaseId!), pid: null, creationTicks: null };
    const orphan = {
      ...retiredItem(bootId),
      operationId: legacyRootId,
      executionGenerationId: legacyRootId,
      operationSeq: 3,
      scopeKey: "orphan-c",
      jobName: jobName(legacyRootId),
      pid: 5113,
      state: "running" as const,
      proof: null,
    };
    const absent = {
      ...notAdmittedItem(missing.claim.leaseId!),
      operationId: otherId,
      executionGenerationId: otherId,
      operationSeq: 2,
      scopeKey: "missing-a",
      jobName: jobName(otherId),
    };
    expect(() => next.reconcileInventory(inventory(next, [exact, orphan], 1, 3))).toThrow(
      /cover its admission witness/u,
    );
    expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    next.reconcileInventory(inventory(next, [exact, absent, orphan], 1, 3));
    next.confirmExecutorEpochOpened({
      ...next.authority,
      executorInstanceId: replacementExecutorId,
    });
    expect(next.isScopeBlocked(launch.threadId)).toBe(false);
    expect(next.isScopeBlocked("missing-a")).toBe(true);
    expect(next.isScopeBlocked("orphan-c")).toBe(true);
    next.close();
    const reopened = open();
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(false);
    expect(reopened.isScopeBlocked("missing-a")).toBe(true);
    expect(reopened.isScopeBlocked("orphan-c")).toBe(true);
  });

  it("clears an attested orphan's constraint before retiring its same-scope successor", () => {
    const first = open();
    instance(first, replacementExecutorId, 0, 1);
    const orphan = retiredItem(bootId);
    first.reconcileInventory(inventory(first, [orphan], 0, 1));
    first.confirmExecutorEpochOpened({
      ...first.authority,
      executorInstanceId: replacementExecutorId,
    });
    const successor = first.prepareControlledLaunch({ operationId: otherId, launch });
    first.markLaunchDispatching(otherId, replacementExecutorId);
    first.recordExecutionIdentity({
      operationId: otherId,
      executorInstanceId: replacementExecutorId,
      leaseId: successor.claim.leaseId!,
      pid: 8999,
      creationTicks: "111111",
      jobName: jobName(otherId),
    });
    first.completeLaunch(otherId);
    const missing = first.prepareControlledLaunch({
      operationId: legacyRootId,
      launch: { ...launch, threadId: "missing-a" },
    });
    first.markLaunchDispatching(legacyRootId, replacementExecutorId);
    first.close();
    const next = open();
    instance(next, executorId, 1, 3);
    const exact = {
      ...retiredItem(successor.claim.leaseId!),
      operationId: otherId,
      executionGenerationId: otherId,
      operationSeq: 2,
      pid: 8999,
      creationTicks: "111111",
      jobName: jobName(otherId),
    };
    const absent = {
      ...notAdmittedItem(missing.claim.leaseId!),
      operationId: legacyRootId,
      executionGenerationId: legacyRootId,
      operationSeq: 3,
      scopeKey: "missing-a",
      jobName: jobName(legacyRootId),
    };
    const snapshot = (items: ExecutorInventoryEvidence["items"]) => ({
      ...inventory(next, items, 1, 3),
      executorInstanceId: executorId,
    });
    expect(() => next.reconcileInventory(snapshot([orphan, exact]))).toThrow(
      /cover its admission witness/u,
    );
    expect(next.reconcileInventory(snapshot([orphan, exact, absent])).retired).toEqual([otherId]);
    next.confirmExecutorEpochOpened({ ...next.authority, executorInstanceId: executorId });
    expect(next.isScopeBlocked(launch.threadId)).toBe(false);
    expect(next.isScopeBlocked("missing-a")).toBe(true);
    next.close();
    const reopened = open();
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(false);
    expect(reopened.isScopeBlocked("missing-a")).toBe(true);
  });

  it.each([
    "invalid-generation",
    "unknown-generation",
    "unrelated-scope",
    "claim-without-process-match",
    "empty-scope",
    "missing-source",
    "invalid-source-pid",
    "store-mismatch",
    "non-admission-source",
    "legacy-malformed",
    "legacy-missing-source",
    "legacy-missing-rollback-source",
    "global-contradiction",
  ] as const)("rejects malformed %s rejected constraints during backup and takeover", (variant) => {
    const first = open();
    dispatchR2(first);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 2);
    const orphan = {
      ...retiredItem(bootId),
      operationId: otherId,
      executionGenerationId: otherId,
      operationSeq: 2,
      scopeKey: "orphan-b",
      jobName: jobName(otherId),
      pid: 5113,
      state: "running" as const,
      proof: null,
    };
    expect(() => next.reconcileInventory(inventory(next, [orphan], 1, 2))).toThrow(
      /cover its admission witness/u,
    );
    next.close();
    const db = sqlite();
    if (variant === "invalid-generation")
      db.prepare("UPDATE executor_rejected_constraints SET execution_generation_id = ?").run(
        "not-a-uuid",
      );
    if (variant === "unknown-generation")
      db.prepare("UPDATE executor_rejected_constraints SET execution_generation_id = ?").run(
        legacyRootId,
      );
    if (variant === "unrelated-scope")
      db.prepare("UPDATE executor_rejected_constraints SET scope_key = ?").run("healthy");
    if (variant === "claim-without-process-match")
      db.prepare("UPDATE executor_rejected_constraints SET scope_key = ?").run(launch.threadId);
    if (variant === "empty-scope")
      db.prepare("UPDATE executor_rejected_constraints SET scope_key = ?").run("");
    if (variant === "global-contradiction")
      db.prepare("UPDATE executor_contradictions SET global = 1").run();
    if (
      [
        "missing-source",
        "invalid-source-pid",
        "store-mismatch",
        "non-admission-source",
        "legacy-malformed",
        "legacy-missing-source",
        "legacy-missing-rollback-source",
      ].includes(variant)
    ) {
      const row = db.prepare("SELECT id, evidence FROM executor_contradictions").get() as {
        id: number;
        evidence: string;
      };
      const evidence = JSON.parse(row.evidence) as {
        executorStoreId: string;
        items: { pid: number | null; state: string }[];
      };
      if (variant === "invalid-source-pid" || variant === "legacy-malformed")
        evidence.items[0]!.pid = 0;
      if (variant === "store-mismatch") evidence.executorStoreId = legacyRootId;
      if (variant === "non-admission-source") evidence.items[0]!.state = "not-admitted";
      if (variant === "legacy-missing-rollback-source")
        db.prepare("UPDATE executor_contradictions SET reason = ? WHERE id = ?").run(
          "Executor high-water rolled back",
          row.id,
        );
      db.prepare("UPDATE executor_contradictions SET evidence = ? WHERE id = ?").run(
        variant === "missing-source" ||
          variant === "legacy-missing-source" ||
          variant === "legacy-missing-rollback-source"
          ? "{}"
          : JSON.stringify(evidence),
        row.id,
      );
    }
    if (
      variant === "legacy-malformed" ||
      variant === "legacy-missing-source" ||
      variant === "legacy-missing-rollback-source"
    )
      downgradeToV3(db);
    db.close();
    expect(() => finalizeExecutionCustodySnapshot(path)).toThrow(
      /execution custody contradiction evidence/u,
    );
    expect(() => open()).toThrow(/execution custody contradiction evidence/u);
  });

  it.each([2, 3, 4] as const)(
    "accepts valid v%s custody backups and migrates them on takeover",
    (version) => {
      const first = open();
      dispatchR2(first);
      first.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 2);
      const orphan = {
        ...retiredItem(bootId),
        operationId: otherId,
        executionGenerationId: otherId,
        operationSeq: 2,
        scopeKey: "orphan-b",
        jobName: jobName(otherId),
        pid: 5113,
        state: "running" as const,
        proof: null,
      };
      expect(() => next.reconcileInventory(inventory(next, [orphan], 1, 2))).toThrow(
        /cover its admission witness/u,
      );
      next.close();
      if (version <= 4) {
        const db = sqlite();
        if (version === 4) downgradeToV4(db);
        else if (version === 3) downgradeToV3(db);
        else downgradeToV2(db);
        db.close();
      }
      expect(() => finalizeExecutionCustodySnapshot(path)).not.toThrow();
      const reopened = open();
      expect(reopened.isScopeBlocked("orphan-b")).toBe(version >= 3);
    },
  );

  it.each(["starting", "running", "exited", "retiring", "unresolved", "retired"] as const)(
    "quarantines an independent %s row in a rejected snapshot, but not an exact unclaimed refusal",
    (state) => {
      const first = open();
      const refused = dispatchR2(first);
      first.prepareRetirement(launchId);
      first.markRetirementDispatching(launchId);
      first.recordExecutorNotAdmitted(launchId, {
        executorInstanceId: executorId,
        operationSeq: 1,
        leaseId: refused.claim.leaseId!,
        launchEffectsFenced: true,
      });
      first.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 3);
      const wrong = {
        ...retiredItem(refused.claim.leaseId!),
        state: "running" as const,
        proof: null,
      };
      const orphan = {
        ...retiredItem(bootId),
        operationId: otherId,
        executionGenerationId: otherId,
        operationSeq: 2,
        scopeKey: "orphan-b",
        state,
        proof: state === "retired" ? retirementProof : null,
        jobName: jobName(otherId),
        pid: 5113,
      };
      const unclaimedRefusal = {
        ...notAdmittedItem(legacyAuthorityId),
        operationId: legacyRootId,
        executionGenerationId: legacyRootId,
        operationSeq: 3,
        scopeKey: "refused-c",
        jobName: jobName(legacyRootId),
      };
      expect(() =>
        next.reconcileInventory(inventory(next, [wrong, orphan, unclaimedRefusal], 1, 3)),
      ).toThrow(/rejected launch/u);
      expect(next.isScopeBlocked("orphan-b")).toBe(true);
      expect(next.isScopeBlocked("refused-c")).toBe(false);
      expect(next.getClaim(otherId)).toBeUndefined();
      next.close();
      const reopened = open();
      expect(reopened.isScopeBlocked("orphan-b")).toBe(true);
      expect(reopened.isScopeBlocked("refused-c")).toBe(false);
    },
  );

  it.each([
    ["before-inventory-commit", false],
    ["after-inventory-commit", true],
  ] as const)(
    "commits the rejected snapshot and orphan scope atomically at %s",
    (point, blocked) => {
      const first = open();
      const refused = dispatchR2(first);
      first.prepareRetirement(launchId);
      first.markRetirementDispatching(launchId);
      first.recordExecutorNotAdmitted(launchId, {
        executorInstanceId: executorId,
        operationSeq: 1,
        leaseId: refused.claim.leaseId!,
        launchEffectsFenced: true,
      });
      first.close();
      const next = open({
        fault: (current) => {
          if (current === point) throw new Error("fault");
        },
      });
      instance(next, replacementExecutorId, 1, 2);
      const wrong = {
        ...retiredItem(refused.claim.leaseId!),
        state: "running" as const,
        proof: null,
      };
      const orphan = {
        ...retiredItem(bootId),
        operationId: otherId,
        executionGenerationId: otherId,
        operationSeq: 2,
        scopeKey: "orphan-b",
        state: "running" as const,
        proof: null,
        jobName: jobName(otherId),
        pid: 5113,
      };
      expect(() => next.reconcileInventory(inventory(next, [wrong, orphan], 1, 2))).toThrow(
        "fault",
      );
      next.close();
      const reopened = open();
      expect(reopened.isScopeBlocked("orphan-b")).toBe(blocked);
      expect(reopened.isScopeBlocked(launch.threadId)).toBe(blocked);
    },
  );

  it.each([
    ["before-executor-instance-commit", false],
    ["after-executor-instance-commit", true],
  ] as const)("commits a ready rollback atomically at %s", (point, blocked) => {
    const first = open();
    const entry = dispatchR2(first);
    first.prepareRetirement(launchId);
    first.markRetirementDispatching(launchId);
    first.recordExecutorNotAdmitted(launchId, {
      executorInstanceId: executorId,
      operationSeq: 1,
      leaseId: entry.claim.leaseId!,
      launchEffectsFenced: true,
    });
    first.close();
    const next = open({
      fault: (actual) => {
        if (actual === point) throw new Error("fault");
      },
    });
    expect(() => instance(next, replacementExecutorId, 1, 0)).toThrow("fault");
    next.close();
    expect(open().isScopeBlocked(launch.threadId)).toBe(blocked);
  });

  it.each([
    ["132741234567890123", true],
    ["132741234567890124", false],
    [null, true],
  ])("quarantines related process identities with creation ticks %s", (ticks, blocked) => {
    const first = open();
    const a = dispatchR2(first, true);
    first.completeLaunch(launchId);
    first.prepareRetirement(launchId);
    first.markRetirementDispatching(launchId);
    first.completeExecutorRetirement(launchId, {
      ...retirementProof,
      operationSeq: 1,
      leaseId: a.claim.leaseId!,
      executorInstanceId: executorId,
    });
    const b = first.prepareControlledLaunch({
      operationId: otherId,
      launch: { ...launch, threadId: "other" },
    });
    first.markLaunchDispatching(otherId, executorId);
    first.prepareRetirement(otherId);
    first.markRetirementDispatching(otherId);
    first.recordExecutorNotAdmitted(otherId, {
      operationSeq: 2,
      leaseId: b.claim.leaseId!,
      executorInstanceId: executorId,
      launchEffectsFenced: true,
    });
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 2);
    const old = retiredItem(a.claim.leaseId!);
    const conflicting = {
      ...old,
      leaseId: b.claim.leaseId!,
      operationId: otherId,
      executionGenerationId: otherId,
      operationSeq: 2,
      scopeKey: "other",
      jobName: jobName(otherId),
      state: "running" as const,
      creationTicks: ticks,
      proof: null,
    };
    expect(() => next.reconcileInventory(inventory(next, [old, conflicting], 1, 2))).toThrow(
      /rejected launch/u,
    );
    expect(next.isScopeBlocked("other")).toBe(true);
    expect(next.isScopeBlocked(launch.threadId)).toBe(blocked);
    next.close();
    expect(open().isScopeBlocked(launch.threadId)).toBe(blocked);
  });

  it("attests a retired orphan despite an unclaimed same-scope refusal", () => {
    const first = open();
    instance(first, replacementExecutorId, 0, 0);
    const orphan = retiredItem(executorId);
    const refusal = {
      ...notAdmittedItem(bootId),
      operationId: otherId,
      executionGenerationId: otherId,
      operationSeq: 2,
      jobName: jobName(otherId),
    };
    first.reconcileInventory(inventory(first, [orphan, refusal], 0, 2));
    expect(first.isScopeBlocked(launch.threadId)).toBe(false);
    first.confirmExecutorEpochOpened({
      ...first.authority,
      executorInstanceId: replacementExecutorId,
    });
    const successor = first.prepareControlledLaunch({ operationId: legacyRootId, launch });
    first.markLaunchDispatching(legacyRootId, replacementExecutorId);
    const row = {
      ...retiredItem(successor.claim.leaseId!),
      operationId: legacyRootId,
      executionGenerationId: legacyRootId,
      operationSeq: 3,
      jobName: jobName(legacyRootId),
      pid: 4890,
      creationTicks: "133999",
    };
    first.close();
    const next = open();
    instance(next, executorId, 1, 3);
    expect(
      next.reconcileInventory({
        ...inventory(next, [orphan, refusal, row], 1, 3),
        executorInstanceId: executorId,
      }).retired,
    ).toEqual([legacyRootId]);
    expect(next.getClaim(otherId)).toBeUndefined();
  });

  function dispatchRepeatedScope(journal: ExecutionCustodyJournal, withCurrentIdentity = true) {
    const first = dispatchR2(journal, true);
    journal.completeLaunch(launchId);
    journal.prepareRetirement(launchId);
    journal.markRetirementDispatching(launchId);
    journal.completeExecutorRetirement(launchId, {
      ...retirementProof,
      executorInstanceId: executorId,
      operationSeq: 1,
      leaseId: first.claim.leaseId!,
    });
    const second = journal.prepareControlledLaunch({ operationId: otherId, launch });
    journal.markLaunchDispatching(otherId, executorId);
    if (withCurrentIdentity)
      journal.recordExecutionIdentity({
        operationId: otherId,
        executorInstanceId: executorId,
        leaseId: second.claim.leaseId!,
        pid: 4321,
        creationTicks: "132741234567890124",
        jobName: jobName(otherId),
      });
    const old = retiredItem(first.claim.leaseId!);
    const current = {
      ...retiredItem(second.claim.leaseId!),
      executionGenerationId: otherId,
      operationId: otherId,
      operationSeq: 2,
      creationTicks: "132741234567890124",
      jobName: jobName(otherId),
    };
    return { old, current };
  }

  function dispatchDifferentScopes(journal: ExecutionCustodyJournal) {
    const first = dispatchR2(journal, true);
    const second = journal.prepareControlledLaunch({
      operationId: otherId,
      launch: { ...launch, threadId: "thread-b" },
    });
    journal.markLaunchDispatching(otherId, executorId);
    journal.recordExecutionIdentity({
      operationId: otherId,
      executorInstanceId: executorId,
      leaseId: second.claim.leaseId!,
      pid: 4321,
      creationTicks: "132741234567890124",
      jobName: jobName(otherId),
    });
    const secondItem: ExecutorInventoryEvidence["items"][number] = {
      ...retiredItem(second.claim.leaseId!),
      executionGenerationId: otherId,
      operationId: otherId,
      operationSeq: 2,
      scopeKey: "thread-b",
      creationTicks: "132741234567890124",
      jobName: jobName(otherId),
    };
    return { first: retiredItem(first.claim.leaseId!), second: secondItem };
  }

  it("initializes the previous empty v0 shape, enforces durability, and advances an append-only epoch", () => {
    new Database(path, resolveBetterSqliteNativeBindingOptions()).close();
    const first = open();
    const db = (first as unknown as { db: Database.Database }).db;
    expect(db.pragma("user_version", { simple: true })).toBe(6);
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
    future.pragma("user_version = 7");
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
    expect(journal.getOperation(launchId)?.operationSeq).toBeNull();
    expect(journal.prepareControlledLaunch({ operationId: launchId, launch }).canDispatch).toBe(
      true,
    );
    fault = "after-launch-dispatch-commit";
    expect(() => journal.markLaunchDispatching(launchId)).toThrow("fault");
    expect(journal.getOperation(launchId)?.operationSeq).toBe(1);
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

  it("migrates an actual v1 schema transactionally without guessing old dispatch epochs", () => {
    const db = sqlite();
    createV1Schema(db);
    db.prepare("INSERT INTO execution_authority VALUES (1, ?, 1, ?, ?, ?, 1, 1)").run(
      legacyRootId,
      legacyAuthorityId,
      ownerGeneration,
      writerGeneration,
    );
    db.prepare("INSERT INTO execution_epochs VALUES (1, ?, ?, ?, ?, 1)").run(
      legacyRootId,
      legacyAuthorityId,
      ownerGeneration,
      writerGeneration,
    );
    db.prepare(`INSERT INTO execution_claims (execution_generation_id, root_id, scope_kind, scope_key,
      launch_digest, launch_schema_version, state, desired_state, created_at, updated_at)
      VALUES (?, ?, 'controlled-windows-terminal', ?, ?, 1, 'dispatching', 'run', 1, 1)`).run(
      launchId,
      legacyRootId,
      launch.threadId,
      controlledLaunchDigest(launch),
    );
    db.prepare(`INSERT INTO execution_operations (operation_id, execution_generation_id, scope_kind, scope_key,
      kind, request_digest, state, created_at, updated_at)
      VALUES (?, ?, 'controlled-windows-terminal', ?, 'launch', ?, 'dispatching', 1, 1)`).run(
      launchId,
      launchId,
      launch.threadId,
      controlledLaunchDigest(launch),
    );
    db.close();
    expect(() =>
      open({
        fault: (point) => {
          if (point === "before-takeover-commit") throw new Error("fault");
        },
      }),
    ).toThrow("fault");
    const old = sqlite();
    expect(old.pragma("user_version", { simple: true })).toBe(1);
    expect(
      old
        .prepare("SELECT state FROM execution_claims WHERE execution_generation_id = ?")
        .pluck()
        .get(launchId),
    ).toBe("dispatching");
    old.close();
    const journal = open();
    expect(journal.authority).toMatchObject({ rootId: legacyRootId, rootEpoch: 2 });
    expect(journal.getClaim(launchId)).toMatchObject({
      state: "dispatching",
      rootEpoch: null,
      leaseId: null,
    });
    expect(journal.getOperation(launchId)).toMatchObject({ state: "dispatching", rootEpoch: null });
    const legacyClaim = journal.getClaim(launchId);
    const legacyOperation = journal.getOperation(launchId);
    instance(journal, replacementExecutorId, 1);
    expect(journal.reconcileInventory(inventory(journal, [], 1, 0)).unresolved).toEqual([]);
    expect(
      journal.reconcileInventory(inventory(journal, [retiredItem(otherId)])).unresolved,
    ).toEqual([]);
    expect(journal.getClaim(launchId)).toEqual(legacyClaim);
    expect(journal.getOperation(launchId)).toEqual(legacyOperation);
    expect(journal.getClaim(launchId)).toMatchObject({
      leaseId: null,
      pid: null,
      creationTicks: null,
      jobName: null,
    });
    expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
  });

  it("reserves epochs above executor high-water and rejects executor rollback", () => {
    let fault = "";
    const journal = open({
      fault: (point) => {
        if (point === fault) throw new Error("fault");
      },
    });
    instance(journal, executorId, 8);
    fault = "before-epoch-reserve-commit";
    expect(() => journal.reserveEpochAbove(8)).toThrow("fault");
    expect(journal.authority.rootEpoch).toBe(1);
    fault = "after-epoch-reserve-commit";
    expect(() => journal.reserveEpochAbove(8)).toThrow("fault");
    expect(journal.authority.rootEpoch).toBe(9);
    fault = "";
    expect(journal.reserveEpochAbove(2).rootEpoch).toBe(10);
    expect(() => instance(journal, executorId, 7)).toThrow(/rolled back/u);
    instance(journal, executorId, 10);
    journal.close();
    const next = open();
    expect(next.authority.rootEpoch).toBe(11);
    expect(() => instance(next, replacementExecutorId, 9)).toThrow(/rolled back/u);
    instance(next, replacementExecutorId, 10);
  });

  it("persists the store witness and never reuses a committed operation sequence", () => {
    const first = open();
    expect(first.getExecutorWitness()).toBeUndefined();
    const entry = dispatchR2(first);
    expect(first.getOperation(launchId)?.operationSeq).toBe(1);
    instance(first, executorId, 1, 1);
    first.close();
    const next = open();
    expect(next.getExecutorWitness()).toEqual({ executorStoreId, highestAdmittedOperationSeq: 1 });
    instance(next, replacementExecutorId, 1, 1);
    expect(() =>
      next.confirmExecutorEpochOpened({
        ...next.authority,
        executorInstanceId: replacementExecutorId,
      }),
    ).toThrow(/inventory/u);
    next.reconcileInventory(
      inventory(next, [{ ...retiredItem(entry.claim.leaseId!), state: "running", proof: null }]),
    );
    next.confirmExecutorEpochOpened({
      ...next.authority,
      executorInstanceId: replacementExecutorId,
    });
    next.prepareControlledLaunch({
      operationId: otherId,
      launch: { ...launch, threadId: "thread-b" },
    });
    expect(next.markLaunchDispatching(otherId, replacementExecutorId).operation.operationSeq).toBe(
      2,
    );
    expect(() => instance(next, replacementExecutorId, next.authority.rootEpoch, 0)).toThrow(
      /witness/u,
    );
    expect(() =>
      next.recordExecutorInstance({
        rootId: next.authority.rootId,
        executorInstanceId: replacementExecutorId,
        executorStoreId: otherId,
        highestAcceptedEpoch: next.authority.rootEpoch,
        highestAdmittedOperationSeq: 1,
        pid: 1234,
        bootId,
      }),
    ).toThrow(/witness/u);
    expect(next.isScopeBlocked("unrelated")).toBe(true);
  });

  it("advances the executor witness from exact started identity for sequential admissions", () => {
    const journal = open();
    const first = dispatchR2(journal);
    const identity = {
      operationId: launchId,
      executorInstanceId: executorId,
      leaseId: first.claim.leaseId!,
      pid: 4321,
      creationTicks: "132741234567890123",
      jobName: jobName(launchId),
    };
    expect(() =>
      journal.recordExecutionIdentity({ ...identity, executorInstanceId: replacementExecutorId }),
    ).toThrow(/does not match/u);
    expect(() => journal.recordExecutionIdentity({ ...identity, leaseId: otherId })).toThrow(
      /does not match/u,
    );
    expect(() => journal.recordExecutionIdentity({ ...identity, jobName: "wrong-job" })).toThrow(
      /does not match/u,
    );
    expect(() =>
      journal.recordExecutionIdentity({ ...identity, jobName: jobName(launchId) + "-suffix" }),
    ).toThrow(/does not match/u);
    expect(() =>
      journal.recordExecutionIdentity({
        ...identity,
        jobName: `Local\\poracode-execd-${otherId}-${launchId}`,
      }),
    ).toThrow(/does not match/u);
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(0);

    journal.recordExecutionIdentity(identity);
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(1);
    const second = journal.prepareControlledLaunch({
      operationId: otherId,
      launch: { ...launch, threadId: "thread-b" },
    });
    expect(journal.markLaunchDispatching(otherId, executorId).operation.operationSeq).toBe(2);
    journal.recordExecutionIdentity({
      ...identity,
      operationId: otherId,
      leaseId: second.claim.leaseId!,
      jobName: jobName(otherId),
    });
    journal.recordExecutionIdentity(identity);
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(2);

    journal.forgetExecutorInstance(executorId);
    instance(journal, replacementExecutorId, 1, 2);
    expect(() =>
      journal.recordExecutionIdentity({ ...identity, executorInstanceId: replacementExecutorId }),
    ).toThrow(/does not match/u);
    journal.close();
    const next = open();
    expect(next.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(2);
    expect(() => instance(next, executorId, 1, 1)).toThrow(/witness/u);
  });

  it("records POSIX pgid process identity and rejects a mismatched pgid", () => {
    const journal = open();
    const entry = dispatchR2(journal);
    const identity = {
      operationId: launchId,
      executorInstanceId: executorId,
      leaseId: entry.claim.leaseId!,
      pid: 4321,
      creationTicks: "132741234567890123",
      jobName: "pgid:4321",
    };
    expect(() => journal.recordExecutionIdentity({ ...identity, jobName: "pgid:9999" })).toThrow(
      /does not match/u,
    );
    expect(() => journal.recordExecutionIdentity({ ...identity, jobName: "pgid:0" })).toThrow(
      /does not match/u,
    );
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(0);

    journal.recordExecutionIdentity(identity);
    expect(journal.getClaim(launchId)).toMatchObject({
      pid: 4321,
      creationTicks: "132741234567890123",
      jobName: "pgid:4321",
    });
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(1);
    // Windows evidence for the same claim is still rejected once recorded.
    expect(() =>
      journal.recordExecutionIdentity({ ...identity, jobName: jobName(launchId) }),
    ).toThrow(/conflict/u);
  });

  it("accepts POSIX pgid inventory evidence for a retired launch", () => {
    const first = open();
    const entry = dispatchR2(first, false);
    first.recordExecutionIdentity({
      operationId: launchId,
      executorInstanceId: executorId,
      leaseId: entry.claim.leaseId!,
      pid: 4321,
      creationTicks: "132741234567890123",
      jobName: "pgid:4321",
    });
    first.completeLaunch(launchId);
    first.close();

    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    const row = { ...retiredItem(entry.claim.leaseId!), jobName: "pgid:4321" };
    expect(next.reconcileInventory(inventory(next, [row], 1, 1)).retired).toEqual([launchId]);
    expect(next.getClaim(launchId)).toMatchObject({
      state: "retired",
      pid: 4321,
      jobName: "pgid:4321",
    });
    expect(next.isScopeBlocked(launch.threadId)).toBe(false);
  });

  it("accepts the POSIX not-admitted pgid placeholder in inventory evidence", () => {
    const first = open();
    const entry = dispatchR2(first);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    const row = {
      ...notAdmittedItem(entry.claim.leaseId!),
      jobName: `pgid:0:${launchId}`,
    };
    expect(next.reconcileInventory(inventory(next, [row])).noEffect).toEqual([launchId]);
    expect(next.getOperation(launchId)?.state).toBe("rejected");
    expect(next.isScopeBlocked(launch.threadId)).toBe(false);
  });

  it("commits the started identity and witness together", () => {
    let fault = "";
    const journal = open({
      fault: (point) => {
        if (point === fault) throw new Error("fault");
      },
    });
    const entry = dispatchR2(journal);
    const identity = {
      operationId: launchId,
      executorInstanceId: executorId,
      leaseId: entry.claim.leaseId!,
      pid: 4321,
      creationTicks: "132741234567890123",
      jobName: jobName(launchId),
    };
    fault = "before-execution-identity-commit";
    expect(() => journal.recordExecutionIdentity(identity)).toThrow("fault");
    expect(journal.getClaim(launchId)?.pid).toBeNull();
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(0);

    fault = "after-execution-identity-commit";
    expect(() => journal.recordExecutionIdentity(identity)).toThrow("fault");
    expect(journal.getClaim(launchId)?.pid).toBe(4321);
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(1);
  });

  it("advances a stale v2 witness when an already recorded identity is authenticated again", () => {
    const journal = open();
    const entry = dispatchR2(journal);
    const identity = {
      operationId: launchId,
      executorInstanceId: executorId,
      leaseId: entry.claim.leaseId!,
      pid: 4321,
      creationTicks: "132741234567890123",
      jobName: jobName(launchId),
    };
    const db = sqlite();
    db.prepare(`UPDATE execution_claims SET os_pid = ?, os_creation_time = ?, job_name = ?
      WHERE execution_generation_id = ?`).run(
      identity.pid,
      identity.creationTicks,
      identity.jobName,
      launchId,
    );
    db.close();
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(0);
    journal.recordExecutionIdentity(identity);
    journal.close();
    expect(open().getExecutorWitness()?.highestAdmittedOperationSeq).toBe(1);
  });

  it("does not admit past a supervisor-only retirement missing from the executor witness", () => {
    const journal = open();
    dispatchR2(journal);
    journal.prepareRetirement(launchId);
    journal.markRetirementDispatching(launchId);
    expect(() =>
      journal.completeRetirement(launchId, {
        ...retirementProof,
        executorConfirmed: false,
      } as unknown as typeof retirementProof),
    ).toThrow(/proof/u);
    journal.markRetirementAmbiguous(launchId);
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(0);
    journal.completeRetirement(launchId, retirementProof);
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(0);
    expect(journal.hasExactRetirementEvidence(launchId)).toBe(false);
    expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
    journal.prepareControlledLaunch({
      operationId: otherId,
      launch: { ...launch, threadId: "thread-b" },
    });
    expect(() => journal.markLaunchDispatching(otherId, executorId)).toThrow(/witness/u);
    expect(journal.getOperation(otherId)?.operationSeq).toBeNull();
  });

  it("atomically records a fenced launch that was never admitted and permits the next admission after reopening", () => {
    let fault = "";
    const journal = open({
      fault: (point) => {
        if (point === fault) throw new Error("fault");
      },
    });
    const entry = dispatchR2(journal);
    journal.prepareRetirement(launchId);
    journal.markRetirementDispatching(launchId);
    const evidence = {
      executorInstanceId: executorId,
      operationSeq: 1,
      leaseId: entry.claim.leaseId!,
      launchEffectsFenced: true,
    } as const;

    fault = "before-retire-complete-commit";
    expect(() => journal.recordExecutorNotAdmitted(launchId, evidence)).toThrow("fault");
    expect(journal.getOperation(launchId)?.state).toBe("dispatching");
    expect(journal.getOperation(retirementOperationId(launchId))?.state).toBe("dispatching");
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("retiring");
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(0);

    fault = "after-retire-complete-commit";
    expect(() => journal.recordExecutorNotAdmitted(launchId, evidence)).toThrow("fault");
    expect(journal.getOperation(launchId)?.state).toBe("rejected");
    expect(journal.getOperation(retirementOperationId(launchId))?.state).toBe("completed");
    expect(journal.getScopeClaim(launch.threadId)).toBeUndefined();
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(1);
    fault = "";
    expect(journal.recordExecutorNotAdmitted(launchId, evidence).claim.state).toBe("retired");
    expect(() =>
      journal.completeExecutorRetirement(launchId, { ...retirementProof, ...evidence }),
    ).toThrow(/conflicts/u);
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(1);
    journal.close();

    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    next.reconcileInventory(inventory(next, [notAdmittedItem(entry.claim.leaseId!)]));
    next.confirmExecutorEpochOpened({
      ...next.authority,
      executorInstanceId: replacementExecutorId,
    });
    const second = next.prepareControlledLaunch({ operationId: otherId, launch });
    expect(next.markLaunchDispatching(otherId, replacementExecutorId).operation.operationSeq).toBe(
      2,
    );
    next.recordExecutionIdentity({
      operationId: otherId,
      executorInstanceId: replacementExecutorId,
      leaseId: second.claim.leaseId!,
      pid: 4321,
      creationTicks: "132741234567890123",
      jobName: jobName(otherId),
    });
    expect(next.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(2);
  });

  it("persists a contradictory no-admission row without applying an independent retirement", () => {
    const first = open();
    const refused = dispatchR2(first);
    first.prepareRetirement(launchId);
    first.markRetirementDispatching(launchId);
    first.recordExecutorNotAdmitted(launchId, {
      executorInstanceId: executorId,
      operationSeq: 1,
      leaseId: refused.claim.leaseId!,
      launchEffectsFenced: true,
    });
    const second = first.prepareControlledLaunch({
      operationId: otherId,
      launch: { ...launch, threadId: "thread-b" },
    });
    first.markLaunchDispatching(otherId, executorId);
    first.recordExecutionIdentity({
      operationId: otherId,
      executorInstanceId: executorId,
      leaseId: second.claim.leaseId!,
      pid: 4321,
      creationTicks: "132741234567890123",
      jobName: jobName(otherId),
    });
    first.completeLaunch(otherId);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 2);
    const contradiction = {
      ...retiredItem(refused.claim.leaseId!),
      state: "running" as const,
      proof: null,
    };
    const independent = {
      ...retiredItem(second.claim.leaseId!),
      operationId: otherId,
      executionGenerationId: otherId,
      operationSeq: 2,
      scopeKey: "thread-b",
      jobName: jobName(otherId),
    };
    expect(() =>
      next.reconcileInventory(inventory(next, [contradiction, independent], 1, 2)),
    ).toThrow(/rejected launch/u);
    expect(next.getClaim(otherId)?.state).toBe("reconciling");
    expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    expect(next.isScopeBlocked("unrelated")).toBe(false);
    next.close();
    const reopened = open();
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(true);
    expect(reopened.isScopeBlocked("unrelated")).toBe(false);
    expect(reopened.getClaim(otherId)?.state).toBe("reconciling");
    const db = sqlite();
    const row = db.prepare("SELECT reason, evidence FROM executor_contradictions").get() as {
      reason: string;
      evidence: string;
    };
    expect(row.reason).toMatch(/rejected launch/u);
    expect(JSON.parse(row.evidence).items).toContainEqual(contradiction);
    db.close();
  });

  it("migrates v2 without inventing exact evidence for an old rejected executor launch", () => {
    const first = open();
    const entry = dispatchR2(first);
    first.prepareRetirement(launchId);
    first.markRetirementDispatching(launchId);
    first.recordExecutorNotAdmitted(launchId, {
      executorInstanceId: executorId,
      operationSeq: 1,
      leaseId: entry.claim.leaseId!,
      launchEffectsFenced: true,
    });
    first.close();
    const old = sqlite();
    old.prepare("UPDATE execution_operations SET outcome = NULL").run();
    downgradeToV2(old);
    old.close();
    const next = open();
    expect(next.getOperation(launchId)?.state).toBe("rejected");
    expect(next.hasExactRetirementEvidence(launchId)).toBe(false);
    expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    expect(next.isScopeBlocked("unrelated")).toBe(false);
    const db = sqlite();
    expect(db.pragma("user_version", { simple: true })).toBe(6);
    db.close();
  });

  it("revalidates v2 pre-dispatch rejections only after a fresh authenticated inventory", () => {
    const first = open();
    instance(first, executorId, 0);
    first.prepareControlledLaunch({ operationId: launchId, launch });
    first.rejectLaunchBeforeEffect(launchId);
    first.close();
    const old = sqlite();
    downgradeToV2(old);
    old.close();
    const next = open();
    expect(next.hasExactRetirementEvidence(launchId)).toBe(false);
    expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    instance(next, replacementExecutorId, 0, 0);
    const clean = inventory(next, [], 0, 0);
    expect(() => next.reconcileInventory({ ...clean, authorityInstanceId: otherId })).toThrow(
      /authority/u,
    );
    expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    next.reconcileInventory(clean);
    expect(next.hasExactRetirementEvidence(launchId)).toBe(true);
    expect(next.isScopeBlocked(launch.threadId)).toBe(false);
    next.close();
    const reopened = open();
    expect(reopened.hasExactRetirementEvidence(launchId)).toBe(true);
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(false);
  });

  it("does not persist malformed or unauthenticated inventory as a contradiction", () => {
    const journal = open();
    const entry = dispatchR2(journal);
    journal.prepareRetirement(launchId);
    journal.markRetirementDispatching(launchId);
    journal.recordExecutorNotAdmitted(launchId, {
      executorInstanceId: executorId,
      operationSeq: 1,
      leaseId: entry.claim.leaseId!,
      launchEffectsFenced: true,
    });
    const evidence = {
      ...inventory(journal, [retiredItem(entry.claim.leaseId!)], 0, 1),
      executorInstanceId: executorId,
    };
    expect(() => journal.reconcileInventory({ ...evidence, authorityInstanceId: otherId })).toThrow(
      /authority/u,
    );
    expect(() => journal.reconcileInventory({ ...evidence, executorStoreId: otherId })).toThrow(
      /witness/u,
    );
    expect(() =>
      journal.reconcileInventory({
        ...evidence,
        items: [{ ...evidence.items[0]!, operationSeq: 0 }],
      }),
    ).toThrow(/invalid/iu);
    expect(journal.isScopeBlocked(launch.threadId)).toBe(false);
    expect(journal.hasExactRetirementEvidence(launchId)).toBe(true);
    const db = sqlite();
    expect(db.prepare("SELECT COUNT(*) AS count FROM executor_contradictions").get()).toEqual({
      count: 0,
    });
    db.close();
  });

  it("persists an authenticated store-witness rollback as a global block", () => {
    const first = open();
    dispatchR2(first, true);
    first.completeLaunch(launchId);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    expect(() => next.reconcileInventory(inventory(next, [], 1, 0))).toThrow(/rolled back/u);
    expect(next.getClaim(launchId)?.state).toBe("reconciling");
    expect(next.isScopeBlocked("unrelated")).toBe(true);
    expect(next.isScopeRecoveryBlocked("unrelated")).toBe(false);
    expect(next.isScopeRecoveryBlocked(launch.threadId)).toBe(true);
    next.close();
    const reopened = open();
    expect(reopened.isScopeBlocked("unrelated")).toBe(true);
    expect(reopened.isScopeRecoveryBlocked("unrelated")).toBe(false);
    expect(reopened.isScopeRecoveryBlocked(launch.threadId)).toBe(true);
    expect(reopened.getClaim(launchId)?.state).toBe("reconciling");
  });

  it("keeps an unclaimed scoped quarantine visible even under a global contradiction", () => {
    const journal = open();
    instance(journal, replacementExecutorId, 0);
    const changes: (readonly string[] | null)[] = [];
    journal.onCommitted((scopes) => changes.push(scopes));
    const orphan = { ...retiredItem(otherId), state: "unresolved" as const, proof: null };
    journal.reconcileInventory(inventory(journal, [orphan], 0));
    expect(changes).toEqual([[launch.threadId]]);
    journal.recordExecutorBarrierIdentityContradiction(replacementExecutorId, {
      ...journal.authority,
      executorStoreId,
      highestAcceptedEpoch: 0,
      highestAdmittedOperationSeq: 1,
    });
    expect(changes).toEqual([[launch.threadId], null]);
    expect(journal.isGloballyBlocked()).toBe(true);
    expect(journal.getScopeClaim(launch.threadId)).toBeUndefined();
    expect(journal.isScopeRecoveryBlocked(launch.threadId)).toBe(true);
    expect(journal.isScopeBlocked("unrelated")).toBe(true);
    expect(journal.isScopeRecoveryBlocked("unrelated")).toBe(false);
  });

  it("keeps immutable identity contradictions scoped after a later clean inventory", () => {
    const first = open();
    const entry = dispatchR2(first, true);
    first.completeLaunch(launchId);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    const valid = retiredItem(entry.claim.leaseId!);
    expect(() =>
      next.reconcileInventory(inventory(next, [{ ...valid, leaseId: otherId }])),
    ).toThrow(/immutable launch identity/u);
    expect(next.isScopeBlocked("unrelated")).toBe(false);
    expect(() => next.reconcileInventory(inventory(next, [valid]))).toThrow(
      /previously witnessed/u,
    );
    expect(next.getClaim(launchId)?.state).toBe("reconciling");
    next.close();
    const reopened = open();
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(true);
    expect(reopened.isScopeBlocked("unrelated")).toBe(false);
  });

  it("refuses a later executor outcome for a scope already contradicted by inventory", () => {
    const journal = open();
    const entry = dispatchR2(journal);
    const conflicting = {
      ...retiredItem(entry.claim.leaseId!),
      leaseId: otherId,
      state: "running" as const,
      proof: null,
    };
    expect(() =>
      journal.reconcileInventory({
        ...inventory(journal, [conflicting], 1, 1),
        executorInstanceId: executorId,
      }),
    ).toThrow(/immutable launch identity/u);
    journal.prepareRetirement(launchId);
    journal.markRetirementDispatching(launchId);
    expect(() =>
      journal.recordExecutorNotAdmitted(launchId, {
        executorInstanceId: executorId,
        operationSeq: 1,
        leaseId: entry.claim.leaseId!,
        launchEffectsFenced: true,
      }),
    ).toThrow(/quarantined/u);
    expect(journal.getClaim(launchId)?.state).toBe("retiring");
    expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
  });

  it("atomically completes an admitted executor retirement and advances its witness", () => {
    let fault = "";
    const journal = open({
      fault: (point) => {
        if (point === fault) throw new Error("fault");
      },
    });
    const entry = dispatchR2(journal);
    journal.prepareRetirement(launchId);
    journal.markRetirementDispatching(launchId);
    const proof = {
      ...retirementProof,
      executorInstanceId: executorId,
      operationSeq: 1,
      leaseId: entry.claim.leaseId!,
    };

    fault = "before-retire-complete-commit";
    expect(() => journal.completeExecutorRetirement(launchId, proof)).toThrow("fault");
    expect(journal.getOperation(launchId)?.state).toBe("dispatching");
    expect(journal.getOperation(retirementOperationId(launchId))?.state).toBe("dispatching");
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("retiring");
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(0);

    fault = "after-retire-complete-commit";
    expect(() => journal.completeExecutorRetirement(launchId, proof)).toThrow("fault");
    expect(journal.getOperation(launchId)?.state).toBe("completed");
    expect(journal.getOperation(retirementOperationId(launchId))?.state).toBe("completed");
    expect(journal.getScopeClaim(launch.threadId)).toBeUndefined();
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(1);
    fault = "";
    expect(journal.completeExecutorRetirement(launchId, proof).claim.state).toBe("retired");
    expect(() => journal.recordExecutorNotAdmitted(launchId, proof)).toThrow(/conflicts/u);
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(1);
    journal.close();

    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    next.reconcileInventory(inventory(next, [retiredItem(entry.claim.leaseId!)]));
    next.confirmExecutorEpochOpened({
      ...next.authority,
      executorInstanceId: replacementExecutorId,
    });
    next.prepareControlledLaunch({ operationId: otherId, launch });
    expect(next.markLaunchDispatching(otherId, replacementExecutorId).operation.operationSeq).toBe(
      2,
    );
    expect(() => instance(next, replacementExecutorId, next.authority.rootEpoch, 0)).toThrow(
      /witness/u,
    );
    expect(next.isScopeBlocked("unrelated")).toBe(true);
  });

  it.each(["not-admitted", "retired"] as const)(
    "keeps %s evidence ambiguous when the executor identity or proof does not match",
    (outcome) => {
      const journal = open();
      const entry = dispatchR2(journal);
      journal.prepareRetirement(launchId);
      journal.markRetirementDispatching(launchId);
      journal.markRetirementAmbiguous(launchId);
      const proof = {
        ...retirementProof,
        executorInstanceId: executorId,
        operationSeq: 1,
        leaseId: entry.claim.leaseId!,
      };
      const record = (evidence: typeof proof) =>
        outcome === "not-admitted"
          ? journal.recordExecutorNotAdmitted(launchId, evidence)
          : journal.completeExecutorRetirement(launchId, evidence);
      for (const evidence of [
        { ...proof, executorInstanceId: replacementExecutorId },
        { ...proof, operationSeq: 2 },
        { ...proof, leaseId: otherId },
        { ...proof, launchEffectsFenced: false as true },
        ...(outcome === "retired"
          ? [
              { ...proof, executorConfirmed: false as true },
              { ...proof, kernelEmpty: false as true },
              { ...proof, resourcesJoined: false as true },
            ]
          : []),
      ]) {
        expect(() => record(evidence)).toThrow(/does not match|fenced|proof/u);
        expect(journal.getOperation(launchId)?.state).toBe("dispatching");
        expect(journal.getOperation(retirementOperationId(launchId))?.state).toBe("ambiguous");
        expect(journal.getScopeClaim(launch.threadId)?.state).toBe("reconciling");
        expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(0);
      }
      journal.prepareControlledLaunch({
        operationId: otherId,
        launch: { ...launch, threadId: "thread-b" },
      });
      expect(() => journal.markLaunchDispatching(otherId, executorId)).toThrow(/witness/u);
      journal.forgetExecutorInstance(executorId);
      expect(() => record(proof)).toThrow(/does not match/u);
    },
  );

  it("rejects no-admission evidence that conflicts with a recorded started identity", () => {
    const journal = open();
    const entry = dispatchR2(journal, true);
    journal.prepareRetirement(launchId);
    journal.markRetirementDispatching(launchId);
    expect(() =>
      journal.recordExecutorNotAdmitted(launchId, {
        executorInstanceId: executorId,
        operationSeq: 1,
        leaseId: entry.claim.leaseId!,
        launchEffectsFenced: true,
      }),
    ).toThrow(/conflicts/u);
    expect(journal.getScopeClaim(launch.threadId)?.state).toBe("retiring");
    expect(journal.getExecutorWitness()?.highestAdmittedOperationSeq).toBe(1);
  });

  it.each(["dispatching", "running", "ambiguous"] as const)(
    "still blocks an uncovered %s launch when a later dispatch is retired",
    (state) => {
      const journal = open();
      const first = dispatchR2(journal, state === "running");
      if (state === "running") journal.completeLaunch(launchId);
      if (state === "ambiguous") journal.markLaunchAmbiguous(launchId);
      journal.recordExecutionIdentity({
        operationId: launchId,
        executorInstanceId: executorId,
        leaseId: first.claim.leaseId!,
        pid: 4321,
        creationTicks: "132741234567890123",
        jobName: jobName(launchId),
      });
      const second = journal.prepareControlledLaunch({
        operationId: otherId,
        launch: { ...launch, threadId: "thread-b" },
      });
      journal.markLaunchDispatching(otherId, executorId);
      journal.prepareRetirement(otherId);
      journal.markRetirementDispatching(otherId);
      journal.recordExecutorNotAdmitted(otherId, {
        executorInstanceId: executorId,
        operationSeq: 2,
        leaseId: second.claim.leaseId!,
        launchEffectsFenced: true,
      });
      const db = sqlite();
      db.prepare("UPDATE executor_instances SET highest_admitted_operation_seq = 0").run();
      db.close();
      journal.prepareControlledLaunch({
        operationId: bootId,
        launch: { ...launch, threadId: "thread-c" },
      });
      expect(() => journal.markLaunchDispatching(bootId, executorId)).toThrow(/witness/u);
      expect(journal.getOperation(bootId)?.operationSeq).toBeNull();
      expect(journal.getClaim(launchId)?.state).toBe(state === "ambiguous" ? "reconciling" : state);
      expect(journal.getClaim(otherId)?.state).toBe("retired");
      journal.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 0);
      expect(() =>
        next.confirmExecutorEpochOpened({
          ...next.authority,
          executorInstanceId: replacementExecutorId,
        }),
      ).toThrow(/witness/u);
      instance(next, replacementExecutorId, 1, 1);
    },
  );

  it("does not count a rejected operation as an uncovered executor dispatch", () => {
    const journal = open();
    dispatchR2(journal);
    const db = sqlite();
    db.prepare("UPDATE execution_operations SET state = 'rejected' WHERE operation_id = ?").run(
      launchId,
    );
    db.close();
    journal.prepareControlledLaunch({
      operationId: otherId,
      launch: { ...launch, threadId: "thread-b" },
    });
    expect(journal.markLaunchDispatching(otherId, executorId).operation.operationSeq).toBe(2);
    expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
  });

  it("reconciles covered work while a later uncovered dispatch keeps admission closed", () => {
    const first = open();
    const firstEntry = dispatchR2(first, true);
    const second = first.prepareControlledLaunch({
      operationId: otherId,
      launch: { ...launch, threadId: "thread-b" },
    });
    expect(first.markLaunchDispatching(otherId, executorId).operation.operationSeq).toBe(2);
    first.close();

    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    const firstItem = retiredItem(firstEntry.claim.leaseId!);
    expect(next.reconcileInventory(inventory(next, [firstItem], 1, 1))).toEqual({
      noEffect: [],
      retired: [launchId],
      unresolved: [otherId],
      unclaimed: [],
    });
    expect(next.isScopeBlocked(launch.threadId)).toBe(false);
    expect(next.isScopeBlocked("thread-b")).toBe(true);
    expect(() =>
      next.confirmExecutorEpochOpened({
        ...next.authority,
        executorInstanceId: replacementExecutorId,
      }),
    ).toThrow(/witness/u);
    next.prepareControlledLaunch({
      operationId: bootId,
      launch: { ...launch, threadId: "thread-c" },
    });
    expect(() => next.markLaunchDispatching(bootId, replacementExecutorId)).toThrow(/accepted/u);
    expect(next.getOperation(bootId)?.operationSeq).toBeNull();
    expect(() => next.reconcileInventory(inventory(next, [firstItem], 1, 2))).toThrow(
      /inventory.*witness/u,
    );
    expect(() =>
      next.confirmExecutorEpochOpened({
        ...next.authority,
        executorInstanceId: replacementExecutorId,
      }),
    ).toThrow(/witness/u);

    const secondItem = {
      ...retiredItem(second.claim.leaseId!),
      executionGenerationId: otherId,
      operationId: otherId,
      operationSeq: 2,
      scopeKey: "thread-b",
      pid: 4322,
      jobName: jobName(otherId),
    };
    expect(
      next.reconcileInventory(inventory(next, [firstItem, secondItem], 1, 2)).unresolved,
    ).toEqual([otherId]);
    expect(next.isScopeBlocked("thread-b")).toBe(true);
    next.confirmExecutorEpochOpened({
      ...next.authority,
      executorInstanceId: replacementExecutorId,
    });
    expect(next.markLaunchDispatching(bootId, replacementExecutorId).operation.operationSeq).toBe(
      3,
    );
  });

  it.each([false, true])(
    "independently retires different scopes that reused a PID (reversed=%s)",
    (reversed) => {
      const first = open();
      const items = dispatchDifferentScopes(first);
      first.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 2);
      const rows = reversed ? [items.second, items.first] : [items.first, items.second];
      expect(next.reconcileInventory(inventory(next, rows, 1, 2))).toEqual({
        noEffect: [],
        retired: [launchId, otherId],
        unresolved: [],
        unclaimed: [],
      });
      expect(next.isScopeBlocked(launch.threadId)).toBe(false);
      expect(next.isScopeBlocked("thread-b")).toBe(false);
      next.close();
      const reopened = open();
      expect(reopened.getClaim(launchId)?.state).toBe("retired");
      expect(reopened.getClaim(otherId)?.state).toBe("retired");
      expect(reopened.isScopeBlocked(launch.threadId)).toBe(false);
      expect(reopened.isScopeBlocked("thread-b")).toBe(false);
    },
  );

  it.each([
    "same-process",
    "first-item-missing-ticks",
    "second-item-missing-ticks",
    "first-claim-missing-ticks",
    "second-claim-missing-ticks",
  ])("keeps both scopes blocked for a PID collision with %s", (variant) => {
    const first = open();
    const items = dispatchDifferentScopes(first);
    first.close();
    const db = sqlite();
    if (variant === "same-process") {
      items.second.creationTicks = items.first.creationTicks!;
      db.prepare(
        "UPDATE execution_claims SET os_creation_time = ? WHERE execution_generation_id = ?",
      ).run(items.first.creationTicks, otherId);
    }
    if (variant === "first-item-missing-ticks") items.first.creationTicks = null;
    if (variant === "second-item-missing-ticks") items.second.creationTicks = null;
    if (variant === "first-claim-missing-ticks" || variant === "second-claim-missing-ticks")
      db.prepare(
        "UPDATE execution_claims SET os_creation_time = NULL WHERE execution_generation_id = ?",
      ).run(variant === "first-claim-missing-ticks" ? launchId : otherId);
    db.close();

    const next = open();
    instance(next, replacementExecutorId, 1, 2);
    expect(next.reconcileInventory(inventory(next, [items.first, items.second], 1, 2))).toEqual({
      noEffect: [],
      retired: [],
      unresolved: [launchId, otherId],
      unclaimed: [],
    });
    expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    expect(next.isScopeBlocked("thread-b")).toBe(true);
    next.close();

    // Reconstruct quarantines from an older snapshot that did not persist them.
    const old = sqlite();
    old.prepare("DELETE FROM executor_quarantined_scopes").run();
    old.close();
    const reopened = open();
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(true);
    expect(reopened.isScopeBlocked("thread-b")).toBe(true);
  });

  it("refuses a forward witness until inventory covers every earlier sequence", () => {
    const first = open();
    const firstEntry = dispatchR2(first, true);
    const second = first.prepareControlledLaunch({
      operationId: otherId,
      launch: { ...launch, threadId: "thread-b" },
    });
    first.markLaunchDispatching(otherId, executorId);
    first.close();

    const next = open();
    instance(next, replacementExecutorId, 1, 2);
    expect(() =>
      next.confirmExecutorEpochOpened({
        ...next.authority,
        executorInstanceId: replacementExecutorId,
      }),
    ).toThrow(/inventory/u);
    const firstItem = retiredItem(firstEntry.claim.leaseId!);
    const secondItem = {
      ...retiredItem(second.claim.leaseId!),
      executionGenerationId: otherId,
      operationId: otherId,
      operationSeq: 2,
      scopeKey: "thread-b",
      pid: 4322,
      jobName: jobName(otherId),
    };
    expect(() => next.reconcileInventory(inventory(next, [secondItem], 1, 2))).toThrow(
      /inventory.*witness/u,
    );
    expect(() => next.reconcileInventory(inventory(next, [firstItem], 1, 1))).toThrow(/witness/u);
    expect(() =>
      next.confirmExecutorEpochOpened({
        ...next.authority,
        executorInstanceId: replacementExecutorId,
      }),
    ).toThrow(/inventory/u);
    expect(next.isScopeBlocked("thread-c")).toBe(true);
    expect(
      next.reconcileInventory(inventory(next, [firstItem, secondItem], 1, 2)).unresolved,
    ).toEqual([launchId, otherId]);
    next.confirmExecutorEpochOpened({
      ...next.authority,
      executorInstanceId: replacementExecutorId,
    });
    expect(() =>
      next.prepareControlledLaunch({
        operationId: bootId,
        launch: { ...launch, threadId: "thread-c" },
      }),
    ).toThrow(/quarantined/u);
  });

  it("does not require the executor witness to cover legacy non-executor launches", () => {
    const journal = open();
    journal.prepareControlledLaunch({ operationId: launchId, launch });
    expect(journal.markLaunchDispatching(launchId).operation.operationSeq).toBe(1);
    instance(journal, executorId, 0, 0);
    journal.confirmExecutorEpochOpened({ ...journal.authority, executorInstanceId: executorId });
    journal.prepareControlledLaunch({
      operationId: otherId,
      launch: { ...launch, threadId: "thread-b" },
    });
    expect(journal.markLaunchDispatching(otherId, executorId).operation.operationSeq).toBe(2);
  });

  it.each(["dispatching", "acknowledged", "running", "retiring", "reconciling", "unresolved"])(
    "does not classify a legacy non-executor launch in %s state",
    (state) => {
      const journal = open();
      journal.prepareControlledLaunch({ operationId: launchId, launch });
      journal.markLaunchDispatching(launchId);
      if (state === "acknowledged") journal.acknowledgeLaunch(launchId);
      if (state === "running" || state === "retiring") journal.completeLaunch(launchId);
      if (state === "retiring") {
        journal.prepareRetirement(launchId);
        journal.markRetirementDispatching(launchId);
      }
      if (state === "reconciling") journal.markLaunchAmbiguous(launchId);
      if (state === "unresolved") {
        const db = sqlite();
        db.prepare(
          "UPDATE execution_claims SET state = 'unresolved' WHERE execution_generation_id = ?",
        ).run(launchId);
        db.close();
      }
      const beforeClaim = journal.getClaim(launchId);
      const beforeLaunch = journal.getOperation(launchId);
      const beforeRetirement = journal.getOperation(retirementOperationId(launchId));
      expect(beforeClaim?.executorInstanceId).toBeNull();
      instance(journal, replacementExecutorId, 0);
      expect(journal.reconcileInventory(inventory(journal, [], 0, 0))).toEqual({
        noEffect: [],
        retired: [],
        unresolved: [],
        unclaimed: [],
      });
      expect(journal.getClaim(launchId)).toEqual(beforeClaim);
      expect(journal.getOperation(launchId)).toEqual(beforeLaunch);
      expect(journal.getOperation(retirementOperationId(launchId))).toEqual(beforeRetirement);
    },
  );

  it.each([false, true])(
    "covers a latest non-executor sequence with earlier executor row=%s",
    (hasEarlierRow) => {
      const journal = open();
      let earlier: ExecutorInventoryEvidence["items"] = [];
      if (hasEarlierRow) {
        const entry = dispatchR2(journal, true);
        journal.completeLaunch(launchId);
        earlier = [retiredItem(entry.claim.leaseId!)];
      }
      const legacyId = hasEarlierRow ? otherId : launchId;
      const legacyLaunch = { ...launch, threadId: hasEarlierRow ? "thread-b" : launch.threadId };
      const legacy = journal.prepareControlledLaunch({
        operationId: legacyId,
        launch: legacyLaunch,
      });
      const witness = hasEarlierRow ? 2 : 1;
      expect(journal.markLaunchDispatching(legacyId).operation.operationSeq).toBe(witness);
      journal.completeLaunch(legacyId);
      const beforeClaim = journal.getClaim(legacyId);
      const beforeOperation = journal.getOperation(legacyId);
      const instanceId = hasEarlierRow ? executorId : replacementExecutorId;
      const highest = hasEarlierRow ? 1 : 0;
      instance(journal, instanceId, highest, witness);
      const evidence = {
        ...inventory(journal, earlier, highest, witness),
        executorInstanceId: instanceId,
      };
      expect(journal.reconcileInventory(evidence)).toEqual({
        noEffect: [],
        retired: hasEarlierRow ? [launchId] : [],
        unresolved: [],
        unclaimed: [],
      });
      expect(journal.getClaim(legacyId)).toEqual(beforeClaim);
      expect(journal.getOperation(legacyId)).toEqual(beforeOperation);
      const conflicting = {
        ...retiredItem(legacy.claim.leaseId!),
        executionGenerationId: legacyId,
        operationId: legacyId,
        operationSeq: witness,
        scopeKey: legacyLaunch.threadId,
        jobName: jobName(legacyId),
      };
      expect(() =>
        journal.reconcileInventory({ ...evidence, items: [...earlier, conflicting] }),
      ).toThrow(/non-executor launch/u);
      expect(journal.getClaim(legacyId)).toEqual(beforeClaim);
      expect(journal.getOperation(legacyId)).toEqual(beforeOperation);
    },
  );

  it.each([false, true])(
    "covers a latest proven non-admission with earlier executor row=%s across reopen",
    (hasEarlierRow) => {
      const first = open();
      const firstEntry = dispatchR2(first, hasEarlierRow);
      let earlier: ExecutorInventoryEvidence["items"] = [];
      let rejected = firstEntry;
      const rejectedId = hasEarlierRow ? otherId : launchId;
      const witness = hasEarlierRow ? 2 : 1;
      if (hasEarlierRow) {
        first.completeLaunch(launchId);
        earlier = [retiredItem(firstEntry.claim.leaseId!)];
        rejected = first.prepareControlledLaunch({
          operationId: otherId,
          launch: { ...launch, threadId: "thread-b" },
        });
        first.markLaunchDispatching(otherId, executorId);
      }
      first.prepareRetirement(rejectedId);
      first.markRetirementDispatching(rejectedId);
      first.recordExecutorNotAdmitted(rejectedId, {
        executorInstanceId: executorId,
        operationSeq: witness,
        leaseId: rejected.claim.leaseId!,
        launchEffectsFenced: true,
      });
      const refusedRow = {
        ...notAdmittedItem(rejected.claim.leaseId!),
        executionGenerationId: rejectedId,
        operationId: rejectedId,
        operationSeq: witness,
        scopeKey: hasEarlierRow ? "thread-b" : launch.threadId,
        jobName: jobName(rejectedId),
      };
      earlier = [...earlier, refusedRow];
      first.close();

      const next = open();
      instance(next, replacementExecutorId, 1, witness);
      const evidence = inventory(next, earlier, 1, witness);
      expect(next.reconcileInventory(evidence)).toEqual({
        noEffect: [],
        retired: hasEarlierRow ? [launchId] : [],
        unresolved: [],
        unclaimed: [],
      });
      expect(next.getOperation(rejectedId)?.state).toBe("rejected");
      next.close();

      const reopened = open();
      instance(reopened, ownerGeneration, 1, witness);
      const reopenedEvidence = {
        ...inventory(reopened, earlier, 1, witness),
        executorInstanceId: ownerGeneration,
      };
      expect(reopened.reconcileInventory(reopenedEvidence)).toEqual({
        noEffect: [],
        retired: [],
        unresolved: [],
        unclaimed: [],
      });
      const conflicting = {
        ...retiredItem(rejected.claim.leaseId!),
        executionGenerationId: rejectedId,
        operationId: rejectedId,
        operationSeq: witness,
        scopeKey: hasEarlierRow ? "thread-b" : launch.threadId,
        jobName: jobName(rejectedId),
      };
      expect(() =>
        reopened.reconcileInventory({
          ...reopenedEvidence,
          items: [...earlier.filter((item) => item.operationSeq !== witness), conflicting],
        }),
      ).toThrow(/previously witnessed|rejected launch/u);
      const db = sqlite();
      db.prepare(
        "UPDATE executor_inventory SET evidence = json_remove(evidence, '$.provenRejectedOperationSeqs')",
      ).run();
      db.close();
      expect(() => reopened.reconcileInventory(reopenedEvidence)).toThrow(/previously witnessed/u);
    },
  );

  it("requires the exact epoch-opened acknowledgement even when ready reports the same epoch", () => {
    const journal = open();
    instance(journal, executorId, 1);
    journal.prepareControlledLaunch({ operationId: launchId, launch });
    expect(() => journal.markLaunchDispatching(launchId, executorId)).toThrow(/accepted/u);
    expect(() =>
      journal.confirmExecutorEpochOpened({
        ...journal.authority,
        authorityInstanceId: otherId,
        executorInstanceId: executorId,
      }),
    ).toThrow(/authority/u);
    journal.confirmExecutorEpochOpened({ ...journal.authority, executorInstanceId: executorId });
    expect(journal.markLaunchDispatching(launchId, executorId).operation.operationSeq).toBe(1);
    journal.forgetExecutorInstance(executorId);
    instance(journal, replacementExecutorId, 1, 0);
    expect(() =>
      journal.confirmExecutorEpochOpened({
        ...journal.authority,
        executorInstanceId: replacementExecutorId,
      }),
    ).toThrow(/witness/u);
  });

  it("never releases an absent dispatch from an impossible nonzero inventory witness", () => {
    const first = open();
    const entry = dispatchR2(first);
    expect(entry.claim.executionGenerationId).toBe(launchId);
    expect(first.getOperation(launchId)?.rootEpoch).toBe(1);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    const evidence = inventory(next);
    expect(() => next.reconcileInventory({ ...evidence, authorityInstanceId: otherId })).toThrow(
      /authority/u,
    );
    expect(() => next.reconcileInventory({ ...evidence, executorStoreId: otherId })).toThrow(
      /witness/u,
    );
    expect(() => next.reconcileInventory({ ...evidence, highestAcceptedEpoch: 3 })).toThrow(
      /authority/u,
    );
    expect(() => next.reconcileInventory(evidence)).toThrow(/inventory.*witness/u);
    expect(next.getOperation(launchId)?.state).toBe("dispatching");
    expect(next.getClaim(launchId)?.state).toBe("dispatching");
    expect(next.prepareControlledLaunch({ operationId: launchId, launch }).canDispatch).toBe(false);
    expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    expect(() => next.prepareControlledLaunch({ operationId: otherId, launch })).toThrow(
      /claimed/u,
    );
  });

  it("accepts only an explicitly proven non-admission gap and preserves the proof across snapshots", () => {
    const first = open();
    const entry = dispatchR2(first);
    first.prepareRetirement(launchId);
    first.markRetirementDispatching(launchId);
    first.recordExecutorNotAdmitted(launchId, {
      executorInstanceId: executorId,
      operationSeq: 1,
      leaseId: entry.claim.leaseId!,
      launchEffectsFenced: true,
    });
    const second = first.prepareControlledLaunch({ operationId: otherId, launch });
    first.markLaunchDispatching(otherId, executorId);
    first.recordExecutionIdentity({
      operationId: otherId,
      executorInstanceId: executorId,
      leaseId: second.claim.leaseId!,
      pid: 4321,
      creationTicks: "132741234567890123",
      jobName: jobName(otherId),
    });
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 2);
    const item = {
      ...retiredItem(second.claim.leaseId!),
      operationId: otherId,
      executionGenerationId: otherId,
      operationSeq: 2,
      jobName: jobName(otherId),
    };
    const refused = notAdmittedItem(entry.claim.leaseId!);
    const evidence = inventory(next, [refused, item], 1, 2);
    expect(next.reconcileInventory(evidence).retired).toEqual([otherId]);
    expect(next.reconcileInventory(evidence).retired).toEqual([]);
    expect(next.isScopeBlocked(launch.threadId)).toBe(false);
    next.close();
    const reopened = open();
    instance(reopened, ownerGeneration, 1, 2);
    const reopenedEvidence = {
      ...inventory(reopened, [refused, item], 1, 2),
      executorInstanceId: ownerGeneration,
    };
    expect(reopened.reconcileInventory(reopenedEvidence).retired).toEqual([]);

    // Coverage comes from the row, not a legacy rejected-gap marker.
    const db = sqlite();
    db.prepare(
      "UPDATE executor_inventory SET evidence = json_remove(evidence, '$.provenRejectedOperationSeqs')",
    ).run();
    db.close();
    expect(reopened.reconcileInventory(reopenedEvidence).unresolved).toEqual([]);
  });

  it("rejects an unproven gap even when the last admitted sequence has a row", () => {
    const first = open();
    dispatchR2(first);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 2);
    const item = {
      ...retiredItem(otherId),
      operationId: otherId,
      executionGenerationId: otherId,
      operationSeq: 2,
      scopeKey: "thread-b",
      jobName: jobName(otherId),
    };
    expect(() => next.reconcileInventory(inventory(next, [item], 1, 2))).toThrow(
      /inventory.*witness/u,
    );
    expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    expect(next.getOperation(launchId)?.state).toBe("dispatching");
  });

  it("keeps a legacy non-executor sequence blocked when inventory contradicts it", () => {
    const first = open();
    first.prepareControlledLaunch({ operationId: launchId, launch });
    expect(first.markLaunchDispatching(launchId).operation.operationSeq).toBe(1);
    first.completeLaunch(launchId);
    instance(first, executorId, 0);
    first.confirmExecutorEpochOpened({ ...first.authority, executorInstanceId: executorId });
    const second = first.prepareControlledLaunch({
      operationId: otherId,
      launch: { ...launch, threadId: "thread-b" },
    });
    expect(first.markLaunchDispatching(otherId, executorId).operation.operationSeq).toBe(2);
    first.recordExecutionIdentity({
      operationId: otherId,
      executorInstanceId: executorId,
      leaseId: second.claim.leaseId!,
      pid: 4321,
      creationTicks: "132741234567890123",
      jobName: jobName(otherId),
    });
    first.close();

    const next = open();
    instance(next, replacementExecutorId, 1, 2);
    const item = {
      ...retiredItem(second.claim.leaseId!),
      executionGenerationId: otherId,
      operationId: otherId,
      operationSeq: 2,
      scopeKey: "thread-b",
      jobName: jobName(otherId),
    };
    const conflicting = {
      ...item,
      executionGenerationId: bootId,
      operationId: bootId,
      operationSeq: 1,
      leaseId: bootId,
      scopeKey: "thread-c",
      jobName: jobName(bootId),
    };
    expect(() => next.reconcileInventory(inventory(next, [conflicting, item], 1, 2))).toThrow(
      /non-executor launch/u,
    );
    const legacy = next.getClaim(launchId);
    expect(legacy?.state).toBe("reconciling");
    expect(() => next.reconcileInventory(inventory(next, [item], 1, 2))).toThrow(
      /previously witnessed/u,
    );
    expect(next.getClaim(launchId)).toEqual(legacy);
    expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    expect(next.isScopeBlocked("thread-b")).toBe(true);
  });

  it.each(["generation", "operation", "sequence", "lease", "job"])(
    "rejects duplicate %s identities before applying any retirement proof",
    (field) => {
      const first = open();
      const entry = dispatchR2(first);
      first.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 2);
      const item = retiredItem(entry.claim.leaseId!);
      const duplicate = {
        ...item,
        executionGenerationId: otherId,
        operationId: otherId,
        operationSeq: 2,
        leaseId: otherId,
        scopeKey: "thread-b",
        jobName: jobName(otherId),
      };
      if (field === "generation") duplicate.executionGenerationId = item.executionGenerationId;
      if (field === "operation") duplicate.operationId = item.operationId;
      if (field === "sequence") duplicate.operationSeq = item.operationSeq;
      if (field === "lease") duplicate.leaseId = item.leaseId;
      if (field === "job") duplicate.jobName = item.jobName!;
      expect(() => next.reconcileInventory(inventory(next, [item, duplicate], 1, 2))).toThrow(
        /duplicate identities/u,
      );
      expect(next.getClaim(launchId)?.state).toBe("dispatching");
      expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    },
  );

  it.each([
    "missing",
    "generation",
    "operation",
    "sequence",
    "scope",
    "lease",
    "pid",
    "ticks",
    "job",
  ])(
    "rejects a changed previously witnessed unrelated row (%s) before releasing a claim",
    (field) => {
      const first = open();
      const entry = dispatchR2(first);
      first.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 2);
      const item = retiredItem(entry.claim.leaseId!);
      const unrelated = {
        ...item,
        executionGenerationId: otherId,
        operationId: otherId,
        operationSeq: 2,
        leaseId: otherId,
        scopeKey: "thread-b",
        jobName: jobName(otherId),
        state: "running" as const,
        proof: null,
      };
      next.reconcileInventory(
        inventory(next, [{ ...item, state: "running", proof: null }, unrelated], 1, 2),
      );
      const changed = { ...unrelated };
      if (field === "generation") changed.executionGenerationId = bootId;
      if (field === "operation") changed.operationId = bootId;
      if (field === "sequence") changed.operationSeq = 3;
      if (field === "scope") changed.scopeKey = "thread-c";
      if (field === "lease") changed.leaseId = bootId;
      if (field === "pid") changed.pid = 4322;
      if (field === "ticks") changed.creationTicks = "132741234567890124";
      if (field === "job") changed.jobName = jobName(bootId);
      const items = field === "missing" ? [item] : [item, changed];
      expect(() =>
        next.reconcileInventory(inventory(next, items, 1, field === "sequence" ? 3 : 2)),
      ).toThrow(/previously witnessed/u);
      expect(next.getClaim(launchId)?.state).toBe("reconciling");
      expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    },
  );

  it("rejects a previously retired pre-start row acquiring a process identity", () => {
    const journal = open();
    instance(journal, replacementExecutorId, 0);
    const item = { ...retiredItem(otherId), pid: null, creationTicks: null };
    journal.reconcileInventory(inventory(journal, [item], 0));
    expect(journal.isScopeBlocked(launch.threadId)).toBe(false);
    expect(() => journal.reconcileInventory(inventory(journal, [retiredItem(otherId)], 0))).toThrow(
      /previously witnessed/u,
    );
    expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
    const db = sqlite();
    expect(db.prepare("SELECT COUNT(*) AS count FROM executor_inventory").get()).toEqual({
      count: 1,
    });
    db.close();
  });

  it("does not infer absence from an uncovered epoch or after a matching observation", () => {
    const first = open();
    const entry = dispatchR2(first);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    expect(() => next.reconcileInventory(inventory(next, [], 0))).toThrow(/rolled back/u);
    expect(() => next.reconcileInventory(inventory(next, [], 1, 0))).toThrow(/witness/u);
    const item = { ...retiredItem(entry.claim.leaseId!), state: "running" as const, proof: null };
    expect(next.reconcileInventory(inventory(next, [item])).unresolved).toEqual([launchId]);
    expect(() => next.reconcileInventory(inventory(next))).toThrow(/previously witnessed/u);
    expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    expect(() => next.prepareControlledLaunch({ operationId: otherId, launch })).toThrow(
      /claimed/u,
    );
  });

  it.each(["os_creation_time", "job_name"])(
    "does not infer no effect from an absent inventory after recording %s",
    (column) => {
      const first = open();
      dispatchR2(first);
      first.close();
      const db = sqlite();
      db.prepare(`UPDATE execution_claims SET ${column} = ? WHERE execution_generation_id = ?`).run(
        column === "job_name" ? jobName(launchId) : "132741234567890123",
        launchId,
      );
      db.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 1);
      expect(() => next.reconcileInventory(inventory(next))).toThrow(/inventory.*witness/u);
      expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    },
  );

  it("releases a matching retirement proof and persists the exact inventory", () => {
    const first = open();
    const entry = dispatchR2(first, true);
    first.completeLaunch(launchId);
    first.prepareRetirement(launchId);
    first.markRetirementDispatching(launchId);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    const evidence = inventory(next, [retiredItem(entry.claim.leaseId!)]);
    expect(next.reconcileInventory(evidence)).toEqual({
      noEffect: [],
      retired: [launchId],
      unresolved: [],
      unclaimed: [],
    });
    expect(next.getOperation(launchId)?.state).toBe("completed");
    expect(next.getOperation(retirementOperationId(launchId))?.state).toBe("completed");
    expect(next.isScopeBlocked(launch.threadId)).toBe(false);
    const db = sqlite();
    const row = db.prepare("SELECT evidence FROM executor_inventory").get() as { evidence: string };
    expect(JSON.parse(row.evidence)).toMatchObject(evidence);
    expect(db.prepare("SELECT COUNT(*) AS count FROM executor_instance_events").get()).toEqual({
      count: 3,
    });
    db.close();
  });

  it.each([false, true])(
    "ignores proven historical retirement when a later generation reuses its scope and PID (absent=%s)",
    (absent) => {
      const first = open();
      const { old, current } = dispatchRepeatedScope(first, !absent);
      first.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 2);
      const evidence = inventory(next, absent ? [old] : [old, current], 1, 2);
      let actual: ReturnType<ExecutionCustodyJournal["reconcileInventory"]> | undefined;
      let failure: string | null = null;
      try {
        actual = next.reconcileInventory(evidence);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      expect(failure).toBe(
        absent ? "Executor inventory does not cover its admission witness" : null,
      );
      expect(actual?.retired ?? []).toEqual(absent ? [] : [otherId]);
      expect(actual?.unresolved ?? []).toEqual([]);
      expect(next.isScopeBlocked(launch.threadId)).toBe(absent);
    },
  );

  it.each(["different", "same", "old-missing", "current-missing"])(
    "checks a historical process identity before releasing a later scope (%s)",
    (variant) => {
      const first = open();
      const earlier = dispatchR2(first);
      first.completeLaunch(launchId);
      first.prepareRetirement(launchId);
      first.markRetirementDispatching(launchId);
      first.completeExecutorRetirement(launchId, {
        ...retirementProof,
        executorInstanceId: executorId,
        operationSeq: 1,
        leaseId: earlier.claim.leaseId!,
      });
      const later = first.prepareControlledLaunch({
        operationId: otherId,
        launch: { ...launch, threadId: "thread-b" },
      });
      first.markLaunchDispatching(otherId, executorId);
      first.close();

      const next = open();
      instance(next, replacementExecutorId, 1, 2);
      const old = retiredItem(earlier.claim.leaseId!);
      const current: ExecutorInventoryEvidence["items"][number] = {
        ...retiredItem(later.claim.leaseId!),
        executionGenerationId: otherId,
        operationId: otherId,
        operationSeq: 2,
        scopeKey: "thread-b",
        creationTicks: variant === "same" ? old.creationTicks : "132741234567890124",
        jobName: jobName(otherId),
      };
      if (variant === "old-missing") old.creationTicks = null;
      if (variant === "current-missing") current.creationTicks = null;
      const independent = variant === "different";
      expect(next.reconcileInventory(inventory(next, [old, current], 1, 2))).toEqual({
        noEffect: [],
        retired: independent ? [otherId] : [],
        unresolved: independent ? [] : [otherId],
        unclaimed: [],
      });
      expect(next.isScopeBlocked("thread-b")).toBe(!independent);
    },
  );

  it.each(["running", "unresolved", "unclaimed"])(
    "blocks a later generation on %s same-scope evidence",
    (variant) => {
      const first = open();
      const { old, current } = dispatchRepeatedScope(first);
      first.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 2);
      const conflicting =
        variant === "unclaimed"
          ? {
              ...old,
              executionGenerationId: bootId,
              operationId: bootId,
              leaseId: bootId,
              operationSeq: 3,
              jobName: jobName(bootId),
            }
          : { ...old, state: variant as "running" | "unresolved", proof: null };
      const witness = variant === "unclaimed" ? 3 : 2;
      const evidence = inventory(
        next,
        variant === "unclaimed" ? [old, current, conflicting] : [conflicting, current],
        1,
        witness,
      );
      let result: ReturnType<ExecutionCustodyJournal["reconcileInventory"]> | undefined;
      let failure: string | undefined;
      try {
        result = next.reconcileInventory(evidence);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      expect(failure).toBe(
        variant === "unclaimed" ? undefined : "Executor inventory contradicts a retired launch",
      );
      expect(result?.unresolved ?? []).toEqual(variant === "unclaimed" ? [otherId] : []);
      expect(() => next.reconcileInventory(inventory(next, [current], 1, witness))).toThrow(
        variant === "unclaimed" ? /previously witnessed/u : /inventory.*witness/u,
      );
      expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    },
  );

  it("retires an exact pre-start executor record without inventing a PID or creation time", () => {
    const first = open();
    const entry = dispatchR2(first);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    const item = { ...retiredItem(entry.claim.leaseId!), pid: null, creationTicks: null };
    expect(next.reconcileInventory(inventory(next, [item])).retired).toEqual([launchId]);
    expect(next.getClaim(launchId)).toMatchObject({
      state: "retired",
      pid: null,
      creationTicks: null,
      jobName: item.jobName,
    });
    expect(next.getOperation(launchId)?.state).toBe("completed");
    next.close();
    expect(open().getClaim(launchId)).toMatchObject({
      state: "retired",
      pid: null,
      creationTicks: null,
      jobName: item.jobName,
    });
  });

  it("retires a pre-start record after a matching pre-start observation", () => {
    const first = open();
    const entry = dispatchR2(first);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    const item = { ...retiredItem(entry.claim.leaseId!), pid: null, creationTicks: null };
    expect(
      next.reconcileInventory(inventory(next, [{ ...item, state: "starting", proof: null }]))
        .unresolved,
    ).toEqual([launchId]);
    expect(next.reconcileInventory(inventory(next, [item])).retired).toEqual([launchId]);
    expect(next.getClaim(launchId)).toMatchObject({
      state: "retired",
      pid: null,
      creationTicks: null,
      jobName: item.jobName,
    });
  });

  it("rejects pre-start retirement after observing a process identity", () => {
    const first = open();
    const entry = dispatchR2(first);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    const full = retiredItem(entry.claim.leaseId!);
    expect(
      next.reconcileInventory(inventory(next, [{ ...full, state: "running", proof: null }]))
        .unresolved,
    ).toEqual([launchId]);
    const item = { ...full, pid: null, creationTicks: null };
    expect(() => next.reconcileInventory(inventory(next, [item]))).toThrow(/previously witnessed/u);
    expect(next.getClaim(launchId)?.state).toBe("reconciling");
    expect(next.isScopeBlocked(launch.threadId)).toBe(true);
  });

  it.each([
    "generation",
    "operation",
    "sequence",
    "scope",
    "lease",
    "partial-pid",
    "partial-ticks",
    "missing-job",
    "unbound-job",
    "missing-proof",
    "host-identity",
  ])("rejects pre-start retirement with %s", (variant) => {
    const first = open();
    const entry = dispatchR2(first, variant === "host-identity");
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    const full = retiredItem(entry.claim.leaseId!);
    const item = {
      ...full,
      pid: null,
      creationTicks: null,
    } as ExecutorInventoryEvidence["items"][number];
    if (variant === "generation") item.executionGenerationId = otherId;
    if (variant === "operation") item.operationId = otherId;
    if (variant === "sequence") item.operationSeq = 2;
    if (variant === "scope") item.scopeKey = "another";
    if (variant === "lease") item.leaseId = otherId;
    if (variant === "partial-pid") item.pid = 4321;
    if (variant === "partial-ticks") item.creationTicks = "132741234567890123";
    if (variant === "missing-job") item.jobName = null;
    if (variant === "unbound-job") item.jobName = "Local\\unrelated";
    if (variant === "missing-proof") item.proof = null;
    const evidence = inventory(next, [item], 1, variant === "sequence" ? 2 : 1);
    let actual: ReturnType<ExecutionCustodyJournal["reconcileInventory"]> | undefined;
    let failure: string | null = null;
    try {
      actual = next.reconcileInventory(evidence);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    const immutable = [
      "generation",
      "operation",
      "sequence",
      "scope",
      "lease",
      "unbound-job",
    ].includes(variant);
    expect(failure).toBe(
      immutable ? "Executor inventory contradicts immutable launch identity" : null,
    );
    expect(actual?.unresolved ?? []).toEqual(immutable ? [] : [launchId]);
    expect(next.getClaim(launchId)?.state).toBe(immutable ? "dispatching" : "reconciling");
    expect(next.isScopeBlocked(launch.threadId)).toBe(true);
  });

  it.each(["dispatching", "acknowledged", "ambiguous"])(
    "adopts the executor identity and completes a %s launch after retirement",
    (state) => {
      const first = open();
      const entry = dispatchR2(first);
      if (state === "acknowledged") first.acknowledgeLaunch(launchId);
      if (state === "ambiguous") first.markLaunchAmbiguous(launchId);
      expect(first.getClaim(launchId)).toMatchObject({
        pid: null,
        creationTicks: null,
        jobName: null,
      });
      first.close();

      const next = open();
      instance(next, replacementExecutorId, 1, 1);
      expect(next.reconcileInventory(inventory(next, [retiredItem(entry.claim.leaseId!)]))).toEqual(
        {
          noEffect: [],
          retired: [launchId],
          unresolved: [],
          unclaimed: [],
        },
      );
      expect(next.getClaim(launchId)).toMatchObject({
        state: "retired",
        pid: 4321,
        creationTicks: "132741234567890123",
        jobName: jobName(launchId),
      });
      expect(next.getOperation(launchId)?.state).toBe("completed");
      expect(next.prepareControlledLaunch({ operationId: launchId, launch }).canDispatch).toBe(
        false,
      );
      expect(next.isScopeBlocked(launch.threadId)).toBe(false);
      next.close();

      const reopened = open();
      expect(reopened.getClaim(launchId)).toMatchObject({
        state: "retired",
        pid: 4321,
        creationTicks: "132741234567890123",
        jobName: jobName(launchId),
      });
      expect(reopened.getOperation(launchId)?.state).toBe("completed");
      expect(reopened.prepareControlledLaunch({ operationId: otherId, launch }).canDispatch).toBe(
        true,
      );
    },
  );

  it.each(["os_pid", "os_creation_time", "job_name"])(
    "fills a missing %s without replacing the other recorded identity fields",
    (column) => {
      const first = open();
      const entry = dispatchR2(first, true);
      first.close();
      const db = sqlite();
      db.prepare(
        `UPDATE execution_claims SET ${column} = NULL WHERE execution_generation_id = ?`,
      ).run(launchId);
      db.close();

      const next = open();
      instance(next, replacementExecutorId, 1, 1);
      expect(
        next.reconcileInventory(inventory(next, [retiredItem(entry.claim.leaseId!)])).retired,
      ).toEqual([launchId]);
      expect(next.getClaim(launchId)).toMatchObject({
        state: "retired",
        pid: 4321,
        creationTicks: "132741234567890123",
        jobName: jobName(launchId),
      });
      expect(next.getOperation(launchId)?.state).toBe("completed");
    },
  );

  it.each([
    { missing: "os_creation_time", conflict: "pid" },
    { missing: "os_pid", conflict: "ticks" },
    { missing: "os_pid", conflict: "job" },
  ])("does not fill $missing when the recorded $conflict conflicts", ({ missing, conflict }) => {
    const first = open();
    const entry = dispatchR2(first, true);
    first.close();
    const db = sqlite();
    db.prepare(
      `UPDATE execution_claims SET ${missing} = NULL WHERE execution_generation_id = ?`,
    ).run(launchId);
    db.close();

    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    const before = next.getClaim(launchId)!;
    const item = retiredItem(entry.claim.leaseId!);
    if (conflict === "pid") item.pid = 4322;
    if (conflict === "ticks") item.creationTicks = "132741234567890124";
    if (conflict === "job") item.jobName = `Local\\different-${launchId}`;
    expect(() => next.reconcileInventory(inventory(next, [item]))).toThrow(
      /immutable launch identity/u,
    );
    expect(next.getClaim(launchId)).toMatchObject({
      state: before.state,
      pid: before.pid,
      creationTicks: before.creationTicks,
      jobName: before.jobName,
    });
    expect(next.isScopeBlocked(launch.threadId)).toBe(true);
  });

  it.each(["pid", "ticks", "job"])(
    "keeps a claim blocked when prior inventory recorded conflicting %s",
    (field) => {
      const first = open();
      const entry = dispatchR2(first);
      first.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 1);
      const item = retiredItem(entry.claim.leaseId!);
      const prior = { ...item, state: "running" as const, proof: null };
      if (field === "pid") prior.pid = 4322;
      if (field === "ticks") prior.creationTicks = "132741234567890124";
      if (field === "job") prior.jobName = `Local\\different-${launchId}`;
      let firstResult: ReturnType<ExecutionCustodyJournal["reconcileInventory"]> | undefined;
      let firstFailure: string | undefined;
      try {
        firstResult = next.reconcileInventory(inventory(next, [prior]));
      } catch (error) {
        firstFailure = error instanceof Error ? error.message : String(error);
      }
      expect(firstFailure).toBe(
        field === "job" ? "Executor inventory contradicts immutable launch identity" : undefined,
      );
      expect(firstResult?.unresolved ?? []).toEqual(field === "job" ? [] : [launchId]);
      let laterResult: ReturnType<ExecutionCustodyJournal["reconcileInventory"]> | undefined;
      let laterFailure: string | undefined;
      try {
        laterResult = next.reconcileInventory(inventory(next, [item]));
      } catch (error) {
        laterFailure = error instanceof Error ? error.message : String(error);
      }
      expect(laterFailure).toBe("Executor inventory contradicts previously witnessed rows");
      expect(laterResult?.unresolved ?? []).toEqual([]);
      expect(next.getClaim(launchId)).toMatchObject({
        state: field === "job" ? "dispatching" : "reconciling",
        pid: null,
        creationTicks: null,
        jobName: null,
      });
      expect(next.getOperation(launchId)?.state).toBe(
        field === "job" ? "dispatching" : "ambiguous",
      );
      expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    },
  );

  it("completes an ambiguous launch when a matching prior inventory gains full retirement proof", () => {
    const first = open();
    const entry = dispatchR2(first);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    const item = retiredItem(entry.claim.leaseId!);
    expect(
      next.reconcileInventory(
        inventory(next, [
          { ...item, state: "starting", pid: null, creationTicks: null, proof: null },
        ]),
      ).unresolved,
    ).toEqual([launchId]);
    expect(next.getOperation(launchId)?.state).toBe("ambiguous");
    expect(next.reconcileInventory(inventory(next, [item])).retired).toEqual([launchId]);
    expect(next.getClaim(launchId)).toMatchObject({
      state: "retired",
      pid: 4321,
      creationTicks: "132741234567890123",
      jobName: item.jobName,
    });
    expect(next.getOperation(launchId)?.state).toBe("completed");
  });

  it("rejects a rolled-back admission witness before adopting an otherwise matching identity", () => {
    const first = open();
    const entry = dispatchR2(first);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 2);
    expect(() =>
      next.reconcileInventory(inventory(next, [retiredItem(entry.claim.leaseId!)], 1, 1)),
    ).toThrow(/witness/u);
    expect(next.getClaim(launchId)).toMatchObject({ state: "dispatching", pid: null });
    expect(next.getOperation(launchId)?.state).toBe("dispatching");
    expect(next.isScopeBlocked(launch.threadId)).toBe(true);
  });

  it.each(["pid", "ticks", "job", "unbound-job"])(
    "requires complete, generation-bound executor process identity: %s",
    (field) => {
      const first = open();
      const entry = dispatchR2(first);
      first.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 1);
      const item = retiredItem(entry.claim.leaseId!);
      if (field === "pid") item.pid = null;
      if (field === "ticks") item.creationTicks = null;
      if (field === "job") item.jobName = null;
      if (field === "unbound-job") item.jobName = "Local\\unrelated";
      let result: ReturnType<ExecutionCustodyJournal["reconcileInventory"]> | undefined;
      let failure: string | undefined;
      try {
        result = next.reconcileInventory(inventory(next, [item]));
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      expect(failure).toBe(
        field === "unbound-job"
          ? "Executor inventory contradicts immutable launch identity"
          : undefined,
      );
      expect(result?.unresolved ?? []).toEqual(field === "unbound-job" ? [] : [launchId]);
      expect(next.getClaim(launchId)).toMatchObject({
        state: field === "unbound-job" ? "dispatching" : "reconciling",
        pid: null,
        creationTicks: null,
        jobName: null,
      });
      expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    },
  );

  it.each(["wrong-root", "prefix", "suffix"])(
    "does not retire a claim when the job name only contains its generation (%s)",
    (variant) => {
      const first = open();
      const entry = dispatchR2(first);
      first.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 1);
      const item = retiredItem(entry.claim.leaseId!);
      if (variant === "wrong-root") item.jobName = `Local\\poracode-execd-${otherId}-${launchId}`;
      if (variant === "prefix") item.jobName = `other-${jobName(launchId)}`;
      if (variant === "suffix") item.jobName = `${jobName(launchId)}-other`;
      expect(() => next.reconcileInventory(inventory(next, [item]))).toThrow(
        /immutable launch identity/u,
      );
      expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    },
  );

  it.each(["executorConfirmed", "kernelEmpty", "resourcesJoined", "launchEffectsFenced"])(
    "does not adopt an executor identity without %s proof",
    (field) => {
      const first = open();
      const entry = dispatchR2(first);
      first.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 1);
      const item = retiredItem(entry.claim.leaseId!);
      item.proof = { ...retirementProof, [field]: false } as typeof item.proof;
      expect(next.reconcileInventory(inventory(next, [item])).unresolved).toEqual([launchId]);
      expect(next.getClaim(launchId)).toMatchObject({ state: "reconciling", pid: null });
      expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    },
  );

  describe.each([false, true])("inventory with host identity recorded: %s", (withIdentity) => {
    it.each([
      "generation",
      "operation",
      "sequence",
      "scope",
      "lease",
      ...(withIdentity ? ["pid", "ticks", "job"] : []),
      "missing-proof",
      "nonretired",
      "duplicate",
      "pid-collision",
    ])("blocks mismatched, duplicate, or unproven inventory: %s", (variant) => {
      const first = open();
      const entry = dispatchR2(first, withIdentity);
      first.completeLaunch(launchId);
      first.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 1);
      let item = retiredItem(entry.claim.leaseId!);
      if (variant === "generation") item = { ...item, executionGenerationId: otherId };
      if (variant === "operation") item = { ...item, operationId: otherId };
      if (variant === "sequence") item = { ...item, operationSeq: 2 };
      if (variant === "scope") item = { ...item, scopeKey: "another" };
      if (variant === "lease") item = { ...item, leaseId: otherId };
      if (variant === "pid") item = { ...item, pid: 4322 };
      if (variant === "ticks") item = { ...item, creationTicks: "132741234567890124" };
      if (variant === "job") item = { ...item, jobName: "Local\\wrong" };
      if (variant === "missing-proof") item = { ...item, proof: null };
      if (variant === "nonretired") item = { ...item, state: "exited" };
      const items = [item];
      if (variant === "duplicate") items.push({ ...item });
      if (variant === "pid-collision")
        items.push({
          ...item,
          executionGenerationId: otherId,
          operationId: otherId,
          operationSeq: 2,
          leaseId: otherId,
          scopeKey: "another",
          jobName: jobName(otherId),
        });
      const evidence = inventory(
        next,
        items,
        1,
        ["pid-collision", "sequence"].includes(variant) ? 2 : 1,
      );
      let actual: ReturnType<ExecutionCustodyJournal["reconcileInventory"]> | undefined;
      let failure: string | null = null;
      try {
        actual = next.reconcileInventory(evidence);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      const immutable = [
        "generation",
        "operation",
        "sequence",
        "scope",
        "lease",
        "pid",
        "ticks",
        "job",
      ].includes(variant);
      expect(failure).toBe(
        variant === "duplicate"
          ? "Executor inventory contains duplicate identities"
          : immutable
            ? "Executor inventory contradicts immutable launch identity"
            : null,
      );
      expect(actual?.unresolved ?? []).toEqual(
        immutable || variant === "duplicate" ? [] : [launchId],
      );
      expect(next.getScopeClaim(launch.threadId)?.state).toBe("reconciling");
      expect(() => next.prepareControlledLaunch({ operationId: otherId, launch })).toThrow(
        /claimed/u,
      );
    });
  });

  it("quarantines unclaimed inventory without attaching it and blocks prepared dispatch", () => {
    const journal = open();
    const pending = journal.prepareControlledLaunch({ operationId: launchId, launch });
    instance(journal, replacementExecutorId, 0);
    const unknown = {
      ...retiredItem(otherId),
      executionGenerationId: otherId,
      operationId: otherId,
      jobName: jobName(otherId),
    };
    expect(journal.reconcileInventory(inventory(journal, [unknown], 0)).unclaimed).toEqual([
      otherId,
    ]);
    expect(journal.getClaim(otherId)).toBeUndefined();
    expect(journal.getClaim(pending.claim.executionGenerationId)?.state).toBe("prepared");
    expect(journal.prepareControlledLaunch({ operationId: launchId, launch }).canDispatch).toBe(
      false,
    );
    expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
    expect(() => journal.markLaunchDispatching(launchId)).toThrow(/quarantined/u);
    journal.rejectLaunchBeforeEffect(launchId);
    expect(journal.getScopeClaim(launch.threadId)).toBeUndefined();
    expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
    expect(() => journal.prepareControlledLaunch({ operationId: otherId, launch })).toThrow(
      /quarantined/u,
    );
  });

  it("reports an unclaimed quarantined scope as blocked after reopening", () => {
    const journal = open();
    instance(journal, replacementExecutorId, 0);
    const unknown = { ...retiredItem(otherId), state: "unresolved" as const, proof: null };
    expect(journal.reconcileInventory(inventory(journal, [unknown], 0)).unclaimed).toEqual([
      launchId,
    ]);
    expect(journal.getScopeClaim(launch.threadId)).toBeUndefined();
    expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
    expect(journal.isScopeBlocked("thread-b")).toBe(false);
    journal.close();
    const reopened = open();
    expect(reopened.getScopeClaim(launch.threadId)).toBeUndefined();
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(true);
    expect(() => reopened.prepareControlledLaunch({ operationId: otherId, launch })).toThrow(
      /quarantined/u,
    );
  });

  it.each([false, true])(
    "releases an unclaimed proven retirement without attaching it, including after reopen (pre-start=%s)",
    (preStart) => {
      const journal = open();
      instance(journal, replacementExecutorId, 0);
      const unknown = retiredItem(otherId);
      if (preStart) {
        unknown.pid = null;
        unknown.creationTicks = null;
      }
      expect(journal.reconcileInventory(inventory(journal, [unknown], 0))).toEqual({
        noEffect: [],
        retired: [],
        unresolved: [],
        unclaimed: [launchId],
      });
      expect(journal.getClaim(launchId)).toBeUndefined();
      expect(journal.getOperation(launchId)).toBeUndefined();
      expect(journal.isScopeBlocked(launch.threadId)).toBe(false);
      journal.close();

      const reopened = open();
      expect(reopened.getClaim(launchId)).toBeUndefined();
      expect(reopened.isScopeBlocked(launch.threadId)).toBe(false);
      instance(reopened, executorId, 0, 1);
      const successor = reopened.prepareControlledLaunch({ operationId: bootId, launch });
      expect(successor.canDispatch).toBe(true);
      expect(
        reopened.reconcileInventory({
          ...inventory(reopened, [unknown], 0),
          executorInstanceId: executorId,
        }).unclaimed,
      ).toEqual([launchId]);
      expect(reopened.prepareControlledLaunch({ operationId: bootId, launch }).canDispatch).toBe(
        true,
      );
      reopened.confirmExecutorEpochOpened({
        ...reopened.authority,
        executorInstanceId: executorId,
      });
      reopened.markLaunchDispatching(bootId, executorId);
      reopened.recordExecutionIdentity({
        operationId: bootId,
        executorInstanceId: executorId,
        leaseId: successor.claim.leaseId!,
        pid: 4321,
        creationTicks: "132741234567890124",
        jobName: jobName(bootId),
      });
      reopened.completeLaunch(bootId);
      const acceptedEpoch = reopened.authority.rootEpoch;
      reopened.close();

      const restarted = open();
      instance(restarted, legacyAuthorityId, acceptedEpoch, 2);
      const successorItem = {
        ...retiredItem(successor.claim.leaseId!),
        executionGenerationId: bootId,
        operationId: bootId,
        operationSeq: 2,
        creationTicks: "132741234567890124",
        jobName: jobName(bootId),
        state: "running" as const,
        proof: null,
      };
      expect(
        restarted.reconcileInventory({
          ...inventory(restarted, [unknown, successorItem], acceptedEpoch, 2),
          executorInstanceId: legacyAuthorityId,
        }),
      ).toEqual({ noEffect: [], retired: [], unresolved: [bootId], unclaimed: [launchId] });
      const db = sqlite();
      expect(db.prepare("SELECT COUNT(*) AS count FROM executor_quarantined_scopes").get()).toEqual(
        {
          count: 0,
        },
      );
      db.close();
      expect(
        restarted.reconcileInventory({
          ...inventory(
            restarted,
            [unknown, { ...successorItem, state: "retired", proof: retirementProof }],
            acceptedEpoch,
            2,
          ),
          executorInstanceId: legacyAuthorityId,
        }).retired,
      ).toEqual([bootId]);
      expect(restarted.getClaim(launchId)).toBeUndefined();
      expect(restarted.getOperation(launchId)).toBeUndefined();
      expect(restarted.isScopeBlocked(launch.threadId)).toBe(false);
      expect(restarted.prepareControlledLaunch({ operationId: otherId, launch }).canDispatch).toBe(
        true,
      );
    },
  );

  it("does not infer an orphan attestation from an older v2 inventory snapshot", () => {
    const journal = open();
    instance(journal, replacementExecutorId, 0);
    const unknown = retiredItem(otherId);
    journal.reconcileInventory(inventory(journal, [unknown], 0));
    const db = sqlite();
    db.prepare(
      "UPDATE executor_inventory SET evidence = json_remove(evidence, '$.provenRetiredOrphanOperationSeqs')",
    ).run();
    db.close();
    journal.close();

    const reopened = open();
    instance(reopened, executorId, 0, 1);
    reopened.prepareControlledLaunch({ operationId: bootId, launch });
    reopened.reconcileInventory({
      ...inventory(reopened, [unknown], 0),
      executorInstanceId: executorId,
    });
    expect(reopened.prepareControlledLaunch({ operationId: bootId, launch }).canDispatch).toBe(
      false,
    );
    expect(() => reopened.markLaunchDispatching(bootId)).toThrow(/quarantined/u);
    expect(reopened.getClaim(launchId)).toBeUndefined();
  });

  it.each([
    "generation",
    "operation",
    "sequence",
    "lease",
    "scope",
    "pid",
    "ticks",
    "job",
    "state",
    "proof",
  ])("rejects a changed %s in an attested orphan after a successor is prepared", (variant) => {
    const journal = open();
    instance(journal, replacementExecutorId, 0);
    const unknown = retiredItem(otherId);
    journal.reconcileInventory(inventory(journal, [unknown], 0));
    journal.prepareControlledLaunch({ operationId: bootId, launch });
    const changed = { ...unknown };
    if (variant === "generation") changed.executionGenerationId = executorId;
    if (variant === "operation") changed.operationId = bootId;
    if (variant === "sequence") changed.operationSeq = 2;
    if (variant === "lease") changed.leaseId = bootId;
    if (variant === "scope") changed.scopeKey = "thread-b";
    if (variant === "pid") changed.pid = 4322;
    if (variant === "ticks") changed.creationTicks = "132741234567890124";
    if (variant === "job") changed.jobName = jobName(bootId);
    if (variant === "state") changed.state = "running";
    if (variant === "proof")
      changed.proof = { ...retirementProof, kernelEmpty: false } as unknown as typeof changed.proof;
    expect(() =>
      journal.reconcileInventory(inventory(journal, [changed], 0, variant === "sequence" ? 2 : 1)),
    ).toThrow(/previously witnessed/u);
    expect(journal.getClaim(bootId)?.state).toBe("prepared");
    expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
    expect(journal.getClaim(launchId)).toBeUndefined();
  });

  it.each(["generation", "operation", "lease"])(
    "quarantines an attested orphan when a prepared successor reuses its %s",
    (variant) => {
      const journal = open();
      instance(journal, replacementExecutorId, 0);
      const unknown = retiredItem(otherId);
      journal.reconcileInventory(inventory(journal, [unknown], 0));
      const operationId = variant === "operation" ? launchId : bootId;
      journal.prepareControlledLaunch({
        operationId,
        executionGenerationId: variant === "generation" ? launchId : bootId,
        ...(variant === "lease" ? { leaseId: otherId } : {}),
        launch,
      });
      expect(() => journal.reconcileInventory(inventory(journal, [unknown], 0))).toThrow(
        /immutable launch identity/u,
      );
      expect(journal.prepareControlledLaunch({ operationId, launch }).canDispatch).toBe(false);
      expect(() => journal.markLaunchDispatching(operationId)).toThrow(/quarantined/u);
      expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
    },
  );

  it("quarantines an attested orphan if a successor reuses its operation sequence", () => {
    const journal = open();
    instance(journal, replacementExecutorId, 0);
    const unknown = retiredItem(otherId);
    journal.reconcileInventory(inventory(journal, [unknown], 0));
    journal.confirmExecutorEpochOpened({
      ...journal.authority,
      executorInstanceId: replacementExecutorId,
    });
    const successor = journal.prepareControlledLaunch({ operationId: bootId, launch });
    journal.markLaunchDispatching(bootId, replacementExecutorId);
    const db = sqlite();
    db.prepare("UPDATE execution_operations SET operation_seq = 1 WHERE operation_id = ?").run(
      bootId,
    );
    db.close();
    const current = {
      ...retiredItem(successor.claim.leaseId!),
      executionGenerationId: bootId,
      operationId: bootId,
      operationSeq: 2,
      jobName: jobName(bootId),
      pid: 4322,
      state: "running" as const,
      proof: null,
    };
    expect(() => journal.reconcileInventory(inventory(journal, [unknown, current], 1, 2))).toThrow(
      /immutable launch identity/u,
    );
    expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
    expect(journal.getClaim(bootId)?.state).toBe("dispatching");
    const quarantines = sqlite();
    expect(
      quarantines
        .prepare(
          "SELECT DISTINCT execution_generation_id FROM executor_contradiction_scopes ORDER BY execution_generation_id",
        )
        .all(),
    ).toEqual([{ execution_generation_id: launchId }, { execution_generation_id: bootId }]);
    quarantines.close();
  });

  it("does not ignore an attested orphan when a live successor has the same process identity", () => {
    const journal = open();
    instance(journal, replacementExecutorId, 0);
    const unknown = retiredItem(otherId);
    journal.reconcileInventory(inventory(journal, [unknown], 0));
    journal.confirmExecutorEpochOpened({
      ...journal.authority,
      executorInstanceId: replacementExecutorId,
    });
    const successor = journal.prepareControlledLaunch({ operationId: bootId, launch });
    journal.markLaunchDispatching(bootId, replacementExecutorId);
    journal.recordExecutionIdentity({
      operationId: bootId,
      executorInstanceId: replacementExecutorId,
      leaseId: successor.claim.leaseId!,
      pid: unknown.pid!,
      creationTicks: unknown.creationTicks!,
      jobName: jobName(bootId),
    });
    const live = {
      ...retiredItem(successor.claim.leaseId!),
      executionGenerationId: bootId,
      operationId: bootId,
      operationSeq: 2,
      jobName: jobName(bootId),
      state: "running" as const,
      proof: null,
    };
    expect(
      journal.reconcileInventory(inventory(journal, [unknown, live], 1, 2)).unresolved,
    ).toEqual([bootId]);
    const db = sqlite();
    expect(
      db.prepare("SELECT execution_generation_id FROM executor_quarantined_scopes").all(),
    ).toEqual([{ execution_generation_id: launchId }]);
    db.close();
    expect(journal.getClaim(bootId)?.state).toBe("reconciling");
  });

  it.each(["different", "same", "claim-missing", "orphan-missing"])(
    "attests an orphan beside a reused PID only when identities are independent (%s)",
    (variant) => {
      const first = open();
      const entry = dispatchR2(first, true);
      first.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 2);
      const claimed = {
        ...retiredItem(entry.claim.leaseId!),
        state: "running" as const,
        proof: null,
      };
      const orphan: ExecutorInventoryEvidence["items"][number] = {
        ...retiredItem(bootId),
        executionGenerationId: otherId,
        operationId: otherId,
        operationSeq: 2,
        scopeKey: "thread-b",
        creationTicks: variant === "same" ? claimed.creationTicks : "132741234567890124",
        jobName: jobName(otherId),
      };
      if (variant === "claim-missing") claimed.creationTicks = null;
      if (variant === "orphan-missing") orphan.creationTicks = null;
      expect(next.reconcileInventory(inventory(next, [claimed, orphan], 1, 2))).toEqual({
        noEffect: [],
        retired: [],
        unresolved: [launchId],
        unclaimed: [otherId],
      });
      const independent = variant === "different";
      expect(next.isScopeBlocked("thread-b")).toBe(!independent);
      const db = sqlite();
      const row = db
        .prepare("SELECT evidence FROM executor_inventory ORDER BY id DESC LIMIT 1")
        .get() as { evidence: string };
      expect(JSON.parse(row.evidence).provenRetiredOrphanOperationSeqs).toEqual(
        independent ? [2] : [],
      );
      db.close();
      expect(
        next.reconcileInventory(
          inventory(next, [{ ...claimed, state: "retired", proof: retirementProof }, orphan], 1, 2),
        ).retired,
      ).toEqual(independent ? [launchId] : []);
      expect(next.isScopeBlocked(launch.threadId)).toBe(!independent);
    },
  );

  it.each([false, true])(
    "quarantines both scopes when a live orphan conflicts with a retired orphan's process (attested=%s)",
    (attested) => {
      const journal = open();
      instance(journal, replacementExecutorId, 0);
      const unknown = retiredItem(otherId);
      if (attested) journal.reconcileInventory(inventory(journal, [unknown], 0));
      const live = {
        ...retiredItem(executorId),
        executionGenerationId: executorId,
        operationId: executorId,
        operationSeq: 2,
        scopeKey: "thread-b",
        jobName: jobName(executorId),
        state: "running" as const,
        proof: null,
      };
      journal.reconcileInventory(inventory(journal, [unknown, live], 0, 2));
      expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
      expect(journal.isScopeBlocked("thread-b")).toBe(true);
      const db = sqlite();
      const row = db
        .prepare("SELECT evidence FROM executor_inventory ORDER BY id DESC LIMIT 1")
        .get() as {
        evidence: string;
      };
      expect(JSON.parse(row.evidence).provenRetiredOrphanOperationSeqs).toEqual([]);
      expect(db.prepare("SELECT COUNT(*) AS count FROM executor_quarantined_scopes").get()).toEqual(
        {
          count: 2,
        },
      );
      db.close();
    },
  );

  it("does not ignore a conflicting job on a successor claim", () => {
    const journal = open();
    instance(journal, replacementExecutorId, 0);
    const unknown = retiredItem(otherId);
    journal.reconcileInventory(inventory(journal, [unknown], 0));
    journal.prepareControlledLaunch({ operationId: bootId, launch });
    const db = sqlite();
    db.prepare("UPDATE execution_claims SET job_name = ? WHERE execution_generation_id = ?").run(
      unknown.jobName,
      bootId,
    );
    db.close();
    journal.reconcileInventory(inventory(journal, [unknown], 0));
    expect(journal.prepareControlledLaunch({ operationId: bootId, launch }).canDispatch).toBe(
      false,
    );
    expect(() => journal.markLaunchDispatching(bootId)).toThrow(/quarantined/u);
  });

  it("keeps a successor blocked by a later unclaimed live row on the same scope", () => {
    const journal = open();
    instance(journal, replacementExecutorId, 0);
    const unknown = retiredItem(otherId);
    journal.reconcileInventory(inventory(journal, [unknown], 0));
    const successor = journal.prepareControlledLaunch({ operationId: bootId, launch });
    const live = {
      ...retiredItem(executorId),
      executionGenerationId: executorId,
      operationId: executorId,
      operationSeq: 2,
      jobName: jobName(executorId),
      pid: 4322,
      state: "running" as const,
      proof: null,
    };
    expect(journal.reconcileInventory(inventory(journal, [unknown, live], 0, 2)).unclaimed).toEqual(
      [launchId, executorId],
    );
    expect(journal.prepareControlledLaunch({ operationId: bootId, launch }).canDispatch).toBe(
      false,
    );
    expect(() => journal.markLaunchDispatching(bootId)).toThrow(/quarantined/u);
    expect(journal.getClaim(successor.claim.executionGenerationId)?.state).toBe("prepared");
    expect(() => journal.reconcileInventory(inventory(journal, [unknown], 0, 2))).toThrow(
      /previously witnessed/u,
    );
  });

  it("rejects witness rollback after an orphan attestation", () => {
    const journal = open();
    instance(journal, replacementExecutorId, 0);
    const unknown = retiredItem(otherId);
    journal.reconcileInventory(inventory(journal, [unknown], 0));
    journal.prepareControlledLaunch({ operationId: bootId, launch });
    expect(() => journal.reconcileInventory(inventory(journal, [], 0, 0))).toThrow(/rolled back/u);
    const db = sqlite();
    expect(db.prepare("SELECT COUNT(*) AS count FROM executor_inventory").get()).toEqual({
      count: 1,
    });
    db.close();
    expect(journal.reconcileInventory(inventory(journal, [unknown], 0)).unclaimed).toEqual([
      launchId,
    ]);
    expect(journal.prepareControlledLaunch({ operationId: bootId, launch }).canDispatch).toBe(
      false,
    );
  });

  it("releases a proven orphan beside a distinct historical claim for the same scope", () => {
    const journal = open();
    journal.prepareControlledLaunch({ operationId: launchId, launch });
    journal.rejectLaunchBeforeEffect(launchId);
    instance(journal, replacementExecutorId, 0);
    const unknown = {
      ...retiredItem(bootId),
      executionGenerationId: otherId,
      operationId: otherId,
      jobName: jobName(otherId),
    };
    expect(journal.reconcileInventory(inventory(journal, [unknown], 0)).unclaimed).toEqual([
      otherId,
    ]);
    expect(journal.getClaim(launchId)?.state).toBe("retired");
    expect(journal.getClaim(otherId)).toBeUndefined();
    expect(journal.isScopeBlocked(launch.threadId)).toBe(false);
    expect(journal.prepareControlledLaunch({ operationId: executorId, launch }).canDispatch).toBe(
      true,
    );
  });

  it.each([
    "starting",
    "running",
    "exited",
    "retiring",
    "unresolved",
    "missing-proof",
    "executorConfirmed",
    "kernelEmpty",
    "resourcesJoined",
    "launchEffectsFenced",
    "pid",
    "ticks",
    "missing-job",
    "wrong-job",
    "operation",
  ])("keeps an unclaimed %s record quarantined", (variant) => {
    const journal = open();
    instance(journal, replacementExecutorId, 0);
    const unknown = retiredItem(otherId);
    if (["starting", "running", "exited", "retiring", "unresolved"].includes(variant)) {
      unknown.state = variant as typeof unknown.state;
      unknown.proof = null;
    }
    if (variant === "missing-proof") unknown.proof = null;
    if (
      ["executorConfirmed", "kernelEmpty", "resourcesJoined", "launchEffectsFenced"].includes(
        variant,
      )
    )
      unknown.proof = { ...retirementProof, [variant]: false } as typeof unknown.proof;
    if (variant === "pid") unknown.pid = null;
    if (variant === "ticks") unknown.creationTicks = null;
    if (variant === "missing-job") unknown.jobName = null;
    if (variant === "wrong-job") unknown.jobName = `Local\\other-${launchId}`;
    if (variant === "operation") unknown.operationId = otherId;
    expect(journal.reconcileInventory(inventory(journal, [unknown], 0)).unclaimed).toEqual([
      launchId,
    ]);
    expect(journal.getClaim(launchId)).toBeUndefined();
    expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
    expect(() => journal.prepareControlledLaunch({ operationId: bootId, launch })).toThrow(
      /quarantined/u,
    );
  });

  it("keeps only an unresolved orphan quarantined when another same-scope orphan is retired", () => {
    const journal = open();
    instance(journal, replacementExecutorId, 0);
    const unresolved = { ...retiredItem(executorId), state: "unresolved" as const, proof: null };
    const retired = {
      ...retiredItem(bootId),
      executionGenerationId: otherId,
      operationId: otherId,
      operationSeq: 2,
      pid: 4322,
      jobName: jobName(otherId),
    };
    expect(
      journal.reconcileInventory(inventory(journal, [retired, unresolved], 0, 2)).unclaimed,
    ).toEqual([otherId, launchId]);
    expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
    expect(journal.getClaim(launchId)).toBeUndefined();
    expect(journal.getClaim(otherId)).toBeUndefined();
    const db = sqlite();
    expect(
      db.prepare("SELECT execution_generation_id FROM executor_quarantined_scopes").all(),
    ).toEqual([{ execution_generation_id: launchId }]);
    db.close();
    journal.close();

    const reopened = open();
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(true);
    instance(reopened, executorId, 0, 2);
    const resolved = { ...unresolved, state: "retired" as const, proof: retirementProof };
    const evidence = {
      ...inventory(reopened, [retired, resolved], 0, 2),
      executorInstanceId: executorId,
    };
    expect(reopened.reconcileInventory(evidence).unclaimed).toEqual([otherId, launchId]);
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(false);
    expect(reopened.getClaim(launchId)).toBeUndefined();
    expect(reopened.getClaim(otherId)).toBeUndefined();
  });

  it("re-evaluates an old v2 quarantine only after a fresh authenticated inventory", () => {
    const journal = open();
    instance(journal, replacementExecutorId, 0);
    const unknown = retiredItem(otherId);
    journal.reconcileInventory(inventory(journal, [unknown], 0));
    const db = sqlite();
    db.prepare(`INSERT INTO executor_quarantined_scopes
      (scope_key, execution_generation_id, inventory_id, created_at)
      SELECT ?, ?, id, 0 FROM executor_inventory ORDER BY id DESC LIMIT 1`).run(
      unknown.scopeKey,
      unknown.executionGenerationId,
    );
    db.close();
    journal.close();

    const reopened = open();
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(true);
    instance(reopened, executorId, 0, 1);
    const evidence = {
      ...inventory(reopened, [unknown], 0),
      executorInstanceId: executorId,
    };
    expect(() => reopened.reconcileInventory({ ...evidence, executorStoreId: bootId })).toThrow(
      /witness/u,
    );
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(true);
    expect(reopened.reconcileInventory(evidence).unclaimed).toEqual([launchId]);
    expect(reopened.getClaim(launchId)).toBeUndefined();
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(false);
    reopened.close();
    expect(open().isScopeBlocked(launch.threadId)).toBe(false);
  });

  it("rolls back orphan quarantine removal together with a failed inventory commit", () => {
    let abort = false;
    const journal = open({
      fault: (point) => {
        if (abort && point === "before-inventory-commit") throw new Error("inventory fault");
      },
    });
    instance(journal, replacementExecutorId, 0);
    const retired = retiredItem(otherId);
    const unresolved = { ...retired, state: "unresolved" as const, proof: null };
    journal.reconcileInventory(inventory(journal, [unresolved], 0));
    const changes: (readonly string[] | null)[] = [];
    journal.onCommitted((scopes) => changes.push(scopes));
    abort = true;
    expect(() => journal.reconcileInventory(inventory(journal, [retired], 0))).toThrow(
      "inventory fault",
    );
    expect(changes).toEqual([]);
    expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
    const db = sqlite();
    expect(db.prepare("SELECT COUNT(*) AS count FROM executor_inventory").get()).toEqual({
      count: 1,
    });
    const previous = db.prepare("SELECT evidence FROM executor_inventory").get() as {
      evidence: string;
    };
    expect(JSON.parse(previous.evidence).provenRetiredOrphanOperationSeqs).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS count FROM executor_quarantined_scopes").get()).toEqual({
      count: 1,
    });
    db.close();
    journal.close();
    const reopened = open();
    instance(reopened, executorId, 0, 1);
    expect(() => reopened.prepareControlledLaunch({ operationId: bootId, launch })).toThrow(
      /quarantined/u,
    );
    expect(
      reopened.reconcileInventory({
        ...inventory(reopened, [retired], 0),
        executorInstanceId: executorId,
      }).unclaimed,
    ).toEqual([launchId]);
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(false);
    const committed = sqlite();
    const row = committed
      .prepare("SELECT evidence FROM executor_inventory ORDER BY id DESC LIMIT 1")
      .get() as { evidence: string };
    expect(JSON.parse(row.evidence).provenRetiredOrphanOperationSeqs).toEqual([1]);
    committed.close();
  });

  it("preserves known-claim collisions with a proven retired orphan on another scope", () => {
    const first = open();
    dispatchR2(first);
    first.close();
    const journal = open();
    instance(journal, replacementExecutorId, 1, 1);
    const unknown = {
      ...retiredItem(otherId),
      executionGenerationId: otherId,
      operationId: otherId,
      scopeKey: "thread-b",
      jobName: jobName(otherId),
    };
    expect(() => journal.reconcileInventory(inventory(journal, [unknown]))).toThrow(
      /immutable launch identity/u,
    );
    expect(journal.getClaim(otherId)).toBeUndefined();
    expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
    expect(journal.isScopeBlocked("thread-b")).toBe(true);
  });

  it.each(["unresolved", "retired"] as const)(
    "quarantines both scopes when a known generation is reported on another scope (%s)",
    (state) => {
      const first = open();
      const entry = dispatchR2(first, true);
      first.close();
      const next = open();
      instance(next, replacementExecutorId, 1, 1);
      next.prepareControlledLaunch({
        operationId: otherId,
        launch: { ...launch, threadId: "thread-b" },
      });
      next.prepareControlledLaunch({
        operationId: bootId,
        launch: { ...launch, threadId: "thread-c" },
      });
      const conflicting = {
        ...retiredItem(entry.claim.leaseId!),
        scopeKey: "thread-b",
        state,
        proof: state === "retired" ? retirementProof : null,
      };
      expect(() => next.reconcileInventory(inventory(next, [conflicting]))).toThrow(
        /immutable launch identity/u,
      );
      expect(next.isScopeBlocked(launch.threadId)).toBe(true);
      expect(next.isScopeBlocked("thread-b")).toBe(true);
      expect(
        next.prepareControlledLaunch({
          operationId: otherId,
          launch: { ...launch, threadId: "thread-b" },
        }).canDispatch,
      ).toBe(false);
      expect(() =>
        next.confirmExecutorEpochOpened({
          ...next.authority,
          executorInstanceId: replacementExecutorId,
        }),
      ).toThrow(/inventory/u);
      expect(() => next.markLaunchDispatching(otherId, replacementExecutorId)).toThrow(
        /quarantined/u,
      );
      expect(
        next.prepareControlledLaunch({
          operationId: bootId,
          launch: { ...launch, threadId: "thread-c" },
        }).canDispatch,
      ).toBe(true);

      next.prepareRetirement(launchId);
      next.markRetirementDispatching(launchId);
      expect(() => next.completeRetirement(launchId, retirementProof)).toThrow(/quarantined/u);
      next.rejectLaunchBeforeEffect(otherId);
      expect(next.isScopeBlocked(launch.threadId)).toBe(true);
      expect(next.isScopeBlocked("thread-b")).toBe(true);
      next.close();

      // Simulate a v2 journal written before conflicting known claims were quarantined.
      const db = sqlite();
      db.prepare("DELETE FROM executor_quarantined_scopes").run();
      db.close();
      const reopened = open();
      expect(reopened.isScopeBlocked(launch.threadId)).toBe(true);
      expect(reopened.isScopeBlocked("thread-b")).toBe(true);
      expect(() => reopened.prepareControlledLaunch({ operationId: executorId, launch })).toThrow(
        /claimed/u,
      );
    },
  );

  it("quarantines every scope implicated by a conflicting claim identity", () => {
    const first = open();
    const entry = dispatchR2(first, true);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    const other = next.prepareControlledLaunch({
      operationId: otherId,
      launch: { ...launch, threadId: "thread-b" },
    });
    const conflicting = {
      ...retiredItem(entry.claim.leaseId!),
      scopeKey: "thread-c",
      leaseId: other.claim.leaseId!,
      state: "unresolved" as const,
      proof: null,
    };
    expect(() => next.reconcileInventory(inventory(next, [conflicting]))).toThrow(
      /immutable launch identity/u,
    );
    expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    expect(next.isScopeBlocked("thread-b")).toBe(true);
    expect(next.isScopeBlocked("thread-c")).toBe(true);
    expect(next.isScopeBlocked("thread-d")).toBe(false);
    expect(() => next.markLaunchDispatching(otherId)).toThrow(/quarantined/u);
    next.close();
    const reopened = open();
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(true);
    expect(reopened.isScopeBlocked("thread-b")).toBe(true);
    expect(reopened.isScopeBlocked("thread-c")).toBe(true);
    expect(reopened.isScopeBlocked("thread-d")).toBe(false);
  });

  it("releases quarantines when a later process identity proves the scopes independent", () => {
    const first = open();
    const entry = dispatchR2(first, true);
    first.close();
    const next = open();
    instance(next, replacementExecutorId, 1, 1);
    const changes: (readonly string[] | null)[] = [];
    next.onCommitted((scopes) => changes.push(scopes));
    const claimed = {
      ...retiredItem(entry.claim.leaseId!),
      state: "running" as const,
      proof: null,
    };
    const orphan = {
      ...retiredItem(bootId),
      executionGenerationId: otherId,
      operationId: otherId,
      operationSeq: 2,
      scopeKey: "thread-b",
      creationTicks: null,
      jobName: jobName(otherId),
      state: "unresolved" as const,
      proof: null,
    };
    expect(next.reconcileInventory(inventory(next, [claimed, orphan], 1, 2)).unresolved).toEqual([
      launchId,
    ]);
    expect(changes.at(-1)).toEqual(expect.arrayContaining([launch.threadId, "thread-b"]));
    expect(next.isScopeBlocked(launch.threadId)).toBe(true);
    expect(next.isScopeBlocked("thread-b")).toBe(true);
    const independent = {
      ...orphan,
      creationTicks: "132741234567890124",
      state: "retired" as const,
      proof: retirementProof,
    };
    expect(next.reconcileInventory(inventory(next, [claimed, independent], 1, 2))).toEqual({
      noEffect: [],
      retired: [],
      unresolved: [launchId],
      unclaimed: [otherId],
    });
    expect(changes.at(-1)).toEqual(expect.arrayContaining([launch.threadId, "thread-b"]));
    expect(next.isScopeBlocked("thread-b")).toBe(false);
    expect(
      next.reconcileInventory(
        inventory(next, [retiredItem(entry.claim.leaseId!), independent], 1, 2),
      ).retired,
    ).toEqual([launchId]);
    expect(next.isScopeBlocked(launch.threadId)).toBe(false);
    next.close();
    const reopened = open();
    expect(reopened.isScopeBlocked(launch.threadId)).toBe(false);
    expect(reopened.isScopeBlocked("thread-b")).toBe(false);
  });

  it("quarantines contradictory inventory for a known prepared claim", () => {
    const journal = open();
    const pending = journal.prepareControlledLaunch({ operationId: launchId, launch });
    instance(journal, replacementExecutorId, 0);
    const contradictory = {
      ...retiredItem(pending.claim.leaseId!),
      state: "running" as const,
      proof: null,
    };
    journal.reconcileInventory(inventory(journal, [contradictory], 0));
    expect(journal.prepareControlledLaunch({ operationId: launchId, launch }).canDispatch).toBe(
      false,
    );
    expect(() => journal.markLaunchDispatching(launchId)).toThrow(/quarantined/u);
    journal.rejectLaunchBeforeEffect(launchId);
    expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
  });
});
