import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  EXECD_HELPER_VERSION,
  EXECD_SERVICE_HELPER_VERSION,
  EXECD_SERVICE_PROTOCOL_VERSION,
  execdExecutionIdentitySchema,
  execdServiceReplySchema,
  execdServiceRequestSchema,
  parseExecdServiceReply,
} from "./execd";

const rootId = randomUUID();
const authorityInstanceId = randomUUID();
const operationId = randomUUID();
const service = { v: EXECD_SERVICE_PROTOCOL_VERSION, serviceNonce: "a".repeat(48), rootId };
const authority = { rootEpoch: 5, authorityInstanceId };
const execution = {
  operationId,
  operationSeq: 3,
  executionGenerationId: operationId,
  leaseId: randomUUID(),
  streamGenerationId: 1,
};

describe("executor service v2 contracts", () => {
  it("requires scoped operation sequence and generation identity for a start", () => {
    const start = {
      ...service,
      ...authority,
      ...execution,
      type: "start",
      scopeKey: "thread",
      command: "cmd.exe",
      args: [],
      cwd: "C:\\repo",
      env: {},
      cols: 80,
      rows: 24,
    };
    expect(execdServiceRequestSchema.safeParse(start).success).toBe(true);
    for (const invalid of [
      { ...start, v: 1 },
      { ...start, serviceNonce: "A".repeat(48) },
      { ...start, operationSeq: 0 },
      { ...start, operationSeq: Number.MAX_SAFE_INTEGER + 1 },
      { ...start, scopeKey: "thread\0other" },
      { ...start, executionGenerationId: randomUUID() },
      { ...start, streamGenerationId: 2 },
      { ...start, unexpected: true },
    ])
      expect(execdServiceRequestSchema.safeParse(invalid).success).toBe(false);
    expect(
      execdExecutionIdentitySchema.safeParse({
        operationId,
        operationSeq: execution.operationSeq,
        executionGenerationId: operationId,
        leaseId: execution.leaseId,
        scopeKey: "thread",
      }).success,
    ).toBe(true);
  });

  it("requires the service capabilities and inventory admission witness", () => {
    const ready = {
      ...service,
      type: "service-ready",
      executorVersion: EXECD_SERVICE_HELPER_VERSION,
      protocolVersion: EXECD_SERVICE_PROTOCOL_VERSION,
      platform: "win32",
      arch: "x64",
      executorInstanceId: randomUUID(),
      executorStoreId: randomUUID(),
      pid: 123,
      bootId: randomUUID(),
      highestAcceptedEpoch: 4,
      highestAdmittedOperationSeq: 3,
      capabilities: [
        "windows-conpty-v2",
        "executor-inventory-v2",
        "epoch-barrier-v1",
        "named-job-custody-v1",
      ],
    };
    expect(execdServiceReplySchema.safeParse(ready).success).toBe(true);
    expect(
      execdServiceReplySchema.safeParse({
        ...ready,
        capabilities: ready.capabilities.map((value) =>
          value === "executor-inventory-v2" ? "executor-inventory-v1" : value,
        ),
      }).success,
    ).toBe(false);
    expect(execdServiceReplySchema.safeParse({ ...ready, capabilities: [] }).success).toBe(false);
    expect(execdServiceReplySchema.safeParse({ ...ready, protocolVersion: 1 }).success).toBe(false);
    expect(
      execdServiceReplySchema.safeParse({ ...ready, executorVersion: EXECD_HELPER_VERSION })
        .success,
    ).toBe(false);
    const barrier = {
      ...service,
      ...authority,
      type: "epoch-barrier",
      executorStoreId: ready.executorStoreId,
      highestAcceptedEpoch: 4,
      highestAdmittedOperationSeq: 3,
      items: [],
    };
    expect(execdServiceReplySchema.safeParse(barrier).success).toBe(true);
    expect(
      execdServiceReplySchema.safeParse({
        ...barrier,
        items: [
          {
            operationId,
            executionGenerationId: operationId,
            operationSeq: 3,
            leaseId: execution.leaseId,
            scopeKey: "thread",
            state: "not-admitted",
            pid: null,
            creationTicks: null,
            jobName: `Local\\poracode-execd-${rootId}-${operationId}`,
            proof: null,
          },
        ],
      }).success,
    ).toBe(true);
    const missingWitness = Object.fromEntries(
      Object.entries(barrier).filter(([key]) => key !== "highestAdmittedOperationSeq"),
    );
    expect(execdServiceReplySchema.safeParse(missingWitness).success).toBe(false);
    expect(
      execdServiceReplySchema.safeParse({ ...barrier, items: Array(4097).fill({}) }).success,
    ).toBe(false);
  });

  it("rejects duplicate keys, invalid UTF-8 and oversized frames before schema admission", () => {
    const barrier = {
      ...service,
      ...authority,
      type: "epoch-barrier",
      executorStoreId: randomUUID(),
      highestAcceptedEpoch: 4,
      highestAdmittedOperationSeq: 3,
      items: [],
    };
    const encoder = new TextEncoder();
    const json = JSON.stringify(barrier);
    expect(parseExecdServiceReply(encoder.encode(json))).toEqual(barrier);
    expect(() =>
      parseExecdServiceReply(
        encoder.encode(json.replace('"rootEpoch":5', '"rootEpoch":5,"rootEpoch":5')),
      ),
    ).toThrow(/duplicate/u);
    expect(() => parseExecdServiceReply(new Uint8Array([0xff]))).toThrow(/encoded data|utf-8/iu);
    expect(() => parseExecdServiceReply(new Uint8Array(1024 * 1024))).toThrow(/too large/u);
  });
});
