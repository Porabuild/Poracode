import { z } from "zod";

// A new private, non-persistent protocol. There are no earlier execd peers;
// future versions must be refused before an execution is started.
export const EXECD_PROTOCOL_VERSION = 1;
/** R2 service frames are separately versioned until the service replaces the v1 PTY. */
export const EXECD_SERVICE_PROTOCOL_VERSION = 2;
export const EXECD_HELPER_VERSION = "0.1.0";
export const EXECD_SERVICE_HELPER_VERSION = "0.2.0";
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
export const execdExecutionIdentitySchema = execdAdmissionIdentitySchema
  .extend({ operationId: z.uuid() })
  .refine(
    (value) => value.operationId === value.executionGenerationId,
    "Execution generation must match its launch operation.",
  );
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
  serviceNonce: z.string().regex(/^[0-9a-f]{48}$/u),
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
  streamGenerationId: z.literal(1),
};
const creationTicks = z.string().regex(/^[1-9][0-9]{0,19}$/u);
const executorPid = z.int().positive().max(0xffff_ffff);
const inventoryItem = z.strictObject({
  operationId: z.uuid(),
  operationSeq: z.int().positive().max(Number.MAX_SAFE_INTEGER),
  executionGenerationId: z.uuid(),
  leaseId: z.uuid(),
  scopeKey,
  state: z.enum([
    "starting",
    "running",
    "exited",
    "retiring",
    "retired",
    "unresolved",
    "not-admitted",
  ]),
  pid: executorPid.nullable(),
  creationTicks: creationTicks.nullable(),
  jobName: nonemptyText.max(512).nullable(),
  proof: z
    .strictObject({
      executorConfirmed: z.literal(true),
      kernelEmpty: z.literal(true),
      resourcesJoined: z.literal(true),
      launchEffectsFenced: z.literal(true),
    })
    .nullable(),
});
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
    z.strictObject({ ...serviceCommon, ...authority, type: z.literal("epoch-offer") }),
    z.strictObject({ ...serviceCommon, ...authority, type: z.literal("epoch-open") }),
    z.strictObject({ ...serviceCommon, ...authority, type: z.literal("inventory") }),
    z.strictObject({
      ...serviceCommon,
      ...authority,
      ...execution,
      type: z.literal("start"),
      scopeKey,
      command: nonemptyText,
      args: z.array(text).max(4096),
      cwd: nonemptyText,
      env: z.record(envKey, text),
      cols: dimension,
      rows: dimension,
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
  );
export type ExecdServiceRequest = z.infer<typeof execdServiceRequestSchema>;

export const execdServiceReplySchema = z.union([
  z.discriminatedUnion("type", [
    z.strictObject({
      ...serviceCommon,
      type: z.literal("service-ready"),
      executorVersion: z.literal(EXECD_SERVICE_HELPER_VERSION),
      protocolVersion: z.literal(EXECD_SERVICE_PROTOCOL_VERSION),
      platform: z.literal("win32"),
      arch: z.enum(["x64", "arm64"]),
      executorInstanceId: z.uuid(),
      executorStoreId: z.uuid(),
      pid: executorPid,
      bootId: z.uuid(),
      highestAcceptedEpoch: cursor,
      highestAdmittedOperationSeq: cursor,
      capabilities: z
        .array(z.string().max(128))
        .max(32)
        .refine((value) =>
          [
            "windows-conpty-v2",
            "executor-inventory-v2",
            "epoch-barrier-v1",
            "named-job-custody-v1",
          ].every((capability) => value.includes(capability)),
        ),
    }),
    z.strictObject({
      ...serviceCommon,
      ...authority,
      ...inventory,
      type: z.literal("epoch-barrier"),
    }),
    z.strictObject({ ...serviceCommon, ...authority, type: z.literal("epoch-opened") }),
    z.strictObject({ ...serviceCommon, ...authority, ...inventory, type: z.literal("inventory") }),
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
      type: z.literal("exited"),
      exitCode: z.int(),
    }),
    z.strictObject({ ...serviceCommon, ...execution, type: z.literal("retired") }),
    z.strictObject({ ...serviceCommon, type: z.literal("shutdown-complete") }),
  ]),
  z.strictObject({ ...serviceCommon, type: z.literal("error"), ...serviceError }),
  z.strictObject({ ...serviceCommon, ...execution, type: z.literal("error"), ...serviceError }),
]);
export type ExecdServiceReply = z.infer<typeof execdServiceReplySchema>;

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
