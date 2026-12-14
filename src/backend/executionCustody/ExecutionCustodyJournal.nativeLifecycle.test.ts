import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { getAsyncDatabaseWrites, closeAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { startNativeTestWriter } from "@/host/db/nativeWriter.testFixtures";
import {
  ExecutionCustodyJournal,
  controlledLaunchDigest,
  retirementOperationId,
} from "./ExecutionCustodyJournal";

let dir: string;
let journal: ExecutionCustodyJournal;
const proof = {
  executorConfirmed: true,
  kernelEmpty: true,
  resourcesJoined: true,
  launchEffectsFenced: true,
} as const;
const scopeKey = "native-claim";
const launch = { threadId: scopeKey };
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "native-claim-"));
  await startNativeTestWriter(join(dir, "state.sqlite"));
  journal = await ExecutionCustodyJournal.openManaged(
    {
      path: join(dir, "execution-custody.sqlite"),
      ownerGeneration: randomUUID(),
      writerGeneration: randomUUID(),
    },
    getAsyncDatabaseWrites()!,
  );
});
afterEach(async () => {
  journal?.close();
  await closeAsyncDatabaseWrites();
  rmSync(dir, { recursive: true, force: true });
});

it("fences a superseded projection without reopening the journal in Node", async () => {
  const operationId = randomUUID();
  await journal.admitControlledLaunch({ operationId, launch });
  expect(journal.hasActiveLaunch(operationId)).toBe(true);
  expect((await journal.readScopeClaim(scopeKey))?.executionGenerationId).toBe(operationId);
  const next = await ExecutionCustodyJournal.openManaged(
    {
      path: join(dir, "execution-custody.sqlite"),
      ownerGeneration: randomUUID(),
      writerGeneration: randomUUID(),
    },
    getAsyncDatabaseWrites()!,
  );
  try {
    expect(() => journal.isScopeBlocked(scopeKey)).toThrow(/superseded/);
    await expect(journal.readOperation(operationId)).rejects.toThrow(/superseded/);
    journal.close();
    expect(next.isScopeRecoveryBlocked(scopeKey)).toBe(true);
    expect(next.hasActiveLaunch(operationId)).toBe(true);
  } finally {
    next.close();
  }
});

async function executorLaunch() {
  const executorInstanceId = randomUUID();
  const incarnation = await journal.provisionExecutor({
    executorInstanceId,
    pipeEndpoint: "/tmp/test.sock",
    controlKey: "c".repeat(64),
  });
  await journal.registerExecutor({
    rootId: journal.authority.rootId,
    executorInstanceId,
    executorStoreId: randomUUID(),
    highestAcceptedEpoch: 0,
    highestAdmittedOperationSeq: 0,
    pid: 456,
    bootId: randomUUID(),
    creationTicks: "4321",
  });
  await journal.openExecutorEpoch({
    ...journal.authority,
    executorInstanceId,
    controllerIncarnation: incarnation,
  });
  const operationId = randomUUID();
  const { leaseId, operationSeq } = await journal.admitControlledLaunch(
    { operationId, launch },
    executorInstanceId,
  );
  return { operationId, identity: { executorInstanceId, leaseId, operationSeq } };
}

it("persists retirement identity and ignores stale exits and late starts", async () => {
  const operationId = randomUUID();
  const action = (
    kind: "completeLaunch" | "dispatchRetirement" | "markRetirementAmbiguous" | "markOwnerLost",
  ) => journal.transition({ action: kind, operationId });
  await journal.admitControlledLaunch({ operationId, launch });
  await action("completeLaunch");
  await journal.transition({ action: "observeScopeExit", operationId, scopeKey });
  expect((await journal.readClaim(operationId))?.state).toBe("exit_observed");
  await action("markOwnerLost");
  expect((await journal.readClaim(operationId))?.state).toBe("reconciling");
  await action("dispatchRetirement");
  expect(await journal.readOperation(retirementOperationId(operationId))).toMatchObject({
    requestDigest: controlledLaunchDigest({
      kind: "retire",
      launchId: operationId,
      executionGenerationId: operationId,
      scopeKey,
    }),
    state: "dispatching",
  });
  await expect(journal.transition({ action: "dispatchRetirement", operationId })).rejects.toThrow(
    /again/,
  );
  await action("markRetirementAmbiguous");
  await journal.transition({ action: "completeRetirement", operationId, proof });
  expect((await journal.getLaunchEvidence(operationId))?.outcome).toBe("retired");
  const next = randomUUID();
  await journal.admitControlledLaunch({ operationId: next, launch });
  await action("completeLaunch");
  await journal.transition({ action: "observeScopeExit", operationId, scopeKey });
  expect((await journal.readClaim(operationId))?.state).toBe("retired");
  expect((await journal.readClaim(next))?.state).toBe("dispatching");
  await journal.transition({ action: "observeScopeExit", operationId: next, scopeKey });
  expect((await journal.readOperation(next))?.state).toBe("ambiguous");
  expect((await journal.readClaim(next))?.state).toBe("reconciling");
});

