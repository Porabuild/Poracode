import { legacyGrokSdkTarget } from "@/shared/agents/grok/runtimeSelection";
import { join, resolve } from "node:path";
import type { CreateProfilePayload, SetProfileEnvironmentPayload } from "@/shared/contracts";
import type {
  BackendServicePayload,
  BackendServiceResult,
  BackendSettingsProcedureName,
} from "@/shared/backendHostProtocol";
import type { SharedSettings, SharedSettingsInput } from "@/shared/settings";
import {
  settingsSubjectId,
  type SettingsMutationResult,
  type SettingsOwnerEdit,
  type SettingsSubject,
} from "@/shared/settingsTransactions";
import {
  notifySettingsChanged,
  type BackendSettingsNotifications,
} from "./BackendSettingsNotifications";
import { SettingsAuthority, type SettingsAuthorityLease } from "./settings/SettingsAuthority";
import {
  SettingsCommandService,
  type SettingsCommandExpectation,
} from "./settings/SettingsCommandService";
import { SettingsCompatWriter, withSettingsRebase } from "./settings/settingsCompatWrites";

/** Authority-backed settings surface for the desktop composition.
 *
 * The authority owns settings.json for the whole process: every writer —
 * renderer commands, remote patches, durable routing records — commits through
 * its compare-and-swap instead of a last-writer-wins file merge. First use opens
 * the authority (the composition constructor stays synchronous); `dispose`
 * drains pending commits before shutdown. */
export function createBackendSettingsAccess(
  options: BackendSettingsNotifications & {
    settingsPath(): string;
    /** Capture the existing custody only when this settings authority first opens. */
    lease(): SettingsAuthorityLease;
    assertPreparedDatabaseForWrite(): void | Promise<void>;
  },
): BackendSettingsAccess {
  let runtime: Promise<SettingsCommandRuntime> | null = null;
  let closed = false;

  function ensureRuntime(): Promise<SettingsCommandRuntime> {
    if (closed) return Promise.reject(new Error("The desktop settings authority is closed."));
    if (!runtime) {
      const opening = openRuntime();
      runtime = opening;
      // A failed first lease/native read has no authority to preserve. Clear
      // only that failed open so a later startup attempt can retry; successful
      // authorities remain pinned to their original lease generation.
      void opening.catch(() => {
        if (runtime === opening) runtime = null;
      });
    }
    return runtime;
  }

  async function openRuntime(): Promise<SettingsCommandRuntime> {
    const settingsPath = options.settingsPath();
    const lease = options.lease();
    if (resolve(settingsPath) !== resolve(join(lease.paths.dataRoot, "settings.json")))
      throw new Error("Settings path does not belong to the leased data root.");
    const authority = await SettingsAuthority.open({
      lease,
      assertPreparedDatabaseForWrite: options.assertPreparedDatabaseForWrite,
      // The desktop key always persists (OS-sealed or file-backed); there is no
      // session-only desktop mode to guard against yet.
      assertPersistentCredentials: () => {},
      onCommitted: (result, settings) =>
        notifySettingsChanged(
          settings,
          {
            onChanged: options.onChanged,
            ...(options.reportError ? { reportError: options.reportError } : {}),
          },
          result,
        ),
      ...(options.reportError ? { reportError: options.reportError } : {}),
    });
    const commands = new SettingsCommandService(authority, { assertCanPersistSecrets: () => {} });
    return { authority, commands, writes: new SettingsCompatWriter(authority) };
  }

  async function call<Name extends BackendSettingsProcedureName>(
    name: Name,
    payload: BackendServicePayload<Name>,
  ): Promise<BackendServiceResult<Name>> {
    const { authority, commands, writes } = await ensureRuntime();
    switch (name) {
      case "getSharedSettings":
        return authority.readSettings() as BackendServiceResult<Name>;
      case "setSharedSettings":
        return (await writes.commitCompatSnapshot(
          payload as SharedSettingsInput,
        )) as BackendServiceResult<Name>;
      case "settingsTransactionMutate":
        // Authority-native CAS: conflicts are returned, never rebased.
        return (await commands.mutateSettings(payload)) as BackendServiceResult<Name>;
      case "settingsTransactionSnapshot":
        return commands.getSnapshot() as BackendServiceResult<Name>;
      case "setAgentSecretSetting": {
        const { agentKind, key } = payload as { agentKind: string; key: string };
        const ownerKind = legacyGrokSdkTarget(agentKind) ?? agentKind;
        const result = await withSettingsRebase(() =>
          commands.setAgentSecretSetting(
            payload,
            expectationFor(authority, { kind: "agent-setting", agentKind: ownerKind, key }),
          ),
        );
        // The legacy handler returned the stored ciphertext for the renderer
        // store to adopt; a cleared value stores nothing.
        const stored = commandValue(result) as string | undefined;
        return { storedValue: stored ?? null } as BackendServiceResult<Name>;
      }
      case "removeCrossagentRoutingOverride":
      case "removeCrossagentMemoryEntry":
      case "updateCrossagentMemoryEntryTags":
        return commandValue(
          await withSettingsRebase(() => runCrossagentCommand(commands, authority, name, payload)),
        ) as BackendServiceResult<Name>;
      case "setProfileEnvironment": {
        const { instanceId } = payload as SetProfileEnvironmentPayload;
        return commandValue(
          await withSettingsRebase(() =>
            commands.setProfileEnvironment(
              payload,
              expectationFor(authority, {
                kind: "entry",
                field: "agentInstances",
                key: instanceId,
              }),
            ),
          ),
        ) as BackendServiceResult<Name>;
      }
      case "createProfile": {
        const { id } = payload as CreateProfilePayload;
        return commandValue(
          await withSettingsRebase(() =>
            commands.createProfile(
              payload,
              expectationFor(authority, { kind: "entry", field: "agentInstances", key: id }),
            ),
          ),
        ) as BackendServiceResult<Name>;
      }
    }
  }

  async function dispose(): Promise<void> {
    closed = true;
    if (!runtime) return;
    try {
      const opened = await runtime;
      await opened.authority.close();
    } catch {
      // An authority that never opened has nothing to drain.
    }
  }

  return {
    call,
    editSettingsField: (field, compute) =>
      ensureRuntime().then((opened) => opened.writes.editSettingsField(field, compute)),
    editSettingsFields: (fields, compute) =>
      ensureRuntime().then((opened) => opened.writes.editSettingsFields(fields, compute)),
    commitCompatPatch: (patch) =>
      ensureRuntime().then((opened) => opened.writes.commitCompatPatch(patch)),
    commitOwnerEdits: (edits) =>
      ensureRuntime().then((opened) => opened.writes.commitOwnerEdits(edits)),
    editPreferences: (compute) =>
      ensureRuntime().then((opened) => opened.writes.editPreferences(compute)),
    dispose,
  };
}

