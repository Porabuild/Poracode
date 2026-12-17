import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useAppStore } from "@/renderer/state/appStore";
import {
  forgetRuntimeHistoryBoundary,
  runtimeHistoryBoundary,
} from "@/renderer/state/runtimeHistoryBoundary";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import { useThreadHistoryIndexStore } from "@/renderer/state/threadHistoryIndexStore";
import { pathRefUrl } from "./ChatPane/parts/items/markdownPathRefs";
import {
  collectThreadArtifacts,
  collectThreadFilesAndArtifacts,
  splitThreadArtifacts,
  useThreadFilesAndArtifacts,
} from "./threadArtifacts";
import { resolveThreadTranscriptMarkdownFormatter } from "./threadTranscriptMarkdown";

function message(id: string, text: string): RuntimeChatItem {
  return {
    id,
    type: "assistant_message",
    state: "completed",
    payload: { content: [{ kind: "text", text }] },
    streams: {},
  };
}

describe("collectThreadArtifacts", () => {
  it("normalizes slash-prefixed Windows links before display and deduplication", () => {
    const internal = pathRefUrl({ kind: "file", path: "/E:/work/report.md", line: 20 });
    expect(
      collectThreadArtifacts([
        message(
          "windows",
          `[Report](/E:/work/report.md:20) [Internal](${internal}) [File URL](file:///E:/work/report.md) [Encoded](</e:/My%20Files/notes.txt>) [POSIX](/tmp/notes.txt) [UNC](file://server/share/notes.txt)`,
        ),
      ]),
    ).toEqual([
      { target: "E:/work/report.md", name: "report.md", external: false, category: "artifact" },
      { target: "e:/My Files/notes.txt", name: "notes.txt", external: false, category: "artifact" },
      { target: "/tmp/notes.txt", name: "notes.txt", external: false, category: "artifact" },
      {
        target: "//server/share/notes.txt",
        name: "notes.txt",
        external: false,
        category: "artifact",
      },
    ]);
  });

  it("normalizes slash-prefixed Windows attachments", () => {
    const item: RuntimeChatItem = {
      id: "attachment",
      type: "user_message",
      state: "completed",
      payload: { content: [{ kind: "file", path: "/E:/work/input.csv", name: "Input data" }] },
      streams: {},
    };
    expect(collectThreadArtifacts([item])).toEqual([
      { target: "E:/work/input.csv", name: "Input data", external: false, category: "file" },
    ]);
  });

  it("uses the provider's transcript formatter for native output citations and keeps formatter caches separate", () => {
    const item = message(
      "native",
      ':codex-file-citation{path="D:/Output files/report.pdf" purpose="output"}',
    );
    expect(collectThreadArtifacts([item])).toEqual([]);
    expect(
      collectThreadArtifacts([item], resolveThreadTranscriptMarkdownFormatter("codex")),
    ).toEqual([
      {
        target: "D:/Output files/report.pdf",
        name: "report.pdf",
        external: false,
        category: "file",
      },
    ]);
    expect(collectThreadArtifacts([item])).toEqual([]);
  });

  it("collects attachments and output links newest first without duplicate files, images, or videos", () => {
    const attached: RuntimeChatItem = {
      id: "user",
      type: "user_message",
      state: "completed",
      payload: {
        content: [
          { kind: "file", path: "/tmp/input.csv", name: "Input data" },
          { kind: "file", path: "/tmp/picture.png" },
          { kind: "file", path: "/tmp/recording.mp4", mimeType: "video/mp4" },
        ],
      },
      streams: {},
    };
    expect(
      collectThreadArtifacts([
        attached,
        message("a", "[Report](report.pdf) [Demo](demo.webm)"),
        message(
          "b",
          "[Report](report.pdf) [Download](https://example.com/results.zip?token=abc) [Clip](https://example.com/clip.mp4) ![Preview](preview.png) ![Video](clip.mov)",
        ),
      ]),
    ).toEqual([
      { target: "report.pdf", name: "report.pdf", external: false, category: "file" },
      {
        target: "https://example.com/results.zip?token=abc",
        name: "results.zip",
        external: true,
        category: "file",
      },
      { target: "/tmp/input.csv", name: "Input data", external: false, category: "file" },
    ]);
  });

  it("preserves custom file attachment names and matches all deliverable extensions for external URLs", () => {
    const attached: RuntimeChatItem = {
      id: "user-custom",
      type: "user_message",
      state: "completed",
      payload: {
        content: [{ kind: "file", path: "/repo/doc.pdf", name: "Custom Report" }],
      },
      streams: {},
    };
    expect(
      collectThreadArtifacts([
        attached,
        message(
          "later",
          "[doc.pdf](/repo/doc.pdf) [Book](https://example.com/guide.epub) [Audio](https://example.com/note.m4a)",
        ),
      ]),
    ).toEqual([
      { target: "/repo/doc.pdf", name: "Custom Report", external: false, category: "file" },
      {
        target: "https://example.com/guide.epub",
        name: "guide.epub",
        external: true,
        category: "file",
      },
      {
        target: "https://example.com/note.m4a",
        name: "note.m4a",
        external: true,
        category: "file",
      },
    ]);
  });

  it("supports reference links, encoded file names, Windows paths and internal path links", () => {
    const internal = pathRefUrl({ kind: "file", path: "/tmp/Build report.docx", line: 2 });
    expect(
      collectThreadArtifacts([
        message(
          "a",
          `[One][report]\n\n[report]: file:///C:/My%20Files/report.pdf\n\n[Two](${internal})\n\n[Three](<C:/Output/slides.pptx>)`,
        ),
      ]).map((entry) => entry.target),
    ).toEqual(["C:/My Files/report.pdf", "/tmp/Build report.docx", "C:/Output/slides.pptx"]);
  });

  it("ignores code, ordinary websites, unsafe schemes, folders, unrecognized path versions and unfinished or delegated messages", () => {
    const item = message(
      "a",
      "`[Code](code.pdf)`\n\n```md\n[Example](example.pdf)\n```\n\n[Site](https://example.com) [Unsafe](javascript:evil.pdf) [Data](data:text/plain,a.pdf) [Folder](output/) [Future](https://poracode.local/path/v99/report.pdf)",
    );
    expect(
      collectThreadArtifacts([
        item,
        { ...message("b", "[Partial](partial.pdf)"), state: "updated" },
        { ...message("c", "[Child](child.pdf)"), parentItemId: "tool" },
      ]),
    ).toEqual([]);
  });

  it("uses the authoritative final message instead of stale streamed text", () => {
    const item = message("a", "[Final](final.pdf)");
    item.payload = {
      content: [{ kind: "text", text: "[Final](final.pdf)" }],
      displayAuthoritative: true,
    };
    item.streams = { assistant_text: "[Draft](draft.pdf)" };
    expect(collectThreadArtifacts([item]).map((entry) => entry.target)).toEqual(["final.pdf"]);
  });

  it("splits user attachments and generated deliverables into Files and workspace references into Artifacts", () => {
    const attached: RuntimeChatItem = {
      id: "user",
      type: "user_message",
      state: "completed",
      payload: {
        content: [{ kind: "file", path: "/repo/src/App.tsx", name: "App.tsx" }],
      },
      streams: {},
    };
    const work = message(
      "work",
      "[App.tsx](src/App.tsx:12) [Panel](src/Panel.tsx) [Data](./data.csv:5) [Summary](summary.pdf)",
    );
    const followUp = message("later", "[App](/repo/src/App.tsx)");

    expect(collectThreadFilesAndArtifacts([attached, work, followUp])).toEqual({
      files: [
        { target: "/repo/src/App.tsx", name: "App.tsx", external: false, category: "file" },
        { target: "summary.pdf", name: "summary.pdf", external: false, category: "file" },
      ],
      artifacts: [
        { target: "src/App.tsx", name: "App.tsx", external: false, category: "artifact" },
        { target: "src/Panel.tsx", name: "Panel.tsx", external: false, category: "artifact" },
        { target: "./data.csv", name: "data.csv", external: false, category: "artifact" },
      ],
    });

    expect(
      splitThreadArtifacts([
        { target: "report.pdf", name: "report.pdf", external: false, category: "file" },
        { target: "src/index.ts", name: "index.ts", external: false, category: "artifact" },
      ]),
    ).toEqual({
      files: [{ target: "report.pdf", name: "report.pdf", external: false, category: "file" }],
      artifacts: [
        { target: "src/index.ts", name: "index.ts", external: false, category: "artifact" },
      ],
    });
  });
});

