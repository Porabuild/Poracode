import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import "@/renderer/tailwind.css";
import { applyAppTheme } from "@/renderer/theme/applyAppTheme";
import { contrastRatio, toHex } from "@/renderer/theme/colorMath";
import { APP_THEME_PRESETS } from "@/renderer/theme/themePresets";
import { readCompositedCssRgba, readCssRgba } from "@/renderer/testUtils/cssColor";
import { PopoverSurface } from "./PopoverSurface";

function hexOf(css: string) {
  const [red, green, blue, alpha] = readCssRgba(css);
  expect(alpha).toBe(255);
  return toHex([red, green, blue]);
}

function compositedHex(fgCss: string, bgCss: string) {
  const [red, green, blue, alpha] = readCompositedCssRgba(fgCss, bgCss);
  expect(alpha).toBe(255);
  return toHex([red, green, blue]);
}

function withThemeMode(mode: "light" | "dark", run: (html: HTMLElement) => void) {
  const html = document.documentElement;
  const previousTheme = html.getAttribute("data-theme");
  const hadLight = html.classList.contains("light");
  const hadDark = html.classList.contains("dark");
  html.setAttribute("data-theme", mode);
  html.classList.toggle("light", mode === "light");
  html.classList.toggle("dark", mode === "dark");

  try {
    run(html);
  } finally {
    applyAppTheme(html, "dark", "default");
    html.classList.toggle("light", hadLight);
    html.classList.toggle("dark", hadDark);
    if (previousTheme === null) html.removeAttribute("data-theme");
    else html.setAttribute("data-theme", previousTheme);
  }
}

afterEach(cleanup);

it.each(["light", "dark"] as const)(
  "renders a calm frosted surface across unified popovers and all 13 themes in %s mode",
  (mode) => {
    withThemeMode(mode, (html) => {
      const { getByText, getByTestId } = render(
        <>
          <PopoverSurface>Custom</PopoverSurface>
          <div className="dropdown__popover">Dropdown</div>
          <div className="popover">Popover</div>
          <div className="select__popover">Select</div>
          <div className="autocomplete__popover">Autocomplete</div>
          <div className="combo-box__popover">ComboBox</div>
          <div className="color-picker__popover">ColorPicker</div>
          <div className="tooltip">Tooltip</div>
          <div className="poracode-mention-popover">Mention</div>
          <span data-testid="fg-probe" style={{ color: "var(--foreground)" }} />
        </>,
      );

      const customEl = getByText("Custom");
      const customStyle = getComputedStyle(customEl);
      for (const name of [
        "Custom",
        "Dropdown",
        "Popover",
        "Select",
        "Autocomplete",
        "ComboBox",
        "ColorPicker",
        "Tooltip",
        "Mention",
      ]) {
        const s = getComputedStyle(getByText(name));
        expect(s.backgroundColor, `${name} backgroundColor`).toBe(customStyle.backgroundColor);
        expect(s.borderRadius, `${name} borderRadius`).toBe("8px");
        expect(s.borderTopWidth, `${name} borderTopWidth`).toBe("0px");
        expect(s.backdropFilter, `${name} blur`).toContain("blur(24px)");
        expect(s.backdropFilter, `${name} saturation`).toMatch(/saturate\((?:1\.1|110%)\)/);
      }

      const fgProbe = getByTestId("fg-probe");
      const extremeBackdrop = mode === "dark" ? "#ffffff" : "#000000";

      for (const { id } of APP_THEME_PRESETS) {
        applyAppTheme(html, mode, id);
        const surfaceBgCss = getComputedStyle(customEl).backgroundColor;
        const [, , , surfaceAlpha] = readCssRgba(surfaceBgCss);
        expect(surfaceAlpha, `${id}/${mode} popover alpha`).toBeGreaterThanOrEqual(
          mode === "dark" ? 238 : 243,
        );
        expect(surfaceAlpha, `${id}/${mode} popover alpha`).toBeLessThan(255);

        const compositedBg = compositedHex(surfaceBgCss, extremeBackdrop);
        expect(
          contrastRatio(hexOf(getComputedStyle(fgProbe).color), compositedBg),
          `${id}/${mode} foreground contrast over ${extremeBackdrop}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    });
  },
);

it("preserves default dark muted and danger contrast over a bright white backdrop", () => {
  withThemeMode("dark", (html) => {
    applyAppTheme(html, "dark", "default");
    const { getByText, getByTestId } = render(
      <>
        <PopoverSurface>Default dark</PopoverSurface>
        <span data-testid="muted-probe" style={{ color: "var(--muted)" }} />
        <span data-testid="danger-probe" style={{ color: "var(--danger)" }} />
      </>,
    );

    const compositedBg = compositedHex(
      getComputedStyle(getByText("Default dark")).backgroundColor,
      "#ffffff",
    );
    expect(
      contrastRatio(hexOf(getComputedStyle(getByTestId("muted-probe")).color), compositedBg),
      "default/dark muted contrast over #ffffff",
    ).toBeGreaterThanOrEqual(5.5);
    expect(
      contrastRatio(hexOf(getComputedStyle(getByTestId("danger-probe")).color), compositedBg),
      "default/dark danger contrast over #ffffff",
    ).toBeGreaterThanOrEqual(4.0);
  });
});
