import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { HostDataFence } from "@/backend/ownership/hostDataFence";
import {
  advanceWriterHandoff,
  assertWriterHandoffAllowsSourceOpen,
  assertWriterHandoffAllowsTargetOpen,
  prepareWriterHandoff,
  readWriterHandoffJournal,
  recoverWriterHandoff,
  WriterHandoffJournalError,
  WriterHandoffRefusedError,
  type WriterHandoffEvidence,
  type WriterHandoffPhase,
} from "@/host/db/writerHandoffJournal";

const FIXTURE = resolve("src/backend/quiesce/writerHandoffCrashFixture.ts");
const PHASES: readonly WriterHandoffPhase[] = [
  "prepared",
  "quiesced",
  "validated",
  "completed",
  "aborted",
];

const source = {
  implementation: "typescript" as const,
  ownerGeneration: randomUUID(),
  schemaVersion: 83,
  registryDigest: "88754d9ede1aa6ae08b8deb7b4656782e7103cc2f209b521e3a022b063c26c8d",
};
const target = {
  implementation: "rust" as const,
  probeVersion: "0.1.0",
  registryDigest: source.registryDigest,
};
const evidence: WriterHandoffEvidence = {
  checkpointed: true,
  writersClosed: true,
  readersClosed: true,
  runtimeQueueEmpty: true,
  controlQueueEmpty: true,
  sidecarsAbsent: true,
};

let bundleDirectory: string;
let fixturePath: string;
let rootDir: string;
let child: ChildProcess | undefined;

beforeAll(async () => {
  mkdirSync(resolve("tmp"), { recursive: true });
  bundleDirectory = mkdtempSync(resolve("tmp/writer-handoff-fixture-"));
  fixturePath = join(bundleDirectory, "writerHandoffCrashFixture.mjs");
  await build({
    entryPoints: [FIXTURE],
    outfile: fixturePath,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    alias: { "@": resolve("src") },
    target: "node26",
  });
});

afterAll(() => rmSync(bundleDirectory, { recursive: true, force: true }));

afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
  child = undefined;
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

describe("writer-handoff journal", () => {
  it("moves monotonically and refuses source opens after target validation", () => {
    rootDir = mkdtempSync(resolve("tmp/writer-handoff-journal-"));
    const root = { dataRoot: rootDir, profileNamespace: "test-profile" };
    const transitionId = randomUUID();
    prepareWriterHandoff(root, { transitionId, source });
    expect(readWriterHandoffJournal(root)?.transitions).toHaveLength(1);
    expect(() => assertWriterHandoffAllowsTargetOpen(root, transitionId)).toThrow(
      /only after quiesce/u,
    );
    expect(() => advanceWriterHandoff(root, { transitionId, phase: "validated", target })).toThrow(
      /cannot move from prepared to validated/u,
    );
    advanceWriterHandoff(root, { transitionId, phase: "quiesced", evidence });
    expect(() => assertWriterHandoffAllowsTargetOpen(root, transitionId)).not.toThrow();
    assertWriterHandoffAllowsSourceOpen(root);
    advanceWriterHandoff(root, { transitionId, phase: "validated", target });
    expect(recoverWriterHandoff(root).kind).toBe("refuse");
    expect(() => assertWriterHandoffAllowsSourceOpen(root)).toThrow(/refuses a source open/u);
    advanceWriterHandoff(root, { transitionId, phase: "completed", target });
    expect(recoverWriterHandoff(root).kind).toBe("target-owns");
    expect(() => assertWriterHandoffAllowsSourceOpen(root)).toThrow(/target owns/u);
    expect(() => prepareWriterHandoff(root, { transitionId: randomUUID(), source })).not.toThrow();
  });

  it("refuses malformed and future journals without rewriting them", () => {
    rootDir = mkdtempSync(resolve("tmp/writer-handoff-journal-"));
    const root = { dataRoot: rootDir, profileNamespace: "test-profile" };
    const path = join(rootDir, "writer-handoff.json");
    writeFileSync(path, '{"formatVersion":99}\n');
    expect(() => readWriterHandoffJournal(root)).toThrow(WriterHandoffJournalError);
    expect(readFileSync(path, "utf8")).toBe('{"formatVersion":99}\n');
    writeFileSync(path, "not json\n");
    expect(() => readWriterHandoffJournal(root)).toThrow(/not valid JSON/u);
    writeFileSync(
      path,
      `${JSON.stringify({
        formatVersion: 1,
        profileNamespace: "other",
        dataRoot: rootDir,
        transitions: [],
      })}\n`,
    );
    expect(() => readWriterHandoffJournal(root)).toThrow(/does not match/u);
  });

  it("refuses a second prepared transition while one is non-terminal", () => {
    rootDir = mkdtempSync(resolve("tmp/writer-handoff-journal-"));
    const root = { dataRoot: rootDir, profileNamespace: "test-profile" };
    prepareWriterHandoff(root, { transitionId: randomUUID(), source });
    expect(() => prepareWriterHandoff(root, { transitionId: randomUUID(), source })).toThrow(
      WriterHandoffRefusedError,
    );
  });

  for (const phase of PHASES) {
    it(`recovers exactly-one-owner-or-refusal after a kill at ${phase}`, async () => {
      rootDir = mkdtempSync(resolve("tmp/writer-handoff-crash-"));
      const fencePath = join(rootDir, "state.host-data.sqlite");
      const markerPath = join(rootDir, "marker");
      child = spawn(
        process.execPath,
        [fixturePath, rootDir, "test-profile", fencePath, phase, markerPath],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
      let stderr = "";
      child.stderr?.on("data", (part) => {
        stderr += String(part);
      });
      const exit = once(child, "exit");
      const deadline = Date.now() + 30_000;
      while (!readFileSafe(markerPath)) {
        if (child.exitCode !== null || child.signalCode !== null)
          throw new Error(`fixture exited before the marker: ${stderr}`);
        if (Date.now() > deadline) throw new Error(`fixture timed out: ${stderr}`);
        await new Promise((wait) => setTimeout(wait, 25));
      }
      // While the fixture lives it holds the fence: a second owner refuses.
      expect(() => HostDataFence.acquire(fencePath)).toThrow(/still held/u);
      child.kill("SIGKILL");
      await exit;
      child = undefined;
      // After the kill, exactly one successor can take custody.
      const fence = HostDataFence.acquire(fencePath);
      expect(() => HostDataFence.acquire(fencePath)).toThrow(/still held/u);
      fence.release();
      const successor = HostDataFence.acquire(fencePath);
      successor.release();

      const root = { dataRoot: rootDir, profileNamespace: "test-profile" };
      const journal = readWriterHandoffJournal(root);
      expect(journal?.transitions.at(-1)?.phase).toBe(phase);
      const recovery = recoverWriterHandoff(root);
      const expectedKind =
        phase === "validated"
          ? "refuse"
          : phase === "completed"
            ? "target-owns"
            : "source-may-open";
      expect(recovery.kind).toBe(expectedKind);
      const sourceOpen = (() => {
        try {
          assertWriterHandoffAllowsSourceOpen(root);
          return "allowed";
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      })();
      expect(sourceOpen).toMatch(
        phase === "validated"
          ? /refuses a source open/u
          : phase === "completed"
            ? /target owns/u
            : "allowed",
      );
    });
  }
});

function readFileSafe(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}