async function verifyRetiredProcessIdentity(
  operationId: string,
  identity: { executorInstanceId: string; leaseId: string },
) {
  const processIdentity = {
    operationId,
    executorInstanceId: identity.executorInstanceId,
    leaseId: identity.leaseId,
    pid: 123,
    creationTicks: "999",
    jobName: "pgid:123",
    action: "recordExecutionIdentity",
  } as const;
  await journal.transition(processIdentity);
  await expect(journal.transition({ ...processIdentity, creationTicks: "2" })).rejects.toThrow(
    /identity conflict/,
  );
  expect((await journal.readClaim(operationId))?.creationTicks).toBe("999");
  await journal.transition({ action: "completeLaunch", operationId });
}

async function verifyConfirmedExecutorAdoption(
  operationId: string,
  evidence: Parameters<ExecutionCustodyJournal["completeExecutorAdoption"]>[1],
) {
  await journal.completeExecutorAdoption(operationId, evidence);
  expect(journal.isScopeRecoveryBlocked(scopeKey)).toBe(false);
}

it.each(["not-admitted", "not-attempted", "retired"] as const)(
  "records exact %s evidence with its sequence witness",
  async (outcome) => {
    const { operationId, identity } = await executorLaunch();
    if (outcome === "retired") await verifyRetiredProcessIdentity(operationId, identity);
    await journal.transition({ action: "dispatchRetirement", operationId });
    await expect(
      journal.transition({
        action: "completeExecutorRetirement",
        operationId,
        evidence: { ...proof, ...identity, leaseId: randomUUID() },
      }),
    ).rejects.toThrow(/identity/);
    expect((await journal.readClaim(operationId))?.state).toBe("retiring");
    if (outcome === "retired")
      await journal.transition({
        action: "completeExecutorRetirement",
        operationId,
        evidence: { ...proof, ...identity },
      });
    else
      await journal.transition({
        action:
          outcome === "not-admitted" ? "recordExecutorNotAdmitted" : "recordSupervisorNotAttempted",
        operationId,
        evidence: { ...identity, launchEffectsFenced: true },
      });
    expect((await journal.getLaunchEvidence(operationId))?.outcome).toBe(outcome);
    expect((await journal.readExecutorWitness())?.highestAdmittedOperationSeq).toBe(
      outcome === "not-attempted" ? 0 : identity.operationSeq,
    );
    expect(journal.isScopeBlocked(scopeKey)).toBe(false);
    await journal.transition({
      action: "recordExecutorOutcomeContradiction",
      operationId,
      identity,
      reported: outcome === "retired" ? "not-attempted" : "started",
      evidence: { detail: "different outcome" },
    });
    expect(journal.isScopeBlocked(scopeKey)).toBe(true);
    await expect(
      journal.admitControlledLaunch({ operationId: randomUUID(), launch }),
    ).rejects.toThrow(/quarantined/);
  },
);

it("native executor rejects a stale incarnation and durably blocks a conflicting identity", async () => {
  const executorInstanceId = randomUUID();
  const incarnation = await journal.provisionExecutor({
    executorInstanceId,
    pipeEndpoint: "/tmp/control.sock",
    controlKey: "d".repeat(64),
  });
  const instance = {
    executorInstanceId,
    executorStoreId: randomUUID(),
    rootId: journal.authority.rootId,
    highestAcceptedEpoch: 0,
    highestAdmittedOperationSeq: 0,
    pid: 17,
    creationTicks: "123",
    bootId: randomUUID(),
  };
  await journal.registerExecutor(instance);
  await expect(
    journal.openExecutorEpoch({
      ...journal.authority,
      executorInstanceId,
      controllerIncarnation: incarnation + 1,
    }),
  ).rejects.toThrow(/incarnation/i);
  expect(journal.isGloballyBlocked()).toBe(false);
  await expect(journal.registerExecutor({ ...instance, pid: 19 })).rejects.toThrow(
    "identity conflict",
  );
  expect(journal.isGloballyBlocked()).toBe(true);
});

