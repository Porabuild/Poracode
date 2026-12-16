import { dbAppendThreadCompletedTurn } from "@/host/db/runtimeMutations.testFixtures";
import { OfflineBackendHostCore } from "./BackendHostCore.testFixtures";
import { startNativeTestWriter } from "@/host/db/nativeWriter.testFixtures";
import { initDatabase, getSqlite } from "@/host/db/connection";
import {
  notePendingThreadActivity,
  retirePendingThreadState,
} from "@/host/remote/server/pendingInterruptedTurns";
import { closeAsyncDatabaseWrites, getAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupervisorEvent } from "@/shared/ipc";

import { closeDatabase } from "@/host/db";
import {
  type BackendHostCore,
  RevertCheckpointRefusedError,
  type RevertCheckpointResult,
} from "./BackendHostCore";
import { nativeBindingEnv, sqliteAvailable, testThread } from "@/host/db/runtimeItems.testFixtures";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "@/host/db/migratedDatabase.testFixtures";
import { dbApplyThreadRuntimeEvents, dbGetThreadRuntimeItems } from "@/host/db/runtimeItems";
import { dbGetThread } from "@/host/db/projectsThreads.testFixtures";
import { dbUpsertThread } from "@/host/db/threadWrites.testFixtures";
import { dbUpsertProject } from "@/host/db/projectWrites.testFixtures";
import type { ProviderRevertAnchor, Thread } from "@/shared/contracts";
import type { ProjectLocation } from "@/shared/contracts/common";

type SupervisorCall = { type: string; payload: Record<string, unknown> };

const supervisorHarness = {
  calls: [] as SupervisorCall[],
  handlers: new Map<string, (payload: Record<string, unknown>) => Promise<unknown>>(),
};

const location: ProjectLocation = { kind: "posix", path: "/tmp/revert-project" };

const revertInput = (operationKey: string) => ({
  threadId: "thread-1",
  checkpointItemId: "checkpoint",
  operationKey,
  projectLocation: location,
});

const CLAUDE_ANCHOR: ProviderRevertAnchor = {
  version: 1,
  data: { resumeSessionAt: "assistant-uuid-1", remainingTurns: 1 },
};

const makeHost = async (onEvent: (event: SupervisorEvent) => void) => {
  const instance = new OfflineBackendHostCore({
    baseDir: dir,
    dbPath: join(dir, "state.sqlite"),
    supervisor: {
      appVersion: "test",
      isDev: false,
      supervisorPath: "/supervisor.cjs",
      wslHelpersDir: "/wsl",
      secretStorageKey: "secret",
    },
    onEvent,
    onReset: vi.fn<() => void>(),
  });
  // Keep the real per-thread queue and shutdown behavior. Only stub the provider boundary.
  vi.spyOn(instance.supervisorClient, "call").mockImplementation(async (type, raw) => {
    const payload = raw as Record<string, unknown>;
    supervisorHarness.calls.push({ type, payload });
    return (await supervisorHarness.handlers.get(type)?.(payload)) as never;
  });
  await startNativeTestWriter(join(dir, "state.sqlite"));
  return instance;
};

const anchorCalls = () => supervisorHarness.calls.filter((c) => c.type === "createRevertAnchor");
const restoreCalls = () =>
  supervisorHarness.calls.filter((c) => c.type === "restoreToRevertAnchor");
const providerCalls = () =>
  supervisorHarness.calls.filter((c) => c.type === "rollbackThreadConversation");
const truncateEvents = () =>
  events.filter((e) => e.type === "thread-runtime-event" && e.event.type === "runtime.truncated");

/** Default anchor-capable provider: createRevertAnchor journals a stable
 * absolute target and restoreToRevertAnchor succeeds. */
const installAnchorProvider = (): void => {
  supervisorHarness.handlers.set("createRevertAnchor", async () => ({ anchor: CLAUDE_ANCHOR }));
};

let dir = "";
let events: SupervisorEvent[] = [];
let host: BackendHostCore | null = null;

