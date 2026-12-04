import { channel } from "node:diagnostics_channel";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { BroadcastChannel, type Worker } from "node:worker_threads";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRuntimePayloadProjectionSource,
  RUNTIME_PAYLOAD_PROJECTION_MODULE,
} from "@/build/runtimePayloadProjectionSource.mjs";
import {
  closeAsyncDatabaseWrites,
  enableAsyncDatabaseWrites,
  getAsyncDatabaseWrites,
  releaseAsyncDatabaseWritesSync,
} from "./asyncWrites";
import { closeDatabase, getProfileDataGeneration, getSqlite, initDatabase } from "./connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "./migratedDatabase.testFixtures";
import { dbUpsertProject, dbUpsertThread } from "./projectsThreads";
import { addRuntimeItemCommitListener } from "./runtimeItemCommitListeners";
import { dbGetThreadRuntimeItem, dbReadThreadRuntimeItems } from "./runtimeItems";
import { dbReadCommittedRuntimeItemImageBlob } from "./runtimeInlineImageReads";
import { isPersistedInlineImageStub } from "./runtimeInlineImages";
import { nativeBindingEnv, testThread } from "./runtimeItems.testFixtures";
import { readRuntimePayloadOrigin } from "./runtimePayloadOrigins";
import {
  createSchema53PayloadOriginDatabase,
  migrateSchema53FixtureThrough,
} from "./runtimePayloadOrigins.testFixtures";
import { RuntimePersistenceController } from "./runtimePersistenceController";
import { applyThreadRuntimeEventsNow } from "./runtimeItemsWriter";
import type { RuntimeEvent } from "@/shared/contracts";
import {
  applyAdmittedRuntimePayloadBatch,
  applyRuntimeEvents,
  attachRuntimePersistenceDurableGapFromCurrentConnection,
  beginRuntimeFence,
  commitRuntimeThreadPrefixAsync,
  flushRuntimeFence,
  releaseRuntimeFence,
  resetRuntimePersistenceForTests,
} from "./runtimePersistenceRuntime";
import {
  admitRuntimePayloadOriginEnvelope,
  captureRuntimePayloadOrigin,
  serializeRuntimePayloadOrigins,
} from "@/shared/runtimePayloadOriginProtocol";

let artifactsDir: string;
let writeWorkerPath: string;
let tempDbDir: string;
let dbPath: string;
let template: ClosedDatabaseTemplate;
let failedStartupWorker: Worker | undefined;

// Allow for a cold worker thread and native SQLite initialization under suite load.
// The 15s test budget still leaves time for commits and assertions after startup.
const WRITE_WORKER_STARTUP_TIMEOUT_MS = 5_000;
const WRITE_WORKER_EXIT_TIMEOUT_MS = 5_000;
const WRITE_GATE_TIMEOUT_MS = 5_000;

async function startWriteWorker(
  workerPath = writeWorkerPath,
  databasePath = dbPath,
): Promise<Worker> {
  const startup: { worker?: Worker } = {};
  const workers = channel("worker_threads");
  const captureWorker = (event: unknown) => {
    startup.worker = (event as { worker: Worker }).worker;
  };
  // Node publishes the new worker synchronously during enablement.
  workers.subscribe(captureWorker);
  try {
    enableAsyncDatabaseWrites(databasePath, workerPath);
  } finally {
    workers.unsubscribe(captureWorker);
  }
  try {
    // The public getter returns null during startup and after an early worker exit.
    await vi.waitUntil(() => getAsyncDatabaseWrites() !== null, {
      timeout: WRITE_WORKER_STARTUP_TIMEOUT_MS,
    });
  } catch (error) {
    // No writes have been posted. A startup stall may also prevent a close receipt.
    failedStartupWorker = startup.worker;
    releaseAsyncDatabaseWritesSync();
    throw new Error(
      `Database write worker did not become ready within ${WRITE_WORKER_STARTUP_TIMEOUT_MS}ms.`,
      { cause: error },
    );
  }
  if (!startup.worker) throw new Error("Database write worker was not observed during startup.");
  return startup.worker;
}

async function observeWriteGate(worker: Worker, control: BroadcastChannel): Promise<Int32Array> {
  const exited = new AbortController();
  const onExit = (code: number) => exited.abort(new Error(`Write worker exited (${code}).`));
  worker.once("exit", onExit);
  try {
    const signal = AbortSignal.any([AbortSignal.timeout(WRITE_GATE_TIMEOUT_MS), exited.signal]);
    const [message] = (await once(control, "message", { signal })) as [MessageEvent<unknown>];
    if (!(message.data instanceof SharedArrayBuffer)) throw new Error("Missing worker write gate.");
    return new Int32Array(message.data);
  } finally {
    worker.off("exit", onExit);
  }
}

