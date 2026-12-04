import { describe, expect, it } from "vitest";
import { createCodexMapperState, mapCodexNotification } from "../canonicalMapping";

describe("command execution completion", () => {
  describe.each([
    ["after a live start", true],
    ["without a retained start", false],
  ] as const)("%s", (_title, sawStart) => {
    it.each([
      ["declined", "error"],
      ["failed", "error"],
      ["completed", "success"],
    ] as const)("normalizes native %s to %s", (status, expectedStatus) => {
      const state = createCodexMapperState("thread");
      const item = {
        id: "command",
        type: "commandExecution",
        command: "pwd",
        cwd: "/fixture",
      };
      if (sawStart) mapCodexNotification("item/started", { item }, state);
      const retainedItemId = state.itemIdMap.get(item.id);

      const events = mapCodexNotification(
        "item/completed",
        { item: { ...item, status, aggregatedOutput: "", exitCode: null } },
        state,
      );
      let itemId: string;
      if (sawStart) {
        if (retainedItemId === undefined) {
          throw new Error("expected item/started to retain the command item id");
        }
        itemId = retainedItemId;
      } else {
        const opened = events[0];
        if (opened?.type !== "item.started") {
          throw new Error("expected item/completed without a start to open item.started first");
        }
        itemId = opened.itemId;
      }
      expect(itemId).toMatch(
        /^command_execution-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
      );
      expect(events).toStrictEqual([
        ...(sawStart
          ? []
          : [
              {
                type: "item.started",
                threadId: "thread",
                itemId,
                itemType: "command_execution",
                payload: { command: "pwd", cwd: "/fixture", status: "running" },
              },
            ]),
        {
          type: "item.completed",
          threadId: "thread",
          itemId,
          payload: { status: expectedStatus },
        },
      ]);
      expect(state.itemIdMap.has(item.id)).toBe(false);
      expect(state.itemTypeMap.has(item.id)).toBe(false);
    });

    it("preserves legacy completion without a native status", () => {
      const state = createCodexMapperState("thread");
      const item = {
        id: "legacy-command",
        type: "commandExecution",
        command: "pwd",
        cwd: "/fixture",
      };
      if (sawStart) mapCodexNotification("item/started", { item }, state);
      const retainedItemId = state.itemIdMap.get(item.id);
      const events = mapCodexNotification(
        "item/completed",
        { item: { ...item, exitCode: 0, aggregatedOutput: "/fixture\n" } },
        state,
      );
      let itemId: string;
      if (sawStart) {
        if (retainedItemId === undefined) {
          throw new Error("expected item/started to retain the command item id");
        }
        itemId = retainedItemId;
      } else {
        const opened = events[0];
        if (opened?.type !== "item.started") {
          throw new Error("expected item/completed without a start to open item.started first");
        }
        itemId = opened.itemId;
      }
      expect(itemId).toMatch(
        /^command_execution-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
      );
      expect(events).toStrictEqual([
        ...(sawStart
          ? []
          : [
              {
                type: "item.started",
                threadId: "thread",
                itemId,
                itemType: "command_execution",
                payload: { command: "pwd", cwd: "/fixture", status: "running" },
              },
            ]),
        {
          type: "content.delta",
          threadId: "thread",
          itemId,
          stream: "command_output",
          delta: "/fixture\n",
        },
        {
          type: "item.completed",
          threadId: "thread",
          itemId,
          payload: { exitCode: 0 },
        },
      ]);
    });
  });
});

describe("file change completion", () => {
  for (const sawStart of [true, false]) {
    it.each([
      ["declined", "error"],
      ["failed", "error"],
      ["completed", "success"],
    ] as const)(
      `normalizes native %s to %s ${sawStart ? "after a live start" : "without a retained start"}`,
      (status, expectedStatus) => {
        const state = createCodexMapperState("thread");
        const item = { id: "patch", type: "fileChange", path: "src/example.ts" };
        if (sawStart) mapCodexNotification("item/started", { item }, state);
        const retainedItemId = state.itemIdMap.get(item.id);
        const events = mapCodexNotification("item/completed", { item: { ...item, status } }, state);
        let itemId: string;
        if (sawStart) {
          if (retainedItemId === undefined) {
            throw new Error("expected item/started to retain the file change item id");
          }
          itemId = retainedItemId;
        } else {
          const opened = events[0];
          if (opened?.type !== "item.started") {
            throw new Error("expected item/completed without a start to open item.started first");
          }
          itemId = opened.itemId;
        }
        expect(itemId).toMatch(
          /^file_change-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
        );
        expect(events).toStrictEqual([
          ...(sawStart
            ? []
            : [
                {
                  type: "item.started",
                  threadId: "thread",
                  itemId,
                  itemType: "file_change",
                  payload: { path: "src/example.ts", changeKind: "edit", status: "running" },
                },
              ]),
          {
            type: "item.completed",
            threadId: "thread",
            itemId,
            payload: { path: "src/example.ts", changeKind: "edit", status: expectedStatus },
          },
        ]);
        expect(state.itemIdMap.has(item.id)).toBe(false);
        expect(state.itemTypeMap.has(item.id)).toBe(false);
      },
    );
  }
});
