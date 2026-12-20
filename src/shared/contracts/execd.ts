import { z } from "zod";

// A new private, non-persistent protocol. There are no earlier execd peers;
// future versions must be refused before an execution is started.
export const EXECD_PROTOCOL_VERSION = 1;
/** v3 requires a fresh named-pipe service; v2 stdio services cannot be re-adopted. */
/** v4 adds stream write-back continuity: output acknowledgements, high-water re-adoption, final records. */
/** v5 adds POSIX custody (Unix-socket endpoints, process-group custody) beside Windows ConPTY. */
export const EXECD_SERVICE_PROTOCOL_VERSION = 5;
export const EXECD_HELPER_VERSION = "0.1.0";
export const EXECD_SERVICE_HELPER_VERSION = "0.5.0";
export const EXECD_FRAME_MAX_BYTES = 1024 * 1024;
export const EXECD_INPUT_MAX_BYTES = 4 * 1024 * 1024;
export const EXECD_INPUT_MAX_CHUNKS = 4096;
export const EXECD_INPUT_FRAME_BYTES = 48 * 1024;
const EXECD_INPUT_FRAME_MAX_BYTES = 64 * 1024;

const dimension = z.int().min(1).max(32_767);
const cursor = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const text = z
  .string()
  .max(32_767)
  .refine((value) => !value.includes("\0"));
const nonemptyText = text.refine((value) => value.length > 0);
const envKey = nonemptyText.refine((value) => !value.includes("="));
const scopeKey = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => !value.includes("\0"));
const base64 = z
  .string()
  .max(EXECD_FRAME_MAX_BYTES)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u);
const inputBase64 = base64.max(Math.ceil(EXECD_INPUT_FRAME_MAX_BYTES / 3) * 4).refine((value) => {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  // Rust rejects nonzero unused bits in a padded final character.
  const validPadding =
    padding === 0 ||
    (padding === 2 ? "AQgw" : "AEIMQUYcgkosw048").includes(
      value.charAt(value.length - padding - 1),
    );
  return validPadding && (value.length / 4) * 3 - padding <= EXECD_INPUT_FRAME_MAX_BYTES;
});
/** Host-created identity carried beside, never inside, the controlled launch. */
export const execdAdmissionIdentitySchema = z.strictObject({
  operationSeq: z.int().positive().max(Number.MAX_SAFE_INTEGER),
  executionGenerationId: z.uuid(),
  leaseId: z.uuid(),
  scopeKey,
});
export const execdExecutionIdentitySchema = execdAdmissionIdentitySchema.extend({
  operationId: z.uuid(),
});
const common = {
  v: z.literal(EXECD_PROTOCOL_VERSION),
  nonce: z.string().regex(/^[0-9a-f]{48}$/u),
  leaseId: z.uuid(),
  controlEpoch: z.uuid(),
  executionGeneration: z.literal(1),
  streamGeneration: z.literal(1),
};

export const execdRequestSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...common,
    type: z.literal("start"),
    command: nonemptyText,
    args: z.array(text).max(4096),
    cwd: nonemptyText,
    env: z.record(envKey, text),
    cols: dimension,
    rows: dimension,
  }),
  z.strictObject({
    ...common,
    type: z.literal("input"),
    inputSeq: z.int().positive().max(Number.MAX_SAFE_INTEGER),
    data: inputBase64,
  }),
  z.strictObject({ ...common, type: z.literal("resize"), cols: dimension, rows: dimension }),
  z.strictObject({ ...common, type: z.literal("pause") }),
  z.strictObject({ ...common, type: z.literal("resume") }),
  z.strictObject({ ...common, type: z.literal("clear") }),
  z.strictObject({ ...common, type: z.literal("close") }),
]);
export type ExecdRequest = z.infer<typeof execdRequestSchema>;

