import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  EXECD_SERVICE_PROTOCOL_VERSION,
  decodeExecdBinaryFrame,
  encodeExecdBinaryJsonFrame,
  encodeExecdBinaryPtyOutputFrame,
  type ExecdServiceReply,
  type ExecdTerminalAutoResponseFrame,
  type ExecdTerminalStatusFrame,
} from "@/shared/contracts/execd";
import { ExecdExecutorService, type ExecdPtyOutputFrame } from "./execdExecutorService";
import { ExecdWindowsPty, type ExecdTerminalRuleOptions } from "./execdWindowsPty";

const rootId = randomUUID();
const executionGenerationId = randomUUID();
const streamGenerationId = randomUUID();
const leaseId = randomUUID();
const operationId = randomUUID();
const execution = {
  operationId,
  operationSeq: 3,
  executionGenerationId,
  leaseId,
  scopeKey: "thread",
};
const encoder = new TextEncoder();

interface ServiceInternals {
  rootId: string;
  executions: Map<string, typeof execution>;
  streams: Map<string, string>;
  children: Map<
    string,
    { matches(frame: { executionGenerationId: string }): boolean; receive(frame: unknown): void }
  >;
  inbox: Array<{ frame: ExecdServiceReply; bytes: Buffer }>;
  failure: Error | undefined;
  receiveBytes(chunk: Buffer): void;
}

function internals(): ServiceInternals {
  return new ExecdExecutorService(() => undefined) as unknown as ServiceInternals;
}

