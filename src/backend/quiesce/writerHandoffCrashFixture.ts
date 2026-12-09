/**
 * Crash fixture for the writer-handoff journal. It acquires the real data
 * fence, records the requested phase, fsyncs a marker, and waits to be killed.
 *
 * Never imported by a production entry point; the journal crash test bundles
 * it with esbuild and kills it at each phase boundary.
 */
import { closeSync, fsyncSync, openSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { HostDataFence } from "@/backend/ownership/hostDataFence";
import {
  advanceWriterHandoff,
  prepareWriterHandoff,
  type WriterHandoffEvidence,
  type WriterHandoffPhase,
} from "@/host/db/writerHandoffJournal";

const [dataRoot, profileNamespace, fencePath, phase, markerPath] = process.argv.slice(2);
if (!dataRoot || !profileNamespace || !fencePath || !phase || !markerPath) {
  throw new Error("Missing writer-handoff crash fixture arguments.");
}

const root = { dataRoot, profileNamespace };
const transitionId = randomUUID();
const source = {
  implementation: "typescript" as const,
  ownerGeneration: randomUUID(),
  schemaVersion: 84,
  registryDigest: "81c37286e54fe75fd6b94d5221da0fb9bf559d753b8b06b91c7e7f654f2fa096",
};
const evidence: WriterHandoffEvidence = {
  checkpointed: true,
  writersClosed: true,
  readersClosed: true,
  runtimeQueueEmpty: true,
  controlQueueEmpty: true,
  sidecarsAbsent: true,
};
const target = {
  implementation: "rust" as const,
  probeVersion: "0.1.0",
  registryDigest: source.registryDigest,
};

const fence = HostDataFence.acquire(fencePath);
prepareWriterHandoff(root, { transitionId, source });
const requested = phase as WriterHandoffPhase;
if (requested !== "prepared") {
  if (requested === "aborted") {
    advanceWriterHandoff(root, { transitionId, phase: "aborted", note: "fixture abort" });
  } else {
    advanceWriterHandoff(root, { transitionId, phase: "quiesced", evidence });
    if (requested !== "quiesced") {
      advanceWriterHandoff(root, { transitionId, phase: "validated", target });
      if (requested === "completed") {
        advanceWriterHandoff(root, { transitionId, phase: "completed", target, evidence });
      }
    }
  }
}

const descriptor = openSync(markerPath, "a");
try {
  writeSync(descriptor, `${phase}\n`);
  fsyncSync(descriptor);
} finally {
  closeSync(descriptor);
}
void fence;
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
