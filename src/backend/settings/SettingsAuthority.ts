import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { bindManagedHost } from "@/host/managedHost";
import { getAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import type { SharedSettings } from "@/shared/settings";
import { msg } from "@/shared/messages";
import {
  SETTINGS_LIST_FIELDS,
  settingsMutationSchema,
  settingsSubjectId,
  settingsSubjectField,
  type SettingsEdit,
  type SettingsMutationResult,
  type SettingsSnapshot,
  type SettingsAdmissionLimits,
} from "@/shared/settingsTransactions";
import { reportSettingsError } from "../BackendSettingsNotifications";
import {
  persistSettingsDocument,
  type ManagedSettingsReplaceResult,
} from "./persistSettingsDocument";
import { assertSettingsCredentialPersistence } from "./settingsCredentials";
import { SettingsAdmission } from "./SettingsAdmission";
import {
  SETTINGS_DOCUMENT_VERSION_KEY,
  assertKnownSettingsValue,
  decodeSettingsDocument,
  parseSettingsDocument,
  preserveUnknownSettingsValues,
  rawSettingsDocumentForDisk,
  type SettingsDocument,
  SettingsDocumentError,
} from "./settingsDocument";
import { assertSettingsSelectionDataReplaceable } from "./settingsSelectionData";
import {
  allSettingsSubjects,
  affectedSettingsRevisions,
  assertIndependentSettingsSubjects,
  assertOnlyDeclaredSettingsSubjectsChanged,
  getSettingsSubjectValue,
  replaceSettingsSubject,
  settingsSubjectState,
  settingsSubjectRevision,
} from "./settingsSubjects";

/** Matches the live root lease capability; the caller must finish root preparation first. */
export interface SettingsAuthorityLease {
  readonly paths: { readonly dataRoot: string };
  readonly generation: string;
  assertActive(expectedGeneration?: string): void;
}

export type SettingsMutationAuthorizer = (
  edits: readonly SettingsEdit[],
  previous: Readonly<SharedSettings>,
  next: Readonly<SharedSettings>,
) => boolean;

export interface SettingsAuthorityOptions {
  lease: SettingsAuthorityLease;
  /** Revalidates the prepared root, live SQLite identity and latest schema
   * at every persistence checkpoint. Never caches admission. */
  assertPreparedDatabaseForWrite(): void | Promise<void>;
  /** Omit for session-only credentials. Captures the prepared owner's generation and key mode. */
  assertPersistentCredentials?(): void;
  admissionLimits?: Partial<SettingsAdmissionLimits>;
  onCommitted?(result: SettingsMutationResult, settings: SharedSettings): void;
  reportError?(error: unknown): void;
}

/** One committed in-memory view and one async write queue for a leased settings document. */
export class SettingsAuthority {
  readonly authorityId = randomUUID();
  readonly settingsPath: string;
  private readonly generation: string;
  private readonly admission: SettingsAdmission;
  private sequence = 0;
  private pending: Promise<void> = Promise.resolve();
  private closing = false;
  private persistedContents: string | null;
  private readonly managedHost: ReturnType<typeof bindManagedHost>;
  private readonly managedOwner: NonNullable<ReturnType<typeof getAsyncDatabaseWrites>>;

  private constructor(
    private readonly options: SettingsAuthorityOptions,
    private document: SettingsDocument,
    persistedContents: string | null,
    managedHost: ReturnType<typeof bindManagedHost>,
    managedOwner: NonNullable<ReturnType<typeof getAsyncDatabaseWrites>>,
  ) {
    this.generation = options.lease.generation;
    this.admission = new SettingsAdmission(options.admissionLimits);
    this.settingsPath = join(options.lease.paths.dataRoot, "settings.json");
    this.persistedContents = persistedContents;
    this.managedHost = managedHost;
    this.managedOwner = managedOwner;
  }

  static async open(options: SettingsAuthorityOptions): Promise<SettingsAuthority> {
    const generation = options.lease.generation;
    options.lease.assertActive(generation);
    const currentOwner = getAsyncDatabaseWrites();
    if (!currentOwner?.required || currentOwner.managedRoot !== options.lease.paths.dataRoot)
      throw new Error("Settings authority requires the managed host for its leased root.");
    const managedHost = bindManagedHost(options.lease.paths.dataRoot);
    const response = await managedHost<{ contents: unknown }>("host.settings.read", {});
    if (typeof response.contents !== "string" && response.contents !== null)
      throw new Error("Native settings reader returned invalid contents.");
    const persistedContents = response.contents;
    const document =
      persistedContents === null
        ? decodeSettingsDocument({})
        : parseSettingsDocument(persistedContents);
    options.lease.assertActive(generation);
    return new SettingsAuthority(options, document, persistedContents, managedHost, currentOwner);
  }

  readSettings(): SharedSettings {
    this.assertReadable();
    return structuredClone(this.document.settings);
  }

  snapshot(subjects = allSettingsSubjects(this.document.settings)): SettingsSnapshot {
    this.assertReadable();
    return {
      authorityId: this.authorityId,
      sequence: this.sequence,
      settings: structuredClone(this.document.settings),
      revisions: Object.fromEntries(
        subjects.map((subject) => [
          settingsSubjectId(subject),
          settingsSubjectRevision(this.document.settings, subject),
        ]),
      ),
    };
  }

  /** The trusted adapter supplies authorization; it is never accepted from a serialized request. */
  async mutate(
    input: unknown,
    authorize: SettingsMutationAuthorizer,
  ): Promise<SettingsMutationResult> {
    if (this.closing) throw new Error("Settings authority is closing.");
    this.assertLease();
    const encoded = JSON.stringify(input);
    if (encoded === undefined) throw new Error("Invalid settings transaction.");
    const reservation = this.admission.acquire(Buffer.byteLength(encoded, "utf8"));
    if (typeof reservation === "string")
      return {
        status: "overloaded",
        authorityId: this.authorityId,
        sequence: this.sequence,
        reason: reservation,
      };
    let request: ReturnType<typeof settingsMutationSchema.parse>;
    try {
      request = settingsMutationSchema.parse(input);
    } catch (error) {
      reservation.release();
      throw error;
    }
    const operation = this.pending.then(async (): Promise<SettingsMutationResult> => {
      this.assertLease();
      const subjects = request.edits.map((edit) => edit.subject);
      assertIndependentSettingsSubjects(subjects);
      const current = subjects.map((subject) =>
        settingsSubjectState(this.document.settings, subject),
      );
      const raw = structuredClone(this.document.raw);
      for (const edit of request.edits) {
        replaceSettingsSubject(
          raw,
          edit.subject,
          edit.operation === "delete" ? undefined : edit.value,
        );
      }
      const candidate = decodeSettingsDocument(raw);
      for (const edit of request.edits) {
        if (edit.operation === "delete") continue;
        const parsed = getSettingsSubjectValue(candidate.settings, edit.subject);
        assertKnownSettingsValue(edit.value, parsed);
        const field = settingsSubjectField(edit.subject);
        replaceSettingsSubject(
          raw,
          edit.subject,
          preserveUnknownSettingsValues(
            getSettingsSubjectValue(this.document.raw, edit.subject),
            getSettingsSubjectValue(this.document.settings, edit.subject),
            parsed,
            edit.subject.kind === "field" &&
              (SETTINGS_LIST_FIELDS as readonly string[]).includes(field)
              ? (field as (typeof SETTINGS_LIST_FIELDS)[number])
              : undefined,
          ),
        );
      }
      const next = decodeSettingsDocument(raw);
      assertOnlyDeclaredSettingsSubjectsChanged(this.document.settings, next.settings, subjects);
      // Give validators copies so a callback cannot mutate the committed cache.
      if (
        !authorize(
          structuredClone(request.edits),
          structuredClone(this.document.settings),
          structuredClone(next.settings),
        )
      ) {
        throw new Error("Settings mutation is not authorized.");
      }
      // Conflicts contain current values, so authorize before revealing them.
      if (request.authorityId !== this.authorityId)
        return {
          status: "conflict",
          authorityId: this.authorityId,
          sequence: this.sequence,
          reason: "authority-changed",
          current,
          revisions: affectedSettingsRevisions(this.document.settings, subjects),
        };
      if (current.some((state, index) => state.revision !== request.edits[index]!.expectedRevision))
        return {
          status: "conflict",
          authorityId: this.authorityId,
          sequence: this.sequence,
          reason: "revision-changed",
          current,
          revisions: affectedSettingsRevisions(this.document.settings, subjects),
        };
      assertSettingsCredentialPersistence(
        this.document.settings,
        next.settings,
        this.options.assertPersistentCredentials,
      );
      const revisions = affectedSettingsRevisions(next.settings, subjects, this.document.settings);
      await this.assertWritable();
      const diskDocument = rawSettingsDocumentForDisk(next);
      next.raw[SETTINGS_DOCUMENT_VERSION_KEY] = diskDocument[SETTINGS_DOCUMENT_VERSION_KEY];
      const nextContents = `${JSON.stringify(diskDocument, null, 2)}\n`;
      await persistSettingsDocument(this.settingsPath, nextContents, {
        assertActive: () => this.assertWritable(),
        expectedContents: this.persistedContents,
        managedReplace: async (
          expectedContents: string | null,
          contents: string,
        ): Promise<ManagedSettingsReplaceResult> => {
          this.managedHost.assertActive();
          const response = await this.managedOwner.executeOp<Record<string, unknown>>(
            "host.settings.replace",
            { expectedContents, contents },
          );
          if (response.ok === false && response.reason === "baseline_mismatch")
            return { ok: false, reason: "baseline_mismatch" };
          if (response.ok !== true)
            throw new Error("Native settings writer returned an invalid response.");
          return {
            ok: true,
            ...(typeof response.directorySyncError === "string"
              ? { directorySyncError: response.directorySyncError }
              : {}),
          };
        },
        committed: () => {
          this.document = next;
          this.persistedContents = nextContents;
          this.sequence++;
        },
        ...(this.options.reportError ? { reportError: this.options.reportError } : {}),
      });
      const committed: SettingsMutationResult = {
        status: "committed",
        authorityId: this.authorityId,
        sequence: this.sequence,
        changes: subjects.map((subject) => settingsSubjectState(this.document.settings, subject)),
        revisions,
      };
      try {
        this.options.onCommitted?.(
          structuredClone(committed),
          structuredClone(this.document.settings),
        );
      } catch (error) {
        reportSettingsError(error, this.options.reportError);
      }
      return committed;
    });
    const result = operation.finally(() => reservation.release());
    // Rejections belong to the requester; a failed write does not poison the next transaction.
    this.pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** The persistence checks a write runs, without writing: lets a trusted owner
   * runtime refuse before side effects that a refused commit would strand. */
  assertWriteAdmission(): void | Promise<void> {
    if (this.closing) throw new Error("Settings authority is closing.");
    return this.assertWritable();
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.pending;
  }

  private assertWritable(): void | Promise<void> {
    this.assertLease();
    const admission = this.options.assertPreparedDatabaseForWrite();
    if (isPromiseLike(admission)) {
      return Promise.resolve(admission).then(() => this.assertSettingsWriteState());
    }
    return this.assertSettingsWriteState();
  }
  private assertSettingsWriteState(): void | Promise<void> {
    // The database check may yield to another owner or writer. Revalidate
    // lease and the settings bytes after it, at the actual write boundary.
    this.assertLease();
    assertSettingsSelectionDataReplaceable(this.document.raw);
    return this.managedHost<{ contents: unknown }>("host.settings.read", {}).then((response) => {
      this.assertLease();
      if (typeof response.contents !== "string" && response.contents !== null)
        throw new Error("Native settings reader returned invalid contents.");
      if (response.contents === null) {
        this.persistedContents = null;
        return;
      }
      const current = parseSettingsDocument(response.contents);
      assertSettingsSelectionDataReplaceable(current.raw);
      if (!isDeepStrictEqual(current.raw, this.document.raw))
        throw new SettingsDocumentError("corrupt", msg("settings.dataNotPrepared"));
      this.persistedContents = response.contents;
    });
  }
  private assertLease(): void {
    this.options.lease.assertActive(this.generation);
  }
  private assertReadable(): void {
    if (this.closing) throw new Error("Settings authority is closing.");
    this.assertLease();
  }
}

function isPromiseLike(value: void | Promise<void>): value is Promise<void> {
  return value !== undefined && typeof value.then === "function";
}
