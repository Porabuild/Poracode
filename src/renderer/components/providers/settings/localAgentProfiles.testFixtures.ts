import { vi } from "vitest";
import type { AgentInstanceConfig } from "@/shared/contracts";
import { defaultSharedSettings, type SharedSettings } from "@/shared/settings";
import {
  SETTINGS_MISSING_REVISION,
  settingsSubjectId,
  type SettingsMutation,
  type SettingsMutationResult,
  type SettingsSnapshot,
} from "@/shared/settingsTransactions";

export function localProfileTransactionFixture(
  read: () => Pick<SharedSettings, "agentInstances"> & Partial<SharedSettings>,
) {
  const authorityId = "040dbd22-9f48-4352-89ff-8d416b45512d";
  const committed = async (input: SettingsMutation): Promise<SettingsMutationResult> => ({
    status: "committed",
    authorityId,
    sequence: 1,
    revisions: {},
    changes: input.edits.map((edit) => ({
      subject: edit.subject,
      revision: SETTINGS_MISSING_REVISION,
      ...(edit.operation === "set" ? { value: edit.value } : {}),
    })),
  });
  const settingsTransactionMutate = vi.fn<typeof committed>(committed);
  const settingsTransactionSnapshot = vi.fn<() => Promise<SettingsSnapshot>>(async () => {
    const settings = { ...defaultSharedSettings, ...read() };
    const profiles = settings.agentInstances as Record<string, AgentInstanceConfig>;
    const subjects = Object.keys(defaultSharedSettings).map((field) =>
      JSON.stringify(["field", field]),
    );
    for (const key of Object.keys(profiles))
      subjects.push(settingsSubjectId({ kind: "entry", field: "agentInstances", key }));
    return {
      settings,
      authorityId,
      sequence: 0,
      revisions: Object.fromEntries(subjects.map((key) => [key, SETTINGS_MISSING_REVISION])),
    };
  });
  return { settingsTransactionSnapshot, settingsTransactionMutate, committed };
}