export const execdReplySchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...common,
    type: z.literal("ready"),
    executorVersion: z.literal(EXECD_HELPER_VERSION),
    protocolVersion: z.literal(EXECD_PROTOCOL_VERSION),
    platform: z.literal("win32"),
    arch: z.enum(["x64", "arm64"]),
    pid: z.int().positive(),
    bootId: z.uuid(),
    capabilities: z
      .array(z.string().max(128))
      .max(32)
      .refine((value) => value.includes("windows-conpty-v1")),
  }),
  z.strictObject({
    ...common,
    type: z.literal("started"),
    pid: z.int().positive(),
    creationTicks: z
      .string()
      .regex(/^[1-9][0-9]{0,19}$/u)
      .optional(),
    cols: dimension,
    rows: dimension,
    outputByteCursor: z.literal(0),
  }),
  z.strictObject({
    ...common,
    type: z.literal("output"),
    fromByte: cursor,
    toByte: cursor,
    data: base64,
  }),
  z.strictObject({ ...common, type: z.literal("exited"), exitCode: z.int() }),
  z.strictObject({ ...common, type: z.literal("retired") }),
  z.strictObject({
    ...common,
    type: z.literal("error"),
    code: z.enum(["protocol", "unsupported", "launch", "control", "transport", "retirement"]),
    detail: z.string().max(1024),
  }),
]);
export type ExecdReply = z.infer<typeof execdReplySchema>;

const serviceCommon = {
  v: z.literal(EXECD_SERVICE_PROTOCOL_VERSION),
  rootId: z.uuid(),
};
const authority = {
  rootEpoch: z.int().positive().max(Number.MAX_SAFE_INTEGER),
  authorityInstanceId: z.uuid(),
};
const execution = {
  operationId: z.uuid(),
  operationSeq: z.int().positive().max(Number.MAX_SAFE_INTEGER),
  executionGenerationId: z.uuid(),
  leaseId: z.uuid(),
  streamGenerationId: z.uuid(),
};
const creationTicks = z.string().regex(/^[1-9][0-9]{0,19}$/u);
const executorPid = z.int().positive().max(0xffff_ffff);
const nonce = z.string().regex(/^[0-9a-f]{48}$/u);
const proof = z.string().regex(/^[0-9a-f]{64}$/u);
const pipeEndpoint = nonemptyText.max(256);
const WINDOWS_CAPABILITIES = [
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
const POSIX_CAPABILITIES = [
  "posix-pty-v1",
  "executor-inventory-v2",
  "epoch-barrier-v1",
  "process-group-custody-v1",
  "unix-socket-custody-v1",
  "mutual-hmac-v1",
  "lease-renewal-v1",
  "execution-readoption-v1",
  "stream-writeback-v1",
];
const capabilities = z
  .array(z.string().max(128))
  .max(32)
  .refine(
    (value) =>
      WINDOWS_CAPABILITIES.every((capability) => value.includes(capability)) ||
      POSIX_CAPABILITIES.every((capability) => value.includes(capability)),
  );
const bootEvidence = {
  pid: executorPid,
  creationTicks,
  bootId: z.uuid(),
  highestAcceptedEpoch: cursor,
  highestAdmittedOperationSeq: cursor,
  capabilities,
};

// OSC bodies are capped at 64 KiB by the executor's terminal stripper.
const oscText = z.string().max(65_536);
const oscTitleCode = z.union([z.literal(0), z.literal(1), z.literal(2)]);
const oscNotificationCode = z.union([z.literal(9), z.literal(777), z.literal(99)]);
const oscShellCode = z.union([z.literal(133), z.literal(633)]);
const execdOscShellEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("prompt-start") }),
  z.strictObject({ kind: z.literal("prompt-end") }),
  z.strictObject({ kind: z.literal("command-pre-exec") }),
  z.strictObject({ kind: z.literal("command-finished"), exitCode: z.int().nullable() }),
  z.strictObject({
    kind: z.literal("command-line"),
    command: oscText,
    nonce: oscText.nullable(),
  }),
  z.strictObject({ kind: z.literal("property"), key: oscText, value: oscText }),
]);
/** One OSC event already extracted by the executor from a PTY output chunk. */
export const execdTerminalOscEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("title"), code: oscTitleCode, text: oscText }),
  z.strictObject({ kind: z.literal("cwd"), path: oscText }),
  z.strictObject({
    kind: z.literal("notification"),
    code: oscNotificationCode,
    title: oscText,
    body: oscText,
    payload: oscText.nullable(),
  }),
  z.strictObject({
    kind: z.literal("shell"),
    code: oscShellCode,
    event: execdOscShellEventSchema,
  }),
  z.strictObject({
    kind: z.literal("program-status"),
    code: z.literal(7501),
    state: z.enum(["idle", "working", "blocked", "done", "error", "clear"]),
    reason: oscText.nullable(),
    app: oscText.nullable(),
  }),
]);
export type ExecdTerminalOscEvent = z.infer<typeof execdTerminalOscEventSchema>;