it("native executor refuses to open before inventory and preserves the admission witness on rollback", async () => {
  const instance = {
    executorInstanceId: randomUUID(),
    executorStoreId: randomUUID(),
    rootId: journal.authority.rootId,
    highestAcceptedEpoch: 0,
    highestAdmittedOperationSeq: 3,
    pid: 17,
    bootId: randomUUID(),
  };
  await journal.registerExecutor(instance);
  await expect(
    journal.openExecutorEpoch({
      ...journal.authority,
      executorInstanceId: instance.executorInstanceId,
    }),
  ).rejects.toThrow(/inventory/i);
  await expect(
    journal.registerExecutor({ ...instance, highestAdmittedOperationSeq: 2 }),
  ).rejects.toThrow("rolled back");
  expect((await journal.readExecutorWitness())?.highestAdmittedOperationSeq).toBe(3);
  expect(journal.isGloballyBlocked()).toBe(true);
});

async function inventoryFixture() {
  const { operationId, identity } = await executorLaunch();
  const inventory = {
    ...journal.authority,
    executorInstanceId: identity.executorInstanceId,
    executorStoreId: (await journal.readExecutorWitness())!.executorStoreId,
    highestAcceptedEpoch: journal.authority.rootEpoch,
    highestAdmittedOperationSeq: identity.operationSeq,
  };
  const item = {
    operationId,
    executionGenerationId: operationId,
    operationSeq: identity.operationSeq,
    scopeKey,
    leaseId: identity.leaseId!,
    state: "retired" as const,
    pid: 418,
    creationTicks: "12345",
    jobName: "pgid:418",
    proof,
  };
  return { inventory, item };
}

it.each(["retired", "not-admitted"] as const)(
  "native inventory commits %s evidence and rejects a later lease substitution",
  async (state) => {
    const { inventory, item } = await inventoryFixture();
    const row =
      state === "retired"
        ? item
        : {
            ...item,
            state,
            pid: null,
            creationTicks: null,
            jobName: "pgid:0:" + item.operationId,
            proof: null,
          };
    const changed: unknown[] = [];
    journal.onCommitted((scopes) => changed.push(scopes));
    const receipt = await journal.reconcileExecutorInventory({ ...inventory, items: [row] });
    expect(state === "retired" ? receipt.retired : receipt.noEffect).toEqual([item.operationId]);
    expect(changed).toEqual([[scopeKey]]);
    expect(journal.isScopeBlocked(scopeKey)).toBe(false);
    await journal.reconcileExecutorInventory({ ...inventory, items: [row] });
    await expect(
      journal.reconcileExecutorInventory({
        ...inventory,
        items: [{ ...row, leaseId: randomUUID() }],
      }),
    ).rejects.toThrow("previously witnessed");
    expect(journal.isScopeBlocked(scopeKey)).toBe(true);
    expect(journal.isGloballyBlocked()).toBe(false);
  },
);

it("native inventory distinguishes missing known launches from gaps with no journal scope", async () => {
  const { inventory } = await inventoryFixture();
  await expect(journal.reconcileExecutorInventory({ ...inventory, items: [] })).rejects.toThrow(
    "does not cover",
  );
  expect(journal.isGloballyBlocked()).toBe(false);
  expect(journal.isScopeBlocked(scopeKey)).toBe(true);
  await expect(
    journal.reconcileExecutorInventory({ ...inventory, highestAdmittedOperationSeq: 2, items: [] }),
  ).rejects.toThrow("does not cover");
  expect(journal.isGloballyBlocked()).toBe(true);
});

it("native inventory rejects secrets before persisting evidence and quarantines duplicate identities", async () => {
  const { inventory, item } = await inventoryFixture();
  await expect(
    journal.reconcileExecutorInventory({
      ...inventory,
      items: [{ ...item, scopeKey: "c".repeat(64) }],
    }),
  ).rejects.toThrow("Invalid executor inventory evidence");
  expect((await journal.readExecutorWitness())?.highestAdmittedOperationSeq).toBe(0);
  expect((await journal.readClaim(item.operationId))?.state).toBe("dispatching");
  await expect(
    journal.reconcileExecutorInventory({
      ...inventory,
      items: [item, { ...item, scopeKey: "duplicate" }],
    }),
  ).rejects.toThrow("duplicate identities");
  expect(await journal.recoveryBlockedThreadIds()).toEqual(["duplicate", scopeKey]);
  expect(journal.isScopeBlocked("duplicate")).toBe(true);
  expect(journal.isScopeBlocked(scopeKey)).toBe(true);
  expect(journal.isGloballyBlocked()).toBe(false);
});

