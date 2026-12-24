import { Eye, ImageIcon, ListChecks, Plug, Terminal } from "lucide-react";
import { describe, expect, it, vi } from "vitest";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import * as commandActionsDisplay from "./commandActionsDisplay";
import {
  analyzeEditToolGroup,
  categorizeItem,
  categorizeToolName,
  categorizeVerbPrefix,
  categoryFromSummaryLabel,
  isEditOnlyToolGroup,
  isToolGroupItem,
  segmentToolGroupRows,
  summarizeToolCalls,
  summarizeSameFileEditGroup,
} from "./toolCallCategorization";

describe("categorizeItem", () => {
  it("parses a completed deferred command once across group analysis and remounts", () => {
    const item: RuntimeChatItem = {
      id: "saved-command",
      type: "command_execution",
      state: "completed",
      payload: { command: "rg history src" },
      streams: {},
      detailsDeferred: true,
    };
    const parse = vi.spyOn(commandActionsDisplay, "commandPayloadDisplay");
    try {
      expect(analyzeEditToolGroup([item]).editOnly).toBe(false);
      expect(segmentToolGroupRows([item])).toEqual([{ kind: "item", item }]);
      expect(summarizeToolCalls([item])[0]?.category).toBe("searched");
      expect(categorizeItem(item)).toBe("searched");
      expect(parse).toHaveBeenCalledExactlyOnceWith(
        { command: "rg history src" },
        "rg history src",
      );
      const patched = { ...item, payload: { command: "pnpm run test" } };
      expect(categorizeItem(patched)).toBe("executed");
      expect(parse).toHaveBeenCalledTimes(2);
    } finally {
      parse.mockRestore();
    }
  });

  it("keeps running command classification live", () => {
    const item: RuntimeChatItem = {
      id: "running-command",
      type: "command_execution",
      state: "started",
      payload: { command: "rg history src" },
      streams: {},
    };
    expect(categorizeItem(item)).toBe("searched");
    item.payload = { command: "pnpm run test" };
    expect(categorizeItem(item)).toBe("executed");
  });

  it("categorizes provider-classified command actions", () => {
    const makeCommand = (actions: { kind: string; path?: string; query?: string }[]) =>
      ({
        id: `cmd-${actions.map((a) => a.kind).join("-")}`,
        type: "command_execution",
        state: "completed",
        payload: { command: "pwsh -Command ...", actions },
        streams: {},
      }) as RuntimeChatItem;

    expect(categorizeItem(makeCommand([{ kind: "read", path: "/repo/a.ts" }]))).toBe("viewed");
    expect(categorizeItem(makeCommand([{ kind: "list", path: "/repo" }]))).toBe("viewed");
    expect(categorizeItem(makeCommand([{ kind: "search", query: "foo" }]))).toBe("searched");
    expect(
      categorizeItem(
        makeCommand([
          { kind: "read", path: "/repo/a.ts" },
          { kind: "search", query: "foo" },
        ]),
      ),
    ).toBe("searched");
  });

  it("maps reasoning items to the thought category and keeps them groupable", () => {
    const item = {
      id: "reasoning-1",
      type: "reasoning",
      state: "completed",
      streams: { reasoning_text: "planning" },
    } as unknown as RuntimeChatItem;

    expect(categorizeItem(item)).toBe("thought");
    // Thoughts are group members like any other tool row.
    expect(isToolGroupItem(item)).toBe(true);
  });

  it("maps MCP tool calls to their own category", () => {
    const encodedName = makeTool("mcp-encoded", "mcp__crossagents__wait_for_agent");
    const explicitServer = {
      ...makeTool("mcp-server", "wait_for_agent"),
      payload: { name: "wait_for_agent", serverId: "crossagents", status: "success" },
    } as RuntimeChatItem;

    expect(categorizeItem(encodedName)).toBe("mcp");
    expect(categorizeItem(explicitServer)).toBe("mcp");
  });
});

