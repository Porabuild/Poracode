import { describe, expect, it } from "vitest";
import { firstNotesLine } from "./notesPreviewText";

const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const text = (value: string) => ({ type: "text", text: value });

describe("firstNotesLine", () => {
  it("returns undefined for empty or malformed docs", () => {
    expect(firstNotesLine(null)).toBeUndefined();
    expect(firstNotesLine("doc")).toBeUndefined();
    expect(firstNotesLine({ type: "doc" })).toBeUndefined();
    expect(firstNotesLine({ type: "doc", content: [paragraph(), paragraph(text("   "))] })).toBe(
      undefined,
    );
  });

  it("returns the first non-empty block, joining its inline text", () => {
    const doc = {
      type: "doc",
      content: [
        paragraph(),
        { type: "heading", content: [text("Release "), text("plan")] },
        paragraph(text("Second line")),
      ],
    };
    expect(firstNotesLine(doc)).toBe("Release plan");
  });

  it("splits on hard breaks and descends into nested blocks", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [paragraph(text("  "), { type: "hardBreak" }, text("  Ship it  "))],
            },
          ],
        },
      ],
    };
    expect(firstNotesLine(doc)).toBe("Ship it");
  });

  it("keeps adjacent blocks on separate lines", () => {
    const doc = { type: "doc", content: [paragraph(text("One")), paragraph(text("Two"))] };
    expect(firstNotesLine(doc)).toBe("One");
  });
});
