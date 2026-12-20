import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  EXECD_FRAME_MAX_BYTES,
  EXECD_SERVICE_HELPER_VERSION,
  EXECD_SERVICE_PROTOCOL_VERSION,
  execdExecutionIdentitySchema,
  execdRecoveryRequestSchema,
  execdRecoveryReplySchema,
  execdProvisioningSchema,
  execdServiceReplySchema,
  execdServiceRequestSchema,
  parseExecdServiceReply,
} from "./execd";
import { execdManifestSchema } from "./execdArtifact";
import { execdControlRequestSchema } from "@/shared/execdControl";

const rootId = randomUUID();
const executorInstanceId = randomUUID();
const executorStoreId = randomUUID();
const authorityInstanceId = randomUUID();
const operationId = randomUUID();
const service = { v: EXECD_SERVICE_PROTOCOL_VERSION, rootId };
const authority = { rootEpoch: 5, authorityInstanceId };
const execution = {
  operationId,
  operationSeq: 3,
  executionGenerationId: operationId,
  leaseId: randomUUID(),
  streamGenerationId: randomUUID(),
};
const pipeEndpoint = `\\\\.\\pipe\\poracode-execd-${rootId}-${executorInstanceId}`;
const provisioning = {
  rootId,
  executorInstanceId,
  pipeEndpoint,
  controlKey: "a".repeat(64),
  protocolVersion: EXECD_SERVICE_PROTOCOL_VERSION,
  storeMode: "open",
};
const capabilities = [
  "windows-conpty-v2",
  "executor-inventory-v2",
  "epoch-barrier-v1",
  "named-job-custody-v1",
  "named-pipe-custody-v1",
  "mutual-hmac-v1",
  "lease-renewal-v1",
  "execution-readoption-v1",
  "stream-writeback-v1",
];
const bootEvidence = {
  pid: 123,
  creationTicks: "132741234567890001",
  bootId: randomUUID(),
  highestAcceptedEpoch: 4,
  highestAdmittedOperationSeq: 3,
  capabilities,
};
const challenge = {
  type: "server-challenge",
  executorInstanceId,
  executorStoreId,
  executorVersion: EXECD_SERVICE_HELPER_VERSION,
  pipeEndpoint,
  protocolVersion: EXECD_SERVICE_PROTOCOL_VERSION,
  serverNonce: "b".repeat(48),
  ...bootEvidence,
};
const connect = {
  type: "connect",
  rootId,
  executorInstanceId,
  protocolVersion: EXECD_SERVICE_PROTOCOL_VERSION,
  clientNonce: "c".repeat(48),
  ...authority,
  incarnation: 2,
  clientProof: "d".repeat(64),
};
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
const readopt = {
  ...service,
  ...authority,
  ...execution,
  operationId: randomUUID(),
  operationSeq: 4,
  streamGenerationId: randomUUID(),
  type: "readopt",
  executorInstanceId,
  executorStoreId,
  pid: 123,
  creationTicks: "123456",
  incarnation: 2,
  newLeaseId: randomUUID(),
  committedHighWaterByte: 105,
  preservedStreamGenerationId: randomUUID(),
};
const item = {
  operationId,
  operationSeq: 3,
  executionGenerationId: operationId,
  leaseId: execution.leaseId,
  scopeKey: "thread",
  state: "orphaned",
  pid: 123,
  creationTicks: "123456",
  jobName: `Local\\poracode-execd-${rootId}-${operationId}`,
  remainingLeaseMs: 20_000,
  exitCode: null,
  finalFromByte: null,
  finalToByte: null,
  proof: null,
};
const inventory = {
  executorStoreId,
  highestAcceptedEpoch: 4,
  highestAdmittedOperationSeq: 3,
  items: [item],
};
const readopted = {
  ...service,
  ...execution,
  operationId: readopt.operationId,
  operationSeq: readopt.operationSeq,
  leaseId: readopt.newLeaseId,
  streamGenerationId: readopt.streamGenerationId,
  type: "readopted",
  retainedFromByte: 110,
  retainedToByte: 120,
  disconnectByte: 100,
  replayFromByte: 110,
  continuity: "replaced",
  highestInputSeq: 5,
  cols: 80,
  rows: 24,
};
const encoder = new TextEncoder();

