// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { CanonicalContentBlock } from "@/shared/contracts";
import {
  compactInlinePieces,
  hasChipPiece,
  inlinePiecesFromContent,
  inlinePiecesFromText,
  type PromptInlinePiece,
} from "./promptInlinePieces";

function skillBlock(
  extra: Partial<Extract<CanonicalContentBlock, { kind: "skill" }>> = {},
): CanonicalContentBlock {
  return {
    kind: "skill",
    name: "finalize",
    invocation: "$finalize",
    provider: "fixture",
    scope: "project",
    ...extra,
  } as CanonicalContentBlock;
}

/** Pieces without their React keys, for readable expectations. */
function shape(pieces: PromptInlinePiece[]) {
  return pieces.map((piece) =>
    piece.kind === "text" ? piece.text : `[${JSON.stringify(piece.chip)}]`,
  );
}

describe("inlinePiecesFromContent", () => {
  it("turns a skill block into a skill chip between its text", () => {
    const pieces = inlinePiecesFromContent([
      { kind: "text", text: "run " },
      skillBlock(),
      { kind: "text", text: " now" },
    ]);
    expect(pieces).toEqual([
      { kind: "text", key: "text-0", text: "run " },
      { kind: "chip", key: "skill-1-finalize", chip: { kind: "skill", name: "finalize" } },
      { kind: "text", key: "text-2", text: " now" },
    ]);
  });

  it("keeps the plugin identity of a whole-plugin mention", () => {
    const pieces = inlinePiecesFromContent([
      skillBlock({ name: "build", invocation: "@Acme", pluginId: "acme", pluginName: "Acme" }),
    ]);
    expect(pieces).toEqual([
      {
        kind: "chip",
        key: "skill-0-build",
        chip: { kind: "skill", name: "build", pluginId: "acme", pluginName: "Acme" },
      },
    ]);
  });

  it("turns a leading slash command typed as text into one chip and keeps its separating space", () => {
    const pieces = inlinePiecesFromContent([{ kind: "text", text: "/goal ship it" }]);
    expect(pieces).toEqual([
      { kind: "chip", key: "command", chip: { kind: "command", command: "goal" } },
      { kind: "text", key: "text-0", text: " ship it" },
    ]);
  });

  it("drops trailing-only whitespace after a standalone leading slash command", () => {
    expect(inlinePiecesFromContent([{ kind: "text", text: "/goal   " }])).toEqual([
      { kind: "chip", key: "command", chip: { kind: "command", command: "goal" } },
    ]);
  });

  it("shows an ACP /skill: command as a skill-flavoured command chip", () => {
    const pieces = inlinePiecesFromContent([{ kind: "text", text: "/skill:review please" }]);
    expect(pieces).toEqual([
      {
        kind: "chip",
        key: "command",
        chip: { kind: "command", command: "review", skillName: "review" },
      },
      { kind: "text", key: "text-0", text: " please" },
    ]);
  });

  it("keeps a slash skill block as that skill rather than a plain command", () => {
    const pieces = inlinePiecesFromContent([
      skillBlock({ name: "code-review", invocation: "/code-review" }),
      { kind: "text", text: " the diff" },
    ]);
    expect(pieces).toEqual([
      {
        kind: "chip",
        key: "skill-0-code-review",
        chip: { kind: "skill", name: "code-review" },
      },
      { kind: "text", key: "text-1", text: " the diff" },
    ]);
  });

  it("covers mcp, thread and file mentions and leaves attachments out", () => {
    const pieces = inlinePiecesFromContent([
      { kind: "mcp", id: "mcp-1", name: "github" } as CanonicalContentBlock,
      { kind: "thread", threadId: "t1", title: "Earlier" } as CanonicalContentBlock,
      { kind: "file", path: "src/a.ts" } as CanonicalContentBlock,
      { kind: "file", path: "shot.png", source: "attachment" } as CanonicalContentBlock,
    ]);
    expect(pieces).toEqual([
      { kind: "chip", key: "mcp-0-github", chip: { kind: "mcp", name: "github" } },
      {
        kind: "chip",
        key: "thread-1-t1",
        chip: { kind: "thread", threadId: "t1", title: "Earlier" },
      },
      { kind: "chip", key: "file-2-src/a.ts", chip: { kind: "file", path: "src/a.ts" } },
    ]);
  });

  it("reports whether a message renders as chips", () => {
    const chips = (content: CanonicalContentBlock[]) =>
      hasChipPiece(inlinePiecesFromContent(content));
    expect(chips([{ kind: "text", text: "plain words" }])).toBe(false);
    expect(chips([{ kind: "text", text: "/goal x" }])).toBe(true);
    expect(chips([skillBlock()])).toBe(true);
  });
});

describe("inlinePiecesFromText", () => {
  it("chips a $skill token anywhere in the text", () => {
    expect(inlinePiecesFromText("then $finalize it")).toEqual([
      { kind: "text", key: "text-0", text: "then " },
      { kind: "chip", key: "skill-5-finalize", chip: { kind: "skill", name: "finalize" } },
      { kind: "text", key: "text-14", text: " it" },
    ]);
  });

  it("chips a leading slash command and keeps its separating space", () => {
    expect(inlinePiecesFromText("/code-review fix login")).toEqual([
      { kind: "chip", key: "command", chip: { kind: "command", command: "code-review" } },
      { kind: "text", key: "text-0", text: " fix login" },
    ]);
  });

  it("drops trailing whitespace after a standalone slash command", () => {
    expect(inlinePiecesFromText("/goal   ")).toEqual([
      { kind: "chip", key: "command", chip: { kind: "command", command: "goal" } },
    ]);
  });

  it("leaves trailing punctuation and a truncation ellipsis outside the chip", () => {
    expect(inlinePiecesFromText("ship it with $finalize...")).toEqual([
      { kind: "text", key: "text-0", text: "ship it with " },
      { kind: "chip", key: "skill-13-finalize", chip: { kind: "skill", name: "finalize" } },
      { kind: "text", key: "text-22", text: "..." },
    ]);
  });

  it("does not chip money, environment variables, paths or plain titles", () => {
    for (const title of ["costs $5 today", "fix $PATH lookup", "/usr/bin broke", "plain title"]) {
      expect(inlinePiecesFromText(title).some((piece) => piece.kind === "chip")).toBe(false);
    }
  });

  it("does not chip a $ glued to a word", () => {
    expect(inlinePiecesFromText("a$b and c").some((piece) => piece.kind === "chip")).toBe(false);
  });
});

describe("compactInlinePieces", () => {
  it("collapses whitespace and trims the ends but keeps chips", () => {
    const pieces = compactInlinePieces(
      inlinePiecesFromContent([
        { kind: "text", text: "  fix\n\nthe   bug " },
        skillBlock(),
        { kind: "text", text: "\n now  " },
      ]),
    );
    expect(shape(pieces)).toEqual(["fix the bug ", '[{"kind":"skill","name":"finalize"}]', " now"]);
  });

  it("drops text that is only whitespace", () => {
    const pieces = compactInlinePieces([
      { kind: "text", key: "a", text: " \n " },
      { kind: "chip", key: "b", chip: { kind: "skill", name: "x" } },
    ]);
    expect(pieces).toEqual([{ kind: "chip", key: "b", chip: { kind: "skill", name: "x" } }]);
  });
});
