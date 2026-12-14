import { bindNativeStorage } from "@/host/db/nativeStorage";
import { assertSelectionJsonReplaceable } from "@/host/db/persistedSelectionData";
import { prWatchSchema, prWatchBlockedReasonSchema, type PrWatch } from "@/shared/contracts";
import type { PrWatchRuntimePatch } from "@/host/db/watchProjection";
import { msg } from "@/shared/messages";
import type { PrWatchStore } from "./PrWatchService";

import { readReviewScope } from "@/host/db/watchProjection";

interface Selection {
  config: string | null;
  reviewScope: string | null;
}

interface PendingPrWatchWrite {
  receipt: Promise<void>;
  value: PrWatch | null;
  selection: Selection | null | undefined;
}

export function prWatchKey(projectId: string, prNumber: number): string {
  return `${projectId}:${prNumber}`;
}

function applyPrWatchRuntimePatch(watch: PrWatch, patch: PrWatchRuntimePatch): PrWatch {
  return {
    ...watch,
    ...(patch.worktreePath !== undefined ? { worktreePath: patch.worktreePath } : {}),
    ...(patch.lastCheckKey !== undefined ? { lastCheckKey: patch.lastCheckKey } : {}),
    ...(patch.activeThreadId !== undefined ? { activeThreadId: patch.activeThreadId } : {}),
    ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
    ...(patch.blockedReason !== undefined ? { blockedReason: patch.blockedReason } : {}),
  };
}

/** The optimistic timer overlay retires only after the owner confirms the row. */
export function createRoutedPrWatchStore(
  store: Pick<PrWatchStore, "list" | "get" | "readExecutionSnapshot" | "admitExecution">,
  options: {
    reportError?: (error: unknown) => void;
    commit?: (id: string, op: string, params: Record<string, unknown>) => Promise<void>;
    storedSelection: (watch: PrWatch) => Selection | null;
  },
): PrWatchStore {
  const writer = bindNativeStorage();
  const pendingById = new Map<string, PendingPrWatchWrite>();

  function dispatch(
    id: string,
    value: PrWatch | null,
    op: string,
    params: Record<string, unknown>,
    selection: Selection | null | undefined,
  ) {
    writer.assertOwner();
    const receipt = options.commit ? options.commit(id, op, params) : writer.write(op, params);
    const entry = { receipt, value, selection };
    pendingById.set(id, entry);
    const retire = () => {
      if (pendingById.get(id) === entry) pendingById.delete(id);
    };
    void receipt.then(retire, (error: unknown) => {
      retire();
      try {
        options.reportError?.(error);
      } catch {
        /* Reporting cannot change the receipt. */
      }
    });
  }
  return {
    pending: (projectId, prNumber) => pendingById.get(prWatchKey(projectId, prNumber))?.receipt,
    list: () => {
      writer.assertOwner();
      if (!pendingById.size) return store.list();
      const byId = new Map(
        store.list().map((watch) => [prWatchKey(watch.projectId, watch.prNumber), watch]),
      );
      for (const [id, pending] of pendingById) {
        if (pending.value) byId.set(id, pending.value);
        else byId.delete(id);
      }
      return [...byId.values()];
    },
    get: (projectId, prNumber) => {
      writer.assertOwner();
      const entry = pendingById.get(prWatchKey(projectId, prNumber));
      return entry ? entry.value : store.get(projectId, prNumber);
    },
    upsert: (input) => {
      writer.assertOwner();
      const watch = prWatchSchema.parse(input);
      const id = prWatchKey(watch.projectId, watch.prNumber);
      const prior = pendingById.get(id)?.selection;
      const expected = prior !== undefined ? prior : options.storedSelection(watch);
      assertSelectionJsonReplaceable(expected?.config);
      if (expected?.reviewScope != null && !readReviewScope(expected.reviewScope).success)
        throw new Error(msg("forge.watchScopeUnsupported"));
      dispatch(
        id,
        watch,
        "upsert_pr_watch_reviewed",
        { watch, expected },
        {
          config: watch.config ? JSON.stringify(watch.config) : null,
          reviewScope: watch.reviewScope
            ? JSON.stringify(watch.reviewScope)
            : (expected?.reviewScope ?? null),
        },
      );
    },
    delete: (projectId, prNumber) =>
      dispatch(
        prWatchKey(projectId, prNumber),
        null,
        "delete_pr_watch",
        { projectId, prNumber },
        null,
      ),
    readExecutionSnapshot: (projectId, prNumber) => {
      writer.assertOwner();
      return store.readExecutionSnapshot(projectId, prNumber);
    },
    admitExecution: (captured) => {
      writer.assertOwner();
      store.admitExecution(captured);
    },
    patchRuntime: (projectId, prNumber, patch) => {
      writer.assertOwner();
      if (patch.blockedReason != null) prWatchBlockedReasonSchema.parse(patch.blockedReason);
      const id = prWatchKey(projectId, prNumber);
      const pending = pendingById.get(id);
      const current = pending ? pending.value : store.get(projectId, prNumber);
      dispatch(
        id,
        current ? applyPrWatchRuntimePatch(current, patch) : null,
        "patch_pr_watch_runtime",
        { projectId, prNumber, patch },
        pending?.selection,
      );
    },
  };
}
