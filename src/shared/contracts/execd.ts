import { z } from "zod";

// A new private, non-persistent protocol. There are no earlier execd peers;
// future versions must be refused before an execution is started.
export const EXECD_PROTOCOL_VERSION = 1;
export const EXECD_HELPER_VERSION = "0.1.0";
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
