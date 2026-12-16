import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Database from "@/shared/sqliteCompat";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveBetterSqliteNativeBindingOptions } from "@/host/db/nativeBinding";
import { nativeBindingEnv } from "@/host/db/runtimeItems.testFixtures";
import {
  ExecutionCustodyJournal,
  retirementOperationId,
} from "./ExecutionCustodyJournal.testFixtures";
import { createSchema as createV1Schema } from "./schema.v1.fixture";

const launchId = "1f4b588e-0000-4000-8000-000000000003";
const otherId = "1f4b588e-0000-4000-8000-000000000004";
const launch = { threadId: "thread-a", command: "fixture", env: { TOKEN: "fixture-secret" } };
const ownerGeneration = "1f4b588e-0000-4000-8000-000000000001";
const writerGeneration = "1f4b588e-0000-4000-8000-000000000002";
const replacementExecutorId = "1f4b588e-0000-4000-8000-000000000006";
const executorStoreId = "1f4b588e-0000-4000-8000-000000000010";
const bootId = "1f4b588e-0000-4000-8000-000000000007";

describe("execution custody across real process crashes", () => {
  let bundleDir: string;
  let fixture: string;
  let dir: string;
  let path: string;
  let effects: string;
  let marker: string;
  let child: ChildProcess | undefined;

  beforeAll(async () => {
    mkdirSync(resolve("tmp"), { recursive: true });
    bundleDir = mkdtempSync(resolve("tmp/execution-custody-fixture-"));
    fixture = join(bundleDir, "fixture.mjs");
    try {
      await build({
        entryPoints: [
          resolve("src/backend/executionCustody/ExecutionCustodyJournal.crashFixture.ts"),
        ],
        outfile: fixture,
        bundle: true,
        platform: "node",
        format: "esm",
        packages: "external",
        alias: { "@": resolve("src") },
      });
    } catch (error) {
      rmSync(bundleDir, { recursive: true, force: true });
      throw error;
    }
  });

  afterAll(() => rmSync(bundleDir, { recursive: true, force: true }));

  beforeEach(() => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    dir = mkdtempSync(resolve("tmp/execution-custody-process-"));
    path = join(dir, "execution-custody.sqlite");
    effects = join(dir, "effects.log");
    marker = join(dir, "marker");
  });

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const completion = once(child, "exit");
      child.kill("SIGKILL");
      await completion;
    }
    child = undefined;
    rmSync(dir, { recursive: true, force: true });
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  });

  function effectLines(): string[] {
    return existsSync(effects) ? readFileSync(effects, "utf8").split("\n").filter(Boolean) : [];
  }

  async function crashAt(point: string): Promise<void> {
    child = spawn(process.execPath, [fixture, path, effects, marker, point], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (part) => {
      stderr += String(part);
    });
    const completion = once(child, "exit");
    const deadline = Date.now() + 20_000;
    while (!existsSync(marker)) {
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(`Fixture exited before ${point}: ${stderr}`);
      if (Date.now() > deadline) throw new Error(`Fixture timed out at ${point}: ${stderr}`);
      await delay(20);
    }
    expect(readFileSync(marker, "utf8")).toBe(point);
    child.kill("SIGKILL");
    await completion;
    child = undefined;
  }

  it.each([
    { point: "before-claim-commit", state: undefined, effects: [] },
    { point: "after-claim-commit", state: "rejected", effects: [] },
  ])(
    "retries the uncommitted or prepared launch at $point",
    async ({ point, state, effects: expected }) => {
      await crashAt(point);
      expect(effectLines()).toEqual(expected);
      const journal = ExecutionCustodyJournal.open({ path, ownerGeneration, writerGeneration });
      try {
        expect(journal.authority.rootEpoch).toBe(2);
        expect(journal.getOperation(launchId)?.state).toBe(state);
        const retryId = state === "rejected" ? otherId : launchId;
        const entry = journal.prepareControlledLaunch({ operationId: retryId, launch });
        expect(entry.canDispatch).toBe(true);
        journal.markLaunchDispatching(retryId);
        appendFileSync(effects, "launch\n");
        journal.completeLaunch(retryId);
        expect(effectLines()).toEqual(["launch"]);
      } finally {
        journal.close();
      }
    },
  );

  it.each([
    { point: "after-launch-effect", state: "dispatching" },
    { point: "after-launch-ack", state: "acknowledged" },
  ])("blocks duplicate launch after $point", async ({ point, state }) => {
    await crashAt(point);
    expect(effectLines()).toEqual(["launch"]);
    const journal = ExecutionCustodyJournal.open({ path, ownerGeneration, writerGeneration });
    try {
      expect(journal.authority.rootEpoch).toBe(2);
      expect(journal.getOperation(launchId)?.state).toBe(state);
      expect(journal.prepareControlledLaunch({ operationId: launchId, launch }).canDispatch).toBe(
        false,
      );
      expect(() => journal.markLaunchDispatching(launchId)).toThrow(/again/u);
      expect(() => journal.prepareControlledLaunch({ operationId: otherId, launch })).toThrow(
        /claimed/u,
      );
      expect(effectLines()).toEqual(["launch"]);
    } finally {
      journal.close();
    }
  });

  it.each([
    { point: "during-retirement", effects: ["launch"] },
    { point: "after-retirement-effect", effects: ["launch", "retire"] },
  ])("blocks duplicate retirement at $point until proof", async ({ point, effects: expected }) => {
    await crashAt(point);
    expect(effectLines()).toEqual(expected);
    const journal = ExecutionCustodyJournal.open({ path, ownerGeneration, writerGeneration });
    try {
      const retire = journal.prepareRetirement(launchId);
      expect(retire).toMatchObject({
        operation: { operationId: retirementOperationId(launchId), state: "dispatching" },
        claim: { state: "retiring", desiredState: "retire" },
        canDispatch: false,
      });
      expect(() => journal.markRetirementDispatching(launchId)).toThrow(/again/u);
      expect(() => journal.prepareControlledLaunch({ operationId: otherId, launch })).toThrow(
        /claimed/u,
      );
      expect(effectLines()).toEqual(expected);
      expect(journal.markRetirementAmbiguous(launchId).claim.state).toBe("reconciling");
      expect(journal.getScopeClaim(launch.threadId)).toBeDefined();
    } finally {
      journal.close();
    }
  });

  it("accepts inventory below a possibly-unreceived crashed dispatch without opening admission", async () => {
    await crashAt("r2-before-effect");
    expect(effectLines()).toEqual([]);
    const journal = ExecutionCustodyJournal.open({ path, ownerGeneration, writerGeneration });
    try {
      expect(journal.getOperation(launchId)?.operationSeq).toBe(1);
      journal.recordExecutorInstance({
        rootId: journal.authority.rootId,
        executorInstanceId: replacementExecutorId,
        executorStoreId,
        highestAcceptedEpoch: 1,
        highestAdmittedOperationSeq: 0,
        pid: 1234,
        bootId,
      });
      expect(
        journal.reconcileInventory({
          ...journal.authority,
          executorInstanceId: replacementExecutorId,
          executorStoreId,
          highestAcceptedEpoch: 1,
          highestAdmittedOperationSeq: 0,
          items: [],
        }),
      ).toEqual({ noEffect: [], retired: [], unresolved: [launchId], unclaimed: [] });
      expect(() =>
        journal.confirmExecutorEpochOpened({
          ...journal.authority,
          executorInstanceId: replacementExecutorId,
        }),
      ).toThrow(/witness/u);
      expect(() => journal.prepareControlledLaunch({ operationId: otherId, launch })).toThrow(
        /claimed/u,
      );
      journal.prepareControlledLaunch({
        operationId: otherId,
        launch: { ...launch, threadId: "thread-b" },
      });
      expect(() => journal.markLaunchDispatching(otherId, replacementExecutorId)).toThrow(
        /accepted/u,
      );
      expect(journal.getOperation(otherId)?.operationSeq).toBeNull();
      expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
      expect(effectLines()).toEqual([]);
    } finally {
      journal.close();
    }
  });

  it("recovers an interrupted real-process v1 migration without losing the claim", async () => {
    const rootId = "1f4b588e-0000-4000-8000-000000000008";
    const authorityId = "1f4b588e-0000-4000-8000-000000000009";
    const db = new Database(path, resolveBetterSqliteNativeBindingOptions());
    createV1Schema(db);
    db.prepare("INSERT INTO execution_authority VALUES (1, ?, 1, ?, ?, ?, 1, 1)").run(
      rootId,
      authorityId,
      ownerGeneration,
      writerGeneration,
    );
    db.prepare("INSERT INTO execution_epochs VALUES (1, ?, ?, ?, ?, 1)").run(
      rootId,
      authorityId,
      ownerGeneration,
      writerGeneration,
    );
    const digest = "a".repeat(64);
    db.prepare(`INSERT INTO execution_claims (execution_generation_id, root_id, scope_kind, scope_key,
      launch_digest, launch_schema_version, state, desired_state, created_at, updated_at)
      VALUES (?, ?, 'controlled-windows-terminal', ?, ?, 1, 'dispatching', 'run', 1, 1)`).run(
      launchId,
      rootId,
      launch.threadId,
      digest,
    );
    db.prepare(`INSERT INTO execution_operations (operation_id, execution_generation_id, scope_kind, scope_key,
      kind, request_digest, state, created_at, updated_at)
      VALUES (?, ?, 'controlled-windows-terminal', ?, 'launch', ?, 'dispatching', 1, 1)`).run(
      launchId,
      launchId,
      launch.threadId,
      digest,
    );
    db.close();
    await crashAt("before-takeover-commit");
    const old = new Database(path, resolveBetterSqliteNativeBindingOptions());
    expect(old.pragma("user_version", { simple: true })).toBe(1);
    expect(old.prepare("SELECT state FROM execution_claims").pluck().get()).toBe("dispatching");
    old.close();
    const journal = ExecutionCustodyJournal.open({ path, ownerGeneration, writerGeneration });
    try {
      expect(journal.authority).toMatchObject({ rootId, rootEpoch: 2 });
      expect(journal.getClaim(launchId)).toMatchObject({ state: "dispatching", rootEpoch: null });
      expect(journal.getOperation(launchId)).toMatchObject({
        state: "dispatching",
        operationSeq: null,
      });
    } finally {
      journal.close();
    }
  });

  it.each([
    { setup: "r2-after-identity", point: "before-inventory-commit", blocked: true },
    { setup: "r2-after-identity", point: "after-inventory-commit", blocked: false },
    { setup: "r2-after-executor-identity", point: "before-inventory-commit", blocked: true },
    { setup: "r2-after-executor-identity", point: "after-inventory-commit", blocked: false },
  ])("recovers $setup after a process crash at $point", async ({ setup, point, blocked }) => {
    await crashAt(setup);
    rmSync(marker);
    await crashAt(point);
    const journal = ExecutionCustodyJournal.open({ path, ownerGeneration, writerGeneration });
    try {
      expect(journal.isScopeBlocked(launch.threadId)).toBe(blocked);
      expect(journal.getClaim(launchId)?.state).toBe(blocked ? "dispatching" : "retired");
      const identityRecorded = !blocked || setup === "r2-after-identity";
      expect(journal.getClaim(launchId)).toMatchObject({
        pid: identityRecorded ? 4321 : null,
        creationTicks: identityRecorded ? "132741234567890123" : null,
        jobName: identityRecorded
          ? `Local\\poracode-execd-${journal.authority.rootId}-${launchId}`
          : null,
      });
      expect(journal.getOperation(launchId)?.state).toBe(blocked ? "dispatching" : "completed");
      expect(journal.prepareControlledLaunch({ operationId: launchId, launch }).canDispatch).toBe(
        false,
      );
      const retry = (): boolean => {
        try {
          return journal.prepareControlledLaunch({ operationId: otherId, launch }).canDispatch;
        } catch (error) {
          if (!(error instanceof Error) || !/claimed/u.test(error.message)) throw error;
          return false;
        }
      };
      expect(retry()).toBe(!blocked);
      let retired = [launchId];
      if (blocked) {
        const executorInstanceId = "1f4b588e-0000-4000-8000-000000000011";
        journal.recordExecutorInstance({
          rootId: journal.authority.rootId,
          executorInstanceId,
          executorStoreId,
          highestAcceptedEpoch: 1,
          highestAdmittedOperationSeq: 1,
          pid: 1234,
          bootId,
        });
        const lines = effectLines();
        retired = journal.reconcileInventory({
          rootId: journal.authority.rootId,
          rootEpoch: journal.authority.rootEpoch,
          authorityInstanceId: journal.authority.authorityInstanceId,
          executorInstanceId,
          executorStoreId,
          highestAcceptedEpoch: 1,
          highestAdmittedOperationSeq: 1,
          items: [
            {
              executionGenerationId: launchId,
              operationId: launchId,
              operationSeq: Number(lines[2]!.slice("seq:".length)),
              scopeKey: launch.threadId,
              leaseId: lines[1]!.slice("lease:".length),
              state: "retired",
              pid: Number(lines[3]!.slice("pid:".length)),
              creationTicks: lines[4]!.slice("ticks:".length),
              jobName: lines[5]!.slice("job:".length),
              proof: {
                executorConfirmed: true,
                kernelEmpty: true,
                resourcesJoined: true,
                launchEffectsFenced: true,
              },
            },
          ],
        }).retired;
      }
      expect(retired).toEqual([launchId]);
      expect(journal.getClaim(launchId)).toMatchObject({
        state: "retired",
        pid: 4321,
        creationTicks: "132741234567890123",
        jobName: `Local\\poracode-execd-${journal.authority.rootId}-${launchId}`,
      });
      expect(journal.getOperation(launchId)?.state).toBe("completed");
      expect(retry()).toBe(true);
      expect(effectLines().filter((line) => line === "launch")).toHaveLength(1);
    } finally {
      journal.close();
    }
  });

  it("quarantines an executor-owned launch after a real process crash and host database rollback", async () => {
    const original = ExecutionCustodyJournal.open({ path, ownerGeneration, writerGeneration });
    original.close();
    const backup = join(dir, "host-backup.sqlite");
    copyFileSync(path, backup);
    await crashAt("r2-after-identity");
    const lines = effectLines();
    expect(lines[0]).toBe("launch");
    const leaseId = lines[1]!.slice("lease:".length);
    expect(lines[2]).toBe("seq:1");
    rmSync(`${path}-wal`, { force: true });
    rmSync(`${path}-shm`, { force: true });
    copyFileSync(backup, path);
    const journal = ExecutionCustodyJournal.open({ path, ownerGeneration, writerGeneration });
    try {
      expect(journal.authority.rootEpoch).toBe(2);
      journal.recordExecutorInstance({
        rootId: journal.authority.rootId,
        executorInstanceId: replacementExecutorId,
        executorStoreId,
        highestAcceptedEpoch: 2,
        highestAdmittedOperationSeq: 1,
        pid: 1234,
        bootId,
      });
      expect(journal.reserveEpochAbove(2).rootEpoch).toBe(3);
      const evidence = {
        rootId: journal.authority.rootId,
        rootEpoch: journal.authority.rootEpoch,
        authorityInstanceId: journal.authority.authorityInstanceId,
        executorInstanceId: replacementExecutorId,
        executorStoreId,
        highestAcceptedEpoch: 2,
        highestAdmittedOperationSeq: 1,
        items: [
          {
            executionGenerationId: launchId,
            operationId: launchId,
            operationSeq: 1,
            scopeKey: launch.threadId,
            leaseId,
            state: "running" as const,
            pid: 4321,
            creationTicks: "132741234567890123",
            jobName: `Local\\poracode-execd-${journal.authority.rootId}-${launchId}`,
            proof: null,
          },
        ],
      };
      expect(journal.reconcileInventory(evidence).unclaimed).toEqual([launchId]);
      expect(journal.getClaim(launchId)).toBeUndefined();
      expect(journal.isScopeBlocked(launch.threadId)).toBe(true);
      expect(() => journal.prepareControlledLaunch({ operationId: otherId, launch })).toThrow(
        /quarantined/u,
      );
      expect(effectLines().filter((line) => line === "launch")).toHaveLength(1);
    } finally {
      journal.close();
    }
  });
});
