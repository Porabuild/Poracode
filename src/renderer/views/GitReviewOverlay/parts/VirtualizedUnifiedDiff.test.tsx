import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DiffFile } from "@git-diff-view/react";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useAppStore } from "@/renderer/state/appStore";
import { useComposerInputInbox } from "@/renderer/state/composerInputInbox";
import { VirtualizedUnifiedDiff } from "./VirtualizedUnifiedDiff";

// jsdom has no layout, so the real virtualizer mounts no rows; mount every row instead.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (options: { count: number; getItemKey: (index: number) => string | number }) => ({
    getVirtualItems: () =>
      Array.from({ length: options.count }, (_, index) => ({
        index,
        key: options.getItemKey(index),
        start: index * 20,
      })),
    getTotalSize: () => options.count * 20,
    measureElement: () => undefined,
  }),
}));

const oldContent = `${Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n")}\n`;
const newContent = oldContent.replace("line 15\n", "line fifteen\n");
const diff = [
  "diff --git a/f.txt b/f.txt",
  "--- a/f.txt",
  "+++ b/f.txt",
  "@@ -12,7 +12,7 @@",
  " line 12",
  " line 13",
  " line 14",
  "-line 15",
  "+line fifteen",
  " line 16",
  " line 17",
  " line 18",
  "",
].join("\n");

function buildDiffFile(): DiffFile {
  const file = DiffFile.createInstance({
    oldFile: { fileName: "f.txt", fileLang: "plaintext", content: oldContent },
    newFile: { fileName: "f.txt", fileLang: "plaintext", content: newContent },
    hunks: [diff],
  });
  file.initTheme("dark");
  file.initRaw();
  file.buildUnifiedDiffLines();
  return file;
}

function renderDiff(diffFile: DiffFile) {
  return render(
    <VirtualizedUnifiedDiff
      diffFile={diffFile}
      theme="dark"
      wrapLines={false}
      filePath="f.txt"
      projectId="project-1"
      staged={false}
      worktreePath={undefined}
    />,
  );
}

describe("VirtualizedUnifiedDiff", () => {
  beforeEach(() => {
    useComposerInputInbox.setState({ itemsByComposer: {} });
    useAppStore.setState({ threads: [], view: { kind: "home" } } as never);
  });

  it("renders added and removed rows from the DiffFile", () => {
    renderDiff(buildDiffFile());
    expect(screen.getByText("line fifteen")).toBeTruthy();
    expect(screen.getByText("line 15")).toBeTruthy();
  });

  it("queues a diff comment from a row's comment button", () => {
    renderDiff(buildDiffFile());
    const buttons = screen.getAllByRole("button", { name: "Leave a comment" });
    expect(buttons.length).toBeGreaterThan(0);
    const addedRow = screen.getByText("line fifteen").closest("[data-index]");
    const rowButton = addedRow?.querySelector<HTMLButtonElement>("button");
    expect(rowButton).toBeTruthy();
    act(() => {
      fireEvent.click(rowButton as HTMLButtonElement);
    });
    const textarea = screen.getByRole("textbox", { name: "Review comment" });
    fireEvent.change(textarea, { target: { value: "please rename" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    const queued = Object.values(useComposerInputInbox.getState().itemsByComposer).flat(2);
    expect(queued).toMatchObject([
      { kind: "diff_comment", path: "f.txt", lineNumber: 15, side: "new", body: "please rename" },
    ]);
  });

  it("reveals hidden context rows after expanding a hunk", () => {
    const diffFile = buildDiffFile();
    renderDiff(diffFile);
    expect(screen.queryByText("line 5")).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "Expand all" })[0] as HTMLElement);
    expect(screen.getByText("line 5")).toBeTruthy();
  });
});