// Data-driven status and auto-response tables a `start` request may carry.
// Absent keys leave both tables unset, so requests that predate them keep
// their exact behavior. Values mirror the executor's opt-in parser.
const MAX_START_RULES = 256;
const MAX_RULE_TEXT = 8192;
const ruleId = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => !value.includes("\0"));
const ruleText = z
  .string()
  .max(MAX_RULE_TEXT)
  .refine((value) => !value.includes("\0"));
const rulePattern = z
  .string()
  .min(1)
  .max(MAX_RULE_TEXT)
  .refine((value) => !value.includes("\0"));
const ruleLine = z.string().max(EXECD_FRAME_MAX_BYTES);
const ruleStatus = z.enum([
  "inactive",
  "launching",
  "working",
  "idle",
  "finished",
  "needs_approval",
  "needs_reply",
  "error",
]);
const ruleAttention = z.enum(["none", "working", "needs_approval", "needs_reply", "error"]);
const ruleCondition = z.union([z.literal("always"), ruleStatus]);
const ruleKind = z.enum(["substring", "regex"]);
const rulePriority = z.int().min(-2_147_483_648).max(2_147_483_647);
const ruleHints = z.strictObject({
  planMode: z.boolean().optional(),
  corroborated: z.boolean().optional(),
  approvalPolicy: ruleText.nullable().optional(),
  model: ruleText.nullable().optional(),
  effort: ruleText.nullable().optional(),
});
const statusRuleSpec = z.strictObject({
  id: ruleId,
  status: ruleStatus,
  attention: ruleAttention,
  priority: rulePriority,
  condition: ruleCondition,
  kind: ruleKind,
  pattern: rulePattern,
  hints: ruleHints.nullable().optional(),
});
const autoResponseRuleSpec = z.strictObject({
  id: ruleId,
  response: rulePattern,
  priority: rulePriority,
  condition: ruleCondition,
  kind: ruleKind,
  pattern: rulePattern,
});
const startRules = {
  statusRules: z.array(statusRuleSpec).max(MAX_START_RULES).optional(),
  autoResponseRules: z.array(autoResponseRuleSpec).max(MAX_START_RULES).optional(),
};
/** Omitted `mode` keeps the historical PTY launch. */
const startMode = z.enum(["pty", "pipe"]);
/** One terminal-status rule carried by a `start` request. */
export type ExecdStatusRuleSpec = z.infer<typeof statusRuleSpec>;
/** One terminal auto-response rule carried by a `start` request. */
export type ExecdAutoResponseRuleSpec = z.infer<typeof autoResponseRuleSpec>;

/** The only stdio input; all subsequent control frames use the named pipe. */
export const execdProvisioningSchema = z
  .strictObject({
    rootId: z.uuid(),
    executorInstanceId: z.uuid(),
    pipeEndpoint,
    controlKey: proof,
    protocolVersion: z.literal(EXECD_SERVICE_PROTOCOL_VERSION),
    storeMode: z.enum(["create", "open"]),
  })
  .refine((frame) => {
    if (frame.pipeEndpoint.startsWith("\\\\.\\pipe\\")) {
      return (
        frame.pipeEndpoint ===
        `\\\\.\\pipe\\poracode-execd-${frame.rootId}-${frame.executorInstanceId}`
      );
    }
    // POSIX custody endpoint: absolute Unix-socket path bounded to fit
    // macOS sun_path (104 bytes incl. NUL; the daemon requires <= 100).
    return (
      frame.pipeEndpoint.startsWith("/") &&
      frame.pipeEndpoint.endsWith(".sock") &&
      Buffer.byteLength(frame.pipeEndpoint, "utf8") <= 100 &&
      !frame.pipeEndpoint.includes("\0")
    );
  }, "Executor endpoint must be its instance pipe or a bounded POSIX socket path.");
export type ExecdProvisioning = z.infer<typeof execdProvisioningSchema>;

