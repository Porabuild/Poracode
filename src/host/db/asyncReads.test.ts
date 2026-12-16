import { startNativeTestWriter } from "./nativeWriter.testFixtures";
import * as asyncWrites from "./asyncWrites";
import { AsyncDatabaseWrites, closeAsyncDatabaseWrites } from "./asyncWrites";
import { computeDatabaseRegistryDigest } from "./databaseRegistry";
import { HostOwnerController } from "@/backend/ownership/HostOwnerController";
import { tryResolveHostdBinary } from "@/host/hostd/HostdClient";
import {
  AsyncDatabaseReads,
  enableAsyncDatabaseReads,
  closeAsyncDatabaseReads,
} from "./asyncReads.testFixtures";
import { runRustWriterBatchSync } from "./rustWriter";
import { generateImagePreview } from "../remote/server/imagePreviewGenerator";
import { readVerifiedInlineImageRefs } from "./runtimeInlineImages";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { fork, type ChildProcess } from "node:child_process";
import { tracingChannel } from "node:diagnostics_channel";
import { join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRuntimePayloadProjectionSource,
  createToolPresentationAdapterSource,
  RUNTIME_PAYLOAD_PROJECTION_MODULE,
  TOOL_PRESENTATION_ADAPTER_MODULE,
} from "@/build/runtimePayloadProjectionSource.mjs";
import { RUST_READ_ROUTES, readDatabaseAsync, type RustReadWriter } from "./asyncReads";
import { databaseReadOperations } from "./databaseReadOperations.testFixtures";
import { closeDatabase, getSqlite, initDatabase } from "./connection";
import { LATEST_SCHEMA_VERSION } from "./migrations";
import { dbAppendUsageEvents } from "./usageEvents.testFixtures";
import { getProfileCoreStats, getProfileTokenStats } from "../profile";
import { callDatabaseRpc } from "./databaseRpc";
import { dbGetProjects, dbGetThreads } from "./projectsThreads.testFixtures";
import { dbSetState } from "./appState.testFixtures";
import { dbUpsertThread } from "./threadWrites.testFixtures";
import { dbUpsertProject } from "./projectWrites.testFixtures";
import { dbGetThreadRuntimeItems, dbReplaceThreadRuntimeItems } from "./runtimeItems";
import { dbReadThreadRuntimeItems } from "./runtimeReferenceReads.testFixtures";
import { started, delta } from "./runtimePersistence.atomic.testFixtures";
import { applyRuntimeEvents, runThreadRuntimeMutation } from "./runtimePersistenceRuntime";
import { testThread } from "./runtimeItems.testFixtures";
import { HEAD_CHARS } from "./runtimeStreamCap";
import { createSchema53PayloadOriginDatabase } from "./runtimePayloadOrigins.testFixtures";
import { CatalogCursorError } from "@/shared/remote/catalogReadContract";
import { LEGACY_READ_BUSY_CODE } from "@/shared/remote/legacyReadContract";
import { parseCatalogReadNegotiation } from "../remote/server/catalogPages";
import { DATABASE_READ_WORKER_PROTOCOL_VERSION } from "./databaseReadWorkerProtocol.testFixtures";
import { DatabaseReadUnavailableError } from "./databaseReadProtocol";
import { HistoryItemTooLargeError } from "../remote/server/historyReadBudget";
import { resolveCatalogEffectiveCaps } from "../remote/server/catalogPageBudget";
import { RuntimePersistenceController } from "./runtimePersistenceController";
import {
  RuntimePersistenceContaminatedError,
  RuntimePersistenceDegradedError,
} from "./runtimePersistenceTypes";
import { applyThreadRuntimeEventsNow } from "./runtimeItemsWriter.testFixtures";
import {
  RemoteAccessServer,
  type RemoteAccessServerOptions,
} from "../remote/RemoteAccessServer.testFixtures";
import {
  REMOTE_PROTOCOL_VERSION_HEADER,
  REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
  readRemoteImageRef,
} from "@/shared/remote";
import { stampCatalogShellPageBody } from "../remote/server/catalogShellBody";
import { resetStableUpdatedAt } from "../remote/server/stableUpdatedAt";
import {
  readImagePreviewSnapshot,
  resetImagePreviews,
  setImagePreviewGenerator,
  setImagePreviewStoreDir,
} from "../remote/server/imagePreview";

let artifacts: string;
let templateDbPath: string;
let workerPath: string;
let delayedWorkerPath: string;
let directory: string;
let dbPath: string;
const pools: AsyncDatabaseReads[] = [];

beforeAll(async () => {
  mkdirSync(resolvePath("tmp"), { recursive: true });
  artifacts = mkdtempSync(resolvePath("tmp/async-database-workers-"));
  const source = createRuntimePayloadProjectionSource(process.cwd()).source;
  const toolSource = createToolPresentationAdapterSource(process.cwd()).source;
  for (const name of ["databaseReadParityWorker.testFixtures", "databaseReadWorker.testFixtures"]) {
    const outfile = join(artifacts, name + ".cjs");
    await build({
      entryPoints: [fileURLToPath(new URL(`./${name}.ts`, import.meta.url))],
      outfile,
      // This CommonJS bundle has no import.meta. Supply its actual file URL
      // to dependencies shared with the native host's ESM source runner.
      define: { "import.meta.url": JSON.stringify(pathToFileURL(outfile).href) },
      bundle: true,
      platform: "node",
      format: "cjs",
      packages: "external",
      alias: { "@": resolvePath("src") },
      plugins: [
        {
          name: "runtime-payload-projections",
          setup(builder) {
            // The SQL parity isolate owns a read-only fixture. Route the
            // projection's deferred preview read through that same oracle.
            builder.onResolve({ filter: /asyncReads$/ }, (args) =>
              args.importer.endsWith("imageRefProjection.ts")
                ? { path: "preview-oracle", namespace: "sql-parity" }
                : undefined,
            );
            builder.onLoad({ filter: /.*/, namespace: "sql-parity" }, () => ({
              contents:
                'import {executeDatabaseRead} from "./databaseReadOperations.testFixtures";export const readDatabaseAsync=async(...args)=>executeDatabaseRead(...args);',
              loader: "ts",
              resolveDir: resolvePath("src/host/db"),
            }));
            builder.onResolve({ filter: /^poracode:runtime-payload-projections$/ }, () => ({
              path: RUNTIME_PAYLOAD_PROJECTION_MODULE,
              namespace: "runtime-projection",
            }));
            builder.onLoad({ filter: /.*/, namespace: "runtime-projection" }, () => ({
              contents: source,
              loader: "ts",
              resolveDir: process.cwd(),
            }));
            builder.onResolve({ filter: /^poracode:tool-presentation-adapters$/ }, () => ({
              path: TOOL_PRESENTATION_ADAPTER_MODULE,
              namespace: "tool-presentation-adapters",
            }));
            builder.onLoad({ filter: /.*/, namespace: "tool-presentation-adapters" }, () => ({
              contents: toolSource,
              loader: "ts",
              resolveDir: process.cwd(),
            }));
          },
        },
      ],
    });
  }
  workerPath = join(artifacts, "databaseReadParityWorker.testFixtures.cjs");
  delayedWorkerPath = join(artifacts, "databaseReadWorker.testFixtures.cjs");
  // Migrate the schema-53 fixture once; each test copies the closed database
  // into its own directory instead of rerunning every migration.
  templateDbPath = join(artifacts, "state.sqlite");
  createSchema53PayloadOriginDatabase(templateDbPath).close();
  try {
    initDatabase(templateDbPath);
  } finally {
    closeDatabase();
  }
});

afterAll(() => rmSync(artifacts, { recursive: true, force: true }));
beforeEach(() => {
  directory = mkdtempSync(resolvePath("tmp/async-database-"));
  dbPath = join(directory, "state.sqlite");
  for (const suffix of ["", "-wal", "-shm"])
    if (existsSync(templateDbPath + suffix)) copyFileSync(templateDbPath + suffix, dbPath + suffix);
  initDatabase(dbPath);
  seedProjectsAndThreads();
});

