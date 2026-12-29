import { toHast } from "mdast-util-to-hast";
import { unified } from "unified";
import parse from "remark-parse";
import gfm from "remark-gfm";
import math from "remark-math-extended";
import { Lexer } from "streamdown-marked";

const base = unified().use(parse);
const extended = unified().use(parse).use(gfm);
const chat = unified()
  .use(parse)
  .use(gfm)
  .use(math, { singleDollarTextMath: true, backslashDelimiters: true });
const normalize = (s) => s.replace(/\r\n?/g, "\n");
function combine(items) {
  const merged = [];
  for (const item of items) {
    if (item === null) continue;
    if (typeof item === "string" && typeof merged.at(-1) === "string")
      merged[merged.length - 1] += item;
    else if (item !== "") merged.push(item);
  }
  return merged;
}
function label(children) {
  return children
    .map((child) => {
      if (typeof child === "string") return child;
      if (child[0] === "inlineCode") return child[1];
      if (child[0] === "image") return child[3];
      return Array.isArray(child.at(-1)) ? label(child.at(-1)) : "";
    })
    .join("");
}
function destination(url, preview) {
  if (preview) return "";
  const scheme = url.match(/^([a-z][a-z0-9+.-]*):/i)?.[1];
  if (scheme && !["http", "https", "mailto"].includes(scheme.toLowerCase())) return "";
  return url;
}
export function expected(source, mode = 0, preview = false) {
  const tree = [chat, extended, base][mode].parse(normalize(source));
  const defs = new Map();
  function index(n) {
    if (n.type === "definition" && !defs.has(n.identifier)) defs.set(n.identifier, n);
    n.children?.forEach(index);
  }
  index(tree);
  function node(n) {
    const children = combine((n.children ?? []).map(node));
    const ref = defs.get(n.identifier) ?? n;
    switch (n.type) {
      case "root":
        return children;
      case "definition":
        return null;
      case "text":
        return n.value;
      case "heading":
        return ["heading", n.depth, children];
      case "list":
        return ["list", n.start, children];
      case "listItem":
        return ["listItem", n.checked ?? null, children];
      case "linkReference":
      case "link":
        return ["link", destination(ref.url, preview), ref.title ?? "", children];
      case "imageReference":
      case "image":
        return ["image", destination(ref.url, preview), ref.title ?? "", n.alt ?? ""];
      case "thematicBreak":
      case "break":
        return [n.type];
      // Compare rendered code, including CommonMark's mandatory
      // newline-to-space conversion which happens after mdast parsing.
      case "inlineCode":
        return [n.type, toHast(n).children[0].value];
      case "math":
      case "inlineMath":
        return [n.type, n.value];
      case "html":
        return ["html", n.value.replace(/\n$/, "")];
      case "code": {
        if (mode === 0 && n.lang === "math") return ["math", n.value];
        return ["code", n.lang ?? "", n.value];
      }
      case "table": {
        // GFM renders ragged body rows at the header width. Use the
        // actual HTML projection to supply the number of padded cells.
        const rendered = toHast(n)
          .children.filter((b) => b.type === "element")
          .flatMap((b) => b.children.filter((r) => r.tagName === "tr"));
        for (const [i, row] of children.entries()) {
          const cells = rendered[i].children.filter((c) => c.type === "element");
          while (row[1].length < cells.length) row[1].push(["tableCell", []]);
        }
        return ["table", n.align, children];
      }
      default:
        return [n.type, children];
    }
  }
  return node(tree);
}

export function actual(flat, preview = false) {
  function range(start, end) {
    const out = [];
    for (let i = start; i < end; i = flat[i].end) {
      const n = flat[i];
      const children = range(i + 1, n.end);
      const url = preview || !(n.flags & 32) ? "" : n.text;
      switch (n.type) {
        case "text":
        case "tail":
          out.push(n.text);
          break;
        case "heading":
          out.push([n.type, n.value, children]);
          break;
        case "list":
          out.push([n.type, n.flags & 1 ? n.value : null, children]);
          break;
        case "listItem":
          out.push([n.type, n.flags & 4 ? !!(n.flags & 8) : null, children]);
          break;
        case "link":
          out.push([n.type, url, n.aux, children]);
          break;
        case "image":
          out.push([n.type, url, n.aux, label(children)]);
          break;
        case "break":
          out.push(n.flags & 128 ? [n.type] : "\n");
          break;
        case "thematicBreak":
          out.push([n.type]);
          break;
        case "html":
          out.push([n.type, n.text.replace(/\n$/, "")]);
          break;
        case "code":
          out.push([n.type, n.aux.split(/\s+/)[0], n.text]);
          break;
        case "math":
        case "inlineMath":
        case "inlineCode":
          out.push([n.type, n.text]);
          break;
        case "table": {
          const align = [];
          for (let j = i + 2; j < flat[i + 1].end; j = flat[j].end)
            align.push([null, "left", "right", "center"][flat[j].value]);
          out.push([n.type, align, children]);
          break;
        }
        default:
          out.push([n.type, children]);
      }
    }
    return combine(out);
  }
  return range(0, flat.length);
}

export const marked = (text) =>
  Lexer.lex(text, { gfm: true })
    .filter((t) => t.type !== "space" && t.type !== "def")
    .map((t) => (t.type === "hr" ? "thematicBreak" : t.type));
