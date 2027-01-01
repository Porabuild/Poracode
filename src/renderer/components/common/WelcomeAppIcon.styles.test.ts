// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "postcss";
import { describe, expect, it } from "vitest";
import { resolvedSelectors } from "@/renderer/theme/cssSelectorTestUtils";

const styles = parse(readFileSync(join(process.cwd(), "src/renderer/styles.css"), "utf8"));

function declaration(selector: string, property: string, reduced = false) {
  const values: string[] = [];
  styles.walkRules((rule) => {
    const parent = rule.parent;
    const reduceMotion =
      parent?.type === "atrule" &&
      parent.name === "media" &&
      /prefers-reduced-motion:\s*reduce/.test(parent.params);
    if (reduced !== reduceMotion || !resolvedSelectors(rule).includes(selector)) return;
    rule.each((node) => {
      if (node.type === "decl" && node.prop === property) values.push(node.value);
    });
  });
  return values.at(-1);
}

const movers = [
  [".poracode-welcome-ring::before", "poracode-lightning-glow 4s ease-in-out 2.8s infinite"],
  [".poracode-welcome-ring-tracks::before", "poracode-ring-spin 6s linear infinite"],
  [".poracode-welcome-ring-tracks::after", "poracode-ring-spin 4s linear infinite reverse"],
] as const;

describe("welcome ring", () => {
  it.each([
    ["poracode-ring-spin", "transform", "rotate(1turn)"],
    ["poracode-lightning-glow", "opacity", "1"],
  ])("restricts %s to a composited property", (name, property, peak) => {
    const values: string[] = [];
    styles.walkAtRules("keyframes", (rule) => {
      if (rule.params !== name) return;
      rule.walkDecls((node) => {
        expect(node.prop).toBe(property);
        values.push(node.value);
      });
    });
    expect(values).toContain(peak);
  });

  it("screen-blends the stationary mask and second arc and skips the re-entry delay", () => {
    expect(declaration(".poracode-welcome-ring-tracks", "mix-blend-mode")).toBe("screen");
    expect(declaration(".poracode-welcome-ring-tracks::after", "mix-blend-mode")).toBe("screen");
    expect(declaration(".poracode-welcome-ring-tracks::before", "mix-blend-mode")).toBeUndefined();
    expect(declaration(".poracode-welcome-ring-steady::before", "animation-delay")).toBe("0s");
  });

  it.each(movers)(
    "pauses %s in the background and stops it for reduced motion",
    (selector, animation) => {
      expect(declaration(selector, "animation")).toBe(animation);
      for (const attr of ["data-app-hidden", "data-app-unfocused"]) {
        expect(declaration(`html[${attr}] ${selector}`, "animation-play-state")).toBe("paused");
      }
      expect(declaration(selector, "animation", true)).toBe("none");
    },
  );
});
