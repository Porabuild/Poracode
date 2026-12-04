import { describe, expect, it } from "vitest";
import { createCodexMapperState, mapCodexNotification } from "../canonicalMapping";
import { readCodexChangesDiffSummary } from "./toolExtraction";

// The genuine R40 native add used these exact bytes in changes[].diff.
const createdContent = "GENUINE_CREATED\nline two\nline three\n";
const ownedPath = "/owned/fixture/notes/created.txt";

function createdChange(diff: string) {
  return { path: ownedPath, kind: { type: "add" }, diff };
}

function startedFileChangeItemId(events: ReturnType<typeof mapCodexNotification>): string {
  const started = events[0];
  if (started?.type !== "item.started") {
    throw new Error("expected the file_change lifecycle to open with item.started");
  }
  expect(started.itemId).toMatch(
    /^file_change-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  return started.itemId;
}

describe("Codex app-server created file summaries", () => {
  it("normalizes the genuine add through started and completed without altering source bytes", () => {
    const state = createCodexMapperState("owned-thread");
    const change = Object.freeze({
      ...createdChange(createdContent),
      kind: Object.freeze({ type: "add" }),
    });
    const changes = Object.freeze([change]);
    const started = mapCodexNotification(
      "item/started",
      {
        threadId: "provider-thread",
        item: { id: "native-create", type: "fileChange", changes, status: "inProgress" },
      },
      state,
    );
    const itemId = startedFileChangeItemId(started);
    expect(started).toEqual([
      {
        type: "item.started",
        threadId: "owned-thread",
        itemId,
        itemType: "file_change",
        payload: {
          path: ownedPath,
          changeKind: "create",
          diffSummary: { added: 3, removed: 0 },
          args: { changes: [createdChange(createdContent)] },
          status: "running",
        },
      },
    ]);
    const completed = mapCodexNotification(
      "item/completed",
      {
        threadId: "provider-thread",
        item: { id: "native-create", type: "fileChange", changes, status: "completed" },
      },
      state,
    );
    expect(completed).toEqual([
      {
        type: "item.completed",
        threadId: "owned-thread",
        itemId,
        payload: {
          path: ownedPath,
          changeKind: "create",
          diffSummary: { added: 3, removed: 0 },
          status: "success",
          result: { changes: [createdChange(createdContent)] },
        },
      },
    ]);
    expect(changes).toEqual([createdChange(createdContent)]);
  });

  it("normalizes a completion-first add backfill with the same three-line total", () => {
    const events = mapCodexNotification(
      "item/completed",
      {
        threadId: "provider-thread",
        item: {
          id: "completion-first-create",
          type: "fileChange",
          changes: [createdChange(createdContent)],
          status: "completed",
        },
      },
      createCodexMapperState("owned-thread"),
    );
    const itemId = startedFileChangeItemId(events);
    expect(events).toEqual([
      {
        type: "item.started",
        threadId: "owned-thread",
        itemId,
        itemType: "file_change",
        payload: {
          path: ownedPath,
          changeKind: "create",
          diffSummary: { added: 3, removed: 0 },
          args: { changes: [createdChange(createdContent)] },
          status: "running",
        },
      },
      {
        type: "item.completed",
        threadId: "owned-thread",
        itemId,
        payload: {
          path: ownedPath,
          changeKind: "create",
          diffSummary: { added: 3, removed: 0 },
          status: "success",
          result: { changes: [createdChange(createdContent)] },
        },
      },
    ]);
  });

  it.each([
    ["terminal LF", createdContent, 3],
    ["no terminal LF", "one\ntwo\nthree", 3],
    ["CRLF", "one\r\ntwo\r\n", 2],
    ["blank file line", "\n", 1],
    ["blank last line", "one\n\n", 2],
    ["whitespace", " \n\t\n", 2],
    [
      "literal patch prefixes",
      "+literal\n-literal\n+++ source\n--- source\n@@ literal\ndiff --git literal\n",
      6,
    ],
    ["Unicode units", "😀\n\ud800\n\udc00\n", 3],
    ["non-LF separators", "one\rtwo\u2028three\u2029four", 1],
  ] as const)("counts raw %s as additions without patch parsing", (_label, diff, added) => {
    expect(readCodexChangesDiffSummary([createdChange(diff)])).toEqual({ added, removed: 0 });
  });

  it("adds the new-file total to a normal update without duplicating trailing newlines", () => {
    expect(
      readCodexChangesDiffSummary([
        createdChange(createdContent),
        {
          path: "/owned/fixture/value.mjs",
          kind: { type: "update", move_path: null },
          diff: "@@ -1 +1 @@\n-export const value = 1;\n+export const value = 2;\n",
        },
      ]),
    ).toEqual({ added: 4, removed: 1 });
  });

  it("preserves update headers, context, deletion and no-newline marker handling", () => {
    expect(
      readCodexChangesDiffSummary([
        {
          kind: { type: "update", move_path: "/owned/moved.txt" },
          diff: "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n context\n-old\n+new\n\\ No newline at end of file\n",
        },
        { kind: { type: "delete" }, diff: "--- a/old\n+++ /dev/null\n-removed\n" },
      ]),
    ).toEqual({ added: 1, removed: 2 });
  });

  it("returns no diff summary when changes is undefined", () => {
    expect(readCodexChangesDiffSummary(undefined)).toBeUndefined();
  });

  it("returns no diff summary when changes is null", () => {
    expect(readCodexChangesDiffSummary(null)).toBeUndefined();
  });

  it("returns no diff summary when changes is not an array", () => {
    expect(readCodexChangesDiffSummary({})).toBeUndefined();
  });

  it("returns no diff summary for an empty changes array", () => {
    expect(readCodexChangesDiffSummary([])).toBeUndefined();
  });

  it("returns no diff summary for an add change with an empty diff", () => {
    expect(readCodexChangesDiffSummary([createdChange("")])).toBeUndefined();
  });

  it("returns no diff summary when every change entry is malformed", () => {
    expect(readCodexChangesDiffSummary([null, {}, { diff: 1 }])).toBeUndefined();
  });

  it("counts an untagged legacy patch diff without a kind", () => {
    expect(readCodexChangesDiffSummary([{ diff: "@@ -1 +1 @@\n-before\n+after\n" }])).toEqual({
      added: 1,
      removed: 1,
    });
  });
});
