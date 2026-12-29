import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { resolveHostDbWriterBinary } from "@/shared/host/db/rustWriter";
import { callHostControl } from "@/shared/hostOwnership/hostControlClient";
import { resolveHostRootPaths } from "@/shared/hostOwnership/hostRootPaths";
import type SqliteDatabase from "@/shared/sqliteCompat";
import { createMigratedTestDb, startTestHostd } from "../../tests/fixtures/hostdTestFixture";
import {
  sessionExportStartSchema,
  sessionExportReadSchema,
} from "@/shared/contracts/sessionExport";

// `poracode-hostdb-writer --export-session` streams the document to stdout and
// reports progress as one JSON object per stderr line.
const sessionExportStderrSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("ready") }),
  z.strictObject({
    kind: z.literal("complete"),
    bytes: z.int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  z.strictObject({
    kind: z.literal("error"),
    code: z.enum(["not_found", "export_failed", "bad_request"]),
    message: z.string().min(1),
  }),
]);
type SessionExportStderrMessage = z.infer<typeof sessionExportStderrSchema>;

let directory: string, profileNamespace: string, dataRoot: string, dbPath: string, binary: string;
let db: SqliteDatabase | undefined;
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
  profileNamespace = join(directory, "profile");
  dataRoot = resolveHostRootPaths(profileNamespace).dataRoot;
  mkdirSync(dataRoot, { recursive: true });
  dbPath = join(dataRoot, "state.sqlite");
  db = createMigratedTestDb(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.prepare(
    "INSERT INTO projects (id, name, location_kind, location_path, created_at) VALUES (?, ?, 'posix', ?, ?)",
  ).run("project-1", "Export fixture", directory, "2026-01-01T00:00:00Z");
  db.prepare(
    "INSERT INTO threads (id, project_id, title, agent_kind, config, status, attention, session_ref, created_at, updated_at) VALUES (?, ?, ?, 'codex', ?, 'idle', 'none', ?, ?, ?)",
  ).run(
    "thread-1",
    "project-1",
    "Runtime persistence",
    JSON.stringify({ model: "private-profile-model" }),
    JSON.stringify({ providerSessionId: "private-session", discoveredAt: "2026-10-21T00:00:00Z" }),
    "2026-01-01T00:00:00Z",
    "2026-01-01T00:00:00Z",
  );
});
afterEach(async () => {
  for (const { child, closed } of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
  if (db?.open) db.close();
  db = undefined;
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
    const streams = { command_output: "retained\n🧪".repeat(5000) };
    const turns = [
      {
        startedAt: "2026-10-21T00:00:00Z",
        endedAt: "2026-10-21T00:01:00Z",
        anchorItemId: "item-🧪",
      },
    ];
    db!
      .prepare(
        "INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload, streams) VALUES (?, ?, 0, 'tool_call', 'completed', ?, ?)",
      )
      .run("thread-1", "item-🧪", JSON.stringify(payload), JSON.stringify(streams));
    db!
      .prepare(
        "INSERT INTO thread_completed_turns (thread_id, idx, started_at, ended_at, anchor_item_id) VALUES (?, 0, ?, ?, ?)",
      )
      .run("thread-1", turns[0]!.startedAt, turns[0]!.endedAt, turns[0]!.anchorItemId);
    const canonical = {
      id: "item-🧪",
      type: "tool_call",
      state: "completed",
      payload,
      streams,
    };
    const terminal = "x".repeat(8191) + "🧪" + "y".repeat(8191) + "\ud800";
    const chunkSize = 8192;
    const chunks: string[] = [];
    for (let offset = 0; offset < terminal.length; offset += chunkSize) {
      chunks.push(terminal.slice(offset, offset + chunkSize));
    }
    db!
      .prepare(
        "INSERT INTO thread_terminal_scrollback (thread_id, transcript, output_length, chunked, stored_chars, next_seq) VALUES (?, '', ?, 1, ?, ?)",
      )
      .run("thread-1", terminal.length, terminal.length, chunks.length);
    const insertChunk = db!.prepare(
      "INSERT INTO thread_terminal_scrollback_chunks (thread_id, seq, chars, data) VALUES (?, ?, ?, ?)",
    );
    chunks.forEach((chunk, seq) => {
      insertChunk.run("thread-1", seq, chunk.length, Buffer.from(chunk, "utf16le"));
    });
    db!
      .prepare("INSERT INTO app_state(key, value) VALUES (?, ?)")
      .run("private-fixture-secret", "never-export-profile");
    const run = spawnExport("thread-1", true);
    await run.ready;
    db!.prepare("DELETE FROM thread_runtime_items WHERE thread_id = ?").run("thread-1");
    db!
      .prepare("UPDATE threads SET title = ? WHERE id = ?")
      .run("Changed after snapshot", "thread-1");
    run.startCollecting();
    expect(await run.closed).toEqual([0, null]);
    const bytes = run.stdout();
    const json = JSON.parse(bytes.toString()) as {
      terminalScrollback?: { transcript?: string; outputLength?: number };
    };
    expect(bytes.length).toBeGreaterThan(1_048_576);
    expect(json).toMatchObject({
      kind: "poracode-session",
      formatVersion: 1,
      scope: "persisted-thread",
      session: { id: "thread-1", title: "Runtime persistence" },
      runtimeItems: [canonical],
      completedTurns: turns,
      contextUsage: null,
      terminalScrollback: {
        transcript: terminal,
        outputLength: terminal.length,
      },
    });
    expect((json as { runtimeItems: unknown[] }).runtimeItems).toHaveLength(1);
    expect(Object.keys((json as { session: Record<string, unknown> }).session).sort()).toEqual([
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
    expect(db!.prepare("SELECT title FROM threads WHERE id = ?").get("thread-1")).toEqual({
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
    db!
      .prepare(
        "INSERT INTO thread_runtime_items (thread_id, item_id, position, type, state, payload, streams) VALUES (?, ?, 0, 'agent_message', 'completed', ?, '{}')",
      )
      .run("thread-1", "message", JSON.stringify({ text: "Hello 🧪" }));
    db!
      .prepare("INSERT INTO thread_context_usage (thread_id, usage) VALUES (?, ?)")
      .run("thread-1", JSON.stringify({ usedTokens: 17, maxTokens: 1000 }));
    db!.close();
    const paths = resolveHostRootPaths(profileNamespace);
    const hostd = await startTestHostd({
      dataRoot,
      dbPath,
      hostControl: true,
      extraArgs: ["--profile-namespace", profileNamespace],
    });
    try {
      const execute = async (command: Record<string, unknown>) => {
        const reply = await callHostControl(paths, "admin", {
          expectedGeneration: hostd.ownerGeneration,
          payload: { adminVersion: 13, command } as never,
        });
        if (!reply.result.outcome.ok) throw new Error(reply.result.outcome.error);
        return reply.result.outcome.data;
      };
      const started = sessionExportStartSchema.parse(
        await execute({ action: "sessions-export-start", threadId: "thread-1" }),
      );
      const chunks: Buffer[] = [];
      let offset = 0;
      for (;;) {
        const result = sessionExportReadSchema.parse(
          await execute({
            action: "sessions-export-read",
            threadId: "thread-1",
            exportId: started.exportId,
            offset,
          }),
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
      await hostd.dispose();
    }
  });
});
