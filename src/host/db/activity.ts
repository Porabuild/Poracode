import type { EvidenceReads, GapRow, NoticeRow } from "./runtimeGapBinding";
import type { Project, Thread } from "@/shared/contracts";
import type Database from "@/shared/sqliteCompat";

/** The fields required before the host can admit or publish a supervisor event.
 * Only plugin switches from config. No provider session, workspace grants or runtime payload. */
export type ActivityThread = Pick<
  Thread,
  | "id"
  | "projectId"
  | "workspaceId"
  | "agentKind"
  | "createdAt"
  | "updatedAt"
  | "archived"
  | "done"
  | "worktreePath"
  | "worktreeBranch"
  | "prNumber"
  | "status"
  | "attention"
  | "errorMessage"
  | "canResumeWithConfig"
  | "interruptedTurn"
  | "activeTurnStartedAt"
  | "lastTurnStartedAt"
  | "lastTurnEndedAt"
> & { config?: Pick<Thread["config"], "pluginOverrides"> };

type Entry = ActivityThread & { order: number; sequence: number };
export interface ActivityPatch {
  evidence?: { id: string; gap?: GapRow; notice?: NoticeRow }[];
  version?: number;
  threads?: Entry[];
  removed?: string[];
  projects?: Project[];
}

interface ActivitySource {
  project(id: string): Project | null;
  projects(): Project[];
  thread(id: string): ActivityThread | null;
  threads(): ActivityThread[];
  ids(): string[];
}

/** Only the private managed pipe has a subscription. Its single writer sends
 * each patch in the same frame as the receipt, before observers can run. */
export class ActivityIndex implements ActivitySource, EvidenceReads {
  private readonly gaps = new Map<string, GapRow>();
  private readonly notices = new Map<string, NoticeRow>();

  gap(id: string) {
    return this.gaps.get(id);
  }
  notice(id: string) {
    return this.notices.get(id);
  }
  hasNotice(id: string) {
    return this.notices.has(id);
  }
  hasThread(id: string) {
    return this.byId.has(id);
  }
  private readonly byId = new Map<string, Entry>();
  private readonly roots = new Map<string, Project>();
  private ordered: Entry[] | undefined;

  constructor(seed: ActivityPatch) {
    if (
      seed.version !== 2 ||
      !Array.isArray(seed.evidence) ||
      !Array.isArray(seed.threads) ||
      !Array.isArray(seed.projects)
    )
      throw new Error("Native host is missing the activity snapshot.");
    this.apply(seed);
  }

  apply(patch: ActivityPatch) {
    for (const { id, gap, notice } of patch.evidence ?? []) {
      if (gap) this.gaps.set(id, gap);
      else this.gaps.delete(id);
      if (notice) this.notices.set(id, notice);
      else this.notices.delete(id);
    }
    if (patch.projects) {
      this.roots.clear();
      for (const project of patch.projects) this.roots.set(project.id, project);
    }
    if (patch.threads || patch.removed) this.ordered = undefined;
    for (const id of patch.removed ?? []) this.byId.delete(id);
    for (const row of patch.threads ?? []) {
      if (row.config) {
        Object.freeze(row.config.pluginOverrides);
        Object.freeze(row.config);
      }
      this.byId.set(row.id, Object.freeze(row));
    }
  }
  project(id: string) {
    const project = this.roots.get(id);
    return project ? structuredClone(project) : null;
  }
  projects() {
    return structuredClone([...this.roots.values()]);
  }
  thread(id: string) {
    const row = this.byId.get(id);
    return row ? { ...row } : null;
  }
  threads() {
    this.ordered ??= [...this.byId.values()].sort(
      (a, b) => a.order - b.order || a.sequence - b.sequence,
    );
    return this.ordered.slice();
  }
  ids() {
    return [...this.byId.keys()];
  }
}

type Fixture = ActivitySource & { fullThreads(): Thread[] };
const fixtures = new WeakMap<Database.Database, Fixture>();
export function bindActivityFixture(db: Database.Database, source: Fixture) {
  if (db.readonly) throw new Error("Cannot bind offline activity to a managed profile.");
  fixtures.set(db, source);
}
export function requireActivityFixture(db: Database.Database) {
  const source = fixtures.get(db);
  if (!source) throw new Error("Activity reads require the native host.");
  return source;
}