// Handshake transcript bytes (never reserialize the challenge JSON):
// UTF8("execd-v3") || 0x00 || exact received server-challenge line without
// its newline || 0x00 || UTF8(endpointName) || 0x00 || UTF8(rootId) || 0x00 ||
// ASCII(rootEpoch decimal) || 0x00 || UTF8(authorityInstanceId) || 0x00 ||
// ASCII(incarnation decimal) || 0x00 || ASCII(clientNonce hex) || 0x00.
// clientProof is HMAC-SHA256(controlKey, transcript); serverProof is
// HMAC-SHA256(controlKey, transcript || 0x01).
const serverChallenge = z.strictObject({
  type: z.literal("server-challenge"),
  executorInstanceId: z.uuid(),
  executorStoreId: z.uuid(),
  executorVersion: z.literal(EXECD_SERVICE_HELPER_VERSION),
  pipeEndpoint,
  protocolVersion: z.literal(EXECD_SERVICE_PROTOCOL_VERSION),
  serverNonce: nonce,
  ...bootEvidence,
});
const connect = z.strictObject({
  type: z.literal("connect"),
  rootId: z.uuid(),
  executorInstanceId: z.uuid(),
  protocolVersion: z.literal(EXECD_SERVICE_PROTOCOL_VERSION),
  clientNonce: nonce,
  ...authority,
  incarnation: z.int().positive().max(Number.MAX_SAFE_INTEGER),
  clientProof: proof,
});
const inventoryItem = z
  .strictObject({
    operationId: z.uuid(),
    operationSeq: z.int().positive().max(Number.MAX_SAFE_INTEGER),
    executionGenerationId: z.uuid(),
    leaseId: z.uuid(),
    scopeKey,
    state: z.enum([
      "starting",
      "running",
      "orphaned",
      "exited",
      "retiring",
      "retired",
      "unresolved",
      "not-admitted",
    ]),
    pid: executorPid.nullable(),
    creationTicks: creationTicks.nullable(),
    jobName: nonemptyText.max(512).nullable(),
    remainingLeaseMs: cursor.nullable(),
    exitCode: z.int().nullable(),
    finalFromByte: cursor.nullable(),
    finalToByte: cursor.nullable(),
    proof: z
      .strictObject({
        executorConfirmed: z.literal(true),
        kernelEmpty: z.literal(true),
        resourcesJoined: z.literal(true),
        launchEffectsFenced: z.literal(true),
      })
      .nullable(),
  })
  .refine(
    (item) =>
      item.state !== "orphaned" ||
      (item.pid !== null && item.creationTicks !== null && item.remainingLeaseMs !== null),
    "Orphaned executions require process identity and remaining lease evidence.",
  )
  // The executor records an exit code for every exited execution, whether or
  // not it still holds a final record, and completes retirement internally
  // while retaining that record (execd-r5 decision 7). Final ranges therefore
  // appear only on terminal states, never on running/orphaned items, and the
  // range pair is all-or-nothing. A forced close can retire without an exit
  // event, so an otherwise valid final record may have no exit code.
  .refine((item) => {
    if (item.finalFromByte === null && item.finalToByte === null) return true;
    return (
      item.finalFromByte !== null &&
      item.finalToByte !== null &&
      item.finalFromByte <= item.finalToByte &&
      (item.state === "retired" || item.state === "unresolved")
    );
  }, "Final output ranges require both ordered cursors on a terminal state.")
  .refine(
    (item) =>
      item.exitCode === null ||
      item.state === "exited" ||
      item.state === "retiring" ||
      item.state === "retired" ||
      item.state === "unresolved",
    "An exit code requires an exit-driven executor state.",
  );
const inventory = {
  executorStoreId: z.uuid(),
  highestAcceptedEpoch: cursor,
  highestAdmittedOperationSeq: cursor,
  items: z.array(inventoryItem).max(4096),
};
const serviceError = {
  code: z.enum(["protocol", "unsupported", "launch", "control", "transport", "retirement"]),
  detail: z.string().max(1024),
};

