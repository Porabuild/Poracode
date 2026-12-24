import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { createClaudeMapperState, mapClaudeSdkMessage } from "../sdkCanonicalMapping";

function runBash(
  diff: Record<string, unknown> | undefined,
  options: { parent?: string; meta?: unknown; extraResults?: unknown[] } = {},
) {
  const bashEditDiff = diff && { screened: false, ...diff };
  const state = createClaudeMapperState("thread-1");
  const base = { session_id: "claude-session", parent_tool_use_id: options.parent ?? null };
  mapClaudeSdkMessage(
    {
      ...base,
      type: "assistant",
      message: {
        id: "msg_1",
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "x" } }],
      },
    } as unknown as SDKMessage,
    state,
  );
  return mapClaudeSdkMessage(
    {
      ...base,
      type: "user",
      tool_result_meta: options.meta,
      tool_use_result: { stdout: "", stderr: "", interrupted: false, bashEditDiff },
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_bash", content: "" },
          ...(options.extraResults ?? []),
        ],
      },
    } as unknown as SDKMessage,
    state,
  );
}

function fileRows(events: ReturnType<typeof runBash>) {
  return events.flatMap((event) =>
    event.type === "item.started" && event.itemType === "file_change" ? [event] : [],
  );
}

const hunk = (oldLines: number, newLines: number, lines: string[]) => ({
  oldStart: oldLines === 0 ? 0 : 11,
  oldLines,
  newStart: newLines === 0 ? 0 : 11,
  newLines,
  lines,
});

describe("bashEditDiff", () => {
  it("adds a completed file row with a real diff per file, after the command", () => {
    const events = runBash({
      files: [
        { filePath: "C:\\repo\\a.ts", hunks: [hunk(2, 2, [" keep", "-old", "+new"])] },
        { filePath: "C:\\repo\\b.ts", hunks: [hunk(0, 2, ["+one", "+two"])], created: true },
        { filePath: "C:\\repo\\c.ts", hunks: [hunk(1, 0, ["-gone"])], deleted: true },
      ],
      moreFiles: 0,
    });
    const rows = fileRows(events);
    expect(rows.map((row) => row.payload)).toMatchObject([
      { path: "C:\\repo\\a.ts", changeKind: "edit", diffSummary: { added: 1, removed: 1 } },
      { path: "C:\\repo\\b.ts", changeKind: "create", diffSummary: { added: 2, removed: 0 } },
      { path: "C:\\repo\\c.ts", changeKind: "delete", diffSummary: { added: 0, removed: 1 } },
    ]);
    const first = rows[0]!.payload as { metadata: { changes: Array<{ diff: string }> } };
    expect(first.metadata.changes[0]!.diff).toContain("@@ -11,2 +11,2 @@\n keep\n-old\n+new");

    const completed = events.flatMap((e) => (e.type === "item.completed" ? [e.itemId] : []));
    expect(completed).toEqual(["toolu_bash", ...rows.map((row) => row.itemId)]);
    expect(new Set(completed).size).toBe(4);
  });

  it("lists files beyond the diff cap with their own line counts", () => {
    const rows = fileRows(
      runBash({
        files: [{ filePath: "a.ts", hunks: [hunk(1, 1, ["-old", "+new"])] }],
        moreFiles: 2,
        changedFiles: ["a.ts", "b.ts", "c.ts"],
        changedLines: [
          { added: 1, removed: 1 },
          { added: 7, removed: 3 },
        ],
        createdFiles: ["c.ts"],
      }),
    );
    expect(rows.map((row) => row.payload)).toEqual([
      expect.objectContaining({ path: "a.ts", metadata: expect.anything() }),
      {
        path: "b.ts",
        changeKind: "edit",
        diffSummary: { added: 7, removed: 3 },
        status: "success",
      },
      { path: "c.ts", changeKind: "create", status: "success" },
    ]);
  });

  it("keeps a sub-agent's file rows under the sub-agent", () => {
    const rows = fileRows(
      runBash(
        { files: [{ filePath: "a.ts", hunks: [hunk(1, 1, ["-a", "+b"])] }] },
        {
          parent: "toolu_agent",
        },
      ),
    );
    expect(rows).toEqual([expect.objectContaining({ parentItemId: "toolu_agent" })]);
  });

  it.each([
    ["the CLI screened the diff", { screened: true }, undefined],
    ["the CLI does not say it is unscreened", { screened: undefined }, undefined],
    ["a plugin rewrote the result", {}, { toolu_bash: { rewritten_by_plugin: true } }],
    ["a plugin screened the result", {}, [{ screened_by_plugin: "redact" }]],
  ])("shows file names only when %s", (_name, extra, meta) => {
    const rows = fileRows(
      runBash(
        {
          files: [{ filePath: "a.ts", hunks: [hunk(1, 1, ["-secret", "+new"])] }],
          changedFiles: ["a.ts", "b.ts"],
          changedLines: [
            { added: 1, removed: 1 },
            { added: 2, removed: 0 },
          ],
          ...extra,
        },
        { meta },
      ),
    );
    expect(rows.map((row) => row.payload)).toEqual([
      { path: "a.ts", changeKind: "edit", status: "success" },
      { path: "b.ts", changeKind: "edit", status: "success" },
    ]);
  });

  it("caps the rows of a bulk command", () => {
    const changedFiles = Array.from({ length: 51 }, (_, index) => `f${index}.ts`);
    expect(fileRows(runBash({ files: [], changedFiles }))).toHaveLength(50);
  });

  it("ignores a diff it cannot attribute to one result", () => {
    const extraResults = [{ type: "tool_result", tool_use_id: "toolu_other", content: "" }];
    expect(fileRows(runBash({ files: [], changedFiles: ["a.ts"] }, { extraResults }))).toEqual([]);
  });

  it("adds nothing when the diff is absent, unavailable or malformed", () => {
    for (const value of [
      undefined,
      { files: [], moreFiles: 0, unavailable: true },
      { files: [null, {}, { filePath: 1 }], changedFiles: "nope" },
    ]) {
      expect(fileRows(runBash(value))).toEqual([]);
    }
  });
});