describe("useThreadFilesAndArtifacts with the history index", () => {
  const threadId = "thread-history-index-artifacts-1";
  const olderItem = message("older", "[Old](old.pdf)");
  const loadedItem = message("loaded", "[New](new.pdf)");

  afterEach(() => {
    forgetRuntimeHistoryBoundary(threadId);
    useThreadHistoryIndexStore.setState({ byThreadId: {} });
  });

  function seedStores() {
    useAppStore.setState({
      threads: [],
      projects: [],
      runtimeItemIdsByThread: { [threadId]: [loadedItem.id] },
      runtimeItemsByIdByThread: { [threadId]: { [loadedItem.id]: loadedItem } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    const boundary = runtimeHistoryBoundary(threadId);
    useThreadHistoryIndexStore.getState().setThreadHistoryIndexEntry(threadId, {
      status: "complete",
      items: [olderItem],
      boundary,
      generation: boundary.generation,
    });
  }

  it("includes the older prefix newest-first, and a stale generation excludes it", () => {
    seedStores();
    const hook = renderHook(() => useThreadFilesAndArtifacts(threadId));
    expect(hook.result.current.files.map((file) => file.target)).toEqual(["new.pdf", "old.pdf"]);

    const boundary = runtimeHistoryBoundary(threadId);
    act(() => {
      useThreadHistoryIndexStore.getState().setThreadHistoryIndexEntry(threadId, {
        status: "complete",
        items: [olderItem],
        boundary,
        generation: {},
      });
    });
    expect(hook.result.current.files.map((file) => file.target)).toEqual(["new.pdf"]);
  });

  it("skips markdown parsing on thousands of bracketed non-link markers while still collecting inline and reference links", () => {
    const bracketLoad = Array.from(
      { length: 10_000 },
      (_, idx) => `[slw-t1-text-${idx}] xxxxxxxxxx`,
    ).join(" ");
    expect(collectThreadFilesAndArtifacts([message("brackets", bracketLoad)])).toEqual({
      files: [],
      artifacts: [],
    });
    const refMsg = message("ref", "See [Spec][s]\n\n[s]: docs/spec.md");
    expect(collectThreadFilesAndArtifacts([refMsg]).artifacts.map((a) => a.target)).toEqual([
      "docs/spec.md",
    ]);
  });
});
