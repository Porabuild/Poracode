import { sharedSettingsSchema } from "@/shared/settings";
import {
  BLOOD_FRONTEND_STDIN_LINE_MAX,
  bloodFrontendPrivacyRequestSchema,
  bloodFrontendPickerRequestSchema,
  bloodFrontendConsentSchema,
} from "@/shared/bloodFrontend";
import { z } from "zod";
import {
  settingsSubjectId,
  type SettingsMutation,
  type SettingsMutationResult,
  type SettingsSnapshot,
} from "@/shared/settingsTransactions";
import {
  isTelemetryHardDisabledByEnv,
  telemetryConsentFromPrivacy,
} from "@/shared/telemetryConsent";

export interface PrivacyAuthority {
  read(): Promise<
    Pick<SettingsSnapshot, "authorityId" | "revisions"> & {
      settings: {
        privacy?: Partial<SettingsSnapshot["settings"]["privacy"]> | undefined;
      } & Partial<Pick<SettingsSnapshot["settings"], "favoriteModels" | "commitDefaultAction">>;
    }
  >;
  mutate(edit: SettingsMutation): Promise<SettingsMutationResult>;
}

const consentSubject = { kind: "field", field: "privacy" } as const;
function requestId(input: unknown) {
  if (!input || typeof input !== "object" || !("id" in input)) return;
  const id = input.id;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function rejected(input: unknown, type: "privacy-v1" | "picker-v1") {
  const id = requestId(input);
  return id === undefined ? undefined : { type, id, ok: false };
}

export async function desktopPrivacyReply(
  input: unknown,
  owner: PrivacyAuthority,
  env: NodeJS.ProcessEnv,
) {
  const request = bloodFrontendPrivacyRequestSchema.safeParse(input);
  if (!request.success) return rejected(input, "privacy-v1");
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
      const next = bloodFrontendConsentSchema.parse(edit.value);
      if (next.nativeCrashDumps && !next.crashReports) return { type, id, ok: false };
      ok = (await owner.mutate(mutation)).status === "committed";
    }
    const { authorityId, revisions, settings } = await owner.read();
    return {
      type,
      id,
      ok,
      snapshot: {
        authorityId,
        revision: revisions[settingsSubjectId(consentSubject)] ?? "missing",
        privacy: telemetryConsentFromPrivacy(settings.privacy),
      },
    };
  } catch {
    return { type, id, ok: false };
  }
}

export async function desktopPickerReply(input: unknown, owner: PrivacyAuthority) {
  const request = bloodFrontendPickerRequestSchema.safeParse(input);
  if (!request.success) return rejected(input, "picker-v1");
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
        // Validate the known fields without stripping metadata from older or
        // newer entries, or inserting defaults into unchanged favorites.
        sharedSettingsSchema.shape[key].parse(change.patch[key]);
        const value = z.json().parse(change.patch[key]);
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
export function desktopSettingsReceiver(
  send: (reply: object) => void,
  owner: PrivacyAuthority,
  env: NodeJS.ProcessEnv,
  active: () => boolean,
) {
  const busy = new Set<string>();
  const respond = (input: unknown, initial = false) => {
    if (!active() || !input || typeof input !== "object" || !("type" in input)) return;
    const type = input.type;
    if (type !== "privacy-v1" && type !== "picker-v1") return;
    if (!initial && requestId(input) === undefined) return;
    if (busy.has(type)) {
      const failure = rejected(input, type);
      if (failure) send(failure);
      return;
    }
    busy.add(type);
    const result =
      type === "privacy-v1"
        ? desktopPrivacyReply(input, owner, env)
        : desktopPickerReply(input, owner);
    void result
      .then((reply) => {
        if (!reply || !active()) return;
        send(
          Buffer.byteLength(JSON.stringify(reply)) <= BLOOD_FRONTEND_STDIN_LINE_MAX
            ? reply
            : { type, id: reply.id, ok: false },
        );
      })
      .finally(() => {
        busy.delete(type);
      });
  };
  respond({ type: "picker-v1", id: 0, change: null }, true);
  return (input: unknown) => respond(input);
}
