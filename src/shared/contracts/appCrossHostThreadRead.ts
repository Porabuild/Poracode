import { z } from "zod";
import { arrayBufferToBase64, base64ToUint8Array } from "../base64";
import { desktopActionReplySchema } from "./appDesktopAction";

/** Additive desktop-only mediation; old hosts do not advertise this capability. */
export const CROSS_HOST_THREAD_READ_VERSION = 1 as const;
export const APP_CROSS_HOST_THREAD_READ_TIMEOUT_MS = 60_000;

const PORTABLE_THREAD_REFERENCE_PREFIX = "xhost-thread-read:v1.";
const BOUND_THREAD_REFERENCE_PREFIX = "xhost-thread-read:v2.";
const PORTABLE_THREAD_REFERENCE_MAX_LENGTH = 2_048;
const portableIdentifierSchema = (max: number) => z.string().min(1).max(max);
const portableThreadReferenceSchema = z.strictObject({
  sourceHostId: portableIdentifierSchema(256),
  sourceThreadId: portableIdentifierSchema(512),
  grantId: z.uuidv4(),
});
const boundThreadReferenceSchema = portableThreadReferenceSchema.extend({
  brokerEpoch: z.uuidv4(),
  owner: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  responder: z.enum(["relay", "managed"]),
  proof: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
});

export type PortableCrossHostThreadReference = z.infer<typeof portableThreadReferenceSchema>;
export type BoundCrossHostThreadReference = z.infer<typeof boundThreadReferenceSchema>;

/** A credential-free, canonical reference whose random grant is unique to one mention. */
export function encodePortableCrossHostThreadReference(
  reference: PortableCrossHostThreadReference,
): string {
  const parsed = portableThreadReferenceSchema.parse(reference);
  for (const id of [parsed.sourceHostId, parsed.sourceThreadId]) {
    for (let index = 0; index < id.length; index += 1) {
      const code = id.charCodeAt(index);
      if (code < 32 || code === 127) throw new Error("Invalid cross-host thread reference.");
    }
  }
  const json = JSON.stringify({
    sourceHostId: parsed.sourceHostId,
    sourceThreadId: parsed.sourceThreadId,
    grantId: parsed.grantId,
  });
  const encoded = arrayBufferToBase64(new TextEncoder().encode(json))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
  const result = PORTABLE_THREAD_REFERENCE_PREFIX + encoded;
  if (result.length > PORTABLE_THREAD_REFERENCE_MAX_LENGTH)
    throw new Error("Cross-host thread reference is too large.");
  return result;
}

/** Host-issued receipt, bound to a target, authenticated principal and broker epoch. */
export function encodeBoundCrossHostThreadReference(
  reference: BoundCrossHostThreadReference,
): string {
  const parsed = boundThreadReferenceSchema.parse(reference);
  // Apply the same identifier validation as the portable v1 encoder.
  encodePortableCrossHostThreadReference({
    sourceHostId: parsed.sourceHostId,
    sourceThreadId: parsed.sourceThreadId,
    grantId: parsed.grantId,
  });
  const json = JSON.stringify(parsed);
  const encoded = arrayBufferToBase64(new TextEncoder().encode(json))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
  const result = BOUND_THREAD_REFERENCE_PREFIX + encoded;
  if (result.length > PORTABLE_THREAD_REFERENCE_MAX_LENGTH)
    throw new Error("Cross-host thread reference is too large.");
  return result;
}

function parseReference<T>(
  value: string,
  prefix: string,
  schema: z.ZodType<T>,
  encode: (reference: T) => string,
): T | undefined {
  if (value.length > PORTABLE_THREAD_REFERENCE_MAX_LENGTH || !value.startsWith(prefix))
    return undefined;
  const encoded = value.slice(prefix.length);
  if (!/^[A-Za-z0-9_-]+$/u.test(encoded)) return undefined;
  try {
    const bytes = base64ToUint8Array(encoded.replaceAll("-", "+").replaceAll("_", "/"));
    const parsed = schema.safeParse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown,
    );
    if (!parsed.success || encode(parsed.data) !== value) return undefined;
    return parsed.data;
  } catch {
    return undefined;
  }
}

export function parseBoundCrossHostThreadReference(
  value: string,
): BoundCrossHostThreadReference | undefined {
  return parseReference(
    value,
    BOUND_THREAD_REFERENCE_PREFIX,
    boundThreadReferenceSchema,
    encodeBoundCrossHostThreadReference,
  );
}

/** Refuse aliases, malformed UTF-8, future versions and noncanonical JSON. */
export function parsePortableCrossHostThreadReference(
  value: string,
): PortableCrossHostThreadReference | undefined {
  if (value.startsWith(BOUND_THREAD_REFERENCE_PREFIX))
    return parseBoundCrossHostThreadReference(value);
  return parseReference(
    value,
    PORTABLE_THREAD_REFERENCE_PREFIX,
    portableThreadReferenceSchema,
    encodePortableCrossHostThreadReference,
  );
}

