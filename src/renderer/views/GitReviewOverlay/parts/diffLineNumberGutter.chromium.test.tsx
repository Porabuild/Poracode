import { DiffFile, DiffView } from "@git-diff-view/react";
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
// Same order as the app (main.tsx first), so the cascade between them is real.
import "@/renderer/tailwind.css";
import "@git-diff-view/react/styles/diff-view.css";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { VirtualizedUnifiedDiff } from "./VirtualizedUnifiedDiff";

const PANEL_WIDTH = 360;

/** A one-line change at `changedLine` of a file whose lines are too long for the panel. */
function buildDiffFile(changedLine: number): DiffFile {
  const lines = Array.from({ length: changedLine }, (_, i) => `${i + 1}_${"x".repeat(120)}`);
  const oldContent = `${lines.join("\n")}\n`;
  const newContent = `${[...lines.slice(0, -1), "changed"].join("\n")}\n`;
  const file = DiffFile.createInstance({
    oldFile: { fileName: "f.txt", fileLang: "plaintext", content: oldContent },
    newFile: { fileName: "f.txt", fileLang: "plaintext", content: newContent },
    hunks: [
      [
        "--- a/f.txt",
        "+++ b/f.txt",
        `@@ -${changedLine - 1},2 +${changedLine - 1},2 @@`,
        ` ${lines.at(-2)}`,
        `-${lines.at(-1)}`,
        "+changed",
        "",
      ].join("\n"),
    ],
  });
  file.initTheme("dark");
  file.initRaw();
  file.buildUnifiedDiffLines();
  return file;
}

async function measureGutter(changedLine: number, renderer: "table" | "virtual", wrap: boolean) {
  const diffFile = buildDiffFile(changedLine);
  const { container } = render(
    <div style={{ width: PANEL_WIDTH }}>
      {renderer === "table" ? (
        <DiffView
          diffFile={diffFile}
          diffViewMode={4}
          diffViewTheme="dark"
          diffViewFontSize={12}
          diffViewWrap={wrap}
          diffViewAddWidget
        />
      ) : (
        <VirtualizedUnifiedDiff
          diffFile={diffFile}
          theme="dark"
          wrapLines={wrap}
          filePath="f.txt"
          projectId="project-1"
          staged={false}
          worktreePath={undefined}
        />
      )}
    </div>,
  );
  const number = await waitFor(() => {
    const match = [...container.querySelectorAll("span")].find(
      (span) =>
        span.childElementCount === 0 &&
        span.textContent === String(changedLine) &&
        span.getBoundingClientRect().width > 0,
    );
    if (!match) throw new Error("Line number not rendered");
    return match;
  });
  const gutter = (
    renderer === "table" ? number.closest(".diff-line-num") : number.parentElement
  ) as HTMLElement;
  const range = document.createRange();
  range.selectNodeContents(number);
  const textRect = range.getBoundingClientRect();
  const gutterRect = gutter.getBoundingClientRect();
  const table = container.querySelector(".unified-diff-table");
  const result = {
    width: gutterRect.width,
    text: textRect.width,
    before: textRect.left - gutterRect.left,
    after: gutterRect.right - textRect.right,
    tableWidth: table?.getBoundingClientRect().width,
  };
  cleanup();
  return result;
}

describe("diff line-number gutter in a narrow panel", () => {
  afterEach(cleanup);

  it.each([
    { renderer: "table", wrap: false },
    { renderer: "table", wrap: true },
    { renderer: "virtual", wrap: false },
    { renderer: "virtual", wrap: true },
  ] as const)(
    "fits the largest number, at least 3 digits ($renderer, wrap: $wrap)",
    async ({ renderer, wrap }) => {
      const short = await measureGutter(9, renderer, wrap);
      const three = await measureGutter(999, renderer, wrap);
      const long = await measureGutter(12345, renderer, wrap);

      for (const gutter of [short, three, long]) {
        expect(gutter.before).toBeGreaterThanOrEqual(4);
        expect(gutter.after).toBeGreaterThanOrEqual(4);
      }
      expect(short.width).toBeCloseTo(three.width, 0);
      expect(long.width).toBeGreaterThan(three.width);
      // No reserved space beyond the padding around the largest number.
      expect(long.width - long.text).toBeLessThanOrEqual(14);
      expect(three.width - three.text).toBeLessThanOrEqual(14);
    },
  );

  it("keeps a wrapped diff inside the panel", async () => {
    const { tableWidth } = await measureGutter(12345, "table", true);
    expect(tableWidth).toBeLessThanOrEqual(PANEL_WIDTH);
  });
});
