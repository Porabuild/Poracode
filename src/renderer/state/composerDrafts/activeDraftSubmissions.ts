import {
  composerDraftStorage,
  type DraftCheckpoint,
  type DraftKind,
} from "../composerDraftStorage";
import {
  notifyClientDraftSubmissions,
  readClientSubmission,
  subscribeClientDraftSubmissions,
  type ClientDraftSubmission,
} from "./clientDraftSubmissions";

// A submission can outlive its composer even before it is claimed in IndexedDB.
// Track the exact draft revision from capture through settlement, so a composer
// that remounts mid-send neither restores the retained draft nor offers it for
// recovery while this window is still delivering it.
const activeSubmissions = new Map<string, DraftCheckpoint>();

export function retainActiveDraftSubmission(id: string, checkpoint: DraftCheckpoint) {
  activeSubmissions.set(id, checkpoint);
  return () => {
    activeSubmissions.delete(id);
    notifyClientDraftSubmissions();
  };
}

export function isActiveDraftSubmission(id: string) {
  return activeSubmissions.has(id);
}

export function isCurrentDraftCheckpoint(checkpoint: DraftCheckpoint) {
  const current = composerDraftStorage()?.currentIdentity(checkpoint.kind, checkpoint.ownerId);
  return current?.draftId === checkpoint.draftId && current.revision === checkpoint.revision;
}

export function activeDraftSubmission(kind: DraftKind, ownerId: string) {
  for (const [id, checkpoint] of activeSubmissions) {
    if (
      checkpoint.kind === kind &&
      checkpoint.ownerId === ownerId &&
      isCurrentDraftCheckpoint(checkpoint)
    ) {
      return { id, checkpoint };
    }
  }
  return undefined;
}

/**
 * Calls `settled` once this window stops delivering `id`, with the receipt it
 * left behind (none once it was accepted or retired). Returns a cancel function.
 */
export function whenDraftSubmissionSettles(
  id: string,
  settled: (record: ClientDraftSubmission | undefined) => void,
): () => void {
  let cancelled = false;
  const check = () => {
    if (activeSubmissions.has(id)) return;
    unsubscribe();
    void readClientSubmission(id)
      .catch(() => undefined)
      .then((record) => {
        if (!cancelled) settled(record);
      });
  };
  const unsubscribe = subscribeClientDraftSubmissions(check);
  check();
  return () => {
    cancelled = true;
    unsubscribe();
  };
}
