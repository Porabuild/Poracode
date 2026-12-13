interface NotesDocNode {
  type?: unknown;
  text?: unknown;
  content?: unknown;
}

/**
 * First non-empty line of plain text in a TipTap (ProseMirror) JSON document,
 * or undefined when the document holds no text. Walks until the first
 * non-empty line boundary rather than serializing the full document.
 */
export function firstNotesLine(doc: unknown): string | undefined {
  let line = "";

  const walk = (node: unknown): string | undefined => {
    if (!node || typeof node !== "object") return undefined;
    const { type, text, content } = node as NotesDocNode;
    if (typeof text === "string") {
      if (!text.includes("\n")) {
        line += text;
        return undefined;
      }
      const parts = (line + text).split("\n");
      for (let i = 0; i < parts.length - 1; i += 1) {
        const trimmed = parts[i]!.trim();
        if (trimmed) return trimmed;
      }
      line = parts.at(-1) ?? "";
      return undefined;
    }
    if (type === "hardBreak") {
      const trimmed = line.trim();
      if (trimmed) return trimmed;
      line = "";
      return undefined;
    }
    if (Array.isArray(content)) {
      for (const child of content) {
        const found = walk(child);
        if (found !== undefined) return found;
      }
    }
    // Every non-text node with children is a block boundary (paragraph,
    // heading, list item, code block); end its line.
    if (type !== "doc") {
      const trimmed = line.trim();
      if (trimmed) return trimmed;
      line = "";
    }
    return undefined;
  };

  const found = walk(doc);
  if (found !== undefined) return found;
  const trailing = line.trim();
  return trailing || undefined;
}
