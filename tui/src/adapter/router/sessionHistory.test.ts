import { expect, test, spyOn } from "bun:test";
import * as S from "./test-support";

const url = "http://poracode.invalid/api/session/ses_thread-1/message?limit=1";
const turn = {
  anchorItemId: "answer",
  startedAt: "2026-01-02T00:00:00Z",
  endedAt: "2026-01-02T00:01:00Z",
};
const user = {
  id: "prompt",
  type: "user_message",
  state: "completed",
  payload: { content: [] },
  streams: {},
};
const answer = {
  id: "answer",
  type: "assistant_message",
  state: "completed",
  payload: { content: [] },
  streams: { assistant_text: "done" },
};

test("opening a session shares bounded history and scroll-up preserves older turn times without reseeding", async () => {
  const calls: string[] = [];
  const client = S.promptClient({
    boundedThreadHistory: async () => {
      calls.push("history");
      return {
        negotiation: "bounded",
        page: {
          runtimeItems: [
            {
              type: "goal",
              payload: {
                action: "set",
                objective: "Finish",
                status: "active",
                availableActions: [],
              },
            },
          ],
          contextUsage: { usedTokens: 42, maxTokens: 100 },
          completedTurns: [],
          completedTurnsNextCursor: "older",
        },
      };
    },
    boundedThreadTurns: async ({ cursor }: { cursor: string }) => {
      calls.push("turns:" + cursor);
      return { turns: [turn], completedTurnsNextCursor: null };
    },
    latestThreadGoalItem: async () => {
      calls.push("goal");
      return null;
    },
    threadContextUsage: async () => {
      calls.push("context");
      return null;
    },
    threadCompletedTurns: async () => {
      calls.push("all turns");
      return [];
    },
    callRemoteProcedure: async (name: string) => {
      calls.push(name);
      return { turns: [{ anchorItemId: "answer" }] };
    },
    threadRuntimeItemsPage: async ({ beforePosition }: { beforePosition?: number }) =>
      beforePosition === 10
        ? { items: [user, answer], nextCursor: null }
        : { items: [{ ...user, id: "new" }], nextCursor: 10 },
  });
  const { value, events } = S.router(client, S.bootstrap.home, () => {
    calls.push("interests");
  });
  const emit = spyOn(events, "emit");
  try {
    const first = await (await value.handle(new Request(url))).json();
    expect(first.cursor.next).toBeString();
    expect(calls.toSorted()).toEqual(
      [
        "interests",
        "history",
        "turns:older",
        "getThreadFollowUpQueue",
        "readThreadBackgroundTasks",
        "listFileCheckpoints",
      ].sort(),
    );
    expect(await value.goalState("ses_thread-1")).toMatchObject({ objective: "Finish" });
    calls.length = 0;
    const older = await (
      await value.handle(new Request(url + "&cursor=" + first.cursor.next))
    ).json();
    expect(older.data).toContainEqual(
      expect.objectContaining({ id: "msg_prompt", time: { created: Date.parse(turn.startedAt) } }),
    );
    expect(calls).toEqual([]);
    expect(
      emit.mock.calls.filter(([event]) => event.type === "session.usage.updated"),
    ).toHaveLength(1);
  } finally {
    emit.mockRestore();
    events.dispose();
  }
});

test("legacy history shares the complete turn array without requesting continuations", async () => {
  let reads = 0;
  const { value } = S.router(
    S.promptClient({
      boundedThreadHistory: async () => {
        reads++;
        return {
          negotiation: "legacy",
          page: { runtimeItems: [], completedTurns: [turn], contextUsage: null },
        };
      },
      threadRuntimeItemsPage: async () => ({ items: [user, answer], nextCursor: null }),
      callRemoteProcedure: async () => ({ turns: [{ anchorItemId: "answer" }] }),
    }),
  );
  const page = await (await value.handle(new Request(url))).json();
  expect(page.data).toContainEqual(
    expect.objectContaining({ id: "msg_prompt", time: { created: Date.parse(turn.startedAt) } }),
  );
  expect(reads).toBe(1);
});
