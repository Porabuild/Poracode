import { z } from "zod";

export const SUPERVISOR_NATIVE_HOST_PROTOCOL_VERSION = 1 as const;
export const SUPERVISOR_NATIVE_HOST_REQUEST = "supervisor-native-host-request" as const;
export const SUPERVISOR_NATIVE_HOST_REPLY = "supervisor-native-host-reply" as const;

export const supervisorNativeHostOperationSchema = z.enum([
  "wsl.listDistros",
  "wsl.probeHostAccess",
  "windows.listAvailableShells",
  "hook.accept",
  "links.preview",
  "plugins.artwork",
  "plugins.packageDigest",
  "pi.listSessions",
  "acp.readTextFile",
  "skills.scanRootPage",
  "skills.readSkillFile",
  "workflow.validate",
]);
export type SupervisorNativeHostOperation = z.infer<typeof supervisorNativeHostOperationSchema>;
export const wslDistroNamesSchema = z.array(z.string().min(1).max(256)).max(256);
export const wslHostAccessSchema = z.union([
  z.strictObject({ kind: z.literal("loopback") }),
  z.strictObject({
    kind: z.literal("gateway"),
    ip: z
      .string()
      .regex(/^(?:\d{1,3}\.){3}\d{1,3}$/u)
      .refine((value) => value.split(".").every((octet) => Number(octet) <= 255)),
  }),
]);
export const availableWindowsShellsSchema = z
  .array(
    z.strictObject({
      path: z.string().min(1).max(32_768),
      kind: z.enum(["pwsh", "powershell", "cmd"]),
      version: z.string().min(1).max(64).optional(),
    }),
  )
  .max(256);
export const nativeSkillRootPageSchema = z.strictObject({
  entries: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(255),
        directory: z.boolean(),
        symlink: z.boolean(),
      }),
    )
    .max(64),
  next_offset: z.number().int().nonnegative().max(1_000_000).nullable(),
});
export const nativeSkillFileSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("ok"), content: z.string().max(1_048_576) }),
  z.strictObject({ state: z.enum(["missing", "too-large", "read-error"]) }),
]);
export type NativeSkillRootPage = z.infer<typeof nativeSkillRootPageSchema>;
export type NativeSkillFile = z.infer<typeof nativeSkillFileSchema>;
export const nativeWorkflowValidationResultSchema = z.strictObject({ valid: z.literal(true) });

const boundedPath = z.string().min(1).max(32_768);
export const nativePluginDigestSchema = z.strictObject({
  digest: z.string().regex(/^[0-9a-f]{64}$/u),
});
export const nativePluginArtworkSchema = z.strictObject({
  bytesBase64: z.string().max(4 * Math.ceil((10 * 1024 * 1024) / 3)),
});
export const nativeLinkPreviewSchema = z.strictObject({ html: z.string().max(256 * 1024) });
export const nativePiSessionsSchema = z.strictObject({
  sessions: z.array(z.strictObject({ id: z.string(), path: boundedPath, mtimeMs: z.number() })),
});
export const nativeAcpReadSchema = z.union([
  z.strictObject({ content: z.string() }),
  z.strictObject({ code: z.string().min(1).max(64) }),
]);

const requestBase = {
  kind: z.literal(SUPERVISOR_NATIVE_HOST_REQUEST),
  version: z.literal(SUPERVISOR_NATIVE_HOST_PROTOCOL_VERSION),
  id: z.string().uuid(),
};
const requestSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    ...requestBase,
    operation: z.literal("wsl.listDistros"),
    payload: z.strictObject({}),
  }),
  z.strictObject({
    ...requestBase,
    operation: z.literal("wsl.probeHostAccess"),
    payload: z.strictObject({ distro: z.string().min(1).max(256) }),
  }),
  z.strictObject({
    ...requestBase,
    operation: z.literal("windows.listAvailableShells"),
    payload: z.strictObject({}),
  }),
  z.strictObject({
    ...requestBase,
    operation: z.literal("hook.accept"),
    payload: z.strictObject({ body: z.string().max(64 * 1024) }),
  }),
  z.strictObject({
    ...requestBase,
    operation: z.literal("plugins.packageDigest"),
    payload: z.strictObject({ root: boundedPath }),
  }),
  z.strictObject({
    ...requestBase,
    operation: z.literal("plugins.artwork"),
    payload: z.union([
      z.strictObject({ url: boundedPath }),
      z.strictObject({
        root: boundedPath,
        path: boundedPath,
        maxBytes: z
          .number()
          .int()
          .min(1)
          .max(10 * 1024 * 1024)
          .optional(),
      }),
    ]),
  }),
  z.strictObject({
    ...requestBase,
    operation: z.literal("links.preview"),
    payload: z.strictObject({ url: z.string().min(1).max(32_768) }),
  }),
  z.strictObject({
    ...requestBase,
    operation: z.literal("pi.listSessions"),
    payload: z.strictObject({ root: boundedPath, cwd: boundedPath }),
  }),
  z.strictObject({
    ...requestBase,
    operation: z.literal("acp.readTextFile"),
    payload: z.strictObject({
      path: boundedPath,
      line: z.number().int().positive().nullable(),
      limit: z.number().int().nonnegative().nullable(),
    }),
  }),
  z.strictObject({
    ...requestBase,
    operation: z.literal("skills.scanRootPage"),
    payload: z.strictObject({
      root: z.string().min(1).max(32_768),
      offset: z.number().int().nonnegative().max(1_000_000),
    }),
  }),
  z.strictObject({
    ...requestBase,
    operation: z.literal("skills.readSkillFile"),
    payload: z.strictObject({
      root: z.string().min(1).max(32_768),
      folderName: z.string().min(1).max(255),
    }),
  }),
  z.strictObject({
    ...requestBase,
    operation: z.literal("workflow.validate"),
    payload: z.strictObject({
      stages: z
        .array(
          z.strictObject({
            id: z.string().max(32_768),
            depends_on: z.array(z.string().max(32_768)).max(128),
            write_scope: z.array(z.string().max(32_768)).max(64),
          }),
        )
        .max(128),
      retryModes: z.array(z.enum(["startup", "any-failure"])).max(128),
    }),
  }),
]);

const replySchema = z.union([
  z.strictObject({
    kind: z.literal(SUPERVISOR_NATIVE_HOST_REPLY),
    version: z.literal(SUPERVISOR_NATIVE_HOST_PROTOCOL_VERSION),
    id: z.string().uuid(),
    ok: z.literal(true),
    data: z.unknown(),
  }),
  z.strictObject({
    kind: z.literal(SUPERVISOR_NATIVE_HOST_REPLY),
    version: z.literal(SUPERVISOR_NATIVE_HOST_PROTOCOL_VERSION),
    id: z.string().uuid(),
    ok: z.literal(false),
    error: z.string(),
  }),
]);

export type SupervisorNativeHostRequest = z.infer<typeof requestSchema>;
export type SupervisorNativeHostReply = z.infer<typeof replySchema>;

export function parseSupervisorNativeHostRequest(
  value: unknown,
): SupervisorNativeHostRequest | null {
  const result = requestSchema.safeParse(value);
  return result.success ? result.data : null;
}

export function parseSupervisorNativeHostReply(value: unknown): SupervisorNativeHostReply | null {
  const result = replySchema.safeParse(value);
  return result.success ? result.data : null;
}
