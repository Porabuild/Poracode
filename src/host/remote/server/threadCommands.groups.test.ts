import { beforeEach, describe, expect, it, vi } from "vitest";
import { type Thread, EXPERIMENT_STORE_KEY } from "@/shared/contracts";
import { groupThread, persistedGroupExperiment } from "@/shared/test/threadGroups";
import { dbGetThreads } from "@/host/db/projectsThreads.testFixtures";
import { dbSetState } from "../../db/appState.testFixtures";
import { dbUpsertThread } from "../../db/threadWrites.testFixtures";
import { dbUpsertProject } from "../../db/projectWrites.testFixtures";
import { openNativeTestDatabase } from "@/host/db/nativeWriter.testFixtures";
import { nativeBindingEnv } from "@/host/db/runtimeItems.testFixtures";
import { getSqlite } from "@/host/db/connection";
import { onProjectThreadDataChanged } from "@/host/db/projectThreadChanges";
import { assertRemoteThreadCommandExperimentSafe } from "../experimentOwnership";
import type { RemoteServerContext } from "./context";
import { applyRemoteThreadCommand } from "./threadCommands";

let unsubscribe: (() => void) | undefined;
function setup(threads: Thread[]) {
  threads.forEach((thread, index) => dbUpsertThread(thread, index + 0.5));
  const changed = vi.fn<() => void>();
  unsubscribe = onProjectThreadDataChanged(changed);
  const emit = vi.fn<() => boolean>(() => true);
  const ctx = {
    options: { dispatchThreadCommand: emit },
    publishThreadsChanged: vi.fn<(threadIds: string[]) => void>(),
  } as unknown as RemoteServerContext;
  return { ctx, emit, changed };
}

beforeEach(async () => {
  const prior = process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
  const cleanup = await openNativeTestDatabase();
  dbUpsertProject(
    {
      id: "project-1",
      name: "QA",
      location: { kind: "posix", path: "/tmp/qa" },
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    0,
  );
  return async () => {
    unsubscribe?.();
    await cleanup();
    if (prior === undefined) delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
    else process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = prior;
  };
});

describe("remote group commands", () => {
  it.each([undefined, "other-group"])(
    "rejects removing or reassigning persisted experiment members: %s",
    async (groupId) => {
      dbSetState(EXPERIMENT_STORE_KEY, persistedGroupExperiment());
      const threads = [groupThread("a", "experiment-1"), groupThread("b", "experiment-1")];

      const { ctx, emit, changed } = setup(threads);
      const before = dbGetThreads();
      for (const threadId of ["a", "b"]) {
        const command = { kind: "set-group" as const, threadId, ...(groupId ? { groupId } : {}) };
        await expect(assertRemoteThreadCommandExperimentSafe(command)).rejects.toThrow(
          /Experiment candidates/,
        );
        await expect(applyRemoteThreadCommand(ctx, command)).rejects.toThrow(
          /Experiment candidates/,
        );
      }
      expect(changed).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
      expect(ctx.publishThreadsChanged).not.toHaveBeenCalled();
      expect(dbGetThreads()).toEqual(before);
    },
  );
  it("rejects admission to a persisted experiment", async () => {
    dbSetState(EXPERIMENT_STORE_KEY, persistedGroupExperiment());
    const { ctx, emit, changed } = setup([groupThread("ordinary")]);
    const command = { kind: "set-group" as const, threadId: "ordinary", groupId: "experiment-1" };
    await expect(assertRemoteThreadCommandExperimentSafe(command)).rejects.toThrow(
      /Experiment candidates/,
    );
    await expect(applyRemoteThreadCommand(ctx, command)).rejects.toThrow(/Experiment candidates/);
    expect(changed).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });
  it("fails closed on unreadable ownership", async () => {
    dbSetState(EXPERIMENT_STORE_KEY, "invalid JSON");
    const { ctx, changed } = setup([groupThread("a")]);
    await expect(
      applyRemoteThreadCommand(ctx, { kind: "set-group", threadId: "a" }),
    ).rejects.toThrow(/ownership could not be verified/);
    expect(changed).not.toHaveBeenCalled();
  });
  it.each([2, 3])(
    "ungroups one of %s members preserving pair dissolution and sort order",
    async (size) => {
      const threads = Array.from({ length: size }, (_, index) => groupThread(String(index)));
      const { ctx } = setup(threads);
      await expect(
        applyRemoteThreadCommand(ctx, { kind: "set-group", threadId: "0" }),
      ).resolves.toBe(false);
      expect(dbGetThreads().map((thread) => thread.groupId)).toEqual(
        size === 2 ? [undefined, undefined] : [undefined, "group-1", "group-1"],
      );
      expect(
        getSqlite().prepare("SELECT id,sort_order FROM threads ORDER BY sort_order").all(),
      ).toEqual(threads.map((row, i) => ({ id: row.id, sort_order: i + 0.5 })));
    },
  );
  it("dissolves a whole ordinary group via individual commands", async () => {
    const threads = [groupThread("a"), groupThread("b"), groupThread("c")];
    const { ctx } = setup(threads);
    for (const threadId of ["a", "b", "c"])
      await applyRemoteThreadCommand(ctx, { kind: "set-group", threadId });
    expect(
      dbGetThreads().every(
        (thread) => thread.groupId === undefined && thread.groupName === undefined,
      ),
    ).toBe(true);
  });
  it("reassigns an ordinary group", async () => {
    const threads = [groupThread("a")];
    const { ctx } = setup(threads);
    await applyRemoteThreadCommand(ctx, {
      kind: "set-group",
      threadId: "a",
      groupId: "new",
      groupName: "New group",
    });
    expect(dbGetThreads()[0]).toMatchObject({ groupId: "new", groupName: "New group" });
  });
});
