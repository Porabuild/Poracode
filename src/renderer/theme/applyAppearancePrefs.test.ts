import { afterEach, describe, expect, it } from "vitest";
import {
  applyAppearancePreferences,
  chatColumnWidthPx,
  DEFAULT_INTERFACE_CONTRAST,
  isValidFontFamily,
  resolveCodeFontStack,
  SYSTEM_UI_FONT_SENTINEL,
} from "./applyAppearancePrefs";

describe("applyAppearancePreferences", () => {
  afterEach(() => {
    const root = document.documentElement;
    root.removeAttribute("style");
    delete root.dataset.uiDensity;
    delete root.dataset.codeWordWrap;
  });

  it("clears inline overrides for default values", () => {
    const root = document.documentElement;
    applyAppearancePreferences(root, {
      chatWidth: "wide",
      uiDensity: "compact",
      interfaceContrast: 130,
      uiFontFamily: "Inter",
      codeFontFamily: "JetBrains Mono",
      codeWordWrap: true,
    });

    expect(root.style.getPropertyValue("--poracode-chat-max-width")).toBe("1160px");
    expect(root.dataset.uiDensity).toBe("compact");
    expect(root.style.getPropertyValue("--hairline-soft")).toContain("6%");
    expect(root.style.getPropertyValue("--poracode-font-sans")).toContain('"Inter"');
    expect(root.style.getPropertyValue("--font-sans")).toContain('"Inter"');
    expect(root.style.getPropertyValue("--poracode-font-mono")).toContain('"JetBrains Mono"');
    expect(root.style.getPropertyValue("--font-mono")).toContain('"JetBrains Mono"');
    expect(root.dataset.codeWordWrap).toBe("on");

    applyAppearancePreferences(root, {
      chatWidth: "standard",
      uiDensity: "comfortable",
      interfaceContrast: DEFAULT_INTERFACE_CONTRAST,
      uiFontFamily: "",
      codeFontFamily: "",
      codeWordWrap: false,
    });

    expect(root.style.getPropertyValue("--poracode-chat-max-width")).toBe("");
    expect(root.dataset.uiDensity).toBeUndefined();
    expect(root.style.getPropertyValue("--hairline-soft")).toBe("");
    expect(root.style.getPropertyValue("--poracode-font-sans")).toBe("");
    expect(root.style.getPropertyValue("--font-sans")).toBe("");
    expect(root.style.getPropertyValue("--poracode-font-mono")).toBe("");
    expect(root.style.getPropertyValue("--font-mono")).toBe("");
    expect(root.dataset.codeWordWrap).toBeUndefined();
  });

  it("applies full chat width, system UI font stack, and CSS-safe hex escaping", () => {
    const root = document.documentElement;
    applyAppearancePreferences(root, {
      chatWidth: "full",
      uiDensity: "spacious",
      interfaceContrast: 80,
      uiFontFamily: SYSTEM_UI_FONT_SENTINEL,
      codeFontFamily: 'Fira "Code"',
      codeWordWrap: false,
    });

    expect(root.style.getPropertyValue("--poracode-chat-max-width")).toBe("100%");
    expect(root.style.getPropertyValue("--poracode-chat-shell-max-width")).toBe("100%");
    expect(root.dataset.uiDensity).toBe("spacious");
    expect(root.style.getPropertyValue("--poracode-font-sans")).toContain("system-ui");
    expect(root.style.getPropertyValue("--poracode-font-mono")).toContain('"Fira \\22 Code\\22 "');
    expect(resolveCodeFontStack("Bad\nFont")).toContain('"Bad\\a Font"');
    expect(isValidFontFamily("Inter")).toBe(true);
    expect(isValidFontFamily("Inter\nBad")).toBe(false);
    expect(isValidFontFamily("Inter\u0085")).toBe(false);
    expect(chatColumnWidthPx("standard")).toBe(920);
    expect(chatColumnWidthPx("wide")).toBe(1160);
    expect(chatColumnWidthPx("full")).toBeNull();
  });
});
