import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nativeBindingEnv } from "@/host/db/runtimeItems.testFixtures";
import { ExecutionCustodyJournal, retirementOperationId } from "./ExecutionCustodyJournal";

const launchId = "1f4b588e-0000-4000-8000-000000000003";
const otherId = "1f4b588e-0000-4000-8000-000000000004";
const launch = { threadId: "thread-a", command: "fixture", env: { TOKEN: "fixture-secret" } };
const ownerGeneration = "1f4b588e-0000-4000-8000-000000000001";
const writerGeneration = "1f4b588e-0000-4000-8000-000000000002";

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
});