export const execdServiceRequestSchema = z
  .discriminatedUnion("type", [
    connect,
    z.strictObject({ ...serviceCommon, ...authority, type: z.literal("open") }),
    z.strictObject({ ...serviceCommon, ...authority, type: z.literal("inventory") }),
    z.strictObject({
      ...serviceCommon,
      ...authority,
      ...execution,
      type: z.literal("start"),
      ...startRules,
      scopeKey,
      command: nonemptyText,
      args: z.array(text).max(4096),
      cwd: nonemptyText,
      env: z.record(envKey, text),
      cols: dimension,
      rows: dimension,
      mode: startMode.optional(),
    }),
    z.strictObject({
      ...serviceCommon,
      ...authority,
      ...execution,
      type: z.literal("readopt"),
      executorInstanceId: z.uuid(),
      executorStoreId: z.uuid(),
      pid: executorPid,
      creationTicks,
      incarnation: z.int().positive().max(Number.MAX_SAFE_INTEGER),
      newLeaseId: z.uuid(),
      committedHighWaterByte: cursor,
      preservedStreamGenerationId: z.uuid(),
    }),
    z.strictObject({ ...serviceCommon, ...execution, type: z.literal("renew") }),
    z.strictObject({
      ...serviceCommon,
      ...execution,
      type: z.literal("output-ack"),
      committedHighWaterByte: cursor,
    }),
    z.strictObject({
      ...serviceCommon,
      ...execution,
      type: z.literal("collect-final"),
      committedHighWaterByte: cursor,
    }),
    z.strictObject({
      ...serviceCommon,
      ...execution,
      type: z.literal("input"),
      inputSeq: z.int().positive().max(Number.MAX_SAFE_INTEGER),
      data: inputBase64,
    }),
    z.strictObject({
      ...serviceCommon,
      ...execution,
      type: z.literal("resize"),
      cols: dimension,
      rows: dimension,
    }),
    z.strictObject({ ...serviceCommon, ...execution, type: z.literal("pause") }),
    z.strictObject({ ...serviceCommon, ...execution, type: z.literal("resume") }),
    z.strictObject({ ...serviceCommon, ...execution, type: z.literal("clear") }),
    z.strictObject({ ...serviceCommon, ...execution, type: z.literal("close") }),
    z.strictObject({ ...serviceCommon, ...authority, type: z.literal("shutdown") }),
  ])
  .refine(
    (frame) => frame.type !== "start" || frame.executionGenerationId === frame.operationId,
    "Initial execution generation must match its launch operation.",
  )
  .refine(
    (frame) => frame.type !== "readopt" || frame.newLeaseId !== frame.leaseId,
    "Re-adoption must rotate the lease.",
  );
export type ExecdServiceRequest = z.infer<typeof execdServiceRequestSchema>;
/** A service `start` request, including its optional rule tables. */
export type ExecdStartRequest = Extract<ExecdServiceRequest, { type: "start" }>;

