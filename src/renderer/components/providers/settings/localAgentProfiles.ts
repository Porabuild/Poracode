import { msg } from "@lingui/core/macro";
import {
  AGENT_INSTANCE_REMOVAL_FIELDS,
  removeAgentInstanceSettings,
} from "@/shared/agentInstanceSettings";
import { agentInstanceConfigSchema, agentProfileDriver } from "@/shared/contracts";
import {
  SETTINGS_TRANSACTION_VERSION,
  settingsEditSchema,
  settingsSubjectId,
} from "@/shared/settingsTransactions";
import { readBridge } from "@/renderer/bridge";
import { i18n } from "@/renderer/i18n/i18n";
import {
  useSharedSettings,
  waitForPendingSharedSettings,
} from "@/renderer/state/sharedSettingsStore";

type ProfileEdit =
  | { kind: "update"; patch: { displayName?: string; config?: unknown; enabled?: boolean } }
  | { kind: "remove" };

/** Profile commands own their persistence. Any queued preference writes run
 * before the revision snapshot and cannot write profiles back afterward. */
export async function editLocalAgentProfile(instanceId: string, edit: ProfileEdit) {
  await waitForPendingSharedSettings();
  const bridge = readBridge();
  const snapshot = await bridge.settingsTransactionSnapshot();
  const current = snapshot.settings;
  const existing = Object.hasOwn(current.agentInstances, instanceId)
    ? current.agentInstances[instanceId]
    : undefined;
  const driver = existing && agentProfileDriver(existing.driver);
  if (!existing || !driver) throw new Error(i18n._(msg`Agent profile not found.`));

  const subject = { kind: "entry", field: "agentInstances", key: instanceId } as const;
  const revision = snapshot.revisions[settingsSubjectId(subject)];
  const edits = [];
  if (edit.kind === "remove") {
    const next = removeAgentInstanceSettings(current, existing);
    edits.push(
      settingsEditSchema.parse({
        subject,
        expectedRevision: revision,
        operation: "delete",
      }),
    );
    for (const field of AGENT_INSTANCE_REMOVAL_FIELDS) {
      if (
        field === "agentInstances" ||
        JSON.stringify(current[field]) === JSON.stringify(next[field])
      )
        continue;
      const fieldSubject = { kind: "field", field } as const;
      edits.push(
        settingsEditSchema.parse({
          subject: fieldSubject,
          expectedRevision: snapshot.revisions[settingsSubjectId(fieldSubject)],
          operation: "set",
          value: next[field],
        }),
      );
    }
  } else {
    if (edit.patch.config !== undefined) driver.validateConfig?.(edit.patch.config);
    const next = { ...existing, ...edit.patch };
    if (JSON.stringify(next) === JSON.stringify(existing)) return existing;
    edits.push(
      settingsEditSchema.parse({
        subject,
        expectedRevision: revision,
        operation: "set",
        value: next,
      }),
    );
  }
  const result = await bridge.settingsTransactionMutate({
    version: SETTINGS_TRANSACTION_VERSION,
    authorityId: snapshot.authorityId,
    edits,
  });
  if (result.status !== "committed") {
    throw new Error(i18n._(msg`Provider settings changed. Reload before saving.`));
  }
  if (edit.kind === "remove") {
    useSharedSettings.getState().removeAgentInstance(instanceId);
    return existing;
  }
  const instance = agentInstanceConfigSchema.parse(
    result.changes.find(
      ({ subject: changed }) => settingsSubjectId(changed) === settingsSubjectId(subject),
    )?.value,
  );
  useSharedSettings.getState().setAgentInstance(instance);
  return instance;
}
