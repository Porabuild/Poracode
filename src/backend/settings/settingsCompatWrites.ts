import { z } from "zod";
import {
  agentProfileVisibilityKeys,
  removeAgentInstanceSettings,
} from "@/shared/agentInstanceSettings";
import { isAgentProfileDriver } from "@/shared/contracts/agentProfiles";
import { mergeManagedSharedSettings } from "@/host/sharedSettingsFile";
import {
  normalizeSharedSettings,
  type SharedSettings,
  type SharedSettingsInput,
} from "@/shared/settings";
import {
  SETTINGS_TRANSACTION_VERSION,
  settingsSubjectId,
  type SettingsEdit,
  type SettingsMutationResult,
  type SettingsOwnerEdit,
  type SettingsSubject,
} from "@/shared/settingsTransactions";
import { canonicalSettingsJson } from "./settingsSubjects";
import type { SettingsAuthority } from "./SettingsAuthority";
import {
  authorizeSettingsCommandSubjects,
  authorizeSettingsPreferences,
} from "./settingsAccessPolicy";

/**
 * A trusted write that the settings authority refused after its bounded rebase.
 * `kind` separates the two refusal classes transport mapping cares about: a
 * concurrent-writer conflict (409) and an admission overload (429).
 */
export class SettingsWriteRefusedError extends Error {
  constructor(
    readonly kind: "conflict" | "overloaded",
    message: string,
  ) {
    super(message);
    this.name = "SettingsWriteRefusedError";
  }
}

/**
 * Bounded rebase for trusted adapter writes. A conflict against a *different*
 * authority or an admission refusal is returned immediately; only a
 * revision-changed race (another writer committed between the fresh snapshot
 * and the queued commit) is recomputed from the new committed state.
 */
export const SETTINGS_WRITE_REBASE_ATTEMPTS = 4 as const;

type CompatSettingsPatch = {
  [K in keyof SharedSettings]?: SharedSettings[K] | undefined;
};

function preserveUnseenProfileVisibility(
  current: SharedSettings,
  incoming: SharedSettings,
): Pick<SharedSettings, "hiddenModels" | "machineSettings"> {
  const keys = new Set(
    Object.entries(current.agentInstances)
      .filter(
        ([id, instance]) =>
          isAgentProfileDriver(instance.driver) && !Object.hasOwn(incoming.agentInstances, id),
      )
      .flatMap(([, instance]) => agentProfileVisibilityKeys(instance)),
  );
  if (keys.size === 0) {
    return { hiddenModels: incoming.hiddenModels, machineSettings: incoming.machineSettings };
  }

  const preserve = (
    saved: SharedSettings["hiddenModels"] | undefined,
    proposed: SharedSettings["hiddenModels"] | undefined,
  ) => {
    const values = { ...proposed };
    for (const key of keys) {
      if (saved && Object.hasOwn(saved, key)) values[key] = saved[key]!;
      else delete values[key];
    }
    return values;
  };
  const machineSettings = { ...incoming.machineSettings };
  for (const machine of new Set([
    ...Object.keys(current.machineSettings),
    ...Object.keys(machineSettings),
  ])) {
    const entry = machineSettings[machine];
    const hiddenModels = preserve(
      current.machineSettings[machine]?.hiddenModels,
      entry?.hiddenModels,
    );
    if (entry?.hiddenModels || Object.keys(hiddenModels).length > 0) {
      machineSettings[machine] = { ...entry, hiddenModels };
    }
  }
  return { hiddenModels: preserve(current.hiddenModels, incoming.hiddenModels), machineSettings };
}

/** Run one trusted write intent, rebasing bounded times onto fresher commits. */
export async function withSettingsRebase(
  run: () => Promise<SettingsMutationResult>,
): Promise<SettingsMutationResult> {
  let result = await run();
  for (let attempt = 1; attempt < SETTINGS_WRITE_REBASE_ATTEMPTS; attempt += 1) {
    if (result.status !== "conflict" || result.reason !== "revision-changed") return result;
    result = await run();
  }
  return result;
}

/**
 * Adapter-side writers that route whole-snapshot and single-field intents
 * through the authority's compare-and-swap. Unlike the client-facing
 * `settingsTransactionMutate` procedure, these run beside the authority and may
 * rebase: the intent (a full snapshot or a recomputed field value) is derived
 * again from the freshest committed state, so concurrent edits to *untouched*
 * subjects survive — but a racing write to the same subject still loses after
 * the bounded attempts instead of silently overwriting it whole-document.
 */
