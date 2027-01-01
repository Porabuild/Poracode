import { sharedSettingsSchema } from "@/shared/settings";
import type { ChildProcess } from "node:child_process";
import { z } from "zod";
import {
  settingsMutationSchema,
  settingsSubjectId,
  type SettingsMutation,
  type SettingsMutationResult,
  type SettingsSnapshot,
} from "@/shared/settingsTransactions";
import { isTelemetryHardDisabledByEnv } from "@/shared/telemetryConsent";

export interface PrivacyAuthority {
  read(): Promise<
    Pick<SettingsSnapshot, "authorityId" | "revisions"> & {
      settings: Pick<SettingsSnapshot["settings"], "privacy"> &
        Partial<Pick<SettingsSnapshot["settings"], "favoriteModels" | "commitDefaultAction">>;
    }
  >;
  mutate(edit: SettingsMutation): Promise<SettingsMutationResult>;
}

const consentSubject = { kind: "field", field: "privacy" } as const;
const consentValue = z
  .object({
    productAnalytics: z.boolean(),
    crashReports: z.boolean(),
    nativeCrashDumps: z.boolean(),
    consentDecided: z.literal(true),
  })
  .strict();
const message = z
  .object({
    type: z.literal("privacy-v1"),
    id: z.number().int().positive(),
    mutation: settingsMutationSchema.nullable(),
  })
  .strict();

export async function desktopPrivacyReply(
  input: unknown,
  owner: PrivacyAuthority,
  env: NodeJS.ProcessEnv,
) {
  const request = message.safeParse(input);
  if (!request.success) return;
  const { type, id, mutation } = request.data;
  try {
    let ok = mutation === null;
    if (mutation) {
      const edit = mutation.edits[0];
      if (
        isTelemetryHardDisabledByEnv(env) ||
        mutation.edits.length !== 1 ||
        edit?.operation !== "set" ||
        edit.subject.kind !== "field" ||
        edit.subject.field !== "privacy"
      )
        return { type, id, ok: false };
      const next = consentValue.parse(edit.value);
      if (next.nativeCrashDumps && !next.crashReports) return { type, id, ok: false };
      ok = (await owner.mutate(mutation)).status === "committed";
    }
    const { authorityId, revisions, settings } = await owner.read();
    const { productAnalytics, crashReports, nativeCrashDumps, consentDecided } = settings.privacy;
    return {
      type,
      id,
      ok,
      snapshot: {
        authorityId,
        revision: revisions[settingsSubjectId(consentSubject)] ?? "missing",
        privacy: { productAnalytics, crashReports, nativeCrashDumps, consentDecided },
      },
    };
  } catch {
    return { type, id, ok: false };
  }
}

const picker = z
  .object({
    type: z.literal("picker-v1"),
    id: z.number().int().nonnegative(),
    change: z
      .object({
        key: z.enum(["favoriteModels", "commitDefaultAction"]),
        revision: z.number().int().positive(),
        base: z.string(),
        patch: z.record(z.string(), z.unknown()),
      })
      .strict()
      .nullable(),
  })
  .strict();

export async function desktopPickerReply(input: unknown, owner: PrivacyAuthority) {
  const request = picker.safeParse(input);
  if (!request.success) return;
  const { type, id, change } = request.data;
  try {
    let snapshot = await owner.read();
    let ok = !change;
    if (change) {
      const key = change.key;
      if (
        !id ||
        change.revision !== id ||
        Object.keys(change.patch).length !== 1 ||
        !Object.hasOwn(change.patch, key)
      )
        return { type, id, ok: false };
      if ((JSON.stringify(snapshot.settings[key]) ?? "") === change.base) {
        const subject = { kind: "field" as const, field: key };
        const value = z.json().parse(sharedSettingsSchema.shape[key].parse(change.patch[key]));
        const result = await owner.mutate({
          version: 1,
          authorityId: snapshot.authorityId,
          edits: [
            {
              operation: "set",
              subject,
              expectedRevision: snapshot.revisions[settingsSubjectId(subject)] ?? "missing",
              value,
            },
          ],
        });
        ok = result.status === "committed";
        snapshot = await owner.read();
      }
    }
    const { favoriteModels, commitDefaultAction } = snapshot.settings;
    return { type, id, ok, snapshot: { favoriteModels, commitDefaultAction } };
  } catch {
    return { type, id, ok: false };
  }
}

// Optional private v1 messages after ready. Old children never request them.
// The child has one outstanding edit per subject group. Never log pipe data.
export function listenForDesktopPrivacy(
  child: ChildProcess,
  owner: PrivacyAuthority,
  env: NodeJS.ProcessEnv,
  active: () => boolean,
) {
  let pending = "",
    discard = false;
  const busy = new Set<string>();
  const respond = (input: unknown) => {
    if (!active() || !input || typeof input !== "object" || !("type" in input)) return;
    const type = input.type;
    if (type !== "privacy-v1" && type !== "picker-v1") return;
    if (busy.has(type)) {
      if ("id" in input && Number.isSafeInteger(input.id) && child.stdin?.writable) {
        child.stdin.write(JSON.stringify({ type, id: input.id, ok: false }) + "\n");
      }
      return;
    }
    busy.add(type);
    const result =
      type === "privacy-v1"
        ? desktopPrivacyReply(input, owner, env)
        : desktopPickerReply(input, owner);
    void result
      .then((reply) => {
        if (!reply || !active() || !child.stdin?.writable) return;
        const line = JSON.stringify(reply);
        child.stdin.write(
          (Buffer.byteLength(line) <= 16384
            ? line
            : JSON.stringify({ type, id: reply.id, ok: false })) + "\n",
        );
      })
      .finally(() => {
        busy.delete(type);
      });
  };
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    for (const part of chunk.split(/(?<=\n)/u)) {
      if (pending.length + part.length > 16384) discard = true;
      if (!discard) pending += part;
      if (!part.endsWith("\n")) continue;
      const line = discard ? "" : pending;
      pending = "";
      discard = false;
      if (!line) continue;
      try {
        respond(JSON.parse(line));
      } catch {
        continue;
      }
    }
  });
  respond({ type: "picker-v1", id: 0, change: null });
}
