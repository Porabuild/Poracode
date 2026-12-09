import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createRuntimePayloadProjectionSource,
  RUNTIME_PAYLOAD_PROJECTION_MODULE,
} from "@/build/runtimePayloadProjectionSource.mjs";
import {
  closeAsyncDatabaseWrites,
  enableAsyncDatabaseWrites,
  getAsyncDatabaseWrites,
} from "@/host/db/asyncWrites";
import { closeDatabase, getSqlite, initDatabase } from "@/host/db/connection";
import { dbUpsertProject, dbUpsertThread } from "@/host/db/projectsThreads";
import {
  applyRuntimeEvents,
  attachRuntimePersistenceDurableGapFromCurrentConnection,
  hasPendingRuntimeWrites,
  pendingRuntimeThreadIds,
  resetRuntimePersistenceForTests,
  runtimePersistenceController,
} from "@/host/db/runtimePersistenceRuntime";
import { nativeBindingEnv, testThread } from "@/host/db/runtimeItems.testFixtures";
import { WriterQuiesceController, WriteAdmissionGate } from "./writerQuiesce";

let artifactsDir: string;
let writeWorkerPath: string;
let profileDir: string;
let databasePath: string;

async function waitForWriteWorker(): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (getAsyncDatabaseWrites() === null) {
    if (Date.now() > deadline) throw new Error("Database write worker did not become ready.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeAll(async () => {
  if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
  mkdirSync(resolvePath("tmp"), { recursive: true });
  artifactsDir = mkdtempSync(resolvePath("tmp/quiesce-write-worker-"));
  writeWorkerPath = join(artifactsDir, "databaseWriteWorker.cjs");
  const projectionSource = createRuntimePayloadProjectionSource(process.cwd()).source;
  await build({
    entryPoints: [fileURLToPath(new URL("../../host/db/databaseWriteWorker.ts", import.meta.url))],
    outfile: writeWorkerPath,
    bundle: true,
    platform: "node",
    format: "cjs",
    packages: "external",
    alias: { "@": resolvePath("src") },
    plugins: [
      {
        name: "runtime-payload-projections",
        setup(builder) {
          builder.onResolve(
            { filter: new RegExp(`^${RUNTIME_PAYLOAD_PROJECTION_MODULE}$`) },
            () => ({
              path: RUNTIME_PAYLOAD_PROJECTION_MODULE,
              namespace: "runtime-payload-projections",
            }),
          );
          builder.onLoad({ filter: /.*/, namespace: "runtime-payload-projections" }, () => ({
            contents: projectionSource,
            loader: "ts",
            resolveDir: process.cwd(),
          }));
        },
      },
    ],
  });
});

