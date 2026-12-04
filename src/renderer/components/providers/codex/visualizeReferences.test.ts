// @vitest-environment node

import { describe, expect, it } from "vitest";
import { splitVisualizeReferences } from "./visualizeReferences";

const reference =
  '\ue200visualize\ue202{"path":"poracode-surfaces.html","mode":"wide","title":"Example"}\ue201';

describe("splitVisualizeReferences", () => {
  it("reads an absolute Windows path with JSON escaping", () => {
    const path = "C:\\Workspace\\Surface proposals.html";
    const text = `\ue200visualize\ue202${JSON.stringify({ path })}\ue201`;
    expect(splitVisualizeReferences(text)).toEqual([{ kind: "html-file", path, title: "" }]);
  });

  it.each([
    { name: "an inline code reference", text: `\`${reference}\`` },
    { name: "a fenced code reference", text: `- \`\`\`text\n  ${reference}\n  \`\`\`` },
    { name: "an escaped reference", text: `\\${reference}` },
    { name: "a reference missing its closing marker", text: reference.slice(0, -1) },
    {
      name: "a reference to an HTTPS URL",
      text: reference.replace("poracode-surfaces.html", "https://example.com/visual.html"),
    },
    {
      name: "a reference to an SVG file",
      text: reference.replace("poracode-surfaces.html", "figure.svg"),
    },
  ])("keeps $name as Markdown", ({ text }) => {
    expect(splitVisualizeReferences(text)).toEqual([{ kind: "markdown", text }]);
  });
});