export const execdServiceReplySchema = z
  .union([
    z.discriminatedUnion("type", [
      z.strictObject({
        ...serviceCommon,
        type: z.literal("service-ready"),
        executorVersion: z.literal(EXECD_SERVICE_HELPER_VERSION),
        protocolVersion: z.literal(EXECD_SERVICE_PROTOCOL_VERSION),
        platform: z.enum(["win32", "darwin", "linux"]),
        arch: z.enum(["x64", "arm64"]),
        executorInstanceId: z.uuid(),
        executorStoreId: z.uuid(),
        ...bootEvidence,
      }),
      serverChallenge,
      z.strictObject({ type: z.literal("connect-accept"), serverProof: proof }),
      z.strictObject({
        type: z.literal("connect-reject"),
        reason: z.enum(["authentication", "stale-epoch", "stale-incarnation", "protocol"]),
        detail: z.string().max(1024),
      }),
      z.strictObject({
        ...serviceCommon,
        ...authority,
        ...inventory,
        type: z.literal("barrier"),
      }),
      z.strictObject({ ...serviceCommon, ...authority, type: z.literal("opened") }),
      z.strictObject({
        ...serviceCommon,
        ...authority,
        ...inventory,
        type: z.literal("inventory"),
      }),
      z.strictObject({
        ...serviceCommon,
        ...execution,
        type: z.literal("readopted"),
        retainedFromByte: cursor,
        retainedToByte: cursor,
        disconnectByte: cursor,
        replayFromByte: cursor,
        continuity: z.enum(["preserved", "replaced"]),
        highestInputSeq: cursor,
        cols: dimension,
        rows: dimension,
      }),
      z.strictObject({
        ...serviceCommon,
        ...execution,
        type: z.literal("renewed"),
        remainingLeaseMs: cursor,
      }),
      z.strictObject({
        ...serviceCommon,
        ...execution,
        type: z.literal("started"),
        pid: executorPid,
        creationTicks: creationTicks.optional(),
        cols: dimension,
        rows: dimension,
        outputByteCursor: z.literal(0),
      }),
      z.strictObject({
        ...serviceCommon,
        ...execution,
        type: z.literal("output"),
        fromByte: cursor,
        toByte: cursor,
        data: base64,
      }),
      z.strictObject({
        ...serviceCommon,
        ...execution,
        type: z.literal("terminal-osc"),
        events: z.array(execdTerminalOscEventSchema).min(1),
        latestTitle: oscText.nullable(),
        latestCwd: oscText.nullable(),
      }),
      z.strictObject({
        ...serviceCommon,
        ...execution,
        type: z.literal("terminal-status"),
        ruleId,
        status: ruleStatus,
        attention: ruleAttention,
        line: ruleLine,
        planMode: z.boolean().optional(),
        approvalPolicy: ruleText.optional(),
        model: ruleText.optional(),
        effort: ruleText.optional(),
        corroborated: z.boolean().optional(),
      }),
      z.strictObject({
        ...serviceCommon,
        ...execution,
        type: z.literal("terminal-auto-response"),
        ruleId,
        response: rulePattern,
        line: ruleLine,
      }),
      z.strictObject({
        ...serviceCommon,
        ...execution,
        type: z.literal("exited"),
        exitCode: z.int(),
      }),
      z.strictObject({ ...serviceCommon, ...execution, type: z.literal("retired") }),
      z.strictObject({ ...serviceCommon, type: z.literal("shutdown-complete") }),
    ]),
    z.strictObject({ ...serviceCommon, type: z.literal("error"), ...serviceError }),
    z.strictObject({ ...serviceCommon, ...execution, type: z.literal("error"), ...serviceError }),
  ])
  .refine(
    (frame) =>
      frame.type !== "readopted" ||
      (frame.retainedFromByte <= frame.replayFromByte &&
        frame.replayFromByte <= frame.retainedToByte &&
        frame.disconnectByte <= frame.retainedToByte),
    "Replay output must lie within the retained range.",
  );
export type ExecdServiceReply = z.infer<typeof execdServiceReplySchema>;
export type ExecdTerminalOscFrame = Extract<ExecdServiceReply, { type: "terminal-osc" }>;
export type ExecdTerminalStatusFrame = Extract<ExecdServiceReply, { type: "terminal-status" }>;
export type ExecdTerminalAutoResponseFrame = Extract<
  ExecdServiceReply,
  { type: "terminal-auto-response" }
>;

/**
 * Opt-in length-prefixed binary framing mirroring `poracode-framing`.
 * Wire layout: `[u32 BE payload_len][u8 frame_kind][payload]`, where the
 * payload is UTF-8 JSON for `EXECD_FRAME_KIND_JSON` and
 * `[u32 BE exec_id_len][exec_id][u64 BE from_byte][u64 BE to_byte][raw bytes]`
 * for `EXECD_FRAME_KIND_PTY_OUTPUT`. The handshake stays newline-delimited;
 * binary frames start after `connect-accept`. The executor opts in through
 * `PORACODE_EXECD_BINARY_FRAMING=1`; NDJSON remains the fallback for older
 * executors, and the host detects each reply's framing from its first byte.
 */
export const EXECD_BINARY_FRAME_HEADER_BYTES = 5;
export const EXECD_FRAME_KIND_JSON = 0x01;
export const EXECD_FRAME_KIND_PTY_OUTPUT = 0x02;
const EXECD_PTY_OUTPUT_HEADER_BYTES = 4 + 8 + 8;

export type ExecdBinaryFrame =
  | { kind: "json"; payload: Uint8Array }
  | {
      kind: "pty-output";
      executionGenerationId: string;
      fromByte: number;
      toByte: number;
      data: Uint8Array;
    };

function binaryPayload(payloadLength: number): Buffer {
  if (payloadLength > EXECD_FRAME_MAX_BYTES) throw new Error("Executor frame is too large.");
  const frame = Buffer.alloc(EXECD_BINARY_FRAME_HEADER_BYTES + payloadLength);
  frame.writeUInt32BE(payloadLength, 0);
  return frame;
}

export function encodeExecdBinaryJsonFrame(payload: Uint8Array): Buffer {
  const frame = binaryPayload(payload.byteLength);
  frame[4] = EXECD_FRAME_KIND_JSON;
  Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(
    frame,
    EXECD_BINARY_FRAME_HEADER_BYTES,
  );
  return frame;
}