describe("segmentToolGroupRows", () => {
  it("merges strictly consecutive same-file edits into one run segment", () => {
    const view = makeTool("t1", "Read");
    const items = [
      view,
      makeFileChange("a", "src/foo.ts", { added: 4, removed: 1 }),
      makeFileChange("b", "src/foo.ts", { added: 2, removed: 3 }),
    ];
    expect(segmentToolGroupRows(items)).toEqual([
      { kind: "item", item: view },
      {
        kind: "same-file-edits",
        items: [items[1], items[2]],
        summary: { count: 2, path: "src/foo.ts", diffSummary: { added: 6, removed: 4 } },
      },
    ]);
  });

  it("absorbs thoughts between same-file edits but not trailing ones", () => {
    const thoughtBetween = makeReasoning("r1", "next patch");
    const thoughtAfter = makeReasoning("r2", "done");
    const items = [
      makeFileChange("a", "src/foo.ts", { added: 1, removed: 0 }),
      thoughtBetween,
      makeFileChange("b", "src/foo.ts", { added: 1, removed: 0 }),
      thoughtAfter,
    ];
    expect(segmentToolGroupRows(items)).toEqual([
      {
        kind: "same-file-edits",
        items: [items[0], thoughtBetween, items[2]],
        summary: { count: 2, path: "src/foo.ts", diffSummary: { added: 2, removed: 0 } },
      },
      { kind: "item", item: thoughtAfter },
    ]);
  });

  it("keeps same-file edits separate when another tool call sits between them", () => {
    const items = [
      makeFileChange("a", "src/foo.ts"),
      makeTool("t1", "Read"),
      makeFileChange("b", "src/foo.ts"),
    ];
    expect(segmentToolGroupRows(items)).toEqual([
      { kind: "item", item: items[0] },
      { kind: "item", item: items[1] },
      { kind: "item", item: items[2] },
    ]);
  });

  it("starts a new run when the edited path changes", () => {
    const items = [
      makeFileChange("a", "src/foo.ts", { added: 1, removed: 0 }),
      makeFileChange("b", "src/foo.ts", { added: 1, removed: 0 }),
      makeFileChange("c", "src/bar.ts", { added: 1, removed: 0 }),
      makeFileChange("d", "src/bar.ts", { added: 2, removed: 0 }),
    ];
    expect(segmentToolGroupRows(items)).toEqual([
      {
        kind: "same-file-edits",
        items: [items[0], items[1]],
        summary: { count: 2, path: "src/foo.ts", diffSummary: { added: 2, removed: 0 } },
      },
      {
        kind: "same-file-edits",
        items: [items[2], items[3]],
        summary: { count: 2, path: "src/bar.ts", diffSummary: { added: 3, removed: 0 } },
      },
    ]);
  });

  it("keeps edit totals in both the group header and same-file runs for legacy Cursor SDK payloads without diffSummary", () => {
    const legacyEditWithCounts: RuntimeChatItem = {
      id: "s1",
      type: "file_change",
      state: "completed",
      payload: {
        name: "edit",
        path: "src/shared/settings.ts",
        changeKind: "edit",
        status: "success",
        args: { path: "src/shared/settings.ts" },
        result: { linesAdded: 10, linesRemoved: 4 },
      },
      streams: {},
    };
    const legacyEditWithDiffString: RuntimeChatItem = {
      id: "s2",
      type: "file_change",
      state: "completed",
      payload: {
        name: "edit",
        path: "src/shared/settings.ts",
        changeKind: "edit",
        status: "success",
        args: { path: "src/shared/settings.ts" },
        result: { diffString: "@@ -1 +1,2 @@\n-a\n+b\n+c\n" },
      },
      streams: {},
    };
    const items = [
      makeFileChange("m1", "src/shared/memory.ts", { added: 13, removed: 6 }),
      legacyEditWithCounts,
      legacyEditWithDiffString,
    ];
    expect(summarizeToolCalls(items)).toEqual([
      expect.objectContaining({
        category: "edited",
        count: 3,
        diffSummary: { added: 25, removed: 11 },
      }),
    ]);
    expect(segmentToolGroupRows(items)[1]).toMatchObject({
      kind: "same-file-edits",
      summary: {
        count: 2,
        path: "src/shared/settings.ts",
        diffSummary: { added: 12, removed: 5 },
      },
    });
  });
});