/** Parse the portable form; pairing is checked separately by the renderer. */
export function parseCrossHostThreadReference(
  value: string,
): PortableCrossHostThreadReference | undefined {
  return parsePortableCrossHostThreadReference(value);
}

export const appCrossHostThreadReadRequestSchema = z.strictObject({
  version: z.literal(CROSS_HOST_THREAD_READ_VERSION),
  threadId: z.string().refine((value) => parseCrossHostThreadReference(value) !== undefined),
  receivingThreadId: z.string().min(1).max(512).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  before: z.number().int().nonnegative().optional(),
  maxChars: z.number().int().min(500).max(10_000).optional(),
});
export type AppCrossHostThreadReadRequest = z.infer<typeof appCrossHostThreadReadRequestSchema>;

export const appCrossHostThreadReadResultSchema = z.strictObject({
  threadId: z.string().min(1),
  messageCount: z.number().int().nonnegative(),
  nextCursor: z.number().int().nonnegative().optional(),
  items: z
    .array(
      z.strictObject({
        itemId: z.string().min(1),
        role: z.enum(["user", "assistant"]),
        type: z.string().min(1),
        state: z.enum(["started", "updated", "completed"]),
        text: z.string().optional(),
        truncated: z.literal(true).optional(),
      }),
    )
    .max(100),
});
export type AppCrossHostThreadReadResult = z.infer<typeof appCrossHostThreadReadResultSchema>;
export const appCrossHostThreadReadReplySchema = desktopActionReplySchema(
  appCrossHostThreadReadResultSchema,
);

export const CROSS_HOST_READ_RELAY_VERSION = 1 as const;
export const CROSS_HOST_READ_RELAY_WS_PARAM = "crossHostReadRelay";
/** Includes JSON escaping and envelope overhead; remains below the WS max payload. */
export const CROSS_HOST_READ_RELAY_MAX_FRAME_BYTES = 512 * 1024;
export const CROSS_HOST_READ_RELAY_MAX_TTL_MS = 60 * 60 * 1_000;

const relayReferenceFields = {
  targetThreadId: portableIdentifierSchema(512),
  reference: z
    .string()
    .max(PORTABLE_THREAD_REFERENCE_MAX_LENGTH)
    .regex(/^xhost-thread-read:v[12]\.[A-Za-z0-9_-]+$/u),
  sourceHostId: portableIdentifierSchema(256),
  sourceThreadId: portableIdentifierSchema(512),
  grantId: z.uuidv4(),
};

export const crossHostReadRelayRegistrationSchema = z.strictObject({
  targetThreadId: relayReferenceFields.targetThreadId,
  reference: relayReferenceFields.reference.optional(),
  sourceHostId: relayReferenceFields.sourceHostId,
  sourceThreadId: relayReferenceFields.sourceThreadId,
  grantId: relayReferenceFields.grantId,
  responder: z.enum(["relay", "managed"]),
  socketNonce: z.uuidv4().optional(),
  ttlMs: z.number().int().min(1).max(CROSS_HOST_READ_RELAY_MAX_TTL_MS),
});
export type CrossHostReadRelayRegistration = z.infer<typeof crossHostReadRelayRegistrationSchema>;
export const crossHostReadRelayRegistrationResponseSchema = z.strictObject({
  ok: z.literal(true),
  reference: relayReferenceFields.reference,
});

export const crossHostReadRelayRequestSchema = z.strictObject({
  type: z.literal("cross-host-read-request"),
  ...relayReferenceFields,
  requestId: z.uuidv4(),
  timeoutMs: z.number().int().min(1).max(APP_CROSS_HOST_THREAD_READ_TIMEOUT_MS),
  limit: z.number().int().min(1).max(100).optional(),
  before: z.number().int().nonnegative().optional(),
  maxChars: z.number().int().min(500).max(10_000).optional(),
});
export type CrossHostReadRelayRequest = z.infer<typeof crossHostReadRelayRequestSchema>;

export const crossHostReadRelayCancelSchema = z.strictObject({
  type: z.literal("cross-host-read-cancel"),
  requestId: z.uuidv4(),
  grantId: z.uuidv4(),
});
export type CrossHostReadRelayCancel = z.infer<typeof crossHostReadRelayCancelSchema>;

export const crossHostReadRelayResultSchema = z.strictObject({
  type: z.literal("cross-host-read-result"),
  requestId: z.uuidv4(),
  targetThreadId: portableIdentifierSchema(512),
  reference: relayReferenceFields.reference,
  grantId: z.uuidv4(),
  outcome: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("ok"), page: appCrossHostThreadReadResultSchema }),
    z.strictObject({
      status: z.literal("error"),
      code: z.enum(["unavailable", "cancelled", "timeout", "401", "403", "404", "409", "500"]),
    }),
  ]),
});
export type CrossHostReadRelayResult = z.infer<typeof crossHostReadRelayResultSchema>;
