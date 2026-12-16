import type { ProfileConnection } from "./profileConnection";
import { isManagedProfileConnection } from "./profileConnection";
import type {
  RuntimeHistoryGapDescriptor,
  RuntimeHistoryNotice,
} from "@/shared/runtimeHistoryNotice";
import type { RuntimeContaminationReason } from "./runtimePersistenceTypes";

type Sqlite = ProfileConnection;

/** Explicit per-connection test dependency. Losing a native owner never
 * grants a managed connection access to synchronous mutations. */
export interface GapFixture {
  arm(now: number): void;
  touch(threadId: string, epoch: number, now: number): void;
  persist(
    threadId: string,
    reason: RuntimeContaminationReason,
    refusedEvents: number,
    refusedBytes: number,
    epoch: number,
    now: number,
    renewEpisode: boolean,
  ): void;
  disarm(epoch: number): void;
  acknowledge(
    input: {
      threadId: string;
      descriptor: RuntimeHistoryGapDescriptor;
      episodeId: string;
      currentEpoch: number;
      now: number;
      refusedEvents: number;
      refusedBytes: number;
    },
    read: () => RuntimeHistoryNotice,
  ): RuntimeHistoryNotice | null;
}
const fixtures = new WeakMap<Sqlite, GapFixture>();
export function bindGapFixture(db: Sqlite, fixture: GapFixture) {
  if (isManagedProfileConnection(db) || db.readonly)
    throw new Error("Cannot install an offline writer on a managed or readonly profile.");
  fixtures.set(db, fixture);
}
export function requireGapFixture(db: Sqlite) {
  const fixture = fixtures.get(db);
  if (!fixture)
    throw new Error(
      "Runtime gap mutations require the native host. The application handle is readonly.",
    );
  return fixture;
}

export interface NoticeRow {
  acknowledged_token: string;
  source: string;
  reason: string;
  refused_events: number;
  refused_bytes: number;
  acknowledged_count: number;
  first_acknowledged_at: number;
  last_acknowledged_at: number;
}

export interface GapRow {
  reason: string;
  refused_events: number;
  refused_bytes: number;
  epoch: number;
  created_at: number;
  episode_id: string | null;
}
export interface EvidenceReads {
  gap(threadId: string): GapRow | undefined;
  notice(threadId: string): NoticeRow | undefined;
  hasNotice(threadId: string): boolean;
  hasThread(threadId: string): boolean;
}

const evidence = new WeakMap<Sqlite, EvidenceReads>();
export function bindEvidence(db: Sqlite, source: EvidenceReads) {
  evidence.set(db, source);
}
export function requireEvidence(db: Sqlite) {
  const source = evidence.get(db);
  if (!source || !db.open) throw new Error("Runtime evidence unavailable.");
  return source;
}
