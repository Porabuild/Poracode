import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CountBadge } from "@/renderer/components/common/CountBadge";

describe("CountBadge", () => {
  it("renders a compact soft-square badge with tabular numbers", () => {
    render(<CountBadge>32</CountBadge>);
    const badge = screen.getByText("32");
    expect(badge).toHaveClass("rounded", "tabular-nums", "border-[var(--hairline-soft)]");
    expect(badge).not.toHaveClass("ml-auto");
  });

  it("merges caller className and forwards span attributes", () => {
    render(
      <CountBadge aria-hidden="true" className="ml-auto pointer-events-none" data-testid="count">
        6
      </CountBadge>,
    );
    const badge = screen.getByTestId("count");
    expect(badge).toHaveAttribute("aria-hidden", "true");
    expect(badge).toHaveClass("rounded", "ml-auto", "pointer-events-none");
  });
});
