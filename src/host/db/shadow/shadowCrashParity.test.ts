import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveBetterSqliteNativeBindingOptions } from "../nativeBinding";
import { nativeBindingEnv, sqliteAvailable } from "../runtimeItems.testFixtures";
import { compareShadowSnapshot } from "./comparator";
import { exportShadowSnapshot } from "./exporter";
import { projectSnapshotWithOracle } from "./oracle";

type SqliteDatabase = InstanceType<typeof Database>;

const FIXTURE = resolve("src/host/db/shadow/ledgerCrashFixture.ts");
const COMMITTED_TEXT = "committed-before-crash";

describe.skipIf(!sqliteAvailable)("storage shadow crash/restart parity", () => {
  let bundleDirectory: string;
  let fixturePath: string;
  let directory: string;
  let databasePath: string;
  let markerPath: string;
  let snapshotDir: string;
  let child: ChildProcess | undefined;

  beforeAll(async () => {
    mkdirSync(resolve("tmp"), { recursive: true });
    bundleDirectory = mkdtempSync(resolve("tmp/shadow-ledger-crash-fixture-"));
    fixturePath = join(bundleDirectory, "ledgerCrashFixture.mjs");
    try {
      await build({
        entryPoints: [FIXTURE],
        outfile: fixturePath,
        bundle: true,
        platform: "node",
        format: "esm",
        packages: "external",
        alias: { "@": resolve("src") },
        target: "node26",
      });
    } catch (error) {
      rmSync(bundleDirectory, { recursive: true, force: true });
      throw error;
    }
  });

  afterAll(() => rmSync(bundleDirectory, { recursive: true, force: true }));

  beforeEach(() => {
    if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
    directory = mkdtempSync(join("tmp", "shadow-ledger-crash-"));
    databasePath = join(directory, "state.sqlite");
    markerPath = join(directory, "marker");
    snapshotDir = join(directory, "snapshot");
  });

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    child = undefined;
    delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
    rmSync(directory, { recursive: true, force: true });
  });

  async function crashAfterCommittedWrite(): Promise<void> {
    child = spawn(process.execPath, [fixturePath, databasePath, markerPath], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (part) => {
      stderr += String(part);
    });
    const completion = once(child, "exit");
    const deadline = Date.now() + 30_000;
    while (!existsSync(markerPath)) {
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(`crash fixture exited before the marker: ${stderr}`);
      if (Date.now() > deadline) throw new Error(`crash fixture timed out: ${stderr}`);
      await new Promise((wait) => setTimeout(wait, 25));
    }
    expect(readFileSync(markerPath, "utf8")).toBe("committed\n");
    child.kill("SIGKILL");
    await completion;
    child = undefined;
  }

  it("snapshots the WAL-bearing database with only committed ledger rows", async () => {
    await crashAfterCommittedWrite();
    const walPath = `${databasePath}-wal`;
    expect(existsSync(walPath)).toBe(true);
    expect(statSync(walPath).size).toBeGreaterThan(0);

    // The parent is the restarting owner: it opens the WAL-bearing database
    // and captures it with the backup API. Readers ignore frames beyond the
    // last commit mark, so the killed transaction must never appear.
    const sqlite: SqliteDatabase = new Database(databasePath, {
      ...resolveBetterSqliteNativeBindingOptions(),
      fileMustExist: true,
      timeout: 5_000,
    });
    try {
      await exportShadowSnapshot({
        database: sqlite,
        destination: snapshotDir,
        sourceKind: "crash",
        createdAt: "2026-12-09T00:00:00.000Z",
      });
    } finally {
      sqlite.close();
    }

    const comparison = compareShadowSnapshot(snapshotDir);
    expect(comparison.mismatches).toEqual([]);
    expect(comparison.ok).toBe(true);
    if (comparison.oracle.kind !== "projection" || comparison.rust.kind !== "projection")
      throw new Error("both readers must project the crash snapshot");
    expect(comparison.oracle.bytes.equals(comparison.rust.bytes)).toBe(true);
    expect(comparison.oracle.sha256).toBe(comparison.rust.sha256);

    const projection = projectSnapshotWithOracle(snapshotDir);
    if (projection.ledger.kind !== "present") throw new Error("expected a present ledger");
    expect(projection.ledger.rows).toHaveLength(1);
    expect(
      projection.ledger.rows.map((row) => [
        row.executionGenerationId.toString(),
        row.streamGenerationId.toString(),
        row.committedHighWaterByte,
      ]),
    ).toEqual([["exec-committed", "stream-committed", BigInt(COMMITTED_TEXT.length)]]);
    expect(projection.ledger.latest).toHaveLength(1);
    const canonical = comparison.oracle.bytes.toString("utf8");
    expect(canonical).not.toContain("exec-uncommitted");
    expect(canonical).not.toContain("uncommitted-and-killed");
  }, 60_000);
});
