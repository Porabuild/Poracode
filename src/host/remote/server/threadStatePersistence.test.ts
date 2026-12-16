import { dbMarkLiveThreadsInactive } from "@/host/db/liveThreads.testFixtures";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "@/shared/contracts";
import { closeDatabase, initDatabase } from "@/host/db/connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "@/host/db/migratedDatabase.testFixtures";
import { dbGetThread } from "@/host/db/projectsThreads.testFixtures";
import { dbUpsertThread } from "@/host/db/threadWrites.testFixtures";
import { dbUpsertProject } from "@/host/db/projectWrites.testFixtures";
import { dbApplyThreadRuntimeEvents, dbReplaceThreadRuntimeItems } from "@/host/db/runtimeItems";
import { dbGetThreadCompletedTurns } from "@/host/db/runtimeReferenceReads.testFixtures";
import { nativeBindingEnv, sqliteAvailable } from "@/host/db/runtimeItems.testFixtures";
import { persistThreadStateEvent } from "./threadStatePersistence.testFixtures";

const reference = { providerSessionId: "native-session", discoveredAt: "2026-10-07T10:00:00Z" };
const thread: Thread = {
  id: "thread-1",
  projectId: "project-1",
  title: "Fixture",
  agentKind: "fixture",
  config: { model: "model" },
  status: "idle",
  attention: "none",
  canResumeWithConfig: true,
  sessionRef: reference,
  presentationMode: "gui",
  archived: false,
  done: false,
  starred: false,
  createdAt: "2026-10-07T10:00:00Z",
  updatedAt: "2026-10-07T10:00:00Z",
};

