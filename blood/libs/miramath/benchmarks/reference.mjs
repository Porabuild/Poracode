import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { chromium } from "playwright";
import * as katex from "katex";
import { compareInk } from "./ink.mjs";

// Preserve the hierarchy of semantic constructions, stripping renderer
// scaffolding and style-only groups on both sides.
const tags = {
  genfrac: "F",
  sqrt: "R",
  supsub: "S",
  array: "M",
  accent: "A",
  overline: "A",
  underline: "A",
};
const kinds = { 6: "F", 7: "S", 8: "R", 9: "M", 10: "A", 13: "S" };
function referenceTree(obj) {
  if (!obj) return "";
  if (Array.isArray(obj)) return obj.map(referenceTree).join("");
  const tag = tags[obj.type];
  const inner = [obj.base, obj.body, obj.numer, obj.denom, obj.sup, obj.sub, obj.index]
    .map(referenceTree)
    .join("");
  return tag ? tag + "(" + inner + ")" : inner;
}
export function shape(result, first = result.root) {
  let s = "";
  for (let i = first; i; i = result.nodes[i].next) {
    const node = result.nodes[i];
    const tag = kinds[node.kind];
    const inner = shape(result, node.first);
    s += tag ? tag + "(" + inner + ")" : inner;
  }
  return s;
}

// TeX places scripts, limits and matrix columns in visual rather than
// source order. Check the multiset of rendered identifiers and numbers
// independently of the nesting signature, including Greek symbols.
export function identifiers(text) {
  return Array.from(text)
    .filter((c) => /[a-zA-Z0-9\u0370-\u03ff]/u.test(c))
    .sort()
    .join("");
}
function glyphs(node) {
  if (typeof node.text === "string") return node.text;
  return (node.children ?? []).map(glyphs).join("");
}

export function oracle({ tex, displayMode }) {
  const options = { displayMode, strict: "ignore", trust: false, maxExpand: 256 };
  const expected = referenceTree(katex.__parse(tex, options));
  const html = katex.renderToString(tex, { ...options, output: "html", throwOnError: false });
  const letters = identifiers(glyphs(katex.__renderToHTMLTree(tex, options)));
  return { tex, displayMode, expected, html, letters };
}

// Inline the installed fonts. Chromium has no network access and measures
// the actual CSS struts and base widths at a large, subpixel-resolved scale.
export async function bounds(results, renderings) {
  const root = dirname(createRequire(import.meta.url).resolve("katex"));
  const css = readFileSync(join(root, "katex.min.css"), "utf8").replace(
    /url\((?:["']?)fonts\/([^'")]+)(?:["']?)\)/g,
    (_, file) =>
      "url(data:font/woff2;base64," +
      readFileSync(join(root, "fonts", file)).toString("base64") +
      ")",
  );
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ offline: true });
    await page.setContent(
      "<!doctype html><meta charset=utf-8><style>" +
        css +
        ".katex{font-size:100px!important}.katex-display{margin:0}.katex-html{white-space:nowrap}section{width:max-content}</style>" +
        results.map((r) => "<section>" + r.html + "</section>").join(""),
    );
    const dimensions = await page.evaluate(async () => {
      await document.fonts.ready;
      if (
        ![...document.fonts].some(
          (font) => font.family === "KaTeX_Math" && font.status === "loaded",
        )
      ) {
        throw new Error("Missing math fonts");
      }
      return Array.from(document.querySelectorAll("section"), (el) => {
        let w = 0,
          a = 0,
          d = 0;
        for (const base of el.querySelectorAll(".katex-html > .katex-base")) {
          w += base.getBoundingClientRect().width;
          const strut = base.querySelector(":scope > .katex-strut");
          const depth = -(parseFloat(getComputedStyle(strut).verticalAlign) || 0);
          const height = strut.getBoundingClientRect().height;
          a = Math.max(a, height - depth);
          d = Math.max(d, depth);
        }
        if (!w) throw new Error("Missing width: " + el.textContent);
        return [w / 100, a / 100, d / 100];
      });
    });
    await compareInk(page, results, renderings);
    return dimensions;
  } finally {
    await browser.close();
  }
}