describe.skipIf(!sqliteAvailable)("BackendHostCore.revertCheckpoint", () => {
  let template: ClosedDatabaseTemplate;
  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });
  beforeEach(async () => {
    if (nativeBindingEnv) {
      process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    }
    dir = mkdtempSync(join(tmpdir(), "poracode-revert-core-test-"));
    initDatabase(template.copyInto(dir));
    dbUpsertProject(
      {
        id: "project-1",
        name: "Revert project",
        location,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      0,
    );
    events = [];
    supervisorHarness.calls.length = 0;
    supervisorHarness.handlers.clear();
    installAnchorProvider();
    closeDatabase();
    host = await makeHost((event) => events.push(event));
  });

  afterEach(async () => {
    await host?.dispose();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  const seedThread = (overrides: Partial<Thread> = {}): Thread => {
    const thread: Thread = { ...testThread(), ...overrides };
    dbUpsertThread(thread, 0);
    return thread;
  };

  /** Seeds "root" before the checkpoint, then the checkpoint, then `turns`
   * completed turns after it. */
  const seedTranscript = (turns: number): void => {
    dbApplyThreadRuntimeEvents(
      "thread-1",
      ["root", "checkpoint", ...Array.from({ length: turns * 2 }, (_, i) => `item-${i}`)].map(
        (itemId) => ({
          type: "item.started" as const,
          threadId: "thread-1",
          itemId,
          itemType: "assistant_message" as const,
        }),
      ),
    );
    for (let index = 0; index < turns; index += 1) {
      dbAppendThreadCompletedTurn("thread-1", {
        startedAt: `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
        endedAt: `2026-01-01T00:00:${String(index).padStart(2, "0")}.500Z`,
        anchorItemId: `item-${index * 2 + 1}`,
      });
    }
  };

  it.each(["anchored", "providerCompleted", "filesCompleted"])(
    "stops after losing the %s receipt and resumes at the durable phase",
    async (field) => {
      seedThread({ status: "idle" });
      seedTranscript(1);
      const input = revertInput("lost-" + field);
      const writer = getAsyncDatabaseWrites()!;
      const execute = writer.executeOp.bind(writer);
      const spy = vi.spyOn(writer, "executeOp").mockImplementation(async (op, params) => {
        const result = await execute(op, params);
        if (op === "advance_checkpoint_revert" && (params.event as { kind: string }).kind === field)
          throw new Error("lost phase receipt");
        return result;
      });
      try {
        await expect(host!.revertCheckpoint(input)).rejects.toThrow("lost phase receipt");
      } finally {
        spy.mockRestore();
      }
      const fileCalls = () =>
        supervisorHarness.calls.filter((c) => c.type === "restoreFileCheckpoint");
      expect(restoreCalls()).toHaveLength(field === "anchored" ? 0 : 1);
      expect(fileCalls()).toHaveLength(field === "filesCompleted" ? 1 : 0);
      expect(truncateEvents()).toHaveLength(0);
      expect((await host!.revertCheckpoint(input)).outcome).toBe("completed");
      expect(anchorCalls()).toHaveLength(1);
      expect(restoreCalls()).toHaveLength(1);
      expect(fileCalls()).toHaveLength(1);
      expect(truncateEvents()).toHaveLength(1);
    },
  );

  it("never re-truncates work appended after a lost settlement reply", async () => {
    seedThread({ status: "idle" });
    seedTranscript(1);
    const input = revertInput("lost-confirmation");
    const writer = getAsyncDatabaseWrites()!;
    const execute = writer.executeOp.bind(writer);
    const spy = vi.spyOn(writer, "executeOp").mockImplementation(async (op, params) => {
      const result = await execute(op, params);
      if (op === "finish_checkpoint_revert") throw new Error("lost settlement reply");
      return result;
    });
    await expect(host!.revertCheckpoint(input)).rejects.toThrow("lost settlement reply");
    spy.mockRestore();
    expect(truncateEvents()).toHaveLength(0);
    dbApplyThreadRuntimeEvents("thread-1", [
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "new-work",
        itemType: "assistant_message",
      },
    ]);
    const replay = await host!.revertCheckpoint(input);
    expect(replay).toMatchObject({
      outcome: "completed",
      replayed: true,
      removedCompletedTurnAnchors: ["item-1"],
    });
    expect(restoreCalls()).toHaveLength(1);
    expect(truncateEvents()).toHaveLength(0);
    expect((await dbGetThreadRuntimeItems("thread-1")).map((item) => item.id)).toEqual([
      "root",
      "checkpoint",
      "new-work",
    ]);
  });

  it("refuses a missing owner before provider effects or local truncation", async () => {
    seedThread({ status: "idle" });
    seedTranscript(1);
    await dbGetThreadRuntimeItems("thread-1");
    await closeAsyncDatabaseWrites();
    await expect(host!.revertCheckpoint(revertInput("no-owner"))).rejects.toThrow(
      "Native host unavailable",
    );
    await expect(host!.truncateThreadRuntime("thread-1", "checkpoint")).rejects.toThrow(
      "Native host unavailable",
    );
    expect(supervisorHarness.calls).toHaveLength(0);
    expect(getSqlite().prepare("SELECT count(*) AS n FROM thread_runtime_items").get()).toEqual({
      n: 4,
    });
  });

  it("waits for the native receipt and publishes exactly once across queued truncates", async () => {
    seedThread({ status: "idle" });
    seedTranscript(2);
    const execute = vi.spyOn(getAsyncDatabaseWrites()!, "executeOp");
    const [first, second] = await Promise.all([
      host!.truncateThreadRuntime("thread-1", "checkpoint"),
      host!.truncateThreadRuntime("thread-1", "checkpoint"),
    ]);
    expect(execute).toHaveBeenCalledWith("truncate_thread_runtime_after", {
      threadId: "thread-1",
      itemId: "checkpoint",
    });
    expect(first.truncated).toBe(true);
    expect(first.removedCompletedTurnAnchors.sort()).toEqual(["item-1", "item-3"]);
    expect(second.truncated).toBe(false);
    expect(truncateEvents()).toHaveLength(1);
    expect((await dbGetThreadRuntimeItems("thread-1")).map((item) => item.id)).toEqual([
      "root",
      "checkpoint",
    ]);
  });

  it("restores files in the persisted worktree when no path is supplied by the caller", async () => {
    const worktreePath = "/tmp/revert-worktree";
    seedThread({ worktreePath, status: "idle" });
    seedTranscript(1);

    await host!.revertCheckpoint({
      threadId: "thread-1",
      checkpointItemId: "checkpoint",
      operationKey: "worktree-checkpoint",
    });

    expect(supervisorHarness.calls.filter((call) => call.type === "restoreFileCheckpoint")).toEqual(
      [
        {
          type: "restoreFileCheckpoint",
          payload: expect.objectContaining({
            projectLocation: { kind: "posix", path: worktreePath },
          }),
        },
      ],
    );
  });

  it("restores to a journaled absolute anchor: provider, files, and truncate complete as one operation", async () => {
    seedThread({ status: "idle" });
    seedTranscript(2);

    const result = await host!.revertCheckpoint(revertInput("op-1"));
    expect(result.outcome).toBe("completed");
    expect(result.replayed).toBe(false);
    expect(result.numTurns).toBe(2);
    expect(result.providerPhase).toBe("completed");
    expect(result.filesPhase).toBe("completed");
    expect(result.truncatePhase).toBe("completed");
    expect(anchorCalls()).toHaveLength(1);
    expect(anchorCalls()[0]!.payload).toMatchObject({ threadId: "thread-1", numTurns: 2 });
    expect(restoreCalls()).toHaveLength(1);
    expect(restoreCalls()[0]!.payload).toMatchObject({
      threadId: "thread-1",
      anchor: CLAUDE_ANCHOR,
    });
    expect(providerCalls()).toHaveLength(0);
    expect(truncateEvents()).toHaveLength(1);
  });

  it("closes admission and waits for an owned file-restore continuation before closing SQLite", async () => {
    seedThread({ status: "idle" });
    seedTranscript(2);
    let finishRestore!: () => void;
    supervisorHarness.handlers.set(
      "restoreFileCheckpoint",
      () =>
        new Promise<void>((resolve) => {
          finishRestore = resolve;
        }),
    );
    const operation = host!.revertCheckpoint(revertInput("shutdown-held-restore"));
    await vi.waitFor(() => expect(finishRestore).toBeTypeOf("function"));

    // A synchronous admission failure cannot orphan the earlier restore.
    vi.spyOn(host!.supervisorClient, "runThreadMutation").mockImplementationOnce(() => {
      throw new Error("coordinator closed");
    });
    await expect(host!.revertCheckpoint(revertInput("rejected"))).rejects.toThrow(
      "coordinator closed",
    );
    let disposed = false;
    const disposal = host!.dispose().then(() => {
      disposed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(disposed).toBe(false);
    expect(dbGetThread("thread-1")?.id).toBe("thread-1");
    await expect(host!.revertCheckpoint(revertInput("late-after-shutdown"))).rejects.toThrow(
      "shutting down",
    );
    await expect(host!.truncateThreadRuntime("thread-1", "checkpoint")).rejects.toThrow(
      "shutting down",
    );

    finishRestore();
    await expect(operation).resolves.toMatchObject({
      outcome: "completed",
      truncatePhase: "completed",
    });
    await disposal;
    expect(disposed).toBe(true);
    expect(() => dbGetThread("thread-1")).toThrow(/Database not initialized/i);
  });

  it("protects newly admitted work before the state write is durable", async () => {
    const thread = seedThread({ status: "idle" });
    seedTranscript(1);
    notePendingThreadActivity(thread.id, {
      agentKind: thread.agentKind,
      status: "working",
      attention: "working",
    });
    try {
      await expect(host!.truncateThreadRuntime(thread.id, "checkpoint")).rejects.toMatchObject({
        reason: "THREAD_TURN_ACTIVE",
      });
      await expect(host!.revertCheckpoint(revertInput("pending-owner"))).rejects.toMatchObject({
        reason: "THREAD_TURN_ACTIVE",
      });
      expect(supervisorHarness.calls).toHaveLength(0);
      expect(truncateEvents()).toHaveLength(0);
      expect(await dbGetThreadRuntimeItems(thread.id)).toHaveLength(4);
    } finally {
      retirePendingThreadState(thread.id);
    }
  });

  it.each(["createRevertAnchor", "restoreToRevertAnchor"])(
    "stops before the next effect when work starts during %s",
    async (procedure) => {
      const thread = seedThread({ status: "idle" });
      seedTranscript(1);
      supervisorHarness.handlers.set(procedure, async () => {
        notePendingThreadActivity(thread.id, {
          agentKind: thread.agentKind,
          status: "working",
          attention: "working",
        });
        return { anchor: CLAUDE_ANCHOR };
      });
      try {
        await expect(host!.revertCheckpoint(revertInput("busy-restore"))).rejects.toMatchObject({
          reason: "THREAD_TURN_ACTIVE",
        });
        expect(restoreCalls()).toHaveLength(procedure === "createRevertAnchor" ? 0 : 1);
        expect(supervisorHarness.calls.some((c) => c.type === "restoreFileCheckpoint")).toBe(false);
        expect(truncateEvents()).toHaveLength(0);
        expect(await dbGetThreadRuntimeItems(thread.id)).toHaveLength(4);
      } finally {
        retirePendingThreadState(thread.id);
      }
    },
  );

  it("refuses a malformed anchor without issuing relative rollback or changing the transcript", async () => {
    seedThread({ status: "idle" });
    seedTranscript(1);
    supervisorHarness.handlers.set("createRevertAnchor", async () => ({}));
    await expect(host!.revertCheckpoint(revertInput("missing-anchor"))).rejects.toMatchObject({
      name: "ZodError",
    });
    expect(supervisorHarness.calls.map((c) => c.type)).toEqual(["createRevertAnchor"]);
    expect(await dbGetThreadRuntimeItems("thread-1")).toHaveLength(4);
  });

  it("refuses a revert while the thread is working without touching the journal", async () => {
    seedThread({ status: "working" });
    await expect(host!.revertCheckpoint(revertInput("op-busy"))).rejects.toMatchObject({
      reason: "THREAD_TURN_ACTIVE",
    });
    expect(supervisorHarness.calls).toHaveLength(0);
    expect(events).toHaveLength(0);
    const refused = host!.revertCheckpoint(revertInput("op-busy"));
    await expect(refused).rejects.toBeInstanceOf(RevertCheckpointRefusedError);
    expect(
      getSqlite().prepare("SELECT count(*) AS n FROM checkpoint_revert_operations").get(),
    ).toEqual({ n: 0 });
  });

  it("journals the anchor before the restore side effect, and a resumed attempt re-restores the SAME anchor without re-creating it", async () => {
    seedThread({ status: "idle" });
    seedTranscript(1);
    let restoreFail = true;
    supervisorHarness.handlers.set("restoreToRevertAnchor", async () => {
      if (restoreFail) {
        // Recycle the DB handle like a crash after the anchor was journalled.
        await closeAsyncDatabaseWrites();
        closeDatabase();
        initDatabase(join(dir, "state.sqlite"));
        restoreFail = false;
        throw new Error("interrupted after anchor restore started");
      }
      return undefined;
    });
    await expect(host!.revertCheckpoint(revertInput("op-anchor-crash"))).rejects.toThrow(
      "Native host unavailable",
    );
    expect(
      getSqlite()
        .prepare(
          "SELECT provider_anchor_json, provider_phase, files_phase, outcome FROM checkpoint_revert_operations WHERE operation_key = ?",
        )
        .get("op-anchor-crash"),
    ).toEqual({
      provider_anchor_json: JSON.stringify(CLAUDE_ANCHOR),
      provider_phase: "pending",
      files_phase: "pending",
      outcome: "running",
    });
    expect(supervisorHarness.calls.some((c) => c.type === "restoreFileCheckpoint")).toBe(false);
    expect(anchorCalls()).toHaveLength(1);
    expect(truncateEvents()).toHaveLength(0);

    await host!.dispose();
    host = null;
    closeDatabase();
    const restarted = await makeHost((event) => events.push(event));
    try {
      const resumed = await restarted.revertCheckpoint(revertInput("op-anchor-crash"));
      expect(resumed.replayed).toBe(false);
      expect(resumed.outcome).toBe("completed");
      // The anchor was created exactly once across both attempts; the resume
      // re-restored from the journalled copy instead of re-planning.
      expect(anchorCalls()).toHaveLength(1);
      expect(restoreCalls()).toHaveLength(2);
      expect(JSON.stringify(restoreCalls()[1]!.payload.anchor)).toBe(JSON.stringify(CLAUDE_ANCHOR));
      expect(truncateEvents()).toHaveLength(1);
    } finally {
      await restarted.dispose();
    }
  });

  it("releases a relative reservation only when admission refused it before dispatch", async () => {
    const thread = seedThread({ status: "idle" });
    seedTranscript(1);
    supervisorHarness.handlers.set("createRevertAnchor", async () => {
      throw new Error("Provider does not support revert anchors.");
    });
    const input = revertInput("relative-refused");
    const writer = getAsyncDatabaseWrites()!;
    const execute = writer.executeOp.bind(writer);
    const spy = vi.spyOn(writer, "executeOp").mockImplementation(async (op, params) => {
      const result = await execute(op, params);
      if (
        op === "advance_checkpoint_revert" &&
        (params.event as { kind: string }).kind === "unsupported"
      ) {
        notePendingThreadActivity(thread.id, {
          agentKind: thread.agentKind,
          status: "working",
          attention: "working",
        });
      }
      return result;
    });
    try {
      await expect(host!.revertCheckpoint(input)).rejects.toMatchObject({
        reason: "THREAD_TURN_ACTIVE",
      });
      expect(providerCalls()).toHaveLength(0);
      expect(truncateEvents()).toHaveLength(0);
    } finally {
      spy.mockRestore();
      retirePendingThreadState(thread.id);
    }
    const resumed = await host!.revertCheckpoint(input);
    expect(resumed.providerPhase).toBe("completed");
    expect(providerCalls()).toHaveLength(1);
    expect(truncateEvents()).toHaveLength(1);
  });

  it("falls back to the legacy relative rollback when the provider declares no anchor support", async () => {
    seedThread({ status: "idle" });
    seedTranscript(2);
    supervisorHarness.handlers.set("createRevertAnchor", async () => {
      throw new Error("Kimi Code does not support revert anchors.");
    });
    const result = await host!.revertCheckpoint(revertInput("op-acp"));
    expect(result.outcome).toBe("completed");
    expect(result.providerPhase).toBe("completed");
    expect(result.numTurns).toBe(2);
    expect(anchorCalls()).toHaveLength(1);
    expect(restoreCalls()).toHaveLength(0);
    expect(providerCalls()).toHaveLength(1);
    expect(providerCalls()[0]!.payload).toMatchObject({ threadId: "thread-1", numTurns: 2 });
    expect(truncateEvents()).toHaveLength(1);
  });

  it("keeps legacy provider failure non-destructive: local_only continues files and truncate", async () => {
    seedThread({ status: "idle" });
    seedTranscript(1);
    supervisorHarness.handlers.set("createRevertAnchor", async () => {
      throw new Error("Kimi Code does not support revert anchors.");
    });
    supervisorHarness.handlers.set("rollbackThreadConversation", async () => {
      throw new Error("rollback capability missing for this provider");
    });
    const result = await host!.revertCheckpoint(revertInput("op-local-only"));
    expect(result.outcome).toBe("completed_local_only");
    expect(result.providerPhase).toBe("failed");
    expect(result.filesPhase).toBe("completed");
    expect(result.truncatePhase).toBe("completed");
    expect(truncateEvents()).toHaveLength(1);
  });

  it("never re-executes an ambiguous provider restore on retry", async () => {
    seedThread({ status: "idle" });
    seedTranscript(1);
    supervisorHarness.handlers.set("restoreToRevertAnchor", async () => {
      throw new Error('Supervisor request "restoreToRevertAnchor" timed out.');
    });
    const first = await host!.revertCheckpoint(revertInput("op-ambiguous"));
    expect(first.outcome).toBe("ambiguous");
    expect(first.providerPhase).toBe("ambiguous");
    expect(restoreCalls()).toHaveLength(1);

    const retry = await host!.revertCheckpoint(revertInput("op-ambiguous"));
    expect(retry.replayed).toBe(true);
    expect(retry.outcome).toBe("ambiguous");
    expect(restoreCalls()).toHaveLength(1);
  });

  it("aborts before truncate when the file restore fails, and resumes on retry without re-running the provider", async () => {
    seedThread({ status: "idle" });
    seedTranscript(1);
    let filesFail = true;
    supervisorHarness.handlers.set("restoreFileCheckpoint", async () => {
      if (filesFail) throw new Error("git restore failed");
      return undefined;
    });
    const first = await host!.revertCheckpoint(revertInput("op-files"));
    expect(first.outcome).toBe("failed");
    expect(first.filesPhase).toBe("failed");
    expect(first.truncatePhase).toBe("pending");
    expect(truncateEvents()).toHaveLength(0);

    filesFail = false;
    const retry = await host!.revertCheckpoint(revertInput("op-files"));
    expect(retry.outcome).toBe("completed");
    expect(retry.replayed).toBe(false);
    expect(retry.truncatePhase).toBe("completed");
    expect(restoreCalls()).toHaveLength(1);
    expect(truncateEvents()).toHaveLength(1);
  });

  it("resumes an interrupted operation on a restarted host: a completed provider phase is never repeated", async () => {
    seedThread({ status: "idle" });
    seedTranscript(1);
    let filesFail = true;
    supervisorHarness.handlers.set("restoreFileCheckpoint", async () => {
      if (filesFail) {
        // Recycle the database handle like a crash would, leaving the journal
        // row (with its frozen plan and provider receipt) on disk.
        await closeAsyncDatabaseWrites();
        closeDatabase();
        initDatabase(join(dir, "state.sqlite"));
        throw new Error("interrupted after provider phase");
      }
      return undefined;
    });
    await expect(host!.revertCheckpoint(revertInput("op-crash"))).rejects.toThrow(
      "Native host unavailable",
    );
    expect(
      getSqlite()
        .prepare(
          "SELECT provider_phase, files_phase, outcome FROM checkpoint_revert_operations WHERE operation_key = ?",
        )
        .get("op-crash"),
    ).toEqual({
      provider_phase: "completed",
      files_phase: "pending",
      outcome: "running",
    });
    filesFail = false;
    await host!.dispose();
    host = null;

    // A restarted host picks the operation back up from the journal.
    closeDatabase();
    const restarted = await makeHost((event) => events.push(event));
    try {
      const resumed = await restarted.revertCheckpoint(revertInput("op-crash"));
      expect(resumed.replayed).toBe(false);
      expect(resumed.outcome).toBe("completed");
      expect(resumed.truncatePhase).toBe("completed");
      expect(restoreCalls()).toHaveLength(1);
      expect(truncateEvents()).toHaveLength(1);
    } finally {
      await restarted.dispose();
    }
  });

  it("replays a settled operation without any new side effects", async () => {
    seedThread({ status: "idle" });
    seedTranscript(1);
    const first = await host!.revertCheckpoint(revertInput("op-settled"));
    expect(first.outcome).toBe("completed");
    const callsAfterFirst = supervisorHarness.calls.length;
    const eventsAfterFirst = events.length;

    const replay = await host!.revertCheckpoint(revertInput("op-settled"));
    expect(replay.replayed).toBe(true);
    expect(replay.outcome).toBe("completed");
    expect(supervisorHarness.calls.length).toBe(callsAfterFirst);
    expect(events.length).toBe(eventsAfterFirst);
  });

  it("replays a settled revert even after new turns arrived, preserving the new work", async () => {
    seedThread({ status: "idle" });
    seedTranscript(1);
    const first = await host!.revertCheckpoint(revertInput("op-restart-replay"));
    expect(first.outcome).toBe("completed");
    const callsAfterFirst = supervisorHarness.calls.length;

    await host!.dispose();
    host = null;
    closeDatabase();
    const restarted = await makeHost((event) => events.push(event));
    try {
      // A retry with an unchanged transcript serves the stored receipt: no
      // provider round-trip and no second truncation event.
      const replay = await restarted.revertCheckpoint(revertInput("op-restart-replay"));
      expect(replay.replayed).toBe(true);
      expect(replay.outcome).toBe("completed");
      expect(supervisorHarness.calls).toHaveLength(callsAfterFirst);
      expect(truncateEvents()).toHaveLength(1);

      // New turns appended past the checkpoint do NOT turn the same ID into a
      // new destructive revert. The retry replays the frozen original plan,
      // leaves the other client's work untouched, and performs no extra
      // provider/file/truncate work.
      dbApplyThreadRuntimeEvents(
        "thread-1",
        ["late-1", "late-2"].map((itemId) => ({
          type: "item.started" as const,
          threadId: "thread-1",
          itemId,
          itemType: "assistant_message" as const,
        })),
      );
      dbAppendThreadCompletedTurn("thread-1", {
        startedAt: "2026-01-01T00:01:00.000Z",
        endedAt: "2026-01-01T00:01:00.500Z",
        anchorItemId: "late-2",
      });

      const callsBeforeRetry = supervisorHarness.calls.length;
      const eventsBeforeRetry = events.length;
      const second = await restarted.revertCheckpoint(revertInput("op-restart-replay"));
      expect(second.replayed).toBe(true);
      expect(second.outcome).toBe("completed");
      expect(second.numTurns).toBe(first.numTurns);
      expect(supervisorHarness.calls).toHaveLength(callsBeforeRetry);
      expect(events.length).toBe(eventsBeforeRetry);
      expect(truncateEvents()).toHaveLength(1);
      const itemIds = (await dbGetThreadRuntimeItems("thread-1")).map((item) => item.id);
      expect(itemIds).toContain("late-1");
      expect(itemIds).toContain("late-2");

      // A deliberate NEW ID intentionally targets current work: exactly one
      // new provider restore with the new count, removing only the new turn.
      const deliberate = await restarted.revertCheckpoint(revertInput("op-restart-replay-new"));
      expect(deliberate.replayed).toBe(false);
      expect(deliberate.outcome).toBe("completed");
      expect(deliberate.numTurns).toBe(1);
      const afterIds = (await dbGetThreadRuntimeItems("thread-1")).map((item) => item.id);
      expect(afterIds).not.toContain("late-1");
      expect(afterIds).not.toContain("late-2");
      expect(truncateEvents()).toHaveLength(2);
    } finally {
      await restarted.dispose();
    }
  });

  it("conflicts on same-ID reuse with a different explicit project location and performs no side effects", async () => {
    seedThread({ status: "idle" });
    seedTranscript(1);
    const first = await host!.revertCheckpoint(revertInput("op-location"));
    expect(first.outcome).toBe("completed");
    const callsAfterFirst = supervisorHarness.calls.length;
    const eventsAfterFirst = events.length;

    await expect(
      host!.revertCheckpoint({
        threadId: "thread-1",
        checkpointItemId: "checkpoint",
        operationKey: "op-location",
        projectLocation: { kind: "posix", path: "/tmp/revert-project-moved" },
      }),
    ).rejects.toThrow(/different project location/);
    expect(supervisorHarness.calls).toHaveLength(callsAfterFirst);
    expect(events.length).toBe(eventsAfterFirst);
    expect(truncateEvents()).toHaveLength(1);
  });

  it("replays a settled base key verbatim when legacy '#N' supersession rows exist", async () => {
    seedThread({ status: "idle" });
    seedTranscript(1);
    const first = await host!.revertCheckpoint(revertInput("legacy-base"));
    expect(first.outcome).toBe("completed");

    // Simulate a pre-upgrade DB that already holds a retired `#N` supersession
    // row for the same base key (created by the removed heuristic).
    const sqlite = (await import("@/host/db/connection")).getSqlite();
    const now = Date.now();
    sqlite
      .prepare(
        `INSERT INTO checkpoint_revert_operations
           (operation_key, thread_id, checkpoint_item_id, num_turns,
            project_location_json, config_json, provider_phase, files_phase,
            truncate_phase, removed_anchors_json, outcome, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'completed', 'completed', 'completed', NULL, 'completed', ?, ?)`,
      )
      .run("legacy-base#2", "thread-1", "checkpoint", 99, null, null, now, now);

    dbApplyThreadRuntimeEvents(
      "thread-1",
      ["late-1", "late-2"].map((itemId) => ({
        type: "item.started" as const,
        threadId: "thread-1",
        itemId,
        itemType: "assistant_message" as const,
      })),
    );
    dbAppendThreadCompletedTurn("thread-1", {
      startedAt: "2026-01-01T00:02:00.000Z",
      endedAt: "2026-01-01T00:02:00.500Z",
      anchorItemId: "late-2",
    });

    const callsBefore = supervisorHarness.calls.length;
    const replay = await host!.revertCheckpoint(revertInput("legacy-base"));
    expect(replay.replayed).toBe(true);
    expect(replay.outcome).toBe("completed");
    // The base frozen plan replays — never the `#N` row's inflated count, and
    // no new `#N` row is created.
    expect(replay.numTurns).toBe(first.numTurns);
    expect(supervisorHarness.calls).toHaveLength(callsBefore);
    const itemIds = (await dbGetThreadRuntimeItems("thread-1")).map((item) => item.id);
    expect(itemIds).toContain("late-1");
    expect(itemIds).toContain("late-2");
    const keys = sqlite
      .prepare(`SELECT operation_key AS k FROM checkpoint_revert_operations`)
      .all() as Array<{ k: string }>;
    expect(keys.map((r) => r.k)).not.toContain("legacy-base#3");
  });

  it("rejects reusing an operation key for a different checkpoint", async () => {
    seedThread({ status: "idle" });
    seedTranscript(1);
    await host!.revertCheckpoint(revertInput("op-key"));
    const callsAfterFirst = supervisorHarness.calls.length;
    const eventsAfterFirst = events.length;
    await expect(
      host!.revertCheckpoint({
        threadId: "thread-1",
        checkpointItemId: "root",
        operationKey: "op-key",
        projectLocation: location,
      }),
    ).rejects.toThrow(/already used/);
    expect(supervisorHarness.calls).toHaveLength(callsAfterFirst);
    expect(events.length).toBe(eventsAfterFirst);
  });

  it("serializes two concurrent reverts of the same thread: the second converges without a second provider restore", async () => {
    seedThread({ status: "idle" });
    seedTranscript(1);
    let releaseFirst: (() => void) | undefined;
    supervisorHarness.handlers.set("restoreToRevertAnchor", async () => {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    });
    const first = host!.revertCheckpoint(revertInput("op-first"));
    const second = host!.revertCheckpoint(revertInput("op-second"));
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf("function"));
    expect(restoreCalls()).toHaveLength(1);
    releaseFirst?.();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.outcome).toBe("completed");
    // The checkpoint item survives the first truncate, so the second operation
    // legitimately converges: the recount finds zero turns after it, and the
    // phases skip or no-op. The destructive restore ran exactly once.
    expect(secondResult.numTurns).toBe(0);
    expect(secondResult.truncatePhase).toBe("noop");
    expect(secondResult.replayed).toBe(false);
    expect(restoreCalls()).toHaveLength(1);
    expect(truncateEvents()).toHaveLength(1);
  });

  it("reports a noop when the checkpoint item no longer exists, without side effects", async () => {
    seedThread({ status: "idle" });
    const result: RevertCheckpointResult = await host!.revertCheckpoint(revertInput("op-noop"));
    expect(result.outcome).toBe("noop");
    expect(supervisorHarness.calls).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it("refuses a launching thread and leaves its status untouched", async () => {
    seedThread({ status: "launching" });
    await expect(host!.revertCheckpoint(revertInput("op-launching"))).rejects.toBeInstanceOf(
      RevertCheckpointRefusedError,
    );
    expect(dbGetThread("thread-1")?.status).toBe("launching");
    expect(supervisorHarness.calls).toHaveLength(0);
  });
});