export class SettingsCompatWriter {
  constructor(private readonly authority: SettingsAuthority) {}

  /**
   * Compat translation of a whole-settings write (renderer `setSharedSettings`
   * flush). Protected subjects are pinned to
   * the committed state exactly like the former `mergeManagedSharedSettings`
   * file merge, so a stale snapshot can neither clobber secrets, owner-managed
   * records, nor concurrent edits to fields it did not change.
   */
  async commitCompatSnapshot(incoming: SharedSettingsInput): Promise<SharedSettings> {
    const result = await withSettingsRebase(() => {
      const snapshot = this.authority.snapshot();
      // The global MCP editor commits against a revision. A whole-window
      // preference save cannot express an intentional server edit or removal.
      return this.commitLegacySettings(snapshot, {
        ...incoming,
        mcpServers: snapshot.settings.mcpServers,
      });
    });
    if (result.status === "committed") return this.authority.readSettings();
    return this.uncommitted("settings snapshot", result);
  }

  /** Compute a preference edit against the same snapshot used for authorization and CAS. */
  editPreferences(
    compute: (current: SharedSettings) => SharedSettingsInput,
  ): Promise<SettingsMutationResult> {
    return withSettingsRebase(() => {
      const snapshot = this.authority.snapshot();
      return this.commitLegacySettings(snapshot, compute(snapshot.settings));
    });
  }

  /**
   * Compat translation of a partial patch (remote `POST /api/settings`). Only
   * keys present in the patch can produce edits: the base is the committed
   * state, so a patch never reverts concurrent changes to other fields.
   */
  async commitCompatPatch(patch: CompatSettingsPatch): Promise<SharedSettings> {
    const result = await withSettingsRebase(() => this.attemptCompatPatch(patch));
    if (result.status === "committed") return this.authority.readSettings();
    return this.uncommitted("settings patch", result);
  }

  /**
   * Trusted internal edit of one whole field (owner-managed routing records,
   * MCP servers). `compute` derives the next value from the freshest committed
   * state, so a revision race re-derives instead of clobbering. Authorized by
   * subject, not by the preference policy: these fields are exactly the ones
   * ordinary settings intent may not touch.
   */
  async editSettingsField<F extends keyof SharedSettings>(
    field: F,
    compute: (current: SharedSettings) => SharedSettings[F] | undefined,
  ): Promise<SettingsMutationResult> {
    const subject: SettingsSubject = { kind: "field", field };
    const result = await withSettingsRebase(() => this.attemptFieldEdit(subject, compute));
    return result;
  }

  /** Trusted coupled intent, recomputed from each fresh CAS snapshot. */
  async editSettingsFields<F extends keyof SharedSettings>(
    fields: readonly F[],
    compute: (current: SharedSettings) => Pick<SharedSettings, F>,
  ): Promise<SettingsMutationResult> {
    const subjects = fields.map((field) => ({ kind: "field", field }) as const);
    return withSettingsRebase(() => {
      const snapshot = this.authority.snapshot(subjects);
      const next = compute(snapshot.settings);
      return this.authority.mutate(
        {
          version: SETTINGS_TRANSACTION_VERSION,
          authorityId: snapshot.authorityId,
          edits: subjects.map((subject) =>
            this.subjectEdit(subject, snapshot, next[subject.field]),
          ),
        },
        authorizeSettingsCommandSubjects(subjects),
      );
    });
  }

  /**
   * Trusted owner-runtime edits (supervisor registry records, hook verdicts)
   * that hold no revisions. Each attempt stamps the freshest revisions of the
   * named subjects only, so concurrent edits to every other subject survive;
   * a racing commit to the same subject rebases, and one that survives the
   * bounded attempts refuses loudly. An empty list is an admission probe.
   */
  async commitOwnerEdits(edits: readonly SettingsOwnerEdit[]): Promise<void> {
    if (edits.length === 0) {
      await this.authority.assertWriteAdmission();
      return;
    }
    const subjects = edits.map((edit) => edit.subject);
    const result = await withSettingsRebase(() => {
      const snapshot = this.authority.snapshot(subjects);
      return this.authority.mutate(
        {
          version: SETTINGS_TRANSACTION_VERSION,
          authorityId: snapshot.authorityId,
          edits: edits.map(({ subject, value }) => this.subjectEdit(subject, snapshot, value)),
        },
        authorizeSettingsCommandSubjects(subjects),
      );
    });
    if (result.status !== "committed") this.uncommitted("owner settings edit", result);
  }