it.each(["confirmed", "ambiguous", "unchanged"] as const)(
  "native re-adoption rotates only the confirmed lease (%s)",
  async (mode) => {
    const { inventory, item } = await inventoryFixture();
    const { pid, creationTicks, jobName, executionGenerationId } = item;
    const { executorInstanceId, executorStoreId } = inventory;
    await journal.transition({
      action: "recordExecutionIdentity",
      operationId: item.operationId,
      executorInstanceId,
      leaseId: item.leaseId,
      pid,
      creationTicks,
      jobName,
    });
    await journal.transition({ action: "completeLaunch", operationId: item.operationId });
    await journal.transition({ action: "markOwnerLost", operationId: item.operationId });
    const orphan = { ...item, state: "orphaned" as const, proof: null, remainingLeaseMs: 30000 };
    const receipt = await journal.reconcileExecutorInventory({ ...inventory, items: [orphan] });
    expect(receipt.unresolved).toEqual([executionGenerationId]);
    const operationId = randomUUID(),
      leaseId = randomUUID(),
      controllerIncarnation = 1;
    const input = {
      operationId,
      executionGenerationId,
      scopeKey,
      launchDigest: controlledLaunchDigest(launch),
      executorInstanceId,
      executorStoreId,
      leaseId,
      controllerIncarnation,
      request: { cols: 80 },
    };
    await expect(
      journal.prepareExecutorAdoption({ ...input, leaseId: item.leaseId }),
    ).rejects.toThrow(/fresh/);
    await journal.prepareExecutorAdoption(input);
    await journal.prepareExecutorAdoption(input);
    await expect(
      journal.prepareExecutorAdoption({ ...input, request: { cols: 81 } }),
    ).rejects.toThrow(/identity conflict/);
    const operationSeq = await journal.dispatchExecutorAdoption(operationId);
    expect(operationSeq).toBe(2);
    await expect(journal.dispatchExecutorAdoption(operationId)).rejects.toThrow(/dispatch/);
    const evidence = {
      ...journal.authority,
      executorInstanceId,
      executorStoreId,
      executionGenerationId,
      operationSeq,
      leaseId,
      controllerIncarnation,
      pid,
      creationTicks,
      jobName,
      executorConfirmed: true,
      wasOrphaned: true,
      leaseUnexpiredAtCommit: true,
    } as const;
    await expect(
      journal.completeExecutorAdoption(operationId, { ...evidence, pid: 999 }),
    ).rejects.toThrow(/does not match/);
    expect((await journal.readClaim(executionGenerationId))?.leaseId).toBe(item.leaseId);
    if (mode === "confirmed") await verifyConfirmedExecutorAdoption(operationId, evidence);
    else {
      await journal.markExecutorAdoptionAmbiguous(operationId);
      const rotationApplied = mode === "ambiguous";
      await journal.reconcileExecutorInventory({
        ...inventory,
        highestAdmittedOperationSeq: rotationApplied ? operationSeq : item.operationSeq,
        items: [{ ...orphan, leaseId: rotationApplied ? leaseId : item.leaseId }],
      });
      await journal.resolveExecutorAdoption(operationId, { ...evidence, rotationApplied });
    }
    expect(await journal.readClaim(executionGenerationId)).toMatchObject({
      state: mode === "confirmed" ? "running" : "reconciling",
      leaseId: mode === "unchanged" ? item.leaseId : leaseId,
    });
    expect((await journal.readOperation(operationId))?.state).toBe(
      mode === "unchanged" ? "failed" : "completed",
    );
    expect((await journal.readExecutorWitness())?.highestAdmittedOperationSeq).toBe(
      mode === "unchanged" ? 1 : 2,
    );
  },
);

it("native recovery snapshot ignores global admission blocks without an affected thread", async () => {
  const { inventory } = await inventoryFixture();
  expect(await journal.recoveryBlockedThreadIds()).toEqual([]);
  await journal.reportBarrierConflict(inventory.executorInstanceId, {
    ...inventory,
    executorStoreId: randomUUID(),
  });
  expect(journal.isGloballyBlocked()).toBe(true);
  expect(await journal.recoveryBlockedThreadIds()).toEqual([]);
});
