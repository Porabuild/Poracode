// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const styles = readFileSync(join(process.cwd(), "src/renderer/styles.css"), "utf8");

const movers = [
  ".poracode-welcome-ring::before",
  ".poracode-welcome-ring-tracks::before",
  ".poracode-welcome-ring-tracks::after",
];

describe("welcome ring", () => {
  it("only animates opacity and transform after the reveal", () => {
    const spin = styles.slice(
      styles.indexOf("@keyframes poracode-ring-spin"),
      styles.indexOf("@keyframes poracode-lightning-glow"),
    );
    const glow = styles.slice(
      styles.indexOf("@keyframes poracode-lightning-glow"),
      styles.indexOf("@keyframes poracode-welcome-orbit"),
    );
    expect(spin).toContain("transform: rotate(1turn)");
    expect(glow).toContain("opacity: 1");
    expect(spin + glow).not.toMatch(/box-shadow|background|--ring-angle/);
    expect(styles).toContain("poracode-ring-spin 6s linear infinite");
    expect(styles).toContain("poracode-ring-spin 4s linear infinite reverse");
    expect(styles).toContain("poracode-lightning-glow 4s ease-in-out 2.8s infinite");
    expect(styles).toMatch(/\.poracode-welcome-ring-steady::before\s*\{\s*animation-delay: 0s;/);
  });

  it.each(movers)("pauses %s in the background and stops it for reduced motion", (selector) => {
    const paused = styles
      .split("{")
      .filter((_, i, blocks) =>
        blocks[i + 1]?.trimStart().startsWith("animation-play-state: paused;"),
      )
      .join("");
    for (const attr of ["data-app-hidden", "data-app-unfocused"]) {
      expect(paused).toContain(`html[${attr}] ${selector}`);
    }
    const reduced = styles.slice(
      styles.indexOf(
        "@media (prefers-reduced-motion: reduce)",
        styles.indexOf(".poracode-welcome-code-wall"),
      ),
    );
    expect(reduced.slice(0, reduced.indexOf("/* Goal dock"))).toContain(selector);
    expect(reduced.slice(reduced.indexOf(selector)).split("}")[0]).toContain("animation: none");
  });
});
