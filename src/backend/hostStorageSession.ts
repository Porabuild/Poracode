import { decodeTerminalBaseline, readTerminalRecovery } from "@/host/db/nativeTerminalRecovery";
import { getAsyncDatabaseWrites, type AsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { attachRuntimePersistenceDurableGapFromCurrentConnection } from "@/host/db";
import {
  type ProfileConnection,
  attachManagedProfile,
  bumpProfileDataGeneration,
} from "@/host/db/profileConnection";
import type { NativeRuntimeEpoch } from "@/host/db/nativeRuntimeEpoch";
import { runtimePersistenceController } from "@/host/db/runtimePersistenceRuntime";
import type { RuntimeUsageRecorderOptions } from "@/host/profile/runtimeUsageRecorder";
import type { TerminalScrollbackAsyncWriter } from "@/host/remote/server/terminalScrollbackPersistence";
import type { SupervisorEvent } from "@/shared/ipc";
import type { ExecutionCustodyChangedScopes } from "./executionCustody/ExecutionCustodyJournal";
import { NativeCustodyProjection } from "./inactivateLiveThreads";
import {
  settleNative,
  settleManagedDelegatedAgentRuns,
  type DelegatedAgentBootSettleReport,
} from "./delegatedAgentBootSettle";
import type { DelegatedAgentSettlementRecovery } from "./delegatedAgentSettlementRecovery";

type Report = (report: DelegatedAgentBootSettleReport) => void;
type Blocked = (threadId: string) => boolean;

export interface HostStorageSession {
  readTerminalBaseline(threadId: string): Promise<ReturnType<typeof decodeTerminalBaseline>>;
  recoverTerminal(threadId: string, executionId: string): ReturnType<typeof readTerminalRecovery>;
  readonly terminalWriter: TerminalScrollbackAsyncWriter;
  readonly epoch?: NativeRuntimeEpoch;
  open(): ProfileConnection;
  attach(isBlocked: Blocked, publish: Report): void;
  appendUsage: RuntimeUsageRecorderOptions["appendUsageEvents"];
  settleDeferred: ConstructorParameters<typeof DelegatedAgentSettlementRecovery>[1];
  reset(publish: Report, onReset: () => void | Promise<void>): void | Promise<void>;
  /** True when the change was already published synchronously. */
  custody(
    isBlocked: Blocked,
    blockedIds: () => Promise<readonly string[]>,
    publish: (event: SupervisorEvent) => void,
  ): (scopes: ExecutionCustodyChangedScopes) => boolean;
}

/** All callbacks retain the owner that actually armed this epoch. */
export function nativeHostStorage(
  dbPath: string,
  writer: AsyncDatabaseWrites,
  epoch: NativeRuntimeEpoch,
) {
  const assertOwner = () => {
    if (!writer.required || getAsyncDatabaseWrites() !== writer)
      throw new Error("Native host storage owner changed.");
  };
  async function settle(boot: boolean, publish: Report) {
    assertOwner();
    try {
      const report = await settleManagedDelegatedAgentRuns(writer, boot);
      assertOwner();
      publish(report);
    } catch (error) {
      assertOwner();
      console.warn(
        "[backend] Delegated-agent orphan settle failed on " +
          (boot ? "boot" : "supervisor-reset") +
          ":",
        error,
      );
    }
  }
  return {
    epoch,
    terminalWriter: writer,
    async readTerminalBaseline(threadId) {
      assertOwner();
      const result = await writer.executeOp("read_terminal_baseline", { threadId });
      assertOwner();
      return decodeTerminalBaseline(threadId, result);
    },
    async recoverTerminal(threadId, executionId) {
      assertOwner();
      const result = await readTerminalRecovery(writer, threadId, executionId);
      assertOwner();
      return result;
    },
    open() {
      assertOwner();
      return attachManagedProfile(dbPath, epoch, async () => {
        assertOwner();
        const state = await writer.executeOp<{ schema_version: unknown }>("read_state_keys", {
          keys: ["schema_version"],
        });
        assertOwner();
        return state.schema_version;
      });
    },
    attach() {
      attachRuntimePersistenceDurableGapFromCurrentConnection(epoch);
    },
    boot: (publish: Report) => settle(true, publish),
    async reset(publish, onReset) {
      assertOwner();
      await runtimePersistenceController.drainControlOperations();
      await settle(false, publish);
      assertOwner();
      await onReset();
    },
    settleDeferred(threadId, ids, active) {
      assertOwner();
      return settleNative(writer, threadId, ids, active);
    },
    appendUsage(events) {
      assertOwner();
      void writer
        .executeOp("append_usage_events", { events })
        .then(() => {
          // A committed receipt can arrive after close. Only the original
          // profile's live cache needs invalidation.
          if (writer.isReady && getAsyncDatabaseWrites() === writer) bumpProfileDataGeneration();
        })
        .catch((error: unknown) =>
          console.error("[backend] runtime usage persistence failed:", error),
        );
    },
    custody(isBlocked, blockedIds, publish) {
      const projection = new NativeCustodyProjection(isBlocked, blockedIds, publish, assertOwner);
      return (scopes) => {
        assertOwner();
        projection.refresh(scopes);
        return false;
      };
    },
  } satisfies HostStorageSession & { boot(publish: Report): Promise<void> };
}
