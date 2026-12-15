import { expect, test } from "bun:test";
import type { RuntimeChatItem } from "../../desktop/presentation";
import { groupHeader, toolRow } from "./model";

const readFileTool = {
  id: "t1",
  type: "tool_call",
  state: "completed",
  payload: {
    name: "Read",
    kind: "readfile",
    title: "Read tool",
    status: "success",
    args: { file_path: "/repo/src/app.ts" },
    result: "1: const port = 3000\n2: start({ port })",
  },
  streams: {},
} as unknown as RuntimeChatItem;

test("a readfile-kind tool shows its read body", () => {
  const row = toolRow(readFileTool);
  expect(row?.hasBody).toBe(true);
  const body = row?.body();
  expect(body?.kind).toBe("code");
  expect(body && "text" in body ? body.text : "").toContain("const port = 3000");
});

test("plan_handoff and plan_review use the plan glyph, plan group category, and markdown section", () => {
  const handoff = {
    id: "p1",
    type: "tool_call",
    state: "completed",
    payload: {
      name: "plan_handoff",
      title: "Plan handoff",
      kind: "other",
      status: "success",
      args: { plan: "## Plan\n- Step 1" },
    },
    streams: {},
  } as unknown as RuntimeChatItem;

  const review = {
    id: "p2",
    type: "tool_call",
    state: "completed",
    payload: {
      name: "plan_review",
      title: "Plan review",
      kind: "other",
      status: "success",
      args: { reason: "Status report:\n- **Done**" },
      result: "Plan mode is on.",
    },
    streams: {},
  } as unknown as RuntimeChatItem;

  const handoffRow = toolRow(handoff);
  expect(handoffRow?.glyph).toBe("☑");
  expect(handoffRow?.hasBody).toBe(true);
  expect(handoffRow?.body()).toEqual({
    kind: "sections",
    sections: [{ text: "## Plan\n- Step 1", markdown: true }],
  });

  const reviewRow = toolRow(review);
  expect(reviewRow?.glyph).toBe("☑");
  expect(reviewRow?.body()).toEqual({
    kind: "sections",
    sections: [
      { text: "Status report:\n- **Done**", markdown: true },
      { label: "result", text: "Plan mode is on." },
    ],
  });

  const header = groupHeader([handoff, review]);
  expect(header).toEqual({
    kind: "sections",
    sections: [{ glyph: "☑", count: 2, label: "plans", meta: [], running: false }],
  });
});

test("canonical plan tools preserve extraArgs, cover EnterPlanMode variants, and exclude mcp_tool_call", () => {
  const withExtraArgs = {
    id: "p3",
    type: "tool_call",
    state: "completed",
    payload: {
      name: "enter_plan_mode",
      title: "Enter plan mode",
      kind: "other",
      status: "success",
      args: { reason: "Pause to plan", checkpoint: 3 },
      result: "Waiting for plan.",
    },
    streams: {},
  } as unknown as RuntimeChatItem;

  const extraRow = toolRow(withExtraArgs);
  expect(extraRow?.glyph).toBe("☑");
  expect(extraRow?.body()).toEqual({
    kind: "sections",
    sections: [
      { text: "Pause to plan", markdown: true },
      { label: "args", text: JSON.stringify({ checkpoint: 3 }, null, 2), language: "json" },
      { label: "result", text: "Waiting for plan." },
    ],
  });

  const mcpPlan = {
    id: "p4",
    type: "mcp_tool_call",
    state: "completed",
    payload: {
      name: "plan_review",
      title: "plan_review",
      kind: "other",
      status: "success",
      args: { reason: "MCP payload" },
    },
    streams: {},
  } as unknown as RuntimeChatItem;

  const mcpRow = toolRow(mcpPlan);
  expect(mcpRow?.glyph).not.toBe("☑");
  expect(mcpRow?.body()).toEqual({
    kind: "sections",
    sections: [
      { label: "args", text: JSON.stringify({ reason: "MCP payload" }, null, 2), language: "json" },
    ],
  });
});
