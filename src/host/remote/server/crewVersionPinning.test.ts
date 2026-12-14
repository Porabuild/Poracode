import { applyIdleExperiment } from "@/host/db/experimentIntents.testFixtures";
import { startNativeTestWriter } from "@/host/db/nativeWriter.testFixtures";
import { closeAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  Experiment,
  ExperimentCandidateThreadCreation,
  RemoteThreadCommand,
  Thread,
} from "@/shared/contracts";
import { LEGACY_CREW_BINDING_VERSION, type CrewRole, type ThreadCrewBinding } from "@/shared/crew";
import { initDatabase } from "@/host/db/connection";
import { closeDatabase } from "@/host/db";
import { dbGetProject, dbGetThread } from "@/host/db/projectsThreads.testFixtures";
import { dbSetProjectLastDraftConfig } from "@/host/db/catalogIntents";
import { dbUpsertThread } from "@/host/db/threadWrites.testFixtures";
import { dbUpdateProject, dbUpsertProject } from "@/host/db/projectWrites.testFixtures";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "@/host/db/migratedDatabase.testFixtures";
import { nativeBindingEnv, sqliteAvailable } from "@/host/db/runtimeItems.testFixtures";
import { createRemoteThread } from "./threadCreation";

/**
 * The host is the authoritative write boundary for thread configs. A remote
 * client can stamp any valid crew version, so every write stores the lowest
 * version a reader of that crew needs (swarm limits need 3) and a v15 reader
 * keeps a swarm inert instead of rejecting it.
 */

const SELECTION = { agentKind: "claude", model: "sonnet" } as const;

function crewOf(version: ThreadCrewBinding["version"], roleCount: number): ThreadCrewBinding {
  const roles: CrewRole[] = Array.from({ length: roleCount }, (_, index) => ({
    id: `role-${index}`,
    label: `Role ${index}`,
    selection: SELECTION,
  }));
  return { version, policy: "crew-only", roles };
}

function createCommand(
  threadId: string,
  crew: ThreadCrewBinding,
): Extract<RemoteThreadCommand, { kind: "create" }> {
  return {
    kind: "create",
    threadId,
    projectId: "project-1",
    title: threadId,
    agentKind: "claude",
    config: { model: "sonnet", crew },
  };
}

