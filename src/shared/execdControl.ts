import { z } from "zod";
import {
  execdAuthoritySchema,
  execdProvisioningSchema,
  execdServiceReplySchema,
  execdServiceRequestSchema,
} from "./contracts/execd";
import {
  projectLocationSchema,
  sessionRefSchema,
  threadAttentionSchema,
  threadStatusSchema,
} from "./contracts/common";
import { threadConfigSchema } from "./contracts/config";
import {
  MAX_TERMINAL_GENERATION_BOUNDARIES,
  terminalGenerationBoundarySchema,
} from "./contracts/thread";

// V1 carried no credentials and cannot establish a v3 service. Refuse it before spawn.
export const EXECD_CONTROL_VERSION = 2;
const version = z.literal(EXECD_CONTROL_VERSION);
export const execdControlLostSchema = z.strictObject({
  kind: z.literal("execd-control-lost"),
  version,
});
export type ExecdControlLost = z.infer<typeof execdControlLostSchema>;
const expected = z.strictObject({
  executorStoreId: z.uuid(),
  pid: z.int().positive().max(0xffff_ffff),
  creationTicks: z.string().regex(/^[1-9][0-9]{0,19}$/u),
  bootId: z.uuid(),
});
/**
 * Exported for the WSL wslexec-v2 recovery transport, which carries the same
 * persisted-session payload beside a WSL executor identity instead of an execd
 * execution identity. The shape is unchanged and remains the single schema.
 */
export const execdRecoverySessionSchema = z
  .strictObject({
    threadId: z.string().min(1).max(200),
    agentKind: z.string().min(1),
    projectLocation: projectLocationSchema,
    config: threadConfigSchema,
    status: threadStatusSchema,
    attention: threadAttentionSchema,
    sessionRef: sessionRefSchema.optional(),
    canResumeWithConfig: z.boolean(),
    scrollback: z.string().max(200_000),
    outputLength: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    generationBoundaries: z
      .array(terminalGenerationBoundarySchema)
      .max(MAX_TERMINAL_GENERATION_BOUNDARIES)
      .optional(),
  })
  .refine((value) => value.outputLength >= value.scrollback.length);
export const execdControlRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({
    version,
    action: z.literal("prepare"),
    authority: execdAuthoritySchema,
    provisioning: execdProvisioningSchema,
    incarnation: z.int().positive().max(Number.MAX_SAFE_INTEGER),
    reconnect: z.boolean(),
    expected: expected.optional(),
  }),
  z.strictObject({ version, action: z.literal("offer"), authority: execdAuthoritySchema }),
  z.strictObject({ version, action: z.literal("open"), authority: execdAuthoritySchema }),
  z.strictObject({ version, action: z.literal("inventory"), authority: execdAuthoritySchema }),
  z.strictObject({
    version,
    action: z.literal("readopt"),
    request: execdServiceRequestSchema.refine((value) => value.type === "readopt"),
  }),
  z.strictObject({
    version,
    action: z.literal("attach"),
    executionGenerationId: z.uuid(),
    session: execdRecoverySessionSchema,
  }),
  z.strictObject({
    version,
    action: z.literal("collect-final"),
    executionGenerationId: z.uuid(),
    operationId: z.uuid(),
    operationSeq: z.int().positive().max(Number.MAX_SAFE_INTEGER),
    leaseId: z.uuid(),
    streamGenerationId: z.uuid(),
    committedHighWaterByte: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    finalToByte: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    exitCode: z.int(),
    session: execdRecoverySessionSchema,
  }),
]);
export const execdControlReplySchema = z.union([
  z.strictObject({ version, unavailable: z.literal(true) }),
  z.strictObject({ version, ready: execdServiceReplySchema }),
  z.strictObject({ version, barrier: execdServiceReplySchema }),
  z.strictObject({ version, opened: execdServiceReplySchema }),
  z.strictObject({ version, inventory: execdServiceReplySchema }),
  z.strictObject({ version, readopted: execdServiceReplySchema }),
  z.strictObject({ version, attached: z.literal(true) }),
  z.strictObject({ version, collected: z.literal(true) }),
]);
export type ExecdControlRequest = z.infer<typeof execdControlRequestSchema>;
export type ExecdRecoverySession = z.infer<typeof execdRecoverySessionSchema>;
