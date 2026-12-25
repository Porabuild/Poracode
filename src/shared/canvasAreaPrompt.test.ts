import { describe, expect, it } from "vitest";
import type { CanonicalContentBlock, PromptSegment } from "./contracts";
import { buildPromptContentBlocks } from "@/shared/promptContent";
import {
  buildUserPromptPreview,
  buildUserPromptText,
} from "@/renderer/components/thread/ChatPane/parts/items/userPromptText";
import { revertedPromptToDraft } from "@/renderer/components/thread/revertedPrompt";
import { attachmentPromptSegments, foldCanvasAreas } from "./canvasAreaPrompt";

const attachment = (path: string) => ({
  segment: { kind: "attachment" as const, path, mimeType: "image/png" },
});
const url = "https://shop.test/cart?step=2";
const typed: PromptSegment[] = [{ kind: "text", content: "/review" }];
const segments = attachmentPromptSegments(
  [
    { ...attachment("/tmp/one.png"), prompt: "Make this\nbigger", sourceUrl: url },
    attachment("/tmp/plain.png"),
    { ...attachment("/tmp/two.png"), prompt: "Remove this" },
  ],
  typed,
);

describe("canvas area prompts", () => {
  it("sends each image right before its prompt, after what was typed", () => {
    expect(segments).toEqual([
      attachment("/tmp/plain.png").segment,
      typed[0],
      attachment("/tmp/one.png").segment,
      {
        kind: "text",
        content: `\n\nCanvas area 1 of 2 (image 1 of the last 2 attached), from ${url}:\nMake this\nbigger\n`,
      },
      attachment("/tmp/two.png").segment,
      {
        kind: "text",
        content: "\n\nCanvas area 2 of 2 (image 2 of the last 2 attached):\nRemove this\n",
      },
    ]);
  });

  it("gives the sent message its prompts back, each on its own image", () => {
    const content = buildPromptContentBlocks("", segments);
    const { content: rest, areas } = foldCanvasAreas(content);
    expect(buildUserPromptText(rest)).toBe("/review");
    expect([...areas].map(([block, area]) => ["path" in block && block.path, area])).toEqual([
      ["/tmp/one.png", { prompt: "Make this\nbigger", sourceUrl: url }],
      ["/tmp/two.png", { prompt: "Remove this" }],
    ]);
  });

  it("restores a reverted message as linked images and the typed text", () => {
    const draft = revertedPromptToDraft(buildPromptContentBlocks("", segments), []);
    expect(draft.segments).toEqual([{ kind: "text", content: "/review" }]);
    expect(draft.attachments).toMatchObject([
      { path: "/tmp/plain.png" },
      { path: "/tmp/one.png", prompt: "Make this\nbigger", sourceUrl: url },
      { path: "/tmp/two.png", prompt: "Remove this" },
    ]);
  });

  it("previews only the words the user wrote", () => {
    const content = buildPromptContentBlocks("", segments);
    expect(buildUserPromptPreview(content)).toBe("/review Make this bigger Remove this");
  });

  it("leaves text alone that only looks like an area or follows no image", () => {
    const text = "\n\nCanvas area 1 of 1 (the last attached image):\nHello\n";
    const loose: CanonicalContentBlock[] = [{ kind: "text", text }];
    expect(foldCanvasAreas(loose)).toEqual({ content: loose, areas: new Map() });
  });
});
