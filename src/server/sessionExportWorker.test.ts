import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, getSqlite, initDatabase } from "@/host/db/connection";
import { dbUpsertThread } from "@/host/db/threadWrites.testFixtures";
import { dbUpsertProject } from "@/host/db/projectWrites.testFixtures";
import { dbReplaceThreadRuntimeSnapshot } from "@/host/db/runtimeItems";
import { dbGetThreadRuntimeItemCommitted } from "@/host/db/runtimeItemRead.testFixtures";
import { resolveHostDbWriterBinary } from "@/host/db/rustWriter";
import {
  dbGetThreadTerminalScrollbackRecord,
  dbAppendThreadTerminalOutput,
} from "@/host/db/terminalScrollback.testFixtures";
import { testThread } from "@/host/db/runtimeItems.testFixtures";
import {
  sessionExportStderrSchema,
  type SessionExportStderrMessage,
} from "./sessionExportProtocol";
import { HostSessionExports } from "./hostSessionExport";
import {
  sessionExportStartSchema,
  sessionExportReadSchema,
} from "@/shared/contracts/sessionExport";

let directory: string, dbPath: string, binary: string;
const children: Array<{
  child: ChildProcess;
  closed: Promise<[number | null, NodeJS.Signals | null]>;
}> = [];

beforeAll(() => {
  binary = resolveHostDbWriterBinary();
}, 120_000);
beforeEach(() => {
  mkdirSync("tmp", { recursive: true });
  directory = mkdtempSync(resolve("tmp/session-export-data-"));
  dbPath = join(directory, "state.sqlite");
  initDatabase(dbPath);
  dbUpsertProject(
    {
      id: "project-1",
      name: "Export fixture",
      location: { kind: "posix", path: directory },
      createdAt: "2026-01-01T00:00:00Z",
    },
    0,
  );
  dbUpsertThread(
    {
      ...testThread(),
      sessionRef: { providerSessionId: "private-session", discoveredAt: "2026-10-21T00:00:00Z" },
      config: { model: "private-profile-model" },
    },
    0,
  );
});
afterEach(async () => {
  for (const { child, closed } of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
  closeDatabase();
  rmSync(directory, { recursive: true, force: true });
});
interface ExportRun {
  child: ChildProcess;
  closed: Promise<[number | null, NodeJS.Signals | null]>;
  ready: Promise<void>;
  stderrLines: SessionExportStderrMessage[];
  stdout: () => Buffer;
  startCollecting: () => void;
}

/** Spawn the real Rust `--export-session` child. Stdout collection can be
 * held back so a test can mutate the writer side mid-export: the child
 * pins its read-only snapshot at the `ready` line and then blocks on the
 * stdout pipe once it fills. */
function spawnExport(threadId: string, holdStdout = false): ExportRun {
  const child = spawn(binary, ["--export-session", "--database", dbPath, "--thread-id", threadId], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolveExit) =>
    child.once("exit", (code, signal) => resolveExit([code, signal])),
  );
  const closed = Promise.all([
    exited,
    once(child.stdout!, "close"),
    once(child.stderr!, "close"),
  ]).then(([exit]) => exit);
  children.push({ child, closed });
  const chunks: Buffer[] = [];
  const stderrLines: SessionExportStderrMessage[] = [];
  let stderrBuffer = "";
  let resolveReady: () => void;
  const ready = new Promise<void>((resolveReadyPromise) => {
    resolveReady = resolveReadyPromise;
  });
  child.stderr!.on("data", (data: Buffer) => {
    stderrBuffer += data.toString("utf8");
    let newline = stderrBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = stderrBuffer.slice(0, newline).trim();
      stderrBuffer = stderrBuffer.slice(newline + 1);
      if (line) {
        const parsed = sessionExportStderrSchema.safeParse(JSON.parse(line));
        if (parsed.success) {
          stderrLines.push(parsed.data);
          if (parsed.data.kind === "ready") resolveReady();
        }
      }
      newline = stderrBuffer.indexOf("\n");
    }
  });
  const startCollecting = () => child.stdout!.on("data", (data: Buffer) => chunks.push(data));
  if (!holdStdout) startCollecting();
  return {
    child,
    closed,
    ready,
    stderrLines,
    stdout: () => Buffer.concat(chunks),
    startCollecting,
  };
}

