import { runRemoteCommand } from "../remote/server/remoteCommandIdempotency";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveHostDbWriterBinary } from "./rustWriter";
import {
  closeAsyncDatabaseWrites,
  enableAsyncDatabaseWrites,
  getAsyncDatabaseWrites,
  releaseAsyncDatabaseWritesSync,
} from "./asyncWrites";
import { callDatabaseRpc } from "./databaseRpc";
import type { CheckpointRevertClaim } from "./checkpointRevertOperations";
import type { UsageEventInput } from "./usageEvents.testFixtures";
import { closeDatabase, getProfileDataGeneration, getSqlite, initDatabase } from "./connection";
import {
  createClosedDatabaseTemplate,
  type ClosedDatabaseTemplate,
} from "./migratedDatabase.testFixtures";
import { dbUpsertThread } from "./threadWrites.testFixtures";
import { dbUpsertProject } from "./projectWrites.testFixtures";
import { dbGetProjects } from "./projectsThreads.testFixtures";
import { readDatabaseAsync } from "./asyncReads";
import { readLegacyShellCatalog } from "./legacyCatalogReads.testFixtures";
import { refreshProjectIconCache } from "../projectIcons/projectIconCache";
import { parseCatalogReadNegotiation } from "../remote/server/catalogPages";
import {
  buildCatalogProjectListPage,
  captureCatalogReadProjection,
  readCatalogShellSnapshotPage,
} from "../remote/server/catalogPageBuilders.testFixtures";
import { addRuntimeItemCommitListener } from "./runtimeItemCommitListeners";
import { dbGetThreadRuntimeItem } from "./runtimeItems";
import { dbReadThreadRuntimeItems } from "./runtimeReferenceReads.testFixtures";
import { dbReadCommittedRuntimeItemImageBlob } from "./runtimeInlineImageReads.testFixtures";
import { isPersistedInlineImageStub } from "./runtimeInlineImages";
import { nativeBindingEnv, testThread } from "./runtimeItems.testFixtures";
import { readRuntimePayloadOrigin } from "./runtimePayloadOrigins";
import {
  createSchema53PayloadOriginDatabase,
  migrateSchema53FixtureThrough,
} from "./runtimePayloadOrigins.testFixtures";
import { RuntimePersistenceController } from "./runtimePersistenceController";
import { applyThreadRuntimeEventsNow } from "./runtimeItemsWriter.testFixtures";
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
async function executeTestOp<T>(op: string, params: Record<string, unknown>) {
  const writer = getAsyncDatabaseWrites();
  if (!writer) throw new Error("Test writer unavailable");
  return { routed: true as const, result: await writer.executeOp<T>(op, params) };
}

let writerBinaryPath: string;
let tempDbDir: string;
let dbPath: string;
let template: ClosedDatabaseTemplate;

// Allow for a cold writer process and native SQLite initialization under suite load.
// The 15s test budget still leaves time for commits and assertions after startup.
const WRITE_WORKER_STARTUP_TIMEOUT_MS = 5_000;

// `enableAsyncDatabaseWrites` spawns the writer path directly, and Windows
// cannot execute a `.cjs`/`.js` gate wrapper through `spawn` without
// `shell: true` (changing production spawn semantics for a test is not
// acceptable), so the gated writer test is POSIX-only. The non-gated write
// suite still runs on Windows.

async function startWriteWorker(
  databasePath = dbPath,
  binaryPath = writerBinaryPath,
): Promise<void> {
  enableAsyncDatabaseWrites(databasePath, binaryPath);
  try {
    // The public getter returns null during startup and after an early writer exit.
    await vi.waitUntil(() => getAsyncDatabaseWrites() !== null, {
      timeout: WRITE_WORKER_STARTUP_TIMEOUT_MS,
    });
  } catch (error) {
    // No writes have been posted. Release may refuse while the ping is
    // unanswered; the afterEach close reports that state instead.
    try {
      releaseAsyncDatabaseWritesSync();
    } catch {
      // Startup never became ready.
    }
    throw new Error(
      `Database writer did not become ready within ${WRITE_WORKER_STARTUP_TIMEOUT_MS}ms.`,
      { cause: error },
    );
  }
}

