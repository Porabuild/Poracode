import { Button } from "@heroui/react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import "@/renderer/tailwind.css";
import { applyAppTheme } from "@/renderer/theme/applyAppTheme";
import { contrastRatio, toHex } from "@/renderer/theme/colorMath";
import { APP_THEME_PRESETS } from "@/renderer/theme/themePresets";
import { readCompositedCssRgba, readCssRgba } from "@/renderer/testUtils/cssColor";
import { InlineAlert, type InlineAlertTone } from "./InlineAlert";

function hexOf(css: string) {
  const [r, g, b, a] = readCssRgba(css);
  expect(a).toBe(255);
  return toHex([r, g, b]);
}

function compositedHex(fgCss: string, bgCss: string) {
  const [r, g, b, a] = readCompositedCssRgba(fgCss, bgCss);
  expect(a).toBe(255);
  return toHex([r, g, b]);
}

afterEach(cleanup);

it.each(["light", "dark"] as const)(
  "renders InlineAlert with Soft hairline 8px geometry and readable contrast in %s mode",
  (mode) => {
    const html = document.documentElement;
    const prev = html.getAttribute("data-theme");
    const hadLight = html.classList.contains("light");
    const hadDark = html.classList.contains("dark");
    html.setAttribute("data-theme", mode);
    html.classList.toggle("light", mode === "light");
    html.classList.toggle("dark", mode === "dark");

    try {
      const tones: readonly InlineAlertTone[] = ["danger", "warning", "success", "info"];
      const view = render(
        <div data-testid="canvas" style={{ backgroundColor: "var(--content-background)" }}>
          {tones.map((tone) => (
            <InlineAlert key={tone} tone={tone} data-testid={`alert-${tone}`}>
              {tone} message
            </InlineAlert>
          ))}
          <InlineAlert tone="danger" className="text-sm" data-testid="alert-sm-override">
            Override font size
          </InlineAlert>
          <InlineAlert
            tone="warning"
            density="compact"
            className="leading-5"
            data-testid="alert-leading-override"
          >
            Override leading
          </InlineAlert>
          <Button variant="tertiary" className="poracode-welcome-button" data-testid="welcome-cta">
            Ask Question
          </Button>
          <Button variant="tertiary" data-testid="tertiary-cta">
            Save
          </Button>
        </div>,
      );

      const canvas = view.getByTestId("canvas");
      const welcomeCta = view.getByTestId("welcome-cta");
      const tertiaryCta = view.getByTestId("tertiary-cta");
      expect(getComputedStyle(view.getByTestId("alert-sm-override")).fontSize).toBe("14px");
      expect(getComputedStyle(view.getByTestId("alert-leading-override")).lineHeight).toBe("20px");

      for (const { id } of APP_THEME_PRESETS) {
        applyAppTheme(html, mode, id);
        const canvasBg = getComputedStyle(canvas).backgroundColor;

        for (const tone of tones) {
          const el = view.getByTestId(`alert-${tone}`);
          const s = getComputedStyle(el);
          expect(s.borderRadius, `${id}/${mode} ${tone} radius`).toBe("8px");
          expect(s.borderTopWidth, `${id}/${mode} ${tone} borderWidth`).toBe("1px");
          const paintedBg = compositedHex(s.backgroundColor, canvasBg);
          expect(
            contrastRatio(hexOf(s.color), paintedBg),
            `${id}/${mode} ${tone} contrast`,
          ).toBeGreaterThanOrEqual(4.5);
        }

        // Welcome CTA and tertiary confirm button stay legible on every theme in both modes.
        for (const [btn, label] of [
          [welcomeCta, "welcome CTA"],
          [tertiaryCta, "tertiary confirm"],
        ] as const) {
          const bs = getComputedStyle(btn);
          const paintedBg = compositedHex(bs.backgroundColor, canvasBg);
          expect(
            contrastRatio(hexOf(bs.color), paintedBg),
            `${id}/${mode} ${label} contrast`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    } finally {
      applyAppTheme(html, "dark", "default");
      html.classList.toggle("light", hadLight);
      html.classList.toggle("dark", hadDark);
      if (prev === null) html.removeAttribute("data-theme");
      else html.setAttribute("data-theme", prev);
    }
  },
);