describe("real read-only Rust session export", () => {
  it("pins one snapshot across a concurrent rebase and streams complete canonical items, turns and saved Unicode terminal tail", async () => {
    const payload = { name: "fixture-tool", text: "Ω🦉猫".repeat(180_000), raw: { kept: true } };
    const turns = [
      {
        startedAt: "2026-10-21T00:00:00Z",
        endedAt: "2026-10-21T00:01:00Z",
        anchorItemId: "item-🧪",
      },
    ];
    await dbReplaceThreadRuntimeSnapshot(
      "thread-1",
      [
        {
          id: "item-🧪",
          type: "tool_call",
          state: "completed",
          payload,
          streams: { command_output: "retained\n🧪".repeat(5000) },
        },
      ],
      turns,
      null,
    );
    const canonical = dbGetThreadRuntimeItemCommitted("thread-1", "item-🧪");
    const terminal = "x".repeat(8191) + "🧪" + "y".repeat(8191) + "\ud800";
    dbAppendThreadTerminalOutput("thread-1", terminal, terminal.length);
    const scrollback = dbGetThreadTerminalScrollbackRecord("thread-1");
    getSqlite()
      .prepare("INSERT INTO app_state(key, value) VALUES (?, ?)")
      .run("private-fixture-secret", "never-export-profile");
    const run = spawnExport("thread-1", true);
    await run.ready;
    await dbReplaceThreadRuntimeSnapshot("thread-1", [], [], null);
    dbUpsertThread({ ...testThread(), title: "Changed after snapshot" }, 0);
    run.startCollecting();
    expect(await run.closed).toEqual([0, null]);
    const bytes = run.stdout();
    const json = JSON.parse(bytes.toString());
    expect(bytes.length).toBeGreaterThan(1_048_576);
    expect(json).toMatchObject({
      kind: "poracode-session",
      formatVersion: 1,
      scope: "persisted-thread",
      session: { id: "thread-1", title: "Runtime persistence" },
      runtimeItems: [canonical],
      completedTurns: turns,
      contextUsage: null,
      terminalScrollback: scrollback,
    });
    expect(json.runtimeItems).toHaveLength(1);
    expect(Object.keys(json.session).sort()).toEqual([
      "agentKind",
      "archived",
      "createdAt",
      "done",
      "id",
      "presentationMode",
      "projectId",
      "storedStatus",
      "title",
      "updatedAt",
    ]);
    for (const privateValue of ["private-session", "private-profile-model", "never-export-profile"])
      expect(bytes.toString()).not.toContain(privateValue);
    expect(run.stderrLines.at(-1)).toEqual({
      kind: "complete",
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    expect(run.child.stdout!.readableEnded).toBe(true);
    expect(getSqlite().prepare("SELECT title FROM threads WHERE id = ?").get("thread-1")).toEqual({
      title: "Changed after snapshot",
    });
  });

  it("reports a structured not_found error for a missing thread without emitting bytes", async () => {
    const run = spawnExport("missing-thread");
    expect((await run.closed)[0]).not.toBe(0);
    expect(run.stdout()).toEqual(Buffer.alloc(0));
    expect(run.stderrLines).toEqual([
      {
        kind: "error",
        code: "not_found",
        message: "Persisted session not found.",
      },
    ]);
  });

  it("refuses a missing thread id argument", async () => {
    const child = spawn(binary, ["--export-session", "--database", dbPath], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolveExit) =>
      child.once("exit", (code, signal) => resolveExit([code, signal])),
    );
    const closed = Promise.all([exited, once(child.stderr!, "close")]).then(([exit]) => exit);
    children.push({ child, closed });
    const errors: Buffer[] = [];
    child.stderr!.on("data", (data: Buffer) => errors.push(data));
    expect((await closed)[0]).toBe(2);
    expect(Buffer.concat(errors).toString()).toContain("--thread-id");
  });

  it("composes the real persistence fence, registry, native binary and checksummed chunk reader without a provider", async () => {
    await dbReplaceThreadRuntimeSnapshot(
      "thread-1",
      [
        {
          id: "message",
          type: "agent_message",
          state: "completed",
          payload: { text: "Hello 🧪" },
          streams: {},
        },
      ],
      [],
      { usedTokens: 17, maxTokens: 1000 },
    );
    const host = new HostSessionExports({ writerBinary: binary, dbPath });
    const signal = new AbortController().signal;
    const context = { signal, assertActive: () => signal.throwIfAborted() };
    try {
      const started = sessionExportStartSchema.parse(
        await host.execute({ action: "sessions-export-start", threadId: "thread-1" }, context),
      );
      const chunks: Buffer[] = [];
      let offset = 0;
      for (;;) {
        const result = sessionExportReadSchema.parse(
          await host.execute(
            {
              action: "sessions-export-read",
              threadId: "thread-1",
              exportId: started.exportId,
              offset,
            },
            context,
          ),
        );
        if (result.finished) break;
        chunks.push(Buffer.from(result.data, "base64"));
        offset = result.nextOffset;
      }
      expect(JSON.parse(Buffer.concat(chunks).toString())).toMatchObject({
        runtimeItems: [{ id: "message", payload: { text: "Hello 🧪" } }],
        contextUsage: { usedTokens: 17, maxTokens: 1000 },
      });
    } finally {
      await host.dispose();
    }
  });
});
