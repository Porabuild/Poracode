import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { I18nTestWrapper } from "@/renderer/testUtils/i18n";
import { MarkdownPreview } from "@/renderer/views/FileEditorOverlay/parts/MarkdownPreview";
import ItemMarkdownInner from "./ItemMarkdownInner";

const surfaces = [
  { name: "chat", content: (text: string) => <ItemMarkdownInner text={text} /> },
  { name: "file preview", content: (text: string) => <MarkdownPreview content={text} /> },
];

// GHSA-wp8c-jm64-5g84: parse5 decoded a low surrogate followed by another low
// surrogate as a pair and threw. Only raw HTML reaches its tokenizer (and KaTeX
// markup under Node resolution; browser builds use DOMParser), so plain prose
// with the same code units does not cover this.
const unpairedSurrogates = [
  { name: "two low surrogates", text: "\udc00\udc00" },
  { name: "the last low surrogate twice", text: "\udfff\udfff" },
];

describe.each(surfaces)("$name raw HTML rendering", ({ content }) => {
  function renderMarkdown(text: string) {
    return render(<I18nTestWrapper>{content(text)}</I18nTestWrapper>);
  }

  describe.each(unpairedSurrogates)("with $name", ({ text }) => {
    it("renders a raw HTML block and the text after it", () => {
      const { container } = renderMarkdown(`<div><em>a${text}b</em></div>\n\nAfter.`);
      const emphasis = container.querySelector("em")?.textContent;
      expect(emphasis?.startsWith("a")).toBe(true);
      expect(emphasis?.endsWith("b")).toBe(true);
      expect(container.textContent).toContain("After.");
    });

    it("renders raw HTML attributes and the text after them", () => {
      const { container } = renderMarkdown(`<em title="${text}">kept</em>\n\nAfter.`);
      expect(container.querySelector("em")?.textContent).toBe("kept");
      expect(container.textContent).toContain("After.");
    });

    // KaTeX may reject the unpaired formula, but it must not take the rest down.
    it("renders the math and text after a formula", () => {
      const { container } = renderMarkdown(`$\\text{${text}}$ and $x^2$.\n\nAfter.`);
      expect(container.querySelectorAll(".katex").length).toBeGreaterThanOrEqual(1);
      expect(container.textContent).toContain("After.");
    });
  });

  it("keeps rendering while raw HTML with unpaired surrogates streams in", () => {
    const text =
      '<div title="\udc00\udc00" onclick="alert(1)"><em>a\udfff\udfffb</em>&amp;<script>alert(1)</script></div>\n\nAfter $x^2$.';
    const { container, rerender } = renderMarkdown("");
    for (let end = 1; end <= text.length; end += 1) {
      rerender(<I18nTestWrapper>{content(text.slice(0, end))}</I18nTestWrapper>);
      expect(container.querySelector("script, [onclick]")).toBeNull();
    }
    expect(container.querySelector("em")).not.toBeNull();
    expect(container.querySelectorAll(".katex")).toHaveLength(1);
    expect(container.textContent).toContain("After ");
  });
});