describe("categorizeToolName", () => {
  describe("maps read tools to viewed", () => {
    it('"Read"', () => {
      expect(categorizeToolName("Read")).toBe("viewed");
    });

    it('"NotebookRead"', () => {
      expect(categorizeToolName("NotebookRead")).toBe("viewed");
    });
  });

  describe("maps search and fetch tools to searched", () => {
    it('"Grep"', () => {
      expect(categorizeToolName("Grep")).toBe("searched");
    });

    it('"Glob"', () => {
      expect(categorizeToolName("Glob")).toBe("searched");
    });

    it('"WebSearch"', () => {
      expect(categorizeToolName("WebSearch")).toBe("searched");
    });

    it('"ToolSearch"', () => {
      expect(categorizeToolName("ToolSearch")).toBe("searched");
    });
  });

  describe("maps edit tools (including patch variants) to edited", () => {
    it('"Edit"', () => {
      expect(categorizeToolName("Edit")).toBe("edited");
    });

    it('"Write"', () => {
      expect(categorizeToolName("Write")).toBe("edited");
    });

    it('"MultiEdit"', () => {
      expect(categorizeToolName("MultiEdit")).toBe("edited");
    });

    it('"ApplyPatch"', () => {
      expect(categorizeToolName("ApplyPatch")).toBe("edited");
    });

    it('"apply_patch"', () => {
      expect(categorizeToolName("apply_patch")).toBe("edited");
    });
  });

  describe("maps shell tools to executed", () => {
    it('"Bash"', () => {
      expect(categorizeToolName("Bash")).toBe("executed");
    });

    it('"KillShell"', () => {
      expect(categorizeToolName("KillShell")).toBe("executed");
    });
  });

  describe("falls back to other for unknown names", () => {
    it('"UnknownTool"', () => {
      expect(categorizeToolName("UnknownTool")).toBe("other");
    });

    it('""', () => {
      expect(categorizeToolName("")).toBe("other");
    });
  });
});

describe("categoryFromSummaryLabel", () => {
  describe("resolves singular and plural labels to their category", () => {
    it('"view"', () => {
      expect(categoryFromSummaryLabel("view")).toBe("viewed");
    });

    it('"views"', () => {
      expect(categoryFromSummaryLabel("views")).toBe("viewed");
    });

    it('"search"', () => {
      expect(categoryFromSummaryLabel("search")).toBe("searched");
    });

    it('"searches"', () => {
      expect(categoryFromSummaryLabel("searches")).toBe("searched");
    });

    it('"edit"', () => {
      expect(categoryFromSummaryLabel("edit")).toBe("edited");
    });

    it('"edits"', () => {
      expect(categoryFromSummaryLabel("edits")).toBe("edited");
    });

    it('"command"', () => {
      expect(categoryFromSummaryLabel("command")).toBe("executed");
    });

    it('"commands"', () => {
      expect(categoryFromSummaryLabel("commands")).toBe("executed");
    });

    it('"MCP"', () => {
      expect(categoryFromSummaryLabel("MCP")).toBe("mcp");
    });

    it('"MCPs"', () => {
      expect(categoryFromSummaryLabel("MCPs")).toBe("mcp");
    });

    it('"tool"', () => {
      expect(categoryFromSummaryLabel("tool")).toBe("other");
    });

    it('"tools"', () => {
      expect(categoryFromSummaryLabel("tools")).toBe("other");
    });
  });

  describe("matches case-insensitively", () => {
    it('"Edits"', () => {
      expect(categoryFromSummaryLabel("Edits")).toBe("edited");
    });

    it('"COMMAND"', () => {
      expect(categoryFromSummaryLabel("COMMAND")).toBe("executed");
    });
  });

  describe("returns null for unknown labels", () => {
    it('"unknown"', () => {
      expect(categoryFromSummaryLabel("unknown")).toBeNull();
    });

    it('""', () => {
      expect(categoryFromSummaryLabel("")).toBeNull();
    });
  });
});

