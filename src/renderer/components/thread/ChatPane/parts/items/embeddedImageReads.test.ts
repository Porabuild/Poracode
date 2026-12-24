import { describe, expect, it } from "vitest";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import type { AppStoreState } from "@/renderer/state/slices/shared";
import {
  selectEmbeddedImageReadItem,
  selectThreadEmbeddedImageReads,
  selectVisibleThreadTimelineEntries,
} from "../../chatPaneSelectors";
import { collectEmbeddedImageReads, markEmbeddedFileUnloadable } from "./embeddedImageReads";
import { collectThreadGallery } from "./threadGalleryImages";

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

// Shape persisted by a real Claude thread: `Read` of a screenshot, then the answer.
const read = (id: string, path: string, extra: Partial<RuntimeChatItem> = {}): RuntimeChatItem => ({
  id,
  type: "dynamic_tool_call",
  state: "completed",
  streams: {},
  payload: {
    name: "Read",
    args: { file_path: path },
    status: "success",
    result: "",
    images: [PNG],
  },
  ...extra,
});
const answer = (
  id: string,
  text: string,
  extra: Partial<RuntimeChatItem> = {},
): RuntimeChatItem => ({
  id,
  type: "assistant_message",
  state: "completed",
  streams: { assistant_text: text },
  ...extra,
});
const prompt = (id: string): RuntimeChatItem => ({
  id,
  type: "user_message",
  state: "completed",
  streams: {},
  payload: { content: [{ kind: "text", text: "go" }] },
});
const command = (id: string, text = "capture"): RuntimeChatItem => ({
  id,
  type: "command_execution",
  state: "completed",
  streams: {},
  payload: { command: text, status: "success" },
});
const ids = (items: RuntimeChatItem[], roots = {}) => [
  ...collectEmbeddedImageReads(items, roots).keys(),
];

function storeState(threadId: string, items: RuntimeChatItem[], version = 1): AppStoreState {
  return {
    runtimeItemIdsByThread: { [threadId]: items.map((item) => item.id) },
    runtimeItemsByIdByThread: {
      [threadId]: Object.fromEntries(items.map((item) => [item.id, item])),
    },
    runtimeStructuralVersionByThread: { [threadId]: version },
  } as unknown as AppStoreState;
}

describe("collectEmbeddedImageReads", () => {
  it("matches a read whose file the answer embeds", () => {
    expect(
      ids([prompt("u"), read("r", "/w/a.png"), answer("a", "Done\n\n![A](/w/a.png)")]),
    ).toEqual(["r"]);
  });

  it("matches relative, file:// and Windows spellings of the same file", () => {
    expect(
      ids([read("r", "/w/tmp/a.png"), answer("a", "![A](tmp/a.png)")], { projectRoot: "/w" }),
    ).toEqual(["r"]);
    expect(ids([read("r", "/w/a b.png"), answer("a", "![A](file:///w/a%20b.png)")])).toEqual(["r"]);
    expect(ids([read("r", "C:\\w\\a.png"), answer("a", "![A](C:/w/a.png)")])).toEqual(["r"]);
  });

  it("keeps earlier reads of a file the agent rewrote", () => {
    expect(
      ids([
        read("old", "/w/a.png"),
        command("c"),
        read("new", "/w/a.png"),
        answer("a", "![A](/w/a.png)"),
      ]),
    ).toEqual(["new"]);
  });

  it("keeps a read when something may have rewritten the file before the answer", () => {
    const edited: RuntimeChatItem = {
      id: "f",
      type: "file_change",
      state: "completed",
      streams: {},
      payload: { path: "/w/a.png", changeKind: "edit" },
    };
    const embed = answer("a", "![A](/w/a.png)");
    expect(ids([read("r", "/w/a.png"), command("c", "sips -Z 800 a.png"), embed])).toEqual([]);
    expect(ids([read("r", "/w/a.png"), edited, embed])).toEqual([]);
    expect(ids([read("r", "/w/a.png"), command("c", "git status"), embed])).toEqual(["r"]);
  });

  it("keeps reads of other files, other turns and unfinished answers", () => {
    expect(ids([read("r", "/w/b.png"), answer("a", "![A](/w/a.png)")])).toEqual([]);
    expect(ids([read("r", "/w/a.png"), prompt("u"), answer("a", "![A](/w/a.png)")])).toEqual([]);
    expect(
      ids([read("r", "/w/a.png"), answer("a", "![A](/w/a.png)", { state: "updated" })]),
    ).toEqual([]);
    expect(ids([read("r", "/w/a.png"), answer("a", "`![A](/w/a.png)`")])).toEqual([]);
  });

  it("keeps generated images and calls that read several files", () => {
    const generated = read("g", "/w/a.png", {
      payload: { name: "generate_image", args: { path: "/w/a.png" }, images: [PNG] },
    });
    const several = read("s", "", {
      payload: { name: "Read", args: { paths: ["/w/a.png", "/w/b.png"] }, images: [PNG, PNG] },
    });
    expect(ids([generated, several, answer("a", "![A](/w/a.png)")])).toEqual([]);
  });

  it("scopes sub-agent transcripts separately", () => {
    expect(
      ids([read("child", "/w/a.png", { parentItemId: "p" }), answer("a", "![A](/w/a.png)")]),
    ).toEqual([]);
  });
});