  private attemptCompatPatch(patch: CompatSettingsPatch): Promise<SettingsMutationResult> {
    return this.commitLegacySettings(this.authority.snapshot(), patch);
  }

  private commitLegacySettings(
    snapshot: ReturnType<SettingsAuthority["snapshot"]>,
    incoming: CompatSettingsPatch,
  ): Promise<SettingsMutationResult> {
    const current = snapshot.settings;
    const suppliedFields = Object.fromEntries(
      Object.entries(incoming).filter(([, value]) => value !== undefined),
    );
    let next = normalizeSharedSettings({ ...current, ...suppliedFields });
    // An unrevisioned snapshot is never evidence of profile intent. Also
    // discard preferences for deleted profiles carried by an older snapshot.
    for (const [id, instance] of Object.entries(next.agentInstances)) {
      if (!Object.hasOwn(current.agentInstances, id) && isAgentProfileDriver(instance.driver))
        next = { ...next, ...removeAgentInstanceSettings(next, instance) };
    }
    // Pin visibility after scrubbing former owners. Their legacy keys can also
    // belong to a profile created after the incoming snapshot was taken.
    // Without an instance map, a partial patch conveys no stale ownership.
    if (incoming.agentInstances !== undefined) {
      next = { ...next, ...preserveUnseenProfileVisibility(current, next) };
    }
    const merged = mergeManagedSharedSettings(current, {
      ...next,
      agentInstances: current.agentInstances,
    });
    return this.commitFieldDiffs(snapshot, current, merged);
  }

  private async attemptFieldEdit<F extends keyof SharedSettings>(
    subject: SettingsSubject & { kind: "field"; field: F },
    compute: (current: SharedSettings) => SharedSettings[F] | undefined,
  ): Promise<SettingsMutationResult> {
    const snapshot = this.authority.snapshot([subject]);
    const value = compute(snapshot.settings);
    return this.authority.mutate(
      {
        version: SETTINGS_TRANSACTION_VERSION,
        authorityId: snapshot.authorityId,
        edits: [this.subjectEdit(subject, snapshot, value)],
      },
      authorizeSettingsCommandSubjects([subject]),
    );
  }

  private async commitFieldDiffs(
    snapshot: ReturnType<SettingsAuthority["snapshot"]>,
    current: SharedSettings,
    next: SharedSettings,
  ): Promise<SettingsMutationResult> {
    const edits = Object.keys(next)
      .map((field) => ({ kind: "field", field }) as SettingsSubject & { kind: "field" })
      .filter((subject) => {
        const previousValue = current[subject.field];
        const nextValue = next[subject.field];
        // Defaultless optional fields have no JSON value until first set.
        // Preserve absence without passing undefined to the JSON comparator.
        if (previousValue === undefined || nextValue === undefined)
          return previousValue !== nextValue;
        return canonicalSettingsJson(previousValue) !== canonicalSettingsJson(nextValue);
      })
      .map((subject) => this.subjectEdit(subject, snapshot, next[subject.field]));
    if (edits.length === 0) {
      // An equal snapshot is a committed no-op: the caller's state is already
      // authoritative and no document bytes change.
      return {
        status: "committed",
        authorityId: snapshot.authorityId,
        sequence: snapshot.sequence,
        changes: [],
        revisions: {},
      };
    }
    return this.authority.mutate(
      {
        version: SETTINGS_TRANSACTION_VERSION,
        authorityId: snapshot.authorityId,
        edits,
      },
      authorizeSettingsPreferences,
    );
  }

  private subjectEdit(
    subject: SettingsSubject,
    snapshot: ReturnType<SettingsAuthority["snapshot"]>,
    value: unknown,
  ): SettingsEdit {
    const expectedRevision = snapshot.revisions[settingsSubjectId(subject)]!;
    if (value === undefined) return { subject, expectedRevision, operation: "delete" };
    return { subject, expectedRevision, operation: "set", value: z.json().parse(value) };
  }

  private uncommitted(intent: string, result: SettingsMutationResult): never {
    if (result.status === "conflict")
      throw new SettingsWriteRefusedError(
        "conflict",
        `${intent} conflicted with concurrent changes (${result.reason}) and was not applied.`,
      );
    if (result.status === "overloaded")
      throw new SettingsWriteRefusedError(
        "overloaded",
        `${intent} was refused by the settings authority (${result.reason}); retry later.`,
      );
    throw new Error(`${intent} was not applied by the settings authority.`);
  }
}
