import { getSqlite } from "./connection";
import { notifyProjectThreadDataChanged } from "./projectThreadChanges";
import { EXECUTION_CUSTODY_ERROR, type dbRecoverLiveThreads } from "./projectsThreads";

// Synchronous oracle for offline fixtures. Use the managed writer in applications.
export function dbMarkLiveThreadsInactive(...args: Parameters<typeof dbRecoverLiveThreads>) {
  const [
    pendingStopThreadIds = [],
    custodyBlockedThreadIds = [],
    onlyThreadIds,
    admittedStates = [],
  ] = args;
  const sqlite = getSqlite();
  sqlite
    .transaction(() => {
      const applyAdmitted = sqlite.prepare(
        `UPDATE threads SET status = ?, can_resume_with_config = ?,
         active_turn_started_at = CASE
           WHEN ? IN ('launching', 'working', 'needs_approval', 'needs_reply')
             THEN active_turn_started_at ELSE NULL END
         WHERE id = ? AND agent_kind = ?`,
      );
      for (const state of admittedStates)
        applyAdmitted.run(
          state.status,
          state.canResumeWithConfig ? 1 : 0,
          state.status,
          state.id,
          state.agentKind,
        );
      sqlite
        .prepare(
          `UPDATE threads
       SET status = 'inactive', attention = 'none', active_turn_started_at = NULL,
           error_message = CASE WHEN error_message = ? THEN NULL ELSE error_message END,
           interrupted_turn = CASE
             WHEN interrupted_turn = 'stopped'
               OR id IN (SELECT value FROM json_each(?)) THEN NULL
             WHEN status IN ('launching', 'working', 'needs_approval', 'needs_reply')
               THEN 'restart'
             WHEN status = 'error' AND error_message = ? AND active_turn_started_at IS NOT NULL
               THEN 'restart'
             ELSE interrupted_turn
           END
       WHERE (status NOT IN ('inactive', 'error') OR (status = 'error' AND error_message = ?))
         AND id NOT IN (SELECT value FROM json_each(?))
         AND (? IS NULL OR id IN (SELECT value FROM json_each(?)))`,
        )
        .run(
          EXECUTION_CUSTODY_ERROR,
          JSON.stringify(pendingStopThreadIds),
          EXECUTION_CUSTODY_ERROR,
          EXECUTION_CUSTODY_ERROR,
          JSON.stringify(custodyBlockedThreadIds),
          onlyThreadIds === undefined ? null : JSON.stringify(onlyThreadIds),
          onlyThreadIds === undefined ? null : JSON.stringify(onlyThreadIds),
        );
      if (custodyBlockedThreadIds.length > 0) {
        sqlite
          .prepare(
            `UPDATE threads SET status = 'error', attention = 'error', error_message = ?,
         interrupted_turn = CASE
           WHEN interrupted_turn = 'stopped' OR id IN (SELECT value FROM json_each(?))
             THEN 'stopped'
           WHEN status IN ('launching', 'working', 'needs_approval', 'needs_reply')
             THEN 'restart'
           ELSE interrupted_turn END
         WHERE id IN (SELECT value FROM json_each(?))`,
          )
          .run(
            EXECUTION_CUSTODY_ERROR,
            JSON.stringify(pendingStopThreadIds),
            JSON.stringify(custodyBlockedThreadIds),
          );
      }
    })
    .immediate();
  notifyProjectThreadDataChanged();
}
