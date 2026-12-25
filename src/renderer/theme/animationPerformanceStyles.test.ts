// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parse, type AtRule, type Node, type Rule } from "postcss";
import { describe, expect, it } from "vitest";
import { resolvedSelectors, splitTopLevel } from "./cssSelectorTestUtils";

const RENDERER_DIR = join(process.cwd(), "src/renderer");
const VENDORED_CSS = new Set(["herouiStyles.css"]);
const SVG_PRIMITIVE_TAGS = new Set([
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "g",
]);

function walkFiles(
  dir: string,
  predicate: (file: string) => boolean,
  out: string[] = [],
): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      walkFiles(abs, predicate, out);
    } else if (predicate(entry.name)) {
      out.push(abs);
    }
  }
  return out;
}

function subjectCompound(selector: string): string {
  const parts = splitTopLevel(selector, (ch) => /[\s>+~]/.test(ch))
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.at(-1) ?? "";
}

function subjectTag(selector: string): string | null {
  const compound = subjectCompound(selector);
  const match = /^([a-zA-Z][\w-]*)/.exec(compound);
  return match?.[1]?.toLowerCase() ?? null;
}

function hasInfiniteAnimation(rule: Rule): boolean {
  let found = false;
  rule.each((node) => {
    if (node.type !== "decl") return;
    if (node.prop === "animation" && /\binfinite\b/i.test(node.value)) found = true;
    if (node.prop === "animation-iteration-count" && /\binfinite\b/i.test(node.value)) found = true;
  });
  return found;
}

function hasConditionalAtRuleAncestor(rule: Rule): boolean {
  let parent: Node | undefined = rule.parent as Node | undefined;
  while (parent) {
    if (parent.type === "atrule" && /^(?:media|supports)$/i.test((parent as AtRule).name)) {
      return true;
    }
    parent = parent.parent as Node | undefined;
  }
  return false;
}

function isPausedState(value: string): boolean {
  const states = value.split(",").map((s) => s.trim().toLowerCase());
  return states.length > 0 && states.at(-1) === "paused";
}

function stripBgPrefix(selector: string, attr: string): string | null {
  const prefix = `html[${attr}] `;
  if (!selector.startsWith(prefix)) return null;
  return selector.slice(prefix.length).trim();
}

function coversSelector(pattern: string, target: string): boolean {
  if (pattern === target) return true;
  const isMatch = /^:is\((.+)\)$/.exec(pattern);
  if (isMatch?.[1]) {
    return splitTopLevel(isMatch[1], (ch) => ch === ",")
      .map((s) => s.trim())
      .some((branch) => branch === target);
  }
  return false;
}

describe("animation performance guardrails", () => {
  const cssFiles = walkFiles(
    RENDERER_DIR,
    (name) => name.endsWith(".css") && !VENDORED_CSS.has(name),
  );

  it("never applies infinite CSS animations to tag-name SVG child primitive selectors", () => {
    const violations: string[] = [];

    for (const file of cssFiles) {
      const rel = relative(process.cwd(), file);
      const root = parse(readFileSync(file, "utf8"));
      root.walkRules((rule) => {
        if (!hasInfiniteAnimation(rule)) return;
        for (const selector of resolvedSelectors(rule)) {
          const tag = subjectTag(selector);
          if (tag && SVG_PRIMITIVE_TAGS.has(tag)) {
            violations.push(`${rel}: ${selector}`);
          }
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it("unconditionally pauses every infinite CSS animation under data-app-hidden and data-app-unfocused (never steps())", () => {
    const infiniteSelectors: Array<{ file: string; selector: string }> = [];
    const hiddenPaused: string[] = [];
    const unfocusedPaused: string[] = [];
    const stepsThrottles: string[] = [];

    for (const file of cssFiles) {
      const rel = relative(process.cwd(), file);
      const root = parse(readFileSync(file, "utf8"));
      root.walkRules((rule) => {
        const selectors = resolvedSelectors(rule);
        if (hasInfiniteAnimation(rule)) {
          for (const selector of selectors) {
            infiniteSelectors.push({ file: rel, selector });
          }
        }
        let paused = false;
        let usesSteps = false;
        rule.each((node) => {
          if (node.type !== "decl") return;
          if (node.prop === "animation-play-state" && isPausedState(node.value)) paused = true;
          if (
            (node.prop === "animation-timing-function" || node.prop === "animation") &&
            /\bsteps\(/i.test(node.value)
          ) {
            usesSteps = true;
          }
        });
        const unconditional = !hasConditionalAtRuleAncestor(rule);
        for (const selector of selectors) {
          const hiddenTarget = stripBgPrefix(selector, "data-app-hidden");
          const unfocusedTarget = stripBgPrefix(selector, "data-app-unfocused");
          if (hiddenTarget) {
            if (paused && unconditional) hiddenPaused.push(hiddenTarget);
            if (usesSteps) stepsThrottles.push(`${rel}: ${selector}`);
          }
          if (unfocusedTarget) {
            if (paused && unconditional) unfocusedPaused.push(unfocusedTarget);
            if (usesSteps) stepsThrottles.push(`${rel}: ${selector}`);
          }
        }
      });
    }

    expect(stepsThrottles).toEqual([]);
    expect(infiniteSelectors.length).toBeGreaterThan(0);

    const missing = infiniteSelectors.filter(({ selector }) => {
      const hasHidden = hiddenPaused.some((p) => coversSelector(p, selector));
      const hasUnfocused = unfocusedPaused.some((p) => coversSelector(p, selector));
      return !hasHidden || !hasUnfocused;
    });
    expect(missing).toEqual([]);

    // Also guard Tailwind utility animations used in JSX.
    for (const util of [".animate-spin", ".animate-pulse", ".animate-bounce", ".animate-ping"]) {
      expect(hiddenPaused.some((p) => coversSelector(p, util))).toBe(true);
      expect(unfocusedPaused.some((p) => coversSelector(p, util))).toBe(true);
    }
  });

  it("forbids per-instance inline <style> tags containing @keyframes in TSX components", () => {
    const tsxFiles = walkFiles(
      RENDERER_DIR,
      (name) => name.endsWith(".tsx") && !name.includes(".test."),
    );
    const violations: string[] = [];
    const inlineKeyframesPattern = /<style(?:\s[^>]*)?>(?:(?!<\/style>)[\s\S])*?@keyframes/i;

    for (const file of tsxFiles) {
      const content = readFileSync(file, "utf8");
      if (inlineKeyframesPattern.test(content)) {
        violations.push(relative(process.cwd(), file));
      }
    }

    expect(violations).toEqual([]);
  });
});