describe.skipIf(!sqliteAvailable)("durable thread execution scope", () => {
  let directory: string | undefined;
  let template: ClosedDatabaseTemplate;
  let previousBinding: string | undefined;

  beforeAll(() => {
    template = createClosedDatabaseTemplate(nativeBindingEnv);
    return () => template.cleanup();
  });

  beforeEach(() => {
    previousBinding = process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
    directory = undefined;
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    directory = mkdtempSync(join(tmpdir(), "poracode-reference-upgrade-"));
    initDatabase(template.copyInto(directory));
    dbUpsertProject(
      {
        id: "project-1",
        name: "Fixture",
        location: { kind: "posix", path: "/fixture" },
        createdAt: thread.createdAt,
      },
      0,
    );
    dbUpsertThread(thread, 0);
  });
  afterEach(() => {
    vi.useRealTimers();
    try {
      closeDatabase();
    } finally {
      try {
        if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
      } finally {
        if (previousBinding === undefined)
          delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
        else process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = previousBinding;
      }
    }
  });

  it("retains the specific failure across refresh and restart, then clears it on retry", () => {
    const failure = {
      type: "thread-state" as const,
      threadId: thread.id,
      agentKind: thread.agentKind,
      status: "error" as const,
      attention: "error" as const,
      canResumeWithConfig: true,
    };
    const message = "Your weekly usage quota has been exhausted.";
    persistThreadStateEvent({ ...failure, errorMessage: message });
    expect(dbGetThread(thread.id)?.errorMessage).toBe(message);
    // Later state broadcasts need not repeat the explanation.
    persistThreadStateEvent(failure);
    closeDatabase();
    initDatabase(join(directory!, "state.sqlite"));
    expect(dbGetThread(thread.id)?.errorMessage).toBe(message);

    persistThreadStateEvent({ ...failure, agentKind: "departed", errorMessage: "Other account" });
    expect(dbGetThread(thread.id)?.errorMessage).toBe(message);
    persistThreadStateEvent({ ...failure, status: "working", attention: "working" });
    expect(dbGetThread(thread.id)).not.toHaveProperty("errorMessage");
    persistThreadStateEvent(failure);
    expect(dbGetThread(thread.id)).not.toHaveProperty("errorMessage");
  });

  it("persists a fast reply's fork boundary", async () => {
    await dbReplaceThreadRuntimeItems(thread.id, [
      {
        id: "reply",
        type: "assistant_message",
        state: "completed",
        streams: { assistant_text: "Done" },
      },
    ]);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-07T10:00:00Z"));
    persistThreadStateEvent({
      type: "thread-state",
      threadId: thread.id,
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
    });
    vi.setSystemTime(new Date("2026-10-07T10:00:00.400Z"));
    persistThreadStateEvent({
      type: "thread-state",
      threadId: thread.id,
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
    });
    expect(dbGetThreadCompletedTurns(thread.id)).toEqual([
      {
        startedAt: "2026-10-07T10:00:00.000Z",
        endedAt: "2026-10-07T10:00:00.400Z",
        anchorItemId: "reply",
      },
    ]);
  });

  it("anchors successive completed turns after their buffered replies commit", () => {
    vi.useFakeTimers();
    for (const index of [1, 2]) {
      vi.setSystemTime(new Date(`2026-10-07T10:0${index}:00Z`));
      persistThreadStateEvent({
        type: "thread-state",
        threadId: thread.id,
        status: "working",
        attention: "working",
        canResumeWithConfig: true,
      });
      dbApplyThreadRuntimeEvents(thread.id, [
        {
          type: "item.started",
          threadId: thread.id,
          itemId: `reply-${index}`,
          itemType: "assistant_message",
        },
        {
          type: "content.delta",
          threadId: thread.id,
          itemId: `reply-${index}`,
          stream: "assistant_text",
          delta: `Reply ${index}`,
        },
        { type: "item.completed", threadId: thread.id, itemId: `reply-${index}` },
      ]);
      vi.setSystemTime(new Date(`2026-10-07T10:0${index}:00.400Z`));
      persistThreadStateEvent({
        type: "thread-state",
        threadId: thread.id,
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
      });
    }
    expect(dbGetThreadCompletedTurns(thread.id).map((turn) => turn.anchorItemId)).toEqual([
      "reply-1",
      "reply-2",
    ]);
  });

  it("adds opaque metadata to an existing session and preserves it after reopening SQLite", () => {
    const bound = { ...reference, executionIdentity: "opaque-account-scope" };
    persistThreadStateEvent({
      type: "thread-state",
      threadId: thread.id,
      agentKind: thread.agentKind,
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      sessionRef: bound,
    });
    expect(dbGetThread(thread.id)?.sessionRef).toEqual(bound);
    closeDatabase();
    initDatabase(join(directory!, "state.sqlite"));
    expect(dbGetThread(thread.id)?.sessionRef).toEqual(bound);
  });

  it("rejects metadata from the provider generation the thread already left", () => {
    persistThreadStateEvent({
      type: "thread-state",
      threadId: thread.id,
      agentKind: "retired-fixture",
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      sessionRef: { ...reference, executionIdentity: "foreign-scope" },
    });
    expect(dbGetThread(thread.id)?.sessionRef).toEqual(reference);
  });

  it("remembers a cut-off turn until the next turn starts", () => {
    const settle = (interruptedTurn?: "error" | null) =>
      persistThreadStateEvent({
        type: "thread-state",
        threadId: thread.id,
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        ...(interruptedTurn !== undefined ? { interruptedTurn } : {}),
      });
    settle("error");
    expect(dbGetThread(thread.id)?.interruptedTurn).toBe("error");
    // An older emitter that never states the marker leaves it alone.
    settle();
    expect(dbGetThread(thread.id)?.interruptedTurn).toBe("error");
    // A session spawned straight into a turn never cleared it itself.
    persistThreadStateEvent({
      type: "thread-state",
      threadId: thread.id,
      status: "working",
      attention: "working",
      canResumeWithConfig: true,
    });
    expect(dbGetThread(thread.id)).not.toHaveProperty("interruptedTurn");
  });

  it("clears a cut-off turn when Stop says so", () => {
    persistThreadStateEvent({
      type: "thread-state",
      threadId: thread.id,
      status: "error",
      attention: "error",
      canResumeWithConfig: true,
      interruptedTurn: "error",
    });
    persistThreadStateEvent({
      type: "thread-state",
      threadId: thread.id,
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      interruptedTurn: null,
    });
    expect(dbGetThread(thread.id)).not.toHaveProperty("interruptedTurn");
  });

  it("keeps an explicit Stop durable while a turn is still active", () => {
    const activeState = {
      type: "thread-state" as const,
      status: "working" as const,
      attention: "working" as const,
      canResumeWithConfig: true,
    };
    const otherThread = { ...thread, id: "thread-unstopped" };
    dbUpsertThread(otherThread, 1);
    persistThreadStateEvent({ ...activeState, threadId: thread.id });
    persistThreadStateEvent({ ...activeState, threadId: otherThread.id });
    persistThreadStateEvent({
      ...activeState,
      threadId: thread.id,
      interruptedTurn: null,
      turnStopRequested: true,
    });
    closeDatabase();
    initDatabase(join(directory!, "state.sqlite"));
    expect(dbGetThread(thread.id)?.status).toBe("working");
    dbMarkLiveThreadsInactive();
    expect(dbGetThread(thread.id)).toMatchObject({ status: "inactive" });
    expect(dbGetThread(thread.id)).not.toHaveProperty("interruptedTurn");
    expect(dbGetThread(otherThread.id)).toMatchObject({
      status: "inactive",
      interruptedTurn: "restart",
    });
  });
});
