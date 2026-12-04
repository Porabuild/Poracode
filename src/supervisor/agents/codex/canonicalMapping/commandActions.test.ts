import { describe, expect, it } from "vitest";
import { createCodexMapperState, mapCodexNotification } from "../canonicalMapping";

function mapCompletedCommand(item: Record<string, unknown>) {
  return mapCodexNotification(
    "item/completed",
    { threadId: "t", item: { id: "exec-1", type: "commandExecution", ...item } },
    createCodexMapperState("thread-1"),
  );
}

function startedCommandItemId(events: ReturnType<typeof mapCodexNotification>): string {
  const started = events[0];
  if (started?.type !== "item.started") {
    throw new Error("expected item/completed to synthesize item.started first");
  }
  expect(started.itemId).toMatch(
    /^command_execution-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  return started.itemId;
}

describe("codex commandExecution commandActions", () => {
  it("normalizes a read action on started and completed payloads", () => {
    const events = mapCompletedCommand({
      command: "pwsh -Command 'Get-Content -LiteralPath notes.txt'",
      status: "completed",
      exitCode: 0,
      commandActions: [
        {
          type: "read",
          command: "Get-Content -LiteralPath notes.txt",
          name: "notes.txt",
          path: "E:\\repo\\notes.txt",
        },
      ],
    });
    const itemId = startedCommandItemId(events);
    const actions = [{ kind: "read", path: "E:\\repo\\notes.txt", name: "notes.txt" }];
    expect(events).toStrictEqual([
      {
        type: "item.started",
        threadId: "thread-1",
        itemId,
        itemType: "command_execution",
        payload: {
          command: "pwsh -Command 'Get-Content -LiteralPath notes.txt'",
          actions,
          status: "running",
        },
      },
      {
        type: "item.completed",
        threadId: "thread-1",
        itemId,
        payload: { status: "success", exitCode: 0, actions },
      },
    ]);
  });

  it("maps listFiles and search action types to shared kinds", () => {
    const events = mapCompletedCommand({
      command: "ls",
      status: "completed",
      commandActions: [
        { type: "listFiles", command: "ls", path: "/repo/src" },
        { type: "search", command: "rg foo", query: "foo", path: "/repo" },
      ],
    });
    const itemId = startedCommandItemId(events);
    const actions = [
      { kind: "list", path: "/repo/src" },
      { kind: "search", path: "/repo", query: "foo" },
    ];
    expect(events).toStrictEqual([
      {
        type: "item.started",
        threadId: "thread-1",
        itemId,
        itemType: "command_execution",
        payload: { command: "ls", actions, status: "running" },
      },
      {
        type: "item.completed",
        threadId: "thread-1",
        itemId,
        payload: { status: "success", actions },
      },
    ]);
  });

  it("drops the whole actions array when any entry is unknown", () => {
    const events = mapCompletedCommand({
      command: "pwsh -Command \"rg -n -C 2 'x' f\"",
      status: "completed",
      commandActions: [
        { type: "read", command: "cat a", path: "/repo/a" },
        { type: "unknown", command: "git status" },
      ],
    });
    const itemId = startedCommandItemId(events);
    expect(events).toStrictEqual([
      {
        type: "item.started",
        threadId: "thread-1",
        itemId,
        itemType: "command_execution",
        payload: { command: "pwsh -Command \"rg -n -C 2 'x' f\"", status: "running" },
      },
      {
        type: "item.completed",
        threadId: "thread-1",
        itemId,
        payload: { status: "success" },
      },
    ]);
  });

  it("drops actions for an all-unknown command", () => {
    const events = mapCompletedCommand({
      command: "git status",
      status: "completed",
      commandActions: [{ type: "unknown", command: "git status" }],
    });
    const itemId = startedCommandItemId(events);
    expect(events).toStrictEqual([
      {
        type: "item.started",
        threadId: "thread-1",
        itemId,
        itemType: "command_execution",
        payload: { command: "git status", status: "running" },
      },
      {
        type: "item.completed",
        threadId: "thread-1",
        itemId,
        payload: { status: "success" },
      },
    ]);
  });
});