describe("execd binary framing", () => {
  it("decodes a PTY output frame without copying or base64", () => {
    const raw = Buffer.from([0x1b, 0x5b, 0x33, 0x32, 0x6d, 0x00, 0xff, 0xc3, 0xa9]);
    const wire = encodeExecdBinaryPtyOutputFrame(executionGenerationId, 41, 50, raw);
    const frame = decodeExecdBinaryFrame(wire);
    expect(frame.kind).toBe("pty-output");
    if (frame.kind !== "pty-output") return;
    expect(frame.executionGenerationId).toBe(executionGenerationId);
    expect([frame.fromByte, frame.toByte]).toEqual([41, 50]);
    expect(Buffer.from(frame.data).equals(raw)).toBe(true);
    // The payload is a view into the wire buffer, not a copy.
    expect(frame.data.buffer).toBe(wire.buffer);
  });

  it("rejects truncated, oversized, and malformed binary frames", () => {
    const wire = encodeExecdBinaryPtyOutputFrame(executionGenerationId, 0, 3, Buffer.from("abc"));
    expect(() => decodeExecdBinaryFrame(wire.subarray(0, wire.length - 1))).toThrow(
      /length differs/u,
    );
    expect(() => decodeExecdBinaryFrame(wire.subarray(0, 4))).toThrow(/incomplete/u);
    const unknown = Buffer.from(wire);
    unknown[4] = 0x7f;
    expect(() => decodeExecdBinaryFrame(unknown)).toThrow(/kind is unknown/u);
    const large = Buffer.from(wire);
    large.writeUInt32BE(1024 * 1024 + 1, 0);
    expect(() => decodeExecdBinaryFrame(large)).toThrow(/too large/u);
    expect(() =>
      encodeExecdBinaryPtyOutputFrame(executionGenerationId, 4, 10, Buffer.from("abc")),
    ).toThrow(/cursors differ/u);
  });

  it("routes binary PTY output straight to the matching execution", () => {
    const service = internals();
    service.rootId = rootId;
    service.executions.set(executionGenerationId, execution);
    service.streams.set(executionGenerationId, streamGenerationId);
    const received: ExecdPtyOutputFrame[] = [];
    service.children.set(executionGenerationId, {
      matches: (frame) => frame.executionGenerationId === executionGenerationId,
      receive: (frame) => received.push(frame as ExecdPtyOutputFrame),
    });

    const raw = Buffer.from("hello\tworld\n");
    const wire = encodeExecdBinaryPtyOutputFrame(executionGenerationId, 7, 7 + raw.length, raw);
    // Split inside the binary header to exercise partial reads.
    service.receiveBytes(wire.subarray(0, 3));
    expect(received).toEqual([]);
    service.receiveBytes(wire.subarray(3));

    expect(service.failure).toBeUndefined();
    expect(received).toHaveLength(1);
    const reply = received[0]!;
    expect(reply.type).toBe("output");
    expect(reply.executionGenerationId).toBe(executionGenerationId);
    expect(reply.streamGenerationId).toBe(streamGenerationId);
    expect(reply.fromByte).toBe(7);
    expect(reply.toByte).toBe(7 + raw.length);
    // The binary path hands the raw payload view through: no base64 re-encode
    // or decode happens between the wire and the pty consumer.
    expect(typeof reply.data).not.toBe("string");
    expect(Buffer.from(reply.data).equals(raw)).toBe(true);
  });

  it("routes terminal-osc control frames to the matching pty consumer", () => {
    const service = internals();
    service.rootId = rootId;
    service.executions.set(executionGenerationId, execution);
    service.streams.set(executionGenerationId, streamGenerationId);
    const received: unknown[] = [];
    service.children.set(executionGenerationId, {
      matches: (frame) => frame.executionGenerationId === executionGenerationId,
      receive: (frame) => received.push(frame),
    });

    const identity = {
      operationId,
      operationSeq: execution.operationSeq,
      executionGenerationId,
      leaseId,
      streamGenerationId,
    };
    const osc = {
      v: EXECD_SERVICE_PROTOCOL_VERSION,
      rootId,
      ...identity,
      type: "terminal-osc",
      events: [
        { kind: "title", code: 0, text: "Build" },
        {
          kind: "notification",
          code: 9,
          title: "",
          body: "agent-turn-complete",
          payload: null,
        },
      ],
      latestTitle: "Build",
      latestCwd: null,
    };
    const output = {
      v: EXECD_SERVICE_PROTOCOL_VERSION,
      rootId,
      ...identity,
      type: "output",
      fromByte: 0,
      toByte: 3,
      data: Buffer.from("abc").toString("base64"),
    };
    // The executor emits the OSC batch first and the matching output frame
    // immediately after; both must reach the pty in that order.
    service.receiveBytes(Buffer.from(`${JSON.stringify(osc)}\n${JSON.stringify(output)}\n`));

    expect(service.failure).toBeUndefined();
    expect(received.map((frame) => (frame as { type: string }).type)).toEqual([
      "terminal-osc",
      "output",
    ]);
    expect(received[0]).toMatchObject({ type: "terminal-osc", events: osc.events });

    // Binary JSON framing carries the same control frame in production.
    const binaryOsc = {
      ...osc,
      events: [
        {
          kind: "program-status",
          code: 7501,
          state: "idle",
          reason: null,
          app: null,
        },
      ],
      latestTitle: null,
      latestCwd: null,
    };
    service.receiveBytes(encodeExecdBinaryJsonFrame(encoder.encode(JSON.stringify(binaryOsc))));
    expect(service.failure).toBeUndefined();
    expect(received).toHaveLength(3);
    expect(received[2]).toMatchObject({ type: "terminal-osc", events: binaryOsc.events });
  });

  it("routes terminal-status and terminal-auto-response frames to the matching pty", () => {
    const service = internals();
    service.rootId = rootId;
    service.executions.set(executionGenerationId, execution);
    service.streams.set(executionGenerationId, streamGenerationId);
    const received: unknown[] = [];
    service.children.set(executionGenerationId, {
      matches: (frame) => frame.executionGenerationId === executionGenerationId,
      receive: (frame) => received.push(frame),
    });

    const identity = {
      operationId,
      operationSeq: execution.operationSeq,
      executionGenerationId,
      leaseId,
      streamGenerationId,
    };
    const status = {
      v: EXECD_SERVICE_PROTOCOL_VERSION,
      rootId,
      ...identity,
      type: "terminal-status",
      ruleId: "ready",
      status: "needs_reply",
      attention: "needs_reply",
      line: "ready-for-prompt",
      planMode: true,
    };
    const autoResponse = {
      v: EXECD_SERVICE_PROTOCOL_VERSION,
      rootId,
      ...identity,
      type: "terminal-auto-response",
      ruleId: "confirm",
      response: "yes\n",
      line: "ready-for-prompt",
    };
    service.receiveBytes(
      Buffer.from(`${JSON.stringify(status)}\n${JSON.stringify(autoResponse)}\n`),
    );

    expect(service.failure).toBeUndefined();
    expect(received).toEqual([status, autoResponse]);
  });

  it("passes start rule tables and delivers matches to pty callbacks", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const stub = {
      streamGeneration: () => streamGenerationId,
      sendExecution: (_execution: unknown, body: Record<string, unknown>) => {
        sent.push(body);
        return true;
      },
      waitForControl: () => {},
      cancelControlWait: () => {},
      fail: () => {},
      forget: () => {},
    };
    const service = stub as unknown as ExecdExecutorService;
    const authority = { rootId, rootEpoch: 5, authorityInstanceId: randomUUID() };
    const statusRules = [
      {
        id: "ready",
        status: "needs_reply" as const,
        attention: "needs_reply" as const,
        priority: 10,
        condition: "always" as const,
        kind: "regex" as const,
        pattern: "^ready-for-prompt",
      },
    ];
    const autoResponseRules = [
      {
        id: "confirm",
        response: "yes\n",
        priority: 5,
        condition: "needs_reply" as const,
        kind: "substring" as const,
        pattern: "ready-for-prompt",
      },
    ];
    const statuses: ExecdTerminalStatusFrame[] = [];
    const autoResponses: ExecdTerminalAutoResponseFrame[] = [];
    const launch = (rules?: ExecdTerminalRuleOptions) => {
      // Each handle gets its own generation so the two launches stay distinct.
      const generation = rules ? executionGenerationId : randomUUID();
      return new ExecdWindowsPty(
        "cmd.exe",
        [],
        { cwd: "C:\\repo", env: {} },
        service,
        {
          operationId: generation,
          operationSeq: execution.operationSeq,
          executionGenerationId: generation,
          leaseId: execution.leaseId,
          scopeKey: execution.scopeKey,
        },
        authority,
        undefined,
        rules,
      );
    };
    const pty = launch({
      statusRules,
      autoResponseRules,
      onTerminalStatus: (frame) => statuses.push(frame),
      onTerminalAutoResponse: (frame) => autoResponses.push(frame),
    });
    launch();
    await Promise.resolve();

    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ type: "start", statusRules, autoResponseRules });
    expect(sent[1]).not.toHaveProperty("statusRules");
    expect(sent[1]).not.toHaveProperty("autoResponseRules");

    const identity = {
      operationId: executionGenerationId,
      operationSeq: execution.operationSeq,
      executionGenerationId,
      leaseId,
      streamGenerationId,
    };
    pty.receive({
      v: EXECD_SERVICE_PROTOCOL_VERSION,
      rootId,
      ...identity,
      type: "started",
      pid: 123,
      creationTicks: "123456",
      cols: 80,
      rows: 24,
      outputByteCursor: 0,
    });
    const status: ExecdTerminalStatusFrame = {
      v: EXECD_SERVICE_PROTOCOL_VERSION,
      rootId,
      ...identity,
      type: "terminal-status",
      ruleId: "ready",
      status: "needs_reply",
      attention: "needs_reply",
      line: "ready-for-prompt",
    };
    const autoResponse: ExecdTerminalAutoResponseFrame = {
      v: EXECD_SERVICE_PROTOCOL_VERSION,
      rootId,
      ...identity,
      type: "terminal-auto-response",
      ruleId: "confirm",
      response: "yes\n",
      line: "ready-for-prompt",
    };
    pty.receive(status);
    pty.receive(autoResponse);

    expect(statuses).toEqual([status]);
    expect(autoResponses).toEqual([autoResponse]);
  });

  it("still accepts newline-delimited replies for unnegotiated executors", () => {
    const service = internals();
    service.rootId = rootId;
    const reply = {
      v: EXECD_SERVICE_PROTOCOL_VERSION,
      rootId,
      type: "shutdown-complete",
    };
    service.receiveBytes(Buffer.from(`${JSON.stringify(reply)}\n`));
    expect(service.failure).toBeUndefined();
    expect(service.inbox.map((item) => item.frame)).toEqual([reply]);
  });

  it("decodes binary JSON control frames", () => {
    const service = internals();
    service.rootId = rootId;
    const reply = {
      v: EXECD_SERVICE_PROTOCOL_VERSION,
      rootId,
      type: "shutdown-complete",
    };
    service.receiveBytes(encodeExecdBinaryJsonFrame(encoder.encode(JSON.stringify(reply))));
    expect(service.failure).toBeUndefined();
    expect(service.inbox.map((item) => item.frame)).toEqual([reply]);
  });
});
