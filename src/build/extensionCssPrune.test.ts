import { describe, expect, it } from "vitest";
import { pruneExtensionCss } from "./extensionCssPrune";

describe("extension CSS prune", () => {
  describe("compact layout", () => {
    it("drops rules that only match the compact layout", () => {
      const css = pruneExtensionCss(
        `
        html[data-compact-layout] .composer { padding: 4px }
        html[data-compact-layout][data-theme="light"] body { color: red }
        @media (max-width: 600px) { html[data-compact-layout] .sheet { inset: 0 } }
        .composer { padding: 8px }
      `,
        "composer sheet",
      );
      expect(css).not.toContain("data-compact-layout");
      expect(css).not.toContain(".sheet");
      expect(css).toContain(".composer{padding:8px}");
    });

    it("keeps rules that can match outside the compact layout", () => {
      const css = pruneExtensionCss(
        `
        html:not([data-compact-layout]) .rail { display: flex }
        html[data-compact-layout] .a, .b { margin: 0 }
        @layer components { :is(html[data-compact-layout], html[data-touch-device]) .c { gap: 2px } }
      `,
        "rail a b c",
      );
      expect(css).toContain(":not([data-compact-layout]) .rail");
      expect(css).toMatch(/html\[data-compact-layout\] \.a,\.b\{margin:0\}/u);
      expect(css).toContain("data-touch-device");
    });
  });

  describe("unused classes", () => {
    it("drops rules whose class the bundle never mentions", () => {
      const css = pruneExtensionCss(
        `
        .katex { font: normal 1.2em serif }
        .katex .base { display: inline-block }
        .button { padding: 4px }
      `,
        'className:"button"',
      );
      expect(css).not.toContain("katex");
      expect(css).toContain(".button{padding:4px}");
    });

    it("matches BEM names by their block so composed names survive", () => {
      const css = pruneExtensionCss(
        `
        .tabs__tab--selected { color: red }
        .tabs__indicator { height: 2px }
        .gone__item { color: blue }
      `,
        "`tabs__${part}`",
      );
      expect(css).toContain(".tabs__tab--selected");
      expect(css).toContain(".tabs__indicator");
      expect(css).not.toContain("gone__");
    });

    it("matches Tailwind arbitrary and variant names whole, never by a truncated prefix", () => {
      const css = pruneExtensionCss(
        `
        .border-\\[color-mix\\(in_oklab\\,var\\(--accent\\)_50\\%\\,transparent\\)\\] { color: red }
        .hover\\:bg-accent\\/20:hover { color: blue }
        .bg-accent\\/30 { color: green }
      `,
        'cx("border-[color-mix(in_oklab,var(--accent)_50%,transparent)]","hover:bg-accent/20")',
      );
      expect(css).toContain("color-mix");
      expect(css).toContain("hover");
      expect(css).not.toContain("accent\\/30");
    });

    it("keeps a rule when any selector in its list can still match", () => {
      const css = pruneExtensionCss(".gone, .used { margin: 0 }", "used");
      expect(css).toContain(".gone,.used{margin:0}");
    });

    it("keeps rules without class selectors", () => {
      const css = pruneExtensionCss("html { color: red } [data-x] { margin: 0 }", "");
      expect(css).toContain("html{color:red}");
      expect(css).toContain("[data-x]{margin:0}");
    });
  });
});
