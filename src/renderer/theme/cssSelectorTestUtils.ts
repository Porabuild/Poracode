import type { Rule } from "postcss";

/**
 * Empties quoted strings and decodes escapes, so the only punctuation left is
 * selector syntax. An escape that decodes to a name character (`h\61s` is
 * `has`) becomes that character; any other escaped character becomes `_`, so
 * it stays part of the name it is in.
 */
export function normalizeSelector(text: string): string {
  let out = "";
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === "\\") {
      const hex = /^[\da-f]{1,6}/i.exec(text.slice(index + 1))?.[0];
      let decoded = text.charAt(index + 1);
      if (hex) {
        const codePoint = Number.parseInt(hex, 16);
        decoded = codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : "�";
        index += hex.length;
        // One whitespace character (CRLF counts as one) ends a hex escape.
        if (text.startsWith("\r\n", index + 1)) index += 2;
        else if (/\s/.test(text.charAt(index + 1))) index += 1;
      } else {
        index += 1;
      }
      if (!quote) out += /^[\w-]$|^[^\0-\x7f]/u.test(decoded) ? decoded : "_";
    } else if (quote) {
      if (char === quote) {
        quote = null;
        out += char;
      }
    } else {
      if (char === '"' || char === "'") quote = char;
      out += char;
    }
  }
  return out;
}

/** Splits normalized selector text on separator characters outside () and []. */
export function splitTopLevel(text: string, isSeparator: (char: string) => boolean): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === "(" || char === "[") {
      depth += 1;
    } else if (char === ")" || char === "]") {
      depth -= 1;
    } else if (depth === 0 && isSeparator(char)) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** Full selectors of a rule, with CSS nesting (`&`) resolved against its parents. */
export function resolvedSelectors(rule: Rule): string[] {
  const own = splitTopLevel(normalizeSelector(rule.selector), (char) => char === ",").map((part) =>
    part.trim(),
  );
  const parent = rule.parent;
  if (parent?.type !== "rule") return own;
  return resolvedSelectors(parent as Rule).flatMap((outer) =>
    own.map((inner) => (inner.includes("&") ? inner.replaceAll("&", outer) : `${outer} ${inner}`)),
  );
}
