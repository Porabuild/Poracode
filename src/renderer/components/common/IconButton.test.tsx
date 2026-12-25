import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { IconButton, iconButtonClass } from "./IconButton";

afterEach(cleanup);

describe("IconButton", () => {
  it("renders the standard 24px rounded-3xl ghost icon button by default", () => {
    render(<IconButton aria-label="Refresh">R</IconButton>);
    const button = screen.getByRole("button", { name: "Refresh" });
    expect(button).toHaveClass(
      "button--icon-only",
      "button--sm",
      "button--ghost",
      "size-6",
      "rounded-3xl",
      "[--button-bg-hover:var(--row-hover)]",
      "text-muted/60",
    );
    expect(button).not.toHaveClass("hover:bg-[var(--row-hover)]");
  });

  it("supports xs/md sizes, compact touch targets, transparent hover, and non-ghost variants", () => {
    render(
      <>
        <IconButton iconSize="xs" tone="muted" aria-label="Dense">
          D
        </IconButton>
        <IconButton
          iconSize="md"
          tone="inherit"
          hoverWash={false}
          className="text-warning"
          aria-label="Warn"
        >
          W
        </IconButton>
        <IconButton variant="tertiary" aria-label="Tertiary">
          X
        </IconButton>
        <IconButton compact aria-label="Touch">
          T
        </IconButton>
      </>,
    );

    expect(screen.getByRole("button", { name: "Dense" })).toHaveClass(
      "size-5",
      "rounded-3xl",
      "text-muted",
    );
    const warn = screen.getByRole("button", { name: "Warn" });
    expect(warn).toHaveClass(
      "size-7",
      "rounded-3xl",
      "text-warning",
      "[--button-bg-hover:transparent]",
      "[--button-bg-pressed:transparent]",
    );
    expect(warn).not.toHaveClass("[--button-bg-hover:var(--row-hover)]", "text-muted/60");

    const tertiary = screen.getByRole("button", { name: "Tertiary" });
    expect(tertiary).toHaveClass("button--tertiary", "size-6", "rounded-3xl");
    expect(tertiary).not.toHaveClass("[--button-bg-hover:var(--row-hover)]");

    expect(screen.getByRole("button", { name: "Touch" })).toHaveClass("size-11", "rounded-3xl");
  });

  it("builds standard raw icon button classes via iconButtonClass", () => {
    expect(iconButtonClass()).toContain("size-6");
    expect(iconButtonClass()).toContain("rounded-3xl");
    expect(iconButtonClass()).toContain("hover:bg-[var(--row-hover)]");
    expect(iconButtonClass({ iconSize: "xs", hoverWash: false })).not.toContain(
      "hover:bg-[var(--row-hover)]",
    );
  });
});
