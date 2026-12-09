import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { EXECD_SERVICE_PROTOCOL_VERSION, type ExecdServiceReply } from "@/shared/contracts/execd";
import type { ExecdExecutorService } from "./execdExecutorService";
import { ExecdFinalRecordCollector } from "./execdFinalRecordCollector";

type OutputFrame = Extract<ExecdServiceReply, { executionGenerationId: string; type: "output" }>;

const operationId = randomUUID();
const generation = randomUUID();
const leaseId = randomUUID();
const streamGenerationId = randomUUID();
const rootId = randomUUID();

function harness(startByte: number, finalToByte: number, exitCode = 3) {
  const fail = vi.fn<(error: Error) => void>();
  const forgetCollector =
    vi.fn<(executionGenerationId: string, collector: ExecdFinalRecordCollector) => void>();
  const service = { fail, forgetCollector } as unknown as ExecdExecutorService;
  const collector = new ExecdFinalRecordCollector(service, {
    execution: {
      operationId,
      operationSeq: 4,
      executionGenerationId: generation,
      leaseId,
      scopeKey: "thread-1",
    },
    rootId,
    streamGenerationId,
    startByte,
    finalToByte,
    exitCode,
  });
  const text: string[] = [];
  const commits: number[] = [];
  const exits: number[] = [];
  collector.onData((chunk) => {
    text.push(chunk);
    commits.push(collector.streamCommit().highWaterByte);
  });
  collector.onExit((event) => exits.push(event.exitCode));
  return { collector, fail, forgetCollector, text, commits, exits };
}

function outputFrame(fromByte: number, bytes: Buffer): OutputFrame {
  return {
    v: EXECD_SERVICE_PROTOCOL_VERSION,
    rootId,
    operationId,
    operationSeq: 4,
    executionGenerationId: generation,
    leaseId,
    streamGenerationId,
    type: "output",
    fromByte,
    toByte: fromByte + bytes.length,
    data: bytes.toString("base64"),
  } as OutputFrame;
}

describe("ExecdFinalRecordCollector", () => {
  it("decodes replay through streamCommit boundaries and surfaces the final exit", () => {
    const h = harness(4, 14);
    h.collector.receive(outputFrame(4, Buffer.from("hello")));
    h.collector.receive(outputFrame(9, Buffer.from(" tail")));
    expect(h.text.join("")).toBe("hello tail");
    expect(h.commits).toEqual([9, 14]);
    expect(h.collector.streamCommit()).toEqual({
      executionGenerationId: generation,
      streamGenerationId,
      scopeKey: "thread-1",
      rootId,
      highWaterByte: 14,
    });
    expect(h.exits).toEqual([3]);
    expect(h.forgetCollector).toHaveBeenCalledWith(generation, h.collector);
    expect(h.fail).not.toHaveBeenCalled();
  });

  it("ignores duplicate replay frames without duplicating text", () => {
    const h = harness(4, 14);
    h.collector.receive(outputFrame(4, Buffer.from("hello")));
    h.collector.receive(outputFrame(4, Buffer.from("hello")));
    h.collector.receive(outputFrame(9, Buffer.from(" tail")));
    expect(h.text.join("")).toBe("hello tail");
    expect(h.commits).toEqual([9, 14]);
    expect(h.fail).not.toHaveBeenCalled();
  });

  it("collects a complete UTF-8 final range starting at finalFromByte", () => {
    const bytes = Buffer.from("é!", "utf8");
    const h = harness(0, bytes.length);
    h.collector.receive(outputFrame(0, bytes.subarray(0, 1)));
    expect(h.text.join("")).toBe("");
    expect(h.commits).toEqual([]);
    h.collector.receive(outputFrame(1, bytes.subarray(1)));
    expect(h.text.join("")).toBe("é!");
    expect(h.commits).toEqual([bytes.length]);
    expect(h.exits).toEqual([3]);
  });

  it("ignores frames from a different launch", () => {
    const h = harness(4, 14);
    const foreign = { ...outputFrame(4, Buffer.from("hello")), operationSeq: 99 } as OutputFrame;
    expect(h.collector.matches(foreign)).toBe(false);
    h.collector.receive(foreign);
    expect(h.text.join("")).toBe("");
    expect(h.fail).not.toHaveBeenCalled();
  });
});