describe("analyzeEditToolGroup", () => {
  it("omits totals when an edit without stats precedes an edit with counts", () => {
    const path = "src/foo.ts";
    const withoutStats = {
      ...makeFileChange("missing", path),
      payload: { path, changeKind: "edit" },
    };
    const withCounts = makeFileChange("counted", path, { added: 4, removed: 2 });

    expect(analyzeEditToolGroup([withoutStats, withCounts])).toStrictEqual({
      editOnly: true,
      sameFile: { count: 2, path },
    });
  });

  it("omits totals when neither same-file edit has stats", () => {
    const path = "src/foo.ts";
    const firstWithoutStats = {
      ...makeFileChange("first", path),
      payload: { path, changeKind: "edit" },
    };
    const secondWithoutStats = {
      ...makeFileChange("second", path),
      payload: { path, changeKind: "edit" },
    };

    expect(analyzeEditToolGroup([firstWithoutStats, secondWithoutStats])).toStrictEqual({
      editOnly: true,
      sameFile: { count: 2, path },
    });
  });
});

describe("summarizeSameFileEditGroup", () => {
  it("summarizes two same-path file_change edits with total diff", () => {
    const items = [
      makeFileChange("a", "src/foo.ts", { added: 4, removed: 1 }),
      makeFileChange("b", "src/foo.ts", { added: 2, removed: 3 }),
    ];
    expect(summarizeSameFileEditGroup(items)).toEqual({
      count: 2,
      path: "src/foo.ts",
      diffSummary: { added: 6, removed: 4 },
    });
  });

  it("keeps the same-file header when thoughts interleave the edits", () => {
    const items = [
      makeFileChange("a", "src/foo.ts", { added: 4, removed: 1 }),
      makeReasoning("r1", "planning the next patch"),
      makeFileChange("b", "src/foo.ts", { added: 2, removed: 3 }),
      makeReasoning("r2", "done"),
    ];
    expect(summarizeSameFileEditGroup(items)).toEqual({
      count: 2,
      path: "src/foo.ts",
      diffSummary: { added: 6, removed: 4 },
    });
  });

  it("returns null for a single edit even with thoughts", () => {
    const items = [makeFileChange("a", "src/foo.ts"), makeReasoning("r1", "thinking")];
    expect(summarizeSameFileEditGroup(items)).toBeNull();
  });

  it("returns null when edits target different files", () => {
    const items = [makeFileChange("a", "src/foo.ts"), makeFileChange("b", "src/bar.ts")];
    expect(summarizeSameFileEditGroup(items)).toBeNull();
  });

  it("returns null when a non-edit tool breaks the edit run", () => {
    const items = [
      makeFileChange("a", "src/foo.ts"),
      makeTool("t1", "Read"),
      makeFileChange("b", "src/foo.ts"),
    ];
    expect(summarizeSameFileEditGroup(items)).toBeNull();
  });

  it("normalizes path separators when comparing", () => {
    const items = [
      makeFileChange("a", "src\\foo.ts", { added: 1, removed: 0 }),
      makeFileChange("b", "src/foo.ts", { added: 1, removed: 0 }),
    ];
    expect(summarizeSameFileEditGroup(items)).toEqual({
      count: 2,
      path: "src\\foo.ts",
      diffSummary: { added: 2, removed: 0 },
    });
  });
});

