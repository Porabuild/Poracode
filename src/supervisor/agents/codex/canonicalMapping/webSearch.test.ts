import { describe, expect, it } from "vitest";
import { createCodexMapperState, mapCodexNotification } from "../canonicalMapping";

function map(item: Record<string, unknown>, method: "item/started" | "item/completed") {
  return mapCodexNotification(
    method,
    { threadId: "t", item: { id: "ws-1", type: "webSearch", ...item } },
    createCodexMapperState("thread-1"),
  );
}

describe("codex webSearch action payloads", () => {
  it("does not persist args:null on the started item", () => {
    const events = map({ query: "", action: null, results: null }, "item/started");
    const started = events[0];
    if (started?.type !== "item.started") {
      throw new Error("expected item/started to emit a single item.started event");
    }
    expect(started.itemId).toMatch(
      /^web_search-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    expect(events).toStrictEqual([
      {
        type: "item.started",
        threadId: "thread-1",
        itemId: started.itemId,
        itemType: "web_search",
        payload: { query: "", name: "webSearch", status: "running" },
      },
    ]);
  });

  it("maps a multi-query search to query/queries/action/result on completion", () => {
    const events = map(
      {
        query: "OpenRGB latest release ...",
        status: "completed",
        action: {
          type: "search",
          query: "OpenRGB latest release",
          queries: ["OpenRGB latest release", "OpenRGB supported devices"],
        },
        results: [
          {
            type: "text_result",
            title: "OpenRGB - Releases",
            url: "https://openrgb.org/releases.html",
          },
          { type: "text_result", title: "Airgoo", url: "https://www.airgootech.com/" },
        ],
      },
      "item/completed",
    );
    const opened = events[0];
    if (opened?.type !== "item.started") {
      throw new Error("expected item/completed without a start to open item.started first");
    }
    expect(opened.itemId).toMatch(
      /^web_search-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    const itemId = opened.itemId;
    expect(events).toStrictEqual([
      {
        type: "item.started",
        threadId: "thread-1",
        itemId,
        itemType: "web_search",
        payload: {
          query: "OpenRGB latest release · OpenRGB supported devices",
          name: "webSearch",
          args: {
            type: "search",
            query: "OpenRGB latest release",
            queries: ["OpenRGB latest release", "OpenRGB supported devices"],
          },
          status: "running",
        },
      },
      {
        type: "item.completed",
        threadId: "thread-1",
        itemId,
        payload: {
          status: "success",
          query: "OpenRGB latest release · OpenRGB supported devices",
          resultCount: 2,
          action: "search",
          queries: ["OpenRGB latest release", "OpenRGB supported devices"],
          args: {
            type: "search",
            query: "OpenRGB latest release",
            queries: ["OpenRGB latest release", "OpenRGB supported devices"],
          },
          result: {
            contents: [
              {
                type: "text",
                text: "OpenRGB - Releases\nhttps://openrgb.org/releases.html",
              },
              { type: "text", text: "Airgoo\nhttps://www.airgootech.com/" },
            ],
          },
        },
      },
    ]);
  });

  it("maps openPage to open_page with the url as query", () => {
    const events = map(
      {
        query: "https://openrgb.org/releases.html",
        status: "completed",
        action: { type: "openPage", url: "https://openrgb.org/releases.html" },
        results: [
          {
            type: "text_result",
            title: "OpenRGB - Releases",
            url: "https://openrgb.org/releases.html",
          },
        ],
      },
      "item/completed",
    );
    const opened = events[0];
    if (opened?.type !== "item.started") {
      throw new Error("expected item/completed without a start to open item.started first");
    }
    expect(opened.itemId).toMatch(
      /^web_search-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    const itemId = opened.itemId;
    expect(events).toStrictEqual([
      {
        type: "item.started",
        threadId: "thread-1",
        itemId,
        itemType: "web_search",
        payload: {
          query: "https://openrgb.org/releases.html",
          name: "webSearch",
          args: { type: "openPage", url: "https://openrgb.org/releases.html" },
          status: "running",
        },
      },
      {
        type: "item.completed",
        threadId: "thread-1",
        itemId,
        payload: {
          status: "success",
          query: "https://openrgb.org/releases.html",
          resultCount: 1,
          action: "open_page",
          url: "https://openrgb.org/releases.html",
          args: { type: "openPage", url: "https://openrgb.org/releases.html" },
          result: {
            contents: [
              {
                type: "text",
                text: "OpenRGB - Releases\nhttps://openrgb.org/releases.html",
              },
            ],
          },
        },
      },
    ]);
  });

  it("maps findInPage to find_in_page with pattern and url", () => {
    const events = map(
      {
        status: "completed",
        action: {
          type: "findInPage",
          url: "https://openrgb.org/releases.html",
          pattern: "Release",
        },
        results: [],
      },
      "item/completed",
    );
    const opened = events[0];
    if (opened?.type !== "item.started") {
      throw new Error("expected item/completed without a start to open item.started first");
    }
    expect(opened.itemId).toMatch(
      /^web_search-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    const itemId = opened.itemId;
    expect(events).toStrictEqual([
      {
        type: "item.started",
        threadId: "thread-1",
        itemId,
        itemType: "web_search",
        payload: {
          query: "Release in https://openrgb.org/releases.html",
          name: "webSearch",
          args: {
            type: "findInPage",
            url: "https://openrgb.org/releases.html",
            pattern: "Release",
          },
          status: "running",
        },
      },
      {
        type: "item.completed",
        threadId: "thread-1",
        itemId,
        payload: {
          status: "success",
          query: "Release in https://openrgb.org/releases.html",
          resultCount: 0,
          action: "find_in_page",
          url: "https://openrgb.org/releases.html",
          pattern: "Release",
          args: {
            type: "findInPage",
            url: "https://openrgb.org/releases.html",
            pattern: "Release",
          },
        },
      },
    ]);
  });
});
