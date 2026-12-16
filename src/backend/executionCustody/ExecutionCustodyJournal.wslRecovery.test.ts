import { resolveBetterSqliteNativeBindingOptions } from "@/host/db/nativeBinding";
import { getAsyncDatabaseWrites, closeAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { startNativeTestWriter } from "@/host/db/nativeWriter.testFixtures";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "@/shared/sqliteCompat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ExecutionCustodyJournal,
  controlledLaunchDigest,
  type WslInventoryEvidenceItem,
} from "./ExecutionCustodyJournal";

const launch = {
  threadId: "wsl-thread",
  command: "bash",
  env: { TERM: "xterm" },
};

describe("WSL host-restart custody identity", () => {
  let directory: string;
  let journal: ExecutionCustodyJournal;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "poracode-wsl-custody-"));
    await startNativeTestWriter(join(directory, "state.sqlite"));
    journal = await ExecutionCustodyJournal.openManaged(
      {
        path: join(directory, "execution-custody.sqlite"),
        ownerGeneration: randomUUID(),
        writerGeneration: randomUUID(),
      },
      getAsyncDatabaseWrites()!,
    );
  });

  afterEach(async () => {
    journal?.close();
    await closeAsyncDatabaseWrites();
    rmSync(directory, { recursive: true, force: true });
  });

  async function prepare(executorKind: "wslexec-v2" | null = "wslexec-v2") {
    const operationId = randomUUID();
    const entry = await journal.admitControlledLaunch({
      operationId,
      launch,
      ...(executorKind ? { executorKind, wslDistro: "Ubuntu" } : {}),
    });
    await journal.transition({ action: "completeLaunch", operationId: operationId });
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

  it("classifies a legacy WSL claim without touching Windows identity", async () => {
    const { operationId } = await prepare(null);
    expect((await journal.readClaim(operationId))?.executorKind).toBeNull();
    await journal.updateWslRecovery({
      action: "classifyWsl",
      executionGenerationId: operationId,
      distro: "Ubuntu",
    });
    const classified = await journal.readClaim(operationId);
    expect(classified).toMatchObject({
      executorKind: "wslexec-v2",
      wslDistro: "Ubuntu",
      executorInstanceId: null,
      jobName: null,
    });
    await expect(
      journal.updateWslRecovery({
        action: "classifyWsl",
        executionGenerationId: operationId,
        distro: "Debian",
      }),
    ).rejects.toThrow(/contradicts/u);
  });

  it("re-adopts a live claim at the supplied ledger high-water and records evidence", async () => {
    const { operationId } = await prepare();
    await journal.transition({ action: "markOwnerLost", operationId: operationId });
    expect(journal.isScopeRecoveryBlocked(launch.threadId)).toBe(true);
    const reconciled = await journal.reconcileWslInventory({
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
    const requestedStream = randomUUID();
    const prepared = await journal.prepareWslReAdoption({
      executionGenerationId: operationId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      highWater: 7,
      streamGenerationId: requestedStream,
    });
    const claim = (await journal.readClaim(operationId))!;
    expect((await journal.readOperation(prepared))?.requestDigest).toBe(
      controlledLaunchDigest({
        kind: "re-adopt",
        executorKind: "wslexec-v2",
        rootId: journal.authority.rootId,
        executionGenerationId: operationId,
        scopeKey: claim.scopeKey,
        launchDigest: claim.launchDigest,
        distro: "Ubuntu",
        daemonInstanceId: "daemon-1",
        highWater: 7,
        streamGenerationId: requestedStream,
      }),
    );
    await journal.markWslReAdoptionDispatching(prepared);
    await expect(
      journal.completeWslReAdoption(prepared, {
        daemonInstanceId: "daemon-1",
        pid: 43,
        processStart: "123456",
        verdict: "preserved",
        streamGenerationId: readoptedGeneration,
        highWater: 7,
      }),
    ).rejects.toThrow(/identity differs/);
    expect((await journal.readOperation(prepared))?.state).toBe("dispatching");
    await journal.completeWslReAdoption(prepared, {
      daemonInstanceId: "daemon-1",
      pid: 42,
      processStart: "123456",
      verdict: "preserved",
      streamGenerationId: readoptedGeneration,
      highWater: 7,
    });
    expect(await journal.readClaim(operationId)).toMatchObject({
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

  it("takes retirement only from the daemon retired inventory record", async () => {
    const { operationId, entry } = await prepare();
    await journal.transition({ action: "markOwnerLost", operationId: operationId });
    const reconciled = await journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      items: [item(operationId, { state: "retired", retired: true, exitCode: 0 })],
    });
    expect(reconciled.finals.map((value) => value.claim.executionGenerationId)).toEqual([
      operationId,
    ]);
    expect(reconciled.live).toEqual([]);
    expect(await journal.readClaim(operationId)).toMatchObject({
      state: "retired",
      desiredState: "retire",
    });
    expect((await journal.getLaunchEvidence(entry.executionGenerationId))?.outcome).toBe("retired");
  });

  it("rejects contradictory duplicate daemon entries before recording evidence", async () => {
    const { operationId } = await prepare();
    await journal.transition({ action: "markOwnerLost", operationId: operationId });
    await expect(
      journal.reconcileWslInventory({
        rootId: journal.authority.rootId,
        distro: "Ubuntu",
        daemonInstanceId: "daemon-1",
        items: [item(operationId), item(operationId, { state: "retired" })],
      }),
    ).rejects.toThrow(/duplicate/i);
    expect(await journal.readClaim(operationId)).toMatchObject({
      state: "reconciling",
      wslDaemonInstanceId: null,
    });
  });

  it("fences a missing execution instead of fabricating retirement", async () => {
    const { operationId } = await prepare();
    await journal.transition({ action: "markOwnerLost", operationId: operationId });
    const reconciled = await journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      items: [],
    });
    expect(reconciled).toEqual({ live: [], finals: [] });
    expect((await journal.readClaim(operationId))?.state).toBe("unresolved");
    expect(journal.isScopeRecoveryBlocked(launch.threadId)).toBe(true);
  });

  it("fences every claim on a distro whose daemon instance changed", async () => {
    const { operationId } = await prepare();
    await journal.transition({ action: "markOwnerLost", operationId: operationId });
    await journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      items: [item(operationId)],
    });
    await journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-2",
      items: [],
    });
    expect((await journal.readClaim(operationId))?.state).toBe("unresolved");
  });

  it("fences pid or process-start identity contradictions", async () => {
    const { operationId } = await prepare();
    await journal.transition({ action: "markOwnerLost", operationId: operationId });
    await journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      items: [item(operationId)],
    });
    await journal.transition({ action: "markOwnerLost", operationId: operationId });
    await journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      items: [item(operationId, { pid: 43 })],
    });
    expect((await journal.readClaim(operationId))?.state).toBe("unresolved");
  });

  it("fences a pid-reuse candidate whose fresh start time is unreadable", async () => {
    const { operationId } = await prepare();
    await journal.transition({ action: "markOwnerLost", operationId: operationId });
    await journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      items: [item(operationId)],
    });
    expect((await journal.readClaim(operationId))?.wslProcessStart).toBe("123456");
    await journal.transition({ action: "markOwnerLost", operationId: operationId });
    // The numeric pid still matches, but the timed-out `/proc` read supplies
    // no fresh identity evidence: the old COALESCEd start time must not make
    // the candidate adoptable.
    const reconciled = await journal.reconcileWslInventory({
      rootId: journal.authority.rootId,
      distro: "Ubuntu",
      daemonInstanceId: "daemon-1",
      items: [item(operationId, { processStart: undefined })],
    });
    expect(reconciled).toEqual({ live: [], finals: [] });
    expect(await journal.readClaim(operationId)).toMatchObject({
      state: "unresolved",
      wslProcessStart: "123456",
    });
    expect(journal.isScopeRecoveryBlocked(launch.threadId)).toBe(true);
  });

  it("migrates a v5 journal to v6 without rewriting Windows evidence", async () => {
    const executorId = randomUUID();
    const executorStoreId = randomUUID();
    const windowsLaunchId = randomUUID();
    await journal.registerExecutor({
      rootId: journal.authority.rootId,
      executorInstanceId: executorId,
      executorStoreId,
      highestAcceptedEpoch: 0,
      highestAdmittedOperationSeq: 0,
      pid: 1234,
      bootId: randomUUID(),
    });
    await journal.openExecutorEpoch({
      ...journal.authority,
      executorInstanceId: executorId,
    });
    const windows = await journal.admitControlledLaunch(
      {
        operationId: windowsLaunchId,
        launch: { ...launch, threadId: "windows-thread" },
      },
      executorId,
    );
    await journal.transition({
      action: "recordExecutionIdentity",
      operationId: windowsLaunchId,
      executorInstanceId: executorId,
      leaseId: windows.leaseId,
      pid: 4321,
      creationTicks: "132741234567890123",
      jobName: `Local\\poracode-execd-${journal.authority.rootId}-${windowsLaunchId}`,
    });
    const { operationId: wslId } = await prepare();
    journal.close();
    const db = new Database(join(directory, "execution-custody.sqlite"), {
      ...resolveBetterSqliteNativeBindingOptions(),
      fileMustExist: true,
    });
    try {
      db.exec(`DROP TABLE wsl_recovery_distros;
      ALTER TABLE execution_claims DROP COLUMN wsl_daemon_instance_id;
      ALTER TABLE execution_claims DROP COLUMN wsl_process_start;
      ALTER TABLE execution_claims DROP COLUMN wsl_pid;
      ALTER TABLE execution_claims DROP COLUMN wsl_distro;
      ALTER TABLE execution_claims DROP COLUMN executor_kind;
      PRAGMA user_version = 5`);
      expect(db.pragma("user_version", { simple: true })).toBe(5);
    } finally {
      db.close();
    }
    journal = await ExecutionCustodyJournal.openManaged(
      {
        path: join(directory, "execution-custody.sqlite"),
        ownerGeneration: randomUUID(),
        writerGeneration: randomUUID(),
      },
      getAsyncDatabaseWrites()!,
    );
    const migrated = new Database(join(directory, "execution-custody.sqlite"), {
      ...resolveBetterSqliteNativeBindingOptions(),
      readonly: true,
      fileMustExist: true,
    });
    try {
      expect(migrated.pragma("user_version", { simple: true })).toBe(6);
      expect(await journal.readClaim(windowsLaunchId)).toMatchObject({
        executorKind: "windows-execd",
        jobName: `Local\\poracode-execd-${journal.authority.rootId}-${windowsLaunchId}`,
      });
      expect((await journal.readClaim(wslId))?.executorKind).toBeNull();
      expect(
        migrated.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'wsl_recovery_distros'").get(),
      ).toBeTruthy();
    } finally {
      migrated.close();
    }
  });
});