describe("isEditOnlyToolGroup", () => {
  it("is true for pure edit groups and edit+thought groups", () => {
    expect(
      isEditOnlyToolGroup([makeFileChange("a", "src/foo.ts"), makeFileChange("b", "src/bar.ts")]),
    ).toBe(true);
    expect(
      isEditOnlyToolGroup([
        makeFileChange("a", "src/foo.ts"),
        makeReasoning("r1", "thinking"),
        makeFileChange("b", "src/foo.ts"),
      ]),
    ).toBe(true);
  });

  it("is false when any non-edit non-thought tool is present", () => {
    expect(isEditOnlyToolGroup([makeTool("t1", "Read"), makeFileChange("a", "src/foo.ts")])).toBe(
      false,
    );
  });

  it("is false for empty or thought-only groups", () => {
    expect(isEditOnlyToolGroup([])).toBe(false);
    expect(isEditOnlyToolGroup([makeReasoning("r1", "only thinking")])).toBe(false);
  });
});

describe("categorizeVerbPrefix", () => {
  describe("maps reading/viewing prefixes to viewed", () => {
    it('"Reading src/foo.ts"', () => {
      expect(categorizeVerbPrefix("Reading src/foo.ts")).toBe("viewed");
    });

    it('"viewing image"', () => {
      expect(categorizeVerbPrefix("viewing image")).toBe("viewed");
    });

    it('"Read /etc/hosts"', () => {
      expect(categorizeVerbPrefix("Read /etc/hosts")).toBe("viewed");
    });
  });

  describe("maps editing/writing prefixes to edited", () => {
    it('"Editing src/foo.ts"', () => {
      expect(categorizeVerbPrefix("Editing src/foo.ts")).toBe("edited");
    });

    it('"writing config"', () => {
      expect(categorizeVerbPrefix("writing config")).toBe("edited");
    });

    it('"Creating snapshot"', () => {
      expect(categorizeVerbPrefix("Creating snapshot")).toBe("edited");
    });
  });

  describe("maps running/shell prefixes to executed", () => {
    it('"Running tests"', () => {
      expect(categorizeVerbPrefix("Running tests")).toBe("executed");
    });

    it('"shell command"', () => {
      expect(categorizeVerbPrefix("shell command")).toBe("executed");
    });
  });

  it("falls back to other when no prefix matches", () => {
    expect(categorizeVerbPrefix("Unknown action")).toBe("other");
  });
});