export interface BackendSettingsAccess {
  call<Name extends BackendSettingsProcedureName>(
    name: Name,
    payload: BackendServicePayload<Name>,
  ): Promise<BackendServiceResult<Name>>;
  editSettingsField<F extends keyof SharedSettings>(
    field: F,
    compute: (current: SharedSettings) => SharedSettings[F] | undefined,
  ): Promise<SettingsMutationResult>;
  editSettingsFields<F extends keyof SharedSettings>(
    fields: readonly F[],
    compute: (current: SharedSettings) => Pick<SharedSettings, F>,
  ): Promise<SettingsMutationResult>;
  /** Compat partial patch through the authority's compare-and-swap; rejects
   * loudly when a conflict survives the bounded rebase. */
  commitCompatPatch(patch: {
    [K in keyof SharedSettings]?: SharedSettings[K] | undefined;
  }): Promise<SharedSettings>;
  /** Trusted owner-runtime subject edits; see `SettingsCompatWriter.commitOwnerEdits`. */
  commitOwnerEdits(edits: readonly SettingsOwnerEdit[]): Promise<void>;
  editPreferences(
    compute: (current: SharedSettings) => SharedSettingsInput,
  ): Promise<SettingsMutationResult>;
  dispose(): Promise<void>;
}

interface SettingsCommandRuntime {
  authority: SettingsAuthority;
  commands: SettingsCommandService;
  writes: SettingsCompatWriter;
}

/** Owner-managed learned-routing fields share their containing field's revision. */
function runCrossagentCommand(
  commands: SettingsCommandService,
  authority: SettingsAuthority,
  name:
    | "removeCrossagentRoutingOverride"
    | "removeCrossagentMemoryEntry"
    | "updateCrossagentMemoryEntryTags",
  payload: unknown,
): Promise<SettingsMutationResult> {
  const field =
    name === "removeCrossagentRoutingOverride"
      ? "crossagentRoutingOverrides"
      : "crossagentSelectionUsage";
  const expectation = expectationFor(authority, { kind: "field", field });
  if (name === "removeCrossagentRoutingOverride")
    return commands.removeCrossagentRoutingOverride(payload, expectation);
  if (name === "removeCrossagentMemoryEntry")
    return commands.removeCrossagentMemoryEntry(payload, expectation);
  return commands.updateCrossagentMemoryEntryTags(payload, expectation);
}

function expectationFor(
  authority: SettingsAuthority,
  subject: SettingsSubject,
): SettingsCommandExpectation {
  const snapshot = authority.snapshot([subject]);
  return {
    authorityId: snapshot.authorityId,
    expectedRevision: snapshot.revisions[settingsSubjectId(subject)]!,
  };
}

/** Adapter commands commit one subject; the committed value is the result the
 * legacy handlers returned. A conflict that survives the bounded rebase fails
 * the command loudly instead of overwriting the concurrent change. */
function commandValue(result: SettingsMutationResult): unknown {
  if (result.status !== "committed") {
    throw new Error(`The settings edit did not commit: ${result.reason}.`);
  }
  return result.changes[0]?.value;
}
