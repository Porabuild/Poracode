import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { ExecutionCustodyJournal, type FaultPoint } from "./ExecutionCustodyJournal.testFixtures";

const [path, effectPath, markerPath, faultPoint] = process.argv.slice(2);
if (!path || !effectPath || !markerPath || !faultPoint) throw new Error("Missing fixture argument");
const launchId = "1f4b588e-0000-4000-8000-000000000003";
const launch = { threadId: "thread-a", command: "fixture", env: { TOKEN: "fixture-secret" } };

function durableWrite(file: string, value: string): void {
  const descriptor = openSync(file, "a");
  try {
    writeSync(descriptor, value);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function park(point: string): void {
  if (faultPoint !== point) return;
  // The parent kills us as soon as this marker appears. Publish the completed
  // write atomically so it can never observe a newly created, empty file.
  const pending = markerPath + ".pending";
  durableWrite(pending, point);
  renameSync(pending, markerPath!);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

const journal = ExecutionCustodyJournal.open({
  path,
  ownerGeneration: "1f4b588e-0000-4000-8000-000000000001",
  writerGeneration: "1f4b588e-0000-4000-8000-000000000002",
  fault: (point: FaultPoint) => park(point),
});
if (faultPoint === "before-inventory-commit" || faultPoint === "after-inventory-commit") {
  const executorInstanceId = "1f4b588e-0000-4000-8000-000000000006";
  const executorStoreId = "1f4b588e-0000-4000-8000-000000000010";
  const lines = readFileSync(effectPath, "utf8").split("\n");
  const leaseId = lines[1]!.slice("lease:".length);
  const operationSeq = Number(lines[2]!.slice("seq:".length));
  const pid = Number(lines[3]!.slice("pid:".length));
  const creationTicks = lines[4]!.slice("ticks:".length);
  const jobName = lines[5]!.slice("job:".length);
  journal.recordExecutorInstance({
    rootId: journal.authority.rootId,
    executorInstanceId,
    executorStoreId,
    highestAcceptedEpoch: 1,
    highestAdmittedOperationSeq: 1,
    pid: process.pid,
    bootId: "1f4b588e-0000-4000-8000-000000000007",
  });
  journal.reconcileInventory({
    rootId: journal.authority.rootId,
    rootEpoch: journal.authority.rootEpoch,
    authorityInstanceId: journal.authority.authorityInstanceId,
    executorInstanceId,
    executorStoreId,
    highestAcceptedEpoch: 1,
    highestAdmittedOperationSeq: 1,
    items: [
      {
        executionGenerationId: launchId,
        operationId: launchId,
        operationSeq,
        scopeKey: launch.threadId,
        leaseId,
        state: "retired",
        pid,
        creationTicks,
        jobName,
        proof: {
          executorConfirmed: true,
          kernelEmpty: true,
          resourcesJoined: true,
          launchEffectsFenced: true,
        },
      },
    ],
  });
  journal.close();
  process.exit(0);
}
const r2 = faultPoint.startsWith("r2-");
const executorInstanceId = "1f4b588e-0000-4000-8000-000000000005";
if (r2) {
  const instance = {
    rootId: journal.authority.rootId,
    executorInstanceId,
    pid: process.pid,
    bootId: "1f4b588e-0000-4000-8000-000000000007",
    executorStoreId: "1f4b588e-0000-4000-8000-000000000010",
    highestAdmittedOperationSeq: 0,
  };
  journal.recordExecutorInstance({ ...instance, highestAcceptedEpoch: 0 });
  journal.confirmExecutorEpochOpened({ ...journal.authority, executorInstanceId });
}
const prepared = journal.prepareControlledLaunch({ operationId: launchId, launch });
journal.markLaunchDispatching(launchId, r2 ? executorInstanceId : undefined);
park("r2-before-effect");
durableWrite(effectPath, "launch\n");
if (r2) {
  durableWrite(
    effectPath,
    `lease:${prepared.claim.leaseId}\nseq:${journal.getOperation(launchId)!.operationSeq}\npid:4321\nticks:132741234567890123\njob:Local\\poracode-execd-${journal.authority.rootId}-${launchId}\n`,
  );
  park("r2-after-executor-identity");
  journal.recordExecutionIdentity({
    operationId: launchId,
    executorInstanceId,
    leaseId: prepared.claim.leaseId!,
    pid: 4321,
    creationTicks: "132741234567890123",
    jobName: `Local\\poracode-execd-${journal.authority.rootId}-${launchId}`,
  });
  park("r2-after-identity");
}
park("after-launch-effect");
journal.acknowledgeLaunch(launchId);
park("after-launch-ack");
journal.completeLaunch(launchId);
journal.prepareRetirement(launchId);
journal.markRetirementDispatching(launchId);
park("during-retirement");
durableWrite(effectPath, "retire\n");
park("after-retirement-effect");
journal.acknowledgeRetirement(launchId);
journal.completeRetirement(launchId, {
  executorConfirmed: true,
  kernelEmpty: true,
  resourcesJoined: true,
  launchEffectsFenced: true,
});
journal.close();