describe("plan tool categorization", () => {
  it("groups canonical plan tools under plan ordered after mcp and before other and thought", () => {
    const items: RuntimeChatItem[] = [
      makeReasoning("r-1", "Thinking through the change"),
      makeTool("t-1", "manage_task"),
      {
        id: "mcp-1",
        type: "tool_call",
        state: "completed",
        payload: { name: "mcp__fixture__lookup", kind: "other", status: "success" },
        streams: {},
      },
      {
        id: "plan-1",
        type: "tool_call",
        state: "completed",
        payload: { name: "plan_handoff", title: "Plan handoff", kind: "other", status: "success" },
        streams: {},
      },
      {
        id: "plan-2",
        type: "tool_call",
        state: "completed",
        payload: { name: "plan_review", title: "Plan review", kind: "other", status: "success" },
        streams: {},
      },
    ];

    const summary = summarizeToolCalls(items);
    expect(summary.map((section) => [section.category, section.count])).toEqual([
      ["plan", 2],
      ["mcp", 1],
      ["other", 1],
      ["thought", 1],
    ]);

    // Tie-breaker priority places plan after mcp and before other and thought.
    const tiedSummary = summarizeToolCalls([
      makeReasoning("r-1", "Thinking through the change"),
      makeTool("t-1", "manage_task"),
      items[2]!,
      items[3]!,
    ]);
    expect(tiedSummary.map((section) => section.category)).toEqual([
      "mcp",
      "plan",
      "other",
      "thought",
    ]);

    const planSection = summary.find((section) => section.category === "plan");
    expect(planSection).toMatchObject({
      category: "plan",
      count: 2,
      label: "plans",
      Icon: ListChecks,
    });

    const singleSummary = summarizeToolCalls([items[3]!]);
    expect(singleSummary[0]).toMatchObject({
      category: "plan",
      count: 1,
      label: "plan",
      Icon: ListChecks,
    });
  });

  it("maps canonical plan tool names and summary labels while preserving mcp and agent precedence", () => {
    for (const name of [
      "plan_handoff",
      "plan_review",
      "EnterPlanMode",
      "enter_plan_mode",
      "ExitPlanMode",
      "exit_plan_mode",
    ]) {
      expect(categorizeToolName(name)).toBe("plan");
    }

    expect(categoryFromSummaryLabel("plan")).toBe("plan");
    expect(categoryFromSummaryLabel("plans")).toBe("plan");

    const mcpPlanItem: RuntimeChatItem = {
      id: "mcp-plan",
      type: "tool_call",
      state: "completed",
      payload: { name: "plan_review", serverId: "srv", kind: "other", status: "success" },
      streams: {},
    };
    const mcpPlanWithoutServerId: RuntimeChatItem = {
      id: "mcp-plan-bare",
      type: "mcp_tool_call",
      state: "completed",
      payload: { name: "plan_review", kind: "other", status: "success" },
      streams: {},
    };
    const subAgentPlanItem: RuntimeChatItem = {
      id: "agent-plan",
      type: "tool_call",
      state: "completed",
      payload: { name: "plan_review", isSubAgent: true, kind: "other", status: "success" },
      streams: {},
    };
    const crossAgentPlanItem: RuntimeChatItem = {
      id: "crossagent-plan",
      type: "tool_call",
      state: "completed",
      payload: { name: "plan_handoff", isCrossagent: true, kind: "other", status: "success" },
      streams: {},
    };

    expect(categorizeItem(mcpPlanItem)).toBe("mcp");
    expect(categorizeItem(mcpPlanWithoutServerId)).toBe("mcp");
    expect(summarizeToolCalls([mcpPlanItem])[0]?.Icon).toBe(Plug);
    expect(categorizeItem(subAgentPlanItem)).toBe("executed");
    expect(summarizeToolCalls([subAgentPlanItem])[0]?.Icon).toBe(Terminal);
    expect(categorizeItem(crossAgentPlanItem)).toBe("executed");
  });
});

function makeFileChange(
  id: string,
  path: string,
  diffSummary: { added: number; removed: number } = { added: 1, removed: 1 },
): RuntimeChatItem {
  return {
    id,
    type: "file_change",
    state: "completed",
    payload: { path, changeKind: "edit", diffSummary },
    streams: {},
  };
}

function makeReasoning(id: string, text: string): RuntimeChatItem {
  return {
    id,
    type: "reasoning",
    state: "completed",
    streams: { reasoning_text: text },
  };
}

function makeTool(id: string, name: string): RuntimeChatItem {
  return {
    id,
    type: "tool_call",
    state: "completed",
    payload: { name, status: "success" },
    streams: {},
  };
}
// @vitest-environment node

describe("image view icon", () => {
  const read = (id: string, path: string): RuntimeChatItem => ({
    id,
    type: "dynamic_tool_call",
    state: "completed",
    streams: {},
    payload: { name: "Read", args: { file_path: path }, status: "success" },
  });

  it("marks views as images only when every view is one", () => {
    expect(summarizeToolCalls([read("a", "/w/a.png"), read("b", "/w/b.jpg")])).toEqual([
      { category: "viewed", count: 2, label: "views", Icon: ImageIcon },
    ]);
    expect(summarizeToolCalls([read("a", "/w/a.png"), read("b", "/w/b.ts")])).toEqual([
      { category: "viewed", count: 2, label: "views", Icon: Eye },
    ]);
  });
});
