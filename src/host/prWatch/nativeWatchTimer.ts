import { z } from "zod";
import type { PrWatch } from "@/shared/contracts";
import { bindNativeStorage } from "@/host/db/nativeStorage";
import { registerWatchRefresh } from "@/host/db/watchTimerRefresh";
import {
  admitWatch,
  snapshotFromRow,
  type PrWatchExecutionSnapshot,
} from "@/host/db/watchAdmission";
import { fromRow, type PrWatchRow } from "@/host/db/watchProjection";
import { prWatchKey } from "./writeRouting";

const text = z.string().nullable();
const rowSchema = z.strictObject({
  project_id: z.string(),
  pr_number: z.number().int(),
  head_branch: z.string(),
  worktree_path: text,
  watch_enabled: z.number().int(),
  auto_merge: z.number().int(),
  agent_kind: text,
  config: text,
  last_comment_cursor: text,
  last_review_comment_cursor: text,
  last_review_cursor: text,
  last_check_key: text,
  active_thread_id: text,
  last_error: text,
  blocked_reason: text,
  review_scope: text,
});
function key(row: PrWatchRow) {
  return prWatchKey(row.project_id, row.pr_number);
}

/** One committed timer view per native owner. Keep the raw bytes, since
 * stripping an unknown selection from a display row cannot authorize a fix. */
export function nativeWatchTimer(report?: (error: unknown) => void) {
  const owner = bindNativeStorage();
  let rows = new Map<string, PrWatchRow>();
  let ready = false;
  let loading: Promise<void> | undefined;
  async function refresh() {
    const result = rowSchema.array().parse(await owner.request("read_review_watches", {}));
    rows = new Map(result.map((row) => [key(row), row]));
    ready = true;
  }
  async function cascade() {
    rows.clear();
    try {
      await refresh();
    } catch (error) {
      // The catalog operation has committed. Fail closed until a successful poll.
      try {
        report?.(error);
      } catch {
        /* Diagnostics do not change the catalog receipt. */
      }
    }
  }
  function prepare() {
    return (loading ??= refresh()
      .then(() => registerWatchRefresh(owner.assertOwner(), cascade))
      .catch((error: unknown) => {
        loading = undefined;
        throw error;
      }));
  }
  function get(projectId: string, prNumber: number) {
    owner.assertOwner();
    return rows.get(prWatchKey(projectId, prNumber));
  }
  return {
    prepare,
    refresh,
    list() {
      owner.assertOwner();
      return [...rows.values()]
        .sort((a, b) =>
          a.project_id === b.project_id
            ? a.pr_number - b.pr_number
            : Buffer.compare(Buffer.from(a.project_id), Buffer.from(b.project_id)),
        )
        .map(fromRow);
    },
    get(projectId: string, prNumber: number) {
      const row = get(projectId, prNumber);
      return row ? fromRow(row) : null;
    },
    storedSelection(watch: PrWatch) {
      if (!ready) throw new Error("Review watches have not loaded.");
      const row = get(watch.projectId, watch.prNumber);
      return row ? { config: row.config, reviewScope: row.review_scope } : null;
    },
    async commit(id: string, op: string, params: Record<string, unknown>) {
      const row = rowSchema
        .nullable()
        .parse(await owner.request("change_review_watch", { op, params }));
      if (row) {
        if (key(row) !== id) throw new Error("Incorrect PR watch receipt.");
        rows.set(id, row);
      } else {
        if (op === "upsert_pr_watch_reviewed") throw new Error("Missing PR watch receipt.");
        rows.delete(id);
      }
    },
    readExecutionSnapshot(projectId: string, prNumber: number) {
      return snapshotFromRow(projectId, prNumber, get(projectId, prNumber));
    },
    admitExecution(captured: PrWatchExecutionSnapshot) {
      admitWatch(captured, get(captured.projectId, captured.prNumber));
    },
  };
}
