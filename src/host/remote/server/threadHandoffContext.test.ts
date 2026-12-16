import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDatabase, initDatabase, getSqlite } from "@/host/db/connection";
import { dbUpsertThread } from "@/host/db/threadWrites.testFixtures";
import { dbUpsertProject } from "@/host/db/projectWrites.testFixtures";
import { nativeBindingEnv, testThread } from "@/host/db/runtimeItems.testFixtures";
import { closeAsyncDatabaseWrites, getAsyncDatabaseWrites } from "@/host/db/asyncWrites";
import { startNativeTestWriter } from "@/host/db/nativeWriter.testFixtures";
import { buildHandoffTranscriptContext, handoffTranscriptHeader } from "@/shared/handoffTranscript";
import type { TranscriptItemLike } from "@/shared/handoffTranscriptRows";
import { readHandoffContext } from "./threadHandoffContext";

const thread = testThread();
const label = "Sample agent 🦀";
const previous = process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
let directory: string;
beforeEach(async () => {
  if (nativeBindingEnv) process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = nativeBindingEnv;
  directory = mkdtempSync(join(tmpdir(), "handoff-context-"));
  const path = join(directory, "state.sqlite");
  initDatabase(path);
  dbUpsertProject(
    {
      id: thread.projectId,
      name: "Project",
      location: { kind: "posix", path: "/repo" },
      createdAt: thread.createdAt,
    },
    0,
  );
  dbUpsertThread(thread, 0);
  await startNativeTestWriter(path);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await closeAsyncDatabaseWrites();
  closeDatabase();
  rmSync(directory, { recursive: true, force: true });
  if (previous === undefined) delete process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING;
  else process.env.PORACODE_BETTER_SQLITE3_NATIVE_BINDING = previous;
});

function seed(items: readonly TranscriptItemLike[]) {
  const db = getSqlite();
  const insert = db.prepare(
    "INSERT INTO thread_runtime_items(thread_id,item_id,position,type,state,payload,streams,parent_item_id) VALUES(?,?,?,?,?,?,?,?)",
  );
  db.transaction(() => {
    items.forEach((item, i) =>
      insert.run(
        thread.id,
        item.id,
        i,
        item.type,
        item.state,
        JSON.stringify(item.payload ?? null),
        JSON.stringify(item.streams),
        item.parentItemId ?? null,
      ),
    );
  })();
}

describe("native handoff context", () => {
  it("agrees with visible client text, original request, activity ordering and gap markers", async () => {
    const items: TranscriptItemLike[] = [];
    function add(
      type: string,
      payload: unknown,
      stream?: string,
      patch?: Partial<TranscriptItemLike>,
    ) {
      items.push({
        id: "item-" + items.length,
        type,
        state: "completed",
        payload,
        streams: stream ? { assistant_text: stream } : {},
        ...patch,
      });
    }
    add("user_message", { content: [] });
    add("command_execution", { command: "one" });
    add("user_message", {
      content: [
        { kind: "text", text: "Original request 🦀" },
        { kind: "mcp", name: "notes" },
        { kind: "image", name: "logo" },
        { kind: "image" },
        { kind: "thread", title: "", threadId: "topic" },
        { kind: "file", path: "project.md" },
      ],
    });
    add(
      "assistant_message",
      { displayAuthoritative: true, content: [{ kind: "text", text: "" }] },
      "suppressed",
    );
    add(
      "assistant_message",
      {
        displayAuthoritative: true,
        content: [
          { kind: "text", text: "rewrite" },
          { kind: "image", path: "a" },
        ],
      },
      "replaced",
    );
    add(
      "assistant_message",
      { displayAuthoritative: true, content: [{ kind: "text", text: "draft" }] },
      "live",
      { state: "updated" },
    );
    add("assistant_message", {}, "child", { parentItemId: "item-1" });
    for (let i = 0; i < 4; i++) {
      add("command_execution", { command: "query " + i }, undefined, {
        streams: { stdout: "hidden output".repeat(10000) },
      });
      add("file_change", { changeKind: "move", path: "a".repeat(540) });
      add("plan", { steps: [{ step: "Review" }, { status: "done", step: "Run tests" }, {}] });
      add("goal", { objective: "New goal " + i, status: "open" });
      add("provider_handoff", { fromAgentKind: "A", toAgentKind: "B" });
      add("model_switch", { fromModel: "one", toModel: "two" });
      add("error", { message: "error " + i });
      add("assistant_message", {}, "answer " + i);
      add("user_message", { content: [{ kind: "text", text: "more " + i }] });
    }
    seed(items);
    for (const max of [
      0, 150, 230, 275, 360, 440, 579, 750, 1024, 1280, 1536, 2400, 3700, 5700, 15000,
    ]) {
      const expected = buildHandoffTranscriptContext(thread, label, items, max);
      const actual = await readHandoffContext(thread, label, max);
      expect(actual?.summary).toEqual(expected?.summary);
      expect(actual?.summary.length ?? 0).toBeLessThanOrEqual(max);
      expect(actual?.summary ?? "").not.toMatch(/hidden output|suppressed|replaced|child/);
    }
  });

  it("keeps the last oversized reply and never sends raw content across the bridge", async () => {
    const items: TranscriptItemLike[] = [
      {
        id: "u",
        type: "user_message",
        state: "completed",
        payload: { content: [{ kind: "text", text: "first" }] },
        streams: {},
      },
      {
        id: "a",
        type: "assistant_message",
        state: "completed",
        streams: { assistant_text: "sensitive prelude" + "x".repeat(300000) + "conclusion" },
      },
    ];
    seed(items);
    const writer = getAsyncDatabaseWrites()!;
    const spy = vi.spyOn(writer, "executeOp");
    const result = await readHandoffContext(thread, label, 500);
    expect(result?.summary).toEqual(
      buildHandoffTranscriptContext(thread, label, items, 500)?.summary,
    );
    expect(result?.summary).toContain("conclusion");
    expect(result?.summary).toContain("first");
    expect(spy).toHaveBeenCalledWith("read_handoff_transcript", {
      threadId: thread.id,
      maxChars: 500 - handoffTranscriptHeader(label).length,
    });
    expect(JSON.stringify(await spy.mock.results.at(-1)?.value)).not.toContain("sensitive prelude");
  });
  it("returns no context for an empty thread and refuses a missing owner", async () => {
    expect(await readHandoffContext(thread, label, 500)).toBeNull();
    await closeAsyncDatabaseWrites();
    await expect(readHandoffContext(thread, label, 500)).rejects.toThrow("Native host unavailable");
  });
  it("rejects stale or malformed native replies without reading raw rows", async () => {
    const writer = getAsyncDatabaseWrites()!;
    vi.spyOn(writer, "executeOp")
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce("x".repeat(501));
    for (let i = 0; i < 2; i++)
      await expect(readHandoffContext(thread, label, 500)).rejects.toThrow("Invalid native");
    const pending = Promise.withResolvers<unknown>();
    const started = Promise.withResolvers<void>();
    vi.spyOn(writer, "executeOp").mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const read = readHandoffContext(thread, label, 500);
    await started.promise;
    await closeAsyncDatabaseWrites();
    pending.resolve("late reply");
    await expect(read).rejects.toThrow("Native host unavailable");
  });
});
