import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExecutionCustodyJournal, type WslInventoryEvidenceItem } from "./ExecutionCustodyJournal";

const launch = {
  threadId: "wsl-thread",
  command: "bash",
  env: { TERM: "xterm" },
};

describe("WSL host-restart custody identity", () => {
  let directory: string;
  let journal: ExecutionCustodyJournal;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "poracode-wsl-custody-"));
    journal = ExecutionCustodyJournal.open({
      path: join(directory, "custody.sqlite"),
      ownerGeneration: randomUUID(),
      writerGeneration: randomUUID(),
    });
  });

  afterEach(() => {
    journal.close();
    rmSync(directory, { recursive: true, force: true });
  });

  function prepare(executorKind: "wslexec-v2" | null = "wslexec-v2") {
    const operationId = randomUUID();
    const entry = journal.prepareControlledLaunch({
      operationId,
      launch,
      ...(executorKind ? { executorKind, wslDistro: "Ubuntu" } : {}),
    });
    journal.markLaunchDispatching(operationId);
    journal.completeLaunch(operationId);
    return { operationId, entry };
  }

  function item(
    executionId: string,
    overrides: Partial<WslInventoryEvidenceItem> = {},
  ): WslInventoryEvidenceItem {
    return {
      executionId,
      state: "running",
      pid: 42,
      streamGenerationId: "stream-generation-1",
      retainedFrom: 0,
      retainedTo: 12,
      processStart: "123456",
      ...overrides,
    };
  }

  it("classifies a legacy WSL claim without touching Windows identity", () => {
    const { operationId } = prepare(null);
    expect(journal.getClaim(operationId)?.executorKind).toBeNull();
    const classified = journal.classifyWslClaim(operationId, "Ubuntu");
    expect(classified).toMatchObject({
      executorKind: "wslexec-v2",
      wslDistro: "Ubuntu",
      executorInstanceId: null,
      jobName: null,
    });
    expect(() => journal.classifyWslClaim(operationId, "Debian")).toThrow(/contradicts/u);
  });

  it("re-adopts a live claim at the supplied ledger high-water and records evidence", () => {
    const { operationId } = prepare();
    journal.markOwnerLost(operationId);
    expect(journal.isScopeRecoveryBlocked(launch.threadId)).toBe(true);
    const reconciled = journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      items: [item(operationId)],
    });
    expect(reconciled.live.map((entry) => entry.claim.executionGenerationId)).toEqual([
      operationId,
    ]);
    expect(reconciled.finals).toEqual([]);
    const readoptedGeneration = randomUUID();
    const prepared = journal.prepareWslReAdoption({
      executionGenerationId: operationId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      highWater: 7,
      streamGenerationId: randomUUID(),
    });
    journal.markWslReAdoptionDispatching(prepared.operation.operationId);
    journal.completeWslReAdoption(prepared.operation.operationId, {
      daemonInstanceId: "daemon-1",
      pid: 42,
      processStart: "123456",
      verdict: "preserved",
      streamGenerationId: readoptedGeneration,
      highWater: 7,
    });
    expect(journal.getClaim(operationId)).toMatchObject({
      state: "running",
      executorKind: "wslexec-v2",
      wslDistro: "Ubuntu",
      wslPid: 42,
      wslProcessStart: "123456",
      wslDaemonInstanceId: "daemon-1",
      streamGenerationId: readoptedGeneration,
    });
    expect(journal.isScopeRecoveryBlocked(launch.threadId)).toBe(false);
  });

  it("takes retirement only from the daemon retired inventory record", () => {
    const { operationId, entry } = prepare();
    journal.markOwnerLost(operationId);
    const reconciled = journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      items: [item(operationId, { state: "retired", retired: true, exitCode: 0 })],
    });
    expect(reconciled.finals.map((value) => value.claim.executionGenerationId)).toEqual([
      operationId,
    ]);
    expect(reconciled.live).toEqual([]);
    expect(journal.getClaim(operationId)).toMatchObject({
      state: "retired",
      desiredState: "retire",
    });
    expect(journal.hasExactRetirementEvidence(entry.operation.operationId)).toBe(true);
  });

  it("fences a missing execution instead of fabricating retirement", () => {
    const { operationId } = prepare();
    journal.markOwnerLost(operationId);
    const reconciled = journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      items: [],
    });
    expect(reconciled).toEqual({ live: [], finals: [] });
    expect(journal.getClaim(operationId)?.state).toBe("unresolved");
    expect(journal.isScopeRecoveryBlocked(launch.threadId)).toBe(true);
  });

  it("fences every claim on a distro whose daemon instance changed", () => {
    const { operationId } = prepare();
    journal.markOwnerLost(operationId);
    journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      items: [item(operationId)],
    });
    journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-2",
      items: [],
    });
    expect(journal.getClaim(operationId)?.state).toBe("unresolved");
  });

  it("fences pid or process-start identity contradictions", () => {
    const { operationId } = prepare();
    journal.markOwnerLost(operationId);
    journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      items: [item(operationId)],
    });
    journal.markOwnerLost(operationId);
    journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      items: [item(operationId, { pid: 43 })],
    });
    expect(journal.getClaim(operationId)?.state).toBe("unresolved");
  });

  it("fences a pid-reuse candidate whose fresh start time is unreadable", () => {
    const { operationId } = prepare();
    journal.markOwnerLost(operationId);
    journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      items: [item(operationId)],
    });
    expect(journal.getClaim(operationId)?.wslProcessStart).toBe("123456");
    journal.markOwnerLost(operationId);
    // The numeric pid still matches, but the timed-out `/proc` read supplies
    // no fresh identity evidence: the old COALESCEd start time must not make
    // the candidate adoptable.
    const reconciled = journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      items: [item(operationId, { processStart: undefined })],
    });
    expect(reconciled).toEqual({ live: [], finals: [] });
    expect(journal.getClaim(operationId)).toMatchObject({
      state: "unresolved",
      wslProcessStart: "123456",
    });
    expect(journal.isScopeRecoveryBlocked(launch.threadId)).toBe(true);
  });

  it("migrates a v5 journal to v6 without rewriting Windows evidence", () => {
    const executorId = randomUUID();
    const executorStoreId = randomUUID();
    const windowsLaunchId = randomUUID();
    journal.recordExecutorInstance({
      rootId: journal.authority.rootId,
      executorInstanceId: executorId,
      executorStoreId,
      highestAcceptedEpoch: 0,
      highestAdmittedOperationSeq: 0,
      pid: 1234,
      bootId: randomUUID(),
    });
    journal.confirmExecutorEpochOpened({
      ...journal.authority,
      executorInstanceId: executorId,
    });
    const windows = journal.prepareControlledLaunch({
      operationId: windowsLaunchId,
      launch: { ...launch, threadId: "windows-thread" },
    });
    journal.markLaunchDispatching(windowsLaunchId, executorId);
    journal.recordExecutionIdentity({
      operationId: windowsLaunchId,
      executorInstanceId: executorId,
      leaseId: windows.claim.leaseId!,
      pid: 4321,
      creationTicks: "132741234567890123",
      jobName: `Local\\poracode-execd-${journal.authority.rootId}-${windowsLaunchId}`,
    });
    const { operationId: wslId } = prepare();
    const db = (journal as unknown as { db: Database.Database }).db;
    db.exec(`DROP TABLE wsl_recovery_distros;
      ALTER TABLE execution_claims DROP COLUMN wsl_daemon_instance_id;
      ALTER TABLE execution_claims DROP COLUMN wsl_process_start;
      ALTER TABLE execution_claims DROP COLUMN wsl_pid;
      ALTER TABLE execution_claims DROP COLUMN wsl_distro;
      ALTER TABLE execution_claims DROP COLUMN executor_kind;
      PRAGMA user_version = 5`);
    expect(db.pragma("user_version", { simple: true })).toBe(5);
    journal.close();
    journal = ExecutionCustodyJournal.open({
      path: join(directory, "custody.sqlite"),
      ownerGeneration: randomUUID(),
      writerGeneration: randomUUID(),
    });
    const migrated = (journal as unknown as { db: Database.Database }).db;
    expect(migrated.pragma("user_version", { simple: true })).toBe(6);
    expect(journal.getClaim(windowsLaunchId)).toMatchObject({
      executorKind: "windows-execd",
      jobName: `Local\\poracode-execd-${journal.authority.rootId}-${windowsLaunchId}`,
    });
    expect(journal.getClaim(wslId)?.executorKind).toBeNull();
    expect(
      migrated.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'wsl_recovery_distros'").get(),
    ).toBeTruthy();
  });
});
