import { closeSync, fsyncSync, openSync, writeSync } from "node:fs";
import { ExecutionCustodyJournal, type FaultPoint } from "./ExecutionCustodyJournal";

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
  durableWrite(markerPath!, point);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

const journal = ExecutionCustodyJournal.open({
  path,
  ownerGeneration: "1f4b588e-0000-4000-8000-000000000001",
  writerGeneration: "1f4b588e-0000-4000-8000-000000000002",
  fault: (point: FaultPoint) => park(point),
});
journal.prepareControlledLaunch({ operationId: launchId, launch });
journal.markLaunchDispatching(launchId);
durableWrite(effectPath, "launch\n");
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
