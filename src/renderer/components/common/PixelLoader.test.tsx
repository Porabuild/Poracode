import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { I18nTestWrapper } from "@/renderer/testUtils/i18n";
import { PixelLoader } from "./PixelLoader";

describe("PixelLoader", () => {
  afterEach(() => {
    cleanup();
    document.getElementById("poracode-pixel-loader-styles")?.remove();
  });

  it("renders a composited 3x3 HTML cell grid with zero SVG Gaussian blur filters", () => {
    const { container } = render(
      <I18nTestWrapper>
        <PixelLoader pattern="waveLR" size="md" speed={160} />
      </I18nTestWrapper>,
    );

    const root = screen.getByRole("img", { name: "Loading" });
    expect(root.tagName).toBe("SPAN");
    expect(root).toHaveAttribute("data-pattern", "waveLR");
    expect(root).toHaveClass("poracode-pixel-loader", "size-6", "poracode-pixel-loader--animated");
    expect(root.style.getPropertyValue("--pixel-loader-duration")).toBe("480ms");

    const cells = root.querySelectorAll(".poracode-pixel-loader__cell");
    expect(cells).toHaveLength(9);
    for (let i = 0; i < 9; i += 1) {
      expect(cells[i]).toHaveClass(`poracode-pixel-loader__cell--${i}`);
      expect(cells[i]?.tagName).toBe("SPAN");
    }

    expect(container.querySelector("svg")).toBeNull();
    expect(container.querySelector("feGaussianBlur")).toBeNull();
  });

  it("supports static non-animated rendering without the animated modifier class", () => {
    render(
      <I18nTestWrapper>
        <PixelLoader pattern="orbit" size="xs" isAnimated={false} />
      </I18nTestWrapper>,
    );

    const root = screen.getByRole("img", { name: "Loading" });
    expect(root).toHaveClass("poracode-pixel-loader", "size-3.5");
    expect(root).not.toHaveClass("poracode-pixel-loader--animated");
  });

  it("injects one singleton stylesheet with reduced-motion and background pause rules", () => {
    render(
      <I18nTestWrapper>
        <PixelLoader pattern="waveLR" />
        <PixelLoader pattern="orbit" />
      </I18nTestWrapper>,
    );

    const styles = document.querySelectorAll("#poracode-pixel-loader-styles");
    expect(styles).toHaveLength(1);
    const css = styles[0]?.textContent ?? "";
    expect(styles[0]).toHaveAttribute("data-version", "pure-css-v5");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("will-change: auto;");
    expect(css).toContain("html[data-app-hidden]");
    expect(css).toContain("html[data-app-unfocused]");
    expect(css).toContain("animation-play-state: paused;");
  });

  it("supports custom aria-label, role=status, decorative aria-hidden, and rendering without I18nProvider", () => {
    const { rerender } = render(<PixelLoader pattern="waveLR" aria-label="Loading runs" />);
    expect(screen.getByRole("img", { name: "Loading runs" })).toBeInTheDocument();

    rerender(<PixelLoader pattern="waveLR" role="status" aria-label="Host restarting" />);
    expect(screen.getByRole("status", { name: "Host restarting" })).toBeInTheDocument();

    rerender(<PixelLoader pattern="waveLR" aria-hidden />);
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.querySelector(".poracode-pixel-loader")).toHaveAttribute("aria-hidden", "true");
  });
});