function threadWith(id: string, crew: ThreadCrewBinding): Thread {
  return {
    id,
    projectId: "project-1",
    title: id,
    agentKind: "claude",
    config: { model: "sonnet", crew },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    presentationMode: "gui",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

const storedCrewVersion = (threadId: string) => dbGetThread(threadId)?.config.crew;

describe.skipIf(!sqliteAvailable)("host crew version pinning (real sqlite)", () => {
  let dir: string;
  let template: ClosedDatabaseTemplate | undefined;

  afterAll(() => template?.cleanup());

  beforeEach(() => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    dir = mkdtempSync(join(tmpdir(), "poracode-crew-pinning-"));
    template ??= createClosedDatabaseTemplate(nativeBindingEnv);
    initDatabase(template.copyInto(dir), { schemaMode: "validate" });
    dbUpsertProject(
      {
        id: "project-1",
        name: "Project",
        location: { kind: "posix", path: "/tmp/project" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      0,
    );
  });

  afterEach(async () => {
    await closeAsyncDatabaseWrites();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  describe("remote thread creation", () => {
    it("persists a 7-role crew sent as version 1 at version 3", async () => {
      await startNativeTestWriter(join(dir, "state.sqlite"));
      await createRemoteThread(createCommand("swarm", crewOf(LEGACY_CREW_BINDING_VERSION, 7)));
      expect(storedCrewVersion("swarm")).toMatchObject({ version: 3 });
      expect(storedCrewVersion("swarm")?.roles).toHaveLength(7);
    });

    it("keeps a 2-role version 1 crew at version 1", async () => {
      await startNativeTestWriter(join(dir, "state.sqlite"));
      await createRemoteThread(createCommand("small", crewOf(LEGACY_CREW_BINDING_VERSION, 2)));
      expect(storedCrewVersion("small")).toMatchObject({ version: 1 });
    });

    it("stores no crew when none was sent", async () => {
      await startNativeTestWriter(join(dir, "state.sqlite"));
      await createRemoteThread({
        ...createCommand("plain", crewOf(1, 1)),
        config: { model: "sonnet" },
      });
      expect(dbGetThread("plain")?.config).toEqual({ model: "sonnet" });
    });
  });

  describe("other thread config writes", () => {
    it("pins a relaunch or config update written over an existing thread", () => {
      dbUpsertThread(threadWith("t1", crewOf(1, 2)), 0);
      expect(storedCrewVersion("t1")).toMatchObject({ version: 1 });
      dbUpsertThread(threadWith("t1", crewOf(1, 7)), 0);
      expect(storedCrewVersion("t1")).toMatchObject({ version: 3 });
    });

    it("lowers a version 3 crew trimmed back under the old limits", () => {
      dbUpsertThread(threadWith("t2", crewOf(3, 2)), 0);
      expect(storedCrewVersion("t2")).toMatchObject({ version: 1 });
    });
  });

  describe("project draft config", () => {
    const project = (crew: ThreadCrewBinding) => ({
      id: "project-1",
      name: "Project",
      location: { kind: "posix" as const, path: "/tmp/project" },
      createdAt: "2026-01-01T00:00:00.000Z",
      lastDraftConfig: { agentKind: "claude" as const, model: "sonnet", crew },
    });

    it("pins lastDraftConfig.crew on a project update", () => {
      dbUpdateProject(project(crewOf(1, 7)));
      expect(dbGetProject("project-1")?.lastDraftConfig?.crew).toMatchObject({ version: 3 });
      dbUpdateProject(project(crewOf(1, 2)));
      expect(dbGetProject("project-1")?.lastDraftConfig?.crew).toMatchObject({ version: 1 });
    });

    it("pins lastDraftConfig.crew on the narrow draft write", async () => {
      await startNativeTestWriter(join(dir, "state.sqlite"));
      expect(
        await dbSetProjectLastDraftConfig("project-1", {
          agentKind: "claude",
          model: "sonnet",
          crew: crewOf(1, 7),
        }),
      ).toBe(true);
      expect(dbGetProject("project-1")?.lastDraftConfig?.crew).toMatchObject({ version: 3 });
    });
  });

  describe("experiment candidates", () => {
    const candidate = (threadId: string) => ({
      threadId,
      agentKind: "claude" as const,
      worktreeBranch: `poracode/experiment-${threadId}`,
      worktreeOwnerToken: "tok",
      worktreeState: "pending" as const,
    });
    const record = (threadIds: string[]): Experiment => ({
      id: "E1",
      projectId: "project-1",
      title: "Experiment",
      prompt: "compare",
      baseBranch: "main",
      baseCommit: "a".repeat(40),
      status: "running",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      candidates: threadIds.map(candidate),
    });
    const spec = (
      threadId: string,
      crew: ThreadCrewBinding,
    ): ExperimentCandidateThreadCreation => ({
      threadId,
      projectId: "project-1",
      title: `Candidate ${threadId}`,
      agentKind: "claude",
      config: { model: "sonnet", crew },
      worktreeBranch: `poracode/experiment-${threadId}`,
    });

    it("pins the crew on candidate threads and replays the same creation idempotently", async () => {
      await startNativeTestWriter(join(dir, "state.sqlite"));
      const experiment = record(["big", "small"]);
      const intent = {
        kind: "create" as const,
        experimentId: experiment.id,
        record: experiment,
        threads: [spec("big", crewOf(1, 7)), spec("small", crewOf(1, 2))],
      };
      expect(await applyIdleExperiment(intent)).toMatchObject({ status: "applied" });
      expect(storedCrewVersion("big")).toMatchObject({ version: 3 });
      expect(storedCrewVersion("small")).toMatchObject({ version: 1 });
      // The projection check compares the stored row with the pinned spec, so a
      // replay of the same client command is recognised, not refused as a conflict.
      expect(await applyIdleExperiment(intent)).toMatchObject({
        status: "applied",
        stage: "unchanged",
      });
    });
  });
});
