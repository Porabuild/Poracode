import { fixtureTerminalWriter } from "@/host/remote/server/terminalScrollbackPersistence.testFixtures";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Project } from "@/shared/contracts";
import { HOME_PROJECT_ID, HOME_PROJECT_NAME } from "@/shared/homeScope";
import { homeScopeLocation } from "@/shared/homeScopeLocation";
import { initDatabase } from "@/host/db/connection";
import { dbGetProjects } from "@/host/db/projectsThreads.testFixtures";
import { attachRuntimePersistenceDurableGapFromCurrentConnection } from "@/host/db";
import { dbAppendUsageEvents } from "@/host/db/usageEvents.testFixtures";
import { dbUpsertProject } from "@/host/db/projectWrites.testFixtures";
import {
  dbAppendThreadTerminalOutput,
  dbClearThreadTerminalScrollback,
  dbMarkThreadTerminalGeneration,
} from "@/host/db/terminalScrollback.testFixtures";
import { BackendHostCore, type BackendHostCoreOptions } from "./BackendHostCore";
import { HostDataFence } from "./ownership/hostDataFence";
import {
  inactivateLiveThreads,
  refreshExecutionCustody,
} from "./inactivateLiveThreads.testFixtures";
import {
  settleOrphanedDelegatedAgentRuns,
  settleDeferredDelegatedAgentRuns,
} from "./delegatedAgentBootSettle.testFixtures";
import type { DelegatedAgentBootSettleReport } from "./delegatedAgentBootSettle";
import { ExecutionCustodyJournal } from "./executionCustody/ExecutionCustodyJournal.testFixtures";

/** Offline database construction only. Never used by a running host. */
function ensureDirectHomeProject(): Project {
  const existing = dbGetProjects().find((project) => project.id === HOME_PROJECT_ID);
  if (existing) return existing;

  const project: Project = {
    id: HOME_PROJECT_ID,
    name: HOME_PROJECT_NAME,
    location: homeScopeLocation(),
    disabled: true,
    createdAt: new Date().toISOString(),
  };
  dbUpsertProject(project, 0);
  return project;
}

function settle(boot: boolean, publish: (report: DelegatedAgentBootSettleReport) => void) {
  try {
    publish(settleOrphanedDelegatedAgentRuns(boot));
  } catch (error) {
    console.warn(
      "[backend] Delegated-agent orphan settle failed on " +
        (boot ? "boot" : "supervisor-reset") +
        ":",
      error,
    );
  }
}

/** Offline fixtures can create malformed databases or hold a synchronous
 * transaction. No production caller imports this direct SQLite adapter. */
export class OfflineBackendHostCore extends BackendHostCore {
  constructor(options: BackendHostCoreOptions) {
    const validate = options.databaseSchemaMode === "validate";
    const ownerGeneration = options.ownerGeneration ?? randomUUID();
    const fence = options.dataFencePath ? HostDataFence.acquire(options.dataFencePath) : null;
    const writerGeneration = fence?.generation ?? ownerGeneration;
    let custody: ExecutionCustodyJournal;
    try {
      custody = ExecutionCustodyJournal.open({
        path: join(options.baseDir, "execution-custody.sqlite"),
        ownerGeneration,
        writerGeneration,
        assertActive: () => {
          fence?.assertActive(writerGeneration);
          options.assertOwnerActive?.();
        },
      });
    } catch (error) {
      fence?.release();
      throw error;
    }
    super(
      options,
      ownerGeneration,
      fence,
      {
        // Offline fixtures have no executor to reattach.
        recoverTerminal: async () => undefined,
        readTerminalBaseline: async () => null,
        terminalWriter: fixtureTerminalWriter({
          append: (...args) => dbAppendThreadTerminalOutput(...args),
          clear: (id) => dbClearThreadTerminalScrollback(id),
          markBoundary: (id, boundary) => dbMarkThreadTerminalGeneration(id, boundary),
        }),
        open: () =>
          options.databaseSchemaMode
            ? initDatabase(options.dbPath, { schemaMode: options.databaseSchemaMode })
            : initDatabase(options.dbPath),
        attach(blocked, publish) {
          if (!validate) {
            attachRuntimePersistenceDurableGapFromCurrentConnection();
            settle(true, publish);
          }
          if (options.markLiveThreadsInactiveOnOpen) inactivateLiveThreads(blocked);
          if (!validate) ensureDirectHomeProject();
        },
        appendUsage: (events) => dbAppendUsageEvents(events),
        settleDeferred: (thread, ids, active) =>
          settleDeferredDelegatedAgentRuns(thread, ids, active),
        reset(publish, onReset) {
          settle(false, publish);
          return onReset();
        },
        custody(blocked, _blockedIds, publish) {
          return (scopes) => {
            const events = refreshExecutionCustody(blocked, scopes);
            for (const event of events) publish(event);
            return events.length > 0;
          };
        },
      },
      custody,
    );
  }
}