describe("executor service v4 contracts", () => {
  it("round-trips the one-shot provisioning frame and rejects invalid identities or keys", () => {
    expect(execdProvisioningSchema.parse(JSON.parse(JSON.stringify(provisioning)))).toEqual(
      provisioning,
    );
    for (const invalid of [
      { ...provisioning, protocolVersion: 2 },
      { ...provisioning, controlKey: "A".repeat(64) },
      { ...provisioning, controlKey: "a".repeat(62) },
      { ...provisioning, executorInstanceId: randomUUID() },
      { ...provisioning, pipeEndpoint: "other" },
      { ...provisioning, storeMode: "replace" },
      { ...provisioning, unexpected: true },
    ])
      expect(execdProvisioningSchema.safeParse(invalid).success).toBe(false);
  });

  it("round-trips all service requests including connect, readopt and renew", () => {
    const requests = [
      connect,
      { ...service, ...authority, type: "open" },
      { ...service, ...authority, type: "inventory" },
      start,
      readopt,
      { ...service, ...execution, type: "renew" },
      { ...service, ...execution, type: "output-ack", committedHighWaterByte: 105 },
      { ...service, ...execution, type: "collect-final", committedHighWaterByte: 105 },
      { ...service, ...execution, type: "input", inputSeq: 1, data: "YQ==" },
      { ...service, ...execution, type: "resize", cols: 80, rows: 24 },
      ...["pause", "resume", "clear", "close"].map((type) => ({ ...service, ...execution, type })),
      { ...service, ...authority, type: "shutdown" },
    ];
    for (const frame of requests)
      expect(execdServiceRequestSchema.parse(JSON.parse(JSON.stringify(frame)))).toEqual(frame);
  });

  it("fences handshake, launch, readoption, and lease identities", () => {
    for (const invalid of [
      { ...connect, protocolVersion: 2 },
      { ...connect, clientNonce: "C".repeat(48) },
      { ...connect, clientProof: "d".repeat(63) },
      { ...connect, incarnation: 0 },
      { ...connect, incarnation: Number.MAX_SAFE_INTEGER + 1 },
      { ...start, v: 2 },
      { ...start, operationSeq: 0 },
      { ...start, scopeKey: "thread\0other" },
      { ...start, executionGenerationId: randomUUID() },
      { ...start, streamGenerationId: 1 },
      { ...start, serviceNonce: "a".repeat(48) },
      { ...start, unexpected: true },
      { ...readopt, incarnation: 0 },
      { ...readopt, newLeaseId: readopt.leaseId },
      { ...readopt, creationTicks: "0" },
    ])
      expect(execdServiceRequestSchema.safeParse(invalid).success).toBe(false);
    expect(readopt.operationId).not.toBe(readopt.executionGenerationId);
    expect(execdServiceRequestSchema.safeParse(readopt).success).toBe(true);
    expect(
      execdExecutionIdentitySchema.safeParse({
        operationId: readopt.operationId,
        operationSeq: readopt.operationSeq,
        executionGenerationId: readopt.executionGenerationId,
        leaseId: readopt.leaseId,
        scopeKey: "thread",
      }).success,
    ).toBe(true);
  });

  it("round-trips every service reply through the duplicate-aware parser", () => {
    const replies = [
      {
        ...service,
        type: "service-ready",
        executorVersion: EXECD_SERVICE_HELPER_VERSION,
        protocolVersion: EXECD_SERVICE_PROTOCOL_VERSION,
        platform: "win32",
        arch: "x64",
        executorInstanceId,
        executorStoreId,
        ...bootEvidence,
      },
      challenge,
      { type: "connect-accept", serverProof: "e".repeat(64) },
      { type: "connect-reject", reason: "stale-incarnation", detail: "Connection fenced" },
      { ...service, ...authority, ...inventory, type: "barrier" },
      { ...service, ...authority, type: "opened" },
      { ...service, ...authority, ...inventory, type: "inventory" },
      readopted,
      { ...service, ...execution, type: "renewed", remainingLeaseMs: 30_000 },
      {
        ...service,
        ...execution,
        type: "started",
        pid: 123,
        creationTicks: "123456",
        cols: 80,
        rows: 24,
        outputByteCursor: 0,
      },
      { ...service, ...execution, type: "output", fromByte: 0, toByte: 1, data: "YQ==" },
      { ...service, ...execution, type: "exited", exitCode: 0 },
      { ...service, ...execution, type: "retired" },
      { ...service, type: "shutdown-complete" },
      { ...service, type: "error", code: "protocol", detail: "Invalid frame" },
      { ...service, ...execution, type: "error", code: "control", detail: "Invalid lease" },
    ];
    for (const frame of replies)
      expect(parseExecdServiceReply(encoder.encode(JSON.stringify(frame)))).toEqual(frame);
  });

  it("parses the executor terminal-osc event stream", () => {
    const terminalOsc = {
      ...service,
      ...execution,
      type: "terminal-osc",
      events: [
        { kind: "title", code: 0, text: "Build" },
        { kind: "cwd", path: "/work/project" },
        {
          kind: "notification",
          code: 99,
          title: "T",
          body: "B",
          payload: '{"k":1}',
        },
        {
          kind: "shell",
          code: 633,
          event: { kind: "command-finished", exitCode: 0 },
        },
        {
          kind: "program-status",
          code: 7501,
          state: "working",
          reason: null,
          app: "demo",
        },
      ],
      latestTitle: "Build",
      latestCwd: "/work/project",
    };
    expect(parseExecdServiceReply(encoder.encode(JSON.stringify(terminalOsc)))).toEqual(
      terminalOsc,
    );
    expect(
      parseExecdServiceReply(
        encoder.encode(
          JSON.stringify({
            ...terminalOsc,
            events: [
              {
                kind: "shell",
                code: 133,
                event: { kind: "command-pre-exec" },
              },
            ],
            latestTitle: null,
            latestCwd: null,
          }),
        ),
      ),
    ).toMatchObject({ type: "terminal-osc", latestTitle: null });
    for (const invalid of [
      { ...terminalOsc, events: [] },
      { ...terminalOsc, latestTitle: undefined },
      { ...terminalOsc, events: [{ kind: "title", code: 4, text: "x" }] },
      { ...terminalOsc, events: [{ kind: "notification", code: 8, title: "", body: "" }] },
      { ...terminalOsc, events: [{ kind: "program-status", code: 7501, state: "busy" }] },
      { ...terminalOsc, events: [{ kind: "unknown" }] },
    ])
      expect(execdServiceReplySchema.safeParse(invalid).success).toBe(false);
  });

  it("carries optional start rule tables and their match frames", () => {
    const statusRules = [
      {
        id: "ready",
        status: "needs_reply",
        attention: "needs_reply",
        priority: 10,
        condition: "always",
        kind: "regex",
        pattern: "^ready-for-prompt",
        hints: { corroborated: true, approvalPolicy: null, model: "" },
      },
    ];
    const autoResponseRules = [
      {
        id: "confirm",
        response: "yes\n",
        priority: 5,
        condition: "needs_reply",
        kind: "substring",
        pattern: "ready-for-prompt",
      },
    ];
    const configured = { ...start, statusRules, autoResponseRules };
    expect(execdServiceRequestSchema.parse(JSON.parse(JSON.stringify(configured)))).toEqual(
      configured,
    );
    expect(execdServiceRequestSchema.safeParse({ ...start, statusRules: [] }).success).toBe(true);
    for (const invalid of [
      { ...start, statusRules: "nope" },
      { ...start, statusRules: [{ ...statusRules[0], status: "paused" }] },
      { ...start, statusRules: [{ ...statusRules[0], attention: "urgent" }] },
      { ...start, statusRules: [{ ...statusRules[0], kind: "glob" }] },
      { ...start, statusRules: [{ ...statusRules[0], condition: "ready" }] },
      { ...start, statusRules: [{ ...statusRules[0], pattern: "" }] },
      { ...start, statusRules: [{ ...statusRules[0], priority: 2 ** 31 }] },
      { ...start, statusRules: [{ ...statusRules[0], hints: { planMode: null } }] },
      { ...start, statusRules: [{ ...statusRules[0], extra: true }] },
      { ...start, statusRules: Array(257).fill(statusRules[0]) },
      { ...start, autoResponseRules: [{ ...autoResponseRules[0], extra: true }] },
      { ...start, autoResponseRules: [{ ...autoResponseRules[0], response: "" }] },
    ])
      expect(execdServiceRequestSchema.safeParse(invalid).success).toBe(false);

    const terminalStatus = {
      ...service,
      ...execution,
      type: "terminal-status",
      ruleId: "ready",
      status: "needs_reply",
      attention: "needs_reply",
      line: "ready-for-prompt",
      planMode: true,
      corroborated: true,
    };
    expect(parseExecdServiceReply(encoder.encode(JSON.stringify(terminalStatus)))).toEqual(
      terminalStatus,
    );
    const terminalAutoResponse = {
      ...service,
      ...execution,
      type: "terminal-auto-response",
      ruleId: "confirm",
      response: "yes\n",
      line: "ready-for-prompt",
    };
    expect(parseExecdServiceReply(encoder.encode(JSON.stringify(terminalAutoResponse)))).toEqual(
      terminalAutoResponse,
    );
    for (const invalid of [
      { ...terminalStatus, line: undefined },
      { ...terminalStatus, status: "paused" },
      { ...terminalStatus, attention: null },
      { ...terminalStatus, ruleId: "" },
      { ...terminalStatus, planMode: null },
      { ...terminalStatus, extra: true },
      { ...terminalAutoResponse, response: "" },
      { ...terminalAutoResponse, line: undefined },
    ])
      expect(execdServiceReplySchema.safeParse(invalid).success).toBe(false);
  });

  it("carries an optional start mode without changing the default launch", () => {
    expect(
      execdServiceRequestSchema.parse(JSON.parse(JSON.stringify({ ...start, mode: "pipe" }))),
    ).toEqual({ ...start, mode: "pipe" });
    expect(execdServiceRequestSchema.parse({ ...start, mode: "pty" })).toEqual({
      ...start,
      mode: "pty",
    });
    expect(execdServiceRequestSchema.parse(JSON.parse(JSON.stringify(start)))).toEqual(start);
    for (const invalid of [
      { ...start, mode: "socket" },
      { ...start, mode: "PTY" },
      { ...start, mode: "" },
      { ...start, mode: null },
      { ...start, mode: 1 },
    ])
      expect(execdServiceRequestSchema.safeParse(invalid).success).toBe(false);
  });

  it("requires challenge evidence and bounded orphan inventory", () => {
    for (const invalid of [
      { ...challenge, serverNonce: "B".repeat(48) },
      { ...challenge, protocolVersion: 2 },
      { ...challenge, executorVersion: "0.2.0" },
      { ...challenge, capabilities: capabilities.slice(0, -1) },
      { ...challenge, highestAdmittedOperationSeq: -1 },
      { ...challenge, creationTicks: "0" },
      { type: "connect-accept", serverProof: "e".repeat(65) },
      { type: "connect-reject", reason: "unbounded reason", detail: "" },
      { ...service, ...authority, ...inventory, type: "barrier", items: [{ ...item, pid: null }] },
      {
        ...service,
        ...authority,
        ...inventory,
        type: "barrier",
        items: [{ ...item, remainingLeaseMs: null }],
      },
      { ...service, ...authority, ...inventory, type: "barrier", items: Array(4097).fill(item) },
      { ...readopted, disconnectByte: 121 },
      { ...readopted, retainedToByte: 109 },
      { ...readopted, highestInputSeq: -1 },
      { ...service, ...execution, type: "renewed", remainingLeaseMs: -1 },
    ])
      expect(execdServiceReplySchema.safeParse(invalid).success).toBe(false);
    expect(
      execdServiceReplySchema.safeParse({
        ...service,
        ...authority,
        ...inventory,
        type: "inventory",
        items: [
          {
            ...item,
            state: "not-admitted",
            pid: null,
            creationTicks: null,
            remainingLeaseMs: null,
          },
        ],
      }).success,
    ).toBe(true);
  });

  it("accepts real executor inventory shapes and rejects impossible final ranges", () => {
    const proof = {
      executorConfirmed: true,
      kernelEmpty: true,
      resourcesJoined: true,
      launchEffectsFenced: true,
    } as const;
    const retired = {
      ...item,
      state: "retired" as const,
      remainingLeaseMs: null,
      exitCode: 7,
      proof,
    };
    const frame = (items: unknown[]) => ({
      ...service,
      ...authority,
      ...inventory,
      type: "inventory",
      items,
    });
    for (const accepted of [
      // Every exited execution carries an exit code, acknowledged or not.
      { ...retired, finalFromByte: null, finalToByte: null },
      { ...retired, finalFromByte: 4, finalToByte: 14 },
      // Forced retirement can complete without an exit event or exit code.
      { ...retired, exitCode: null, finalFromByte: 4, finalToByte: 14 },
      {
        ...retired,
        state: "unresolved" as const,
        exitCode: null,
        proof: null,
        finalFromByte: 4,
        finalToByte: 14,
      },
      { ...item, state: "running" as const },
      item,
    ])
      expect(execdServiceReplySchema.safeParse(frame([accepted])).success).toBe(true);
    for (const rejected of [
      { ...retired, finalFromByte: 4, finalToByte: null },
      { ...retired, finalFromByte: null, finalToByte: 14 },
      { ...retired, finalFromByte: 14, finalToByte: 4 },
      { ...retired, state: "exited" as const, finalFromByte: 4, finalToByte: 14 },
      { ...item, finalFromByte: 4, finalToByte: 14 },
      { ...item, state: "running" as const, exitCode: 7 },
    ])
      expect(execdServiceReplySchema.safeParse(frame([rejected])).success).toBe(false);
  });

  it("rejects v2 service frames and v2 staged manifests without changing layout version", () => {
    const oldService = { v: 2, serviceNonce: "a".repeat(48), rootId };
    expect(
      execdServiceRequestSchema.safeParse({ ...start, ...oldService, streamGenerationId: 1 })
        .success,
    ).toBe(false);
    expect(
      execdServiceReplySchema.safeParse({
        ...oldService,
        ...authority,
        type: "epoch-barrier",
        executorStoreId,
        highestAcceptedEpoch: 4,
        highestAdmittedOperationSeq: 3,
        items: [],
      }).success,
    ).toBe(false);
    const manifest = {
      formatVersion: 1,
      protocolVersion: EXECD_SERVICE_PROTOCOL_VERSION,
      helperVersion: EXECD_SERVICE_HELPER_VERSION,
      sourceSha256: "a".repeat(64),
      targets: {
        "win32-x64": { relativePath: "win32-x64/execd-v1.exe", bytes: 512, sha256: "b".repeat(64) },
      },
    };
    expect(execdManifestSchema.safeParse(manifest).success).toBe(true);
    expect(
      execdManifestSchema.safeParse({ ...manifest, protocolVersion: 2, helperVersion: "0.2.0" })
        .success,
    ).toBe(false);
    expect(
      execdManifestSchema.safeParse({
        ...manifest,
        protocolVersion: EXECD_SERVICE_PROTOCOL_VERSION + 1,
      }).success,
    ).toBe(false);
  });

  it("refuses the pre-upgrade supervisor directive without provisioning before spawn", () => {
    expect(
      execdControlRequestSchema.safeParse({
        version: 1,
        action: "prepare",
        authority: { rootId, ...authority },
      }).success,
    ).toBe(false);
    expect(
      execdControlRequestSchema.safeParse({
        version: 2,
        action: "prepare",
        authority: { rootId, ...authority },
        provisioning,
        incarnation: 1,
        reconnect: false,
      }).success,
    ).toBe(true);
  });

  it("accepts a collect-final control request and its acknowledgement", () => {
    const session = {
      threadId: "thread-1",
      agentKind: "neutral",
      projectLocation: { kind: "windows", path: "C:\\repo" },
      config: { model: "test" },
      status: "working",
      attention: "working",
      canResumeWithConfig: false,
      scrollback: "prior output",
      outputLength: 12,
    };
    expect(
      execdControlRequestSchema.safeParse({
        version: 2,
        action: "collect-final",
        executionGenerationId: execution.executionGenerationId,
        operationId,
        operationSeq: execution.operationSeq,
        leaseId: execution.leaseId,
        streamGenerationId: execution.streamGenerationId,
        committedHighWaterByte: 4,
        finalToByte: 14,
        exitCode: 0,
        session,
      }).success,
    ).toBe(true);
    expect(
      execdControlRequestSchema.safeParse({
        version: 2,
        action: "collect-final",
        executionGenerationId: execution.executionGenerationId,
        operationId,
        operationSeq: execution.operationSeq,
        leaseId: execution.leaseId,
        streamGenerationId: execution.streamGenerationId,
        committedHighWaterByte: 4,
        finalToByte: 14,
        exitCode: 0,
      }).success,
    ).toBe(false);
  });

  it("rejects duplicate keys at any depth, invalid UTF-8 and oversized frames", () => {
    const barrier = { ...service, ...authority, ...inventory, type: "barrier" };
    const json = JSON.stringify(barrier);
    for (const duplicate of [
      json.replace('"rootEpoch":5', '"rootEpoch":5,"rootEpoch":5'),
      json.replace('"remainingLeaseMs":20000', '"remainingLeaseMs":20000,"remainingLeaseMs":20000'),
      json.replace('"rootEpoch":5', '"rootEpoch":5,"root\\u0045poch":5'),
    ])
      expect(() => parseExecdServiceReply(encoder.encode(duplicate))).toThrow(/duplicate/u);
    expect(() => parseExecdServiceReply(new Uint8Array([0xff]))).toThrow(/encoded data|utf-8/iu);
    expect(() => parseExecdServiceReply(new Uint8Array(EXECD_FRAME_MAX_BYTES))).toThrow(
      /too large/u,
    );
  });
});

