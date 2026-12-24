import { describe, expect, it } from "vitest";
import { remoteImageRef } from "@/shared/remote/imageRef";
import type { RemoteImageRefValue } from "@/shared/remote";
import type { RemoteImageReadiness } from "@/renderer/state/remoteServers/environmentSessions";
import type { RemoteServerRecord, RemoteServersState } from "@/renderer/state/remoteServers/types";
import {
  buildGalleryResolversFromState,
  collectThreadGallery,
  collectThreadGalleryImages,
  extractMarkdownGalleryImages,
  selectRemoteGalleryRevision,
} from "./threadGalleryImages";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";

function userItem(id: string, blocks: unknown[]): RuntimeChatItem {
  return {
    id,
    type: "user_message",
    state: "completed",
    payload: { content: blocks },
    streams: {},
  };
}

function assistantItem(id: string, content: unknown[], text = ""): RuntimeChatItem {
  return {
    id,
    type: "assistant_message",
    state: "completed",
    payload: { content },
    streams: text ? { assistant_text: text } : {},
  };
}

function attachmentImage(path: string, name: string): unknown {
  return {
    kind: "image",
    source: "attachment",
    path,
    name,
    mimeType: "image/png",
    dataUrl: "",
  };
}

const EMPTY_READINESS: RemoteImageReadiness = {
  resolveRef: () => "",
  subscribeRef: () => () => undefined,
  requestRef: () => undefined,
  resolvePath: () => "",
  subscribePath: () => () => undefined,
  requestPath: () => undefined,
};