export function encodeExecdBinaryPtyOutputFrame(
  executionGenerationId: string,
  fromByte: number,
  toByte: number,
  data: Uint8Array,
): Buffer {
  const id = Buffer.from(executionGenerationId, "utf8");
  if (id.length === 0) throw new Error("Executor output identity is empty.");
  if (
    !Number.isSafeInteger(fromByte) ||
    !Number.isSafeInteger(toByte) ||
    fromByte < 0 ||
    toByte < fromByte ||
    toByte - fromByte !== data.byteLength
  )
    throw new Error("Executor output cursors differ from their data.");
  const payload = EXECD_PTY_OUTPUT_HEADER_BYTES + id.length + data.byteLength;
  const frame = binaryPayload(payload);
  frame[4] = EXECD_FRAME_KIND_PTY_OUTPUT;
  let offset = EXECD_BINARY_FRAME_HEADER_BYTES;
  frame.writeUInt32BE(id.length, offset);
  offset += 4;
  id.copy(frame, offset);
  offset += id.length;
  frame.writeBigUInt64BE(BigInt(fromByte), offset);
  frame.writeBigUInt64BE(BigInt(toByte), offset + 8);
  offset += 16;
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(frame, offset);
  return frame;
}

/**
 * Decode one complete binary frame. Payloads are views into `bytes`; nothing
 * is copied, base64-decoded, or JSON-scanned.
 */
export function decodeExecdBinaryFrame(bytes: Uint8Array): ExecdBinaryFrame {
  const frame = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (frame.length < EXECD_BINARY_FRAME_HEADER_BYTES)
    throw new Error("Executor frame is incomplete.");
  const payloadLength = frame.readUInt32BE(0);
  if (payloadLength > EXECD_FRAME_MAX_BYTES) throw new Error("Executor frame is too large.");
  if (frame.length !== EXECD_BINARY_FRAME_HEADER_BYTES + payloadLength)
    throw new Error("Executor frame length differs.");
  const payload = frame.subarray(EXECD_BINARY_FRAME_HEADER_BYTES);
  switch (frame[4]) {
    case EXECD_FRAME_KIND_JSON:
      return { kind: "json", payload };
    case EXECD_FRAME_KIND_PTY_OUTPUT: {
      if (payload.length < EXECD_PTY_OUTPUT_HEADER_BYTES)
        throw new Error("Executor output header is truncated.");
      const idLength = payload.readUInt32BE(0);
      const cursors = 4 + idLength;
      const dataAt = cursors + 16;
      if (payload.length < dataAt) throw new Error("Executor output header is truncated.");
      const executionGenerationId = new TextDecoder("utf-8", { fatal: true }).decode(
        payload.subarray(4, cursors),
      );
      if (executionGenerationId.length === 0) throw new Error("Executor output identity is empty.");
      const fromByte = Number(payload.readBigUInt64BE(cursors));
      const toByte = Number(payload.readBigUInt64BE(cursors + 8));
      const data = payload.subarray(dataAt);
      if (
        !Number.isSafeInteger(fromByte) ||
        !Number.isSafeInteger(toByte) ||
        toByte < fromByte ||
        toByte - fromByte !== data.length
      )
        throw new Error("Executor output cursors differ from their data.");
      return { kind: "pty-output", executionGenerationId, fromByte, toByte, data };
    }
    default:
      throw new Error("Executor frame kind is unknown.");
  }
}

/** Host-only IPC; phases keep admission closed while the host records inventory. */
export const EXECD_AUTHORITY_REQUEST = "execution-authority-v1";
export const execdAuthoritySchema = z.strictObject({ rootId: z.uuid(), ...authority });
export const execdAuthorityRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({
    version: z.literal(1),
    action: z.literal("prepare"),
    authority: execdAuthoritySchema,
    storeMode: z.enum(["create", "open"]),
  }),
  z.strictObject({
    version: z.literal(1),
    action: z.literal("offer"),
    authority: execdAuthoritySchema,
  }),
  z.strictObject({
    version: z.literal(1),
    action: z.literal("open"),
    authority: execdAuthoritySchema,
  }),
  z.strictObject({
    version: z.literal(1),
    action: z.literal("inventory"),
    authority: execdAuthoritySchema,
  }),
]);
export type ExecdAuthority = z.infer<typeof execdAuthoritySchema>;
export type ExecdAuthorityRequest = z.infer<typeof execdAuthorityRequestSchema>;
export const execdAuthorityReplySchema = z.union([
  z.strictObject({ version: z.literal(1), unavailable: z.literal(true) }),
  z.strictObject({ version: z.literal(1), ready: execdServiceReplySchema }),
  z.strictObject({ version: z.literal(1), barrier: execdServiceReplySchema }),
  z.strictObject({ version: z.literal(1), opened: execdServiceReplySchema }),
  z.strictObject({ version: z.literal(1), inventory: execdServiceReplySchema }),
]);