beforeAll(async () => {
  template = createClosedDatabaseTemplate(nativeBindingEnv);
  mkdirSync(resolvePath("tmp"), { recursive: true });
  artifactsDir = mkdtempSync(resolvePath("tmp/async-database-write-worker-"));
  writeWorkerPath = join(artifactsDir, "databaseWriteWorker.cjs");
  const projectionSource = createRuntimePayloadProjectionSource(process.cwd()).source;
  await build({
    entryPoints: [fileURLToPath(new URL("./databaseWriteWorker.ts", import.meta.url))],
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
  tempDbDir = mkdtempSync(resolvePath("tmp/async-write-db-"));
  dbPath = template.copyInto(tempDbDir);
  initDatabase(dbPath);
  attachRuntimePersistenceDurableGapFromCurrentConnection();
  dbUpsertProject(
    {
      id: "project-1",
      name: "Project",
      location: { kind: "posix", path: "/repo" },
      createdAt: "2026-11-11T00:00:00.000Z",
    },
    0,
  );
  dbUpsertThread(testThread(), 0);
  dbUpsertThread({ ...testThread(), id: "thread-2" }, 1);
});

afterEach(async () => {
  await closeAsyncDatabaseWrites();
  closeDatabase();
  resetRuntimePersistenceForTests();
  const worker = failedStartupWorker;
  failedStartupWorker = undefined;
  if (worker) {
    // Synchronous release requests termination; Node clears threadId when the worker exits.
    await vi.waitFor(
      () => {
        if (worker.threadId !== -1) {
          throw new Error(`Database write worker has not exited; retained ${tempDbDir}`);
        }
      },
      { timeout: WRITE_WORKER_EXIT_TIMEOUT_MS },
    );
  }
  rmSync(tempDbDir, { recursive: true, force: true });
});

afterAll(() => {
  template.cleanup();
  rmSync(artifactsDir, { recursive: true, force: true });
});

describe("AsyncDatabaseWrites worker offload", () => {
  it("writes a migrated SDK thread without changing an unrelated draft or unresolved history", async () => {
    closeDatabase();
    const legacyPath = join(tempDbDir, "schema-80.sqlite");
    const legacy = createSchema53PayloadOriginDatabase(legacyPath);
    const savedRef = '{"providerSessionId":"sdk:existing","discoveredAt":"2026-07-27T00:00:00Z"}';
    try {
      migrateSchema53FixtureThrough(legacy, 80);
      // The exact pre-upgrade fixture already has durable items on thread-1.
      legacy.prepare("UPDATE threads SET agent_kind = 'cursor:work' WHERE id = 'thread-1'").run();
      legacy
        .prepare(
          "UPDATE threads SET agent_kind = 'cursor:work', session_ref = ? WHERE id = 'thread-2'",
        )
        .run(savedRef);
      legacy.exec(`
        INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, created_at, updated_at)
        VALUES ('unsent', 'project-1', 'Unsent draft', 'cursor:work', '{"model":"fixture"}',
          'inactive', 'none', '2026-01-01', '2026-01-01')
      `);
    } finally {
      legacy.close();
    }

    initDatabase(legacyPath);
    await startWriteWorker(writeWorkerPath, legacyPath);
    const historyBefore = dbReadThreadRuntimeItems("thread-1");
    expect(historyBefore.length).toBeGreaterThan(0);
    // Directly await the worker receipt so the inline writer cannot mask failure.
    await getAsyncDatabaseWrites()!.writeSingle("thread-2", [
      {
        type: "item.started",
        threadId: "thread-2",
        itemId: "worker-sdk",
        itemType: "assistant_message",
      },
      {
        type: "content.delta",
        threadId: "thread-2",
        itemId: "worker-sdk",
        stream: "assistant_text",
        delta: "worker verified",
      },
    ]);
    await closeAsyncDatabaseWrites();
    closeDatabase();

    initDatabase(legacyPath);
    expect(dbReadThreadRuntimeItems("thread-2")[0]?.streams.assistant_text).toBe("worker verified");
    expect(dbReadThreadRuntimeItems("thread-1")).toEqual(historyBefore);
    expect(dbReadThreadRuntimeItems("unsent")).toEqual([]);
    expect(
      getSqlite()
        .prepare(`SELECT id, agent_kind, session_ref,
      json_extract(config, '$.runtimeVariant') AS variant FROM threads ORDER BY id`)
        .all(),
    ).toEqual([
      {
        id: "thread-1",
        agent_kind: "grok:work",
        session_ref: null,
        variant: "history-without-session",
      },
      { id: "thread-2", agent_kind: "grok:work", session_ref: savedRef, variant: "sdk" },
      { id: "unsent", agent_kind: "grok:work", session_ref: null, variant: "sdk" },
    ]);
  });

  it("preserves a same-thread burst larger than the queue bound while a worker write is in flight", async () => {
    await startWriteWorker();
    const writer = getAsyncDatabaseWrites()!;
    const signals: string[] = [];
    const controller = new RuntimePersistenceController({
      write: applyThreadRuntimeEventsNow,
      flushIntervalMs: 60_000,
      onSignal: (signal) => signals.push(signal.kind),
      resolveAsyncWriters: () => ({
        writeAsync: (id, events) => writer.writeSingle(id, events),
        atomicBatchWriterAsync: (batches) => writer.writeBatches(batches),
      }),
    });
    const threadId = "thread-1";
    const part = (index: number) => `${String(index).padStart(3, "0")}:${"x".repeat(250_000)}`;
    try {
      controller.admit(threadId, [
        { type: "item.started", threadId, itemId: "cmd-0", itemType: "command_execution" },
      ]);
      const initial = controller.commitThreadPrefixAsync(threadId);
      void initial.catch(() => {});
      await new Promise<void>((resolve) => setImmediate(resolve));
      const events: RuntimeEvent[] = Array.from({ length: 70 }, (_, index): RuntimeEvent[] => [
        ...(index === 0
          ? []
          : [
              {
                type: "item.started" as const,
                threadId,
                itemId: `cmd-${index}`,
                itemType: "command_execution" as const,
              },
            ]),
        {
          type: "content.delta",
          threadId,
          itemId: `cmd-${index}`,
          stream: "command_output",
          delta: part(index),
        },
      ]).flat();
      expect(controller.admit(threadId, events)).toMatchObject({
        kind: "accepted",
        acceptedEvents: events.length,
        refusedEvents: 0,
      });
      expect(
        controller.admit(threadId, [
          {
            type: "item.started",
            threadId,
            itemId: "user",
            itemType: "user_message",
            payload: { content: [{ kind: "text", text: "next" }] },
          },
        ]),
      ).toMatchObject({ kind: "accepted", refusedEvents: 0 });
      await initial;
      await controller.commitThreadPrefixAsync(threadId);
      const items = dbReadThreadRuntimeItems(threadId);
      expect(items.map((item) => item.id)).toEqual([
        ...Array.from({ length: 70 }, (_, index) => `cmd-${index}`),
        "user",
      ]);
      const hash = (value: string) => createHash("sha256").update(value).digest("hex");
      expect(items.slice(0, 70).map((item) => hash(item.streams.command_output ?? ""))).toEqual(
        Array.from({ length: 70 }, (_, index) => hash(part(index))),
      );
      expect(controller.getContamination(threadId)).toBeNull();
      expect(signals).not.toContain("stop");
      expect(items[70]?.payload).toMatchObject({ content: [{ kind: "text", text: "next" }] });
    } finally {
      controller.stopTimers();
    }
  });
  it("commits multi-thread runtime batches, usage ledger updates, and fence flushes on the dedicated worker thread", async () => {
    await startWriteWorker();

    const committedPayloads: Array<{ threadId: string; itemIds: ReadonlySet<string> | "all" }> = [];
    const unsubCommit = addRuntimeItemCommitListener((threadId, itemIds) => {
      committedPayloads.push({ threadId, itemIds });
    });

    try {
      const profileGenBefore = getProfileDataGeneration();

      expect(
        applyRuntimeEvents("thread-1", [
          {
            type: "item.started",
            threadId: "thread-1",
            itemId: "msg-1",
            itemType: "assistant_message",
          },
          {
            type: "content.delta",
            threadId: "thread-1",
            itemId: "msg-1",
            stream: "assistant_text",
            delta: "Hello from worker writer",
          },
          {
            type: "usage.spent",
            threadId: "thread-1",
            usage: {
              counterKind: "per-call",
              counter: 1,
              scopeId: "thread-1",
              epoch: 0,
              sampleId: "sample-w1",
              tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 },
            },
          },
        ]).kind,
      ).toBe("accepted");

      expect(
        applyRuntimeEvents("thread-2", [
          {
            type: "item.started",
            threadId: "thread-2",
            itemId: "msg-2",
            itemType: "assistant_message",
          },
          {
            type: "item.completed",
            threadId: "thread-2",
            itemId: "msg-2",
            payload: { role: "assistant", content: [{ kind: "text", text: "Done" }] },
          },
        ]).kind,
      ).toBe("accepted");

      // Flush thread-1 through the async fence path (which now executes on the worker thread).
      const fence = beginRuntimeFence("thread-1");
      const fenceResult = await flushRuntimeFence(fence);
      releaseRuntimeFence(fence);
      expect(fenceResult.kind).toBe("committed");

      // Wait for scheduled async flush to drain thread-2 and emit its commit notification.
      await vi.waitFor(() => {
        expect(dbReadThreadRuntimeItems("thread-1")).toHaveLength(1);
        expect(dbReadThreadRuntimeItems("thread-2")).toHaveLength(1);
        expect(committedPayloads.some((entry) => entry.threadId === "thread-1")).toBe(true);
        expect(committedPayloads.some((entry) => entry.threadId === "thread-2")).toBe(true);
      });

      expect(dbReadThreadRuntimeItems("thread-1")[0]?.streams.assistant_text).toBe(
        "Hello from worker writer",
      );
      expect(getProfileDataGeneration()).toBeGreaterThan(profileGenBefore);
    } finally {
      unsubCommit();
    }
  });

  it("externalizes inline images while preserving admitted payload origins across worker commits", async () => {
    await startWriteWorker();

    const diagram = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80">${'<rect width="10" height="10" />'.repeat(400)}</svg>`;
    const payload = { command: "echo hi", diagram };
    const captured = captureRuntimePayloadOrigin(
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: "tool-1",
        itemType: "command_execution",
        payload,
      },
      "codex",
    );
    const serialized = serializeRuntimePayloadOrigins(
      {
        type: "thread-runtime-events",
        threadId: "thread-1",
        events: [captured],
      },
      "gen-test-1",
    );
    const admission = admitRuntimePayloadOriginEnvelope(serialized, "gen-test-1");
    expect(admission).toBeDefined();

    expect(applyAdmittedRuntimePayloadBatch(admission!, 0).kind).toBe("accepted");
    await commitRuntimeThreadPrefixAsync("thread-1");

    expect(
      applyRuntimeEvents("thread-1", [
        { type: "item.completed", threadId: "thread-1", itemId: "tool-1" },
      ]).kind,
    ).toBe("accepted");
    await commitRuntimeThreadPrefixAsync("thread-1");

    const row = getSqlite()
      .prepare("SELECT payload FROM thread_runtime_items WHERE thread_id = ? AND item_id = ?")
      .get("thread-1", "tool-1") as { payload: string };
    expect(isPersistedInlineImageStub(JSON.parse(row.payload).diagram)).toBe(true);
    expect(dbReadCommittedRuntimeItemImageBlob("thread-1", "tool-1", ["diagram"])).toEqual({
      mime: "image/svg+xml",
      data: Buffer.from(diagram, "utf8"),
    });
    expect((await dbGetThreadRuntimeItem("thread-1", "tool-1"))?.payload).toEqual(payload);
    const storedOrigin = readRuntimePayloadOrigin(getSqlite(), "thread-1", "tool-1");
    expect(storedOrigin).toEqual({
      formatOwnerKey: "codex",
      originFormatVersion: 1,
    });
  });

  it("joins an in-flight worker write on async close and persists its delta exactly once", async () => {
    const gatedWorkerPath = join(artifactsDir, "gatedDatabaseWriteWorker.cjs");
    // Observe and pause the first write ahead of the actual worker's SQLite listener.
    // The test channel carries the gate separately from the database worker protocol.
    writeFileSync(
      gatedWorkerPath,
      `
const { BroadcastChannel, parentPort } = require("node:worker_threads");
const control = new BroadcastChannel(${JSON.stringify(gatedWorkerPath)});
control.unref();
function holdFirstWrite({ kind }) {
  if (kind !== "write-batches" && kind !== "write-single") return;
  parentPort.off("message", holdFirstWrite);
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  control.postMessage(gate.buffer);
  control.close();
  // 0 is waiting, 1 is test release, and 2 is worker deadline.
  if (Atomics.wait(gate, 0, 0, ${WRITE_GATE_TIMEOUT_MS}) === "timed-out") {
    Atomics.compareExchange(gate, 0, 0, 2);
  }
}
parentPort.on("message", holdFirstWrite);
require(${JSON.stringify(writeWorkerPath)});
`,
    );

    const control = new BroadcastChannel(gatedWorkerPath);
    try {
      const worker = await startWriteWorker(gatedWorkerPath);
      const admission = applyRuntimeEvents("thread-1", [
        {
          type: "item.started",
          threadId: "thread-1",
          itemId: "msg-race",
          itemType: "assistant_message",
        },
        {
          type: "content.delta",
          threadId: "thread-1",
          itemId: "msg-race",
          stream: "assistant_text",
          delta: "EXACT_ONCE",
        },
      ]);
      expect(admission).toMatchObject({ kind: "accepted", acceptedEvents: 2 });
      if (admission.kind !== "accepted") throw new Error("Expected an accepted runtime prefix.");
      const gate = await observeWriteGate(worker, control);

      const fence = beginRuntimeFence("thread-1");
      const prefix = commitRuntimeThreadPrefixAsync("thread-1");
      const flushed = flushRuntimeFence(fence);
      const persistence = Promise.allSettled([prefix, flushed]);
      const postToWorker = vi.spyOn(worker, "postMessage");
      // Join the posted worker job here. The synchronous SQLite close drains the queue later.
      const closed = closeAsyncDatabaseWrites();
      try {
        expect(
          await Promise.race([
            closed.then(() => "closed"),
            prefix.then(() => "prefix committed"),
            flushed.then(() => "fence flushed"),
            new Promise<string>((resolve) => setImmediate(resolve, "pending")),
          ]),
        ).toBe("pending");
        expect(postToWorker).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "close" }));
        expect(dbReadThreadRuntimeItems("thread-1")).toEqual([]);
      } finally {
        postToWorker.mockRestore();
        Atomics.compareExchange(gate, 0, 0, 1);
        Atomics.notify(gate, 0);
        try {
          await closed;
          await persistence;
        } finally {
          releaseRuntimeFence(fence);
        }
      }

      expect(Atomics.load(gate, 0)).toBe(1);
      expect(worker.threadId).toBe(-1);
      expect(await prefix).toBe(admission.persistSeq);
      expect(await flushed).toMatchObject({
        kind: "committed",
        persistSeq: admission.persistSeq,
        pendingEvents: 0,
      });
    } finally {
      control.close();
    }

    closeDatabase();

    initDatabase(dbPath);
    const items = dbReadThreadRuntimeItems("thread-1");
    expect(items).toHaveLength(1);
    expect(items[0]?.streams.assistant_text).toBe("EXACT_ONCE");
  });

  it("joins worker custody before acknowledging a gap and discards only the unposted remainder", async () => {
    const gate = Promise.withResolvers<void>();
    const controller = new RuntimePersistenceController({
      write: applyThreadRuntimeEventsNow,
      flushIntervalMs: 60_000,
      bounds: { maxSingleEventBytes: 512 },
      resolveAsyncWriters: () => ({
        atomicBatchWriterAsync: async () => ({ kind: "committed" }),
        writeAsync: async (id, events) => {
          await gate.promise;
          applyThreadRuntimeEventsNow(id, events);
        },
      }),
    });
    controller.attachDurableGapForConnection(getSqlite());
    const delta = (text: string): RuntimeEvent => ({
      type: "content.delta",
      threadId: "thread-1",
      itemId: "ack-item",
      stream: "assistant_text",
      delta: text,
    });
    try {
      controller.admit("thread-1", [
        {
          type: "item.started",
          threadId: "thread-1",
          itemId: "ack-item",
          itemType: "assistant_message",
        },
        delta("COMMITTED"),
      ]);
      const writing = controller.commitThreadPrefixAsync("thread-1");
      controller.admit("thread-1", [delta("DISCARDED")]);
      expect(controller.admit("thread-1", [delta("x".repeat(1024))]).kind).toBe("refused");
      const descriptor = controller.getThreadRuntimeGapDescriptor("thread-1");
      if (!descriptor) throw new Error("expected gap");
      const settled = vi.fn<() => void>();
      const acknowledging = controller.acknowledgeThreadRuntimeGap("thread-1", descriptor.token);
      void acknowledging.then(settled);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).not.toHaveBeenCalled();
      gate.resolve();
      const [result] = await Promise.all([acknowledging, writing]);
      expect(result).toMatchObject({ outcome: "applied", supersededAcceptedEvents: 1 });
      expect(dbReadThreadRuntimeItems("thread-1")[0]?.streams.assistant_text).toBe("COMMITTED");
      expect(controller.pendingStats().events).toBe(0);
    } finally {
      gate.resolve();
      controller.stopTimers();
    }
  });
});