beforeAll(() => {
  template = createClosedDatabaseTemplate(nativeBindingEnv);
  mkdirSync(resolvePath("tmp"), { recursive: true });
  artifactsDir = mkdtempSync(resolvePath("tmp/async-database-writer-"));
  writerBinaryPath = resolveHostDbWriterBinary();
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
  rmSync(tempDbDir, { recursive: true, force: true });
});

afterAll(() => {
  template.cleanup();
  rmSync(artifactsDir, { recursive: true, force: true });
});

describe("AsyncDatabaseWrites Rust writer offload", () => {
  it("binds, retries and replays command receipts through a single native writer", async () => {
    await startWriteWorker();
    const writer = getAsyncDatabaseWrites()!;
    const execute = vi.spyOn(writer, "executeOp");
    const operation = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce("retry")
      .mockResolvedValue("done");
    const run = (principalId = "a") =>
      runRemoteCommand({
        commandId: "native-command",
        route: "/send",
        principalId,
        requestPayload: { message: "hello" },
        operation,
        isRetryableResult: (value) => value === "retry",
      });
    expect(await run()).toBe("retry");
    await expect(run("b")).rejects.toMatchObject({ code: "command_id_conflict" });
    expect(await run()).toBe("done");
    expect(await run()).toBe("done");
    expect(operation).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledWith(
      "claim_remote_command_v2",
      expect.objectContaining({ reviewToken: expect.any(String) }),
    );
    expect(execute).toHaveBeenCalledWith("reset_remote_command", { commandId: "native-command" });
    expect(execute).toHaveBeenCalledWith("complete_remote_command", {
      commandId: "native-command",
      response: "done",
    });
    getSqlite()
      .prepare(
        "UPDATE remote_command_receipts SET principal_id=NULL,request_digest=NULL WHERE command_id='native-command'",
      )
      .run();
    await expect(run()).rejects.toMatchObject({ status: 409 });
    expect(
      await runRemoteCommand({
        commandId: "native-command",
        route: "/send",
        principalId: "a",
        requestPayload: { message: "hello" },
        operation,
        isLegacyCompletedResponseReplayable: (value) => value === "done",
      }),
    ).toBe("done");
    expect(operation).toHaveBeenCalledTimes(2);
    expect(
      getSqlite()
        .prepare(
          "SELECT principal_id FROM remote_command_receipts WHERE command_id='native-command'",
        )
        .get(),
    ).toEqual({ principal_id: null });
  });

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
    await startWriteWorker(legacyPath);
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
        .prepare(
          `SELECT id, agent_kind, session_ref,
      json_extract(config, '$.runtimeVariant') AS variant FROM threads ORDER BY id`,
        )
        .all(),
    ).toEqual([
      {
        id: "thread-1",
        agent_kind: "grok:work",
        session_ref: null,
        variant: "history-without-session",
      },
      {
        id: "thread-2",
        agent_kind: "grok:work",
        session_ref: savedRef,
        variant: "sdk",
      },
      {
        id: "unsent",
        agent_kind: "grok:work",
        session_ref: null,
        variant: "sdk",
      },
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
        {
          type: "item.started",
          threadId,
          itemId: "cmd-0",
          itemType: "command_execution",
        },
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
      expect(items[70]?.payload).toMatchObject({
        content: [{ kind: "text", text: "next" }],
      });
    } finally {
      controller.stopTimers();
    }
  });
  it("commits multi-thread runtime batches, usage ledger updates, and fence flushes on the dedicated worker thread", async () => {
    await startWriteWorker();

    const committedPayloads: Array<{
      threadId: string;
      itemIds: ReadonlySet<string> | "all";
    }> = [];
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
            payload: {
              role: "assistant",
              content: [{ kind: "text", text: "Done" }],
            },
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

  it.skipIf(process.platform === "win32")(
    "joins an in-flight writer write on async close and persists its delta exactly once",
    async () => {
      const gatedWriterPath = join(artifactsDir, "gated-writer.cjs");
      const gateSeenPath = `${gatedWriterPath}.gate-seen`;
      const gateReleasePath = `${gatedWriterPath}.gate-release`;
      // Pause the first write ahead of the real Rust writer, then release it on
      // a marker file. The wrapper otherwise proxies stdio byte-for-byte.
      writeFileSync(
        gatedWriterPath,
        [
          "#!/usr/bin/env node",
          'const { spawn } = require("node:child_process");',
          'const { existsSync, writeFileSync } = require("node:fs");',
          `const child = spawn(${JSON.stringify(writerBinaryPath)}, process.argv.slice(2), { stdio: ["pipe", "pipe", "pipe"] });`,
          "child.stdout.pipe(process.stdout);",
          "child.stderr.pipe(process.stderr);",
          'child.on("exit", (code) => process.exit(code ?? 0));',
          'let buffer = "";',
          "let heldLine = null;",
          'process.stdin.setEncoding("utf8");',
          'process.stdin.on("data", (chunk) => {',
          "  buffer += chunk;",
          '  let newline = buffer.indexOf("\\n");',
          "  while (newline >= 0) {",
          "    const line = buffer.slice(0, newline + 1);",
          "    buffer = buffer.slice(newline + 1);",
          "    let op = null;",
          "    try { op = JSON.parse(line).op; } catch {}",
          '    if (heldLine === null && op !== "ping" && op !== "shutdown") {',
          "      heldLine = line;",
          `      writeFileSync(${JSON.stringify(gateSeenPath)}, "held");`,
          "      const timer = setInterval(() => {",
          `        if (existsSync(${JSON.stringify(gateReleasePath)})) {`,
          "          clearInterval(timer);",
          "          child.stdin.write(heldLine);",
          "          heldLine = null;",
          "        }",
          "      }, 5);",
          "      continue;",
          "    }",
          "    child.stdin.write(line);",
          '    newline = buffer.indexOf("\\n");',
          "  }",
          "});",
          'process.stdin.on("end", () => child.stdin.end());',
          "",
        ].join("\n"),
      );
      chmodSync(gatedWriterPath, 0o755);

      await startWriteWorker(dbPath, gatedWriterPath);
      {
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
        expect(admission).toMatchObject({
          kind: "accepted",
          acceptedEvents: 2,
        });
        if (admission.kind !== "accepted") throw new Error("Expected an accepted runtime prefix.");
        await vi.waitFor(
          () => {
            if (!existsSync(gateSeenPath)) throw new Error("gate not seen");
          },
          { timeout: 5_000 },
        );

        const fence = beginRuntimeFence("thread-1");
        const prefix = commitRuntimeThreadPrefixAsync("thread-1");
        const flushed = flushRuntimeFence(fence);
        const persistence = Promise.allSettled([prefix, flushed]);
        // Join the posted writer job here. The synchronous SQLite close drains the queue later.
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
          expect(dbReadThreadRuntimeItems("thread-1")).toEqual([]);
        } finally {
          writeFileSync(gateReleasePath, "go");
          try {
            await closed;
            await persistence;
          } finally {
            releaseRuntimeFence(fence);
          }
        }

        expect(getAsyncDatabaseWrites()).toBeNull();
        expect(await prefix).toBe(admission.persistSeq);
        expect(await flushed).toMatchObject({
          kind: "committed",
          persistSeq: admission.persistSeq,
          pendingEvents: 0,
        });
      }

      closeDatabase();

      initDatabase(dbPath);
      const items = dbReadThreadRuntimeItems("thread-1");
      expect(items).toHaveLength(1);
      expect(items[0]?.streams.assistant_text).toBe("EXACT_ONCE");
    },
  );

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
      expect(result).toMatchObject({
        outcome: "applied",
        supersededAcceptedEvents: 1,
      });
      expect(dbReadThreadRuntimeItems("thread-1")[0]?.streams.assistant_text).toBe("COMMITTED");
      expect(controller.pendingStats().events).toBe(0);
    } finally {
      gate.resolve();
      controller.stopTimers();
    }
  });

  it("refuses offline usage writes and records each accepted native batch once", async () => {
    const events: UsageEventInput[] = [
      {
        ts: 1_700_000_000_123,
        kind: "turn",
        provider: "claude",
        model: "claude-haiku",
        mode: "gui",
        fast: true,
        effort: "low",
        name: "turn",
        value: 7,
        costDetails: {
          version: 1,
          observed: { amount: 0.25, currency: "USD" },
        },
      },
    ];
    const generation = getProfileDataGeneration();
    await expect(
      callDatabaseRpc({ name: "appendUsageEvents", payload: { events } }),
    ).rejects.toThrow("Native host unavailable");
    expect(getProfileDataGeneration()).toBe(generation);
    expect(getSqlite().prepare("SELECT count(*) AS n FROM usage_events").get()).toEqual({ n: 0 });
    await startWriteWorker();
    await callDatabaseRpc({ name: "appendUsageEvents", payload: { events: [] } });
    expect(getProfileDataGeneration()).toBe(generation);
    await callDatabaseRpc({ name: "appendUsageEvents", payload: { events } });
    expect(getProfileDataGeneration()).toBe(generation + 1);
    expect(getSqlite().prepare("SELECT count(*) AS n FROM usage_events").get()).toEqual({ n: 1 });
    const writer = getAsyncDatabaseWrites()!;
    const executeOp = vi.spyOn(writer, "executeOp");
    const routedGeneration = getProfileDataGeneration();
    await callDatabaseRpc({
      name: "appendUsageEvents",
      payload: { events: [{ ...events[0]!, ts: events[0]!.ts + 1, value: 9 }] },
    });
    expect(executeOp).toHaveBeenCalledWith("append_usage_events", {
      events: [
        expect.objectContaining({
          ts: events[0]!.ts + 1,
          kind: "turn",
          value: 9,
        }),
      ],
    });
    expect(getProfileDataGeneration()).toBe(routedGeneration + 1);
    expect(
      getSqlite()
        .prepare(
          "SELECT ts, kind, provider, model, mode, fast, effort, name, value, cost_details FROM usage_events ORDER BY ts",
        )
        .all(),
    ).toEqual([
      {
        ts: events[0]!.ts,
        kind: "turn",
        provider: "claude",
        model: "claude-haiku",
        mode: "gui",
        fast: 1,
        effort: "low",
        name: "turn",
        value: 7,
        cost_details: JSON.stringify(events[0]!.costDetails),
      },
      {
        ts: events[0]!.ts + 1,
        kind: "turn",
        provider: "claude",
        model: "claude-haiku",
        mode: "gui",
        fast: 1,
        effort: "low",
        name: "turn",
        value: 9,
        cost_details: JSON.stringify(events[0]!.costDetails),
      },
    ]);
  });

  it("routes the Cluster 5 checkpoint revert claim and phase updates with the exact Rust shapes", async () => {
    getSqlite().exec(`
      INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload)
      VALUES
        ('thread-1', 'checkpoint-1', 0, 'user_message', 'completed', '{}'),
        ('thread-1', 'reply-1', 1, 'assistant_message', 'completed', '{}'),
        ('thread-1', 'reply-2', 2, 'assistant_message', 'completed', '{}')
    `);
    await startWriteWorker();
    const writer = getAsyncDatabaseWrites()!;
    const executeOp = vi.spyOn(writer, "executeOp");
    const claimInput = {
      operationKey: "op-1",
      threadId: "thread-1",
      checkpointItemId: "checkpoint-1",
      projectLocationJson: JSON.stringify({ kind: "posix", path: "/repo" }),
      configJson: JSON.stringify({ model: "haiku" }),
    };
    const claimed = await executeTestOp<CheckpointRevertClaim>(
      "claim_checkpoint_revert_operation",
      claimInput,
    );
    if (!claimed.routed) throw new Error("expected the writer to route the claim");
    expect(executeOp).toHaveBeenCalledWith("claim_checkpoint_revert_operation", claimInput);
    expect(claimed.result).toEqual({
      kind: "claimed",
      row: {
        operationKey: "op-1",
        threadId: "thread-1",
        checkpointItemId: "checkpoint-1",
        numTurns: 2,
        projectLocationJson: '{"kind":"posix","path":"/repo"}',
        configJson: '{"model":"haiku"}',
        providerAnchorJson: null,
        providerPhase: "pending",
        filesPhase: "pending",
        truncatePhase: "pending",
        removedAnchors: [],
        outcome: "running",
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
      },
    });

    const resumed = await executeTestOp<CheckpointRevertClaim>(
      "claim_checkpoint_revert_operation",
      claimInput,
    );
    if (!resumed.routed) throw new Error("expected the writer to route the resume");
    expect(resumed.result.kind).toBe("resume");

    await expect(
      executeTestOp("claim_checkpoint_revert_operation", {
        ...claimInput,
        explicitProjectLocationJson: JSON.stringify({
          kind: "posix",
          path: "/elsewhere",
        }),
      }),
    ).rejects.toThrow(/different project location/);

    const update = {
      providerPhase: "completed" as const,
      removedAnchors: ["anchor-1"],
    };
    const updated = await executeTestOp("update_checkpoint_revert_phases", {
      operationKey: "op-1",
      update,
    });
    expect(updated).toEqual({ routed: true, result: null });
    expect(executeOp).toHaveBeenCalledWith("update_checkpoint_revert_phases", {
      operationKey: "op-1",
      update,
    });
    await executeTestOp("update_checkpoint_revert_phases", {
      operationKey: "op-1",
      update: { outcome: "completed" },
    });

    const replayed = await executeTestOp<CheckpointRevertClaim>(
      "claim_checkpoint_revert_operation",
      claimInput,
    );
    if (!replayed.routed) throw new Error("expected the writer to route the replay");
    expect(replayed.result).toMatchObject({
      kind: "replay",
      row: {
        providerPhase: "completed",
        removedAnchors: ["anchor-1"],
        outcome: "completed",
      },
    });
  });

  it("routes the Cluster 3 memory write ops through the writer", async () => {
    await startWriteWorker();
    const writer = getAsyncDatabaseWrites()!;
    const executeOp = vi.spyOn(writer, "executeOp");
    const entry = {
      id: "mem-1",
      scope: "global" as const,
      projectId: null,
      repoKey: null,
      category: "fact" as const,
      summary: "Writer memory",
      body: "Remember this",
      confidence: 0.9,
      polarity: "positive" as const,
      quote: null,
      lockedByUser: true,
      pinned: false,
      archived: false,
      usageCount: 0,
      lastUsedAt: null,
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
      source: "user",
    };
    expect(await executeTestOp("upsert_memory_entry", { entry })).toEqual({
      routed: true,
      result: null,
    });
    expect(executeOp).toHaveBeenCalledWith("upsert_memory_entry", { entry });
    expect(
      getSqlite()
        .prepare(
          "SELECT summary, body, confidence, locked_by_user FROM memory_entries WHERE id = 'mem-1'",
        )
        .get(),
    ).toEqual({
      summary: "Writer memory",
      body: "Remember this",
      confidence: 0.9,
      locked_by_user: 1,
    });

    const spooled = await executeTestOp<{ id: string }>("spool_memory_capture", {
      threadId: "thread-1",
      projectId: null,
      text: "user: Always use bun",
      createdAt: "2026-07-01T00:00:00.000Z",
    });
    if (!spooled.routed) throw new Error("expected the writer to route the spool");
    expect(executeOp).toHaveBeenCalledWith("spool_memory_capture", {
      threadId: "thread-1",
      projectId: null,
      text: "user: Always use bun",
      createdAt: "2026-07-01T00:00:00.000Z",
    });
    expect(spooled.result).toEqual({ id: expect.any(String) });

    expect(
      await executeTestOp("set_memory_thread_state", {
        threadId: "thread-1",
        cursor: 3,
        updatedAt: "2026-07-01T00:00:01.000Z",
      }),
    ).toEqual({ routed: true, result: null });
    expect(
      getSqlite()
        .prepare(
          "SELECT mode, last_item_position FROM memory_thread_state WHERE thread_id = 'thread-1'",
        )
        .get(),
    ).toEqual({ mode: "learn", last_item_position: 3 });

    expect(
      await executeTestOp("insert_memory_dream_run", {
        run: {
          id: "dream-1",
          startedAt: "2026-07-01T00:00:00.000Z",
          finishedAt: "2026-07-01T00:01:00.000Z",
          report: "Promoted 1.",
          undo: "{}",
          undone: false,
        },
      }),
    ).toEqual({ routed: true, result: null });
    expect(
      getSqlite()
        .prepare("SELECT report_json, undone FROM memory_dream_runs WHERE id = 'dream-1'")
        .get(),
    ).toEqual({ report_json: "Promoted 1.", undone: 0 });

    expect(
      await executeTestOp("set_memory_meta", {
        key: "lastDreamAt",
        value: "now",
      }),
    ).toEqual({ routed: true, result: null });
    expect(
      getSqlite().prepare("SELECT value FROM memory_meta WHERE key = 'lastDreamAt'").get(),
    ).toEqual({ value: "now" });

    expect(
      await executeTestOp("delete_memory_entry", {
        id: "mem-1",
        deletedAt: "2026-07-02T00:00:00.000Z",
        recordTombstone: true,
      }),
    ).toEqual({ routed: true, result: null });
    expect(
      getSqlite().prepare("SELECT count(*) AS n FROM memory_entries WHERE id = 'mem-1'").get(),
    ).toEqual({ n: 0 });
    expect(
      getSqlite()
        .prepare("SELECT scope, deleted_at FROM memory_tombstones WHERE id = 'mem-1'")
        .get(),
    ).toEqual({ scope: "global", deleted_at: "2026-07-02T00:00:00.000Z" });

    expect(
      await executeTestOp("delete_memory_spool", {
        id: spooled.result.id,
      }),
    ).toEqual({ routed: true, result: null });
    expect(executeOp).toHaveBeenCalledWith("delete_memory_spool", {
      id: spooled.result.id,
    });
  });

  it("serves cached project iconDataUrl across all Rust catalog read operations in parity with TypeScript", async () => {
    const projectDir = join(tempDbDir, "poracode-repo");
    mkdirSync(join(projectDir, "public"), { recursive: true });
    writeFileSync(
      join(projectDir, "public", "app-icon.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#000"/></svg>',
      "utf8",
    );
    dbUpsertProject(
      {
        id: "project-icon",
        name: "Pora.code",
        location:
          process.platform === "win32"
            ? { kind: "windows", path: projectDir }
            : { kind: "posix", path: projectDir },
        createdAt: "2026-11-11T00:00:00.000Z",
      },
      -1,
    );
    expect(await refreshProjectIconCache(getSqlite(), dbGetProjects())).toBe(true);
    const expectedProjects = dbGetProjects();
    const expectedIconProject = expectedProjects.find((p) => p.id === "project-icon");
    expect(expectedIconProject?.iconDataUrl?.startsWith("data:image/svg+xml;base64,")).toBe(true);

    await startWriteWorker();
    expect(await readDatabaseAsync("projects", [])).toEqual(expectedProjects);
    expect(await readDatabaseAsync("legacyShellCatalog", [{ threadListLimit: 10 }])).toEqual(
      readLegacyShellCatalog({ threadListLimit: 10 }),
    );

    const pageNegotiation = parseCatalogReadNegotiation(
      new URL("http://host/api/projects?reads=bounded-v1"),
      "project-list",
    );
    const inventoryNegotiation = parseCatalogReadNegotiation(
      new URL("http://host/api/projects?reads=bounded-v1&mode=inventory"),
      "project-list",
    );
    const dummyCtx = { seq: 0, options: {} };
    const rustPage = await readDatabaseAsync("catalogProjectPage", [pageNegotiation, undefined]);
    const tsPage = buildCatalogProjectListPage(dummyCtx, pageNegotiation, undefined);
    expect(rustPage).toBe(tsPage);
    expect(rustPage).toContain(expectedIconProject!.iconDataUrl!);

    const rustInventory = await readDatabaseAsync("catalogProjectPage", [
      inventoryNegotiation,
      undefined,
    ]);
    const tsInventory = buildCatalogProjectListPage(dummyCtx, inventoryNegotiation, undefined);
    expect(rustInventory).toBe(tsInventory);

    const shellNegotiation = parseCatalogReadNegotiation(
      new URL("http://host/api/snapshot?reads=bounded-v1"),
      "shell-snapshot",
    );
    const projection = captureCatalogReadProjection(
      { seq: 4, snapshotEpoch: "epoch-test", options: { gitSummaries: () => ({}) } },
      true,
    );
    const rustShell = await readDatabaseAsync("catalogShell", [projection, shellNegotiation]);
    const tsShell = readCatalogShellSnapshotPage(projection, shellNegotiation);
    const parseShell = (body: typeof rustShell) =>
      JSON.parse(`${body.jsonPrefix},"updatedAt":"1970-01-01T00:00:00.000Z"}`) as {
        projects: unknown[];
        threads: unknown[];
      };
    const parsedRustShell = parseShell(rustShell);
    const parsedTsShell = parseShell(tsShell);
    expect(parsedRustShell).toEqual(parsedTsShell);
    expect(JSON.stringify(parsedRustShell.projects)).toBe(JSON.stringify(parsedTsShell.projects));
    expect(rustShell.jsonPrefix).toContain(expectedIconProject!.iconDataUrl!);
  });
});