describe("embedded reads in the transcript", () => {
  it("folds the read into the tool group once the answer completes", () => {
    const threadId = "embedded-read-completes";
    const before = [
      prompt("u"),
      command("c"),
      read("r", "/w/a.png"),
      answer("a", "![A](/w/a.png)", { state: "updated" }),
    ];
    expect(
      selectVisibleThreadTimelineEntries(storeState(threadId, before), threadId),
    ).toContainEqual({ kind: "image_group", id: "image-group:r", itemIds: ["r"] });

    const after = [...before.slice(0, 3), answer("a", "![A](/w/a.png)")];
    const state = storeState(threadId, after, 2);
    expect(selectVisibleThreadTimelineEntries(state, threadId)).toEqual([
      { kind: "item", id: "u" },
      { kind: "tool_call_group", id: "tool-call-group:c", itemIds: ["c", "r"] },
      { kind: "item", id: "a" },
    ]);
    expect(selectEmbeddedImageReadItem(state, threadId, "a", "/w/a.png")?.id).toBe("r");
  });

  it("keeps the set reference-stable when a later message adds nothing", () => {
    const threadId = "embedded-read-stable";
    const items = [read("r", "/w/a.png"), answer("a", "![A](/w/a.png)")];
    const first = selectThreadEmbeddedImageReads(storeState(threadId, items), threadId);
    const next = storeState(threadId, [...items, answer("b", "More")], 2);
    expect(selectThreadEmbeddedImageReads(next, threadId)).toBe(first);
  });

  it("falls back to the version each answer showed when turns reuse a path", () => {
    const threadId = "embedded-read-two-turns";
    const state = storeState(threadId, [
      read("r1", "/w/a.png"),
      answer("a1", "![A](/w/a.png)"),
      prompt("u"),
      read("r2", "/w/a.png"),
      answer("a2", "![A](/w/a.png)"),
    ]);
    expect(selectEmbeddedImageReadItem(state, threadId, "a1", "/w/a.png")?.id).toBe("r1");
    expect(selectEmbeddedImageReadItem(state, threadId, "a2", "/w/a.png")?.id).toBe("r2");
  });

  it("keeps the stored picture in the gallery when the embedded file cannot show", () => {
    const items = [read("gone", "/w/a.png"), answer("a", "![A](/w/a.png)")];
    const pending = collectThreadGallery(items, { remoteLocalImageUrl: () => "" });
    expect(pending.images.map((image) => image.src)).toEqual([PNG]);

    markEmbeddedFileUnloadable("gone");
    expect(collectThreadGallery(items).images.map((image) => image.src)).toEqual([PNG]);
  });

  it("lists the picture once in the gallery", () => {
    const { images } = collectThreadGallery([read("r", "/w/a.png"), answer("a", "![A](/w/a.png)")]);
    expect(images.map((image) => image.src)).toEqual(["poracode-local://local/w/a.png?rev=a"]);
  });
});