afterEach(async () => {
  await closeAsyncDatabaseReads();
  await closeAsyncDatabaseWrites();
  await Promise.all(pools.splice(0).map((reader) => reader.close()));
  resetImagePreviews();
  await setImagePreviewStoreDir(null);
  closeDatabase();
  rmSync(directory, { recursive: true, force: true });
});

function pool(path = workerPath, imagePreviews = false) {
  const reads = new AsyncDatabaseReads(dbPath, path, imagePreviews);
  pools.push(reads);
  return reads;
}

function nativeReadPids(): number[] {
  const marker = `${dbPath}.query-active`;
  if (!existsSync(marker)) return [];
  return readFileSync(marker, "utf8").trim().split("\n").filter(Boolean).map(Number);
}

function seedProjectsAndThreads() {
  dbUpsertProject(
    {
      id: "project-1",
      name: "Reads",
      location: { kind: "posix", path: directory },
      createdAt: "2026-01-01T00:00:00Z",
    },
    0,
  );
  for (const id of ["thread-1", "fast", "slow", "never"])
    dbUpsertThread({ ...testThread(), id }, 0);
}

describe("worker-backed SQLite reads", () => {
  it("reads through an IPC process that never loads SQLite or image dependencies", async () => {
    const row = {
      id: "relay-witness",
      type: "assistant_message",
      state: "completed",
      streams: { assistant_text: "read through IPC" },
    } as const;
    await dbReplaceThreadRuntimeItems("thread-1", [row]);

    const guard = join(directory, "control-dependencies.cjs");
    const witness = join(directory, "relay-replies.jsonl");
    writeFileSync(
      guard,
      `
      const {isMainThread,threadId}=require('node:worker_threads');
      if(isMainThread){
        const Module=require('node:module'),load=Module._load;
        Module._load=function(name,...rest){
          if(name==='better-sqlite3'||name==='sharp')throw Error('Heavy dependency in IPC loop: '+name);
          return load.call(this,name,...rest);
        };
        if(process.argv[1]===${JSON.stringify(workerPath)}&&typeof process.send==='function'){
          const {appendFileSync}=require('node:fs');
          let request;
          process.on('message',message=>{
            if(message?.operation==='runtimeItems'&&message.args?.[0]==='thread-1')request=message;
          });
          const send=process.send;
          process.send=function(frame,...rest){
            if(request&&frame?.kind==='result'&&frame.id===request.id){
              appendFileSync(${JSON.stringify(witness)},JSON.stringify({
                pid:process.pid,parentPid:process.ppid,entry:process.argv[1],threadId,
                operation:request.operation,args:request.args
              })+'\\n');
            }
            return send.call(this,frame,...rest);
          };
        }
      }
    `,
    );
    const previous = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `${previous ?? ""} --require=${JSON.stringify(guard)}`;
    const reads = pool();
    try {
      expect(await reads.read("runtimeItems", ["thread-1"])).toEqual([row]);
      const replies = existsSync(witness)
        ? readFileSync(witness, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as unknown)
        : [];
      expect(replies, "distinct IPC relay replied to the seeded read").toEqual([
        {
          pid: expect.any(Number),
          parentPid: process.pid,
          entry: workerPath,
          threadId: 0,
          operation: "runtimeItems",
          args: ["thread-1"],
        },
      ]);
      const [{ pid }] = replies as [{ pid: number }];
      expect(pid).toBeGreaterThan(0);
      expect(pid).not.toBe(process.pid);
    } finally {
      await reads.close();
      if (previous === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previous;
    }
  });

  it.each(["native", "worker"])(
    "persists and restores bounded history previews (%s)",
    async (mode) => {
      const reader = (previews: boolean) => {
        if (mode === "worker") {
          const reads = new AsyncDatabaseReads(dbPath, workerPath, previews, 60_000, () => null);
          pools.push(reads);
          return reads;
        }
        const writer: RustReadWriter = {
          isReady: true,
          async executeOp<T>(op: string, params: Record<string, unknown>) {
            return runRustWriterBatchSync(dbPath, [{ op, params }])[0] as T;
          },
        };
        const reads = new AsyncDatabaseReads(
          dbPath,
          "nonexistent-worker",
          previews,
          60_000,
          () => writer,
        );
        pools.push(reads);
        return reads;
      };
      const png = await sharp(randomBytes(256 * 256 * 3), {
        raw: { width: 256, height: 256, channels: 3 },
      })
        .png()
        .toBuffer();
      await dbReplaceThreadRuntimeItems("thread-1", [
        {
          id: "image-1",
          type: "tool_call",
          state: "completed",
          streams: {},
          payload: {
            name: "Read",
            status: "success",
            images: [`data:image/png;base64,${png.toString("base64")}`],
          },
        },
      ]);

      const previewHostDir = mkdtempSync(join(directory, "preview-host-"));
      const owner = await HostOwnerController.acquireHeadless(join(previewHostDir, "profile"));
      const initialized = await owner.initialize({ mode: "session-only" });
      const root = initialized.paths.baseDir;
      const { nativeProfile, generation } = initialized.lease;
      const hostdBinary = tryResolveHostdBinary();
      if (!nativeProfile || !hostdBinary) {
        await owner.close();
        throw new Error("Missing native host for image preview persistence test.");
      }
      const previewWriter = new AsyncDatabaseWrites(
        join(root, "state.sqlite"),
        hostdBinary,
        [
          "--managed-stdio-v2",
          root,
          generation,
          String(LATEST_SCHEMA_VERSION),
          computeDatabaseRegistryDigest(),
        ],
        false,
        nativeProfile.attach(generation),
      );
      try {
        await previewWriter.waitUntilReady();
      } catch (error) {
        try {
          await previewWriter.abortStartup();
        } finally {
          await owner.close();
        }
        throw error;
      }
      const writeSpy = vi
        .spyOn(asyncWrites, "getAsyncDatabaseWrites")
        .mockReturnValue(previewWriter);
      try {
        if (mode === "native") setImagePreviewGenerator(generateImagePreview);
        const previewDir = join(root, "cache", "image-previews-v1");
        await setImagePreviewStoreDir(previewDir);
        const input = { threadId: "thread-1", limit: 50 };
        const caps = resolveCatalogEffectiveCaps({});
        const reads = reader(true);
        const item = await reads.read("runtimeItem", [
          "thread-1",
          "image-1",
          { preserveExternalizedImageStubs: true },
        ]);
        expect(readVerifiedInlineImageRefs(item?.payload)?.size).toBe(
          mode === "native" ? 1 : undefined,
        );
        expect(item).not.toHaveProperty("$poracodeVerifiedImages");
        const first = await reads.read("boundedSnapshot", [
          "thread-1",
          {
            compactDetails: false,
            includeTerminalScrollback: false,
            completedTurnsLimit: 10,
            targetTimelineEntryCount: 50,
            caps,
          },
        ]);
        const payload = first.projectedDesc[0]!.payload as { images: unknown[] };
        expect(readRemoteImageRef(payload.images[0])?.preview).toBeUndefined();
        await vi.waitFor(() => expect(readImagePreviewSnapshot("thread-1")).toHaveLength(1));
        await vi.waitFor(() =>
          expect(readdirSync(previewDir).filter((name) => name.endsWith(".json"))).toHaveLength(1),
        );
        await reads.close();
        resetImagePreviews();
        if (mode === "native") setImagePreviewGenerator(generateImagePreview);
        await setImagePreviewStoreDir(previewDir);
        const replacement = reader(true);
        const next = JSON.parse(
          await replacement.read("boundedItems", [input, caps, undefined, false]),
        );
        expect(readRemoteImageRef(next.items[0].payload.images[0])?.preview).toMatch(
          /^data:image\/jpeg;base64,/,
        );
        const headless = reader(false);
        const without = JSON.parse(
          await headless.read("boundedItems", [input, caps, undefined, false]),
        );
        expect(readRemoteImageRef(without.items[0].payload.images[0])?.preview).toBeUndefined();
      } finally {
        resetImagePreviews();
        await setImagePreviewStoreDir(null);
        writeSpy.mockRestore();
        try {
          await previewWriter.close();
        } finally {
          await owner.close();
        }
      }
    },
  );
  it("keeps shell response bytes stable after a read process is replaced", async () => {
    resetStableUpdatedAt();
    const negotiation = parseCatalogReadNegotiation(
      new URL("http://host/api/snapshot?reads=bounded-v1&threadLimit=1"),
      "shell-snapshot",
    );
    const projection = { seq: 7, gitSummaries: {} };
    const firstReader = pool();
    const first = stampCatalogShellPageBody(
      await firstReader.read("catalogShell", [projection, negotiation]),
    );
    await firstReader.close();
    const replacement = pool();
    const next = stampCatalogShellPageBody(
      await replacement.read("catalogShell", [projection, negotiation]),
    );
    expect(next).toBe(first);
  });

  it("preserves legacy admission while foreground HTTP history and Stop remain available", async () => {
    enableAsyncDatabaseReads(dbPath, delayedWorkerPath);
    const callSupervisor = vi.fn<RemoteAccessServerOptions["callSupervisor"]>(
      async () => ({}) as never,
    );
    const server = new RemoteAccessServer({
      appVersion: "test",
      identity: { desktopId: "async-reads", label: "Async reads" },
      host: "127.0.0.1",
      port: 0,
      webSocketHeartbeatIntervalMs: 0,
      truncateThreadRuntime: () => {},
      callSupervisor,
    });
    try {
      const info = await server.start();
      const credential = new URLSearchParams(new URL(info.pairingUrl).hash.slice(1)).get("token");
      const pairing = await fetch(new URL("/oauth/token", info.httpBaseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          grantType: "pairing-token",
          credential,
          scopes: ["session:read", "session:operate"],
          client: { label: "Async read test", deviceType: "mobile" },
        }),
      });
      expect(pairing.ok).toBe(true);
      const { accessToken } = (await pairing.json()) as { accessToken: string };
      const headers = {
        authorization: `Bearer ${accessToken}`,
        [REMOTE_PROTOCOL_VERSION_HEADER]: REMOTE_PROTOCOL_VERSION_HEADER_VALUE,
      };
      const shellUrl = new URL("/api/snapshot?reads=bounded-v1&threadLimit=1", info.httpBaseUrl);
      const initialShell = await fetch(shellUrl, { headers });
      expect(initialShell.status).toBe(200);
      const shellEtag = initialShell.headers.get("etag");
      expect(shellEtag).not.toBeNull();
      await initialShell.arrayBuffer();
      writeFileSync(`${dbPath}.hold-slow-query`, "hold until foreground requests finish");
      let slowFinished = false;
      const slow = fetch(new URL("/api/threads/slow/history", info.httpBaseUrl), {
        headers,
      })
        .then(async (response) => {
          await response.arrayBuffer();
          return response.status;
        })
        .finally(() => {
          slowFinished = true;
        });
      void slow.catch(() => undefined);
      await vi.waitFor(() => expect(existsSync(`${dbPath}.slow-query-active`)).toBe(true));
      const refusedLegacy = await fetch(new URL("/api/threads/fast/history", info.httpBaseUrl), {
        headers,
      });
      expect(refusedLegacy.status).toBe(503);
      expect(refusedLegacy.headers.get("retry-after")).toBe("1");
      expect(await refusedLegacy.json()).toMatchObject({ error: { code: LEGACY_READ_BUSY_CODE } });
      const fast = await fetch(
        new URL("/api/threads/fast/history?reads=bounded-v1", info.httpBaseUrl),
        { headers },
      );
      expect(fast.status).toBe(200);
      expect(((await fast.json()) as { thread: { id: string } }).thread.id).toBe("fast");
      const unchangedShell = await fetch(shellUrl, {
        headers: { ...headers, "if-none-match": shellEtag! },
      });
      expect(unchangedShell.status).toBe(304);
      await unchangedShell.arrayBuffer();
      const stop = await fetch(new URL("/api/threads/fast/interrupt", info.httpBaseUrl), {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ reason: "user" }),
      });
      expect(stop.ok).toBe(true);
      expect(callSupervisor).toHaveBeenCalledWith(
        "interruptThread",
        expect.objectContaining({ threadId: "fast" }),
      );
      expect(slowFinished).toBe(false);
      rmSync(`${dbPath}.hold-slow-query`);
      expect(await slow).toBe(200);
    } finally {
      rmSync(`${dbPath}.hold-slow-query`, { force: true });
      await server.dispose();
    }
  });

  it("retires a native query when its host IPC disconnects", async () => {
    const child = fork(delayedWorkerPath, [], {
      execArgv: [],
      serialization: "advanced",
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    let diagnostic = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      diagnostic = (diagnostic + chunk.toString()).slice(-8192);
    });
    const messages: unknown[] = [];
    child.on("message", (frame: unknown) => messages.push(frame));
    child.on("error", (error) => {
      diagnostic += error.message;
    });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const ready = { kind: "ready", version: DATABASE_READ_WORKER_PROTOCOL_VERSION };
    try {
      child.send({ kind: "initialize", version: DATABASE_READ_WORKER_PROTOCOL_VERSION, dbPath });
      await vi.waitFor(() => expect(messages).toStrictEqual([ready]), {
        timeout: 4_000,
      });
      child.send({
        version: DATABASE_READ_WORKER_PROTOCOL_VERSION,
        id: 1,
        operation: "runtimeItems",
        args: ["never"],
      });
      await vi.waitFor(() => expect(nativeReadPids(), "native SQLite entry").toEqual([child.pid]), {
        timeout: 4_000,
      });
      expect(messages).toStrictEqual([ready]);
      child.disconnect();
      await vi.waitFor(
        () =>
          expect([child.exitCode, child.signalCode]).toEqual(
            process.platform === "win32" ? [1, null] : [null, "SIGKILL"],
          ),
        { timeout: 2_000 },
      );
      await exited;
      expect(messages).toStrictEqual([ready]);
    } catch (error) {
      if (diagnostic.trim()) throw new Error(diagnostic, { cause: error });
      throw error;
    } finally {
      child.kill("SIGKILL");
      // A failed spawn has no PID and may emit only error and close.
      if (child.pid !== undefined) await exited;
      child.stderr?.destroy();
    }
  });

  it("refuses a held read contaminated during its await without blocking another thread", async () => {
    const controller = new RuntimePersistenceController({
      write: applyThreadRuntimeEventsNow,
      bounds: { maxPendingEventsPerThread: 1 },
      capacityRelief: false,
      flushIntervalMs: 60_000,
    });
    try {
      const token = controller.beginFence("slow");
      expect((await controller.flushFence(token)).kind).toBe("committed");
      const deferred = Promise.withResolvers<string>();
      const reading = controller.readFencedAsync(token, () => deferred.promise);
      controller.admit("slow", [started("slow", "later")]);
      controller.admit("slow", [started("slow", "overflow")]);
      deferred.resolve("old prefix");
      await expect(reading).rejects.toBeInstanceOf(RuntimePersistenceContaminatedError);
      expect(token.released).toBe(true);
      const other = controller.beginFence("fast");
      expect((await controller.flushFence(other)).kind).toBe("committed");
      expect(await controller.readFencedAsync(other, () => "other thread")).toBe("other thread");
    } finally {
      controller.stopTimers();
    }
  });

  it("refuses a worker result after its runtime fence expires", async () => {
    const controller = new RuntimePersistenceController({
      write: applyThreadRuntimeEventsNow,
      fenceMaxHoldMs: 20,
    });
    try {
      const token = controller.beginFence("slow");
      expect((await controller.flushFence(token)).kind).toBe("committed");
      const deferred = Promise.withResolvers<string>();
      const reading = controller.readFencedAsync(token, () => deferred.promise);
      await new Promise((resolve) => setTimeout(resolve, 40));
      deferred.resolve("stale result");
      await expect(reading).rejects.toBeInstanceOf(RuntimePersistenceDegradedError);
      expect(token.released).toBe(true);
      expect(controller.accessWaiterCount()).toBe(0);
    } finally {
      controller.stopTimers();
    }
  });
  it("serves another thread and host continuations while one SQLite read is blocked", async () => {
    const reads = pool(delayedWorkerPath);
    const item = { type: "assistant_message", state: "completed" } as const;
    const fastRow = { ...item, id: "fast", streams: { assistant_text: "fast" } };
    const slowRow = { ...item, id: "slow", streams: { assistant_text: "slow" } };
    await dbReplaceThreadRuntimeItems("fast", [fastRow]);
    await dbReplaceThreadRuntimeItems("slow", [slowRow]);

    const holdPath = `${dbPath}.hold-slow-query`;
    const activePath = `${dbPath}.slow-query-active`;
    writeFileSync(holdPath, "hold until the parallel read finishes");
    let fastRequested = false;
    function readFailure(reader: "slow" | "fast", cause: unknown): Error {
      return new Error(
        `The ${reader} SQLite read failed (slow query active: ${existsSync(activePath)}, hold present: ${existsSync(holdPath)}, fast read requested: ${fastRequested}).`,
        { cause },
      );
    }
    // The held read starts the first worker on this lazy pool.
    const slow = reads.read("runtimeItems", ["slow"]);
    const prematureSlow = slow.then(
      () => {
        throw new Error("The slow SQLite read returned before the hold was released");
      },
      (cause: unknown) => {
        throw readFailure("slow", cause);
      },
    );
    const active = vi.waitUntil(() => existsSync(activePath) || !existsSync(holdPath), {
      timeout: 5_000,
    });
    try {
      await Promise.race([active, prematureSlow]);
      let hostContinued = false;
      const continuation = setImmediate(() => {
        hostContinued = true;
      });
      try {
        fastRequested = true;
        const fast = reads.read("runtimeItems", ["fast"]).then(
          (items) => {
            expect(hostContinued, "host continuation before fast read completion").toBe(true);
            return items;
          },
          (cause: unknown) => {
            throw readFailure("fast", cause);
          },
        );
        expect(await Promise.race([fast, prematureSlow])).toEqual([fastRow]);
        expect(existsSync(holdPath)).toBe(true);
      } finally {
        clearImmediate(continuation);
      }
    } finally {
      rmSync(holdPath, { force: true });
      await Promise.allSettled([active, slow]);
    }
    const slowResult = await slow.catch((cause: unknown) => {
      throw readFailure("slow", cause);
    });
    expect(slowResult).toEqual([slowRow]);
  });

  it("keeps later runtime writes and same-thread mutations outside a worker's pinned prefix", async () => {
    enableAsyncDatabaseReads(dbPath, delayedWorkerPath);
    await Promise.all(Array.from({ length: 2 }, () => readDatabaseAsync("runtimeItems", ["fast"])));
    applyRuntimeEvents("slow", [started("slow", "first"), delta("slow", "prefix", "first")]);
    writeFileSync(`${dbPath}.hold-slow-query`, "hold until the parallel read finishes");
    const reading = dbGetThreadRuntimeItems("slow");
    void reading.catch(() => undefined);
    // The public read pins synchronously, before its first await.
    applyRuntimeEvents("slow", [delta("slow", ":later", "first")]);
    let mutated = false;
    const mutation = runThreadRuntimeMutation("slow", "truncate", () => {
      mutated = true;
    });
    try {
      await vi.waitFor(() => expect(existsSync(`${dbPath}.slow-query-active`)).toBe(true));
      expect(await dbGetThreadRuntimeItems("fast")).toEqual([]);
      expect(mutated).toBe(false);
    } finally {
      rmSync(`${dbPath}.hold-slow-query`, { force: true });
    }
    const items = await reading;
    expect(items[0]?.streams.assistant_text).toBe("prefix");
    await mutation;
    expect(mutated).toBe(true);
    expect((await dbGetThreadRuntimeItems("slow"))[0]?.streams.assistant_text).toBe("prefix:later");
  });

  it("bounds read admission and joins active and queued reads on close", async () => {
    const reads = pool(delayedWorkerPath);
    const children: ChildProcess[] = [];
    const closed: ChildProcess[] = [];
    const childClosures: Promise<void>[] = [];
    const settlements: Promise<void>[] = [];
    let active: PromiseSettledResult<unknown>[] | undefined;
    let queued: PromiseSettledResult<unknown>[] | undefined;
    const spawned = tracingChannel<{ process?: ChildProcess }>("child_process.spawn");
    const observer = {
      end({ process: child }: { process?: ChildProcess }) {
        if (child?.spawnargs.includes(delayedWorkerPath)) {
          children.push(child);
          childClosures.push(
            new Promise<void>((resolve) =>
              child.once("close", () => {
                closed.push(child);
                resolve();
              }),
            ),
          );
        }
      },
    };
    try {
      spawned.subscribe(observer);
      try {
        settlements.push(
          Promise.allSettled([
            reads.read("runtimeItems", ["never"]),
            reads.read("runtimeItems", ["never"]),
          ]).then((outcomes) => {
            active = outcomes;
          }),
        );
      } finally {
        spawned.unsubscribe(observer);
      }
      expect(children).toHaveLength(2);
      await vi.waitFor(
        () => {
          expect(nativeReadPids().sort(), "both workers entered native SQLite").toEqual(
            children.map((child) => child.pid).sort(),
          );
        },
        { timeout: 4_000 },
      );

      settlements.push(
        Promise.allSettled(
          Array.from({ length: 62 }, () => reads.read("runtimeItems", ["fast"])),
        ).then((outcomes) => {
          queued = outcomes;
        }),
      );
      const excess = reads.read("runtimeItems", ["fast"]);
      await expect(excess).rejects.toBeInstanceOf(DatabaseReadUnavailableError);
      await expect(excess).rejects.toThrow("Database read capacity is unavailable.");
      await reads.close();
      expect(closed.map((child) => child.pid).sort(), "child processes joined by close").toEqual(
        children.map((child) => child.pid).sort(),
      );
      const rejection = {
        status: "rejected",
        reason: new DatabaseReadUnavailableError("Database reader is closing."),
      };
      expect(active).toStrictEqual(Array.from({ length: 2 }, () => rejection));
      expect(queued).toStrictEqual(Array.from({ length: 62 }, () => rejection));
      expect(reads.hasPendingReads).toBe(false);
      await expect(reads.read("runtimeItems", ["fast"])).rejects.toBeInstanceOf(
        DatabaseReadUnavailableError,
      );
    } finally {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
      await Promise.all(childClosures);
      await reads.close();
      await Promise.all(settlements);
    }
  });

  it("terminates a timed-out query and keeps the reader usable for other threads", async () => {
    const reads = pool(delayedWorkerPath);
    await expect(reads.read("runtimeItems", ["never"])).rejects.toBeInstanceOf(
      DatabaseReadUnavailableError,
    );
    expect(await reads.read("runtimeItems", ["fast"])).toEqual([]);
  });

  it("refuses an old worker protocol without a synchronous fallback", async () => {
    const stalePath = join(directory, "old-worker.cjs");
    writeFileSync(stalePath, "process.send({kind:'ready',version:2});");
    await expect(pool(stalePath).read("runtimeItems", ["thread-1"])).rejects.toThrow(
      "protocol is incompatible",
    );
  });

  it("refuses version 2 initialization before opening the database reader", async () => {
    const child = fork(workerPath, [], {
      execArgv: [],
      serialization: "advanced",
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    const messages: unknown[] = [];
    child.on("message", (message: unknown) => messages.push(message));
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    try {
      child.send({ kind: "initialize", version: 2, dbPath });
      await exited;
      expect(messages).toEqual([]);
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
  });

  it("refuses malformed worker frames without throwing from the host message handler", async () => {
    const invalidPath = join(directory, "invalid-worker.cjs");
    writeFileSync(invalidPath, "process.send(null);");
    await expect(pool(invalidPath).read("runtimeItems", ["fast"])).rejects.toBeInstanceOf(
      DatabaseReadUnavailableError,
    );
  });

  it("preserves typed cursor and byte-budget refusals across the worker boundary", async () => {
    const reads = pool();
    const negotiation = parseCatalogReadNegotiation(
      new URL("http://host/api/threads?reads=bounded-v1"),
      "thread-list",
    );
    await expect(
      reads.read("catalogThreadPage", [{ seq: 0, gitSummaries: {} }, negotiation, "invalid"]),
    ).rejects.toBeInstanceOf(CatalogCursorError);
    await dbReplaceThreadRuntimeItems("thread-1", [
      {
        id: "large",
        type: "assistant_message",
        state: "completed",
        streams: { assistant_text: "x".repeat(4096) },
      },
    ]);
    await expect(
      reads.read("boundedItems", [
        { threadId: "thread-1", limit: 50 },
        resolveCatalogEffectiveCaps({ maxBytes: 100 }),
        undefined,
        false,
      ]),
    ).rejects.toBeInstanceOf(HistoryItemTooLargeError);
  });

  it("rejects future schema versions without migrating or changing the owner's data", async () => {
    getSqlite().prepare("UPDATE app_state SET value = '999' WHERE key = 'schema_version'").run();
    await expect(pool().read("runtimeItems", ["thread-1"])).rejects.toBeInstanceOf(
      DatabaseReadUnavailableError,
    );
    expect(
      getSqlite().prepare("SELECT value FROM app_state WHERE key = 'schema_version'").get(),
    ).toEqual({ value: "999" });
  });

  it("starts a warm worker before the first read when warmed", async () => {
    // Each forked worker records its pid before loading the worker module.
    const spawns = join(directory, "spawns.txt");
    const recorder = join(directory, "record-spawn.cjs");
    writeFileSync(
      recorder,
      `if(require('node:worker_threads').isMainThread)require('node:fs').appendFileSync(${JSON.stringify(spawns)}, process.pid + '\\n');`,
    );
    const countSpawns = () =>
      existsSync(spawns) ? readFileSync(spawns, "utf8").trim().split("\n").length : 0;
    const previous = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `${previous ?? ""} --require=${JSON.stringify(recorder)}`;
    try {
      const reads = pool();
      reads.warm();
      await vi.waitFor(() => expect(countSpawns()).toBe(1), { timeout: 10_000 });
      expect(await reads.read("runtimeItems", ["thread-1"])).toEqual(
        dbReadThreadRuntimeItems("thread-1"),
      );
      expect(countSpawns()).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previous;
    }
  });

  it("retires all workers once reads go quiet and scales up for a burst", async () => {
    const spawns = join(directory, "spawns.txt");
    const recorder = join(directory, "record-spawn.cjs");
    writeFileSync(
      recorder,
      `if(require('node:worker_threads').isMainThread)require('node:fs').appendFileSync(${JSON.stringify(spawns)}, process.pid + '\\n');`,
    );
    const pids = () =>
      existsSync(spawns) ? readFileSync(spawns, "utf8").trim().split("\n").map(Number) : [];
    const alive = () =>
      pids().filter((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      });
    const previous = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `${previous ?? ""} --require=${JSON.stringify(recorder)}`;
    try {
      const reads = new AsyncDatabaseReads(dbPath, workerPath, false, 100);
      pools.push(reads);
      reads.warm();
      await vi.waitFor(() => expect(pids()).toHaveLength(1), { timeout: 10_000 });
      await vi.waitFor(() => expect(alive()).toHaveLength(0), { timeout: 10_000 });

      const expected = dbReadThreadRuntimeItems("thread-1");
      await expect(
        Promise.all([
          reads.read("runtimeItems", ["thread-1"]),
          reads.read("runtimeItems", ["thread-1"]),
        ]),
      ).resolves.toEqual([expected, expected]);
      await vi.waitFor(() => expect(pids()).toHaveLength(3), { timeout: 10_000 });
      await vi.waitFor(() => expect(alive()).toHaveLength(0), { timeout: 10_000 });
      expect(await reads.read("runtimeItems", ["thread-1"])).toEqual(expected);
      expect(pids()).toHaveLength(4);
    } finally {
      if (previous === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previous;
    }
  });

  it("serves app state from the native owner even when the worker fixture cannot start", async () => {
    enableAsyncDatabaseReads(dbPath, join(directory, "missing-worker.cjs"));
    dbSetState("window-bounds", '{"width":1200}');
    await startNativeTestWriter(dbPath);
    try {
      expect(await callDatabaseRpc({ name: "dbGetState", payload: "window-bounds" })).toBe(
        '{"width":1200}',
      );
    } finally {
      await closeAsyncDatabaseWrites();
    }
  });

  it("refuses ownerless managed reads even with a local SQLite connection", async () => {
    await expect(readDatabaseAsync("runtimeItems", ["fast"])).rejects.toBeInstanceOf(
      DatabaseReadUnavailableError,
    );
    await expect(
      callDatabaseRpc({ name: "dbGetTraySnapshot", payload: {} }),
    ).rejects.toBeInstanceOf(DatabaseReadUnavailableError);
  });

  describe("reads from a real schema-53 upgrade", () => {
    function recreateSchema53Fixture() {
      closeDatabase();
      for (const suffix of ["", "-wal", "-shm"]) rmSync(dbPath + suffix, { force: true });
      return createSchema53PayloadOriginDatabase(dbPath);
    }

    it("builds cold profile rollups off the owner from an upgraded database and appends incrementally", async () => {
      recreateSchema53Fixture().close();
      initDatabase(dbPath);
      await startNativeTestWriter(dbPath);
      seedProjectsAndThreads();
      const now = Date.now();
      dbAppendUsageEvents([
        { ts: now, kind: "turn", provider: "codex:work", value: 1000 },
        // Legacy token rows remain valid after the profile loading upgrade.
        { ts: now, kind: "tokens", provider: "codex:work", value: 500 },
      ]);
      enableAsyncDatabaseReads(dbPath, workerPath);
      const prepare = vi.spyOn(getSqlite(), "prepare");
      try {
        const [core, tokens] = await Promise.all([
          getProfileCoreStats({ utcOffsetMinutes: 0 }),
          getProfileTokenStats({ utcOffsetMinutes: 0 }),
        ]);
        expect(core.totals.totalPrompts).toBe(1);
        expect(tokens.lifetimeTokens).toBe(500);
        expect(prepare.mock.calls.some(([sql]) => String(sql).includes("SELECT ts, kind"))).toBe(
          false,
        );

        dbAppendUsageEvents([
          { ts: now, kind: "turn", provider: "codex:work", value: 2000 },
          { ts: now, kind: "tokens", provider: "codex:work", value: 700 },
        ]);
        expect((await getProfileCoreStats({ utcOffsetMinutes: 0 })).totals.totalPrompts).toBe(2);
        expect((await getProfileTokenStats({ utcOffsetMinutes: 0 })).lifetimeTokens).toBe(1200);
        expect(prepare.mock.calls.some(([sql]) => String(sql).includes("FROM usage_events"))).toBe(
          false,
        );
      } finally {
        prepare.mockRestore();
      }
    });

    it("reads upgraded existing history and leaves command receipts unchanged", async () => {
      const schemaVersion = "SELECT value FROM app_state WHERE key = 'schema_version'";
      const legacy = recreateSchema53Fixture();
      try {
        expect(legacy.prepare(schemaVersion).get()).toEqual({ value: "53" });
        expect(
          legacy
            .prepare(
              "SELECT item_id FROM thread_runtime_items WHERE thread_id = ? ORDER BY position",
            )
            .all("thread-1"),
        ).toEqual([{ item_id: "growing" }, { item_id: "tail-item" }]);
      } finally {
        legacy.close();
      }

      // Upgrade the fixture through the normal owning writer.
      const owner = initDatabase(dbPath);
      expect(owner.prepare(schemaVersion).get()).toEqual({ value: String(LATEST_SCHEMA_VERSION) });

      // Startup reconciles interrupted receipts. Insert a live receipt after startup
      // so this checks that opening and reading through the worker leaves it alone.
      const now = Date.now();
      owner
        .prepare(
          "INSERT INTO remote_command_receipts (command_id, route, state, response, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("receipt", "thread-command", "in_progress", null, now, now);

      // The worker assembles the stored head block and elided chunk tail.
      expect(await pool().read("runtimeItems", ["thread-1"])).toStrictEqual([
        {
          id: "growing",
          type: "assistant_message",
          state: "updated",
          parentItemId: "parent-1",
          payload: {
            summary: { added: 0, removed: 0 },
            source: "+first\r\n---literal\r\n🙂",
            unknown: { retained: true },
          },
          streams: {
            assistant_text:
              "s".repeat(HEAD_CHARS - 3) +
              "🙂\n[... poracode elided 20 characters of earlier output ...]\ntail\n",
            reasoning_text: "",
            command_output: "old-head\r\nhead🙂\ud800",
          },
        },
        {
          id: "tail-item",
          type: "assistant_message",
          state: "started",
          payload: {},
          streams: {},
        },
      ]);
      expect(
        owner
          .prepare(
            "SELECT route, state, response, created_at, updated_at FROM remote_command_receipts WHERE command_id = ?",
          )
          .get("receipt"),
      ).toEqual({
        route: "thread-command",
        state: "in_progress",
        response: null,
        created_at: now,
        updated_at: now,
      });
      expect(owner.prepare(schemaVersion).get()).toEqual({ value: String(LATEST_SCHEMA_VERSION) });
    });
  });
});

describe("Rust-writer-backed reads", () => {
  function rustWriter(
    executeOp: (op: string, params: Record<string, unknown>) => Promise<unknown>,
  ): RustReadWriter {
    return { isReady: true, executeOp } as unknown as RustReadWriter;
  }

  it("serves catalog, state, tray, and schedule reads without a Node read worker", async () => {
    const spawns: string[] = [];
    const spawned = tracingChannel<{ process?: ChildProcess }>("child_process.spawn");
    const observer = {
      end({ process: child }: { process?: ChildProcess }) {
        if (child) spawns.push(child.spawnargs.join(" "));
      },
    };
    const executeOp = vi.fn<(op: string, params: Record<string, unknown>) => Promise<unknown>>(
      async (op: string) => {
        switch (op) {
          case "read_projects":
            return [{ id: "project-1", name: "Reads" }];
          case "read_threads":
            return [{ id: "thread-1" }];
          case "read_state_keys":
            return { "window-bounds": '{"width":1200}', missing: null };
          case "read_tray_snapshot":
            return {
              projects: [{ id: "project-1", name: "Reads" }],
              threads: [],
            };
          case "read_schedules":
            return [];
          default:
            throw new Error(`Unexpected Rust read op: ${op}`);
        }
      },
    );
    const reads = new AsyncDatabaseReads(
      dbPath,
      join(directory, "missing-worker.cjs"),
      false,
      60_000,
      () => rustWriter(executeOp),
    );
    pools.push(reads);
    spawned.subscribe(observer);
    try {
      expect(await reads.read("projects", [])).toEqual([{ id: "project-1", name: "Reads" }]);
      expect(await reads.read("threads", [])).toEqual([{ id: "thread-1" }]);
      expect(await reads.read("state", ["window-bounds"])).toBe('{"width":1200}');
      expect(await reads.read("state", ["missing"])).toBeNull();
      expect(
        await reads.readTraySnapshot(() => {
          throw new Error("tray must come from the Rust writer");
        }),
      ).toEqual({
        projects: [{ id: "project-1", name: "Reads" }],
        threads: [],
      });
      expect(
        await reads.readSchedules(() => {
          throw new Error("schedules must come from the Rust writer");
        }),
      ).toEqual([]);
    } finally {
      spawned.unsubscribe(observer);
    }
    expect(spawns).toEqual([]);
    expect(executeOp.mock.calls).toEqual([
      ["read_projects", {}],
      ["read_threads", {}],
      ["read_state_keys", { keys: ["window-bounds"] }],
      ["read_state_keys", { keys: ["missing"] }],
      ["read_tray_snapshot", {}],
      ["read_schedules", {}],
    ]);
    expect(reads.hasPendingReads).toBe(false);
  });

  it("serves thread metadata and prompt-index reads through the writer", async () => {
    const executeOp = vi.fn<(op: string, params: Record<string, unknown>) => Promise<unknown>>(
      async (op: string) => {
        switch (op) {
          case "read_thread_runtime_cursor":
            return 7;
          case "read_completed_turns":
            return [{ startedAt: "s", endedAt: "e", anchorItemId: null }];
          case "read_context_usage":
            return { usedTokens: 1200, maxTokens: 20000 };
          case "read_token_usage":
            return { version: 1, members: [] };
          case "read_prompt_index":
            return { prompts: [], truncated: false };
          default:
            throw new Error(`Unexpected Rust read op: ${op}`);
        }
      },
    );
    const spawns: string[] = [];
    const spawned = tracingChannel<{ process?: ChildProcess }>("child_process.spawn");
    const observer = {
      end({ process: child }: { process?: ChildProcess }) {
        if (child) spawns.push(child.spawnargs.join(" "));
      },
    };
    const reads = new AsyncDatabaseReads(
      dbPath,
      join(directory, "missing-worker.cjs"),
      false,
      60_000,
      () => rustWriter(executeOp),
    );
    pools.push(reads);
    spawned.subscribe(observer);
    try {
      expect(await reads.read("runtimeCursor", ["thread-1"])).toBe(7);
      expect(await reads.read("completedTurns", ["thread-1"])).toEqual([
        { startedAt: "s", endedAt: "e", anchorItemId: null },
      ]);
      expect(await reads.read("contextUsage", ["thread-1"])).toEqual({
        usedTokens: 1200,
        maxTokens: 20000,
      });
      expect(await reads.read("tokenUsage", ["thread-1"])).toEqual({ version: 1, members: [] });
      expect(await reads.read("promptIndex", ["thread-1"])).toEqual({
        prompts: [],
        truncated: false,
      });
      expect(await reads.read("promptIndex", ["thread-1", 5])).toEqual({
        prompts: [],
        truncated: false,
      });
    } finally {
      spawned.unsubscribe(observer);
    }
    expect(spawns).toEqual([]);
    expect(executeOp.mock.calls).toEqual([
      ["read_thread_runtime_cursor", { threadId: "thread-1" }],
      ["read_completed_turns", { threadId: "thread-1" }],
      ["read_context_usage", { threadId: "thread-1" }],
      ["read_token_usage", { threadId: "thread-1" }],
      ["read_prompt_index", { threadId: "thread-1" }],
      ["read_prompt_index", { threadId: "thread-1", maxPrompts: 5 }],
    ]);
    expect(reads.hasPendingReads).toBe(false);
  });

  it("serves thread pages and runtime history through the writer", async () => {
    const executeOp = vi.fn<(op: string, params: Record<string, unknown>) => Promise<unknown>>(
      async (op: string) => {
        switch (op) {
          case "read_threads_page":
            return { threads: [{ id: "thread-1" }], nextCursor: "tp1.cursor" };
          case "read_legacy_thread_catalog":
            return { threads: [{ id: "thread-1" }], nextCursor: null, summaries: {} };
          case "read_thread_open_request_items":
          case "read_thread_runtime_items":
            return [];
          case "read_thread_runtime_items_after":
            return [];
          case "read_thread_runtime_item":
            return null;
          case "read_latest_thread_goal":
            return null;
          case "read_thread_conversation_page":
            return { items: [], nextCursor: null };
          default:
            throw new Error(`Unexpected Rust read op: ${op}`);
        }
      },
    );
    const spawns: string[] = [];
    const spawned = tracingChannel<{ process?: ChildProcess }>("child_process.spawn");
    const observer = {
      end({ process: child }: { process?: ChildProcess }) {
        if (child) spawns.push(child.spawnargs.join(" "));
      },
    };
    const reads = new AsyncDatabaseReads(
      dbPath,
      join(directory, "missing-worker.cjs"),
      false,
      60_000,
      () => rustWriter(executeOp),
    );
    pools.push(reads);
    spawned.subscribe(observer);
    try {
      expect(await reads.read("threadsPage", [{ limit: 2 }])).toEqual({
        threads: [{ id: "thread-1" }],
        nextCursor: "tp1.cursor",
      });
      expect(await reads.read("legacyThreadCatalog", [{ limit: 2 }])).toEqual({
        threads: [{ id: "thread-1" }],
        nextCursor: null,
        summaries: {},
      });
      expect(await reads.read("openRequestItems", ["thread-1"])).toEqual([]);
      expect(await reads.read("runtimeItems", ["thread-1"])).toEqual([]);
      expect(await reads.read("runtimeItemsAfter", ["thread-1", 5])).toEqual([]);
      expect(await reads.read("runtimeItem", ["thread-1", "item-1"])).toBeNull();
      expect(
        await reads.read("runtimeItem", ["thread-1", "item-1", { includeStreams: false }]),
      ).toBeNull();
      expect(await reads.read("latestGoal", ["thread-1"])).toBeNull();
      expect(await reads.read("conversationPage", ["thread-1", undefined, 20])).toEqual({
        items: [],
        nextCursor: null,
      });
      expect(await reads.read("conversationPage", ["thread-1", 3, 20])).toEqual({
        items: [],
        nextCursor: null,
      });
    } finally {
      spawned.unsubscribe(observer);
    }
    expect(spawns).toEqual([]);
    expect(executeOp.mock.calls).toEqual([
      ["read_threads_page", { query: { limit: 2 } }],
      ["read_legacy_thread_catalog", { query: { limit: 2 } }],
      ["read_thread_open_request_items", { threadId: "thread-1" }],
      ["read_thread_runtime_items", { threadId: "thread-1" }],
      ["read_thread_runtime_items_after", { threadId: "thread-1", cursor: 5 }],
      ["read_thread_runtime_item", { threadId: "thread-1", itemId: "item-1" }],
      [
        "read_thread_runtime_item",
        { threadId: "thread-1", itemId: "item-1", options: { includeStreams: false } },
      ],
      ["read_latest_thread_goal", { threadId: "thread-1" }],
      ["read_thread_conversation_page", { threadId: "thread-1", limit: 20 }],
      ["read_thread_conversation_page", { threadId: "thread-1", beforePosition: 3, limit: 20 }],
    ]);
    expect(reads.hasPendingReads).toBe(false);
  });

  it("serves timeline pages, snapshots, search, and profile projections through the writer", async () => {
    const searchQuery = { version: "1" as const, query: "hello" };
    const executeOp = vi.fn<(op: string, params: Record<string, unknown>) => Promise<unknown>>(
      async (op: string) => {
        switch (op) {
          case "read_thread_runtime_page":
            return { items: [{ id: "item-1" }], nextCursor: 4 };
          case "read_committed_runtime_snapshot":
            return {
              runtimePage: null,
              runtimeItems: [],
              latestGoal: null,
              completedTurns: [],
              contextUsage: null,
              terminalScrollback: "tail",
            };
          case "read_conversation_search":
            return {
              version: 1,
              entries: [],
              nextCursor: null,
              indexing: false,
            };
          case "read_profile_core_stats":
            return { todayIndex: 100, providers: [{ key: "claude", count: 2 }] };
          case "read_profile_token_stats":
            return { todayIndex: 100, lifetimeTokens: 500 };
          default:
            throw new Error(`Unexpected Rust read op: ${op}`);
        }
      },
    );
    const reads = new AsyncDatabaseReads(
      dbPath,
      join(directory, "missing-worker.cjs"),
      false,
      60_000,
      () => rustWriter(executeOp),
    );
    pools.push(reads);
    expect(await reads.read("runtimePage", ["thread-1", undefined, 10, 40])).toEqual({
      items: [{ id: "item-1" }],
      nextCursor: 4,
    });
    expect(await reads.read("runtimePage", ["thread-1", 7, 10])).toEqual({
      items: [{ id: "item-1" }],
      nextCursor: 4,
    });
    expect(await reads.read("runtimeSnapshot", ["thread-1", {}])).toEqual({
      runtimePage: null,
      runtimeItems: [],
      latestGoal: null,
      completedTurns: [],
      contextUsage: null,
      terminalScrollback: "tail",
    });
    expect(await reads.read("conversationSearch", [searchQuery])).toEqual({
      version: 1,
      entries: [],
      nextCursor: null,
      indexing: false,
    });
    expect(await reads.read("profileCoreStats", [60, 100])).toEqual({
      todayIndex: 100,
      providers: [{ key: "claude", count: 2 }],
    });
    expect(await reads.read("profileTokenStats", [60, 100])).toEqual({
      todayIndex: 100,
      lifetimeTokens: 500,
    });
    expect(reads.hasPendingReads).toBe(false);

    expect(executeOp.mock.calls).toEqual([
      [
        "read_thread_runtime_page",
        { threadId: "thread-1", limit: 10, targetTimelineEntryCount: 40 },
      ],
      ["read_thread_runtime_page", { threadId: "thread-1", beforePosition: 7, limit: 10 }],
      ["read_committed_runtime_snapshot", { threadId: "thread-1", options: {} }],
      ["read_conversation_search", { query: searchQuery }],
      ["read_profile_core_stats", { offset: 60, todayIndex: 100 }],
      ["read_profile_token_stats", { offset: 60, todayIndex: 100 }],
    ]);
  });

  it("raises the typed search cursor error returned by the writer", async () => {
    const executeOp = vi.fn<() => Promise<unknown>>(async () => ({
      $poracodeCursorError: "The search cursor does not match this query or index version.",
    }));
    const reads = new AsyncDatabaseReads(dbPath, workerPath, false, 60_000, () =>
      rustWriter(executeOp),
    );
    pools.push(reads);
    await expect(
      reads.read("conversationSearch", [{ version: "1", query: "hello", cursor: "cs1.mismatch" }]),
    ).rejects.toMatchObject({
      name: "ConversationSearchCursorError",
      message: "The search cursor does not match this query or index version.",
    });
  });

  it("rejects legacy image retry markers without opening a worker", async () => {
    const executeOp = vi.fn<(op: string, params: Record<string, unknown>) => Promise<unknown>>(
      async () => ({ $poracodeRustReadFallback: "inline-image-limit" }),
    );
    const reads = new AsyncDatabaseReads(dbPath, workerPath, false, 60_000, () =>
      rustWriter(executeOp),
    );
    pools.push(reads);
    await expect(reads.read("runtimeItems", ["thread-1"])).rejects.toBeInstanceOf(
      DatabaseReadUnavailableError,
    );
    await expect(reads.read("runtimeSnapshot", ["thread-1", {}])).rejects.toBeInstanceOf(
      DatabaseReadUnavailableError,
    );
    expect(executeOp).toHaveBeenCalledTimes(2);
  });

  it("preserves ordinary state keys that happen to name reader markers", async () => {
    const key = "$poracodeRustReadFallback";
    const reads = new AsyncDatabaseReads(dbPath, "nonexistent-worker", false, 60_000, () =>
      rustWriter(async () => ({ [key]: "stored" })),
    );
    pools.push(reads);
    expect(await reads.read("state", [key])).toBe("stored");
  });

  it("revives native history failures without retrying in a worker", async () => {
    const executeOp = vi.fn<() => Promise<unknown>>(async () => ({
      $poracodeReadFailure: {
        kind: "http",
        code: "thread_not_found",
        status: 404,
        message: "Thread not found.",
      },
    }));
    const reads = new AsyncDatabaseReads(dbPath, "nonexistent-worker", false, 60_000, () =>
      rustWriter(executeOp),
    );
    pools.push(reads);
    const caps = resolveCatalogEffectiveCaps({});
    await expect(
      reads.read("completedTurnPage", [{ threadId: "missing", limit: 20, caps }]),
    ).rejects.toMatchObject({ code: "thread_not_found", status: 404 });
    await expect(
      reads.read("boundedItems", [{ threadId: "missing", limit: 20 }, caps, undefined, false]),
    ).rejects.toMatchObject({ code: "thread_not_found", status: 404 });
    expect(executeOp).toHaveBeenCalledTimes(2);
  });

  it("propagates catalog cursor errors without a worker retry", async () => {
    const projection = { seq: 0, gitSummaries: {} };
    const negotiation = parseCatalogReadNegotiation(
      new URL("http://host/api/threads?reads=bounded-v1"),
      "thread-list",
    );
    const reads = new AsyncDatabaseReads(dbPath, "nonexistent-worker", false, 60_000, () =>
      rustWriter(async (op) => ({
        $poracodeReadFailure: {
          kind: "catalog-cursor",
          resource: op === "read_catalog_project_phase1" ? "project" : "thread",
          message: "Invalid cursor",
        },
      })),
    );
    pools.push(reads);
    await expect(
      reads.read("catalogThreadPage", [projection, negotiation, "invalid"]),
    ).rejects.toMatchObject({
      name: "CatalogCursorError",
      kind: "thread",
      message: "Invalid cursor",
    });
    for (const route of [
      RUST_READ_ROUTES.catalogThreadPage,
      RUST_READ_ROUTES.catalogProjectPage,
      RUST_READ_ROUTES.catalogProjectPhase1,
      RUST_READ_ROUTES.catalogShell,
    ]) {
      expect(route).not.toHaveProperty("fallbackToWorker");
    }
    await expect(
      reads.read("catalogProjectPhase1", [{ mode: "inventory", limit: 2, cursor: "invalid" }]),
    ).rejects.toMatchObject({
      name: "CatalogCursorError",
      kind: "project",
    });
  });

  it("routes every database read operation to the Rust writer", () => {
    expect(Object.keys(RUST_READ_ROUTES).sort()).toEqual(
      Object.keys(databaseReadOperations).sort(),
    );
    // Project Notes bind directly to the same owner for reads and writes.
    // databaseRpc.test.ts covers read_project_notes and profile replacement.
    expect(RUST_READ_ROUTES).not.toHaveProperty("notes");
    // The schedule ledger now binds its reads and writes together too.
    expect(RUST_READ_ROUTES).not.toHaveProperty("scheduleRuns");
    // Indexing must never send full message bodies back through IPC.
    expect(RUST_READ_ROUTES).not.toHaveProperty("conversationSearchBatch");
    expect(Object.keys(RUST_READ_ROUTES)).toHaveLength(47);
    expect(RUST_READ_ROUTES).not.toHaveProperty("profileCoreRollup");
    expect(RUST_READ_ROUTES).not.toHaveProperty("profileTokenRollup");
    expect(RUST_READ_ROUTES.profileTokenStats.op).toBe("read_profile_token_stats");
    expect(RUST_READ_ROUTES.profileTokenStats.params([60, 120, 30, "codex:work", 1000])).toEqual({
      offset: 60,
      todayIndex: 120,
      windowDays: 30,
      provider: "codex:work",
      nowMs: 1000,
    });
    expect(RUST_READ_ROUTES.profileCoreStats).toMatchObject({
      op: "read_profile_core_stats",
      params: expect.any(Function),
    });
    expect(RUST_READ_ROUTES.profileCoreStats.params([60, 120, 30, "codex:work"])).toEqual({
      offset: 60,
      todayIndex: 120,
      windowDays: 30,
      provider: "codex:work",
    });
  });

  it("rejects old native history retry markers without a second read", async () => {
    const executeOp = vi.fn<(op: string, params: Record<string, unknown>) => Promise<unknown>>(
      async () => ({ $poracodeRustReadFallback: "test-refusal" }),
    );
    const reads = new AsyncDatabaseReads(dbPath, workerPath, false, 60_000, () =>
      rustWriter(executeOp),
    );
    pools.push(reads);
    const caps = resolveCatalogEffectiveCaps({});

    await expect(reads.read("legacyShellCatalog", [{ threadListLimit: 2 }])).rejects.toBeInstanceOf(
      DatabaseReadUnavailableError,
    );
    await expect(
      reads.read("boundedSnapshot", [
        "fast",
        {
          compactDetails: false,
          includeTerminalScrollback: false,
          completedTurnsLimit: 10,
          targetTimelineEntryCount: 40,
          caps,
        },
      ]),
    ).rejects.toBeInstanceOf(DatabaseReadUnavailableError);
    await expect(
      reads.read("boundedItems", [{ threadId: "fast", limit: 20 }, caps, undefined, false]),
    ).rejects.toBeInstanceOf(DatabaseReadUnavailableError);
    await expect(
      reads.read("completedTurnPage", [{ threadId: "fast", limit: 20, caps }]),
    ).rejects.toBeInstanceOf(DatabaseReadUnavailableError);

    expect(executeOp).toHaveBeenCalledWith("read_legacy_shell_catalog", {
      query: { threadListLimit: 2 },
    });
    expect(executeOp).toHaveBeenCalledWith("read_bounded_snapshot", {
      threadId: "fast",
      input: expect.objectContaining({ completedTurnsLimit: 10 }),
    });
    expect(executeOp).toHaveBeenCalledWith("read_bounded_history_items", {
      input: { threadId: "fast", limit: 20 },
      caps,
      compactDetails: false,
    });
    expect(executeOp).toHaveBeenCalledWith("read_completed_turn_page", {
      input: { threadId: "fast", limit: 20, caps },
    });
  });

  it("serves bounded catalog pages from the Rust writer", async () => {
    const threadBody = '{"reads":"bounded-v1","nextCursor":null,"threads":[]}\n';
    const projectBody = '{"projects":[],"projectsNextCursor":null,"reads":"bounded-v1"}\n';
    const shellBody = { jsonPrefix: '{"snapshotSeq":0', contentHash: "hash" };
    const executeOp = vi.fn<(op: string, params: Record<string, unknown>) => Promise<unknown>>(
      async (op: string) => {
        switch (op) {
          case "read_catalog_thread_page":
            return threadBody;
          case "read_catalog_project_page":
            return projectBody;
          case "read_catalog_project_phase1":
            return { rows: [], moreBeyondWindow: false };
          case "read_catalog_project_summaries":
            return [];
          case "read_catalog_shell":
            return shellBody;
          default:
            throw new Error(`Unexpected Rust read op: ${op}`);
        }
      },
    );
    const reads = new AsyncDatabaseReads(dbPath, workerPath, false, 60_000, () =>
      rustWriter(executeOp),
    );
    pools.push(reads);
    const negotiation = parseCatalogReadNegotiation(
      new URL("http://host/api/threads?reads=bounded-v1&cursor=tp1.abc"),
      "thread-list",
    );
    const projectNegotiation = parseCatalogReadNegotiation(
      new URL("http://host/api/projects?reads=bounded-v1"),
      "project-list",
    );
    const shellNegotiation = parseCatalogReadNegotiation(
      new URL("http://host/api/snapshot?reads=bounded-v1"),
      "shell-snapshot",
    );
    const projection = { seq: 0, gitSummaries: {} };

    expect(await reads.read("catalogThreadPage", [projection, negotiation, "tp1.abc"])).toBe(
      threadBody,
    );
    expect(await reads.read("catalogProjectPage", [projectNegotiation, undefined])).toBe(
      projectBody,
    );
    expect(await reads.read("catalogProjectPhase1", [{ mode: "inventory", limit: 2 }])).toEqual({
      rows: [],
      moreBeyondWindow: false,
    });
    expect(await reads.read("catalogProjectSummaries", [["p1", "p2"]])).toEqual([]);
    expect(await reads.read("catalogShell", [projection, shellNegotiation])).toEqual(shellBody);
    expect(executeOp.mock.calls).toEqual([
      ["read_catalog_thread_page", { projection, negotiation, cursor: "tp1.abc" }],
      ["read_catalog_project_page", { negotiation: projectNegotiation }],
      ["read_catalog_project_phase1", { query: { mode: "inventory", limit: 2 } }],
      ["read_catalog_project_summaries", { ids: ["p1", "p2"] }],
      ["read_catalog_shell", { projection, negotiation: shellNegotiation }],
    ]);
    expect(reads.hasPendingReads).toBe(false);
  });

  it("keeps the worker and direct paths when no Rust writer is ready", async () => {
    const executeOp = vi.fn<(op: string, params: Record<string, unknown>) => Promise<unknown>>(
      async () => {
        throw new Error("an unready writer must not serve reads");
      },
    );
    const reads = new AsyncDatabaseReads(
      dbPath,
      workerPath,
      false,
      60_000,
      () => ({ isReady: false, executeOp }) as unknown as RustReadWriter,
    );
    pools.push(reads);
    expect(await reads.read("projects", [])).toEqual(dbGetProjects());
    expect(await reads.read("threads", [])).toEqual(dbGetThreads());
    expect(await reads.readTraySnapshot(() => ({ projects: [], threads: [] }))).toEqual({
      projects: [],
      threads: [],
    });
    expect(await reads.readSchedules(() => [])).toEqual([]);
    expect(executeOp).not.toHaveBeenCalled();
  });
});