describe("threadGalleryImages", () => {
  describe("collectThreadGalleryImages", () => {
    const toolRowTypes = ["image_view", "tool_call", "mcp_tool_call", "dynamic_tool_call"] as const;
    const first = "data:image/png;base64,AAAA";
    const second = "data:image/png;base64,BBBB";

    it.each(toolRowTypes)("collects all distinct images within a %s row newest-first", (type) => {
      const item: RuntimeChatItem = {
        id: "multiple",
        type,
        state: "completed",
        streams: {},
        payload: { status: "success", images: [first, second, first] },
      };
      expect(collectThreadGalleryImages([item])).toEqual([
        {
          alt: "Generated image",
          fileName: "generated-image.png",
          mime: "image/png",
          src: "data:image/png;base64,AAAA",
        },
        {
          alt: "Generated image",
          fileName: "generated-image.png",
          mime: "image/png",
          src: "data:image/png;base64,BBBB",
        },
      ]);
    });

    it.each(toolRowTypes)("collects all images within a %s row newest-first", (type) => {
      const item: RuntimeChatItem = {
        id: "multiple",
        type,
        state: "completed",
        streams: {},
        payload: { status: "success", images: [first, second] },
      };
      expect(collectThreadGalleryImages([item])).toEqual([
        {
          alt: "Generated image",
          fileName: "generated-image.png",
          mime: "image/png",
          src: "data:image/png;base64,BBBB",
        },
        {
          alt: "Generated image",
          fileName: "generated-image.png",
          mime: "image/png",
          src: "data:image/png;base64,AAAA",
        },
      ]);
    });

    it("collects user attachment images newest-first", () => {
      const items = [
        userItem("u1", [
          attachmentImage("/tmp/a.png", "a.png"),
          { kind: "file", source: "attachment", path: "/tmp/b.jpg", name: "b.jpg" },
          { kind: "file", source: "attachment", path: "/tmp/c.txt", name: "c.txt" },
        ]),
      ];
      expect(collectThreadGalleryImages(items, {})).toEqual([
        {
          alt: "b.jpg",
          fileName: "b.jpg",
          mime: "image/jpeg",
          src: "poracode-local://local/tmp/b.jpg",
        },
        {
          alt: "a.png",
          fileName: "a.png",
          mime: "image/png",
          src: "poracode-local://local/tmp/a.png",
        },
      ]);
    });

    it("collects later thread items before earlier items", () => {
      expect(
        collectThreadGalleryImages(
          [
            userItem("older", [attachmentImage("/tmp/older.png", "older.png")]),
            userItem("newer", [attachmentImage("/tmp/newer.png", "newer.png")]),
          ],
          {},
        ),
      ).toEqual([
        {
          alt: "newer.png",
          fileName: "newer.png",
          mime: "image/png",
          src: "poracode-local://local/tmp/newer.png",
        },
        {
          alt: "older.png",
          fileName: "older.png",
          mime: "image/png",
          src: "poracode-local://local/tmp/older.png",
        },
      ]);
    });

    it("resolves remote attachment paths through the desktop endpoint", () => {
      const items = [userItem("u1", [attachmentImage("/tmp/a.png", "a.png")])];
      expect(
        collectThreadGalleryImages(items, {
          imageUrlForPath: (p) => `https://desktop/images?path=${encodeURIComponent(p)}`,
        }),
      ).toEqual([
        {
          alt: "a.png",
          fileName: "a.png",
          mime: "image/png",
          src: "https://desktop/images?path=%2Ftmp%2Fa.png",
        },
      ]);
    });

    it("collects assistant image blocks and markdown images newest-first", () => {
      const items = [
        assistantItem(
          "a1",
          [
            {
              kind: "image",
              dataUrl: "data:image/png;base64,AAAA",
              mimeType: "image/png",
              name: "gen.png",
            },
          ],
          "Here ![alt](https://example.test/x.png) done",
        ),
      ];
      // Newest display position first: structured blocks paint after inline
      // markdown, so the block leads when iterating newest-first.
      expect(collectThreadGalleryImages(items, {})).toEqual([
        {
          alt: "gen.png",
          fileName: "gen-png.png",
          mime: "image/png",
          src: "data:image/png;base64,AAAA",
        },
        {
          alt: "alt",
          fileName: "x.png",
          mime: "image/png",
          src: "https://example.test/x.png",
        },
      ]);
    });

    it("collects generated image_view tool images", () => {
      const tool: RuntimeChatItem = {
        id: "t1",
        type: "image_view",
        state: "completed",
        payload: {
          name: "imageGeneration",
          status: "success",
          result: { image: "data:image/png;base64,BBBB" },
        },
        streams: {},
      };
      expect(collectThreadGalleryImages([tool], {})).toEqual([
        {
          alt: "Generated image",
          fileName: "generated-image.png",
          mime: "image/png",
          src: "data:image/png;base64,BBBB",
        },
      ]);
    });

    it("skips errored image_view rows like the transcript does", () => {
      const tool: RuntimeChatItem = {
        id: "t1",
        type: "image_view",
        state: "completed",
        payload: {
          name: "imageGeneration",
          status: "error",
          result: { image: "data:image/png;base64,BBB" },
        },
        streams: {},
      };
      expect(collectThreadGalleryImages([tool], {})).toEqual([]);
    });

    it("skips sub-agent children that render in the overlay", () => {
      const child: RuntimeChatItem = {
        ...assistantItem(
          "child-1",
          [
            {
              kind: "image",
              dataUrl: "data:image/png;base64,AAA",
              mimeType: "image/png",
              name: "gen.png",
            },
          ],
          "",
        ),
        parentItemId: "agent-1",
      };
      expect(collectThreadGalleryImages([child], {})).toEqual([]);
    });

    it("skips host-held refs without a resolver (remote, no session)", () => {
      const tool: RuntimeChatItem = {
        id: "t1",
        type: "image_view",
        state: "completed",
        payload: {
          name: "imageView",
          status: "success",
          result: {
            image: {
              __poracodeImageRef: {
                threadId: "t",
                itemId: "t1",
                path: ["result", "image"],
                mime: "image/png",
                bytes: 1234,
                width: 8,
                height: 8,
              },
            },
          },
        },
        streams: {},
      };
      // Without remoteImageRefUrl (and no global bridge resolver in jsdom) the
      // row falls back to the inert accordion — the gallery must agree.
      expect(collectThreadGalleryImages([tool], {})).toEqual([]);
    });

    it("deduplicates identical URLs while preserving order", () => {
      const items = [
        assistantItem(
          "a1",
          [],
          "![one](https://example.test/x.png) ![two](https://example.test/x.png)",
        ),
      ];
      expect(collectThreadGalleryImages(items, {})).toEqual([
        {
          alt: "two",
          fileName: "x.png",
          mime: "image/png",
          src: "https://example.test/x.png",
        },
      ]);
    });
  });

  describe("collectThreadGallery", () => {
    it("tracks all pending and ready tool coordinates before URL deduplication", () => {
      const refs: RemoteImageRefValue[] = [0, 1, 2].map((index) => ({
        threadId: "thread",
        itemId: "multiple",
        path: ["images", index],
        mime: "image/png",
        bytes: 100,
      }));
      const item: RuntimeChatItem = {
        id: "multiple",
        type: "tool_call",
        state: "completed",
        streams: {},
        payload: { images: refs.map(remoteImageRef) },
      };
      expect(
        collectThreadGallery([item], {
          remoteImageRefUrl: (ref) => (ref.path[1] === 0 ? "" : "blob:shared"),
        }),
      ).toEqual({
        images: [
          {
            alt: "Generated image",
            fileName: "generated-image.png",
            mime: "image/png",
            src: "blob:shared",
          },
        ],
        pendingRemoteRefs: [
          {
            bytes: 100,
            itemId: "multiple",
            mime: "image/png",
            path: ["images", 0],
            threadId: "thread",
          },
        ],
        pendingRemotePaths: [],
        readyRemoteRefs: [
          {
            bytes: 100,
            itemId: "multiple",
            mime: "image/png",
            path: ["images", 2],
            threadId: "thread",
          },
          {
            bytes: 100,
            itemId: "multiple",
            mime: "image/png",
            path: ["images", 1],
            threadId: "thread",
          },
        ],
        readyRemotePaths: [],
      });
    });

    it("retains a pending remote attachment path while its resolver returns an empty URL", () => {
      const items = [userItem("u1", [attachmentImage("/tmp/a.png", "a.png")])];
      expect(collectThreadGallery(items, { imageUrlForPath: () => "" })).toEqual({
        images: [],
        pendingRemoteRefs: [],
        pendingRemotePaths: ["/tmp/a.png"],
        readyRemoteRefs: [],
        readyRemotePaths: [],
      });
    });

    it("retains a remote attachment path as ready once its resolver returns a blob URL", () => {
      const items = [userItem("u1", [attachmentImage("/tmp/a.png", "a.png")])];
      expect(collectThreadGallery(items, { imageUrlForPath: () => "blob:attachment" })).toEqual({
        images: [
          {
            alt: "a.png",
            fileName: "a.png",
            mime: "image/png",
            src: "blob:attachment",
          },
        ],
        pendingRemoteRefs: [],
        pendingRemotePaths: [],
        readyRemoteRefs: [],
        readyRemotePaths: ["/tmp/a.png"],
      });
    });

    it("retains both ready coordinates when identical resolved URLs collapse to one gallery entry", () => {
      const refs = ["older", "newer"].map((itemId) => ({
        threadId: "thread",
        itemId,
        path: ["images", 0],
        mime: "image/png",
        bytes: 4,
      }));
      const items = refs.map(
        (ref) =>
          ({
            id: ref.itemId,
            type: "image_view",
            state: "completed",
            streams: {},
            payload: { images: [remoteImageRef(ref)] },
          }) as RuntimeChatItem,
      );
      expect(collectThreadGallery(items, { remoteImageRefUrl: () => "blob:shared" })).toEqual({
        images: [
          {
            alt: "Generated image",
            fileName: "generated-image.png",
            mime: "image/png",
            src: "blob:shared",
          },
        ],
        pendingRemoteRefs: [],
        pendingRemotePaths: [],
        readyRemoteRefs: [
          {
            bytes: 4,
            itemId: "newer",
            mime: "image/png",
            path: ["images", 0],
            threadId: "thread",
          },
          {
            bytes: 4,
            itemId: "older",
            mime: "image/png",
            path: ["images", 0],
            threadId: "thread",
          },
        ],
        readyRemotePaths: [],
      });
    });

    it("tracks ready and pending remote Markdown paths", () => {
      const item = assistantItem(
        "image",
        [],
        "![first](images/ready.png) ![second](images/pending.png)",
      );
      expect(
        collectThreadGallery([item], {
          projectRoot: "/project",
          remoteLocalImageUrl: (url) => (url.includes("/ready.png") ? "blob:ready" : ""),
        }),
      ).toEqual({
        images: [
          {
            alt: "first",
            fileName: "ready.png",
            mime: "image/png",
            src: "blob:ready",
          },
        ],
        pendingRemoteRefs: [],
        pendingRemotePaths: ["/project/images/pending.png\0image"],
        readyRemoteRefs: [],
        readyRemotePaths: ["/project/images/ready.png\0image"],
      });
    });

    it("keeps native Markdown paths outside byte-cache readiness", () => {
      const item = assistantItem(
        "image",
        [],
        "![first](images/ready.png) ![second](images/pending.png)",
      );
      expect(
        collectThreadGallery([item], {
          projectRoot: "/project",
          remoteLocalImageUrl: (url) => url,
        }),
      ).toEqual({
        images: [
          {
            alt: "second",
            fileName: "pending.png",
            mime: "image/png",
            src: "poracode-local://local/project/images/pending.png?rev=image",
          },
          {
            alt: "first",
            fileName: "ready.png",
            mime: "image/png",
            src: "poracode-local://local/project/images/ready.png?rev=image",
          },
        ],
        pendingRemoteRefs: [],
        pendingRemotePaths: [],
        readyRemoteRefs: [],
        readyRemotePaths: [],
      });
    });

    it("uses the host path decoder for ready Windows Markdown provenance", () => {
      expect(
        collectThreadGallery([assistantItem("image", [], "![win](/images/ready.png)")], {
          projectRoot: "/project",
          remoteLocalImageUrl: () => "blob:windows",
          localImagePathForUrl: () => "C:/project/ready.png",
        }),
      ).toEqual({
        images: [
          {
            alt: "win",
            fileName: "ready.png",
            mime: "image/png",
            src: "blob:windows",
          },
        ],
        pendingRemoteRefs: [],
        pendingRemotePaths: [],
        readyRemoteRefs: [],
        readyRemotePaths: ["C:/project/ready.png"],
      });
    });

    it("does not duplicate user-attached images when a tool call reads them back", () => {
      const userPath = "/Users/me/.poracode-nightly.host-v1/attachments/draft-6c9670/Image 1.png";
      const droppedPath = "/Users/me/Desktop/bug.png";
      const items: RuntimeChatItem[] = [
        {
          id: "user-1",
          type: "user_message",
          state: "completed",
          streams: {},
          payload: {
            content: [
              {
                kind: "image",
                source: "attachment",
                path: userPath,
                mimeType: "image/png",
                name: "Image 1.png",
              },
              {
                kind: "image",
                source: "attachment",
                path: droppedPath,
                mimeType: "image/png",
                name: "bug.png",
              },
            ],
          },
        },
        {
          id: "read-managed",
          type: "tool_call",
          state: "completed",
          streams: {},
          payload: {
            name: "read_file",
            kind: "read",
            args: { path: userPath },
            status: "success",
            images: [
              "data:image/webp;base64,UklGRi4AAABXRUJQVlA4ICIAAABwAQCdASoCAAEAAUAmJZQCdAFAAAD+/DeBV/fU6D4r4AAA",
            ],
          },
        },
        {
          id: "read-dropped",
          type: "tool_call",
          state: "completed",
          streams: {},
          payload: {
            name: "Read",
            args: { file_path: droppedPath },
            status: "success",
            images: [
              "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
            ],
          },
        },
        {
          id: "read-agent-screenshot",
          type: "tool_call",
          state: "completed",
          streams: {},
          payload: {
            name: "read_file",
            kind: "read",
            args: { path: "/tmp/agent-shot.png" },
            status: "success",
            images: [
              "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADklEQVQImWPgEpH7D8IACDMCd75ivFQAAAAASUVORK5CYII=",
            ],
          },
        },
      ];
      // 2 user attachments + 1 agent-captured screenshot read = 3 total (no echoes).
      expect(collectThreadGallery(items)).toEqual({
        images: [
          {
            alt: "Generated image",
            fileName: "generated-image.png",
            mime: "image/png",
            src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADklEQVQImWPgEpH7D8IACDMCd75ivFQAAAAASUVORK5CYII=",
          },
          {
            alt: "bug.png",
            fileName: "bug.png",
            mime: "image/png",
            src: "poracode-local://local/Users/me/Desktop/bug.png",
          },
          {
            alt: "Image 1.png",
            fileName: "Image 1.png",
            mime: "image/png",
            src: "poracode-local://local/Users/me/.poracode-nightly.host-v1/attachments/draft-6c9670/Image%201.png",
          },
        ],
        pendingRemoteRefs: [],
        pendingRemotePaths: [],
        readyRemoteRefs: [],
        readyRemotePaths: [],
      });
    });

    function hostRef(): RemoteImageRefValue {
      return {
        threadId: "t",
        itemId: "i",
        path: ["images", 0],
        mime: "image/png",
        bytes: 1,
        width: 4,
        height: 4,
      };
    }

    function refBlock(): unknown {
      return { kind: "image", dataUrl: remoteImageRef(hostRef()), name: "host.png" };
    }

    it("reports a pending host-held ref separately instead of dropping or painting it", () => {
      expect(
        collectThreadGallery([assistantItem("a1", [refBlock()])], {
          remoteImageRefUrl: () => "",
        }),
      ).toEqual({
        images: [],
        pendingRemoteRefs: [
          {
            bytes: 1,
            height: 4,
            itemId: "i",
            mime: "image/png",
            path: ["images", 0],
            threadId: "t",
            width: 4,
          },
        ],
        pendingRemotePaths: [],
        readyRemoteRefs: [],
        readyRemotePaths: [],
      });
    });

    it("includes the host-held ref once its resolver is ready", () => {
      expect(
        collectThreadGallery([assistantItem("a1", [refBlock()])], {
          remoteImageRefUrl: () => "blob:ready",
        }),
      ).toEqual({
        images: [
          {
            alt: "host.png",
            fileName: "host-png.png",
            mime: "image/png",
            src: "blob:ready",
          },
        ],
        pendingRemoteRefs: [],
        pendingRemotePaths: [],
        readyRemoteRefs: [
          {
            bytes: 1,
            height: 4,
            itemId: "i",
            mime: "image/png",
            path: ["images", 0],
            threadId: "t",
            width: 4,
          },
        ],
        readyRemotePaths: [],
      });
    });
  });

  describe("extractMarkdownGalleryImages", () => {
    it("extracts markdown images and resolves project-relative targets", () => {
      expect(
        extractMarkdownGalleryImages("See ![shot](images/a.png)", {
          projectRoot: "/proj",
        }),
      ).toEqual([
        {
          alt: "shot",
          fileName: "a.png",
          mime: "image/png",
          src: "poracode-local://local/proj/images/a.png",
        },
      ]);
    });

    it("does not hide remote image resolver failures", () => {
      expect(() =>
        extractMarkdownGalleryImages("![shot](images/a.png)", {
          projectRoot: "/proj",
          remoteLocalImageUrl: () => {
            throw new Error("resolver failed");
          },
        }),
      ).toThrow("resolver failed");
    });

    it("retains Markdown and HTML image metadata through opaque remote URLs", () => {
      expect(
        extractMarkdownGalleryImages(
          '![preview](images/original.webp) <img src="/tmp/animation.gif" alt="Animation">',
          {
            projectRoot: "/proj",
            remoteLocalImageUrl: () => "https://desktop/images?token=opaque",
          },
        ),
      ).toEqual([
        {
          src: "https://desktop/images?token=opaque",
          alt: "preview",
          fileName: "original.webp",
          mime: "image/webp",
        },
        {
          src: "https://desktop/images?token=opaque",
          alt: "Animation",
          fileName: "animation.gif",
          mime: "image/gif",
        },
      ]);
    });

    it("skips a relative markdown target that is not an image", () => {
      expect(extractMarkdownGalleryImages("See ![doc](notes/readme.md)", {})).toEqual([]);
    });

    it("returns no gallery images for text without image syntax", () => {
      expect(extractMarkdownGalleryImages("no images here", {})).toEqual([]);
    });

    it("skips a markdown data: target the transcript sanitizer strips", () => {
      expect(extractMarkdownGalleryImages("![inline](data:image/png;base64,AAA)", {})).toEqual([]);
    });

    it("skips a markdown blob: target the transcript sanitizer strips", () => {
      expect(extractMarkdownGalleryImages("![blob](blob:abc-123)", {})).toEqual([]);
    });

    it("skips images hidden inside fenced code blocks", () => {
      const text = [
        "Real ![one](https://example.test/one.png)",
        "```",
        "![hidden](https://tracker.example/pixel.png)",
        "```",
        "Tail ![two](https://example.test/two.png)",
      ].join("\n");
      expect(extractMarkdownGalleryImages(text, {})).toEqual([
        {
          alt: "one",
          fileName: "one.png",
          mime: "image/png",
          src: "https://example.test/one.png",
        },
        {
          alt: "two",
          fileName: "two.png",
          mime: "image/png",
          src: "https://example.test/two.png",
        },
      ]);
    });

    it("skips tilde-fenced and HTML-commented image syntax", () => {
      const text = [
        "~~~",
        "![fenced](https://tracker.example/fenced.png)",
        "~~~",
        "<!-- ![commented](https://tracker.example/commented.png) -->",
        "![visible](https://example.test/visible.png)",
      ].join("\n");
      expect(extractMarkdownGalleryImages(text, {})).toEqual([
        {
          alt: "visible",
          fileName: "visible.png",
          mime: "image/png",
          src: "https://example.test/visible.png",
        },
      ]);
    });

    it("skips images in stripped raw HTML and ignores data-src", () => {
      const text = [
        '<script><img src="https://tracker.example/script.png"></script>',
        '<style><img src="https://tracker.example/style.png"></style>',
        '<img data-src="https://tracker.example/data.png">',
        '<img src="https://example.test/visible.png?a=1&amp;b=2">',
      ].join("\n");
      expect(extractMarkdownGalleryImages(text, {})).toEqual([
        {
          alt: "visible.png?a=1&b=2",
          fileName: "visible.png",
          mime: "image/png",
          src: "https://example.test/visible.png?a=1&b=2",
        },
      ]);
    });

    it("skips images hidden inside inline code spans", () => {
      expect(
        extractMarkdownGalleryImages(
          "Use `![x](https://example.test/x.png)` literally, then ![y](https://example.test/y.png)",
          {},
        ),
      ).toEqual([
        {
          alt: "y",
          fileName: "y.png",
          mime: "image/png",
          src: "https://example.test/y.png",
        },
      ]);
    });

    it("uses parsed markdown destinations and reference images", () => {
      expect(
        extractMarkdownGalleryImages(
          "![balanced](https://example.test/image_(1).png) ![reference][shot]\n\n[shot]: https://example.test/ref.png",
          {},
        ),
      ).toEqual([
        {
          alt: "balanced",
          fileName: "image_(1).png",
          mime: "image/png",
          src: "https://example.test/image_(1).png",
        },
        {
          alt: "reference",
          fileName: "ref.png",
          mime: "image/png",
          src: "https://example.test/ref.png",
        },
      ]);
    });

    it("resolves an absolute HTML img path (renderer parity)", () => {
      expect(extractMarkdownGalleryImages('<img src="/tmp/a.png" alt="a">', {})).toEqual([
        {
          alt: "a",
          fileName: "a.png",
          mime: "image/png",
          src: "poracode-local://local/tmp/a.png",
        },
      ]);
    });

    it("skips a root-relative HTML img path (renderer parity)", () => {
      expect(extractMarkdownGalleryImages('<img src="images/a.png" alt="a">', {})).toEqual([]);
    });

    it("emits mixed markdown and HTML images in document order", () => {
      expect(
        extractMarkdownGalleryImages(
          '<img src="https://example.test/first.png"> then ![second](https://example.test/second.png)',
          {},
        ),
      ).toEqual([
        {
          alt: "first.png",
          fileName: "first.png",
          mime: "image/png",
          src: "https://example.test/first.png",
        },
        {
          alt: "second",
          fileName: "second.png",
          mime: "image/png",
          src: "https://example.test/second.png",
        },
      ]);
    });

    it("resolves file:// markdown, reference, and HTML images and excludes videos and invalid file URLs", () => {
      expect(
        extractMarkdownGalleryImages(
          [
            "![Option A](file:///Users/me/My%20Shot.jpg)",
            "![Ref][shot]",
            '<img src="file:///tmp/html%20shot.png" alt="HTML">',
            "![Demo](file:///tmp/clip.mp4)",
            "![Bad](file:///tmp/bad%ZZ.png)",
            "![NotImage](file:///etc/passwd)",
            "",
            "[shot]: file:///tmp/ref%20shot.webp",
          ].join("\n"),
          {},
        ),
      ).toEqual([
        {
          alt: "Option A",
          fileName: "My Shot.jpg",
          mime: "image/jpeg",
          src: "poracode-local://local/Users/me/My%20Shot.jpg",
        },
        {
          alt: "Ref",
          fileName: "ref shot.webp",
          mime: "image/webp",
          src: "poracode-local://local/tmp/ref%20shot.webp",
        },
        {
          alt: "HTML",
          fileName: "html shot.png",
          mime: "image/png",
          src: "poracode-local://local/tmp/html%20shot.png",
        },
      ]);
    });

    it("resolves file:// markdown images through remoteLocalImageUrl and lightboxReadiness", () => {
      const images = extractMarkdownGalleryImages("![Option B](file:///Users/me/proposal_b.jpg)", {
        remoteLocalImageUrl: () => "",
        localImagePathForUrl: (url) => url.replace("poracode-local://local", ""),
        lightboxReadiness: EMPTY_READINESS,
      });
      expect(images).toHaveLength(1);
      expect(images[0]).toMatchObject({
        src: "",
        alt: "Option B",
        fileName: "proposal_b.jpg",
        mime: "image/jpeg",
      });
      expect(images[0]?.resource?.key).toBe("path:/Users/me/proposal_b.jpg");
    });

    it("matches transcript pre-parse rewriting for unencoded-space file:// and Windows dot-folder paths", () => {
      expect(
        extractMarkdownGalleryImages(
          "![Spaces](file:///Users/me/My Folder/proposal_b.jpg)\n\n![Win](C:\\Users\\me\\.grok\\proposal_b.jpg)",
          {},
        ),
      ).toEqual([
        {
          alt: "Spaces",
          fileName: "proposal_b.jpg",
          mime: "image/jpeg",
          src: "poracode-local://local/Users/me/My%20Folder/proposal_b.jpg",
        },
        {
          alt: "Win",
          fileName: "proposal_b.jpg",
          mime: "image/jpeg",
          src: "poracode-local://local/C:/Users/me/.grok/proposal_b.jpg",
        },
      ]);
    });

    it("deduplicates equivalent file:// and bare POSIX paths in thread gallery collection", () => {
      const result = collectThreadGallery([
        assistantItem("a1", [], "![One](file:///tmp/a.png) ![Two](/tmp/a.png)"),
      ]);
      expect(result.images).toEqual([
        {
          alt: "Two",
          fileName: "a.png",
          mime: "image/png",
          src: "poracode-local://local/tmp/a.png?rev=a1",
        },
      ]);
    });
  });

  describe("a file rewritten under the same name", () => {
    const items = [
      assistantItem("a1", [], "![Shot](/tmp/shot.png)"),
      assistantItem("a2", [], "![Shot](/tmp/shot.png)"),
    ];

    it("gives each message its own local image URL", () => {
      const images = collectThreadGalleryImages(items, {});
      expect(images).toHaveLength(2);
      expect(new Set(images.map((image) => image.src)).size).toBe(2);
      for (const image of images) {
        expect(new URL(image.src).pathname).toBe("/tmp/shot.png");
        expect(image).toMatchObject({ fileName: "shot.png", mime: "image/png" });
      }
    });

    it("watches a separate cache coordinate for each message", () => {
      const result = collectThreadGallery(items, { remoteLocalImageUrl: () => "" });
      expect(new Set(result.pendingRemotePaths).size).toBe(2);
    });
  });

  describe("selectRemoteGalleryRevision", () => {
    const ENV_KEY = "conn-child";
    const CHILD_DESKTOP = "child-desktop";

    const environment: RemoteServerRecord = {
      connectionId: ENV_KEY,
      desktopId: CHILD_DESKTOP,
      label: "Child",
      endpoint: "http://127.0.0.1:49153/api/environments/x/proxy/",
      accessToken: "child-access",
      scopes: ["session:read"],
      transport: {
        kind: "environment",
        parentConnectionId: "conn-parent",
        environmentId: "e1",
        childDesktopId: CHILD_DESKTOP,
      },
    } as RemoteServerRecord;

    const state = {
      servers: [environment],
      runtime: { [ENV_KEY]: { status: "online" as const } },
    } as unknown as RemoteServersState;

    it("keys the gallery revision by the environment connection key", () => {
      expect(selectRemoteGalleryRevision(state, ENV_KEY)).toBe(
        "http://127.0.0.1:49153/api/environments/x/proxy/\u0000child-access\u0000online",
      );
    });

    it("returns an empty revision for an unknown connection key", () => {
      expect(selectRemoteGalleryRevision(state, CHILD_DESKTOP)).toBe("\u0000\u0000offline");
    });
  });

  it("keeps the host preview stand-in on a pending lightbox image", () => {
    const preview = "data:image/png;base64,AAAA";
    const tool: RuntimeChatItem = {
      id: "t1",
      type: "image_view",
      state: "completed",
      payload: {
        name: "imageView",
        status: "success",
        result: {
          image: {
            __poracodeImageRef: {
              threadId: "t",
              itemId: "t1",
              path: ["result", "image"],
              mime: "image/png",
              bytes: 300_000,
              width: 8,
              height: 8,
              preview,
            },
          },
        },
      },
      streams: {},
    };
    const gallery = collectThreadGalleryImages([tool], {
      remoteImageRefUrl: () => "",
      lightboxReadiness: EMPTY_READINESS,
    });
    expect(gallery).toHaveLength(1);
    expect(gallery[0]?.src).toBe("");
    expect(gallery[0]?.stripPreviewSrc).toBe(preview);
    expect(gallery[0]?.previewSrc).toBeUndefined();
    expect(gallery[0]?.resource?.requestPreview).toEqual(expect.any(Function));
  });

  it("builds local project image roots", () => {
    const local = buildGalleryResolversFromState(
      {
        runtimeItemIdsByThread: {},
        runtimeItemsByIdByThread: {},
        threads: [{ id: "t1", projectId: "p1", agentKind: "codex" }],
        projects: [{ id: "p1", location: { kind: "windows" as const, path: "E:\\work\\project" } }],
      },
      "t1",
    );
    expect(local.projectRoot).toBe("E:\\work\\project");
  });

  it("skips client draft asset paths when collecting user attachment images", () => {
    const draftPath = "poracode-draft-asset:11111111-1111-4111-8111-111111111111/Image%201.png";
    const remotePath = "/remote/attachments/ready.png";
    const item = userItem("u-draft", [
      attachmentImage(draftPath, "Image 1.png"),
      {
        kind: "file",
        source: "attachment",
        path: draftPath,
        name: "Image 1.png",
        mimeType: "image/png",
      },
      attachmentImage(remotePath, "ready.png"),
    ]);

    const result = collectThreadGallery([item], {
      imageUrlForPath: (path) => (path === remotePath ? "blob:ready" : `unexpected:${path}`),
    });

    expect(result.images).toEqual([
      {
        src: "blob:ready",
        alt: "ready.png",
        fileName: "ready.png",
        mime: "image/png",
      },
    ]);
    expect(result.pendingRemotePaths).toEqual([]);
  });
});