describe("version 6 recovery", () => {
  const common = { v: 6, rootId, ...authority };
  const snapshotId = randomUUID();
  const receiptId = randomUUID();
  it("accepts bounded pages and rejects unexpected fields and version 5", () => {
    const next = { ...common, type: "inventory-next", snapshotId, ordinal: 0, afterSeq: 0 };
    expect(execdRecoveryRequestSchema.safeParse(next).success).toBe(true);
    expect(execdRecoveryRequestSchema.safeParse({ ...next, v: 5 }).success).toBe(false);
    expect(execdRecoveryRequestSchema.safeParse({ ...next, extra: true }).success).toBe(false);
    expect(
      execdRecoveryReplySchema.safeParse({
        ...common,
        type: "inventory-page",
        snapshotId,
        ordinal: 0,
        afterSeq: 0,
        items: [],
      }).success,
    ).toBe(true);
    expect(
      execdRecoveryReplySchema.safeParse({
        ...common,
        type: "inventory-page",
        snapshotId,
        ordinal: 0,
        afterSeq: 0,
        items: Array(129).fill({}),
      }).success,
    ).toBe(false);
  });
  it("requires consistent output disposition on v6 inventory items", () => {
    const page = { ...common, type: "inventory-page", snapshotId, ordinal: 0, afterSeq: 0 };
    expect(execdRecoveryReplySchema.safeParse({ ...page, items: [item] }).success).toBe(false);
    expect(
      execdRecoveryReplySchema.safeParse({
        ...page,
        items: [{ ...item, outputDisposition: "unknown" }],
      }).success,
    ).toBe(true);
    expect(
      execdRecoveryReplySchema.safeParse({
        ...page,
        items: [{ ...item, outputDisposition: "pending" }],
      }).success,
    ).toBe(false);
    expect(
      execdServiceReplySchema.safeParse({
        ...service,
        ...authority,
        ...inventory,
        type: "barrier",
        items: [{ ...item, outputDisposition: "unknown" }],
      }).success,
    ).toBe(false);
  });
  it("requires a receipt for opening", () => {
    expect(
      execdRecoveryRequestSchema.safeParse({ ...common, type: "open", snapshotId }).success,
    ).toBe(false);
    expect(
      execdRecoveryRequestSchema.safeParse({ ...common, type: "open", snapshotId, receiptId })
        .success,
    ).toBe(true);
  });
});
