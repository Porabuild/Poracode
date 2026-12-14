import { describe, expect, it } from "vitest";
import { dropCompactLayoutRules } from "./extensionCompactLayoutCss";

describe("extension compact layout CSS", () => {
  it("drops rules that only match the compact layout", () => {
    const css = dropCompactLayoutRules(`
      html[data-compact-layout] .composer { padding: 4px }
      html[data-compact-layout][data-theme="light"] body { color: red }
      @media (max-width: 600px) { html[data-compact-layout] .sheet { inset: 0 } }
      .composer { padding: 8px }
    `);
    expect(css).not.toContain("data-compact-layout");
    expect(css).not.toContain(".sheet");
    expect(css).toContain(".composer{padding:8px}");
  });

  it("keeps rules that can match outside the compact layout", () => {
    const css = dropCompactLayoutRules(`
      html:not([data-compact-layout]) .rail { display: flex }
      html[data-compact-layout] .a, .b { margin: 0 }
      @layer components { :is(html[data-compact-layout], html[data-touch-device]) .c { gap: 2px } }
    `);
    expect(css).toContain(":not([data-compact-layout]) .rail");
    expect(css).toMatch(/html\[data-compact-layout\] \.a,\.b\{margin:0\}/u);
    expect(css).toContain("data-touch-device");
  });
});
