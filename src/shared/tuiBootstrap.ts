import { z } from "zod";

// Version 2 adds the saved-session auth variant; version 3 adds `server` for a
// paired remote host. CLI/TUI ship together; a TUI launched by a CLI of
// another version refuses cleanly, never degrades.
export const TUI_BOOTSTRAP_VERSION = 3;
export const TUI_HOME_DIRECTORY = "tui";
export const TUI_LAST_MODEL_FILE_NAME = "last-model.json";
// V2 pins the runtime. Keep writing V1 for selections without a runtime.
export const TUI_LAST_MODEL_VERSION = 2;
export const TUI_LAST_MODEL_LEGACY_VERSION = 1;

export const tuiBootstrapArgsSchema = z
  .strictObject({
    continue: z.boolean().optional(),
    sessionId: z.string().min(1).optional(),
    prompt: z.string().optional(),
    auto: z.boolean().optional(),
    // `--repo` values. A TUI without this key refuses the launch.
    repositories: z.array(z.string().min(1)).min(1).optional(),
  })
  .default({});

const tuiBootstrapBase = {
  version: z.literal(TUI_BOOTSTRAP_VERSION),
  appVersion: z.string().min(1),
  home: z.string().min(1),
  directory: z.string().min(1),
  projectId: z.string().min(1).optional(),
  args: tuiBootstrapArgsSchema,
  // A paired remote host; absent means the local host. Its session lives in
  // tuiSessionDirectory(home, server.id), and `directory` is only this
  // machine's launch folder, never a path on that host.
  server: z
    .strictObject({ id: z.string().regex(/^s-[0-9a-f]{12}$/u), name: z.string().min(1) })
    .optional(),
};

export const tuiBootstrapSchema = z.discriminatedUnion("auth", [
  z.strictObject({ ...tuiBootstrapBase, auth: z.literal("pairing"), pairingUrl: z.string().url() }),
  // Session mode carries no credentials — the TUI loads session.json from the
  // server's session directory itself so rotation stays single-file
  // authoritative.
  z.strictObject({ ...tuiBootstrapBase, auth: z.literal("session") }),
]);
export type TuiBootstrap = z.infer<typeof tuiBootstrapSchema>;

export const tuiLastModelSchema = z
  .object({
    version: z.literal(TUI_LAST_MODEL_LEGACY_VERSION),
    provider: z.string().min(1),
    model: z.string().min(1),
    effort: z.string().min(1).optional(),
    fast: z.boolean().optional(),
    thinking: z.boolean().optional(),
    contextSize: z.string().min(1).optional(),
    approvalPolicy: z.string().min(1).optional(),
    sandboxMode: z.string().min(1).optional(),
    updatedAt: z.string().min(1),
  })
  .passthrough();
export type TuiLastModel = z.infer<typeof tuiLastModelSchema>;

// Readers of V2 must carry the runtime to launch, since the same model can
// appear on different accounts.
export const tuiRuntimeLastModelSchema = z.discriminatedUnion("version", [
  tuiLastModelSchema,
  tuiLastModelSchema.extend({
    version: z.literal(TUI_LAST_MODEL_VERSION),
    runtimeVariant: z.string().min(1),
  }),
]);

export type TuiRuntimeLastModel = z.infer<typeof tuiRuntimeLastModelSchema>;

export class UnsupportedTuiBootstrapVersionError extends Error {
  constructor() {
    super("This TUI build does not match this Poracode CLI; reinstall/update");
    this.name = "UnsupportedTuiBootstrapVersionError";
  }
}

export function parseTuiBootstrap(value: unknown): TuiBootstrap {
  const version = z.object({ version: z.unknown() }).safeParse(value);
  if (!version.success || version.data.version !== TUI_BOOTSTRAP_VERSION)
    throw new UnsupportedTuiBootstrapVersionError();
  return tuiBootstrapSchema.parse(value);
}
