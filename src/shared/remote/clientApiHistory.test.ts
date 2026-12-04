import { describe, expect, it, vi } from "vitest";
import { RemoteDesktopClient } from "./client";
import type { RemoteFetch } from "./clientTypes";

const thread = {
  id: "thread",
  projectId: "project",
  title: "History",
  agentKind: "fixture",
  config: { model: "default" },
  status: "idle",
  attention: "none",
  canResumeWithConfig: false,
  archived: false,
  done: false,
  starred: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const response = () => ({
  kind: "events",
  thread,
  snapshotSeq: 10,
  runtimeResumeCursor: "cursor",
  completedTurns: [],
  contextUsage: null,
  batches: [
    {
      seq: 9,
      events: [
        {
          type: "content.delta",
          threadId: "thread",
          itemId: "reply",
          stream: "assistant_text",
          delta: "text",
        },
      ],
    },
  ],
});

describe("bounded historical reads", () => {
  it("authenticates detail and replay routes, encodes identities and declares negotiated caps", async () => {
    const fetchImpl = vi.fn<RemoteFetch>(async (url) =>
      Response.json(
        String(url).includes("/changes")
          ? response()
          : {
              item: {
                id: "command/id",
                type: "command_execution",
                state: "completed",
                streams: { command_output: "Stored" },
              },
            },
      ),
    );
    const client = new RemoteDesktopClient("https://host.test", "private-token", fetchImpl);
    expect(
      (await client.threadHistoryItem("thread space", "command/id")).streams.command_output,
    ).toBe("Stored");
    await client.resumeThreadHistory("thread", "hr1.cursor", {
      afterSeq: 7,
      targetTimelineEntryCount: 20,
      omitScrollback: true,
    });
    for (const [url, init] of fetchImpl.mock.calls) {
      const parsed = new URL(String(url));
      expect(parsed.searchParams.get("notices")).toBe("v1");
      expect(Number(parsed.searchParams.get("maxBytes"))).toBeGreaterThan(0);
      expect(Number(parsed.searchParams.get("maxDecodeBytes"))).toBeGreaterThan(0);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer private-token");
      expect(parsed.href).not.toContain("private-token");
    }
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain(
      "thread%20space/history/items/command%2Fid",
    );
    const resumeUrl = new URL(String(fetchImpl.mock.calls[1]?.[0]));
    expect(resumeUrl.searchParams.get("afterSeq")).toBe("7");
    expect(resumeUrl.searchParams.get("deferBodies")).toBe("file_change");
    expect(resumeUrl.searchParams.get("targetTimelineEntryCount")).toBe("20");
    expect(resumeUrl.searchParams.get("omitScrollback")).toBe("1");
  });

  it("reads the prompt index from an authenticated, encoded route and validates it", async () => {
    const fetchImpl = vi.fn<RemoteFetch>(async () =>
      Response.json({
        prompts: [{ itemId: "prompt/1", position: 4, text: "Hello" }],
        truncated: true,
      }),
    );
    const client = new RemoteDesktopClient("https://host.test", "private-token", fetchImpl);

    await expect(client.threadPromptIndex("thread space")).resolves.toEqual({
      prompts: [{ itemId: "prompt/1", position: 4, text: "Hello" }],
      truncated: true,
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toContain("/api/threads/thread%20space/history/prompts");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer private-token");

    const malformed = new RemoteDesktopClient("https://host.test", "token", async () =>
      Response.json({ prompts: [{ itemId: "", position: -1, text: 1 }] }),
    );
    await expect(malformed.threadPromptIndex("thread")).rejects.toThrow(/history prompt index/);
  });

  it("rejects a buffered detail response after cancellation", async () => {
    const held = Promise.withResolvers<void>();
    const fetchImpl = vi.fn<RemoteFetch>(async () => {
      await held.promise;
      return Response.json({
        item: { id: "command", type: "command_execution", state: "completed", streams: {} },
      });
    });
    const client = new RemoteDesktopClient("https://host.test", "token", fetchImpl);
    const controller = new AbortController();
    const read = client.threadHistoryItem("thread", "command", { signal: controller.signal });
    controller.abort();
    held.resolve();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it.each([
    {
      input: "thread",
      expected: "History resume response has a different thread or sequence identity.",
    },
    {
      input: "event-owner",
      expected: "History resume response has a different thread or sequence identity.",
    },
    {
      input: "future-sequence",
      expected: "History resume response has a different thread or sequence identity.",
    },
    {
      input: "reversed-sequence",
      expected: "History resume response is out of sequence.",
    },
  ])("rejects invalid replay $input", async ({ input, expected }) => {
    const body = response();
    if (input === "thread") body.thread = { ...thread, id: "foreign" };
    if (input === "event-owner") body.batches[0]!.events[0]!.threadId = "foreign";
    if (input === "future-sequence") body.batches[0]!.seq = 11;
    if (input === "reversed-sequence") body.batches.push({ ...body.batches[0]!, seq: 8 });
    const client = new RemoteDesktopClient("https://host.test", "token", async () =>
      Response.json(body),
    );
    await expect(client.resumeThreadHistory("thread", "cursor")).rejects.toThrowError(
      new Error(expected),
    );
  });

  it("preserves a typed detail refusal without retrying or loading full history", async () => {
    const fetchImpl = vi.fn<RemoteFetch>(async () =>
      Response.json(
        { error: { code: "read_item_too_large", message: "Too large." } },
        { status: 422 },
      ),
    );
    const client = new RemoteDesktopClient("https://host.test", "token", fetchImpl);
    await expect(client.threadHistoryItem("thread", "command")).rejects.toMatchObject({
      status: 422,
      code: "read_item_too_large",
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("exposes the located item with its canonical position while preserving the plain detail return", async () => {
    const detail = {
      item: {
        id: "command/id",
        type: "command_execution",
        state: "completed",
        streams: { command_output: "Stored" },
      },
      position: 220,
    };
    const fetchImpl = vi.fn<RemoteFetch>(async () => Response.json(detail));
    const client = new RemoteDesktopClient("https://host.test", "private-token", fetchImpl);
    await expect(client.threadHistoryLocatedItem("thread space", "command/id")).resolves.toEqual(
      detail,
    );
    await expect(client.threadHistoryItem("thread space", "command/id")).resolves.toEqual(
      detail.item,
    );
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer private-token");
      expect(String(url)).toContain("thread%20space/history/items/command%2Fid");
    }
  });

  it("parses an older item-detail response that has no position", async () => {
    const item = {
      id: "command",
      type: "command_execution",
      state: "completed",
      streams: {},
    };
    const fetchImpl = vi.fn<RemoteFetch>(async () => Response.json({ item }));
    const client = new RemoteDesktopClient("https://host.test", "token", fetchImpl);
    await expect(client.threadHistoryLocatedItem("thread", "command")).resolves.toEqual({ item });
    await expect(client.threadHistoryItem("thread", "command")).resolves.toEqual(item);
  });
});
