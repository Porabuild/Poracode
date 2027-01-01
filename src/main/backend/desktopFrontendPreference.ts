import { settingsValueRevision } from "@/shared/hostOwnership/settingsSubjects";
import {
  settingsSubjectId,
  type SettingsMutation,
  type SettingsMutationResult,
  type SettingsSnapshot,
} from "@/shared/settingsTransactions";
import type { BackendStateStore } from "./BackendStateStore";

// This is a desktop-shell preference. The shared owner has no knowledge of
// the desktop's installed client and older owners reject bloodFrontend=true.
export const FRONTEND_STATE_KEY = "desktop-frontend-v1";
const subject = { kind: "field", field: "bloodFrontend" } as const;
const id = settingsSubjectId(subject);

export class DesktopFrontendPreference {
  private pending = false;
  constructor(
    private readonly store: Pick<BackendStateStore, "get" | "setDurable">,
    private readonly legacy: boolean,
  ) {}

  get enabled() {
    const saved = this.store.get(FRONTEND_STATE_KEY);
    return saved === "blood" || (saved !== "electron" && this.legacy);
  }

  private get revision() {
    return settingsValueRevision(subject, this.enabled);
  }

  project(snapshot: SettingsSnapshot): SettingsSnapshot {
    return {
      ...snapshot,
      settings: { ...snapshot.settings, bloodFrontend: this.enabled },
      revisions: { ...snapshot.revisions, [id]: this.revision },
    };
  }

  async save(enabled: boolean) {
    if (this.pending) throw new Error("Desktop frontend preference write in progress.");
    this.pending = true;
    try {
      await this.store.setDurable(FRONTEND_STATE_KEY, enabled ? "blood" : "electron");
    } finally {
      this.pending = false;
    }
  }

  // Never split a transaction across two stores or accept a stale owner.
  async mutate(
    edit: SettingsMutation,
    snapshot: SettingsSnapshot,
  ): Promise<SettingsMutationResult> {
    const item = edit.edits[0];
    if (
      edit.edits.length !== 1 ||
      item?.operation !== "set" ||
      settingsSubjectId(item.subject) !== id ||
      typeof item.value !== "boolean"
    )
      throw new Error("Invalid desktop frontend preference.");
    const { authorityId, sequence } = snapshot;
    if (this.pending) return { status: "overloaded", authorityId, sequence, reason: "queue-full" };
    const revision = this.revision;
    if (edit.authorityId !== authorityId || item.expectedRevision !== revision)
      return {
        status: "conflict",
        reason: edit.authorityId !== authorityId ? "authority-changed" : "revision-changed",
        authorityId,
        sequence,
        current: [{ subject, revision, value: this.enabled }],
        revisions: { [id]: revision },
      };
    await this.save(item.value);
    const committedRevision = this.revision;
    return {
      status: "committed",
      authorityId,
      sequence,
      changes: [{ subject, revision: committedRevision, value: this.enabled }],
      revisions: { [id]: committedRevision },
    };
  }
}