beforeEach(() => {
  profileDir = mkdtempSync(resolvePath("tmp/quiesce-profile-"));
  databasePath = join(profileDir, "state.sqlite");
  initDatabase(databasePath);
  attachRuntimePersistenceDurableGapFromCurrentConnection();
  dbUpsertProject(
    {
      id: "project-1",
      name: "Quiesce",
      location: { kind: "posix", path: "/repo" },
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    0,
  );
  dbUpsertThread(testThread(), 0);
  enableAsyncDatabaseWrites(databasePath, writeWorkerPath);
});

afterEach(async () => {
  await closeAsyncDatabaseWrites();
  closeDatabase();
  resetRuntimePersistenceForTests();
  delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  rmSync(profileDir, { recursive: true, force: true });
});

afterAll(() => {
  delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  rmSync(artifactsDir, { recursive: true, force: true });
});

describe("WriterQuiesceController", () => {
  it("drains queues, closes writers/readers, checkpoints, and refuses writes during quiesce", async () => {
    await waitForWriteWorker();
    let controller: WriterQuiesceController;
    const order: string[] = [];
    controller = new WriterQuiesceController(
      {
        closeAdmission: () => {
          order.push("admission");
          expect(() => controller.admission.assertOpen("pre-drain write")).toThrow(
            /host writer is closing/u,
          );
        },
        stopBackgroundServices: () => {
          order.push("background");
        },
        retireProducers: () => {
          order.push("producers");
        },
        flushPersistence: () => {
          order.push("flush");
        },
        closeAsyncWriters: async () => {
          order.push("writers");
          await closeAsyncDatabaseWrites();
        },
        closeAsyncReaders: async () => {
          order.push("readers");
        },
        closeDatabase: () => {
          order.push("database");
          closeDatabase();
        },
      },
      { databasePath },
    );

    applyRuntimeEvents("thread-1", [
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "tool-1",
        itemType: "tool_call",
        payload: { name: "test" },
      },
    ]);
    const asyncWrites = getAsyncDatabaseWrites();
    if (!asyncWrites) throw new Error("Async writer is not ready.");
    await asyncWrites.writeSingle("thread-1", [
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "worker-1",
        itemType: "tool_call",
        payload: { name: "worker" },
      },
    ]);
    expect(runtimePersistenceController.hasPending("thread-1")).toBe(true);

    const result = await controller.quiesce();
    expect(result.state).toBe("quiesced");
    expect(result.evidence).toEqual({
      checkpointed: true,
      writersClosed: true,
      readersClosed: true,
      runtimeQueueEmpty: true,
      controlQueueEmpty: true,
      sidecarsAbsent: true,
    });
    expect(result.sidecars).toEqual([]);
    expect(hasPendingRuntimeWrites()).toBe(false);
    expect(pendingRuntimeThreadIds()).toEqual([]);
    expect(runtimePersistenceController.pendingControlOperations()).toBe(0);
    expect(getAsyncDatabaseWrites()).toBeNull();
    expect(() => getSqlite()).toThrow(/not initialized/u);
    expect(order).toEqual([
      "admission",
      "background",
      "producers",
      "flush",
      "writers",
      "readers",
      "database",
    ]);
    expect(controller.admission.status).toBe("quiesced");
    expect(() => controller.admission.assertOpen("post-quiesce write")).toThrow(
      /host writer is quiesced/u,
    );
  });

  it("returns the same promise for concurrent quiesce calls and leaves no sidecars", async () => {
    const controller = new WriterQuiesceController(
      {
        closeAdmission: () => undefined,
        stopBackgroundServices: () => undefined,
        retireProducers: () => undefined,
        flushPersistence: () => undefined,
        closeAsyncWriters: closeAsyncDatabaseWrites,
        closeAsyncReaders: async () => undefined,
        closeDatabase: () => closeDatabase(),
      },
      { databasePath },
    );
    const first = controller.quiesce();
    const second = controller.quiesce();
    expect(second).toBe(first);
    const result = await first;
    expect(result.sidecars).toEqual([]);
  });

  it("refuses a write as soon as the gate closes, before the async drain finishes", () => {
    const gate = new WriteAdmissionGate();
    gate.assertOpen("ordinary write");
    gate.close();
    expect(() => gate.assertOpen("during drain")).toThrow(/host writer is closing/u);
    gate.markQuiesced();
    expect(() => gate.assertOpen("after drain")).toThrow(/host writer is quiesced/u);
  });

  it("keeps admission status in closing when quiesce is refused after closeDatabase", async () => {
    const controller = new WriterQuiesceController(
      {
        closeAdmission: () => undefined,
        stopBackgroundServices: () => undefined,
        retireProducers: () => undefined,
        flushPersistence: () => undefined,
        closeAsyncWriters: closeAsyncDatabaseWrites,
        closeAsyncReaders: async () => undefined,
        closeDatabase: () => {
          // Intentionally leave SQLite open to trigger assertDatabaseClosed refusal.
        },
      },
      { databasePath },
    );
    await expect(controller.quiesce()).rejects.toThrow(/SQLite still has an open handle/u);
    expect(controller.admission.status).toBe("closing");
  });
});