/** Decode one newline-stripped service frame without accepting duplicate JSON keys. */
export function parseExecdServiceReply(bytes: Uint8Array): ExecdServiceReply {
  if (bytes.byteLength >= EXECD_FRAME_MAX_BYTES) throw new Error("Executor frame is too large.");
  const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const value: unknown = JSON.parse(json);
  const objects: Array<Set<string> | null> = [];
  for (const token of json.matchAll(/"(?:[^"\\]|\\.)*"|\{|\}|\[|\]/gu)) {
    const part = token[0];
    if (part === "{") objects.push(new Set());
    else if (part === "[") objects.push(null);
    else if (part === "}" || part === "]") objects.pop();
    else {
      let next = token.index + part.length;
      while (next < json.length && /\s/u.test(json[next]!)) next++;
      if (json[next] !== ":") continue;
      const keys = objects.at(-1);
      const key = JSON.parse(part) as string;
      if (keys?.has(key)) throw new Error("Executor frame contains duplicate keys.");
      keys?.add(key);
    }
  }
  return execdServiceReplySchema.parse(value);
}

/** Opt-in version 6 inventory recovery. Version 5 remains the default. */
const recoveryCommon = { v: z.literal(6), rootId: z.uuid(), ...authority };
const recoveryBinding = z.strictObject({
  snapshotId: z.uuid(),
  rootId: z.uuid(),
  executorStoreId: z.uuid(),
  migrationId: z.uuid(),
  ...authority,
  executorInstanceId: z.uuid(),
  incarnation: cursor,
  revision: cursor,
  recordCount: cursor,
  highestAdmittedOperationSeq: cursor,
  highestAcceptedEpoch: cursor,
});
const recoveryInventoryItem = inventoryItem
  .safeExtend({
    outputDisposition: z.enum(["unknown", "pending", "acknowledged", "gap"]),
  })
  .refine(
    (item) =>
      (item.outputDisposition === "pending") ===
      (item.finalFromByte !== null && item.finalToByte !== null),
    "Pending output requires a final range.",
  );
const recoveryReceipt = { snapshotId: z.uuid(), receiptId: z.uuid() };
export const execdRecoveryRequestSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...recoveryCommon,
    type: z.literal("inventory-next"),
    snapshotId: z.uuid(),
    ordinal: cursor,
    afterSeq: cursor,
  }),
  z.strictObject({ ...recoveryCommon, type: z.literal("inventory-commit"), ...recoveryReceipt }),
  z.strictObject({ ...recoveryCommon, type: z.literal("open"), ...recoveryReceipt }),
]);
export const execdRecoveryReplySchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...recoveryCommon,
    type: z.literal("inventory-begin"),
    binding: recoveryBinding,
  }),
  z.strictObject({
    ...recoveryCommon,
    type: z.literal("inventory-page"),
    snapshotId: z.uuid(),
    ordinal: cursor,
    afterSeq: cursor,
    items: z.array(recoveryInventoryItem).max(128),
  }),
  z.strictObject({
    ...recoveryCommon,
    type: z.literal("inventory-end"),
    snapshotId: z.uuid(),
    pageCount: cursor,
    lastSeq: cursor,
  }),
  z.strictObject({ ...recoveryCommon, type: z.literal("inventory-fenced"), ...recoveryReceipt }),
  z.strictObject({ ...recoveryCommon, type: z.literal("opened"), ...recoveryReceipt }),
]);
export type ExecdRecoveryRequest = z.infer<typeof execdRecoveryRequestSchema>;
export type ExecdRecoveryReply = z.infer<typeof execdRecoveryReplySchema>;
